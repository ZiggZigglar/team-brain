#!/usr/bin/env node
// Publish approved notes to SharePoint as HTML, one folder per department. Zero dependencies.
//
//   node tools/sharepoint.mjs [--root .] [--dry-run]     render and upload
//   node tools/sharepoint.mjs gate --event <name> [--now <iso>]
//                                                        step output run=true at 3 AM company
//                                                        time when sharepoint.enabled (manual runs go)
//
// What it does (all through Microsoft Graph with an Entra app, client credentials):
//   1. Renders the notes on the checked-out default branch (active notes only; drafts, archive,
//      logs, RULES and README are not published) to HTML. Department INDEX pages are included.
//   2. Makes the folders team-brain/company and team-brain/<department>[/subfolders].
//   3. Sets read access from config.access (Entra group id -> departments): each group gets
//      read on its departments' folders, and on team-brain/company (company notes are readable
//      by everyone who can read anything, as in the MCP server). An empty access map means no
//      permission calls at all: the folders inherit whatever the site gives them.
//      Permissions are set before files go in.
//   4. Uploads each page with PUT /drives/{driveId}/root:/{path}:/content (files up to 250 MB).
//
// Secrets come from the environment (GitHub secrets): SP_TENANT_ID, SP_CLIENT_ID,
// SP_CLIENT_SECRET. They are never logged. Errors name the HTTP status and the Graph error
// code only. See adoption/docs/SHAREPOINT.md for the one-time admin setup and the doc sources.
//
// The fetch function, the sleep function and the log function are injected so tests never
// touch the network.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, CONFIG_PATH } from './lib/config.mjs';
import { listNoteFiles, listDepartments, parseNote } from './lib/notes.mjs';
import { renderPage } from './lib/markdown.mjs';
import { parseArgs, loadSettings, resolveToday } from './lib/settings.mjs';
import { isLocalTime } from './lib/schedule.mjs';
import { setOutput } from './lib/output.mjs';

const GRAPH = 'https://graph.microsoft.com/v1.0';
export const ROOT_FOLDER = 'team-brain';
const SP_HOUR = 3;
const TENANT = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
const CLIENT_ID = /^[A-Za-z0-9-]{8,64}$/;
const DRIVE_ID = /^[A-Za-z0-9!_.,-]{1,200}$/;
const GROUP_ID = /^[A-Za-z0-9-]{8,64}$/;
const SAFE_CODE = /^[A-Za-z0-9_.-]{1,64}$/;
// Characters SharePoint does not allow in a file or folder name, plus leading/trailing space or a trailing dot.
const BAD_NAME = /["*:<>?/\\|\u0000-\u001f]|^\s|\s$|\.$/;
const RETRY_STATUS = new Set([429, 503, 504]);

class GraphError extends Error {}

const enc = (path) => path.split('/').map(encodeURIComponent).join('/');
const dirOf = (p) => p.split('/').slice(0, -1).join('/');

/** Rendered files and who may read each folder. No network. */
export function planPublish(root, { access = {} } = {}) {
  const groups = Object.keys(access);
  for (const g of groups) if (!GROUP_ID.test(g)) throw new Error('config.access has a group id that is not a plain id (letters, digits and dashes)');
  const files = [];
  const warnings = [];
  const add = (source, scope, rel) => {
    const segments = rel.split('/');
    segments[segments.length - 1] = segments.at(-1).replace(/\.md$/i, '.html');
    if (segments.some((s) => BAD_NAME.test(s))) { warnings.push(`Skipped ${source}: its name cannot be used in SharePoint.`); return; }
    const text = readFileSync(join(root, source), 'utf8');
    if (/^(draft|archived)$/.test(parseNote(text).meta.status ?? '')) return;
    files.push({ scope, source, path: `${ROOT_FOLDER}/${scope}/${segments.join('/')}`, html: renderPage(text, { rewriteMdLinks: true }) });
  };
  for (const source of listNoteFiles(root)) {
    const m = /^(company|departments\/([^/]+))\/(.+)$/.exec(source);
    add(source, m[2] ?? 'company', m[3]);
  }
  for (const d of listDepartments(root)) {
    if (existsSync(join(root, 'departments', d, 'INDEX.md'))) add(`departments/${d}/INDEX.md`, d, 'INDEX.md');
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const scopeNames = [...new Set(files.map((f) => f.scope))].sort((a, b) => (a === 'company' ? -1 : b === 'company' ? 1 : a < b ? -1 : a > b ? 1 : 0));
  const scopes = scopeNames.map((scope) => ({
    scope,
    folder: `${ROOT_FOLDER}/${scope}`,
    groups: scope === 'company' ? groups : groups.filter((g) => access[g].includes(scope)),
  }));
  return { files, scopes, warnings, restricted: groups.length > 0 };
}

function checkCreds(c = {}) {
  if (typeof c.tenantId !== 'string' || !TENANT.test(c.tenantId)) throw new Error('SP_TENANT_ID is missing or not a tenant id or domain name');
  if (typeof c.clientId !== 'string' || !CLIENT_ID.test(c.clientId)) throw new Error('SP_CLIENT_ID is missing or not an application (client) id');
  if (typeof c.clientSecret !== 'string' || c.clientSecret === '') throw new Error('SP_CLIENT_SECRET is missing');
}

function errorCode(body) {
  const code = typeof body?.error === 'string' ? body.error : body?.error?.code;
  return typeof code === 'string' && SAFE_CODE.test(code) ? code : 'unknown';
}

/** One HTTP call with retries for throttling. Errors say what failed, the status and the code. */
async function call(ctx, what, method, url, { headers = {}, body, allow = [] } = {}) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await ctx.fetch(url, { method, headers, body, signal: AbortSignal.timeout(60000) });
    } catch {
      throw new GraphError(`${what} failed: network error`);
    }
    if (RETRY_STATUS.has(res.status) && attempt < 4) {
      const ra = Number.parseInt(res.headers?.get?.('retry-after') ?? '', 10);
      await ctx.sleep((Number.isFinite(ra) && ra >= 0 ? Math.min(ra, 60) : 2 ** attempt) * 1000);
      continue;
    }
    let json = null;
    try { json = await res.json(); } catch { json = null; }
    if (res.ok || allow.includes(res.status)) return { status: res.status, json };
    throw new GraphError(`${what} failed: HTTP ${res.status} ${errorCode(json)}`);
  }
}

async function getToken(ctx) {
  const { tenantId, clientId, clientSecret } = ctx.creds;
  const body = new URLSearchParams({
    client_id: clientId, client_secret: clientSecret, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials',
  }).toString();
  const { json } = await call(ctx, 'Sign-in to Microsoft Entra', 'POST', `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body,
  });
  if (typeof json?.access_token !== 'string' || json.access_token === '') throw new GraphError('Sign-in to Microsoft Entra failed: no access token');
  return json.access_token;
}

async function ensureFolder(ctx, path) {
  if (ctx.folders.has(path)) return ctx.folders.get(path);
  const drive = `/drives/${ctx.driveId}`;
  const find = async () => (await call(ctx, 'Looking up a folder', 'GET', `${GRAPH}${drive}/root:/${enc(path)}`, { headers: ctx.auth(), allow: [404] }));
  let r = await find();
  if (r.status === 404) {
    const parent = dirOf(path);
    if (parent) await ensureFolder(ctx, parent);
    const url = parent ? `${GRAPH}${drive}/root:/${enc(parent)}:/children` : `${GRAPH}${drive}/root/children`;
    r = await call(ctx, 'Creating a folder', 'POST', url, {
      headers: { ...ctx.auth(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: path.split('/').at(-1), folder: {}, '@microsoft.graph.conflictBehavior': 'fail' }),
      allow: [409],
    });
    if (r.status === 409) r = await find();
    else ctx.created++;
  }
  if (typeof r.json?.id !== 'string' || !r.json.folder) throw new GraphError('Creating a folder failed: the name is taken by a file');
  ctx.folders.set(path, r.json.id);
  return r.json.id;
}

const groupIdsOf = (perm) => [perm?.grantedToV2?.group?.id, ...(perm?.grantedToIdentitiesV2 ?? []).map((i) => i?.group?.id)]
  .filter((x) => typeof x === 'string').map((x) => x.toLowerCase());

async function grantRead(ctx, folderId, groups) {
  const drive = `/drives/${ctx.driveId}`;
  const { json } = await call(ctx, 'Reading folder permissions', 'GET', `${GRAPH}${drive}/items/${encodeURIComponent(folderId)}/permissions`, { headers: ctx.auth() });
  const have = new Set((json?.value ?? []).filter((p) => (p.roles ?? []).some((r) => ['read', 'write', 'owner'].includes(r))).flatMap(groupIdsOf));
  const missing = groups.filter((g) => !have.has(g.toLowerCase()));
  if (!missing.length) return [];
  const res = await call(ctx, 'Granting folder access', 'POST', `${GRAPH}${drive}/items/${encodeURIComponent(folderId)}/invite`, {
    headers: { ...ctx.auth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ recipients: missing.map((objectId) => ({ objectId })), roles: ['read'], requireSignIn: true, sendInvitation: false }),
  });
  const bad = (res.json?.value ?? []).find((p) => p?.error);
  if (bad) throw new GraphError(`Granting folder access failed: HTTP ${res.status} ${errorCode({ error: bad.error })}`);
  return missing;
}

/**
 * Create folders, set read access, upload. `plan` comes from planPublish.
 * @param {object} plan
 * @param {{ driveId: string, creds?: object, fetch?: Function, sleep?: Function, log?: Function, dryRun?: boolean }} o
 */
export async function publishToSharePoint(plan, { driveId, creds, fetch = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {}, dryRun = false } = {}) {
  if (typeof driveId !== 'string' || !DRIVE_ID.test(driveId)) throw new Error('sharepoint.driveId is missing or not a drive id');
  for (const w of plan.warnings ?? []) log(w);
  if (dryRun) {
    for (const s of plan.scopes) {
      log(`Would create folder ${s.folder}`);
      if (!plan.restricted) continue;
      if (s.groups.length) for (const g of s.groups) log(`Would give read access on ${s.folder} to group ${g}`);
      else log(`${s.scope}: no group in config.access can read it; inherited permissions would be left as they are`);
    }
    for (const f of plan.files) log(`Would upload ${f.path} (from ${f.source})`);
    log(`Dry run: ${plan.files.length} files in ${plan.scopes.length} folders; nothing was sent.`);
    return { dryRun: true, uploaded: 0, files: plan.files.length };
  }
  checkCreds(creds);
  const ctx = { driveId, creds, fetch, sleep, folders: new Map(), created: 0, token: null, auth: () => ({ Authorization: `Bearer ${ctx.token}` }) };
  ctx.token = await getToken(ctx);

  for (const s of plan.scopes) {
    const id = await ensureFolder(ctx, s.folder);
    if (!plan.restricted) continue;
    if (!s.groups.length) { log(`${s.scope}: no group in config.access can read it, so its inherited permissions are left as they are.`); continue; }
    const added = await grantRead(ctx, id, s.groups);
    log(`${s.folder}: read access for ${s.groups.length} group(s), ${added.length} newly granted.`);
  }
  let uploaded = 0;
  for (const f of plan.files) {
    await ensureFolder(ctx, dirOf(f.path));
    await call(ctx, 'Uploading a page', 'PUT', `${GRAPH}/drives/${driveId}/root:/${enc(f.path)}:/content`, {
      headers: { ...ctx.auth(), 'Content-Type': 'text/html' }, body: f.html,
    });
    uploaded++;
  }
  log(`Uploaded ${uploaded} pages to ${plan.scopes.length} folders (${ctx.created} folders created).`);
  return { dryRun: false, uploaded, foldersCreated: ctx.created };
}

/** Load the config, check it is on, build the plan and publish it. */
export async function runPublish(root, { env = process.env, fetch, sleep, log = (l) => process.stdout.write(`${l}\n`), dryRun = false } = {}) {
  const config = loadConfig(root);
  const sp = config.sharepoint;
  if (!sp || sp.enabled !== true) {
    log(`SharePoint publishing is not enabled (sharepoint.enabled in ${CONFIG_PATH}); nothing to do.`);
    return { skipped: true };
  }
  const plan = planPublish(root, { access: config.access });
  const creds = { tenantId: env.SP_TENANT_ID, clientId: env.SP_CLIENT_ID, clientSecret: env.SP_CLIENT_SECRET };
  if (!dryRun) {
    const missing = [['SP_TENANT_ID', creds.tenantId], ['SP_CLIENT_ID', creds.clientId], ['SP_CLIENT_SECRET', creds.clientSecret]].filter(([, v]) => !v).map(([k]) => k);
    if (missing.length) throw new Error(`Missing GitHub secrets: ${missing.join(', ')}.`);
  }
  if (!plan.files.length) { log('No published notes yet; nothing to upload.'); return { skipped: false, uploaded: 0 }; }
  return publishToSharePoint(plan, { driveId: sp.driveId, creds, fetch, sleep, log, dryRun });
}

async function main(argv) {
  const { positional, flags } = parseArgs(argv, ['root', 'event', 'now']);
  const root = typeof flags.root === 'string' ? flags.root : '.';
  if (positional[0] === 'gate') {
    const settings = loadSettings(root);
    let enabled = false;
    try { enabled = JSON.parse(readFileSync(join(root, CONFIG_PATH), 'utf8'))?.sharepoint?.enabled === true; } catch { enabled = false; }
    const now = typeof flags.now === 'string' ? new Date(flags.now) : new Date();
    let go = false, why;
    if (!enabled) why = `SharePoint publishing is not enabled (sharepoint.enabled in ${CONFIG_PATH}); skipping.`;
    else if (flags.event === 'workflow_dispatch' || isLocalTime(settings.timezone, now, { hour: SP_HOUR })) { go = true; why = `Publishing to SharePoint for ${resolveToday(undefined, settings.timezone, now)}.`; }
    else why = `Not ${SP_HOUR} AM in ${settings.timezone}; skipping.`;
    setOutput({ run: go });
    process.stdout.write(`${why}\n`);
    return 0;
  }
  await runPublish(root, { dryRun: flags['dry-run'] === true });
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { process.stderr.write(`${e.message}\n`); process.exitCode = 1; });
}
