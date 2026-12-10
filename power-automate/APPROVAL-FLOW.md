# Approval flows (Power Automate)

Two flows give each department champion a yes/no question in Microsoft Teams or email, and
turn the answer into a GitHub label. The repo does the rest (`.github/workflows/approval.yml`).
You build these flows once, by hand, in the Power Automate website.

Facts below were read from Microsoft Learn on 2026-12-10. Anything marked "(verify)" I could
not confirm from the docs, so check it in your own tenant before relying on it.

## What costs money, plainly

- GitHub connector: **Standard** tier, so no premium licence is needed. (Standard connectors still
  need a Microsoft 365 plan that includes Power Automate.)
  https://learn.microsoft.com/en-us/connectors/github/ (page dated 2026-04-28)
- Standard approvals connector: **Standard**. https://learn.microsoft.com/en-us/connectors/approvals/
- Microsoft Forms connector: **Standard**. https://learn.microsoft.com/en-us/connectors/microsoftforms/
- Schedule (Recurrence) trigger: built in, standard.
- **The HTTP action is Premium. This guide never uses it.** If you add it anyway, every user of
  that flow needs a premium licence. Do not describe such a flow as free.
- (verify) That your Microsoft 365 plan includes Power Automate for standard connectors, and
  what its minimum recurrence interval and daily action limits are. Both vary by plan.

## The catch: the GitHub connector has no "label added" trigger

The connector's triggers are only: "When a new issue is opened and assigned to me",
"When an issue is assigned to me", "When an issue assigned to me is closed" and
"When a pull request is created or modified (Preview)". Its issue actions are "Create an issue",
"Get a particular issue", "Get all issues of a repository", "Find issues by state and keyword",
"Lists all labels for an issue" and "Update an Issue" (which can set `labels`). There is no
"add a label" action: **Update an Issue replaces the whole labels list**, so always send the
issue's current labels plus the new one.

So the cheapest compliant design is the free fallback: a **Recurrence flow that polls GitHub
every 15 minutes** with the Standard GitHub actions. No HTTP action, no premium licence.
(A trigger-based variant is described at the end. It needs the nightly job to assign issues to
the service account, which the editor does not do today.)

## One-time setup

1. Create a GitHub user for the flow, for example `bluebird-flow` (a real account, not a bot or
   app). Give it **Write** access to the main repo. Turn on 2FA and keep its password in your
   password manager.
2. Set `"approvals": { "serviceAccount": "bluebird-flow" }` (optionally
   `"admins": ["your-github-login"]`) in your setup answers (`team-brain.config.json`) and rerun
   setup, or edit `.team-brain/config.json` in the main repo directly: setup keeps that edit
   when your answers leave `serviceAccount` empty, and copies it into your answers. Until this
   is set, the repo ignores approval labels and comments with setup instructions.
3. Branch protection on the default branch must allow `github-actions[bot]` to push (the
   approval workflow pushes approved changes with the built-in token). (verify) your org's rule.
4. In Power Automate, create a GitHub **connection** signed in as `bluebird-flow`. Sign in
   once; the connection is reused by both flows. Share the flows with a second admin so they
   survive staff changes.
5. Why a real user: labels added by that user start the repo workflow. Labels added by the
   built-in `GITHUB_TOKEN` never start workflows. The repo also checks who added the label.

## Flow 1: ask the champion (approve or reject)

Trigger: **Recurrence**, every 15 minutes.

1. **Find issues by state and keyword** (GitHub): repository, state `open`, labels filter if the
   action offers one (verify), else use **Get all issues of a repository** and filter below.
2. **Filter array**: keep issues whose label names contain `pending-approval` and do not contain
   `approval-sent` and do not contain `timed-out`.
3. **Claim first, ask second.** Waiting for an answer inside a plain "Apply to each" holds up the
   rest of the batch (the loop is sequential by default) and a later run could ask twice. So use
   two loops:
   - **Loop A, claim** (fast, no waiting). Apply to each kept issue: **Get a particular issue**
     (fresh copy). If its labels already contain `approval-sent`, skip it (another run took it).
     Otherwise **Update an Issue** with labels = its current labels plus `approval-sent`, and
     **Append to array variable** `claimed` with the issue number, title, URL and department.
   - **Loop B, ask** over `claimed` only (never over the first list), so an issue is asked about
     by exactly the run that claimed it. Make it **concurrent**: in the loop's settings turn on
     *Concurrency control* (for example 20) so a slow champion does not block the others.
     (Alternative: one child flow per issue, called with **Run a Child Flow**; (verify) that your
     plan allows child flows, which need the flows to live in a solution.)
   Inside Loop B, for each claimed issue:
   1. **Compose** a department map (edit it when a champion changes), for example
      `{"sales":"jane@bluebird.example","finance":"sam@bluebird.example"}`. The department comes
      from the issue label `dept:<name>`.
   2. **Start and wait for an approval** (Approvals), type **Approve/Reject - First to respond**.
      Title: the issue title. Assigned to: the champion email from the map. Item link: the issue
      URL. Details: "Open the issue to read the change." (Markdown is supported in details.)
      Set the timeout to 28 days (ISO `P28D`). The repo's daily sweep also labels issues
      `timed-out` after 28 days; that is the record the weekly digest uses.
   3. **Condition** on the outcome. If `Approve`: **Get a particular issue** (fresh labels), then
      **Update an Issue** with labels = current labels plus `approved`. If `Reject`: plus
      `rejected`. (Approval responses are case-sensitive: "Approve", "Reject".) Update an Issue
      replaces the whole list, so never send the labels you read at the start of the run.
4. Set the trigger's *Concurrency control* to 1 if the setting is offered, so two polling runs
   never overlap. (verify)

Because the label is added by `bluebird-flow`, GitHub starts `approval.yml`, which merges the
change (or deletes the branch), closes the issue and writes a log line.

## Flow 2: keep or undo (after the merge)

Every merged change has the label `undo-window`: approved changes get it when the approval
workflow lands them (the issue is closed), and the nightly editor puts it on the FYI issue of a
change it merged itself (that issue stays open). Seven days later the daily sweep removes the
label and closes an open FYI issue. No answer means **Keep**.

Trigger: **Recurrence**, every 15 minutes. Same claim-then-ask shape as Flow 1:

1. **Find issues by state and keyword**: state `all` if offered (else run it twice, open and
   closed).
2. **Filter array**: labels contain `undo-window` and do not contain `undo-asked`.
3. **Loop A, claim**: for each, **Get a particular issue**; skip it if it already has
   `undo-asked`; else **Update an Issue** with labels = current labels plus `undo-asked` and
   append it to `claimed`.
4. **Loop B, ask** (concurrent), over `claimed` only: **Start and wait for an approval** with
   approval type **Custom Responses - Wait for one response**, responses `Keep` and `Undo`,
   timeout `P7D`. If the answer is `Undo`: **Get a particular issue** (fresh labels), then
   **Update an Issue** with labels = current labels plus `undo`. `Keep` or a timeout: do nothing.

`undo` starts `approval.yml`, which reverts exactly the commit it recorded in an issue comment,
adds a log line and comments on the issue. If the note was edited by hand afterwards, the revert
may conflict; the issue then gets a comment asking an admin to fix it by hand.

## Flow 3: reminders

When an approval has waited 3 days by default (`thresholds.pendingFlagDays`), and every 7 days by default (`thresholds.nudgeEveryDays`) after that until it times out, the daily
sweep adds the label `nudge-due` to the issue. This flow sends the champion the same question
again and then removes the label. The sweep adds the label once per reminder and the flow removes it before sending, so each reminder is sent once.

Trigger: **Recurrence**, every 15 minutes. Standard connectors only (GitHub, Approvals).

1. **Find issues by state and keyword**: state `open`.
2. **Filter array**: labels contain `nudge-due` and `pending-approval` and do not contain
   `timed-out`.
3. **Apply to each** kept issue (concurrent, like Flow 1 Loop B):
   1. **Get a particular issue** (fresh labels). If it no longer has `nudge-due`, skip it.
   2. **Update an Issue** with labels = current labels minus `nudge-due` (claim the reminder
      first, so a second run cannot send it twice). Update an Issue replaces the whole list.
   3. Look up the champion in the same department map as Flow 1, then send the question again:
      **Start and wait for an approval** (type **Approve/Reject - First to respond**), title
      `Reminder: waiting N days - <issue title>`, where N is whole days since the issue was
      created, with the issue link in the details. (Or send a Teams or Outlook message with the
      link.) Set the timeout so it ends when the issue would time out.
   4. If the champion answers `Approve` or `Reject`: **Get a particular issue** (fresh
      labels), then **Update an Issue** with labels = current labels plus `approved` or
      `rejected`, as in Flow 1.

The weekly admin digest keeps its own flag for approvals pending longer than 3 days.

## If a workflow run is lost

GitHub keeps only one running and one waiting run per concurrency group, so `approval.yml` uses
one queue per issue (labels on different issues never push each other out). A run can still fail.
The daily sweep re-processes every open issue that still carries `approved` or `rejected`, and
every issue that still carries `undo`. It reads who added the label from the issue events, so a
label added by a stranger is still refused. Labels younger than 60 minutes are left to the live run,
and a re-run after a half-finished approval or undo finishes the issue steps instead of repeating
the change (the sweep needs `gh` 2.48 or newer, which the GitHub runners have). A finished issue is closed (or loses the label), so
nothing is done twice. This only works once `approvals.serviceAccount` is set.

## Which clocks the repo uses

- Timeout (28 days): from the issue's creation time (that is when the approval was requested).
- Undo window (7 days): from the `at` timestamp in the "Approved and applied" comment; for
  auto-merged FYI issues, from the `at` in the comment the nightly run posts with the merge commit sha.
- Both numbers come from `.team-brain/config.json` thresholds (`approvalTimeoutDays`,
  `undoWindowDays`). If you change them, change the flow timeouts to match.

## Teams cards (optional)

The repo can post cards to a Teams channel: `digest`, `fyi`, `refused-alert`, `approval-request`
(templates in `cards/`, filled by `tools/lib/cards.mjs`, posted by `tools/post-card.mjs`).

1. In Teams, open the channel, add a **Workflows** flow from the template **Post to a channel
   when a webhook request is received**, and copy the webhook URL it gives you.
   https://learn.microsoft.com/en-us/microsoftteams/platform/webhooks-and-connectors/how-to/add-incoming-webhook
   (the older Office 365 connector webhooks are being retired; Workflows is the replacement).
2. Save the URL as the GitHub secret `TEAMS_WEBHOOK_URL`. Treat it like a password: anyone with it
   can post to your channel. The tools never print it.
3. The posted body is `{ "type": "message", "attachments": [ { "contentType":
   "application/vnd.microsoft.card.adaptive", "contentUrl": null, "content": <card> } ] }`.
4. Cards carry ids, rule names, counts and links. A refused item's text is never put in a card.
5. (verify) The card `version` your Teams client renders. The templates use `1.4`; lower it to
   `1.2` if a card shows blank.

## If you have a premium licence, or want a trigger instead of polling

- Trigger variant: have the editor assign issues to `bluebird-flow`, then use the GitHub trigger
  "When a new issue is opened and assigned to me" for Flow 1. This is Standard too. It needs a
  small change to the nightly job (not built).
- The HTTP action (premium) could call the GitHub REST API to add a single label without
  replacing the list. Not needed; Update an Issue works.

## Sources

- GitHub connector (tier, triggers, actions): https://learn.microsoft.com/en-us/connectors/github/ , read 2026-12-10
- Standard approvals connector (actions, "Approve"/"Reject" case-sensitive, recipient format): https://learn.microsoft.com/en-us/connectors/approvals/ , read 2026-12-10
- Teams webhook payload shape (type message, attachments, Adaptive Card): web search 2026-12-10, results from learn.microsoft.com (add-incoming-webhook and Q&A threads)
- Not confirmed (verify): the exact names of approval types in the Approvals action drop-down; minimum recurrence interval and action limits on your plan; whether Find issues by state and keyword can filter by label.
