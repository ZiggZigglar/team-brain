import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readableDepartments, canReadPath, normalizeNotePath } from '../mcp/src/access.ts';

const cfg = (access) => ({ departments: [{ name: 'sales' }, { name: 'finance' }], access });

test('empty access map: everyone reads everything', () => {
  assert.equal(readableDepartments(cfg({}), []), null);
  assert.equal(canReadPath(cfg({}), [], 'departments/finance/a.md'), true);
});

test('group map limits departments; company is always readable', () => {
  const c = cfg({ g1: ['sales'], g2: ['finance'] });
  assert.deepEqual([...readableDepartments(c, ['g1'])], ['sales']);
  assert.deepEqual([...readableDepartments(c, ['g1', 'g2'])].sort(), ['finance', 'sales']);
  assert.equal(canReadPath(c, ['g1'], 'departments/sales/a.md'), true);
  assert.equal(canReadPath(c, ['g1'], 'departments/finance/a.md'), false);
  assert.equal(canReadPath(c, [], 'departments/sales/a.md'), false);
  assert.equal(canReadPath(c, [], 'company/about.md'), true);
});

test('only company/ and departments/ paths are readable', () => {
  assert.equal(canReadPath(cfg({}), [], 'inbox/sales/x.md'), false);
  assert.equal(canReadPath(cfg({}), [], 'tools/guard.mjs'), false);
  assert.equal(canReadPath(cfg({}), [], 'departments/a.md'), false);
});

test('normalizeNotePath refuses traversal and odd paths', () => {
  assert.equal(normalizeNotePath('company/about.md'), 'company/about.md');
  for (const bad of ['../x.md', 'company/../departments/a/b.md', '/company/a.md', 'company\\a.md', 'company/a\0.md', '', 'company//a.md', 'company/./a.md', 5, null]) {
    assert.equal(normalizeNotePath(bad), null, String(bad));
  }
});
