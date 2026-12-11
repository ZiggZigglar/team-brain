import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createVerifier, userFromClaims, protectedResourceMetadata, wwwAuthenticate, AuthError,
  JWKS_REFETCH_COOLDOWN_MS,
} from '../mcp/server/src/auth.ts';
import { TENANT, CLIENT, ISSUER, NOW_MS, NOW, makeKey, goodClaims, signToken, fakeEntra } from './entra-fixture.mjs';

const k1 = makeKey('k1');
const k2 = makeKey('k2');

function setup({ keys = [k1], now = () => NOW_MS } = {}) {
  const entra = fakeEntra(keys);
  const v = createVerifier({ tenantId: TENANT, audiences: [CLIENT, `api://${CLIENT}`], requiredScope: 'brain.use', fetch: entra.fetch, now });
  return { entra, v };
}

async function rejects(p, status, re) {
  await assert.rejects(p, (e) => {
    assert.ok(e instanceof AuthError, `expected AuthError, got ${e}`);
    assert.equal(e.status, status);
    assert.match(e.message, re);
    return true;
  });
}

test('a good token passes and returns its claims', async () => {
  const { v } = setup();
  const c = await v.verify(signToken(k1));
  assert.equal(c.preferred_username, 'dana@bluebird.example');
  assert.deepEqual(c.groups, ['g-sales']);
});

test('the app id URI is accepted as audience too', async () => {
  const { v } = setup();
  await v.verify(signToken(k1, goodClaims({ aud: `api://${CLIENT}` })));
});

test('a bad signature is refused without echoing the token', async () => {
  const { v } = setup();
  const good = signToken(k1);
  const forged = signToken(makeKey('k1'), goodClaims({ name: 'Mallory' }));
  await rejects(v.verify(forged), 401, /signature does not match/);
  // Payload swapped under a valid signature.
  const [h, , s] = good.split('.');
  const p = Buffer.from(JSON.stringify(goodClaims({ groups: ['g-finance'] }))).toString('base64url');
  await assert.rejects(v.verify(`${h}.${p}.${s}`), (e) => !e.message.includes(p) && /signature/.test(e.message));
});

test('wrong audience, issuer and tenant are refused, each named', async () => {
  const { v } = setup();
  await rejects(v.verify(signToken(k1, goodClaims({ aud: 'someone-else' }))), 401, /audience does not match/);
  await rejects(v.verify(signToken(k1, goodClaims({ iss: `https://sts.windows.net/${TENANT}/` }))), 401, /issuer does not match/);
  await rejects(v.verify(signToken(k1, goodClaims({ tid: '99999999-2222-3333-4444-555555555555' }))), 401, /tenant does not match/);
});

test('expiry and not-before use a 60 second leeway', async () => {
  const { v } = setup();
  await v.verify(signToken(k1, goodClaims({ exp: NOW - 30 })));
  await rejects(v.verify(signToken(k1, goodClaims({ exp: NOW - 61 }))), 401, /expired/);
  await rejects(v.verify(signToken(k1, goodClaims({ exp: undefined }))), 401, /no expiry/);
  await v.verify(signToken(k1, goodClaims({ nbf: NOW + 30 })));
  await rejects(v.verify(signToken(k1, goodClaims({ nbf: NOW + 61 }))), 401, /not valid yet/);
});

test('a missing scope is a 403 insufficient_scope', async () => {
  const { v } = setup();
  await rejects(v.verify(signToken(k1, goodClaims({ scp: 'User.Read' }))), 403, /lacks the brain.use scope/);
  await rejects(v.verify(signToken(k1, goodClaims({ scp: undefined, roles: ['brain.use'] }))), 403, /scope/);
  const e = await v.verify(signToken(k1, goodClaims({ scp: 'x' }))).catch((x) => x);
  assert.equal(e.code, 'insufficient_scope');
});

test('only RS256 with a key id is accepted, and junk is refused', async () => {
  const { v } = setup();
  await rejects(v.verify(signToken(k1, goodClaims(), { alg: 'none' })), 401, /RS256/);
  await rejects(v.verify(signToken(k1, goodClaims(), { alg: 'HS256' })), 401, /RS256/);
  await rejects(v.verify(signToken(k1, goodClaims(), { kid: undefined })), 401, /key id/);
  await rejects(v.verify('not-a-token'), 401, /not a signed JWT/);
  await rejects(v.verify('a.b.c'), 401, /not readable/);
});

test('keys are cached, and an unknown kid fetches the key list once more', async () => {
  let now = NOW_MS;
  const { entra, v } = setup({ now: () => now });
  await v.verify(signToken(k1));
  await v.verify(signToken(k1));
  assert.equal(entra.jwksCalls(), 1, 'cached');
  now += JWKS_REFETCH_COOLDOWN_MS;
  entra.keys = [k1, k2]; // Entra rotated in a new key
  await v.verify(signToken(k2, goodClaims({ exp: Math.floor(now / 1000) + 600 })));
  assert.equal(entra.jwksCalls(), 2, 'refetched once for the new kid');
  // A kid that is still unknown right after a refetch does not hammer Entra.
  await rejects(v.verify(signToken(makeKey('k9'), goodClaims({ exp: Math.floor(now / 1000) + 600 }))), 401, /unknown key/);
  assert.equal(entra.jwksCalls(), 2);
});

test('an Entra outage is a plain error (status only), not an AuthError', async () => {
  const v = createVerifier({ tenantId: TENANT, audiences: [CLIENT], requiredScope: 'brain.use', fetch: async () => new Response('secret body', { status: 503 }), now: () => NOW_MS });
  await assert.rejects(v.verify(signToken(k1)), (e) => !(e instanceof AuthError) && /\(503\)/.test(e.message) && !e.message.includes('secret body'));
});

test('userFromClaims takes name, preferred_username, groups and oid', () => {
  assert.deepEqual(userFromClaims(goodClaims()), { name: 'Dana Reyes', email: 'dana@bluebird.example', groups: ['g-sales'] });
  assert.deepEqual(userFromClaims(goodClaims({ oid: '0000-oid', name: undefined, groups: undefined })),
    { name: 'dana@bluebird.example', email: 'dana@bluebird.example', groups: [], id: '0000-oid' });
  assert.throws(() => userFromClaims(goodClaims({ preferred_username: 'dana' })), /no email-style user name/);
  // The optional email claim is never used (a guest can set it to anything).
  assert.throws(() => userFromClaims(goodClaims({ preferred_username: undefined, email: 'boss@bluebird.example' })), /preferred_username/);
});

test('an aud array is accepted when it holds this app, and a non-numeric nbf is refused', async () => {
  const { v } = setup();
  await v.verify(signToken(k1, goodClaims({ aud: ['other', CLIENT] })));
  await rejects(v.verify(signToken(k1, goodClaims({ aud: ['other', 'another'] }))), 401, /audience does not match/);
  await rejects(v.verify(signToken(k1, goodClaims({ nbf: 'soon' }))), 401, /not valid yet/);
});

test('ALLOWED_CLIENT_IDS limits which client apps may call', async () => {
  const entra = fakeEntra([k1]);
  const v = createVerifier({ tenantId: TENANT, audiences: [CLIENT], requiredScope: 'brain.use', allowedClientIds: ['client-app'], fetch: entra.fetch, now: () => NOW_MS });
  await v.verify(signToken(k1));
  const e = await v.verify(signToken(k1, goodClaims({ azp: 'other-app' }))).catch((x) => x);
  assert.ok(e instanceof AuthError && e.status === 403 && e.code === 'access_denied' && /not allowed/.test(e.message));
});

test('ALLOWED_CLIENT_IDS set: a token without azp (or with only appid) is refused', async () => {
  const entra = fakeEntra([k1]);
  const APP = '11111111-2222-4333-8444-555555555555';
  const v = createVerifier({ tenantId: TENANT, audiences: [CLIENT], requiredScope: 'brain.use', allowedClientIds: [APP], fetch: entra.fetch, now: () => NOW_MS });
  await v.verify(signToken(k1, goodClaims({ azp: APP })));
  for (const claims of [goodClaims({ azp: undefined }), goodClaims({ azp: undefined, appid: APP }), goodClaims({ azp: '' })]) {
    const e = await v.verify(signToken(k1, claims)).catch((x) => x);
    assert.ok(e instanceof AuthError && e.status === 403 && e.code === 'access_denied' && /not allowed/.test(e.message));
  }
});

test('concurrent requests at a cold start share one key fetch', async () => {
  const { entra, v } = setup();
  await Promise.all(Array.from({ length: 50 }, () => v.verify(signToken(k1))));
  assert.equal(entra.jwksCalls(), 1);
});

test('concurrent unknown kids cause at most one refetch', async () => {
  let now = NOW_MS;
  const { entra, v } = setup({ now: () => now });
  await v.verify(signToken(k1));
  now += JWKS_REFETCH_COOLDOWN_MS;
  const fakes = Array.from({ length: 50 }, (_, i) => signToken(makeKey(`fake${i % 3}`)));
  const out = await Promise.allSettled(fakes.map((t) => v.verify(t)));
  assert.ok(out.every((o) => o.status === 'rejected' && /unknown key/.test(o.reason.message)));
  assert.equal(entra.jwksCalls(), 2);
});

test('a failed refetch also starts the cooldown', async () => {
  let now = NOW_MS;
  const entra = fakeEntra([k1]);
  const calls = [];
  // The first two calls (metadata, keys) work; every later call gets 429.
  const v = createVerifier({ tenantId: TENANT, audiences: [CLIENT], requiredScope: 'brain.use', now: () => now,
    fetch: async (url) => { calls.push(url); return calls.length > 2 ? new Response('busy', { status: 429 }) : entra.fetch(url); } });
  await v.verify(signToken(k1));
  now += JWKS_REFETCH_COOLDOWN_MS;
  await rejects(v.verify(signToken(makeKey('fx'))), 401, /unknown key/); // refetch fails (429)
  const after = calls.length;
  for (let i = 0; i < 5; i++) await rejects(v.verify(signToken(makeKey(`fy${i}`))), 401, /unknown key/);
  assert.equal(calls.length, after, 'no refetch inside the cooldown after a failure');
  await v.verify(signToken(k1)); // the cached key still works
});

test('when refreshing stale keys fails, the cached keys keep working', async () => {
  let now = NOW_MS;
  let fail = false;
  const entra = fakeEntra([k1]);
  const v = createVerifier({ tenantId: TENANT, audiences: [CLIENT], requiredScope: 'brain.use', now: () => now,
    fetch: async (url) => (fail ? new Response('down', { status: 503 }) : entra.fetch(url)) });
  await v.verify(signToken(k1));
  now += 25 * 60 * 60 * 1000;
  fail = true;
  await v.verify(signToken(k1, goodClaims({ exp: Math.floor(now / 1000) + 600 })));
});

test('a reply that is not JSON is reported without quoting it', async () => {
  const v = createVerifier({ tenantId: TENANT, audiences: [CLIENT], requiredScope: 'brain.use', now: () => NOW_MS,
    fetch: async () => new Response('<html>secret page</html>', { status: 200 }) });
  await assert.rejects(v.verify(signToken(k1)), (e) => e.message === 'Microsoft Entra OpenID metadata response is not JSON');
});

test('group overage is refused with a clear message', () => {
  const c = goodClaims({ groups: undefined, _claim_names: { groups: 'src1' }, _claim_sources: { src1: { endpoint: 'https://graph.microsoft.com/x' } } });
  assert.throws(() => userFromClaims(c), (e) => e instanceof AuthError && e.status === 403 && e.code === 'access_denied' && /too many groups/.test(e.message));
});

test('protected resource metadata names the tenant as authorization server', () => {
  const r = { publicUrl: 'https://brain-mcp.bluebird.example', tenantId: TENANT, fullScope: `api://${CLIENT}/brain.use` };
  assert.deepEqual(protectedResourceMetadata(r), {
    resource: 'https://brain-mcp.bluebird.example/mcp',
    authorization_servers: [ISSUER],
    scopes_supported: [`api://${CLIENT}/brain.use`],
    bearer_methods_supported: ['header'],
    resource_name: 'Company brain',
  });
  assert.equal(wwwAuthenticate(r), `Bearer resource_metadata="https://brain-mcp.bluebird.example/.well-known/oauth-protected-resource/mcp", scope="api://${CLIENT}/brain.use"`);
  assert.match(wwwAuthenticate(r, new AuthError(401, 'invalid_token', 'token has expired')), /error="invalid_token", error_description="token has expired"$/);
  assert.match(wwwAuthenticate(r, new AuthError(403, 'insufficient_scope', 'x')), /error="insufficient_scope".*scope=/);
});
