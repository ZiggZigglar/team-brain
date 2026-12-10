import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { lintRepo } from '../template/tools/lint.mjs';
import { tmp, put, fm } from './helpers.mjs';

const rules = (ps) => ps.map((p) => p.rule).sort();

test('clean repo has no problems', () => {
  const r = tmp();
  put(r, 'departments/ops/dock.md', `${fm()}- 2026-12-01 (Jane Doe, via MCP): Dock 4 opens at 6 AM.\n`);
  put(r, 'company/README.md', 'no labels needed here');
  put(r, 'departments/ops/RULES.md', 'rules');
  assert.deepEqual(lintRepo(r), []);
});

test('weak labels are reported per rule', () => {
  const r = tmp();
  put(r, 'departments/ops/none.md', '# no front matter\n');
  put(r, 'departments/ops/nodesc.md', '---\nstatus: active\nupdated: 2026-12-01\n---\nx\n');
  put(r, 'departments/ops/short.md', fm({ description: 'too short' }) + 'x\n');
  put(r, 'departments/ops/noupd.md', '---\nstatus: active\ndescription: A description that is long enough.\n---\nx\n');
  put(r, 'departments/ops/badupd.md', fm({ updated: '2026-02-30' }) + 'x\n');
  put(r, 'departments/ops/badstatus.md', fm({ status: 'wip' }) + 'x\n');
  const ps = lintRepo(r);
  const by = (f) => rules(ps.filter((p) => p.file === `departments/ops/${f}`));
  assert.deepEqual(by('none.md'), ['no-front-matter']);
  assert.deepEqual(by('nodesc.md'), ['description-missing']);
  assert.deepEqual(by('short.md'), ['description-short']);
  assert.deepEqual(by('noupd.md'), ['updated-missing']);
  assert.deepEqual(by('badupd.md'), ['updated-invalid']);
  assert.deepEqual(by('badstatus.md'), ['status-unknown']);
});

test('description of exactly 20 characters passes, 19 fails', () => {
  const r = tmp();
  put(r, 'departments/ops/a.md', fm({ description: 'x'.repeat(20) }));
  put(r, 'departments/ops/b.md', fm({ description: 'x'.repeat(19) }));
  assert.deepEqual(lintRepo(r).map((p) => p.file), ['departments/ops/b.md']);
});

test('malformed fact lines are reported with line numbers', () => {
  const r = tmp();
  put(r, 'departments/ops/a.md', `${fm()}- 2026-12-01 (Jane Doe, via Email): bad door\n- 2026-12-01 (Jane Doe, via MCP): ok\n- ~~2026-12-01 (Jane Doe, via MCP): no tail~~\n`);
  const ps = lintRepo(r);
  assert.deepEqual(ps.map((p) => [p.rule, p.line]), [['malformed-fact-line', 6], ['malformed-fact-line', 8]]);
});

test('CLI exits 1 with --json when problems exist, 0 when clean', () => {
  const r = tmp();
  put(r, 'departments/ops/a.md', 'nothing');
  const bad = spawnSync('node', ['template/tools/lint.mjs', r, '--json'], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  const out = JSON.parse(bad.stdout);
  assert.equal(out.ok, false);
  assert.equal(out.problems[0].rule, 'no-front-matter');
  const r2 = tmp();
  put(r2, 'departments/ops/a.md', fm());
  const good = spawnSync('node', ['template/tools/lint.mjs', r2, '--json'], { encoding: 'utf8' });
  assert.equal(good.status, 0);
  assert.equal(JSON.parse(good.stdout).ok, true);
});
