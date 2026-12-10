# Add the brain tools to your MCP server

This is for a developer at the company. You already run (or will run) a small remote MCP
server that signs people in with your company login (Microsoft Entra). If you do not, the
ready-made server in `mcp/server/` does all of this for you: see
[HOSTED-SERVER.md](HOSTED-SERVER.md). Its `src/auth.ts` is also a working example of the
token checks below. team-brain gives you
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
  `lib/config.mjs` `parseConfig`, or fetch the file from the main repo yourself. The tools use
  the object you pass, so a config loaded once at startup does not see a new department or
  an `access` change until your server restarts. Either restart the server after such a
  change, or keep a small cache that fetches the file again after a few minutes (for
  example, re-read it when the cached copy is older than 10 minutes).

## Steps

1. Copy the `mcp/src/` folder from team-brain into your server project's own source tree
   (not into `node_modules`, and do not depend on it as an npm package: Node refuses to
   strip types from `.ts` files under `node_modules`, error
   `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`). Files: `handlers.ts`, `access.ts`, `github.ts`, `sdk-adapter.ts`,
   `instructions.md`, plus the vendored `scanner.mjs` and `inbox.mjs`. If you update the
   package later, copy the whole folder again so the vendored files stay in step.

   If you run the code with Node 22.18 or newer directly, no build is needed. If your server
   is compiled with `tsc` (or another bundler), the imports use explicit `.ts` extensions, so
   set `"allowImportingTsExtensions": true` (with `noEmit` or an emitting bundler) or, for
   plain `tsc` output, `"rewriteRelativeImportExtensions": true` (TypeScript 5.7 or newer),
   plus `"erasableSyntaxOnly": true` and `"module": "NodeNext"`. See `mcp/tsconfig.json`.

2. Install the SDK and zod in your server project (not in team-brain). Targeted SDK:
   **`@modelcontextprotocol/server` 2.x** (current stable line; 2.5.0 was the latest on
   2026-12-10), where `registerTool` takes `inputSchema` as a zod object
   (`z.object({...})`, zod 4 via `zod/v4`). This is the adapter's default
   (`schemaStyle: 'object'`). For the older **`@modelcontextprotocol/sdk` 1.x** (1.32.2 was
   latest), `inputSchema` is a plain object of zod types, so pass `schemaStyle: 'shape'`;
   zod 3.25 or newer is required there. Minimum supported: 1.32 (shape) or 2.0 (object);
   older 1.x releases were not checked.

3. Build the server with the brain instructions, then register the tools:

   ```ts
   import { McpServer } from '@modelcontextprotocol/server';   // 1.x: '@modelcontextprotocol/sdk/server/mcp.js'
   import * as z from 'zod/v4';                                 // 1.x: 'zod'
   import { registerTeamBrainTools, loadInstructions } from './team-brain/sdk-adapter.ts';

   const server = new McpServer(
     { name: 'company-brain', version: '1.0.0' },
     { instructions: loadInstructions() },   // (verify) option name on your SDK version
   );

   registerTeamBrainTools(server, {
     z,
     // schemaStyle: 'shape',  // only for @modelcontextprotocol/sdk 1.x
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
| `search` | main repo | Notes under `company/` and `departments/` the user can read. Archive and symlinks are skipped. Scans up to 150 notes per call; note text is cached in memory by blob sha. Says so when GitHub cut the file list short. |
| `read_note` | main repo | Only `company/` and `departments/` paths. `..`, absolute paths, other folders and symlinks are refused. Archive files can be read if the user can access the department. |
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
- `whats_new` hides a commit message when the commit touched any file (any type) under a department the user cannot read, or when GitHub's 300-file list limit may have hidden some.
- Test your wiring with a fake GitHub: see `test/fake-github.mjs` and `test/mcp-handlers.test.mjs` in team-brain.

## Checked against

- MCP TypeScript SDK `registerTool(name, { description, inputSchema }, callback)` returning
  `{ content: [{ type: 'text', text }], isError? }`. v2 README
  (https://github.com/modelcontextprotocol/typescript-sdk, read 2026-12-10): package
  `@modelcontextprotocol/server`, `inputSchema: z.object({...})` with `zod/v4`. v1.x docs
  (https://raw.githubusercontent.com/modelcontextprotocol/typescript-sdk/v1.x/docs/server.md,
  read 2026-12-10): package `@modelcontextprotocol/sdk`, `inputSchema` is a raw shape
  (`{ weightKg: z.number() }`), zod peer dependency. Versions from `npm view` on
  2026-12-10: sdk 1.32.2, server 2.5.0. The `instructions` constructor option was not shown
  on either docs page (verify on your SDK version).
