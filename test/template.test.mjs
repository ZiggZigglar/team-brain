import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lintContent } from '../template/tools/lint.mjs';
import { parseLine } from '../template/tools/lib/lines.mjs';

const T = join(dirname(fileURLToPath(import.meta.url)), '..', 'template');

test('template ships the expected skeleton', () => {
  for (const f of ['CLAUDE.md', 'INDEX.md', 'company/README.md', 'department/RULES.md', 'department/INDEX.md',
    'department/log/.gitkeep', 'department/archive/.gitkeep', 'department/overview.md']) {
    assert.ok(existsSync(join(T, f)), f);
  }
  const rules = readFileSync(join(T, 'department/RULES.md'), 'utf8');
  assert.match(rules, /\{\{title\}\}/);
  assert.match(rules, /\{\{champion\}\}/);
});

test('starter note passes lint and its example fact parses', () => {
  const text = readFileSync(join(T, 'department/overview.md'), 'utf8');
  assert.deepEqual(lintContent('overview.md', text), []);
  const fact = text.split('\n').find((l) => l.startsWith('- 2'));
  assert.ok(parseLine(fact));
});

test('tests make temp folders only through helpers.tmp(), which removes them on exit', async () => {
  const { readdirSync, readFileSync: read } = await import('node:fs');
  const dir = new URL('.', import.meta.url);
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.mjs') && n !== 'helpers.mjs' && n !== 'template.test.mjs')) {
    assert.ok(!/mkdtemp/.test(read(new URL(f, dir), 'utf8')), f);
  }
});
