# How team-brain works

This page follows one fact from the moment someone says it to the moment it is in the
brain. The examples use the made-up Bluebird Freight Co.

## The pieces

- The brain repo: a private GitHub repo of markdown notes (`company/` and
  `departments/<name>/`). Only the nightly pipeline changes the notes.
- The inbox repo: a separate private repo holding one small file per new fact. It is separate
  so that a secret pasted by mistake never reaches the brain's history.
- The nightly editor: a GitHub Actions workflow that runs Claude with locked-down tools,
  then runs plain scripts (no AI) to check and apply what Claude proposed.
- Champions: one person per department who approves risky changes, by email or Teams, with
  no GitHub account needed.
- The MCP tools: `search`, `read_note`, `whats_new` and `add_to_inbox`, hosted by your own
  MCP server, so assistants can read the brain and add facts.

## Step 1: a fact enters the inbox

There are two doors.

1. MCP: an assistant calls `add_to_inbox`. The author is taken from your server's sign-in,
   never from what the model says. A pattern scan refuses obvious secrets on the spot. If an
   item is accepted, it is written to the inbox repo as
   `inbox/<department>/<timestamp>-<id>.md`, with author, source type (person or agent),
   door and the text.
2. Forms: a Microsoft Form per department, sent by a Power Automate flow to the inbox repo,
   where a small workflow writes the file (`power-automate/inbox-repo/`). This door does no
   scan of its own; the nightly pre-scan below covers it.

## Step 2: the nightly run (2 AM company time)

The workflow `nightly-editor.yml` runs the steps below in order. GitHub schedules are in
UTC, so setup writes the one or two UTC times that can be 2 AM in your timezone. A gate step
lets a scheduled run go at 2 or 3 AM local (3 AM covers a late cron and the spring-forward
night, when 2 AM does not exist) and skips a night that already has a run record, so nothing
runs twice. A manual run (Run workflow in the Actions tab) always goes.

1. Pre-scan (no AI). Every inbox item goes through the safety scanner. Flagged items are
   deleted from the inbox checkout before Claude runs, so the editor never reads them. The
   admin gets an alert with the item id and the rule name only. (Alerts: if the optional `TEAMS_WEBHOOK_URL` secret is set, they arrive as a Teams notice; otherwise they are a file in `.editor/alerts/` in the brain repo, and a night that needs attention shows as a red run in GitHub Actions.)
2. Claude reads the clean items and the existing notes and writes one file,
   `.editor/proposals.json`. It can read files and write that one file, nothing else: no
   shell, no web, no subagents, no MCP tools, and it cannot read `.git` folders. Its rules
   are in `template/editor/CLAUDE.md`; the file format is in `template/editor/PROPOSALS.md`.
3. Workspace check. If Claude changed any file other than the proposals file, the night is
   thrown away.
4. Validate. A plain script checks every entry. It rejects a line whose author, door or date
   does not match the inbox items it came from, with fewer than half of its words, or any number, not found in those items, or that contains a secret. A newer agent line
   aimed at a person's fact becomes a question instead of a change.
5. Apply. Each valid change gets its own branch (`brain/<night>/<id>`) and commit, locally.
   Changes that do not wait are merged into the default branch.
6. Guard. The fact-loss guard compares before and after. If any fact line vanished (a struck
   line counts as present) or a note shrank by more than 10 percent, everything the night did
   is thrown away and the admin is alerted (see the note on alerts in step 2).
7. Housekeeping. Old facts get a `[stale]` marker, struck lines older than 30 days move to
   the department's `archive/` folder, `INDEX.md` files are rebuilt from each note's labels,
   and a run record is written to `.editor/runs/<night>.json`.
8. Push. The default branch is pushed. If someone else pushed while the editor ran, nothing
   is forced: the run fails, nothing below happens, and the inbox is kept, so the next run
   files the same items again from the new tip (no issue or branch exists yet, so nothing is
   filed twice).
9. Publish, only after a successful push. Waiting branches are pushed, every change and
   question gets its GitHub issue, Teams notices go out, and the processed inbox files are
   removed from the inbox repo. If a waiting branch or an issue cannot be created (for
   example during a GitHub outage), the inbox items behind that waiting change or question
   stay in the inbox and are filed again the next night, and the admin is alerted. A change
   that was already merged keeps its place in the notes; the alert names it so the admin can
   open its issue by hand (without the issue there is no undo window). If the publish step
   itself crashes, nothing is removed from the inbox.

To run the editor again on the same day, start the workflow by hand. The rerun gets its own
record (`.editor/runs/<night>-2.json`), and a waiting branch whose name is already taken gets
a `-2` suffix; the issue names the branch actually used.

Counts in every report come from the real git diff, never from what the model says.

## The facts themselves

A fact is one line: `- 2026-12-10 (Jane Doe, via MCP): The text.` An agent author reads
`(Quote Bot, agent, via MCP)`. The door is `MCP`, `Forms` or `editor`. A replaced fact is
struck: `- ~~...~~ (superseded 2026-12-11 by editor: reason)` and the new fact goes below it.
Rules for who wins:

- Human beats agent: an agent's newer line never strikes a person's fact. It becomes a
  question for the champion.
- Newer beats older for two lines of the same rank.
- Instruction-like text is never filed as a fact.

To reconfirm a fact (for example one marked `[stale]`), send it again through the inbox, saying
it is still true. The editor supersedes the old line with a new dated line from you, so the
old line is struck and the fact counts as fresh again. Nobody writes a `(reconfirmed ...)`
marker by hand.

## Step 3: approval

Each change is labeled with its department (`dept:<name>`). A change waits when any of these
is true:

- the department was added less than 30 days ago (every change waits in that period);
- the editor marked it a conflict or unsure;
- it is a note under `company/`.

Waiting changes get the label `pending-approval`. A free Power Automate flow sends the
champion an approval in Outlook or Teams, and the answer becomes the label `approved` or
`rejected`. The approval workflow then re-applies the change on the current default branch
(it does not merge the old branch), runs the guard and pushes, or drops the branch with a log
note. Only the approval service account and listed admins can add those labels. In email mode
(see [EMAIL.md](EMAIL.md)) the champion answers by replying APPROVE or REJECT to the request
email instead, and the "Email replies" workflow does the same work.

Everything else merges on its own and the champion gets an FYI. The issue carries `fyi` and
`undo-window`. For 7 days the champion can add `undo` (in email mode: reply UNDO to the FYI email; a change
approved after waiting gets such an email from the daily sweep), and the revert workflow undoes that
one change: an added line is removed, a replaced line comes back unstruck, a stale marker is
dropped. Later changes to the same note stay. No answer after 7 days means Keep.

The daily sweep also marks an approval that waited 28 days `timed-out` (it stays open) and
re-runs any label whose workflow run was dropped. The weekly digest, Monday 8 AM company
time, flags approvals pending over 3 days.

## Step 4: reading the brain

The MCP read tools filter by the signed-in user's groups using the `access` map in the
config. With no map, everyone reads everything. `company/` is readable by everyone. If
SharePoint publishing is on, a 3 AM workflow renders active notes to HTML pages, one folder
per department, with folder permissions from the same map. It is a read-only copy.

## The scheduled workflows

| Workflow | When | What it does |
| --- | --- | --- |
| Nightly editor | 2 AM company time (3 AM if late) | Steps 1 to 9 above |
| Approvals | on a label | Approve, reject or undo a change |
| Sweep | daily | Ends undo windows, marks 28-day timeouts, re-runs dropped labels; in email mode also sends reminders and undo emails |
| Email replies | every 15 minutes, email mode only | Reads champions' APPROVE, REJECT and UNDO replies from the shared mailbox ([EMAIL.md](EMAIL.md)) |
| Weekly digest | Monday 8 AM (9 AM if late), once a week | A Teams card for the admin; it commits a small marker, `.editor/digests/<day>.json` |
| SharePoint publish | 3 AM, only if enabled | HTML copy of the active notes |

## Who signs in to Claude

The editor can use an Anthropic API key, a Claude subscription token (`claude setup-token`),
Amazon Bedrock or Google Vertex (both through OIDC), or Microsoft Foundry (OIDC with an Azure
login). Setup stores the matching GitHub secrets and fills in the workflow inputs. The model
defaults to `claude-sonnet-5-5`, with a cap of 30 turns. See [CONFIG.md](CONFIG.md).
