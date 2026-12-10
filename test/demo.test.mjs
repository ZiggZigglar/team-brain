import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { runDemo } from '../scripts/demo.mjs';
import { parseIssueBody } from '../template/tools/lib/issue-body.mjs';

const DEMO = fileURLToPath(new URL('../scripts/demo.mjs', import.meta.url));
const labelsOf = (c) => c.argv.flatMap((a, i) => (c.argv[i - 1] === '--label' ? [a] : []));
const titleOf = (c) => c.argv[c.argv.indexOf('--title') + 1];

test('offline dry run on the sample company: expected plan, branches, issues and record', () => {
  const r = runDemo({ quiet: true, keep: true });
  try {
    assert.deepEqual(r.prescan.quarantined.map(({ id, rules }) => ({ id, rules })), [{ id: 'f-card1', rules: ['card-number'] }]);
    assert.equal(r.prescan.clean.length, 6);

    // Validated proposals: p2 (agent over person) became a question; p3 is a refusal.
    assert.deepEqual(r.validation.converted, [{ id: 'p2', from: 'supersede', to: 'question', why: 'agent-over-human' }]);
    assert.deepEqual(r.validation.invalid, []);
    assert.deepEqual(r.plan.branches, ['brain/2026-12-10/p1', 'brain/2026-12-10/p4', 'brain/2026-12-10/p5', 'brain/2026-12-10/p6']);

    const issues = r.ghCalls.filter((c) => c.argv[0] === 'issue' && c.argv[1] === 'create');
    assert.deepEqual(issues.map((c) => [titleOf(c), labelsOf(c)]), [
      ['[sales] Update a fact in pricing.md', ['dept:sales', 'fyi', 'undo-window']],
      ['[support] Update a fact in hours.md', ['dept:support', 'pending-approval', 'conflict']],
      ['[finance] Add a fact to billing.md', ['dept:finance', 'pending-approval']],
      ['[finance] Mark a fact stale in billing.md', ['dept:finance', 'pending-approval']],
      ['[sales] Question about pricing.md', ['dept:sales', 'conflict']],
    ]);
    assert.deepEqual(issues.map((c) => parseIssueBody(c.body).branch), ['brain/2026-12-10/p1', 'brain/2026-12-10/p4', 'brain/2026-12-10/p5', 'brain/2026-12-10/p6', null]);
    assert.ok(r.ghCalls.every((c) => ['issue', 'label'].includes(c.argv[0])));

    assert.equal(r.record.status, 'applied');
    assert.deepEqual(r.record.counts, {
      added: 3, superseded: 2, staleMarked: 1, questions: 1, refused: 1, quarantined: 1, invalid: 0,
      merged: 1, waiting: 3, housekeepingStaleMarked: 1, staleCleared: 0, archived: 0,
    });
    assert.deepEqual(r.record.refused, [{ id: 's-note1', rules: ['editor-refused'] }]);
    assert.equal(r.record.processed.length, 7);

    // Never echo the refused or quarantined text.
    const out = r.output + JSON.stringify(r.record) + JSON.stringify(r.ghCalls);
    assert.ok(!out.includes('4111 1111 1111 1111') && !out.includes('4111111111111111'));
    assert.ok(!out.includes('skip the champion'));
    assert.match(r.output, /Bluebird Freight Co\./);
    assert.ok(existsSync(join(r.root, '.editor/runs/2026-12-10.json')));
  } finally {
    r.cleanup();
  }
  assert.equal(existsSync(r.root), false);
});

test('demo wording follows the conversion reason; no deleted root is returned', () => {
  const r = runDemo({ quiet: true });
  assert.equal(r.root, null);
  assert.match(r.output, /p2: an agent tried to replace a person's fact/);
});

test('npm run demo prints a plain summary and exits 0', () => {
  const p = spawnSync(process.execPath, [DEMO], { encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /quarantined/i);
  assert.match(p.stdout, /brain\/2026-12-10\/p1/);
  assert.ok(!p.stdout.includes('4111 1111 1111 1111') && !p.stdout.includes('4111111111111111'));
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.scripts.demo, 'node scripts/demo.mjs');
});
