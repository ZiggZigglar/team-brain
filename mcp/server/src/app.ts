// The HTTP front door: protected resource metadata, the sign-in check, then the MCP handler.
// No SDK imports here, so the root test suite can drive it with a stand-in MCP handler.
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  AuthError, MCP_PATH, METADATA_PATH, METADATA_PATH_BARE,
  protectedResourceMetadata, userFromClaims, wwwAuthenticate,
} from './auth.ts';
import type { Claims, ResourceOptions } from './auth.ts';

export interface AppOptions {
  resource: ResourceOptions;
  verify: (token: string) => Promise<Claims>;
  /** Serves one authenticated MCP request. `req.auth` is already set. */
  mcp: (req: IncomingMessage & { auth?: unknown }, res: ServerResponse) => Promise<void>;
  /** One line per request: method, path, status. Never headers or bodies. */
  log?: (line: string) => void;
}

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(text);
}

/** The bearer token from the Authorization header, or null. */
export function bearerToken(req: IncomingMessage): string | null {
  const h = req.headers.authorization;
  if (typeof h !== 'string') return null;
  const m = /^Bearer[ ]+([^\s]+)\s*$/i.exec(h);
  return m ? m[1] : null;
}

export function createApp({ resource, verify, mcp, log = () => {} }: AppOptions) {
  return async function handle(req: IncomingMessage & { auth?: unknown }, res: ServerResponse): Promise<void> {
    const path = (req.url ?? '/').split('?')[0];
    res.on('finish', () => log(`${req.method} ${path} ${res.statusCode}`));
    try {
      if (path === METADATA_PATH || path === METADATA_PATH_BARE) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'method_not_allowed' }, { Allow: 'GET' });
        return send(res, 200, protectedResourceMetadata(resource), { 'Cache-Control': 'max-age=3600', 'Access-Control-Allow-Origin': '*' });
      }
      if (path === '/healthz') return send(res, 200, { ok: true });
      if (path !== MCP_PATH) return send(res, 404, { error: 'not_found' });

      const token = bearerToken(req);
      if (!token) {
        return send(res, 401, { error: 'unauthorized', error_description: 'Sign in with your company account.' }, { 'WWW-Authenticate': wwwAuthenticate(resource) });
      }
      let claims: Claims;
      let user;
      try {
        claims = await verify(token);
        user = userFromClaims(claims);
      } catch (e) {
        if (!(e instanceof AuthError)) {
          // Entra metadata or keys could not be fetched. These messages are our own (status only).
          log(`sign-in check unavailable: ${(e as Error)?.message ?? 'unknown error'}`);
          return send(res, 503, { error: 'temporarily_unavailable', error_description: 'The sign-in check is unavailable. Try again shortly.' });
        }
        const headers: Record<string, string> = e.code === 'access_denied' ? {} : { 'WWW-Authenticate': wwwAuthenticate(resource, e) };
        return send(res, e.status, { error: e.code, error_description: e.message }, headers);
      }
      req.auth = {
        token,
        clientId: typeof claims.azp === 'string' ? claims.azp : typeof claims.appid === 'string' ? claims.appid : '',
        scopes: typeof claims.scp === 'string' ? claims.scp.split(' ') : [],
        expiresAt: claims.exp,
        extra: { user },
      };
      await mcp(req, res);
    } catch (e) {
      // Never echo details: they could hold request text.
      log(`${req.method} ${path} failed: ${(e as Error)?.name ?? 'Error'}`);
      if (!res.headersSent) send(res, 500, { error: 'server_error' });
      else res.end();
    }
  };
}
