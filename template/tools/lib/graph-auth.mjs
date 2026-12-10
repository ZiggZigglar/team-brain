// Shared Microsoft Graph plumbing for the SharePoint publisher and the mail sender: the Entra
// client-credentials sign-in and one HTTP call with retries for throttling. Zero dependencies;
// `fetch` and `sleep` come from the caller's context so tests never touch the network.
//
// Errors never carry a response body or a secret: they say what failed and the HTTP status, plus
// (when `showCode` is on) Graph's short error code when it is a plain word.

export const GRAPH = 'https://graph.microsoft.com/v1.0';
const TENANT = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;
const CLIENT_ID = /^[A-Za-z0-9-]{8,64}$/;
const SAFE_CODE = /^[A-Za-z0-9_.-]{1,64}$/;
/** Statuses that are safe to retry for reads and idempotent writes. */
export const RETRY_STATUS = Object.freeze([429, 503, 504]);

/** An HTTP failure: `status` is the HTTP status, or 'network'. The message is safe to log. */
export class GraphError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

/** Graph's error code when it is a plain word, else 'unknown'. */
export function errorCode(body) {
  const code = typeof body?.error === 'string' ? body.error : body?.error?.code;
  return typeof code === 'string' && SAFE_CODE.test(code) ? code : 'unknown';
}

/** Check { tenantId, clientId, clientSecret }; messages name the secrets as `<prefix>_TENANT_ID` and so on. */
export function checkCreds(c = {}, prefix) {
  if (typeof c.tenantId !== 'string' || !TENANT.test(c.tenantId)) throw new Error(`${prefix}_TENANT_ID is missing or not a tenant id or domain name`);
  if (typeof c.clientId !== 'string' || !CLIENT_ID.test(c.clientId)) throw new Error(`${prefix}_CLIENT_ID is missing or not an application (client) id`);
  if (typeof c.clientSecret !== 'string' || c.clientSecret === '') throw new Error(`${prefix}_CLIENT_SECRET is missing`);
}

/**
 * One HTTP call. A status in `retry` is tried again (up to 4 tries in all), waiting Retry-After
 * seconds (at most 60) or 2, 4, 8 seconds. Returns { status, json } for an ok status or one in
 * `allow`; throws GraphError otherwise.
 * @param {{ fetch: Function, sleep: Function }} ctx
 */
export async function graphCall(ctx, what, method, url, { headers = {}, body, allow = [], retry = RETRY_STATUS, showCode = true, timeoutMs = 60000 } = {}) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await ctx.fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw new GraphError(`${what} failed: network error`, 'network');
    }
    if (retry.includes(res.status) && attempt < 4) {
      const ra = Number.parseInt(res.headers?.get?.('retry-after') ?? '', 10);
      await ctx.sleep((Number.isFinite(ra) && ra >= 0 ? Math.min(ra, 60) : 2 ** attempt) * 1000);
      continue;
    }
    let json = null;
    try { json = await res.json(); } catch { json = null; }
    if (res.ok || allow.includes(res.status)) return { status: res.status, json };
    throw new GraphError(`${what} failed: HTTP ${res.status}${showCode ? ` ${errorCode(json)}` : ''}`, res.status);
  }
}

/** Client-credentials sign-in for Graph. Returns the access token. */
export async function getToken(ctx, creds, { showCode = true } = {}) {
  const { tenantId, clientId, clientSecret } = creds;
  const body = new URLSearchParams({
    client_id: clientId, client_secret: clientSecret, scope: 'https://graph.microsoft.com/.default', grant_type: 'client_credentials',
  }).toString();
  const { status, json } = await graphCall(ctx, 'Sign-in to Microsoft Entra', 'POST', `https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body, showCode,
  });
  if (typeof json?.access_token !== 'string' || json.access_token === '') throw new GraphError('Sign-in to Microsoft Entra failed: no access token', status);
  return json.access_token;
}
