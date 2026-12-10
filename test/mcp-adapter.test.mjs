import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerTeamBrainTools, loadInstructions, toToolResult } from '../mcp/src/sdk-adapter.ts';
import { fakeGithub, makeCtx } from './fake-github.mjs';

const chain = (kind) => new Proxy(() => {}, { get: (_, m) => (m === 'kind' ? kind : () => chain(kind)) });
const fakeZ = new Proxy({}, { get: (_, kind) => () => chain(kind) });

test('registers the four tools on a duck-typed server and runs handlers with the host context', async () => {
  const registered = {};
  const server = { registerTool: (name, config, cb) => { registered[name] = { config, cb }; } };
  const fake = fakeGithub();
  let seenExtra;
  registerTeamBrainTools(server, { z: fakeZ, getContext: async (extra) => { seenExtra = extra; return makeCtx(fake, { newId: () => 'z1' }); } });
  assert.deepEqual(Object.keys(registered).sort(), ['add_to_inbox', 'read_note', 'search', 'whats_new']);
  for (const t of Object.values(registered)) assert.ok(t.config.description.length > 20 && t.config.inputSchema);
  const out = await registered.add_to_inbox.cb({ department: 'sales', text: 'A fact.' }, { authInfo: 1 });
  assert.deepEqual(seenExtra, { authInfo: 1 });
  assert.equal(out.isError, undefined);
  assert.match(out.content[0].text, /inbox\/sales\//);
  const bad = await registered.read_note.cb({ path: '../x' }, {});
  assert.equal(bad.isError, true);
});

test('a failing getContext becomes an error result, not a throw', async () => {
  const registered = {};
  registerTeamBrainTools({ registerTool: (n, c, cb) => { registered[n] = cb; } }, { z: fakeZ, getContext: async () => { throw new Error('no session'); } });
  const out = await registered.search({ query: 'x' }, {});
  assert.equal(out.isError, true);
  assert.ok(!out.content[0].text.includes('no session'));
});

test('toToolResult maps ok and refusals', () => {
  assert.equal(toToolResult({ ok: true, message: 'Done.' }).isError, undefined);
  assert.equal(toToolResult({ ok: false, message: 'Nope.' }).isError, true);
});

test('instructions text exists and covers the rules', () => {
  const t = loadInstructions();
  assert.match(t, /add_to_inbox/);
  assert.match(t, /search/i);
  assert.match(t, /never/i);
});
