# How this repo works

This repo is the company's shared knowledge base: plain markdown notes, kept tidy by an
automated editor. If you are an AI agent or a person reading this, these are the rules.

## Read-only for everyone but the pipeline

Do not edit, add, move or delete files here by hand, and do not open pull requests against
`departments/` or `company/`. Only the nightly pipeline (the editor and its plain scripts)
writes to notes. Admins may edit `company/`. `.team-brain/config.json` is written by setup from the setup answers
(`team-brain.config.json` on the admin's computer). Admins change settings in the answers and
rerun setup, or edit `approvals`, `sharepoint`, `allowContactEmails`, `thresholds`, `editor`,
`access` or `notices` here by hand: setup keeps such an edit when the answers leave that setting out.

## Add a fact through the inbox

Never write into a note directly. Send the fact to the inbox and the editor files it
overnight:

- AI assistants use the `add_to_inbox` tool (one fact per call, one or two plain sentences).
- People use the company's Forms page.

Say what you know, the department it belongs to, and nothing else. Do not send passwords,
keys, card or bank numbers, or other secrets; they are refused.

## Notes

Every note starts with a front matter block of labels:

```
---
status: active
updated: 2026-12-10
description: One sentence (20 characters or more) saying what this note covers.
owner: Jane Doe
---
```

`status` is `active`, `draft` or `archived`. `owner` is optional. `INDEX.md` files are
generated from these labels; never edit them by hand.

## Fact lines

Facts are single dated, signed lines:

```
- 2026-12-10 (Jane Doe, via MCP): Dock 4 opens at 6 AM.
- 2026-12-10 (Quote Bot, agent, via Forms): Standard rate is 2 dollars per mile.
```

The door is `MCP`, `Forms` or `editor`. A fact may end with ` (reconfirmed YYYY-MM-DD)`.
Tools add ` [stale]` to facts more than 90 days old.

## Strike, never delete

A fact is never deleted. A replaced fact is struck through and the new fact goes below it:

```
- ~~2026-12-10 (Jane Doe, via MCP): Dock 4 opens at 6 AM.~~ (superseded 2026-12-11 by editor: dock hours changed)
- 2026-12-11 (Sam Roe, via MCP): Dock 4 opens at 7 AM.
```

Struck lines move to the department's `archive/` folder after 30 days. A person's fact is
never struck by an agent's newer line; that becomes a question for the department champion.
If a run removes any fact line or shrinks a note by more than 10 percent, the whole night's
edits are thrown away and the admin is alerted.
