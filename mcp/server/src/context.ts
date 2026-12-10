// Settings from environment variables, the company config cache, and the per-call ctx for
// mcp/src/handlers.ts. No SDK imports here, so the root test suite can load this file.
import { getFileText, GithubError } from '../../src/github.ts';
import type { GithubCtx } from '../../src/github.ts';
import type { Config, Ctx } from '../../src/handlers.ts';
import type { SignedInUser } from './auth.ts';
// The same validation the workflows use, so a bad config is caught the same way.
import { parseConfig, CONFIG_PATH } from '../../../template/tools/lib/config.mjs';

export const CONFIG_MAX_AGE_MS = 10 * 60 * 1000;

export interface Settings {
  tenantId: string;
  clientId: string;
  /** Accepted token audiences: the client id and the app id URI. */
  audiences: string[];
  requiredScope: string;
  /** api://<client id>/<scope>, what a client asks Entra for. */
  fullScope: string;
  /** Client apps allowed to call (token `azp`). Empty: any client the tenant lets in. */
  allowedClientIds: string[];
  publicUrl: string;
  /** Listen address. 0.0.0.0 (all) suits containers; 127.0.0.1 for a try-out on one computer. */
  host: string;
  port: number;
  github: Omit<GithubCtx, 'fetch'>;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME = /^[A-Za-z0-9._-]+$/;

/**
 * Read and check the environment. Throws one error listing every problem. Error text names
 * the variable, never a value (BRAIN_GITHUB_TOKEN is a secret).
 */
export function loadSettings(env: Record<string, string | undefined>): Settings {
  const errors: string[] = [];
  const get = (k: string) => (env[k] ?? '').trim();
  const need = (k: string) => {
    const v = get(k);
    if (!v) errors.push(`${k} is not set`);
    return v;
  };
  const tenantId = need('TENANT_ID');
  if (tenantId && !GUID.test(tenantId)) errors.push('TENANT_ID must be the tenant id (a GUID), not a domain name');
  const clientId = need('CLIENT_ID');
  if (clientId && !GUID.test(clientId)) errors.push('CLIENT_ID must be the app registration\'s Application (client) ID (a GUID)');
  const appIdUri = get('APP_ID_URI') || (clientId ? `api://${clientId}` : '');
  const requiredScope = get('REQUIRED_SCOPE') || 'brain.use';
  if (!/^[A-Za-z0-9._-]+$/.test(requiredScope)) errors.push('REQUIRED_SCOPE must be a short scope name such as brain.use');
  let publicUrl = need('PUBLIC_URL').replace(/\/+$/, '');
  if (publicUrl) {
    try {
      const u = new URL(publicUrl);
      const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) errors.push('PUBLIC_URL must start with https:// (http is allowed only for localhost)');
      if (u.pathname !== '/' || u.search || u.hash) errors.push('PUBLIC_URL must be just the address, with no path (the server answers at /mcp)');
      publicUrl = u.origin;
    } catch {
      errors.push('PUBLIC_URL is not a valid address');
    }
  }
  const allowedClientIds = get('ALLOWED_CLIENT_IDS').split(/[\s,]+/).filter(Boolean);
  for (const id of allowedClientIds) if (!GUID.test(id)) { errors.push('ALLOWED_CLIENT_IDS must be a comma-separated list of application (client) IDs (GUIDs)'); break; }
  const host = get('HOST') || '0.0.0.0';
  if (!/^[A-Za-z0-9.:-]+$/.test(host)) errors.push('HOST must be a listen address such as 0.0.0.0 or 127.0.0.1');
  const portText = get('PORT') || '8080';
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push('PORT must be a number from 1 to 65535');
  const token = need('BRAIN_GITHUB_TOKEN');
  const mainToken = get('BRAIN_MAIN_GITHUB_TOKEN');
  const owner = need('BRAIN_OWNER');
  const mainRepo = need('BRAIN_MAIN_REPO');
  const inboxRepo = need('BRAIN_INBOX_REPO');
  const branch = get('BRAIN_BRANCH') || 'main';
  for (const [k, v] of [['BRAIN_OWNER', owner], ['BRAIN_MAIN_REPO', mainRepo], ['BRAIN_INBOX_REPO', inboxRepo], ['BRAIN_BRANCH', branch]]) {
    if (v && !NAME.test(v)) errors.push(`${k} must be a plain GitHub name (letters, digits, dot, dash, underscore)`);
  }
  if (mainRepo && mainRepo === inboxRepo) errors.push('BRAIN_INBOX_REPO must be a different repo from BRAIN_MAIN_REPO');
  if (errors.length) throw new Error(`The MCP server settings are not complete:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
  return {
    tenantId,
    clientId,
    audiences: [...new Set([clientId, appIdUri])],
    requiredScope,
    fullScope: `${appIdUri}/${requiredScope}`,
    allowedClientIds,
    publicUrl,
    host,
    port,
    github: { token, owner, mainRepo, inboxRepo, branch, ...(mainToken ? { mainToken } : {}) },
  };
}

/**
 * The company config from the main repo, fetched again once the copy is older than
 * 10 minutes. If a refresh fails (GitHub down, or someone saved a broken config), the last
 * good copy keeps serving and the problem is reported through `onError`.
 */
export function createConfigCache({ github, now = () => Date.now(), maxAgeMs = CONFIG_MAX_AGE_MS, onError = () => {} }: {
  github: GithubCtx;
  now?: () => number;
  maxAgeMs?: number;
  onError?: (message: string) => void;
}) {
  let cached: Config | null = null;
  let loadedAt = 0;
  let pending: Promise<Config> | null = null;

  async function load(): Promise<Config> {
    let text: string | null;
    try {
      text = await getFileText(github, github.mainRepo, CONFIG_PATH);
    } catch (e) {
      throw new Error(e instanceof GithubError ? `could not read ${CONFIG_PATH} from the main repo (GitHub ${e.status})` : `could not read ${CONFIG_PATH} from the main repo`);
    }
    if (text === null) throw new Error(`${CONFIG_PATH} was not found in the main repo`);
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new Error(`${CONFIG_PATH} in the main repo is not valid JSON`);
    }
    return parseConfig(raw, CONFIG_PATH) as Config;
  }

  async function get(): Promise<Config> {
    if (cached && now() - loadedAt < maxAgeMs) return cached;
    pending ??= load().then(
      (c) => { cached = c; loadedAt = now(); return c; },
      (e: Error) => {
        onError(e.message);
        if (cached) { loadedAt = now(); return cached; }
        throw e;
      },
    ).finally(() => { pending = null; });
    return pending;
  }

  return { get };
}

/**
 * The getContext function for registerTeamBrainTools. The signed-in user comes only from
 * the token this server checked (authInfo.extra.user), never from the model.
 */
export function makeGetContext({ github, config, now = () => new Date() }: {
  github: GithubCtx;
  config: { get(): Promise<Config> };
  now?: () => Date;
}) {
  return async (extra: any): Promise<Ctx> => {
    // SDK v2 passes it as ctx.http.authInfo; v1 as extra.authInfo.
    const authInfo = extra?.http?.authInfo ?? extra?.authInfo;
    const user = authInfo?.extra?.user as SignedInUser | undefined;
    if (!user || typeof user.email !== 'string') throw new Error('not signed in');
    return {
      user: { name: user.name, email: user.email, groups: [...user.groups], isAgent: false, ...(user.id ? { id: user.id } : {}) },
      github,
      config: await config.get(),
      now,
    };
  };
}
