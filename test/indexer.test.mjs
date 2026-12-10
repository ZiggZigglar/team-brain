import { test } from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { rebuildIndexes } from '../template/tools/indexer.mjs';
import { tmp, put, get, fm } from './helpers.mjs';

function repo() {
  const r = tmp();
  put(r, 'INDEX.md', 'placeholder');
  put(r, 'company/README.md', '# Company notes\n');
  put(r, 'company/holidays.md', `${fm({ description: 'Company holidays for the year.' })}# Holidays\n`);
  put(r, 'departments/ops/INDEX.md', 'placeholder');
  put(r, 'departments/ops/RULES.md', '# Ops rules\n');
  put(r, 'departments/ops/dock.md', `${fm({ description: 'How the loading dock runs.', owner: 'Jane Doe' })}# Dock\n`);
  put(r, 'departments/ops/zebra.md', `${fm({ status: 'draft', description: 'Zebra scanner setup steps.' })}# Zebra scanners\n`);
  put(r, 'departments/ops/log/2026-12-01.md', 'log entry');
  put(r, 'departments/ops/archive/dock.md', `${fm({ status: 'archived', description: 'Archived struck lines from dock.' })}`);
  put(r, 'departments/sales/RULES.md', '# Sales rules\n');
  put(r, 'departments/sales/quotes.md', 'no front matter here\n');
  return r;
}

test('rebuild writes root and department indexes from labels', () => {
  const r = repo();
  const res = rebuildIndexes(r);
  assert.deepEqual(res.written.sort(), ['INDEX.md', 'departments/ops/INDEX.md', 'departments/sales/INDEX.md']);
  const root = get(r, 'INDEX.md');
  assert.match(root, /departments\/ops\/INDEX\.md/);
  assert.match(root, /departments\/sales\/INDEX\.md/);
  assert.match(root, /company\/holidays\.md/);
  assert.match(root, /Company holidays for the year\./);
  assert.doesNotMatch(root, /README/);
  const ops = get(r, 'departments/ops/INDEX.md');
  assert.match(ops, /\[Dock\]\(dock\.md\)/);
  assert.match(ops, /How the loading dock runs\./);
  assert.match(ops, /draft/);
  assert.doesNotMatch(ops, /log|archive|RULES/);
  assert.match(get(r, 'departments/sales/INDEX.md'), /no description/);
});

test('rebuild is deterministic and does not rewrite unchanged files', () => {
  const r = repo();
  rebuildIndexes(r);
  const before = get(r, 'departments/ops/INDEX.md');
  const m = statSync(join(r, 'departments/ops/INDEX.md')).mtimeMs;
  const again = rebuildIndexes(r);
  assert.deepEqual(again.written, []);
  assert.equal(get(r, 'departments/ops/INDEX.md'), before);
  assert.equal(statSync(join(r, 'departments/ops/INDEX.md')).mtimeMs, m);
  // adding a note changes only that department's index and the root
  put(r, 'departments/sales/pricing.md', `${fm()}# Pricing\n`);
  assert.ok(rebuildIndexes(r).written.includes('departments/sales/INDEX.md'));
});

test('notes are listed in a stable alphabetical order', () => {
  const r = repo();
  rebuildIndexes(r);
  const ops = get(r, 'departments/ops/INDEX.md');
  assert.ok(ops.indexOf('dock.md') < ops.indexOf('zebra.md'));
});
