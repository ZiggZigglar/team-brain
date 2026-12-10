import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerTeamBrainTools, loadInstructions, toToolResult } from '../mcp/src/sdk-adapter.ts';
import { fakeGithub, makeCtx } from './fake-github.mjs';

// A minimal fake zod that records what each field is, so tests can check field names and kinds.
const mk = (type, props = {}) => {
  const o = { type, isOptional: false, ...props };
  o.optional = () => mk(type, { ...props, isOptional: true });
  o.describe = (d) => mk(type, { ...props, isOptional: o.isOptional, description: d });
  o.int = () => mk(type, { ...props, isOptional: o.isOptional });
  return o;
};
const fakeZ = { string: () => mk('string'), number: () => mk('number'), enum: (v) => mk('enum', { values: v }), object: (shape) => ({ type: 'object', shape }) };
const fieldsOf = (schema) => (schema.type === 'object' ? schema.shape : schema);
const expected = {
  search: { query: false, department: true },
  read_note: { path: false },
  whats_new: { days: true },
  add_to_inbox: { department: false, text: false, sourceType: true },
};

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

for (const style of ['object', 'shape']) {
  test(`inputSchema fields per tool (${style} style)`, () => {
    const registered = {};
    registerTeamBrainTools({ registerTool: (n, c) => { registered[n] = c; } }, { z: fakeZ, schemaStyle: style, getContext: async () => ({}) });
    for (const [tool, fields] of Object.entries(expected)) {
      const schema = registered[tool].inputSchema;
      assert.equal(schema.type === 'object', style === 'object', tool);
      const got = fieldsOf(schema);
      assert.deepEqual(Object.keys(got).sort(), Object.keys(fields).sort(), tool);
      for (const [name, optional] of Object.entries(fields)) assert.equal(got[name].isOptional, optional, `${tool}.${name}`);
    }
    assert.deepEqual(fieldsOf(registered.add_to_inbox.inputSchema).sourceType.values, ['person', 'agent']);
  });
}
