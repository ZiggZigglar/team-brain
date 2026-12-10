import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { checkTrees } from '../template/tools/guard.mjs';
import { strikeLine } from '../template/tools/lib/lines.mjs';
import { tmp, put, fm } from './helpers.mjs';

const L = (i) => `- 2026-12-01 (Jane Doe, via MCP): Fact number ${i}.`;
const F = fm();

function pair(beforeText, afterText, path = 'departments/ops/dock.md') {
  const b = tmp(), a = tmp();
  put(b, path, beforeText);
  put(a, path, afterText);
  return [b, a];
}

test('identical trees pass', () => {
  const [b, a] = pair(`${F}${L(1)}\n`, `${F}${L(1)}\n`);
  assert.deepEqual(checkTrees(b, a), { ok: true, violations: [] });
});

test('a vanished fact line fails', () => {
  const pad = 'x'.repeat(400);
  const [b, a] = pair(`${F}${pad}\n${L(1)}\n${L(2)}\n`, `${F}${pad}\n${L(1)}\n`);
  const r = checkTrees(b, a);
  assert.equal(r.ok, false);
  assert.equal(r.violations.length, 1);
  assert.equal(r.violations[0].type, 'vanished-line');
  assert.equal(r.violations[0].file, 'departments/ops/dock.md');
});

test('struck, stale-marked and reconfirmed lines are not vanished', () => {
  const pad = `${'padding text '.repeat(40)}\n`;
  const before = `${F}${pad}${L(1)}\n${L(2)}\n${L(3)}\n`;
  const after = `${F}${pad}${strikeLine(L(1), { date: '2026-12-05', by: 'editor', reason: 'changed' })}\n${L(2)} [stale]\n${L(3)} (reconfirmed 2026-12-06)\n`;
  const [b, a] = pair(before, after);
  assert.deepEqual(checkTrees(b, a), { ok: true, violations: [] });
});

test('a changed fact text counts as a vanished line', () => {
  const [b, a] = pair(`${F}${'p'.repeat(500)}\n${L(1)}\n`, `${F}${'p'.repeat(500)}\n${L(1).replace('number', 'NUMBER')}\n`);
  assert.equal(checkTrees(b, a).violations[0].type, 'vanished-line');
});

test('new lines and new files are fine', () => {
  const [b, a] = pair(`${F}${L(1)}\n`, `${F}${L(1)}\n${L(2)}\n`);
  put(a, 'departments/ops/new.md', `${F}${L(9)}\n`);
  assert.equal(checkTrees(b, a).ok, true);
});

test('shrink guard: 9.9 percent passes, exactly 10 passes, 10.1 fails', () => {
  const mk = (n) => 'a'.repeat(n - 1) + '\n'; // n bytes, no fact lines
  const run = (afterBytes) => {
    const [b, a] = pair(mk(1000), mk(afterBytes));
    return checkTrees(b, a);
  };
  assert.equal(run(901).ok, true); // 9.9 percent smaller
  assert.equal(run(900).ok, true); // exactly 10 percent is allowed
  const r = run(899); // 10.1 percent smaller
  assert.equal(r.ok, false);
  assert.equal(r.violations[0].type, 'shrunk');
  assert.ok(r.violations[0].percent > 10);
});

test('deleting a note fails', () => {
  const b = tmp(), a = tmp();
  put(b, 'departments/ops/dock.md', `${F}${L(1)}\n`);
  put(a, 'departments/ops/other.md', F);
  const types = checkTrees(b, a).violations.map((v) => v.type).sort();
  assert.deepEqual(types, ['missing-file', 'vanished-line']);
});

test('archiving struck lines is allowed when they appear in the archive file', () => {
  const struck = strikeLine(L(1), { date: '2026-10-01', by: 'editor', reason: 'changed' });
  const struck2 = strikeLine(L(2), { date: '2026-10-01', by: 'editor', reason: 'changed' });
  const live = L(3);
  const b = tmp(), a = tmp();
  put(b, 'departments/ops/dock.md', `${F}${live}\n${struck}\n${struck2}\n`);
  put(a, 'departments/ops/dock.md', `${F}${live}\n`);
  put(a, 'departments/ops/archive/dock.md', `${fm({ status: 'archived' })}${struck}\n${struck2}\n`);
  assert.deepEqual(checkTrees(b, a), { ok: true, violations: [] });
});

test('lines that left the note without landing in the archive fail', () => {
  const struck = strikeLine(L(1), { date: '2026-10-01', by: 'editor', reason: 'changed' });
  const b = tmp(), a = tmp();
  put(b, 'departments/ops/dock.md', `${F}${L(3)}\n${struck}\n`);
  put(a, 'departments/ops/dock.md', `${F}${L(3)}\n`);
  const r = checkTrees(b, a);
  assert.equal(r.ok, false);
  assert.ok(r.violations.some((v) => v.type === 'vanished-line'));
});

test('moving a line into the wrong note archive is not accepted', () => {
  const struck = strikeLine(L(1), { date: '2026-10-01', by: 'editor', reason: 'changed' });
  const b = tmp(), a = tmp();
  put(b, 'departments/ops/dock.md', `${F}${L(3)}\n${struck}\n`);
  put(a, 'departments/ops/dock.md', `${F}${L(3)}\n`);
  put(a, 'departments/ops/archive/other.md', `${F}${struck}\n`);
  assert.equal(checkTrees(b, a).ok, false);
});

test('company notes are guarded too; INDEX.md is not', () => {
  const b = tmp(), a = tmp();
  put(b, 'company/holidays.md', `${F}${'p'.repeat(300)}\n${L(1)}\n`);
  put(a, 'company/holidays.md', `${F}${'p'.repeat(300)}\n`);
  put(b, 'departments/ops/INDEX.md', 'x'.repeat(1000));
  put(a, 'departments/ops/INDEX.md', 'x');
  const r = checkTrees(b, a);
  assert.ok(r.violations.length >= 1);
  assert.ok(r.violations.every((v) => v.file === 'company/holidays.md'));
  assert.ok(r.violations.some((v) => v.type === 'vanished-line'));
});

test('CLI: exit 1 and JSON listing on violation, 0 on pass', () => {
  const [b, a] = pair(`${F}${'p'.repeat(500)}\n${L(1)}\n`, `${F}${'p'.repeat(500)}\n`);
  const bad = spawnSync('node', ['template/tools/guard.mjs', b, a, '--json'], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).violations[0].type, 'vanished-line');
  const [b2, a2] = pair(`${F}${L(1)}\n`, `${F}${L(1)}\n`);
  assert.equal(spawnSync('node', ['template/tools/guard.mjs', b2, a2, '--json'], { encoding: 'utf8' }).status, 0);
});

test('thresholds come from the before tree; a loosened after config is a violation', () => {
  const [b, a] = pair(`${F}${'p'.repeat(500)}\n`, `${F}${'p'.repeat(100)}\n`);
  put(a, '.team-brain/config.json', JSON.stringify({ thresholds: { shrinkPercent: 100 } }));
  const r = checkTrees(b, a);
  assert.equal(r.ok, false);
  assert.ok(r.violations.some((v) => v.type === 'shrunk'));
  assert.ok(r.violations.some((v) => v.type === 'thresholds-changed'));
  const cli = spawnSync('node', ['template/tools/guard.mjs', b, a, '--json'], { encoding: 'utf8' });
  assert.equal(cli.status, 1);
});

test('a live (unstruck) fact moved to the archive fails', () => {
  const b = tmp(), a = tmp();
  put(b, 'departments/ops/dock.md', `${F}${L(3)}\n${L(1)}\n`);
  put(a, 'departments/ops/dock.md', `${F}${L(3)}\n`);
  put(a, 'departments/ops/archive/dock.md', `${fm({ status: 'archived' })}${L(1)}\n`);
  const r = checkTrees(b, a);
  assert.equal(r.ok, false);
  assert.ok(r.violations.some((v) => v.type === 'vanished-line'));
});

test('a struck line already in the before archive gets no credit for leaving the note', () => {
  const struck = strikeLine(L(1), { date: '2026-10-01', by: 'editor', reason: 'changed' });
  const b = tmp(), a = tmp();
  put(b, 'departments/ops/dock.md', `${F}${L(3)}\n${struck}\n`);
  put(b, 'departments/ops/archive/dock.md', `${F}${struck}\n`);
  put(a, 'departments/ops/dock.md', `${F}${L(3)}\n`);
  put(a, 'departments/ops/archive/dock.md', `${F}${struck}\n`);
  assert.equal(checkTrees(b, a).ok, false);
});

test('nested INDEX.md notes are guarded; department INDEX.md is not', () => {
  const b = tmp(), a = tmp();
  put(b, 'departments/ops/sub/INDEX.md', `${F}${'p'.repeat(300)}\n${L(1)}\n`);
  put(a, 'departments/ops/sub/INDEX.md', `${F}${'p'.repeat(300)}\n`);
  assert.ok(checkTrees(b, a).violations.some((v) => v.type === 'vanished-line'));
});

test('duplicate fact lines are counted', () => {
  const [b, a] = pair(`${F}${'p'.repeat(2000)}\n${L(1)}\n${L(1)}\n`, `${F}${'p'.repeat(2000)}\n${L(1)}\n`);
  assert.ok(checkTrees(b, a).violations.some((v) => v.type === 'vanished-line'));
});

test('an undo exemption covers exactly one fact line in one note, shrink included', () => {
  const key = (i) => `2026-12-01|Jane Doe|person|MCP|Fact number ${i}.`;
  // Removing the exempt line passes even when the note shrinks a lot.
  let [b, a] = pair(`${F}${L(1)}\n${L(2)}\n`, `${F}${L(1)}\n`);
  assert.deepEqual(checkTrees(b, a, { exempt: { file: 'departments/ops/dock.md', key: key(2) } }), { ok: true, violations: [] });
  // Any other vanished line still fails.
  [b, a] = pair(`${F}${L(1)}\n${L(2)}\n${L(3)}\n`, `${F}${L(1)}\n`);
  const r = checkTrees(b, a, { exempt: { file: 'departments/ops/dock.md', key: key(2) } });
  assert.equal(r.ok, false);
  assert.deepEqual(r.violations.filter((v) => v.type === 'vanished-line').map((v) => v.line), [L(3)]);
  // Only one occurrence, and only in the named note.
  [b, a] = pair(`${F}${L(2)}\n${L(2)}\n`, `${F}`);
  assert.equal(checkTrees(b, a, { exempt: { file: 'departments/ops/dock.md', key: key(2) } }).ok, false);
  [b, a] = pair(`${F}${L(1)}\n${L(2)}\n`, `${F}${L(1)}\n`);
  assert.equal(checkTrees(b, a, { exempt: { file: 'departments/ops/other.md', key: key(2) } }).ok, false);
});

test('an undo exemption with restore lets one struck line turn back into its live line', () => {
  const key = (i) => `2026-12-01|Jane Doe|person|MCP|Fact number ${i}.`;
  const struck = strikeLine(L(1), { date: '2026-12-10', by: 'editor', reason: 'a much longer reason so the struck line is far bigger' });
  const [b, a] = pair(`${F}${struck}\n${L(2)}\n`, `${F}${L(1)}\n`);
  assert.equal(checkTrees(b, a, { exempt: { file: 'departments/ops/dock.md', key: key(2) } }).ok, false, 'without restore the shorter line is a shrink');
  assert.deepEqual(checkTrees(b, a, { exempt: { file: 'departments/ops/dock.md', key: key(2), restore: key(1) } }), { ok: true, violations: [] });
});
