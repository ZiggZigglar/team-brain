# SharePoint publishing (optional)

team-brain can publish the approved notes to a SharePoint document library as plain HTML pages,
one folder per department, so people who never open GitHub or Claude can still read them. It is
a read-only copy. The notes in GitHub stay the source of truth, and nothing is ever read back.

Turn it on with `sharepoint.enabled: true`: answer yes to the SharePoint question in setup (or
set it in your setup answers, `team-brain.config.json`) and rerun setup, or edit
`.team-brain/config.json` in the main repo directly (setup keeps a hand edit of a setting your
answers leave out, and copies it into your answers). The workflow
`.github/workflows/sharepoint.yml` then runs at 3 AM company time (an hour after the nightly
editor) and can also be started by hand from the Actions tab.

```json
"sharepoint": { "enabled": true, "siteId": "<site id>", "driveId": "<document library drive id>", "privateSite": true }
```

The tool uses `driveId`. `siteId` is kept in the config for the admin's records and for the
one-time grant below. `privateSite` is explained under "Who can read it".

## What gets published

- Notes on the default branch whose status is `active` (a note with no status counts as active; any
  other status is not published). Drafts, archived notes, `archive/`, `log/`, `RULES.md` and `README.md` are not published.
  Each department's `INDEX.md` is published as `INDEX.html`; links between pages point at the
  `.html` files, and the index shows links to unpublished notes as plain text.
- Layout: `team-brain/company/...` and `team-brain/<department>/...` (sub-folders are kept).
- Each page is escaped HTML with a small header built from the note's front matter, no scripts and
  no remote assets (the page carries a Content-Security-Policy that forbids both). Only `http(s)`
  and relative links become links.
- Every run uploads every page again (small files, `PUT .../content`). A note that is later
  archived or deleted stays in SharePoint until an admin deletes it by hand (the tool never
  deletes).

## Who can read it

`access` in the config maps an Entra group (its object id) to departments:

```json
"access": { "11111111-2222-3333-4444-555555555555": ["sales"], "66666666-7777-8888-9999-000000000000": ["finance"] }
```

- Each group gets **read** on the folders of its departments and on `team-brain/company/` (company
  notes are readable by everyone who can read anything, the same rule the MCP server uses).
- The folder name `company` is reserved (`validateConfig` rejects a department with that name and the
  publisher skips `departments/company/` with a warning). A department that **no group maps to is not published at all** (the MCP server treats it as
  readable by nobody), and the log says so.
- The grant is `POST /drives/{driveId}/items/{itemId}/invite` with the group's object id,
  role `read`, `sendInvitation: false` (no email). It is set on the folder before any file goes
  in, and only when the group does not already have access (so a second run makes no grants).
- **Revoking, the real rule:** any direct read-only Entra group grant on a published folder that is not
  in `config.access` for that folder is removed on every run, including one an admin added by hand.
  The config is the source of truth: manage access only through config. When a group is taken out of `access` (or out of a department), the next run
  removes that group's direct, read-only grant on the folder. Only group grants are ever removed:
  never user grants, sharing links, inherited permissions, or grants with a role above read.
  `--dry-run` with the three SP_ variables set only reads from SharePoint and lists these removals.
- An **empty `access` map** means no permission calls at all: the folders simply inherit whatever
  the site gives them, and `privateSite` is not needed.

**`privateSite` (required when `access` is not empty).** The invite call keeps inherited
permissions (Graph's default, `retainInheritedPermissions: true`), so a folder is also readable
by anyone who can already read the library. The tool therefore refuses to publish anything
(department folders and `company/`) while `access` is non-empty unless `sharepoint.privateSite`
is `true`. Setting it is the admin's statement that the document library lives on a dedicated
SharePoint site that is private to the app and the mapped groups (owners only, no "everyone" or
broad member groups). The tool deliberately does not pass `retainInheritedPermissions: false`,
because removing every inherited permission could also remove the app's own access and stop the
next upload (verify). A dry run prints this caveat whenever access is restricted.

**Old copies.** After every run (and in a dry run with credentials) the tool lists files under
`team-brain/` that are not in the plan (archived or deleted notes, departments that are no longer
published) as a warning. It never deletes them.

## One-time setup by a tenant admin

1. **Create a dedicated site** (Team site or Communication site) with a document library, for
   example `Company Brain`, and keep its membership small (see above).
2. **Find the ids** (Graph Explorer or `curl` with any admin token):
   - site id: `GET https://graph.microsoft.com/v1.0/sites/{host}:/sites/{site-name}` (use the `id`);
   - drive id: `GET https://graph.microsoft.com/v1.0/sites/{siteId}/drives` (pick the library, use its `id`).
3. **Register an app** in Microsoft Entra ID (App registrations, "single tenant"). Note the
   Directory (tenant) id and Application (client) id.
4. **Give it the `Sites.Selected` application permission** (API permissions, Microsoft Graph,
   Application permissions) and click "Grant admin consent". `Sites.Selected` by itself grants no
   access to any site.
5. **Grant the app access to that one site**, the one-time step that makes `Sites.Selected` work.
   Run it as an admin with a token that has `Sites.FullControl.All` (Graph Explorer works):

   ```http
   POST https://graph.microsoft.com/v1.0/sites/{siteId}/permissions
   Content-Type: application/json

   { "roles": ["owner"], "grantedToIdentities": [ { "application": { "id": "<client id>", "displayName": "team-brain publisher" } } ] }
   ```

   Role `write` is enough to create folders and upload files, but managing permissions on a
   folder needs `owner` or `fullcontrol` on the site. Use `write` if `access` is empty, `owner`
   when you use the access map (and set `privateSite` as described above). Remove the app's access at any time with
   `DELETE /sites/{siteId}/permissions/{id}`.
6. **Create a client secret** for the app (Certificates & secrets) and copy its **value** once.
7. **Set three GitHub secrets** in the company repo (setup does this if you give it the values):
   `SP_TENANT_ID`, `SP_CLIENT_ID`, `SP_CLIENT_SECRET`. Values are never printed or written to
   disk. Rotate the client secret before it expires (the app registration shows the date); there
   is no alert when it lapses, the workflow just starts to fail with HTTP 401 `invalid_client`.
8. **Dry run** before the first real upload: Actions, "SharePoint publish", or locally
   `node tools/sharepoint.mjs --dry-run` (no secrets and no network needed). It lists every folder,
   grant and file it would touch.

Errors in the log name the step, the HTTP status and the Graph error code only, for example
`Uploading a page failed: HTTP 403 accessDenied`. Messages and secrets are never logged.
Throttling (429, 503, 504) is retried up to three times, honouring `Retry-After`.

## Known limits

- **HTML may download instead of opening.** SharePoint Online often serves `.html` files from a
  document library as a download (a security default for browser file handling) rather than
  showing the page in the browser. People can open the downloaded file, or the admin can check the
  tenant's browser file handling setting (verify for your tenant). The pages are self-contained
  so they work either way.
- Files over 250 MB would need an upload session (not used; notes are tiny).
- Pages are overwritten on every run, so edits made in SharePoint are lost.

## Doc sources (read 2026-12-10)

- Token (client credentials, `scope=https://graph.microsoft.com/.default`, error body `error` and
  `error_description`): https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-client-creds-grant-flow
- Upload (the page's example is `PUT /me/drive/root:/FolderA/FileB.txt:/content`; the tool uses the
  same path form under `/drives/{drive-id}`, which the page lists for the parent-id form; limit
  250 MB; application permission `Files.ReadWrite.All`, higher `Sites.ReadWrite.All`):
  https://learn.microsoft.com/en-us/graph/api/driveitem-put-content?view=graph-rest-1.0
- Invite (`POST /drives/{drive-id}/items/{item-id}/invite`, body `recipients`, `roles`
  `read|write`, `requireSignIn`, `sendInvitation`, `retainInheritedPermissions` default true, 207 on
  partial success; application permission `Files.ReadWrite.All`, higher `Sites.ReadWrite.All`):
  https://learn.microsoft.com/en-us/graph/api/driveitem-invite?view=graph-rest-1.0
- `driveRecipient` (`objectId`: "the unique identifier for the recipient in the directory", only one of
  email, alias, objectId): https://learn.microsoft.com/en-us/graph/api/resources/driverecipient?view=graph-rest-1.0
- List permissions (includes inherited ones with `inheritedFrom`):
  https://learn.microsoft.com/en-us/graph/api/driveitem-list-permissions?view=graph-rest-1.0
- `Sites.Selected`, the site permission grant, roles `read|write|owner|fullcontrol`, and the roles
  needed to manage permissions (`Sites.Selected` plus `owner` or `fullcontrol` for folders and files):
  https://learn.microsoft.com/en-us/graph/permissions-selected-overview

## Things to verify on the first real run

- **(verify)** The upload and invite pages list `Files.ReadWrite.All` or `Sites.ReadWrite.All` as
  the application permissions and do not list `Sites.Selected` for these two calls. The Selected
  permissions overview says an app with `Sites.Selected` plus a role on the site can work with the
  site's files, and `owner` or `fullcontrol` can manage permissions. If the invite call answers
  403 `accessDenied` with `Sites.Selected` + `owner`, use `Files.ReadWrite.All` (tenant wide, so
  weigh it) or set folder access by hand once and leave `access` empty.
- **(verify)** That `objectId` accepts an Entra security or Microsoft 365 group id in `invite`
  (the resource page says a recipient can be a group and names alias as the fallback for
  security groups; if a group id is refused, the error shows as `Granting folder access failed:
  HTTP 400 <code>`).
- **(verify)** That a group's grant appears as `grantedToV2.group.id` in the permissions list.
  If it does not, the tool re-sends the invite every night, which is harmless but noisy.
- **(verify)** That a path-based `PUT` creates no folder by itself. The tool creates every
  folder explicitly first, so it works either way.
