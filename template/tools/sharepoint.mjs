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
import { join, posix } from 'node:path';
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

/**
 * Rendered files and who may read each folder. No network.
 * With a non-empty `access` map: a department no group maps to is left out (the MCP server treats
 * it as readable by nobody), and nothing is published at all unless `privateSite` is true (the
 * admin confirms the site is private to the app and the mapped groups, because folder grants
 * keep inherited permissions).
 */
export function planPublish(root, { access = {}, privateSite = false } = {}) {
  const groups = Object.keys(access);
  for (const g of groups) if (!GROUP_ID.test(g)) throw new Error('config.access has a group id that is not a plain id (letters, digits and dashes)');
  const restricted = groups.length > 0;
  const warnings = [];
  if (restricted && privateSite !== true) {
    return {
      files: [], scopes: [], warnings, restricted, privateSite: false,
      blocked: 'Refusing to publish: config.access is not empty, so the SharePoint site must be private to the app and the mapped groups, and sharepoint.privateSite is not true. Confirm the site is private, then set sharepoint.privateSite to true (see adoption/docs/SHAREPOINT.md).',
    };
  }
  // Phase 1: the notes that will be published (active, usable names, readable by some group).
  const candidates = [];
  let reserved = false;
  const consider = (source, scope, rel) => {
    const segments = rel.split('/');
    segments[segments.length - 1] = segments.at(-1).replace(/\.md$/i, '.html');
    if (segments.some((s) => BAD_NAME.test(s))) { warnings.push(`Skipped ${source}: its name cannot be used in SharePoint.`); return; }
    const text = readFileSync(join(root, source), 'utf8');
    if ((parseNote(text).meta.status ?? 'active') !== 'active') return;
    candidates.push({ scope, source, path: `${ROOT_FOLDER}/${scope}/${segments.join('/')}`, text });
  };
  for (const source of listNoteFiles(root)) {
    const m = /^(company|departments\/([^/]+))\/(.+)$/.exec(source);
    if (m[2] === 'company') { reserved = true; continue; }
    consider(source, m[2] ?? 'company', m[3]);
  }
  if (reserved) warnings.push('Skipped departments/company: "company" is a reserved name (it would collide with the company-wide folder).');
  const noGroup = new Set();
  const kept = candidates.filter((c) => {
    if (!restricted || c.scope === 'company' || groups.some((g) => access[g].includes(c.scope))) return true;
    noGroup.add(c.scope);
    return false;
  });
  for (const d of [...noGroup].sort()) warnings.push(`Skipped department ${d}: no group in config.access maps to it, so nobody may read it.`);
  const published = new Set(kept.map((c) => c.source));
  // Phase 2: department INDEX pages, then render. An INDEX never links to unpublished notes.
  const entries = [...kept];
  for (const d of listDepartments(root)) {
    if (d === 'company' || noGroup.has(d) || !existsSync(join(root, 'departments', d, 'INDEX.md'))) continue;
    if (!kept.some((c) => c.scope === d)) continue;
    const before = candidates.length;
    consider(`departments/${d}/INDEX.md`, d, 'INDEX.md');
    if (candidates.length > before) entries.push(candidates.at(-1));
  }
  const files = entries.map((c) => {
    const dir = c.source.split('/').slice(0, -1).join('/');
    const linkFilter = c.source.endsWith('/INDEX.md') && c.scope !== 'company' ? (href) => {
      if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(href) || href.startsWith('#') || href.startsWith('/')) return true;
      const target = href.split(/[?#]/, 1)[0];
      if (!/\.md$/i.test(target)) return true;
      let decoded = target;
      try { decoded = decodeURI(target); } catch { /* keep as is */ }
      return published.has(posix.normalize(posix.join(dir, decoded)));
    } : undefined;
    return { scope: c.scope, source: c.source, path: c.path, html: renderPage(c.text, { rewriteMdLinks: true, linkFilter }) };
  });
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const scopeNames = [...new Set(files.map((f) => f.scope))].sort((a, b) => (a === 'company' ? -1 : b === 'company' ? 1 : a < b ? -1 : a > b ? 1 : 0));
  const scopes = scopeNames.map((scope) => ({
    scope,
    folder: `${ROOT_FOLDER}/${scope}`,
    groups: scope === 'company' ? groups : groups.filter((g) => access[g].includes(scope)),
  }));
  return { files, scopes, warnings, restricted, privateSite: true, blocked: null };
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

/** Direct (not inherited) group grants that only give read: the ones this tool may add and remove. */
const directReadGroup = (p) => {
  if (p?.inheritedFrom || p?.link || !Array.isArray(p?.roles) || p.roles.length === 0 || !p.roles.every((r) => r === 'read')) return null;
  const id = p?.grantedToV2?.group?.id;
  return typeof id === 'string' && typeof p.id === 'string' ? { id, permId: p.id } : null;
};

async function readPermissions(ctx, folderId) {
  const drive = `/drives/${ctx.driveId}`;
  const { json } = await call(ctx, 'Reading folder permissions', 'GET', `${GRAPH}${drive}/items/${encodeURIComponent(folderId)}/permissions`, { headers: ctx.auth() });
  return json?.value ?? [];
}

/** Which groups still need a grant, and which direct read grants are for groups no longer mapped. */
function diffAccess(perms, groups) {
  const want = new Set(groups.map((g) => g.toLowerCase()));
  const have = new Set(perms.filter((p) => (p.roles ?? []).some((r) => ['read', 'write', 'owner'].includes(r))).flatMap(groupIdsOf));
  const missing = groups.filter((g) => !have.has(g.toLowerCase()));
  const extra = perms.map(directReadGroup).filter((d) => d && !want.has(d.id.toLowerCase()));
  return { missing, extra };
}

async function grantRead(ctx, folderId, missing) {
  if (!missing.length) return;
  const drive = `/drives/${ctx.driveId}`;
  const res = await call(ctx, 'Granting folder access', 'POST', `${GRAPH}${drive}/items/${encodeURIComponent(folderId)}/invite`, {
    headers: { ...ctx.auth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ recipients: missing.map((objectId) => ({ objectId })), roles: ['read'], requireSignIn: true, sendInvitation: false }),
  });
  const bad = (res.json?.value ?? []).find((p) => p?.error);
  if (bad) throw new GraphError(`Granting folder access failed: HTTP ${res.status} ${errorCode({ error: bad.error })}`);
}

async function revokeRead(ctx, folderId, extra) {
  for (const e of extra) {
    await call(ctx, 'Removing folder access', 'DELETE', `${GRAPH}/drives/${ctx.driveId}/items/${encodeURIComponent(folderId)}/permissions/${encodeURIComponent(e.permId)}`, { headers: ctx.auth() });
  }
}

/** Existing folder id, or null (never creates). */
async function findFolder(ctx, path) {
  const r = await call(ctx, 'Looking up a folder', 'GET', `${GRAPH}/drives/${ctx.driveId}/root:/${enc(path)}`, { headers: ctx.auth(), allow: [404] });
  return r.status === 200 && r.json?.folder ? r.json.id : null;
}

/** Every file path under a remote folder (follows paging). */
async function remoteFiles(ctx, path, out = []) {
  let url = `${GRAPH}/drives/${ctx.driveId}/root:/${enc(path)}:/children`;
  while (url) {
    const r = await call(ctx, 'Listing a folder', 'GET', url, { headers: ctx.auth(), allow: [404] });
    if (r.status === 404) return out;
    for (const it of r.json?.value ?? []) {
      if (typeof it?.name !== 'string') continue;
      if (it.folder) await remoteFiles(ctx, `${path}/${it.name}`, out);
      else out.push(`${path}/${it.name}`);
    }
    const next = r.json?.['@odata.nextLink'];
    url = typeof next === 'string' && next.startsWith(`${GRAPH}/`) ? next : null;
  }
  return out;
}

async function warnStale(ctx, plan, log) {
  const planned = new Set(plan.files.map((f) => f.path));
  const stale = (await remoteFiles(ctx, ROOT_FOLDER)).filter((p) => !planned.has(p)).sort();
  if (stale.length) log(`${stale.length} file(s) under ${ROOT_FOLDER}/ are not in the plan (old copies; nothing is deleted, remove them by hand if unwanted): ${stale.join(', ')}`);
}

const CAVEAT = 'Folder grants keep inherited permissions, so everyone who can already read the library can read these folders too; sharepoint.privateSite: true says the site is private to the app and the mapped groups.';

/**
 * Create folders, set read access, upload. `plan` comes from planPublish.
 * A dry run sends nothing; given credentials it only reads (finds grants to remove and old files).
 * @param {object} plan
 * @param {{ driveId: string, creds?: object, fetch?: Function, sleep?: Function, log?: Function, dryRun?: boolean }} o
 */
export async function publishToSharePoint(plan, { driveId, creds, fetch = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {}, dryRun = false } = {}) {
  if (typeof driveId !== 'string' || !DRIVE_ID.test(driveId)) throw new Error('sharepoint.driveId is missing or not a drive id');
  for (const w of plan.warnings ?? []) log(w);
  if (plan.blocked) {
    if (dryRun) { log(`Dry run: ${plan.blocked}`); return { dryRun: true, uploaded: 0, files: 0 }; }
    throw new Error(plan.blocked);
  }
  const ctx = { driveId, creds, fetch, sleep, folders: new Map(), created: 0, token: null, auth: () => ({ Authorization: `Bearer ${ctx.token}` }) };
  if (dryRun) {
    if (plan.restricted) log(`Caveat: ${CAVEAT}`);
    for (const s of plan.scopes) {
      log(`Would create folder ${s.folder}`);
      if (!plan.restricted) continue;
      for (const g of s.groups) log(`Would give read access on ${s.folder} to group ${g}`);
      log(`Revocation rule on ${s.folder}: any direct read-only group grant not in config.access is removed every run; manage access only through config (user, link, inherited and write grants are never touched).`);
    }
    for (const f of plan.files) log(`Would upload ${f.path} (from ${f.source})`);
    log(`Dry run: ${plan.files.length} files in ${plan.scopes.length} folders; nothing was sent.`);
    if (creds && creds.tenantId && creds.clientId && creds.clientSecret) {
      checkCreds(creds);
      ctx.token = await getToken(ctx);
      if (plan.restricted) {
        for (const s of plan.scopes) {
          const id = await findFolder(ctx, s.folder);
          if (!id) continue;
          const { extra } = diffAccess(await readPermissions(ctx, id), s.groups);
          for (const e of extra) log(`Would remove the read grant for group ${e.id} on ${s.folder}`);
        }
      }
      await warnStale(ctx, plan, log);
    }
    return { dryRun: true, uploaded: 0, files: plan.files.length };
  }
  checkCreds(creds);
  ctx.token = await getToken(ctx);

  for (const s of plan.scopes) {
    const id = await ensureFolder(ctx, s.folder);
    if (!plan.restricted) continue;
    const { missing, extra } = diffAccess(await readPermissions(ctx, id), s.groups);
    await grantRead(ctx, id, missing);
    await revokeRead(ctx, id, extra);
    log(`${s.folder}: read access for ${s.groups.length} group(s), ${missing.length} newly granted, removed ${extra.length}.`);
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
  await warnStale(ctx, plan, log);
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
  const plan = planPublish(root, { access: config.access, privateSite: sp.privateSite === true });
  const creds = { tenantId: env.SP_TENANT_ID, clientId: env.SP_CLIENT_ID, clientSecret: env.SP_CLIENT_SECRET };
  const haveCreds = creds.tenantId && creds.clientId && creds.clientSecret;
  if (!dryRun && !plan.blocked) {
    const missing = [['SP_TENANT_ID', creds.tenantId], ['SP_CLIENT_ID', creds.clientId], ['SP_CLIENT_SECRET', creds.clientSecret]].filter(([, v]) => !v).map(([k]) => k);
    if (missing.length) throw new Error(`Missing GitHub secrets: ${missing.join(', ')}.`);
  }
  if (!plan.blocked && !plan.files.length) { log('No published notes yet; nothing to upload.'); return { skipped: false, uploaded: 0 }; }
  return publishToSharePoint(plan, { driveId: sp.driveId, creds: dryRun && !haveCreds ? undefined : creds, fetch, sleep, log, dryRun });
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
