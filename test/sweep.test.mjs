import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleApproval } from '../template/tools/approval.mjs';
import { runSweep } from '../template/tools/sweep.mjs';
import { readMarkers } from '../template/tools/lib/approvals.mjs';
import { setup, addLabel, opts, BOT, daysLater, NOW } from './approval-fixture.mjs';
import { get } from './helpers.mjs';

const todayAt = (n) => daysLater(n).toISOString().slice(0, 10);
const sweep = (fx, days, o = {}) => {
  fx.gh.setNow(daysLater(days).toISOString());
  return runSweep(fx.root, { ...opts(fx), now: daysLater(days), today: todayAt(days), ...o });
};

test('undo window: kept (label removed) at exactly 7 days, not before', () => {
  const fx = setup();
  addLabel(fx.gh, 2, 'approved');
  handleApproval(fx.root, { issue: 2, label: 'approved', sender: BOT, ...opts(fx) });
  assert.ok(fx.gh.labels(2).includes('undo-window'));
  const early = sweep(fx, 6);
  assert.deepEqual(early.kept, []);
  assert.ok(fx.gh.labels(2).includes('undo-window'));
  const r = sweep(fx, 7);
  assert.deepEqual(r.kept, [2]);
  assert.ok(!fx.gh.labels(2).includes('undo-window'));
  assert.match(fx.gh.issue(2).comments.at(-1).body, /kept/i);
  assert.deepEqual(sweep(fx, 8).kept, [], 'nothing left to do the next day');
});

test('timeout: pending-approval issues get timed-out at 28 days, with a log line and a record', () => {
  const fx = setup();
  const r27 = sweep(fx, 27);
  assert.deepEqual(r27.timedOut, []);
  assert.ok(!fx.gh.labels(2).includes('timed-out'));
  const head = fx.headOf('main');
  const r = sweep(fx, 28);
  assert.deepEqual(r.timedOut, [{ issue: 2, department: 'finance', note: 'departments/finance/billing.md' }]);
  assert.deepEqual(fx.gh.labels(2), ['dept:finance', 'pending-approval', 'timed-out']);
  assert.equal(fx.gh.issue(2).state, 'OPEN', 'still waiting; the champion can still approve');
  const [t] = readMarkers(fx.gh.issue(2).comments, 'timeout');
  assert.ok(t.fields.at.startsWith('2027-01-07'));
  assert.match(fx.showOrigin('departments/finance/log/2027-01.md'), /^- 2027-01-07 \(approval\): #2 timed out by Ana Lee: departments\/finance\/billing\.md$/m);
  assert.notEqual(fx.headOf('main'), head);
  // idempotent
  const again = sweep(fx, 29);
  assert.deepEqual(again.timedOut, []);
  assert.equal(get(fx.root, 'departments/finance/log/2027-01.md').split('timed out').length, 2);
});

test('timeout leaves questions and FYI issues alone', () => {
  const fx = setup();
  const r = sweep(fx, 60);
  assert.deepEqual(r.timedOut.map((t) => t.issue), [2]);
  assert.ok(!fx.gh.labels(1).includes('timed-out') && !fx.gh.labels(3).includes('timed-out'));
  assert.ok(NOW);
});

test('a timed out issue can still be approved afterwards', () => {
  const fx = setup();
  sweep(fx, 30);
  addLabel(fx.gh, 2, 'approved');
  const r = handleApproval(fx.root, { issue: 2, label: 'approved', sender: BOT, ...opts(fx), now: daysLater(31), today: todayAt(31) });
  assert.equal(r.status, 'applied');
});
