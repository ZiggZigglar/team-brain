// A very small GitHub REST client over an injected fetch. Errors carry the status only:
// response bodies are never put into messages (they could echo submitted text).

export interface GithubCtx {
  fetch: typeof fetch;
  token: string;
  owner: string;
  mainRepo: string;
  inboxRepo: string;
  branch: string;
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

async function call(g: GithubCtx, method: string, path: string, opts: { body?: unknown; raw?: boolean } = {}): Promise<Response> {
  const res = await g.fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${g.token}`,
      Accept: opts.raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'team-brain-mcp',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  return res;
}

/** Text of a file, or null when it does not exist. */
export async function getFileText(g: GithubCtx, repo: string, path: string): Promise<string | null> {
  const res = await call(g, 'GET', `/repos/${g.owner}/${repo}/contents/${enc(path)}?ref=${encodeURIComponent(g.branch)}`, { raw: true });
  if (res.status === 404) return null;
  if (!res.ok) throw new GithubError(res.status);
  return res.text();
}

/** All file paths on the branch (recursive tree). */
export async function listFiles(g: GithubCtx, repo: string): Promise<string[]> {
  const res = await call(g, 'GET', `/repos/${g.owner}/${repo}/git/trees/${encodeURIComponent(g.branch)}?recursive=1`);
  if (!res.ok) throw new GithubError(res.status);
  const j = (await res.json()) as { tree?: { path: string; type: string }[] };
  return (j.tree ?? []).filter((t) => t.type === 'blob').map((t) => t.path);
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

export async function commitFiles(g: GithubCtx, repo: string, sha: string): Promise<string[]> {
  const res = await call(g, 'GET', `/repos/${g.owner}/${repo}/commits/${encodeURIComponent(sha)}`);
  if (!res.ok) throw new GithubError(res.status);
  const j = (await res.json()) as { files?: { filename: string; previous_filename?: string }[] };
  return (j.files ?? []).flatMap((f) => (f.previous_filename ? [f.filename, f.previous_filename] : [f.filename]));
}
