import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createVerifier } from '../mcp/server/src/auth.ts';
import { createApp } from '../mcp/server/src/app.ts';
import { makeGetContext } from '../mcp/server/src/context.ts';
import { TENANT, CLIENT, NOW_MS, makeKey, signToken, fakeEntra } from './entra-fixture.mjs';
import { fakeGithub, CONFIG } from './fake-github.mjs';

// The real MCP SDK wiring, end to end over HTTP. The SDK is installed only in mcp/server
// (`npm ci` there; the package CI runs it as its own job), so the root suite skips this.
let sdk = null;
try {
  sdk = await import('../mcp/server/src/mcp.ts');
} catch (e) {
  if (e?.code !== 'ERR_MODULE_NOT_FOUND') throw e;
}
const skip = sdk ? false : 'MCP SDK not installed (run npm ci in mcp/server)';

const key = makeKey('k1');

async function start(t) {
  const entra = fakeEntra([key]);
  const fake = fakeGithub({ files: { 'company/about.md': '---\nstatus: active\n---\nBluebird moves freight.\n' } });
  const verifier = createVerifier({ tenantId: TENANT, audiences: [CLIENT], requiredScope: 'brain.use', fetch: entra.fetch, now: () => NOW_MS });
  const getContext = makeGetContext({ github: fake.github, config: { get: async () => CONFIG }, now: () => new Date(NOW_MS) });
  const app = createApp({
    resource: { publicUrl: 'https://brain-mcp.bluebird.example', tenantId: TENANT, fullScope: `api://${CLIENT}/brain.use` },
    verify: verifier.verify,
    mcp: sdk.createMcpNodeHandler(getContext),
  });
  const server = createServer((req, res) => { void app(req, res); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  let id = 0;
  const rpc = async (method, params = {}, token = signToken(key)) => {
    const r = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    const text = await r.text();
    // A JSON body, or one SSE event carrying it.
    const body = text.startsWith('{') ? JSON.parse(text) : JSON.parse(text.split('\n').find((l) => l.startsWith('data: ')).slice(6));
    return { status: r.status, body };
  };
  return { rpc, fake };
}

test('initialize, list the four tools and call add_to_inbox as the signed-in user', { skip }, async (t) => {
  const { rpc, fake } = await start(t);
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.status, 200);
  assert.equal(init.body.result.serverInfo.name, 'company-brain');
  assert.match(init.body.result.instructions ?? '', /brain/i);

  const list = await rpc('tools/list');
  assert.deepEqual(list.body.result.tools.map((x) => x.name).sort(), ['add_to_inbox', 'read_note', 'search', 'whats_new']);

  const call = await rpc('tools/call', { name: 'add_to_inbox', arguments: { department: 'sales', text: 'The Reno depot opens at 6am.' } });
  assert.equal(call.body.result.isError, undefined, JSON.stringify(call.body));
  const [path] = [...fake.inbox.keys()];
  assert.match(fake.inbox.get(path), /author: Dana Reyes/);
  assert.match(fake.inbox.get(path), /email: dana@bluebird\.example/);

  const read = await rpc('tools/call', { name: 'read_note', arguments: { path: 'company/about.md' } });
  assert.match(read.body.result.content[0].text, /Bluebird moves freight/);
});
