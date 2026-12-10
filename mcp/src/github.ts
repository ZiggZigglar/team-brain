// A very small GitHub REST client over an injected fetch. Errors carry the status only:
// response bodies are never put into messages (they could echo submitted text).

export interface GithubCtx {
  fetch: typeof fetch;
  token: string;
  owner: string;
  mainRepo: string;
  inboxRepo: string;
  branch: string;
  /**
   * Optional second token, used only for the main repo (read-only Contents on it). When set,
   * `token` needs only the inbox repo. Without it, `token` is used for both repos.
   */
  mainToken?: string;
}

export class GithubError extends Error {
  status: number;
  constructor(status: number) {
    super(`GitHub request failed (${status})`);
    this.name = 'GithubError';
    this.status = status;
  }
}

const enc = (path: string) => path.split('/').map(encodeURIComponent).join('/');

/** The token for a request path: the main-repo token for the main repo, when one is set. */
function tokenFor(g: GithubCtx, path: string): string {
  return g.mainToken && path.startsWith(`/repos/${g.owner}/${g.mainRepo}/`) ? g.mainToken : g.token;
}

async function call(g: GithubCtx, method: string, path: string, opts: { body?: unknown; raw?: boolean } = {}): Promise<Response> {
  const res = await g.fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${tokenFor(g, path)}`,
      Accept: opts.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'team-brain-mcp',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  return res;
}

/**
 * Text of a regular file, or null when it does not exist or is not a regular file (a
 * symlink, directory or submodule is never followed).
 */
export async function getFileText(g: GithubCtx, repo: string, path: string): Promise<string | null> {
  const url = `/repos/${g.owner}/${repo}/contents/${enc(path)}?ref=${encodeURIComponent(g.branch)}`;
  const res = await call(g, 'GET', url);
  if (res.status === 404) return null;
  if (!res.ok) throw new GithubError(res.status);
  const j = (await res.json()) as { type?: string; path?: string; encoding?: string; content?: string };
  // GitHub answers an in-repo symlink with the target file; only accept an answer for the exact path asked.
  if (j.type !== 'file' || j.path !== path) return null;
  if (j.encoding === 'base64' && typeof j.content === 'string') return Buffer.from(j.content, 'base64').toString('utf8');
  // Large files come back without inline content: fetch the raw bytes.
  const raw = await call(g, 'GET', url, { raw: true });
  if (!raw.ok) throw new GithubError(raw.status);
  return raw.text();
}

/** Text of a blob by sha (content addressed, so safe to cache). */
export async function getBlobText(g: GithubCtx, repo: string, sha: string): Promise<string> {
  const res = await call(g, 'GET', `/repos/${g.owner}/${repo}/git/blobs/${encodeURIComponent(sha)}`, { raw: true });
  if (!res.ok) throw new GithubError(res.status);
  return res.text();
}

export interface TreeEntry { path: string; sha: string; mode: string }

/** All file entries on the branch (recursive tree), and whether GitHub truncated the list. */
export async function listFiles(g: GithubCtx, repo: string): Promise<{ files: TreeEntry[]; truncated: boolean }> {
  const res = await call(g, 'GET', `/repos/${g.owner}/${repo}/git/trees/${encodeURIComponent(g.branch)}?recursive=1`);
  if (!res.ok) throw new GithubError(res.status);
  const j = (await res.json()) as { truncated?: boolean; tree?: { path: string; type: string; sha: string; mode: string }[] };
  const files = (j.tree ?? []).filter((t) => t.type === 'blob').map((t) => ({ path: t.path, sha: t.sha, mode: t.mode }));
  return { files, truncated: j.truncated === true };
}

/** Create a new file (fails if it exists). */
export async function createFile(g: GithubCtx, repo: string, path: string, content: string, message: string): Promise<void> {
  const res = await call(g, 'PUT', `/repos/${g.owner}/${repo}/contents/${enc(path)}`, {
    body: { message, content: Buffer.from(content, 'utf8').toString('base64'), branch: g.branch },
  });
  if (!res.ok) throw new GithubError(res.status);
}

export interface CommitSummary { sha: string; date: string; message: string }

export async function listCommitsSince(g: GithubCtx, repo: string, sinceIso: string): Promise<CommitSummary[]> {
  const res = await call(g, 'GET', `/repos/${g.owner}/${repo}/commits?sha=${encodeURIComponent(g.branch)}&since=${encodeURIComponent(sinceIso)}&per_page=100`);
  if (!res.ok) throw new GithubError(res.status);
  const j = (await res.json()) as { sha: string; commit: { message: string; author?: { date?: string } } }[];
  return j.map((c) => ({ sha: c.sha, date: c.commit.author?.date ?? '', message: c.commit.message.split('\n')[0] }));
}

/** Files a commit touched. GitHub lists at most 300, so `truncated` is true at 300 or more. */
export async function commitFiles(g: GithubCtx, repo: string, sha: string): Promise<{ files: string[]; truncated: boolean }> {
  const res = await call(g, 'GET', `/repos/${g.owner}/${repo}/commits/${encodeURIComponent(sha)}`);
  if (!res.ok) throw new GithubError(res.status);
  const j = (await res.json()) as { files?: { filename: string; previous_filename?: string }[] };
  const list = j.files ?? [];
  return { files: list.flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename])), truncated: list.length >= 300 };
}
