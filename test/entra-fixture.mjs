import { generateKeyPairSync, sign } from 'node:crypto';

// A stand-in Microsoft Entra tenant for the hosted MCP server tests: local RSA keys, signed
// tokens, and a fetch that answers the OpenID metadata and key list. Never touches the network.
export const TENANT = '11111111-2222-3333-4444-555555555555';
export const CLIENT = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
export const ISSUER = `https://login.microsoftonline.com/${TENANT}/v2.0`;
export const JWKS_URI = `https://login.microsoftonline.com/${TENANT}/discovery/v2.0/keys`;
export const NOW_MS = Date.parse('2026-12-10T12:00:00Z');
export const NOW = NOW_MS / 1000;

export function makeKey(kid) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, kty: 'RSA', use: 'sig' } };
}

export const goodClaims = (o = {}) => ({
  iss: ISSUER, aud: CLIENT, tid: TENANT, iat: NOW - 60, nbf: NOW - 60, exp: NOW + 3600,
  scp: 'brain.use', name: 'Dana Reyes', preferred_username: 'dana@bluebird.example',
  groups: ['g-sales'], azp: 'client-app', ...o,
});

export function signToken(key, claims = goodClaims(), header = {}) {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: key.kid, ...header })).toString('base64url');
  const p = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const s = sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key.privateKey).toString('base64url');
  return `${h}.${p}.${s}`;
}

/** fetch for the Entra endpoints. `state.keys` can be changed between calls (key rotation). */
export function fakeEntra(keys) {
  const state = { keys, calls: [] };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  state.fetch = async (url) => {
    state.calls.push(url);
    if (url === `${ISSUER}/.well-known/openid-configuration`) return json({ issuer: ISSUER, jwks_uri: JWKS_URI });
    if (url === JWKS_URI) return json({ keys: state.keys.map((k) => k.jwk) });
    return json({}, 404);
  };
  state.jwksCalls = () => state.calls.filter((u) => u === JWKS_URI).length;
  return state;
}
