import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmp, put, fm } from './helpers.mjs';
import { config } from './night-fixture.mjs';
import { createFakeGraph } from './fake-graph.mjs';
import { planPublish, publishToSharePoint, runPublish } from '../template/tools/sharepoint.mjs';

const CLI = fileURLToPath(new URL('../template/tools/sharepoint.mjs', import.meta.url));
const G_SALES = '11111111-aaaa-bbbb-cccc-000000000001';
const G_FIN = '22222222-aaaa-bbbb-cccc-000000000002';
const CREDS = { tenantId: 'tenant-1', clientId: 'client-1-id', clientSecret: 'TOPSECRET-client-secret' };
const noSleep = async () => {};

function company({ access = { [G_SALES]: ['sales'], [G_FIN]: ['finance'] }, sharepoint = { enabled: true, siteId: 'site-1', driveId: 'drive-1', privateSite: true } } = {}) {
  const root = tmp();
  put(root, '.team-brain/config.json', `${JSON.stringify({ ...config(), access, sharepoint }, null, 2)}\n`);
  put(root, 'departments/sales/pricing.md', `${fm()}# Pricing\n\n- 2026-12-09 (Dana Reyes, via MCP): Dry van rate is 2.40 dollars per mile.\n`);
  put(root, 'departments/sales/INDEX.md', '# Sales\n\n- [pricing.md](pricing.md): Pricing\n');
  put(root, 'departments/sales/RULES.md', '# Rules\n');
  put(root, 'departments/sales/log/2026-12.md', '- 2026-12-09 (approval): #1 approved by Marco Diaz: departments/sales/pricing.md\n');
  put(root, 'departments/sales/archive/old.md', `${fm({ status: 'archived' })}# Old\n`);
  put(root, 'departments/sales/draft.md', `${fm({ status: 'draft' })}# Draft\n`);
  put(root, 'departments/sales/accounts/big deal #1.md', `${fm()}# <script>alert(1)</script>\n\nText & more.\n`);
  put(root, 'departments/finance/billing.md', `${fm()}# Billing\n\n- 2026-11-20 (Ana Lee, via Forms): Invoices are due in 30 days.\n`);
  put(root, 'company/holidays.md', `${fm()}# Holidays\n\nClosed on New Year's Day.\n`);
  put(root, 'company/README.md', '# Company\n');
  return root;
}

test('plan: published notes only, one folder per department plus company, html paths', () => {
  const root = company();
  const plan = planPublish(root, { access: { [G_SALES]: ['sales'], [G_FIN]: ['finance'] }, privateSite: true });
  assert.deepEqual(plan.files.map((f) => f.path), [
    'team-brain/company/holidays.html',
    'team-brain/finance/billing.html',
    'team-brain/sales/INDEX.html',
    'team-brain/sales/accounts/big deal #1.html',
    'team-brain/sales/pricing.html',
  ]);
  assert.ok(plan.files.every((f) => f.html.startsWith('<!doctype html>')));
  assert.ok(!plan.files.some((f) => /draft|archive|RULES|log|README/.test(f.path)));
  const index = plan.files.find((f) => f.path === 'team-brain/sales/INDEX.html');
  assert.match(index.html, /href="pricing\.html"/);
  assert.deepEqual(plan.scopes.map((s) => [s.scope, s.groups]), [
    ['company', [G_SALES, G_FIN]],
    ['finance', [G_FIN]],
    ['sales', [G_SALES]],
  ]);
});

test('plan: rendered notes are escaped', () => {
  const root = company();
  const f = planPublish(root, { access: {} }).files.find((x) => x.source.endsWith('big deal #1.md'));
  assert.ok(!f.html.includes('<script>alert'));
  assert.match(f.html, /&lt;script&gt;/);
});

test('plan: an empty access map means no groups and no permission work', () => {
  const plan = planPublish(company({ access: {} }), { access: {} });
  assert.ok(plan.scopes.every((s) => s.groups.length === 0));
  assert.equal(plan.scopes.length, 3);
});

test('plan: file names Graph cannot store are skipped with a warning', () => {
  const root = company();
  put(root, 'departments/sales/what?.md', `${fm()}# Bad\n`);
  const plan = planPublish(root, { access: {} });
  assert.ok(!plan.files.some((f) => f.source.includes('what?')));
  assert.equal(plan.warnings.length, 1);
  assert.match(plan.warnings[0], /what\?\.md/);
});

test('publish: token request, folders, uploads, permissions from the access map', async () => {
  const root = company();
  const access = { [G_SALES]: ['sales'], [G_FIN]: ['finance'] };
  const plan = planPublish(root, { access, privateSite: true });
  const graph = createFakeGraph();
  const logs = [];
  const res = await publishToSharePoint(plan, { driveId: 'drive-1', creds: CREDS, fetch: graph.fetch, sleep: noSleep, log: (l) => logs.push(l) });

  // Token: client credentials, Graph .default scope, secret in the form body only.
  const tok = graph.calls[0];
  assert.equal(tok.url, 'https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token');
  const form = new URLSearchParams(tok.body);
  assert.equal(form.get('grant_type'), 'client_credentials');
  assert.equal(form.get('scope'), 'https://graph.microsoft.com/.default');
  assert.equal(form.get('client_id'), 'client-1-id');
  assert.equal(form.get('client_secret'), CREDS.clientSecret);
  assert.equal(tok.headers['Content-Type'], 'application/x-www-form-urlencoded');

  // Folders, created parent first.
  assert.deepEqual([...graph.folders.keys()], ['team-brain', 'team-brain/company', 'team-brain/finance', 'team-brain/sales', 'team-brain/sales/accounts']);
  // Uploads.
  assert.deepEqual([...graph.files.keys()].sort(), plan.files.map((f) => f.path).sort());
  assert.equal(graph.files.get('team-brain/sales/pricing.html').contentType, 'text/html');
  assert.equal(graph.files.get('team-brain/sales/pricing.html').body, plan.files.find((f) => f.path.endsWith('sales/pricing.html')).html);
  const put1 = graph.calls.find((c) => c.method === 'PUT' && /big%20deal%20%231/.test(c.url));
  assert.ok(put1, 'names are percent-encoded in the URL');
  // Permissions: group objectId, read role, no email sent.
  assert.deepEqual(graph.permissionsOf('team-brain/sales'), [{ group: G_SALES, roles: ['read'] }]);
  assert.deepEqual(graph.permissionsOf('team-brain/finance'), [{ group: G_FIN, roles: ['read'] }]);
  assert.deepEqual(graph.permissionsOf('team-brain/company').map((p) => p.group).sort(), [G_SALES, G_FIN].sort());
  const invites = graph.bodies(/\/invite$/);
  assert.equal(invites.length, 3);
  for (const b of invites) {
    assert.deepEqual(b.roles, ['read']);
    assert.equal(b.sendInvitation, false);
    assert.equal(b.requireSignIn, true);
  }
  // Permissions are set before the files go in.
  const firstPut = graph.calls.findIndex((c) => c.method === 'PUT');
  const lastInvite = graph.calls.map((c) => c.url).findLastIndex((u) => u.endsWith('/invite'));
  assert.ok(lastInvite < firstPut);
  assert.equal(res.uploaded, plan.files.length);
  assert.ok(!logs.join('\n').includes('TOPSECRET') && !logs.join('\n').includes('fake-access-token'));
});

test('publish: a second run changes nothing about permissions and creates no folders', async () => {
  const root = company();
  const plan = planPublish(root, { access: { [G_SALES]: ['sales'], [G_FIN]: ['finance'] }, privateSite: true });
  const graph = createFakeGraph();
  const o = { driveId: 'drive-1', creds: CREDS, fetch: graph.fetch, sleep: noSleep, log: () => {} };
  await publishToSharePoint(plan, o);
  const before = graph.calls.length;
  await publishToSharePoint(plan, o);
  const second = graph.calls.slice(before);
  assert.equal(second.filter((c) => c.url.endsWith('/invite')).length, 0);
  assert.equal(second.filter((c) => c.method === 'POST').length, 1, 'only the token request is a POST');
  assert.equal(second.filter((c) => c.method === 'PUT').length, plan.files.length);
});

test('publish: an empty access map leaves permissions alone (no permission calls at all)', async () => {
  const root = company({ access: {} });
  const plan = planPublish(root, { access: {} });
  const graph = createFakeGraph();
  await publishToSharePoint(plan, { driveId: 'drive-1', creds: CREDS, fetch: graph.fetch, sleep: noSleep, log: () => {} });
  assert.ok(!graph.calls.some((c) => /permissions|invite/.test(c.url)));
  assert.ok(graph.files.size > 0);
});

test('plan: with a non-empty access map a department no group maps to is left out with a warning', async () => {
  const root = company();
  const plan = planPublish(root, { access: { [G_SALES]: ['sales'] }, privateSite: true });
  assert.ok(!plan.files.some((f) => f.scope === 'finance'));
  assert.deepEqual(plan.scopes.map((s) => s.scope), ['company', 'sales']);
  assert.ok(plan.warnings.some((w) => /finance/.test(w) && /no group/i.test(w)));
  const graph = createFakeGraph();
  await publishToSharePoint(plan, { driveId: 'drive-1', creds: CREDS, fetch: graph.fetch, sleep: noSleep, log: () => {} });
  assert.ok(![...graph.folders.keys()].some((k) => k.includes('finance')));
  assert.ok(![...graph.files.keys()].some((k) => k.includes('finance')));
});

test('privateSite: a restricted access map refuses to publish anything unless the admin confirmed a private site', async () => {
  const root = company();
  const access = { [G_SALES]: ['sales'], [G_FIN]: ['finance'] };
  const plan = planPublish(root, { access });
  assert.equal(plan.files.length, 0);
  assert.match(plan.blocked, /privateSite/);
  const graph = createFakeGraph();
  await assert.rejects(publishToSharePoint(plan, { driveId: 'drive-1', creds: CREDS, fetch: graph.fetch, sleep: noSleep, log: () => {} }), /privateSite/);
  assert.equal(graph.calls.length, 0);
  const logs = [];
  await publishToSharePoint(plan, { dryRun: true, driveId: 'drive-1', log: (l) => logs.push(l) });
  assert.match(logs.join('\n'), /privateSite/);
  // company/ follows the same rule; with an empty map nothing is blocked
  assert.equal(planPublish(root, { access: {} }).blocked, null);
  assert.ok(planPublish(root, { access, privateSite: true }).files.some((f) => f.scope === 'company'));
  const off = company({ sharepoint: { enabled: true, siteId: 's', driveId: 'drive-1' } });
  await assert.rejects(runPublish(off, { env: { SP_TENANT_ID: 'tenant-1', SP_CLIENT_ID: 'client-1-id', SP_CLIENT_SECRET: 'x' }, fetch: graph.fetch, sleep: noSleep, log: () => {} }), /privateSite/);
});

test('dry run prints the inheritance caveat whenever access is restricted', async () => {
  const plan = planPublish(company(), { access: { [G_SALES]: ['sales'] }, privateSite: true });
  const logs = [];
  await publishToSharePoint(plan, { dryRun: true, driveId: 'drive-1', log: (l) => logs.push(l) });
  assert.match(logs.join('\n'), /inherit/i);
});

test('revoking: direct read grants for groups no longer mapped are removed; user, link, inherited and write grants are kept', async () => {
  const root = company();
  const G_OLD = '33333333-aaaa-bbbb-cccc-000000000003';
  const G_INH = '44444444-aaaa-bbbb-cccc-000000000004';
  const G_ADM = '55555555-aaaa-bbbb-cccc-000000000005';
  const plan = planPublish(root, { access: { [G_SALES]: ['sales'], [G_FIN]: ['finance'] }, privateSite: true });
  const graph = createFakeGraph();
  graph.seedFolder('team-brain/sales', [
    { id: 'p-old', roles: ['read'], grantedToV2: { group: { id: G_OLD } } },
    { id: 'p-inh', roles: ['read'], inheritedFrom: { id: 'x' }, grantedToV2: { group: { id: G_INH } } },
    { id: 'p-adm', roles: ['write'], grantedToV2: { group: { id: G_ADM } } },
    { id: 'p-user', roles: ['read'], grantedToV2: { user: { id: 'u1' } } },
    { id: 'p-link', roles: ['read'], link: { type: 'view' } },
    { id: 'p-fin', roles: ['read'], grantedToV2: { group: { id: G_FIN } } },
  ]);
  const logs = [];
  await publishToSharePoint(plan, { driveId: 'drive-1', creds: CREDS, fetch: graph.fetch, sleep: noSleep, log: (l) => logs.push(l) });
  const deleted = graph.calls.filter((c) => c.method === 'DELETE').map((c) => c.url.split('/').at(-1));
  assert.deepEqual(deleted.sort(), ['p-fin', 'p-old']);
  assert.match(logs.join('\n'), /removed 2/i);
});

test('stale remote files under team-brain are reported and never deleted, in dry and real runs', async () => {
  const root = company({ access: {} });
  const plan = planPublish(root, { access: {} });
  const graph = createFakeGraph();
  graph.seedFolder('team-brain/sales');
  graph.seedFile('team-brain/sales/old-note.html');
  graph.seedFile('team-brain/sales/pricing.html');
  const logs = [];
  await publishToSharePoint(plan, { driveId: 'drive-1', creds: CREDS, fetch: graph.fetch, sleep: noSleep, log: (l) => logs.push(l) });
  assert.match(logs.join('\n'), /not in the plan.*team-brain\/sales\/old-note\.html/s);
  assert.ok(!logs.join('\n').includes('sales/pricing.html is not'));
  assert.ok(graph.files.has('team-brain/sales/old-note.html'));
  assert.ok(!graph.calls.some((c) => c.method === 'DELETE'));

  const g2 = createFakeGraph();
  g2.seedFolder('team-brain/sales');
  g2.seedFile('team-brain/sales/old-note.html');
  const logs2 = [];
  const env = { SP_TENANT_ID: 'tenant-1', SP_CLIENT_ID: 'client-1-id', SP_CLIENT_SECRET: 'x' };
  await runPublish(root, { env, dryRun: true, fetch: g2.fetch, sleep: noSleep, log: (l) => logs2.push(l) });
  assert.match(logs2.join('\n'), /old-note\.html/);
  assert.ok(g2.calls.every((c) => c.method === 'GET' || c.url.includes('/oauth2/')), 'a dry run with credentials only reads');
});

test('the status filter publishes only active notes (a missing status counts as active)', () => {
  const root = company({ access: {} });
  put(root, 'departments/sales/nostatus.md', '# No front matter\n');
  put(root, 'departments/sales/odd.md', `${fm({ status: 'weird' })}# Odd\n`);
  const names = planPublish(root, { access: {} }).files.map((f) => f.path);
  assert.ok(names.includes('team-brain/sales/nostatus.html'));
  assert.ok(!names.includes('team-brain/sales/odd.html'));
  assert.ok(!names.some((n) => /draft/.test(n)));
});

test('a department INDEX does not link to notes that are not published', () => {
  const root = company({ access: {} });
  put(root, 'departments/sales/INDEX.md', '# Sales\n\n- [pricing.md](pricing.md): Pricing\n- [draft.md](draft.md): Draft\n- [old.md](archive/old.md): Old\n- [web](https://a.example/x.md)\n');
  const idx = planPublish(root, { access: {} }).files.find((f) => f.path === 'team-brain/sales/INDEX.html').html;
  assert.match(idx, /href="pricing\.html"/);
  assert.ok(!/draft\.html|archive/.test(idx));
  assert.match(idx, /draft\.md/);
  assert.match(idx, /href="https:\/\/a\.example\/x\.md"/);
});
test('dry run lists what would be uploaded and never calls fetch', async () => {
  const root = company();
  const plan = planPublish(root, { access: { [G_SALES]: ['sales'], [G_FIN]: ['finance'] }, privateSite: true });
  const logs = [];
  const res = await publishToSharePoint(plan, { dryRun: true, driveId: 'drive-1', fetch: async () => { throw new Error('network!'); }, log: (l) => logs.push(l) });
  const text = logs.join('\n');
  for (const f of plan.files) assert.ok(text.includes(f.path), f.path);
  assert.match(text, /team-brain\/sales.*read.*11111111/s);
  assert.equal(res.dryRun, true);
});

test('errors carry the HTTP status and Graph error code only, never a message or a secret', async () => {
  const root = company();
  const plan = planPublish(root, { access: {} });
  const bad = { status: 403, body: { error: { code: 'accessDenied', message: 'TOPSECRET-client-secret leaked here' } } };
  const graph = createFakeGraph({ failures: { upload: [bad] } });
  await assert.rejects(
    publishToSharePoint(plan, { driveId: 'drive-1', creds: CREDS, fetch: graph.fetch, sleep: noSleep, log: () => {} }),
    (e) => /HTTP 403/.test(e.message) && /accessDenied/.test(e.message) && !/TOPSECRET|leaked|fake-access-token|bluebird/i.test(e.message),
  );
  const tokenFail = createFakeGraph({ failures: { token: [{ status: 401, body: { error: 'invalid_client', error_description: 'AADSTS7000215: TOPSECRET-client-secret is wrong' } }] } });
  await assert.rejects(
    publishToSharePoint(plan, { driveId: 'drive-1', creds: CREDS, fetch: tokenFail.fetch, sleep: noSleep, log: () => {} }),
    (e) => /HTTP 401/.test(e.message) && /invalid_client/.test(e.message) && !/TOPSECRET|AADSTS/.test(e.message),
  );
  const throws = async () => { throw new Error('connect ECONNREFUSED with TOPSECRET-client-secret'); };
  await assert.rejects(
    publishToSharePoint(plan, { driveId: 'drive-1', creds: CREDS, fetch: throws, sleep: noSleep, log: () => {} }),
    (e) => /network/i.test(e.message) && !/TOPSECRET/.test(e.message),
  );
});

test('throttling (429) is retried after the wait the service asks for', async () => {
  const root = company({ access: {} });
  const plan = planPublish(root, { access: {} });
  const graph = createFakeGraph({ failures: { upload: [{ status: 429, body: { error: { code: 'activityLimitReached', message: 'slow down' } }, headers: { 'Retry-After': '2' } }] } });
  const waits = [];
  const res = await publishToSharePoint(plan, { driveId: 'drive-1', creds: CREDS, fetch: graph.fetch, sleep: async (ms) => { waits.push(ms); }, log: () => {} });
  assert.deepEqual(waits, [2000]);
  assert.equal(res.uploaded, plan.files.length);
});

test('bad credentials are rejected before any request', async () => {
  const plan = planPublish(company({ access: {} }), { access: {} });
  const fetch = async () => { throw new Error('should not be called'); };
  for (const creds of [{ ...CREDS, tenantId: 'a/../b' }, { ...CREDS, clientSecret: '' }, { ...CREDS, clientId: 'x y' }]) {
    await assert.rejects(publishToSharePoint(plan, { driveId: 'drive-1', creds, fetch, sleep: noSleep, log: () => {} }), /SP_/);
  }
  await assert.rejects(publishToSharePoint(plan, { driveId: 'bad id/..', creds: CREDS, fetch, sleep: noSleep, log: () => {} }), /driveId/);
});

test('runPublish: off when sharepoint is disabled; missing secrets named but never valued', async () => {
  const off = company({ sharepoint: { enabled: false } });
  const logs = [];
  const r = await runPublish(off, { env: {}, fetch: async () => { throw new Error('no'); }, log: (l) => logs.push(l) });
  assert.equal(r.skipped, true);
  assert.match(logs.join('\n'), /not enabled/i);

  const on = company();
  await assert.rejects(runPublish(on, { env: { SP_TENANT_ID: 'tenant-1' }, fetch: async () => {}, log: () => {} }), (e) => /SP_CLIENT_ID/.test(e.message) && /SP_CLIENT_SECRET/.test(e.message) && !/tenant-1/.test(e.message));

  // dry run needs no secrets
  const dry = await runPublish(on, { env: {}, dryRun: true, fetch: async () => { throw new Error('no'); }, log: (l) => logs.push(l) });
  assert.equal(dry.dryRun, true);
});

test('runPublish end to end with the fake', async () => {
  const root = company();
  const graph = createFakeGraph();
  const env = { SP_TENANT_ID: 'tenant-1', SP_CLIENT_ID: 'client-1-id', SP_CLIENT_SECRET: 'TOPSECRET-client-secret' };
  const r = await runPublish(root, { env, fetch: graph.fetch, sleep: noSleep, log: () => {} });
  assert.equal(r.uploaded, 5);
  assert.ok(graph.files.has('team-brain/company/holidays.html'));
});

test('CLI: gate answers by config and hour; dry run needs no network and no secrets', () => {
  const root = company();
  const env = { ...process.env };
  for (const k of ['SP_TENANT_ID', 'SP_CLIENT_ID', 'SP_CLIENT_SECRET']) delete env[k];
  const gate = (extra) => spawnSync(process.execPath, [CLI, 'gate', '--root', root, ...extra], { env, encoding: 'utf8' });
  assert.match(gate(['--event', 'workflow_dispatch']).stdout, /Publishing/);
  assert.match(gate(['--event', 'schedule', '--now', '2026-12-10T03:10:00Z']).stdout, /Publishing/); // config tz is UTC: 3 AM
  assert.match(gate(['--event', 'schedule', '--now', '2026-12-10T05:10:00Z']).stdout, /Not 3 AM/);
  const off = company({ sharepoint: { enabled: false } });
  assert.match(spawnSync(process.execPath, [CLI, 'gate', '--root', off, '--event', 'workflow_dispatch'], { env, encoding: 'utf8' }).stdout, /not enabled/i);

  const dry = spawnSync(process.execPath, [CLI, '--root', root, '--dry-run'], { env, encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /team-brain\/sales\/pricing\.html/);
  const real = spawnSync(process.execPath, [CLI, '--root', root], { env, encoding: 'utf8' });
  assert.equal(real.status, 1);
  assert.match(real.stderr, /SP_TENANT_ID/);
});

test('plan: departments/company is skipped with a warning and never reaches team-brain/company', () => {
  const root = company({ access: {} });
  put(root, 'departments/company/secret.md', `${fm()}# Secret\n`);
  put(root, 'departments/company/INDEX.md', '# Index\n');
  const plan = planPublish(root, { access: {} });
  assert.ok(!plan.files.some((f) => f.source.startsWith('departments/company/')));
  assert.ok(plan.warnings.some((w) => /departments\/company/.test(w) && /reserved/i.test(w)));
  const restricted = planPublish(root, { access: { [G_SALES]: ['sales'] }, privateSite: true });
  assert.ok(!restricted.files.some((f) => f.source.startsWith('departments/company/')));
});

test('dry run states the revocation rule', async () => {
  const plan = planPublish(company(), { access: { [G_SALES]: ['sales'] }, privateSite: true });
  const logs = [];
  await publishToSharePoint(plan, { dryRun: true, driveId: 'drive-1', log: (l) => logs.push(l) });
  assert.match(logs.join('\n'), /any direct read-only group grant not in config\.access is removed every run; manage access only through config/);
});
