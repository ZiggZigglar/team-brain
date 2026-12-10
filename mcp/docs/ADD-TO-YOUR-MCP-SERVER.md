# Add the brain tools to your MCP server

This is for a developer at the company. You already run (or will run) a small remote MCP
server that signs people in with your company login (Microsoft Entra). team-brain gives you
four ready-made tools for it: `search`, `read_note`, `whats_new` and `add_to_inbox`. You
supply two things: who the signed-in person is, and a GitHub credential. team-brain does the
rest, including access filtering and refusing secrets.

Why it works this way: the tools never decide who the user is. Your server does, from its
sign-in. That is what makes the author on every fact trustworthy, and what limits which
departments a person can read.

## What you need

- Node.js 22.18 or newer (the `.ts` files run directly, no build step).
- A remote MCP server built on the official MCP TypeScript SDK, signed in with Entra (OAuth).
- A GitHub credential (a fine-grained token or a GitHub App installation) that can:
  read contents of the main brain repo, and write contents of the separate inbox repo.
  Keep it in your server's secret store, never in either repo.
- The company config object from `.team-brain/config.json` in the main repo (departments,
  `access` map, `allowContactEmails`). Load it at startup with the package's
  `lib/config.mjs` `parseConfig`, or fetch the file from the main repo yourself.

## Steps

1. Copy the `mcp/src/` folder from team-brain into your server project (or depend on the
   package). Files: `handlers.ts`, `access.ts`, `github.ts`, `sdk-adapter.ts`,
   `instructions.md`, plus the vendored `scanner.mjs` and `inbox.mjs`. If you update the
   package later, copy the whole folder again so the vendored files stay in step.

2. Install the SDK and zod in your server project (not in team-brain):
   `npm install @modelcontextprotocol/sdk zod`. (SDK v2 uses
   `@modelcontextprotocol/server` instead; the adapter works with either because you pass
   in your own server and zod.)

3. Build the server with the brain instructions, then register the tools:

   ```ts
   import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
   import * as z from 'zod';
   import { registerTeamBrainTools, loadInstructions } from './team-brain/sdk-adapter.ts';

   const server = new McpServer(
     { name: 'company-brain', version: '1.0.0' },
     { instructions: loadInstructions() },   // (verify) option name on your SDK version
   );

   registerTeamBrainTools(server, {
     z,
     // Called on every tool call. Build the context from YOUR sign-in.
     getContext: async (extra) => {
       const claims = verifyEntraToken(extra.authInfo);          // your code
       return {
         user: {
           name: claims.name,
           email: claims.preferred_username,
           groups: claims.groups ?? [],                          // Entra group ids
           isAgent: false,                                       // true for service/agent sign-ins
         },
         github: {
           fetch,                                                // the real fetch
           token: process.env.BRAIN_GITHUB_TOKEN!,
           owner: 'bluebird-freight',
           mainRepo: 'brain',
           inboxRepo: 'brain-inbox',
           branch: 'main',
         },
         config,                                                 // the parsed company config
         now: () => new Date(),
       };
     },
   });
   ```

4. Make sure Entra puts group ids in the token (the `groups` claim). If a person is in more
   than 200 groups Entra sends a link instead of the list; resolve it with Microsoft Graph
   in `verifyEntraToken` (verify against your tenant).

5. Serve it over HTTPS with the SDK's streamable HTTP transport, and register the URL as a
   connector (see `adoption/docs/ROLLOUT.md`).

## What each tool does

| Tool | Reads or writes | Notes |
| --- | --- | --- |
| `search` | main repo | Notes under `company/` and `departments/` the user can read. Archive is skipped. Scans up to 150 notes per call. |
| `read_note` | main repo | Only `company/` and `departments/` paths. `..`, absolute paths and other folders are refused. Archive files can be read if the user can access the department. |
| `whats_new` | main repo | Recent commits (1 to 60 days), only notes the user can read. |
| `add_to_inbox` | inbox repo | Author and email always come from `ctx.user`. Text up to 4000 characters. Refused if it looks like a secret or an instruction. |

## Access rules

- Empty `access` map in config: everyone reads everything.
- Otherwise a person reads `company/` plus the departments their groups map to.
- Writing to the inbox is allowed for any department that exists.

## Agents

If the caller is an AI agent signing in on its own (a service account), set
`isAgent: true`. Their facts are filed as `agent` and rank below human facts. A normal
person's assistant cannot mark itself a person; it can only mark itself an agent.

## Safety notes

- Refusal messages name the rule (for example `password`), never the text.
- The inbox is a separate private repo so a pasted secret never reaches the main history.
- Tool errors never include GitHub response bodies.
- `whats_new` hides a commit message when the commit also touched notes the user cannot read.
- Test your wiring with a fake GitHub: see `test/fake-github.mjs` and `test/mcp-handlers.test.mjs` in team-brain.

## Checked against

- MCP TypeScript SDK `registerTool(name, { description, inputSchema }, callback)` returning
  `{ content: [{ type: 'text', text }], isError? }`: https://github.com/modelcontextprotocol/typescript-sdk and
  https://ts.sdk.modelcontextprotocol.io/v2/ (read 2026-12-10). The v1 package is
  `@modelcontextprotocol/sdk`; v2 is `@modelcontextprotocol/server`. The `instructions`
  constructor option was not shown on the pages read (verify on your SDK version).
