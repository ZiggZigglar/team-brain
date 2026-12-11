# Configuration reference

Setup saves your answers in `team-brain.config.json` on your computer (gitignored) and writes
the company part into the brain repo as `.team-brain/config.json`. Change settings in your
answers file and rerun `node scripts/setup.mjs`. You may also edit these settings in the repo
copy by hand: `approvals`, `sharepoint`, `allowContactEmails`, `thresholds`, `editor`,
`access` and `notices`. Setup and add-department keep a hand edit for any setting your answers leave out
(missing or empty), print a warning naming it and copy it into your answers file, so from then
on change it there. A setting your answers do have always wins. Every field below has a
validator, so a typo is reported in plain words.

## Company settings (written to `.team-brain/config.json`)

| Field | Required | Default | Meaning |
| --- | --- | --- | --- |
| `company` | yes | none | The company name. |
| `timezone` | no | `UTC` | An IANA timezone such as `America/Chicago`. The nightly editor runs at 2 AM, the digest Monday at 8 AM and SharePoint at 3 AM in this timezone. |
| `admin.name`, `admin.email` | yes | none | The administrator, who gets alerts and the digest. |
| `auth` | yes | none | How the editor signs in to Claude: `anthropic-api-key`, `claude-oauth-token`, `bedrock`, `vertex` or `foundry`. |
| `departments` | no | `[]` | A list of departments, below. |
| `departments[].name` | yes | none | Lowercase letters, digits and dashes. Not `company` (reserved), no duplicates. Used in folder names and the `dept:<name>` label. |
| `departments[].title` | yes | none | Display name, for example `Sales`. |
| `departments[].champion.name`, `.email` | yes | none | The person who approves changes for the department. |
| `departments[].addedOn` | yes | today when added | Date like `2026-12-01`. Every change waits for approval for the first 30 days after it. |
| `editor.model` | no | `claude-sonnet-5-5` | The model name the editor uses. For Bedrock, Vertex or Foundry use that provider's model name. |
| `editor.maxTurns` | no | `30` | Whole number of 1 or more; caps how long the editor may work. |
| `access` | no | `{}` | Map of Entra group id to a list of department names that group may read. Empty means everyone reads everything. `company/` is always readable. Unknown departments are an error. The MCP server reads people's groups from their sign-in. The hosted server reads the `groups` claim and picks up a change to this map within 10 minutes (see [HOSTED-SERVER.md](../mcp/docs/HOSTED-SERVER.md)). |
| `allowContactEmails` | no | `false` | When `true`, email addresses are allowed in facts. |
| `sharepoint.enabled` | no | not set | `true` turns on the SharePoint publish workflow. |
| `sharepoint.siteId`, `sharepoint.driveId` | when enabled | none | The site and document library ids. The tool uploads using `driveId`. |
| `sharepoint.privateSite` | when `access` is not empty | not set | Your statement that the document library lives on a SharePoint site private to the mapped groups. Publishing is refused without it when `access` is set. See the [SharePoint guide](../adoption/docs/SHAREPOINT.md). |
| `approvals.serviceAccount` | no | empty | The GitHub login the Power Automate flows sign in as. Empty until the approval flow exists. Only this account and `approvals.admins` can approve, reject or undo (or, in email mode, the department champion by email reply). |
| `approvals.admins` | no | `[]` | GitHub logins of people who may also add approval labels. |
| `approvals.botLogin` | no | `github-actions` | The login that posts the workflows' own comments (the undo tool trusts machine notes only from it). |
| `notices.channel` | no | `teams` | How notices and approvals reach people. `teams`: Teams cards and the Power Automate approval flow. `email`: plain email from one shared mailbox through Microsoft Graph; champions answer approval requests by replying APPROVE or REJECT, and FYI emails by replying UNDO within the undo window. Rerun setup after changing the channel: it sets the repo variable `TEAM_BRAIN_MAIL` (`true` for email), which turns the 15-minute email reply reader on or off. See the [email guide](EMAIL.md). |
| `notices.mailbox` | when `channel` is `email` | empty | The shared mailbox address the emails are sent from (and replies come back to), for example `brain@bluebird.example`. |
| `thresholds.*` | no | see below | Day and percent limits. All must be numbers above 0. |

### Thresholds

| Field | Default | Meaning |
| --- | --- | --- |
| `thresholds.staleDays` | `90` | A fact older than this (or older than its last `(reconfirmed ...)` date) gets `[stale]`. |
| `thresholds.archiveStruckDays` | `30` | Struck lines move to `archive/` after this many days. |
| `thresholds.shrinkPercent` | `10` | The guard fails a note that shrinks by more than this percent of bytes. |
| `thresholds.newDepartmentReviewDays` | `30` | Days after `addedOn` during which every change waits for approval. |
| `thresholds.undoWindowDays` | `7` | How long a champion can undo an auto-merged change. No answer means Keep. |
| `thresholds.approvalTimeoutDays` | `28` | A pending approval older than this is labeled `timed-out` (it stays open). |
| `thresholds.pendingFlagDays` | `3` | The weekly digest flags approvals pending longer than this. The daily sweep also sends the champion a first reminder at this age. |
| `thresholds.nudgeEveryDays` | `7` | Days between reminders to the champion, until the approval times out. |

The guard reads thresholds from the "before" copy of the repo, and fails the night if a run
changed them.

## Setup-only settings (in `team-brain.config.json`, never written to the repo)

| Field | Meaning |
| --- | --- |
| `org` | The GitHub organization (or your own username) that owns the repos. |
| `mainRepo` | Name of the brain repo (setup asks, default `brain`). |
| `inboxRepo` | Name of the inbox repo (default `brain-inbox`). |
| `workdir`, `inboxWorkdir` | Folders on your computer for the two repos (default `../<repo name>`, next to the package folder). Setup warns if you pick a folder inside the package folder. |
| `authSettings.awsRegion` | Bedrock only. Default `us-east-1`. |
| `authSettings.gcpProject`, `authSettings.gcpRegion` | Vertex only. Region default `us-east5`; the project id is required. |
| `authSettings.foundryBaseUrl` | Foundry only. The endpoint URL, for example `https://<resource>.services.ai.azure.com`. |
| `teamsWebhook` | `true` if you want Teams notices; setup then asks for the `TEAMS_WEBHOOK_URL` secret. Not asked when `notices.channel` is `email`. |

## GitHub secrets and variable

| Name | Used for |
| --- | --- |
| `ANTHROPIC_API_KEY` | `auth: anthropic-api-key` |
| `CLAUDE_CODE_OAUTH_TOKEN` | `auth: claude-oauth-token` |
| `AWS_ROLE_TO_ASSUME` | `auth: bedrock` |
| `GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_SERVICE_ACCOUNT` | `auth: vertex` |
| `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID` | `auth: foundry` |
| `TEAM_BRAIN_INBOX_TOKEN` | Reading and pushing to the inbox repo (always). A fine-grained token for the inbox repo only, Contents read and write. Steps: the "Create the inbox token" section of the README. |
| `TEAMS_WEBHOOK_URL` | Teams notices and the digest (optional) |
| `SP_TENANT_ID`, `SP_CLIENT_ID`, `SP_CLIENT_SECRET` | SharePoint publishing (optional) |
| `MAIL_TENANT_ID`, `MAIL_CLIENT_ID`, `MAIL_CLIENT_SECRET` | Email notices, when `notices.channel` is `email`. See the [email guide](EMAIL.md). |
| variable `TEAM_BRAIN_INBOX_REPO` | The inbox repo as `owner/name` (not secret) |

## Example

The sample company's config is in `examples/sample-company/repo/.team-brain/config.json`.
