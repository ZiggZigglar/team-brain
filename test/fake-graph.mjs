// An in-memory fake of the few Microsoft Graph and Entra calls the SharePoint publisher and the
// mail sender (POST /users/{mailbox}/sendMail, kind 'sendmail') make.
// Records every call. Never touches the network. Failures can be queued per call kind.
const GRAPH = 'https://graph.microsoft.com/v1.0';

export function createFakeGraph({ drive = 'drive-1', tenant = 'tenant-1', mailbox = 'brain@bluebird.example', failures = {} } = {}) {
  const calls = [];
  const sent = []; // { mailbox, to, subject, contentType, content, saveToSentItems }
  const folders = new Map(); // path -> { id, permissions: [] }
  const files = new Map(); // path -> { body, contentType, id }
  const queued = Object.fromEntries(Object.entries(failures).map(([k, v]) => [k, [...v]]));
  let nextId = 1;
  const json = (status, body, headers = {}) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  const byId = (id) => [...folders.values()].find((f) => f.id === id);

  const fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const u = String(url);
    const call = { kind: '', method, url: u, headers: init.headers ?? {}, body: init.body };
    calls.push(call);
    const fail = (kind) => { call.kind = kind; const q = queued[kind]; return q && q.length ? q.shift() : null; };
    const failed = (f) => json(f.status, f.body, f.headers);

    if (u === `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`) {
      const f = fail('token'); if (f) return failed(f);
      return json(200, { token_type: 'Bearer', expires_in: 3599, access_token: 'fake-access-token' });
    }
    const sm = /^https:\/\/graph\.microsoft\.com\/v1\.0\/users\/([^/]+)\/sendMail$/.exec(u);
    if (sm && method === 'POST') {
      const f = fail('sendmail'); if (f) return failed(f);
      if (init.headers?.Authorization !== 'Bearer fake-access-token') return json(401, { error: { code: 'InvalidAuthenticationToken', message: 'no token' } });
      if (decodeURIComponent(sm[1]) !== mailbox) return json(403, { error: { code: 'ErrorAccessDenied', message: 'secret-looking message text' } });
      const b = JSON.parse(init.body);
      sent.push({
        mailbox: decodeURIComponent(sm[1]), to: b.message.toRecipients.map((r) => r.emailAddress.address).join(','),
        subject: b.message.subject, contentType: b.message.body.contentType, content: b.message.body.content, saveToSentItems: b.saveToSentItems,
      });
      return new Response(null, { status: 202 });
    }
    if (!u.startsWith(`${GRAPH}/drives/${drive}/`)) return json(404, { error: { code: 'itemNotFound', message: 'wrong drive' } });
    if (init.headers?.Authorization !== 'Bearer fake-access-token') return json(401, { error: { code: 'InvalidAuthenticationToken', message: 'no token' } });
    const rest = u.slice(`${GRAPH}/drives/${drive}/`.length);

    let m;
    if (method === 'GET' && (m = /^root:\/(.+):\/children$/.exec(rest))) {
      call.kind = 'children';
      const path = decodeURIComponent(m[1]);
      if (!folders.has(path)) return json(404, { error: { code: 'itemNotFound', message: 'x' } });
      const kids = [];
      for (const k of folders.keys()) if (k.split('/').slice(0, -1).join('/') === path) kids.push({ name: k.split('/').at(-1), folder: {} });
      for (const k of files.keys()) if (k.split('/').slice(0, -1).join('/') === path) kids.push({ name: k.split('/').at(-1), file: {} });
      return json(200, { value: kids });
    }
    if (method === 'DELETE' && (m = /^items\/([^/]+)\/permissions\/([^/]+)$/.exec(rest))) {
      call.kind = 'permission-delete';
      const f = byId(m[1]);
      if (!f) return json(404, { error: { code: 'itemNotFound', message: 'x' } });
      f.permissions = f.permissions.filter((p) => p.id !== m[2]);
      return new Response(null, { status: 204 });
    }
    if (method === 'GET' && (m = /^root:\/(.+)$/.exec(rest))) {
      call.kind = 'folder-get';
      const path = decodeURIComponent(m[1]);
      const f = folders.get(path);
      return f ? json(200, { id: f.id, name: path.split('/').at(-1), folder: { childCount: 0 } }) : json(404, { error: { code: 'itemNotFound', message: 'secret-looking message text' } });
    }
    if (method === 'POST' && (m = /^(?:root\/children|root:\/(.+):\/children)$/.exec(rest))) {
      const f0 = fail('folder-create'); if (f0) return failed(f0);
      const parent = m[1] ? decodeURIComponent(m[1]) : '';
      if (parent && !folders.has(parent)) return json(404, { error: { code: 'itemNotFound', message: 'no parent' } });
      const body = JSON.parse(init.body);
      const path = parent ? `${parent}/${body.name}` : body.name;
      if (folders.has(path)) return json(409, { error: { code: 'nameAlreadyExists', message: 'exists' } });
      const f = { id: `item-${nextId++}`, permissions: [] };
      folders.set(path, f);
      return json(201, { id: f.id, name: body.name, folder: {} });
    }
    if (method === 'PUT' && (m = /^root:\/(.+):\/content$/.exec(rest))) {
      const f0 = fail('upload'); if (f0) return failed(f0);
      const path = decodeURIComponent(m[1]);
      const parent = path.split('/').slice(0, -1).join('/');
      if (parent && !folders.has(parent)) return json(404, { error: { code: 'itemNotFound', message: 'no parent folder' } });
      files.set(path, { body: init.body, contentType: init.headers['Content-Type'], id: `item-${nextId++}` });
      return json(201, { id: files.get(path).id, name: path.split('/').at(-1), file: {} });
    }
    if (method === 'GET' && (m = /^items\/([^/]+)\/permissions$/.exec(rest))) {
      const f0 = fail('permissions-list'); if (f0) return failed(f0);
      const f = byId(m[1]);
      return f ? json(200, { value: f.permissions }) : json(404, { error: { code: 'itemNotFound', message: 'x' } });
    }
    if (method === 'POST' && (m = /^items\/([^/]+)\/invite$/.exec(rest))) {
      const f0 = fail('invite'); if (f0) return failed(f0);
      const f = byId(m[1]);
      if (!f) return json(404, { error: { code: 'itemNotFound', message: 'x' } });
      const body = JSON.parse(init.body);
      const made = body.recipients.map((r) => ({ id: `perm-${nextId++}`, roles: body.roles, grantedToV2: { group: { id: r.objectId } } }));
      f.permissions.push(...made);
      return json(200, { value: made });
    }
    return json(400, { error: { code: 'badRequest', message: `unhandled ${method} ${rest}` } });
  };

  const seedFolder = (path, permissions = []) => {
    const parts = path.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const sub = parts.slice(0, i).join('/');
      if (!folders.has(sub)) folders.set(sub, { id: `item-${nextId++}`, permissions: [] });
    }
    folders.get(path).permissions.push(...permissions);
  };
  const seedFile = (path) => files.set(path, { body: 'old', contentType: 'text/html', id: `item-${nextId++}` });
  return {
    fetch, calls, folders, files, sent, seedFolder, seedFile,
    kinds: () => calls.map((c) => c.kind),
    permissionsOf: (path) => (folders.get(path)?.permissions ?? []).filter((p) => p.grantedToV2?.group).map((p) => ({ group: p.grantedToV2.group.id, roles: p.roles })),
    bodies: (re) => calls.filter((c) => re.test(c.url)).map((c) => (c.body ? JSON.parse(c.body) : null)),
  };
}
