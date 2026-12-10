# Rollout: making Claude use the brain by default

Three steps for an administrator, in this order. Items marked "(verify)" could not be
confirmed from public documentation and need a check in your own admin console.

Before you start you need the brain MCP server running over HTTPS (see
`mcp/docs/HOSTED-SERVER.md` for the ready-made server, or `mcp/docs/ADD-TO-YOUR-MCP-SERVER.md`) at a URL like `https://brain-mcp.bluebird.example/mcp`.

## 1. claude.ai (Team or Enterprise): org-wide connector

1. Sign in to claude.ai as an Owner of the organization. Only Owners can add custom
   connectors on Team and Enterprise plans; Enterprise custom roles with library
   management may also (verify for your plan).
2. Open Organization settings > Connectors.
3. Select Add, then Custom (choose Web if asked). Enter the server URL. Name it
   "Company Brain". The dialog layout varies by organization (verify).
4. Add OAuth client details under Advanced settings only if your server needs fixed
   credentials (verify; most Entra setups use the server's own OAuth discovery).
5. Each person then opens Settings > Connectors and connects with their own company login.
   The server, not claude.ai, decides what each person can read.
6. Test with a non-admin account: ask "what does the brain say about pallet quotes?"

## 2. claude.ai: organization instructions

1. Organization settings > Organization and access > Organization instructions
   (verify the menu name in your console).
2. Paste the text from `adoption/org-instructions.md`. The limit is 3,000 characters.
3. Role needed: sources disagree between Owner and Admin (verify).
4. Do not contradict instructions already there; contradictions make Claude follow
   neither reliably.

## 3. Claude Code: managed settings

Claude Code reads a `managed-settings.json` from a system folder, or the same keys from
server-managed settings in the claude.ai admin console:

- macOS: `/Library/Application Support/ClaudeCode/managed-settings.json`
- Linux and WSL: `/etc/claude-code/managed-settings.json`
- Windows: `C:\Program Files\ClaudeCode\managed-settings.json`

1. Copy `adoption/managed-settings.json`, change the server URL, and deploy it with your
   device management tool (Intune, Jamf, Group Policy, or similar), or paste the keys into
   server-managed settings in the admin console (verify the console location).
2. `managedMcpServers` (needs Claude Code v2.1.259 or later) gives every user the brain
   server alongside their own. Entries must use `https://`, type `http` or `sse`, and no
   `${VAR}` references. Do not put a secret in `headers`; anyone on the machine can read it.
   Leave out `headers` and let each user sign in with OAuth.
3. `claudeMd` injects the short instruction text into every session. It is guidance, not
   enforcement; the server's access filtering is the real control.
4. Do not combine this with a `managed-mcp.json` unless you want exclusive control of MCP
   servers (it blocks users' own servers and, by default, claude.ai connectors).
5. Check on a managed machine: `claude mcp list` shows `company-brain`, and `/status`
   lists the managed source.

## 4. Optional: the skill

Copy `adoption/skills/company-knowledge/` to `.claude/skills/` in a repo, to a user's
`~/.claude/skills/`, or distribute it as a plugin. It repeats the search-first and
save-a-fact rules for people who do not get the managed settings.

## Checking the rollout

- A person outside every department group can read `company/` notes only.
- Asking Claude to save a fake card number is refused with the rule name only.
- A saved fact shows up as a file in the inbox repo and, after the nightly run, in the notes.

## Sources checked (2026-12-10)

- Claude Code managed MCP and `managedMcpServers`: https://code.claude.com/docs/en/managed-mcp.md
- Managed settings locations: https://code.claude.com/docs/en/managed-settings.md
- `claudeMd` managed key: https://code.claude.com/docs/en/memory.md (Deploy organization-wide CLAUDE.md)
- Custom connectors (Owners add under Organization settings > Connectors):
  https://support.claude.com/en/articles/11175166-custom-connectors
- Organization instructions: https://support.claude.com/en/articles/14546867-set-organization-instructions
