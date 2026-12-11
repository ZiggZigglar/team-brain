# Email notices and approvals (Microsoft Graph)

Setup asks how notices and approvals should reach people. With **email**, team-brain sends
everything from one shared mailbox, such as `brain@bluebird.example`, instead of Teams cards and
Power Automate:

- **Approval requests** to the department champion for each change that waits. The champion
  replies with APPROVE or REJECT as the first word.
- **Reminders** when a request has waited 3 days, then every 7 days (the same thresholds as the
  Teams reminders).
- **FYI notices** for changes that were merged right away, one email per change. The champion
  can reply UNDO within the undo window (7 days by default). No reply means the change is kept.
- **Refused alerts** to the admin (item ids and rule names only, never the text).
- **The weekly digest** to the admin.

Facts below were read from Microsoft Learn on 2026-12-10. Anything marked "(verify)" could not be
confirmed from the docs, so check it in your own tenant before relying on it.

## How replies are trusted

Every email a champion can answer has a one-time code in its subject, like
`[team-brain #12 x7Kq9_bR2mZa] Approve a change to sales`. The code is random and works for that
one email only. GitHub keeps only a fingerprint (a SHA-256 hash) of it on the issue, never the
code itself. A reply counts only when all of these hold:

- it comes from the champion of that issue's department: both the From and the Sender address
  must be the exact address the email went to, and that address must still be the department's
  champion in the config;
- its subject still carries the code (so keep the subject as it is when replying), and the code
  belongs to that issue and was not used before (each code works once);
- the receiving mail server did not mark it as failing its sender checks (an
  `Authentication-Results` header with spf=fail, spf=permfail, dkim=fail, dmarc=fail or
  compauth=fail);
- the first word of the reply, above the quoted email, is APPROVE or REJECT (for a request or a
  reminder) or UNDO (for an FYI notice). Letter case does not matter;
- the change is still waiting (or, for UNDO, still inside the undo window).

## How replies are read

The "Email replies" workflow (`.github/workflows/mail-approvals.yml`) reads the shared mailbox
every 15 minutes (and when you run it by hand from the Actions tab). It runs only when the repo
variable `TEAM_BRAIN_MAIL` is `true`; setup sets it to `true` in email mode and `false` in Teams
mode. **Rerun setup after changing the channel**, or the reader stays off (or on); the nightly
notices step warns when email mode is on but the variable is not `true`. Each run:

1. Takes the unread messages in the Inbox, oldest first, at most 50.
2. Checks each one as above. A reply that passes is recorded on the issue (the code is marked
   used) and then acted on exactly like an approval or undo from Teams. The approval log names
   the champion with "(email)", for example `#12 approved by Ana Lee (email)`.
3. Marks every message read and moves it to a mail folder called **team-brain processed**
   (created the first time), whether it was used or not. Nothing is deleted, so an admin can
   look at any message later. The one exception: if GitHub could not be reached, the message
   stays unread and the next run tries again, for up to 24 hours; after that it is filed as an
   error. Messages from an address that is not any department's champion are filed right away.

When a reply is not used, the champion gets a short email saying why (for example "the first
word was not APPROVE or REJECT" or "this code has expired"; the email then says how a fresh
code comes, which depends on the kind of email, see below). That email
never quotes the reply. These get no answer at all: messages from anyone who is not a
configured champion, messages that failed the sender checks, messages with no team-brain code in
the subject, and automatic messages (out-of-office replies, mailing lists, server rules: an
`Auto-Submitted` header other than "no", `X-Auto-Response-Suppress`, `Precedence` bulk,
auto_reply, list or junk, or `X-MS-Exchange-Inbox-Rules-Loop`). So the mailbox never sends mail
to strangers or forged addresses, and never gets into a reply loop with an out-of-office
message. A message gets at most one answer.

### What it costs in GitHub Actions minutes

A run every 15 minutes is 96 runs a day. Each run bills at least one minute, so on a private
repo the reader uses about **2,900 GitHub Actions minutes a month**, even when nobody replies.
For comparison, GitHub Free includes 2,000 minutes a month for private repos and GitHub Team
3,000 (verify the current numbers on GitHub's billing page, and what your plan includes). With
the nightly editor and the other workflows on top, email mode can go past the included minutes,
and extra minutes are billed. Teams mode does not run the reader at all, so it costs nothing
there. If the cost matters, you can make the schedule slower in
`.github/workflows/mail-approvals.yml` (for example every 30 minutes, about half the minutes);
setup puts the file back when you rerun it, so note the change.

If a code's email could not be delivered properly, the code is marked dead on the issue, and a
reply carrying it is refused. How a fresh code comes depends on the email:

- An approval request or reminder: the next reminder brings a fresh code (reminders come a few
  days apart while the change waits; they stop once it has timed out, and the admin can still
  approve it on GitHub).
- An FYI notice (reply UNDO): the daily sweep sends a new undo email with a fresh code, as long
  as the undo window is open.

The daily sweep also sends an undo email for a change that was approved after waiting (for
example by an APPROVE reply), so every merged change can be undone by email within its window.
It sends one only when the issue has no live FYI code yet, so the nightly notice and the sweep
never both email the same change. Reminder emails, like approval requests, link to the issue
on GitHub.

Details that depend on Microsoft Graph and could not be tested against a real tenant (verify):

- The unread list uses `$filter=receivedDateTime ge 1900-01-01T00:00:00Z and isRead eq false`
  with `$orderby=receivedDateTime asc`, because Graph asks that a property used in `$orderby`
  also appears first in `$filter`.
- It asks for plain text bodies with the header `Prefer: outlook.body-content-type="text"`
  (HTML bodies are also handled).
- The processed folder is looked up with `GET /users/{mailbox}/mailFolders?$filter=displayName eq
  'team-brain processed'` and created with `POST /users/{mailbox}/mailFolders`; that list holds
  the folders at the top of the mailbox, next to the Inbox.
- Mail sent inside your own tenant may carry no `Authentication-Results` header at all; such a
  message is not refused for that reason (the other checks still apply).

## What you need

- A Microsoft 365 tenant with Exchange Online, and someone who is an Exchange administrator and
  can register apps in Microsoft Entra.
- A shared mailbox for team-brain. Shared mailboxes normally need no licence of their own
  (verify: this depends on the mailbox size and your plan).
- About 30 minutes.

## Step 1: create the shared mailbox

In the Exchange admin center, open Recipients, then Mailboxes, then "Add a shared mailbox". Give
it a clear name, such as "Company brain", and an address such as `brain@bluebird.example`. This
address goes into setup as the shared mailbox (`notices.mailbox`).

## Step 2: register the app in Microsoft Entra

1. In the Microsoft Entra admin center, open App registrations, then New registration. Name it
   "team-brain mail". Leave the redirect address empty. Register.
2. On its Overview page, copy the **Directory (tenant) ID** and the **Application (client) ID**.
3. Open Certificates and secrets, then New client secret. Pick an expiry and set a calendar
   reminder to make a new one before it runs out. Copy the secret **Value** right away (it is
   shown only once).

The app needs two application permissions on Microsoft Graph: **Mail.Send** (to send the
emails) and **Mail.ReadWrite** (so the reply reader can read replies and file them away).
Mail.ReadWrite does not include sending, which is why both are needed. Both are very powerful
if left unlimited: they reach every mailbox in the company. Step 3 limits them to the one shared
mailbox. Do not skip it.

## Step 3: limit the app to the shared mailbox

### Recommended: RBAC for Applications in Exchange Online

Microsoft's current way to limit an app to some mailboxes. With it you grant the two permissions
in Exchange, limited to the shared mailbox, and **not** in Entra. Permissions granted in Entra
add up with the Exchange ones, so an Entra grant of Mail.Send or Mail.ReadWrite would undo the
limit. If you already added and consented them under API permissions in Entra, remove them.

You need to be in the Exchange "Organization Management" role group. In PowerShell, after
`Connect-ExchangeOnline`:

```powershell
# 1. Point Exchange at the app. Use the IDs from Entra's "Enterprise applications" page for
#    this app (not the App registrations page, which shows a different Object ID).
New-ServicePrincipal -AppId <Application (client) ID> -ObjectId <Enterprise application Object ID> -DisplayName "team-brain mail"

# 2. A scope that holds only the shared mailbox (verify: the filter property name).
New-ManagementScope -Name "team-brain mailbox" -RecipientRestrictionFilter "PrimarySmtpAddress -eq 'brain@bluebird.example'"

# 3. The two permissions, limited to that scope.
New-ManagementRoleAssignment -App <Enterprise application Object ID> -Role "Application Mail.Send" -CustomResourceScope "team-brain mailbox"
New-ManagementRoleAssignment -App <Enterprise application Object ID> -Role "Application Mail.ReadWrite" -CustomResourceScope "team-brain mailbox"

# 4. Check: InScope must be True for the shared mailbox, and False for anyone else's.
Test-ServicePrincipalAuthorization -Identity "team-brain mail" -Resource brain@bluebird.example
Test-ServicePrincipalAuthorization -Identity "team-brain mail" -Resource someone.else@bluebird.example
```

Changes can take 30 minutes to 2 hours to apply. The test command shows the result right away.

### Alternative: an application access policy (older)

Microsoft says RBAC for Applications replaces application access policies, but the older way
still limits an app (verify that it is still supported in your tenant):

1. In Entra, add Mail.Send and Mail.ReadWrite under the app's API permissions (Microsoft Graph,
   Application permissions) and grant admin consent.
2. Make a mail-enabled security group whose only member is the shared mailbox.
3. In PowerShell (verify the parameters):

```powershell
New-ApplicationAccessPolicy -AppId <Application (client) ID> -PolicyScopeGroupId <group address> -AccessRight RestrictAccess -Description "team-brain mail: shared mailbox only"
Test-ApplicationAccessPolicy -Identity brain@bluebird.example -AppId <Application (client) ID>
Test-ApplicationAccessPolicy -Identity someone.else@bluebird.example -AppId <Application (client) ID>
```

The first test should say "Granted" and the second "Denied".

## Step 4: the GitHub secrets

Setup asks for these when you choose email (or set them later with `gh secret set` in the main
repo):

| Secret | Value |
| --- | --- |
| `MAIL_TENANT_ID` | Directory (tenant) ID from step 2 |
| `MAIL_CLIENT_ID` | Application (client) ID from step 2 |
| `MAIL_CLIENT_SECRET` | The client secret value from step 2 |

Only the workflow steps that send or read mail get these secrets. They are never written to
logs; a failed email shows only the HTTP status.

## Step 5: try it

First, a check with no side effects: the two test commands at the end of step 3 show whether the
app can reach the shared mailbox (and nobody else's), without sending anything.

Then, to see a real email: run the "Weekly digest" workflow by hand (Actions, Weekly digest, Run
workflow). The admin should get the digest from the shared mailbox within a few minutes. **This
uses up this week's digest:** the run records that the week's digest was sent, so the scheduled
Monday digest skips this week. Do it early in the week if you want a fresh one next Monday.

If no email arrives, the run log names the HTTP status: 401 usually means a wrong tenant id,
client id or secret; 403 usually means the mailbox limit in step 3 does not include the shared
mailbox yet (or is still applying). A warning that `notices.mailbox` is not valid means the
address in your config needs fixing; nothing is sent to Teams instead.

## Good to know

- Sent emails are saved in the shared mailbox's Sent Items, so you can see what went out.
- Exchange Online has sending limits per mailbox (verify the current numbers for your plan).
  team-brain sends a handful of emails a night, far below them.
- The emails show only the proposed fact line and the line it replaces, never inbox text from
  refused items.
- To switch back to Teams, set `notices.channel` to `teams` in your answers file and rerun setup.

## Sources

- Send mail: https://learn.microsoft.com/en-us/graph/api/user-sendmail (Mail.Send is the only
  application permission; success is 202 Accepted; saved to Sent Items by default).
- RBAC for Applications: https://learn.microsoft.com/en-us/exchange/permissions-exo/application-rbac
  (page dated 2026-10-27: roles "Application Mail.Send" and "Application Mail.ReadWrite", Entra
  grants add up with Exchange grants, 30 minutes to 2 hours to apply, replaces application
  access policies).
