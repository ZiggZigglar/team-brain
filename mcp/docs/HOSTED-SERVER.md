# Run the hosted brain server

This is the ready-made option: one small server for the whole company that gives everyone's
Claude the four brain tools (`search`, `read_note`, `whats_new`, `add_to_inbox`). People
sign in with their normal company account (Microsoft Entra). If you already run your own
MCP server and would rather add the tools to it, use
[ADD-TO-YOUR-MCP-SERVER.md](ADD-TO-YOUR-MCP-SERVER.md) instead.

How it works, in short:

- The server lives in `mcp/server/`. It never sees anyone's password. Claude signs the
  person in with Entra and then shows the server a short-lived pass (an access token).
- The server checks that pass on every request: that Entra signed it, that it was made for
  this server, that it is from your company's tenant, that it has not run out, and that it
  carries the brain permission (the scope). Anything else is turned away.
- The person's name, email and groups come from that pass, so the author on every fact is
  real, and the `access` map in your config decides which departments they can read.
- The server reads and writes the brain through one GitHub token that only it holds.

You need: Node.js 22.18 or newer (or Docker), an Entra admin who can register an app, a
GitHub token, and a place to run the server over HTTPS.

## 1. Register the app in Entra

In the Microsoft Entra admin center, open App registrations, then New registration.

1. Name: `Company brain`. Supported account types: "Accounts in this organizational
   directory only". Leave the redirect URI empty for now. Register.
2. Write down the **Application (client) ID** and the **Directory (tenant) ID** from the
   Overview page. These are `CLIENT_ID` and `TENANT_ID`.
3. **Expose an API.** Next to Application ID URI choose Add, and keep the suggested
   `api://<client id>`. Then Add a scope:
   - Scope name: `brain.use` (this is `REQUIRED_SCOPE`; you may pick another name).
   - Who can consent: **Admins only** (recommended). An admin then approves the brain once
     for the whole company the first time someone connects, so no other app can get people
     to hand it brain access on their own.
   - Display name and description: "Use the company brain".
4. **Make Entra send version 2 passes.** Open Manifest and set
   `"requestedAccessTokenVersion": 2` (in older manifests the field is
   `"accessTokenAcceptedVersion": 2`). Save. Without this the server refuses every pass with
   "issuer does not match this tenant (use v2 tokens)".
5. **Groups claim** (needed when your config has an `access` map). Open Token configuration,
   Add groups claim, tick "Security groups" (or "Groups assigned to the application"), and
   for the Access token choose "Group ID". The `access` map in `.team-brain/config.json` uses
   these group ids.
6. **Redirect addresses for Claude.** Open Authentication, Add a platform, Web, and add:
   - `https://claude.ai/api/mcp/auth_callback` (claude.ai on the web, desktop and mobile)
     (verify the exact address in Claude's connector help page before you rely on it;
     `https://claude.com/api/mcp/auth_callback` may also be needed)
   - For Claude Code, a local address such as `http://localhost:33418/callback`, using the
     same port you pass to `--callback-port` in part 5 (verify).
7. **A client secret for Claude** (only if your Claude setup asks for one, see part 5).
   Certificates & secrets, New client secret. Copy the value once into your Claude
   connector settings; never into either repo.
8. **Who may sign in.** In Enterprise applications, open `Company brain`, Properties, and set
   "Assignment required" to Yes, then add the people or groups who may use the brain.
9. **Pre-approve Claude's app.** Back in Expose an API, under "Authorized client
   applications", add the client id Claude uses (your own app's id if you gave Claude this
   app's id and secret) and tick the `brain.use` scope. This only skips the consent prompt
   for that app. It does **not** block other apps: any app can still ask for `brain.use`.
   Three settings are what really limit access: "Who can consent: Admins only" on the scope
   (step 3 above), so no user can let a new app in by themselves;
   "Assignment required" with only the right people or groups assigned (step 8); and
   `ALLOWED_CLIENT_IDS` (part 3), where you list the same client ids so the server turns away a
   pass made for any other app (checked against the pass's `azp` value).

### Many groups (group overage)

If someone is in more than about 200 groups, Entra leaves the group list out of the pass and
sends a pointer instead. This server does not look the list up elsewhere: it turns that person
away with a message that says so. The fix is the "Groups assigned to the application" choice in step 5 above, so the pass only lists the few groups the brain uses (this needs group assignment
on the app, which may need an Entra ID P1 license). With an empty `access` map, groups do
not matter, but an overage pass is still refused.

## 2. Make the GitHub token

Make two fine-grained GitHub tokens, the same way as the inbox token in the README ("Create
the inbox token"). Two tokens are recommended because one fine-grained token gets the same
permissions on every repo it can see:

- `BRAIN_GITHUB_TOKEN`: repository access the **inbox repo only**, Contents "Read and write".
- `BRAIN_MAIN_GITHUB_TOKEN`: repository access the **main brain repo only**, Contents
  "Read-only".

Everything else "No access" on both. The server only ever writes to the inbox repo; with two
tokens, even a fault in the server could not change the main brain.

You can also use just one token (`BRAIN_GITHUB_TOKEN` with access to both repos and Contents
"Read and write"). That works, but that token could then write to the main repo too, so a
stolen copy could change the brain directly instead of going through the inbox and the
nightly checks.

The tokens live only in your host's secret store (App Service settings, Container Apps
secrets, or an env file on the server that only admins can read). Never put them in either
repo, a chat, or a ticket.

## 3. Settings

The server reads these environment variables. `mcp/server/.env.example` lists the same names.

| Name | Needed | What it is |
| --- | --- | --- |
| `TENANT_ID` | yes | Directory (tenant) ID from part 1 |
| `CLIENT_ID` | yes | Application (client) ID from part 1 |
| `APP_ID_URI` | no | Application ID URI, default `api://<CLIENT_ID>` |
| `REQUIRED_SCOPE` | no | The scope name, default `brain.use` |
| `PUBLIC_URL` | yes | The https address people reach, with no path, for example `https://brain-mcp.bluebird.example` |
| `HOST` | no | Address to listen on, default `0.0.0.0` (right for containers); `127.0.0.1` for a try-out |
| `PORT` | no | Port inside the host, default 8080 |
| `ALLOWED_CLIENT_IDS` | no | Comma-separated client ids allowed to call (see part 1, step 9). Empty: any app your tenant lets in |
| `BRAIN_GITHUB_TOKEN` | yes | Inbox repo token from part 2 (a secret) |
| `BRAIN_MAIN_GITHUB_TOKEN` | no, recommended | Read-only main repo token from part 2 (a secret). Without it, `BRAIN_GITHUB_TOKEN` must also read the main repo |
| `BRAIN_OWNER` | yes | The GitHub organization that owns both repos |
| `BRAIN_MAIN_REPO` | yes | The main brain repo name |
| `BRAIN_INBOX_REPO` | yes | The inbox repo name |
| `BRAIN_BRANCH` | no | Default `main` |

The company config (departments, `access` map, `allowContactEmails`) is read from
`.team-brain/config.json` in the main repo when the server starts, and read again when the
copy is more than 10 minutes old. So a new department or an `access` change reaches the
server within 10 minutes, with no restart. If the file cannot be read or is broken, the
server keeps using the last good copy and writes a line in its log. If it cannot read it at
start, it does not start.

## 4. Run it over HTTPS

The connector address people add is `PUBLIC_URL` followed by `/mcp`, for example
`https://brain-mcp.bluebird.example/mcp`. It must be HTTPS.

**Try it on one computer first:**

```
cd mcp/server
npm install
HOST=127.0.0.1 npm start
```

(with the settings from part 3 in the environment; `HOST=127.0.0.1` keeps it reachable from
this computer only). The server answers at `http://localhost:8080`. `http://localhost:8080/healthz` should say `{"ok":true}`.

**With Docker** (build from the team-brain folder, because the server also uses `mcp/src`):

```
docker build -f mcp/server/Dockerfile -t team-brain-mcp .
docker run --env-file brain-mcp.env -p 8080:8080 team-brain-mcp
```

`brain-mcp.env` is your filled-in copy of `.env.example`. Keep it out of every repo and
readable only by admins.

**Where to host it.** Any of these works; pick what your IT team already uses:

- **Azure Container Apps**: push the image to your container registry, create a container
  app with external ingress on port 8080. Azure gives it an HTTPS address. Put
  `BRAIN_GITHUB_TOKEN` and `BRAIN_MAIN_GITHUB_TOKEN` in the app's secrets and the rest as environment variables.
- **Azure App Service** (Web App for Containers): the same image, with the settings under
  Configuration. HTTPS is on by default; turn on "HTTPS only".
- **Any server behind a TLS proxy** (Caddy, nginx, a load balancer): run the container or
  `npm start`, and point the proxy's HTTPS address at port 8080.

One copy of the server is enough for most companies. It keeps nothing between requests, so
you can run more than one copy behind a load balancer if you want.

## 5. Add it to Claude

Claude finds the sign-in details on its own: the server publishes them at
`/.well-known/oauth-protected-resource/mcp` (and at `/.well-known/oauth-protected-resource`),
naming your Entra tenant as the place to sign in and `api://<client id>/brain.use` as the
permission to ask for.

One open question: Claude's connectors usually register themselves with the sign-in service
automatically ("dynamic client registration"). Entra does not offer that. So Claude must be
given the app's client id (and, for claude.ai, the client secret from part 1, step 7) by hand. The
steps below assume Claude offers fields for that (verify on your plan; if it does not, Claude
cannot sign in to Entra directly and you would need a sign-in proxy in front of Entra, which
this package does not include).

**claude.ai (web, desktop and mobile).** An Owner opens Organization settings, Connectors,
Add custom connector, and enters the connector address (`https://.../mcp`). Under Advanced
settings, enter the OAuth Client ID (`CLIENT_ID`) and Client Secret (verify these fields are
offered). Each person then opens Settings, Connectors, and connects with their company
account. The connector then works in the mobile apps too. See
[adoption/docs/ROLLOUT.md](../../adoption/docs/ROLLOUT.md) for the rollout steps.

**Claude Code.**

```
claude mcp add --transport http company-brain https://brain-mcp.bluebird.example/mcp \
  --client-id <CLIENT_ID> --callback-port 33418
```

then run `/mcp` in Claude Code and choose to sign in (verify the `--client-id` and
`--callback-port` options on your Claude Code version with `claude mcp add --help`). The
callback port must match the redirect address from part 1, step 6.

If sign-in fails with an Entra error that mentions the `resource` parameter (for example
AADSTS9010010), Entra did not accept the server address that Claude sends with the sign-in.
Setting the Application ID URI to the connector address and `APP_ID_URI` to match may help
(verify; Entra only accepts https Application ID URIs on a verified domain).

## What the server answers

| Request | Answer |
| --- | --- |
| No pass | 401, with a `WWW-Authenticate: Bearer resource_metadata="..."` header that points Claude to the sign-in details |
| A pass that is forged, expired, for another app or another tenant | 401 `invalid_token`, saying which check failed |
| A good pass without the brain scope | 403 `insufficient_scope` |
| Group overage, no email-style user name in the pass, or an app not in `ALLOWED_CLIENT_IDS` | 403 with a plain message |
| A good pass | The MCP tools, as that person |

## Safety notes

- Passes are checked with Entra's published signing keys, kept in memory and fetched again
  once a day, or when a pass names a key the server has not seen (at most once a minute).
- Passes and the GitHub token are never written to the log. The log has one line per
  request: method, path and status.
- Error messages say what failed, never what the pass contained.
- The model cannot choose who it is: the user always comes from the pass. The email on a
  fact is the pass's `preferred_username` (the sign-in name). The optional `email` claim is
  never used, because a guest account can set it to any address. Guests sign in with their
  own user name, which is what appears as the author. The pass's object id (`oid`) is kept
  with the user as a stable id.
- Callers signed in as an app (no person, no scope) are turned away. Agents that save facts
  on their own should use a person's sign-in or the Forms door.

## Checked against

- MCP TypeScript SDK v2 (`@modelcontextprotocol/server` 2.5.0, `@modelcontextprotocol/node`
  2.1.2, `zod` 4.6.7, pinned in `mcp/server/package.json`), read from the installed package
  on 2026-12-10: `createMcpHandler` (a fresh server per request) with `toNodeHandler`, which
  passes `req.auth` to the tools as `ctx.http.authInfo`.
- The MCP authorization rules (protected resource metadata, RFC 9728; 401 with
  `resource_metadata`; 403 `insufficient_scope`) and Entra's v2 token claims (`iss`, `aud`,
  `tid`, `scp`, `groups`, `_claim_names`) as written above; not yet tried against a live
  tenant. Marked "(verify)": Claude's redirect addresses, the connector's client id and
  secret fields, the Claude Code options, and the `resource` parameter behavior.
