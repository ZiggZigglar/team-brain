import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { createVerifier } from '../mcp/server/src/auth.ts';
import { createApp, bearerToken } from '../mcp/server/src/app.ts';
import { loadSettings, createConfigCache, makeGetContext, CONFIG_MAX_AGE_MS } from '../mcp/server/src/context.ts';
import { TENANT, CLIENT, NOW_MS, makeKey, goodClaims, signToken, fakeEntra } from './entra-fixture.mjs';
import { fakeGithub } from './fake-github.mjs';

const key = makeKey('k1');
const resource = { publicUrl: 'https://brain-mcp.bluebird.example', tenantId: TENANT, fullScope: `api://${CLIENT}/brain.use` };
const SAMPLE_CONFIG = readFileSync(new URL('../examples/sample-company/repo/.team-brain/config.json', import.meta.url), 'utf8');

/** Start the app on a free local port with a stand-in MCP handler that echoes req.auth (minus the token). */
async function start(t) {
  const entra = fakeEntra([key]);
  const verifier = createVerifier({ tenantId: TENANT, audiences: [CLIENT], requiredScope: 'brain.use', fetch: entra.fetch, now: () => NOW_MS });
  const lines = [];
  const app = createApp({
    resource,
    verify: verifier.verify,
    log: (l) => lines.push(l),
    mcp: async (req, res) => {
      const { token, ...rest } = req.auth;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ hasToken: typeof token === 'string', ...rest }));
    },
  });
  const server = createServer((req, res) => { void app(req, res); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, lines };
}

test('serves the protected resource metadata at both well-known paths', async (t) => {
  const { base } = await start(t);
  for (const p of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
    const r = await fetch(base + p);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.resource, 'https://brain-mcp.bluebird.example/mcp');
    assert.deepEqual(j.authorization_servers, [`https://login.microsoftonline.com/${TENANT}/v2.0`]);
  }
});

test('an unauthenticated request gets 401 with the resource_metadata header', async (t) => {
  const { base } = await start(t);
  const r = await fetch(`${base}/mcp`, { method: 'POST', body: '{}' });
  assert.equal(r.status, 401);
  assert.equal(r.headers.get('www-authenticate'),
    `Bearer resource_metadata="https://brain-mcp.bluebird.example/.well-known/oauth-protected-resource/mcp", scope="api://${CLIENT}/brain.use"`);
});

test('a bad token gets 401 invalid_token, a token without the scope 403, and neither is logged', async (t) => {
  const { base, lines } = await start(t);
  const expired = signToken(key, goodClaims({ exp: NOW_MS / 1000 - 3600 }));
  const r1 = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${expired}` } });
  assert.equal(r1.status, 401);
  assert.match(r1.headers.get('www-authenticate'), /error="invalid_token", error_description="token has expired"/);
  const noScope = signToken(key, goodClaims({ scp: 'User.Read' }));
  const r2 = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${noScope}` } });
  assert.equal(r2.status, 403);
  assert.match(r2.headers.get('www-authenticate'), /error="insufficient_scope"/);
  await new Promise((r) => setImmediate(r));
  const all = lines.join('\n');
  assert.ok(!all.includes(expired.split('.')[1]) && !all.includes(noScope.split('.')[1]));
  assert.match(all, /POST \/mcp 401/);
});

test('group overage is a 403 with a clear message', async (t) => {
  const { base } = await start(t);
  const tok = signToken(key, goodClaims({ groups: undefined, _claim_names: { groups: 'src1' } }));
  const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${tok}` } });
  assert.equal(r.status, 403);
  assert.match((await r.json()).error_description, /too many groups/);
});

test('a good token reaches the MCP handler with the signed-in user on req.auth', async (t) => {
  const { base } = await start(t);
  const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${signToken(key)}` } });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.hasToken, true);
  assert.deepEqual(j.scopes, ['brain.use']);
  assert.equal(j.clientId, 'client-app');
  assert.deepEqual(j.extra.user, { name: 'Dana Reyes', email: 'dana@bluebird.example', groups: ['g-sales'] });
});

test('other paths are 404 and the health check answers', async (t) => {
  const { base } = await start(t);
  assert.equal((await fetch(`${base}/`)).status, 404);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
});

test('bearerToken reads only a Bearer header', () => {
  assert.equal(bearerToken({ headers: { authorization: 'Bearer abc.def.ghi' } }), 'abc.def.ghi');
  assert.equal(bearerToken({ headers: { authorization: 'Basic abc' } }), null);
  assert.equal(bearerToken({ headers: {} }), null);
});

const ENV = {
  TENANT_ID: TENANT, CLIENT_ID: CLIENT, PUBLIC_URL: 'https://brain-mcp.bluebird.example/',
  BRAIN_GITHUB_TOKEN: 'gh-test-value', BRAIN_OWNER: 'bluebird', BRAIN_MAIN_REPO: 'brain', BRAIN_INBOX_REPO: 'brain-inbox',
};

test('loadSettings fills defaults and builds the audiences and full scope', () => {
  const s = loadSettings(ENV);
  assert.deepEqual(s.audiences, [CLIENT, `api://${CLIENT}`]);
  assert.equal(s.fullScope, `api://${CLIENT}/brain.use`);
  assert.equal(s.publicUrl, 'https://brain-mcp.bluebird.example');
  assert.equal(s.port, 8080);
  assert.equal(s.host, '0.0.0.0');
  assert.deepEqual(s.allowedClientIds, []);
  assert.deepEqual(s.github, { token: 'gh-test-value', owner: 'bluebird', mainRepo: 'brain', inboxRepo: 'brain-inbox', branch: 'main' });
  const two = loadSettings({ ...ENV, BRAIN_MAIN_GITHUB_TOKEN: 'gh-main-value', HOST: '127.0.0.1', ALLOWED_CLIENT_IDS: `${CLIENT}, ${TENANT}` });
  assert.equal(two.github.mainToken, 'gh-main-value');
  assert.equal(two.host, '127.0.0.1');
  assert.deepEqual(two.allowedClientIds, [CLIENT, TENANT]);
  assert.throws(() => loadSettings({ ...ENV, ALLOWED_CLIENT_IDS: 'not-a-guid' }), /ALLOWED_CLIENT_IDS/);
  assert.equal(loadSettings({ ...ENV, APP_ID_URI: 'api://brain.bluebird.example', REQUIRED_SCOPE: 'notes.read' }).fullScope, 'api://brain.bluebird.example/notes.read');
});

test('loadSettings lists every problem and never prints a value', () => {
  assert.throws(() => loadSettings({ BRAIN_GITHUB_TOKEN: 'gh-secret-value', TENANT_ID: 'bluebird.example', PUBLIC_URL: 'http://brain.bluebird.example/mcp' }), (e) => {
    for (const re of [/TENANT_ID must be the tenant id/, /CLIENT_ID is not set/, /PUBLIC_URL must start with https/, /no path/, /BRAIN_OWNER is not set/]) assert.match(e.message, re);
    assert.ok(!e.message.includes('gh-secret-value'));
    return true;
  });
  assert.equal(loadSettings({ ...ENV, PUBLIC_URL: 'http://localhost:8080' }).publicUrl, 'http://localhost:8080');
});

test('the config cache reads the main repo config, keeps it 10 minutes, then reads it again', async () => {
  const fake = fakeGithub({ files: { '.team-brain/config.json': SAMPLE_CONFIG } });
  let now = 0;
  const cache = createConfigCache({ github: fake.github, now: () => now });
  const c = await cache.get();
  assert.ok(c.departments.length > 0);
  const reads = () => fake.calls.filter((x) => x.path.includes('config.json')).length;
  await cache.get();
  assert.equal(reads(), 1);
  now += CONFIG_MAX_AGE_MS;
  await cache.get();
  assert.equal(reads(), 2);
});

test('the config cache keeps the last good copy when a refresh fails, and reports it', async () => {
  const fake = fakeGithub({ files: { '.team-brain/config.json': SAMPLE_CONFIG } });
  let now = 0;
  const errors = [];
  const cache = createConfigCache({ github: fake.github, now: () => now, onError: (m) => errors.push(m) });
  const first = await cache.get();
  fake.main.set('.team-brain/config.json', '{ broken');
  now += CONFIG_MAX_AGE_MS;
  assert.equal(await cache.get(), first);
  assert.match(errors[0], /not valid JSON/);
  const empty = createConfigCache({ github: fakeGithub().github });
  await assert.rejects(empty.get(), /was not found/);
});

test('getContext builds ctx from the checked token user (v2 and v1 SDK shapes)', async () => {
  const fake = fakeGithub();
  const config = { departments: [{ name: 'sales' }], access: {} };
  const getContext = makeGetContext({ github: fake.github, config: { get: async () => config }, now: () => new Date(NOW_MS) });
  const user = { name: 'Dana Reyes', email: 'dana@bluebird.example', groups: ['g-sales'], id: 'oid-1' };
  const v2 = await getContext({ http: { authInfo: { token: 't', extra: { user } } } });
  assert.deepEqual(v2.user, { ...user, isAgent: false });
  assert.equal(v2.config, config);
  assert.equal(v2.github, fake.github);
  assert.equal(v2.now().getTime(), NOW_MS);
  const v1 = await getContext({ authInfo: { extra: { user } } });
  assert.equal(v1.user.email, 'dana@bluebird.example');
  await assert.rejects(getContext({}), /not signed in/);
});

test('the server package pins exact SDK versions, starts with one command, and CI runs its SDK test', () => {
  const pkg = JSON.parse(readFileSync(new URL('../mcp/server/package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.scripts.start, 'node src/server.ts');
  assert.ok(pkg.dependencies['@modelcontextprotocol/server'] && pkg.dependencies['@modelcontextprotocol/node']);
  for (const v of Object.values(pkg.dependencies)) assert.match(v, /^\d+\.\d+\.\d+$/);
  const y = readFileSync(new URL('../.github/workflows/test.yml', import.meta.url), 'utf8');
  assert.match(y, /  mcp-server:\n[\s\S]*run: npm ci\n        working-directory: mcp\/server\n      - run: npm test\n        working-directory: mcp\/server/);
  const envNames = readFileSync(new URL('../mcp/server/.env.example', import.meta.url), 'utf8').split('\n').filter((l) => /^[A-Z_]+=/.test(l));
  assert.ok(envNames.length >= 10 && envNames.every((l) => l.endsWith('=')), '.env.example has names only');
});

test('with a main-repo token, main repo reads use it and inbox writes use the inbox token', async () => {
  const { getFileText, createFile } = await import('../mcp/src/github.ts');
  const fake = fakeGithub({ files: { 'company/about.md': 'x' } });
  const g = { ...fake.github, token: 'inbox-token', mainToken: 'main-token' };
  await getFileText(g, g.mainRepo, 'company/about.md');
  await createFile(g, g.inboxRepo, 'inbox/sales/a.md', 'y', 'm');
  assert.equal(fake.calls[0].headers.Authorization, 'Bearer main-token');
  assert.equal(fake.calls.at(-1).headers.Authorization, 'Bearer inbox-token');
});
