# Nightly editor file formats

This page describes the files the nightly editor pipeline reads and writes:

1. `.editor/proposals.json`, written by the Claude editor (not committed).
2. The GitHub issue body opened for each change (read by the approval workflow).
3. `.editor/runs/<night>.json`, the run record (committed; read by the weekly digest). A
   same-night rerun writes `<night>-2.json` (then `-3`, ...) and never overwrites a record.
4. `.editor/alerts/<night>.json`, the admin alert file (committed; same name as its record).
5. `processed.txt`, the inbox files the workflow deletes from the inbox repo.

None of these files ever holds the text of a refused or quarantined inbox item. They carry
the item id and the rule name only.

## 1. Proposals (`.editor/proposals.json`)

```json
{
  "night": "2026-12-10",
  "proposals": [
    {
      "id": "p1",
      "type": "supersede",
      "department": "sales",
      "note": "departments/sales/pricing.md",
      "target": "- 2026-11-01 (Marco Diaz, via MCP): Dry van rate is 2.10 dollars per mile.",
      "line": "- 2026-12-09 (Dana Reyes, via MCP): Dry van rate is 2.40 dollars per mile.",
      "reason": "Newer rate from a person in Sales.",
      "conflict": false,
      "unsure": false,
      "sources": ["dana1"]
    }
  ]
}
```

| Field | Used by | Meaning |
| --- | --- | --- |
| `night` | file | Tonight's date, `YYYY-MM-DD`. A file for another night is rejected as a whole. |
| `id` | all | Letters, digits, `-` and `_` (up to 64), unique in the file. Used in the branch name `brain/<night>/<id>`. |
| `type` | all | `add`, `supersede`, `stale`, `question` or `refuse`. |
| `department` | all | A configured department name, or `company` for notes under `company/`. Optional for `refuse`. |
| `note` | all but `refuse` | `departments/<department>/<path>.md` or `company/<path>.md`. Never `INDEX.md`, `RULES.md` or `README.md` at a department's top, never `log/` or `archive/`, no `..`, no backslashes. |
| `line` | `add`, `supersede` (optional for `question`) | The new fact line in the exact format, without ` [stale]` or `(reconfirmed ...)`. |
| `target` | `supersede`, `stale` (optional for `question`) | The exact existing live fact line, character for character. |
| `reason` | all | One short plain line, up to 500 characters. Shown to the champion. |
| `conflict` | all | `true` when the item disagrees with the notes. Default `false`. |
| `unsure` | all | `true` when the editor is not confident. Default `false`. |
| `sources` | all | Inbox item ids the entry is based on. At least one, except for `stale`. |
| `newNote` | `add` to a note that does not exist | `{ "title": "...", "description": "20 characters or more" }`. |

### What the validator checks (`tools/lib/proposals.mjs`)

- Shape: the fields above, types, one-line text, no `<!--` or `-->` in `line`, `target`
  or `reason`.
- Lines are in the exact fact line format; targets are live fact lines that are really in
  the note; two entries may not change the same target line.
- Every source of an `add` or `supersede` must have the line's author, agent flag
  (`sourceType: agent`) and door, and the line date must be the `createdAt` date (UTC or
  company timezone) of one of them. At least half of the line's content words (lowercase,
  3 or more characters, common short words ignored, decimals like `2.40` kept whole) must
  appear in the source items' text. This stops a model from putting an agent's words (or
  any other text) under a person's name. Item text is only read for this check and is
  never written anywhere.
- An `add` whose fact text is already in the note is rejected.
- A `question` that names a `target` must name a line that is really in the note.
- **Human beats agent:** a `supersede` where an agent line would strike a person's line,
  or an older line would strike a newer one of the same rank, is turned into a `question`
  with `conflict: true`.
- The safety scanner runs on `line`, `target`, `reason` and `newNote`; a hit refuses the
  entry (id and rule name only).
- Invalid entries are dropped and reported with short reasons that never repeat the
  entry's text. An entry whose `id` is not a safe id is reported by position (`#3`), so a
  model-written id is never copied into committed files.
- The validator returns `accounted`: the sources of valid and refused entries. Only those
  inbox items are consumed. Items named only by invalid entries (including an entry that
  reuses another entry's id), or by no entry at all, stay in the inbox for another night.

### When a change waits

- Every change in a department added fewer than 30 days ago (day 0 to 29 after
  `addedOn`) waits. From day 30 on, only changes marked `conflict` or `unsure` wait.
- Changes to `company/` notes and to departments missing from the config always wait.
- Waiting changes get the labels `dept:<name>` and `pending-approval` (plus `conflict`).
  The others are merged into the default branch at once and get `dept:<name>` and `fyi`
  (plus `conflict`). Questions get `dept:<name>` (plus `conflict`) and have no branch.

## 2. Issue body (`tools/lib/issue-body.mjs`)

Each change and question becomes one GitHub issue. The title names only the department,
the kind of change and the note, for example `[sales] Update a fact in pricing.md`. The
body starts with a hidden machine block that the approval workflow parses with
`parseIssueBody`:

```
<!-- team-brain
branch: brain/2026-12-10/p1
proposal-id: p1
department: sales
night: 2026-12-10
type: supersede
waits: true
note: departments/sales/pricing.md
conflict: false
unsure: false
target: - 2026-11-01 (Marco Diaz, via MCP): Dry van rate is 2.10 dollars per mile.
line: - 2026-12-09 (Dana Reyes, via MCP): Dry van rate is 2.40 dollars per mile.
-->
```

`branch` is empty for questions. `waits: false` means the change is already merged (FYI).
`target` and `line` are empty when they do not apply. After the block comes a plain
summary for the champion: what changes, the old line, the new line, the reason, conflict
and unsure flags, stale information, and what to do next. Nothing from an inbox item
appears except the proposed fact line. Model-written text (old line, new line, reason) is
shown as inline code, so links, images and @mentions never render.

## 3. Run record (`.editor/runs/<night>.json`)

Committed to the main repo by `tools/nightly.mjs finish`. It holds no inbox text, so it is
safe to keep in history. Counts come from the real git diff, never from the model. The issue
addresses (`issue`) are null until `tools/nightly.mjs publish` runs after the default branch
was pushed; publish then fills them in (and adds any `branch-push-failed` or `issue-failed`
alerts) in a small extra commit. A refused proposal lists its source inbox item ids in
`sources` (ids only), so the admin knows which item to purge from the inbox repo's history.
Two inbox files with the same id are both kept and alerted as `duplicate-id`.

```json
{
  "night": "2026-12-10",
  "status": "applied",
  "counts": {
    "added": 2, "superseded": 1, "staleMarked": 0, "questions": 1, "refused": 1,
    "quarantined": 1, "invalid": 0, "merged": 1, "waiting": 1,
    "housekeepingStaleMarked": 1, "staleCleared": 0, "archived": 0
  },
  "changes": [
    { "id": "p1", "type": "supersede", "department": "sales", "note": "departments/sales/pricing.md",
      "branch": "brain/2026-12-10/p1", "waits": false, "conflict": false, "unsure": false,
      "labels": ["dept:sales", "fyi"], "merged": true, "issue": "https://github.com/...",
      "diff": { "added": 1, "superseded": 1, "staleMarked": 0, "staleCleared": 0, "archived": 0 } }
  ],
  "questions": [ { "id": "p2", "department": "sales", "note": "...", "issue": "...", "convertedFrom": "supersede" } ],
  "refused": [ { "id": "odd1", "rules": ["editor-refused"] }, { "id": "p7", "rules": ["api-key"], "sources": ["dana3"] } ],
  "quarantined": [ { "id": "card1", "rules": ["card-number"] } ],
  "invalid": [ { "id": "p9", "errors": ["line is not in the exact fact line format"] } ],
  "converted": [ { "id": "p2", "from": "supersede", "to": "question", "why": "agent-over-human" } ],
  "alerts": [],
  "processed": ["inbox/sales/20261209T150000Z-dana1.md"],
  "retained": [],
  "healthy": true
}
```

- `status`: `applied`, `no-proposals` (the editor wrote no file), `editor-failed` (the
  Claude step did not succeed: nothing from its file is used), `thrown-away` (a guard
  check failed: nothing was kept), `workspace-changed` (the editor touched files other
  than the proposals file: nothing was kept) or `invalid-file` (the proposals file was not
  usable).
- `healthy`: `true` only when the status is `applied` or `no-proposals` and there are no
  pipeline alerts. The workflow's last step fails (red run) whenever it is not `true`.
- `staleMarked` counts stale markers from editor proposals; `housekeepingStaleMarked`
  counts markers added by the 90-day stale tool.
- `refused` lists editor refusals by inbox item id (rule `editor-refused`) and proposals
  the scanner refused by proposal id (scanner rule names).
- `alerts` lists pipeline problems: `guard-failed`, `housekeeping-guard-failed`,
  `issue-failed`, `workspace-changed`, `invalid-file`, `editor-failed`, `no-proposals`
  (clean items waited but the editor wrote nothing) and `unaccounted` (one per clean item
  no usable entry named; id and rule `no-proposal`).
- `processed`: inbox files to delete. Quarantined items always; a clean item only when the
  night was applied and its id is in `accounted`. `retained`: every other clean item; it
  stays in the inbox for another night.

## 4. Alert file (`.editor/alerts/<night>.json`)

Written only when there is something to report: `{ "night": "...", "entries": [ { "kind",
"id", "rules" } ] }` with kinds `quarantined`, `refused`, `invalid` and the pipeline alert
kinds above. Ids and rule names only.

## 5. `processed.txt`

One inbox-repo path per line (for example `inbox/sales/20261209T150000Z-dana1.md`),
written to the work folder (`$RUNNER_TEMP/team-brain` in the workflow). The workflow
deletes these files from the inbox repo and pushes. Quarantined items are deleted from the
inbox checkout during the prescan, before Claude runs, and are never copied into the main
repo.
