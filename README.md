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
3. Create the Power Automate flows for approvals and Forms intake:
   [power-automate/APPROVAL-FLOW.md](power-automate/APPROVAL-FLOW.md) and
   [power-automate/INTAKE-FORMS.md](power-automate/INTAKE-FORMS.md).
4. Add the four brain tools to your MCP server:
   [mcp/docs/ADD-TO-YOUR-MCP-SERVER.md](mcp/docs/ADD-TO-YOUR-MCP-SERVER.md).
5. Make Claude use the brain by default:
   [adoption/docs/ROLLOUT.md](adoption/docs/ROLLOUT.md).
6. Optional: publish a read-only copy to SharePoint:
   [adoption/docs/SHAREPOINT.md](adoption/docs/SHAREPOINT.md).
7. Add more departments later with `node scripts/add-department.mjs`.

Every setting is described in [docs/CONFIG.md](docs/CONFIG.md).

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
adoption/      org instructions, managed settings, an optional skill, rollout and SharePoint guides
power-automate/  step-by-step flow guides, plus the small workflow the inbox repo runs
examples/sample-company/   Bluebird Freight Co.: repo/, inbox/ and stand-in/proposals.json
docs/          HOW-IT-WORKS, SECURITY, CONFIG, and the one-page explainer (HTML and PDF)
test/          the test suite
```

## License

MIT. See [LICENSE](LICENSE).
