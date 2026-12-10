import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleApproval } from '../template/tools/approval.mjs';
import { runSweep } from '../template/tools/sweep.mjs';
import { readMarkers } from '../template/tools/lib/approvals.mjs';
import { setup, addLabel, opts, BOT, daysLater } from './approval-fixture.mjs';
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
  assert.deepEqual(r.kept.sort(), [1, 2]);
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
});

test('a timed out issue can still be approved afterwards', () => {
  const fx = setup();
  sweep(fx, 30);
  addLabel(fx.gh, 2, 'approved');
  const r = handleApproval(fx.root, { issue: 2, label: 'approved', sender: BOT, ...opts(fx), now: daysLater(31), today: todayAt(31) });
  assert.equal(r.status, 'applied');
});

test('undo window end also closes the still-open FYI issue', () => {
  const fx = setup();
  assert.equal(fx.gh.issue(1).state, 'OPEN');
  sweep(fx, 6);
  assert.equal(fx.gh.issue(1).state, 'OPEN');
  assert.deepEqual(sweep(fx, 7).kept.includes(1), true);
  assert.equal(fx.gh.issue(1).state, 'CLOSED');
  assert.ok(!fx.gh.labels(1).includes('undo-window'));
});

test('sweep picks up labels whose workflow run was dropped (approved, rejected, undo)', () => {
  const fx = setup();
  addLabel(fx.gh, 2, 'approved'); // added by the service account; the workflow never ran
  const r = sweep(fx, 0);
  assert.deepEqual(r.reprocessed.map((x) => [x.issue, x.label, x.status]), [[2, 'approved', 'applied']]);
  assert.ok(fx.showOrigin('departments/finance/billing.md').includes('second sign-off'));
  addLabel(fx.gh, 2, 'undo');
  const later = { ...opts(fx), now: new Date(daysLater(0).getTime() + 2 * 3600000) };
  assert.deepEqual(runSweep(fx.root, later).reprocessed.map((x) => [x.issue, x.label, x.status]), [[2, 'undo', 'undone']]);
  assert.deepEqual(runSweep(fx.root, later).reprocessed, [], 'nothing left to do');
});

test('sweep honors only labels added by an allowed actor', () => {
  const fx = setup();
  addLabel(fx.gh, 2, 'rejected', 'mallory-x');
  const r = sweep(fx, 0);
  assert.deepEqual(r.reprocessed.map((x) => x.status), ['untrusted-actor']);
  assert.equal(fx.gh.issue(2).state, 'OPEN');
  assert.ok(!fx.gh.labels(2).includes('rejected'));
});

test('a failed log commit stops the sweep before any timed-out label is set', () => {
  const fx = setup();
  const guard = () => ({ ok: false, violations: [{ type: 'shrunk' }] });
  assert.throws(() => sweep(fx, 30, { guard }), /log/i);
  assert.ok(!fx.gh.labels(2).includes('timed-out'));
});

test('sweep leaves a fresh label (under 60 minutes) to the live workflow run', () => {
  const fx = setup();
  fx.gh.setNow('2026-12-10T09:00:00Z');
  addLabel(fx.gh, 2, 'approved');
  const early = runSweep(fx.root, { ...opts(fx), now: new Date('2026-12-10T09:30:00Z') });
  assert.deepEqual(early.reprocessed, []);
  assert.equal(fx.gh.issue(2).state, 'OPEN');
  const late = runSweep(fx.root, { ...opts(fx), now: new Date('2026-12-10T10:01:00Z') });
  assert.deepEqual(late.reprocessed.map((x) => x.status), ['applied']);
});

test('a failure while re-processing one issue is reported and does not stop the sweep', () => {
  const fx = setup();
  addLabel(fx.gh, 2, 'approved');
  fx.gh.failOn('issue view');
  const errors = [];
  const r = sweep(fx, 30, { onError: (e) => errors.push(e) });
  assert.deepEqual(r.reprocessed.map((x) => [x.issue, x.status]), [[2, 'error']]);
  assert.deepEqual(errors, [{ issue: 2, label: 'approved', error: 'Error' }]);
  assert.deepEqual(r.timedOut.map((t) => t.issue), [2], 'the timeout step still ran');
});
