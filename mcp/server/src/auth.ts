// Entra access token checks for the hosted MCP server, with no dependencies beyond node:crypto.
// The server is an OAuth resource server (MCP authorization spec): it never signs anyone in
// itself, it only checks the bearer token that Microsoft Entra gave the client.
//
// Rules: error messages say which check failed, never what the token contained, and tokens
// are never logged.
import { createPublicKey, verify as verifySignature } from 'node:crypto';
import type { JsonWebKey } from 'node:crypto';

export const LEEWAY_SECONDS = 60;
/** Fetch the key list again at least this often, even when every kid is known. */
export const JWKS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** An unknown kid triggers a fresh key list at most this often (stops a flood of fake kids). */
export const JWKS_REFETCH_COOLDOWN_MS = 60 * 1000;

export class AuthError extends Error {
  /** 401: no usable token (sign in again). 403: a good token that is not allowed in. */
  status: 401 | 403;
  /** OAuth error code for the WWW-Authenticate header, or 'access_denied' for a 403 that is not about scope. */
  code: 'invalid_token' | 'insufficient_scope' | 'access_denied';
  constructor(status: 401 | 403, code: AuthError['code'], message: string) {
    super(message);
    this.name = 'AuthError';
    this.status = status;
    this.code = code;
  }
}

const invalid = (message: string) => new AuthError(401, 'invalid_token', message);

export const issuerFor = (tenantId: string) => `https://login.microsoftonline.com/${tenantId}/v2.0`;
export const openIdConfigUrl = (tenantId: string) => `${issuerFor(tenantId)}/.well-known/openid-configuration`;

export interface Claims {
  iss?: string;
  aud?: string | string[];
  tid?: string;
  exp?: number;
  nbf?: number;
  scp?: string;
  name?: string;
  preferred_username?: string;
  email?: string;
  groups?: string[];
  _claim_names?: Record<string, string>;
  azp?: string;
  appid?: string;
  [k: string]: unknown;
}

export interface VerifierOptions {
  tenantId: string;
  /** Accepted audiences: the app's client id, and its app id URI (api://...). */
  audiences: string[];
  /** Short scope name that must be in `scp`, for example brain.use. */
  requiredScope: string;
  fetch: typeof fetch;
  /** Client apps allowed to call (checked against `azp`). Empty: any client the tenant allows. */
  allowedClientIds?: string[];
  /** Milliseconds since the epoch (tests). */
  now?: () => number;
}

interface JwkWithKid extends JsonWebKey { kid?: string; kty?: string; use?: string }

function b64urlJson(part: string, what: string): any {
  try {
    const v = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('not an object');
    return v;
  } catch {
    throw invalid(`token ${what} is not readable`);
  }
}

export function createVerifier(opts: VerifierOptions) {
  const now = opts.now ?? (() => Date.now());
  const issuer = issuerFor(opts.tenantId);
  let keys: Map<string, JwkWithKid> | null = null;
  /** When the key list was last fetched successfully. */
  let fetchedAt = 0;
  /** When a fetch was last started, success or not: the cooldown counts from here. */
  let attemptedAt = -Infinity;
  let jwksUri: string | null = null;
  /** One fetch at a time: concurrent requests wait for the same one. */
  let loading: Promise<void> | null = null;

  async function getJson(url: string, what: string): Promise<any> {
    let res: Response;
    try {
      res = await opts.fetch(url, { headers: { Accept: 'application/json' } });
    } catch {
      throw new Error(`could not reach Microsoft Entra for the ${what}`);
    }
    if (!res.ok) throw new Error(`Microsoft Entra ${what} request failed (${res.status})`);
    try {
      return await res.json();
    } catch {
      // Never the parser's message: it quotes the reply.
      throw new Error(`Microsoft Entra ${what} response is not JSON`);
    }
  }

  async function fetchKeys(): Promise<void> {
    if (!jwksUri) {
      const meta = await getJson(openIdConfigUrl(opts.tenantId), 'OpenID metadata');
      if (meta?.issuer !== issuer) throw new Error('Microsoft Entra OpenID metadata names a different issuer');
      if (typeof meta.jwks_uri !== 'string' || !meta.jwks_uri.startsWith('https://')) throw new Error('Microsoft Entra OpenID metadata has no https jwks_uri');
      jwksUri = meta.jwks_uri;
    }
    const jwks = await getJson(jwksUri!, 'signing keys');
    const map = new Map<string, JwkWithKid>();
    for (const k of Array.isArray(jwks?.keys) ? jwks.keys : []) {
      if (k && typeof k.kid === 'string' && k.kty === 'RSA' && (k.use === undefined || k.use === 'sig')) map.set(k.kid, k);
    }
    keys = map;
    fetchedAt = now();
  }

  /** Start a fetch, or join the one in progress. The attempt time is set before fetching. */
  function loadKeys(): Promise<void> {
    if (!loading) {
      attemptedAt = now();
      loading = fetchKeys().finally(() => { loading = null; });
    }
    return loading;
  }

  async function keyFor(kid: string): Promise<JwkWithKid> {
    const mayFetch = () => loading !== null || now() - attemptedAt >= JWKS_REFETCH_COOLDOWN_MS;
    if (!keys) {
      // Nothing cached yet. After a failed first fetch, wait out the cooldown.
      if (!mayFetch()) throw new Error('Microsoft Entra signing keys are not available yet (retrying shortly)');
      await loadKeys();
    } else if (now() - fetchedAt > JWKS_MAX_AGE_MS && mayFetch()) {
      // Stale: refresh, but keep serving the cached keys if the refresh fails.
      await loadKeys().catch(() => {});
    }
    let k = keys!.get(kid);
    if (!k && mayFetch()) {
      // Entra rotates keys; a kid we have not seen may be new. Fetch once more (shared, rate limited).
      await loadKeys().catch(() => {});
      k = keys!.get(kid);
    }
    if (!k) throw invalid('token was signed with an unknown key');
    return k;
  }

  /** Check a bearer token. Returns its claims, or throws AuthError. */
  async function verify(token: string): Promise<Claims> {
    if (typeof token !== 'string' || token.length > 16384) throw invalid('token is missing or too long');
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some((p) => p === '' || !/^[A-Za-z0-9_-]+$/.test(p))) throw invalid('token is not a signed JWT');
    const header = b64urlJson(parts[0], 'header');
    if (header.alg !== 'RS256') throw invalid('token algorithm is not RS256');
    if (typeof header.kid !== 'string' || header.kid === '') throw invalid('token has no key id');

    const jwk = await keyFor(header.kid);
    let ok = false;
    try {
      const key = createPublicKey({ key: jwk, format: 'jwk' });
      ok = verifySignature('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'));
    } catch {
      ok = false;
    }
    if (!ok) throw invalid('token signature does not match');

    const c = b64urlJson(parts[1], 'payload') as Claims;
    if (c.iss !== issuer) throw invalid('issuer does not match this tenant (use v2 tokens)');
    const auds = Array.isArray(c.aud) ? c.aud : [c.aud];
    if (!auds.some((a) => typeof a === 'string' && opts.audiences.includes(a))) throw invalid('audience does not match');
    if (c.tid !== opts.tenantId) throw invalid('tenant does not match');
    const t = Math.floor(now() / 1000);
    if (typeof c.exp !== 'number') throw invalid('token has no expiry');
    if (t > c.exp + LEEWAY_SECONDS) throw invalid('token has expired');
    if (c.nbf !== undefined && (typeof c.nbf !== 'number' || t < c.nbf - LEEWAY_SECONDS)) throw invalid('token is not valid yet');
    const scopes = typeof c.scp === 'string' ? c.scp.split(' ') : [];
    if (!scopes.includes(opts.requiredScope)) throw new AuthError(403, 'insufficient_scope', `token lacks the ${opts.requiredScope} scope`);
    const allowed = opts.allowedClientIds ?? [];
    if (allowed.length && !(typeof c.azp === 'string' && allowed.includes(c.azp))) {
      throw new AuthError(403, 'access_denied', 'This app is not allowed to use the brain (client not in ALLOWED_CLIENT_IDS).');
    }
    return c;
  }

  return { verify };
}

export interface SignedInUser { name: string; email: string; groups: string[]; id?: string }

/**
 * The person behind a checked token. Groups come from the `groups` claim (Entra group ids).
 * Group overage: when someone is in too many groups Entra leaves the list out and sends a
 * pointer (`_claim_names.groups`). This server does not call Microsoft Graph to fetch the
 * list, so it refuses the sign-in with a clear message rather than guess (guessing "no
 * groups" would hide departments; guessing "all" would show too much).
 */
export function userFromClaims(c: Claims): SignedInUser {
  if (c._claim_names && typeof c._claim_names === 'object' && Object.hasOwn(c._claim_names, 'groups')) {
    throw new AuthError(403, 'access_denied', 'You are in too many groups for the sign-in to list them (Entra group overage), so the brain cannot tell which departments you may read. Ask your admin to limit the groups claim to the groups the brain uses (see HOSTED-SERVER.md).');
  }
  // Only preferred_username (the sign-in name). The optional `email` claim is not used: for
  // guests it can be any address the guest typed, so it is not a trustworthy author.
  const email = typeof c.preferred_username === 'string' && c.preferred_username.includes('@') ? c.preferred_username : null;
  if (!email) throw new AuthError(403, 'access_denied', 'The sign-in has no email-style user name for you (preferred_username claim).');
  const name = typeof c.name === 'string' && c.name.trim() !== '' ? c.name.trim() : email;
  const groups = Array.isArray(c.groups) ? c.groups.filter((g): g is string => typeof g === 'string') : [];
  const user: SignedInUser = { name, email, groups };
  if (typeof c.oid === 'string' && c.oid !== '') user.id = c.oid;
  return user;
}

export interface ResourceOptions {
  /** The server's public base URL, https, no trailing slash. */
  publicUrl: string;
  tenantId: string;
  /** Full scope name a client asks Entra for, for example api://<client id>/brain.use. */
  fullScope: string;
}

export const MCP_PATH = '/mcp';
/** RFC 9728 puts the resource's path after the well-known name. The bare name is served too. */
export const METADATA_PATH = `/.well-known/oauth-protected-resource${MCP_PATH}`;
export const METADATA_PATH_BARE = '/.well-known/oauth-protected-resource';

export const resourceUrl = (o: ResourceOptions) => `${o.publicUrl}${MCP_PATH}`;
export const metadataUrl = (o: ResourceOptions) => `${o.publicUrl}${METADATA_PATH}`;

/** The RFC 9728 protected resource metadata document. */
export function protectedResourceMetadata(o: ResourceOptions) {
  return {
    resource: resourceUrl(o),
    authorization_servers: [issuerFor(o.tenantId)],
    scopes_supported: [o.fullScope],
    bearer_methods_supported: ['header'],
    resource_name: 'Company brain',
  };
}

const quote = (s: string) => s.replace(/[\\"]/g, '');

/** The WWW-Authenticate header for a 401 (no or bad token) or a 403 insufficient_scope. */
export function wwwAuthenticate(o: ResourceOptions, err?: AuthError): string {
  const parts = [`resource_metadata="${quote(metadataUrl(o))}"`];
  if (err && err.code !== 'access_denied') parts.push(`error="${err.code}"`, `error_description="${quote(err.message)}"`);
  if (!err || err.code === 'insufficient_scope') parts.push(`scope="${quote(o.fullScope)}"`);
  return `Bearer ${parts.join(', ')}`;
}
