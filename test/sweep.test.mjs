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
  assert.deepEqual(fx.gh.labels(2), ['dept:finance', 'nudge-due', 'pending-approval', 'timed-out']); // nudge-due is left from the day 27 run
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

// Champion nudge (job 3). Issue 2 is the waiting add for finance, created at day 0.
const nudges = (fx) => readMarkers(fx.gh.issue(2).comments, 'nudge');

test('nudge: not at day 2, due at day 3 with a label, marker and result', () => {
  const fx = setup();
  assert.deepEqual(sweep(fx, 2).nudged, []);
  assert.ok(!fx.gh.labels(2).includes('nudge-due'));
  const r = sweep(fx, 3);
  assert.deepEqual(r.nudged, [{ issue: 2, department: 'finance', days: 3 }]);
  assert.ok(fx.gh.labels(2).includes('nudge-due'));
  assert.deepEqual(nudges(fx).map((m) => m.fields.count), ['1']);
  assert.ok(fx.gh.issue(2).comments.some((c) => c.body.includes('Reminder due (label nudge-due): waiting 3 days.')));
  assert.ok(!fx.gh.issue(2).comments.some((c) => /Reminder sent/.test(c.body)), 'the sweep does not claim it was sent');
  assert.ok(!fx.gh.labels(1).includes('nudge-due') && !fx.gh.labels(3).includes('nudge-due'));
});

test('nudge: not again on day 4 or on a rerun the same day, again on day 10', () => {
  const fx = setup();
  sweep(fx, 3);
  assert.deepEqual(sweep(fx, 3).nudged, [], 'rerun does nothing');
  assert.deepEqual(sweep(fx, 4).nudged, []);
  assert.deepEqual(sweep(fx, 9).nudged, []);
  const r = sweep(fx, 10);
  assert.deepEqual(r.nudged, [{ issue: 2, department: 'finance', days: 10 }]);
  assert.deepEqual(nudges(fx).map((m) => m.fields.count), ['1', '2']);
  assert.deepEqual(sweep(fx, 10).nudged, []);
});

test('nudge: none on the run that times the issue out, nor afterwards', () => {
  const fx = setup();
  sweep(fx, 24);
  const r = sweep(fx, 28);
  assert.deepEqual(r.timedOut.map((t) => t.issue), [2]);
  assert.deepEqual(r.nudged, []);
  assert.deepEqual(sweep(fx, 40).nudged, []);
  assert.equal(nudges(fx).length, 1, 'only the day 24 nudge exists');
});

test('nudge: markers from non-bot users are ignored', () => {
  const fx = setup();
  fx.gh.update((s) => {
    s.issues.find((i) => i.number === 2).comments.push({
      body: '<!-- team-brain-nudge\nat: 2027-01-01T00:00:00Z\ncount: 5\n-->', createdAt: s.now, author: { login: 'stranger' },
    });
  });
  const r = sweep(fx, 3);
  assert.deepEqual(r.nudged.map((n) => n.issue), [2]);
  assert.deepEqual(nudges(fx).map((m) => m.fields.count), ['1']);
});

test('nudge: a sweep a little before the exact time still counts the day (cron drift)', () => {
  const fx = setup();
  fx.gh.update((s) => { s.issues.find((i) => i.number === 2).createdAt = '2026-12-10T07:00:00Z'; });
  const at = new Date('2026-12-13T06:23:00Z');
  fx.gh.setNow(at.toISOString());
  const r = runSweep(fx.root, { ...opts(fx), now: at, today: '2026-12-13' });
  assert.deepEqual(r.nudged.map((n) => n.issue), [2]);
});
