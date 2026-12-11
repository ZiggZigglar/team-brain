# team-brain

A shared, self-tidying knowledge base for a company. People and AI assistants drop facts
into an inbox. Each night an AI editor proposes where each fact belongs, plain scripts check
and apply the changes, and a champion in each department approves anything risky. The notes
are ordinary markdown files in a private GitHub repo, so nothing is locked away.

team-brain is a Node package with no runtime dependencies, released under the MIT license.
Everything in the examples (Bluebird Freight Co. and its people) is made up.

## What it is

Most companies keep what they know in people's heads, old chats and scattered documents.
team-brain gives you one place of truth that stays current without anyone playing librarian:

- One writer. Only the nightly pipeline changes the notes. Everyone else adds inbox items.
- Every fact is one dated, signed line, so you can see who said what and when.
- Facts are never deleted. A replaced fact is struck through and the new one goes below it.
- Facts older than 90 days are flagged as stale so someone can reconfirm them.
- Claude (and other AI assistants) can search the notes and add facts through a small MCP
  tool set that your own server hosts.

It is for a company that already uses GitHub and Microsoft 365 and wants its AI assistants
to answer from reviewed company knowledge. It is not a wiki editor, and nobody types into
the notes directly.

## How it works

```
  People and AI assistants
        |  add a fact (MCP tool or a Microsoft Form)
        v
  INBOX repo (private, one small file per fact)
        |
        |  2 AM company time, every night
        v
  1. Pre-scan, no AI: secrets are pulled out and never read by the editor
  2. Claude reads the rest and writes a proposals file (no shell, no web)
  3. Plain scripts check it: the fact-loss guard, the author checks
        |
        v
  Each change becomes its own branch and GitHub issue
        |                                  |
   routine change                   conflict, doubt, or a new department
   merges, champion gets an FYI     waits for the champion's yes or no
        |                                  |
        +----------------+-----------------+
                         v
              BRAIN repo (private, markdown notes)
                         |
          search and read through the MCP tools,
          optional read-only copy on SharePoint
```

More detail: [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md).

## Try the demo offline

You need Node.js 22.18 or newer. The demo uses no network, no GitHub account, no AI and no
keys. It works on a temporary copy of a made-up sample company.

```
git clone <this repository>
cd team-brain
npm test
npm run demo
```

`npm test` runs the whole test suite (it never touches the network). `npm run demo` plays
one night of the editor on the sample company in `examples/sample-company/`: it pulls out a
fake card number, files a few facts, turns an agent's attempt to overwrite a person's fact
into a question, refuses a message that tries to give orders to the editor, and prints a
plain summary. A stand-in file plays the part of Claude, so the demo needs no AI.

## Install it for your company

Setup is a script that asks questions and saves the answers in `team-brain.config.json`
(which stays on your computer and is never committed). It is safe to run again.

1. Install Node.js 22.18 or newer, git, and the GitHub CLI (`gh`, 2.48 or newer), and run
   `gh auth login`.
2. Run `node scripts/setup.mjs` (add `--dry-run` first to see what it would do). It creates two
   private repos if they are missing (the main "brain" repo and a separate inbox repo),
   copies the template into the main repo, fills in your editor sign-in choice, creates the
   labels, and sets the GitHub secrets. Nothing is pushed unless you add `--push`.
3. Choose how notices and approvals reach people (setup asks). With Teams, create the Power
   Automate flows for approvals and Forms intake:
   [power-automate/APPROVAL-FLOW.md](power-automate/APPROVAL-FLOW.md) and
   [power-automate/INTAKE-FORMS.md](power-automate/INTAKE-FORMS.md). With email, set up one
   shared mailbox and an Entra app as [docs/EMAIL.md](docs/EMAIL.md) explains (Forms intake
   still uses INTAKE-FORMS.md).
4. Give Claude the four brain tools. Pick one:
   - Run the ready-made company server (`mcp/server/`, signs people in with Entra):
     [mcp/docs/HOSTED-SERVER.md](mcp/docs/HOSTED-SERVER.md).
   - Or add the tools to an MCP server you already run:
     [mcp/docs/ADD-TO-YOUR-MCP-SERVER.md](mcp/docs/ADD-TO-YOUR-MCP-SERVER.md).
5. Make Claude use the brain by default:
   [adoption/docs/ROLLOUT.md](adoption/docs/ROLLOUT.md).
6. Optional: publish a read-only copy to SharePoint:
   [adoption/docs/SHAREPOINT.md](adoption/docs/SHAREPOINT.md).
7. Add more departments later with `node scripts/add-department.mjs`.

Every setting is described in [docs/CONFIG.md](docs/CONFIG.md).

## Create the inbox token

Setup asks for a GitHub token called `TEAM_BRAIN_INBOX_TOKEN`. The nightly run uses it only to read the inbox repo and to remove filed items from it, so give it the inbox repo and nothing else. Setup prints these same steps before it asks for the value.

1. On GitHub, open Settings, then Developer settings, then Personal access tokens, then Fine-grained tokens, then Generate new token.
2. Resource owner: choose your organization (the one that owns the two repos).
3. Expiration: pick a date and set a calendar reminder to make a new token before it runs out.
4. Repository access: choose "Only select repositories" and pick the inbox repo only. The main repo is not needed.
5. Repository permissions: set Contents to "Read and write". Metadata is "Read-only" and is added for you. Leave everything else at "No access".
6. Generate the token and copy it. If your organization requires approval for tokens, an organization owner must approve it before it works.

Default folders: setup puts the two repos next to the package folder (`../brain` and `../brain-inbox`), so they never mix with the package's own files.

## What the nightly Claude run costs (estimate)

This is a rough estimate, not a quote. Prices are as of 2026-12; check [anthropic.com/pricing](https://www.anthropic.com/pricing) for current numbers.

The default model is `claude-sonnet-5-5` at $2 per million input tokens, $10 per million output tokens, and $0.10 per million cached input tokens (cache reads). The run is capped at 30 turns. A typical night is assumed to read 150,000 to 400,000 input tokens (mostly cached reads of notes) and write 5,000 to 20,000 output tokens. To be careful, the arithmetic treats a quarter of the input as new (not cached).

- Small company, light night: 37,500 new input tokens x $2 per million = $0.075, plus 112,500 cached x $0.10 per million = $0.011, plus 5,000 output x $10 per million = $0.05. About $0.14 a night.
- Small company, heavier night: 100,000 new = $0.20, plus 300,000 cached = $0.03, plus 20,000 output = $0.20. About $0.43 a night.
- So a small company pays roughly $0.14 to $0.43 a night, about $4 to $13 a month.
- Busy company (about 1,000,000 input tokens and 40,000 output tokens a night): 250,000 new = $0.50, plus 750,000 cached = $0.075, plus 40,000 output = $0.40. About $1 a night, roughly $29 a month.
- Opus 5.5 ($4 input, $20 output per million) costs roughly double these numbers.

Nights without work: the nightly gate only checks the clock (2 or 3 AM company time) and whether tonight already ran. It does not look at the inbox, so Claude is started every scheduled night even when the inbox is empty. An empty night is cheap because there is little to read, but it is not free.

GitHub Actions minutes: the workflows run on GitHub's machines, and private repos get a monthly
allowance of minutes (GitHub Free 2,000, Team 3,000; verify the current numbers for your plan).
In email mode the reply reader runs every 15 minutes, which alone uses about 2,900 minutes a
month, so email mode can go past the allowance and extra minutes are billed. Teams mode does not
run it. See [docs/EMAIL.md](docs/EMAIL.md).

If you sign in with a Claude subscription (`claude-oauth-token`), the run uses your Claude Pro or Max plan's usage allowance instead of per-token billing, so there is no extra charge. It shares the plan's limits with the person whose plan it is, and plan prices change (see [claude.com/pricing](https://claude.com/pricing)). Bedrock, Vertex and Foundry bill at their own rates.

## Safety model

The short version (the full one is [docs/SECURITY.md](docs/SECURITY.md)):

- Passwords, keys and tokens, private keys, card numbers, bank numbers, government ids and
  customer account numbers are refused. A plain-code scan runs at the MCP door and again
  before the editor sees anything. A refused item's text is never repeated in a log, alert or
  report, only its id and the rule that caught it.
- The editor has no shell and no web access and may write exactly one file.
  Plain scripts check every proposal it makes.
- Text in the inbox that gives orders to the editor is treated as data, never obeyed, and
  is refused and reported.
- A fact-loss guard throws the whole night away if any fact line vanishes or a note shrinks
  by more than 10 percent.
- A person's fact is never overwritten by an AI agent's newer line. That becomes a question
  for the department champion.
- For the first 30 days of a new department, and for every conflict, a champion approves
  first. Anything merged on its own can be undone for 7 days.
- Access follows your sign-in groups, and secrets live only in GitHub secrets.

## Before your first live run

The code and its tests are complete, but these points could not be confirmed against the
real services from where this was built, and need a check on your first real run. Run the
workflow by hand (the Actions tab, "Run workflow") and watch it.

- The Claude action may write its own files into the workspace. The nightly workspace check
  would then throw that night away and turn the run red.
- That passing `github_token` to the Claude action avoids installing the Claude GitHub App.
- That the Claude Code version bundled with the action supports the "block reads and writes
  outside the workspace" settings the workflow passes.
- Vertex: the environment variable names (`ANTHROPIC_VERTEX_PROJECT_ID`, `CLOUD_ML_REGION`),
  and that the deny rule for `Read(./gha-creds-*.json)` is honored by Grep.
- Foundry: the `use_foundry` input and `ANTHROPIC_FOUNDRY_BASE_URL`.
- MCP SDK: that your SDK version accepts the `instructions` option on the server constructor.
- Hosted MCP server: that claude.ai and Claude Code can sign in to Entra with a fixed client id
  (Entra has no dynamic client registration); that claude.ai's connector settings offer the
  OAuth Client ID and Client Secret fields; Claude's redirect addresses (claude.ai and the
  Claude Code callback port); the Claude Code `--client-id` and `--callback-port` options; and
  how Entra treats the `resource` parameter (all marked "verify" in
  [mcp/docs/HOSTED-SERVER.md](mcp/docs/HOSTED-SERVER.md)).
- Email mode (marked "verify" in [docs/EMAIL.md](docs/EMAIL.md)): the Graph query for the
  unread list (`receivedDateTime` in both `$filter` and `$orderby`); plain text bodies through
  `Prefer: outlook.body-content-type="text"`; finding and creating the "team-brain processed"
  folder; that mail from inside your own tenant may carry no `Authentication-Results` header;
  the Exchange filter property name and parameters for limiting the app to the shared mailbox
  (RBAC for Applications, or the older application access policy); that the shared mailbox
  needs no licence; the per-mailbox sending limits; and GitHub's included Actions minutes for
  the 15-minute reply reader.
- Power Automate: the exact GitHub connector action names, the concurrency settings for the
  loop and child flow, and the trigger concurrency setting.
- Microsoft Graph: that `Sites.Selected` is enough to upload and invite; that an invite
  accepts a group object id; that `grantedToV2.group` appears in permission lists; that
  `inheritedFrom` is always present on inherited grants; and whether SharePoint shows the
  HTML pages or downloads them.
- Branch protection or rulesets must allow `github-actions[bot]` to push to the default branch
  (the nightly editor, the approval and undo workflows, and the weekly digest marker push there).
- `gh` 2.48 or newer on the runner (`gh api --paginate --slurp`).
- The claude.ai admin steps for the org connector and org instructions (marked "verify" in
  [adoption/docs/ROLLOUT.md](adoption/docs/ROLLOUT.md)).

## Folder map

```
README.md, LICENSE, package.json   this file, MIT license, scripts (npm test, npm run demo)
scripts/       setup.mjs, add-department.mjs, demo.mjs, sync-scanner.mjs, stand-in-editor.mjs
  scripts/lib/   the fake `gh` the demo and tests use (fake-gh.mjs)
lib/           helpers used by the setup scripts
template/      what setup copies into the company's main repo
  CLAUDE.md, INDEX.md         the repo's house rules and generated index
  company/                    company-wide notes (admin-owned)
  department/                 the starting folder for each new department
  editor/                     the editor's rules (CLAUDE.md), proposals format, nightly prompt
  tools/                      zero-dependency scripts the workflows run (tools/lib/ is shared code)
  cards/                      Teams card templates (digest, FYI, refused alert, approval request)
  .github/workflows/          nightly editor, approvals and undo, daily sweep, digest, SharePoint
mcp/           search, read_note, whats_new, add_to_inbox tool handlers and the SDK adapter
  server/        the ready-made hosted MCP server (Entra sign-in, Dockerfile, own package.json)
adoption/      org instructions, managed settings, an optional skill, rollout and SharePoint guides
power-automate/  step-by-step flow guides, plus the small workflow the inbox repo runs
examples/sample-company/   Bluebird Freight Co.: repo/, inbox/ and stand-in/proposals.json
docs/          HOW-IT-WORKS, SECURITY, CONFIG, and the one-page explainer (HTML and PDF)
test/          the test suite
```

## License

MIT. See [LICENSE](LICENSE).
