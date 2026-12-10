import { createHash } from 'node:crypto';
import { posix } from 'node:path';

// A fake GitHub REST API for MCP handler tests. Injected as ctx.github.fetch; never touches the network.
export function fakeGithub({ owner = 'bluebird', mainRepo = 'brain', inboxRepo = 'brain-inbox', branch = 'main', files = {}, commits = [], truncated = false, omitFromTree = [] } = {}) {
  // A file value is text, or { symlink: 'target' } for a symlink. Paths in `omitFromTree` exist
  // but are left out of the tree listing, like files past GitHub's limit on a truncated tree.
  const omitted = new Set(omitFromTree);
  const main = new Map(Object.entries(files));
  const text = (v) => (typeof v === 'string' ? v : v.symlink);
  const shaOf = (v) => createHash('sha1').update(text(v)).digest('hex');
  const inbox = new Map();
  const calls = [];
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  async function fetch(url, init = {}) {
    const u = new URL(url);
    const method = init.method ?? 'GET';
    const headers = init.headers ?? {};
    calls.push({ method, path: u.pathname + u.search, headers, body: init.body });
    if (u.host !== 'api.github.com') return json(500, { message: 'unexpected host' });
    const m = new RegExp(`^/repos/${owner}/([^/]+)/(.*)$`).exec(u.pathname);
    if (!m) return json(404, {});
    const [, repo, rest] = m;
    const store = repo === mainRepo ? main : repo === inboxRepo ? inbox : null;
    if (!store) return json(404, {});
    if (rest.startsWith('contents/')) {
      const path = rest.slice('contents/'.length).split('/').map(decodeURIComponent).join('/');
      if (method === 'PUT') {
        const b = JSON.parse(init.body);
        if (store.has(path)) return json(422, { message: 'exists' });
        store.set(path, Buffer.from(b.content, 'base64').toString('utf8'));
        calls.at(-1).parsed = b;
        return json(201, { content: { path } });
      }
      if (!store.has(path)) return json(404, {});
      const v = store.get(path);
      const accept = headers.Accept ?? '';
      if (accept.includes('raw')) return new Response(text(v), { status: 200 });
      if (typeof v !== 'string') {
        // Like GitHub: an in-repo symlink answers with the TARGET as a normal file (target's path);
        // only an out-of-repo target comes back as type symlink.
        const target = posix.normalize(posix.join(posix.dirname(path), v.symlink));
        const tv = store.get(target);
        if (typeof tv === 'string') return json(200, { type: 'file', path: target, encoding: 'base64', content: Buffer.from(tv).toString('base64') });
        return json(200, { type: 'symlink', path, target: v.symlink });
      }
      return json(200, { type: 'file', path, encoding: 'base64', content: Buffer.from(v).toString('base64') });
    }
    if (rest.startsWith('git/trees/') && repo === mainRepo) {
      return json(200, { truncated, tree: [...store].filter(([p]) => !omitted.has(p)).map(([p, v]) => ({ path: p, type: 'blob', sha: shaOf(v), mode: typeof v === 'string' ? '100644' : '120000' })) });
    }
    const bm = /^git\/blobs\/(.+)$/.exec(rest);
    if (bm && repo === mainRepo) {
      const hit = [...store.values()].find((v) => shaOf(v) === bm[1]);
      return hit === undefined ? json(404, {}) : new Response(text(hit), { status: 200 });
    }
    if (rest === 'commits') {
      const since = u.searchParams.get('since');
      return json(200, commits.filter((c) => !since || c.date >= since).map((c) => ({ sha: c.sha, commit: { message: c.message, author: { date: c.date } } })));
    }
    const cm = /^commits\/(.+)$/.exec(rest);
    if (cm) {
      const c = commits.find((x) => x.sha === cm[1]);
      return c ? json(200, { sha: c.sha, files: c.files.map((f) => ({ filename: f })) }) : json(404, {});
    }
    return json(404, {});
  }
  const github = { fetch, token: 'test-token', owner, mainRepo, inboxRepo, branch };
  return { github, main, inbox, calls };
}

export const CONFIG = {
  company: 'Bluebird Freight Co.',
  departments: [
    { name: 'sales', title: 'Sales', champion: { name: 'Jane Doe', email: 'jane@bluebird.example' }, addedOn: '2026-11-01' },
    { name: 'finance', title: 'Finance', champion: { name: 'Sam Roe', email: 'sam@bluebird.example' }, addedOn: '2026-11-01' },
  ],
  access: {},
  allowContactEmails: false,
};

export function makeCtx(fake, { config = CONFIG, user = {}, now = new Date('2026-12-10T12:00:00Z'), newId } = {}) {
  return {
    user: { name: 'Dana Reyes', email: 'dana@bluebird.example', groups: [], ...user },
    github: fake.github,
    config,
    now: () => now,
    newId,
  };
}
