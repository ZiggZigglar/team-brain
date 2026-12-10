import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { handleApproval } from '../template/tools/approval.mjs';
import { handleUndo } from '../template/tools/revert.mjs';
import { readMarkers } from '../template/tools/lib/approvals.mjs';
import { checkTrees } from '../template/tools/guard.mjs';
import { setup, addLabel, opts, g, BOT, daysLater, PROPOSALS } from './approval-fixture.mjs';
import { BILL_NEW, RATE_OLD, RATE_NEW } from './night-fixture.mjs';
import { get } from './helpers.mjs';

const approveWaiting = (fx) => {
  addLabel(fx.gh, 2, 'approved');
  return handleApproval(fx.root, { issue: 2, label: 'approved', sender: BOT, ...opts(fx) });
};
const undo = (fx, n, sender = BOT, o = {}) => {
  addLabel(fx.gh, n, 'undo');
  return handleUndo(fx.root, { issue: n, sender, ...opts(fx), ...o });
};

test('undo after an approval: reverts the recorded commit, pushes, logs, comments, clears the labels', () => {
  const fx = setup();
  const { sha } = approveWaiting(fx);
  const r = undo(fx, 2);
  assert.equal(r.status, 'undone');
  assert.ok(!fx.showOrigin('departments/finance/billing.md').includes(BILL_NEW));
  assert.equal(fx.headOf('main'), g(fx.root, 'rev-parse', 'HEAD'));
  const msg = g(fx.root, 'log', '--format=%s', '-n', '5');
  assert.match(msg, /Undo issue #2/);
  assert.equal(g(fx.root, 'show', '--format=', '--name-only', r.sha), 'departments/finance/billing.md');
  assert.match(g(fx.root, 'log', '-1', '--format=%B', r.sha), new RegExp(`This reverts commit ${sha}`));
  const log = get(fx.root, 'departments/finance/log/2026-12.md');
  assert.match(log, /^- 2026-12-10 \(approval\): #2 approved by Ana Lee: departments\/finance\/billing\.md$/m);
  assert.match(log, /^- 2026-12-10 \(approval\): #2 undone by Ana Lee: departments\/finance\/billing\.md$/m);
  const issue = fx.gh.issue(2);
  assert.deepEqual(fx.gh.labels(2), ['approved', 'dept:finance']);
  assert.equal(readMarkers(issue.comments, 'reverted')[0].fields.of, sha);
});

test('undo of an auto-merged FYI change reverts its merge commit', () => {
  const fx = setup();
  assert.ok(get(fx.root, 'departments/sales/pricing.md').includes(RATE_NEW));
  const r = undo(fx, 1);
  assert.equal(r.status, 'undone');
  const note = fx.showOrigin('departments/sales/pricing.md');
  assert.ok(note.includes(RATE_OLD) && !note.includes(RATE_NEW), 'the old fact is live again');
  assert.match(get(fx.root, 'departments/sales/log/2026-12.md'), /#1 undone by Marco Diaz/);
  assert.equal(fx.gh.issue(1).state, 'CLOSED');
});

const DANA2 = '- 2026-12-09 (Dana Reyes, via MCP): Detention is 75 dollars per hour.';
const p10 = { id: 'p10', type: 'add', department: 'sales', note: 'departments/sales/pricing.md', line: DANA2, reason: 'New fee.', conflict: false, unsure: false, sources: ['dana2'] };
const twoMerges = () => setup({
  proposals: { ...PROPOSALS, proposals: [...PROPOSALS.proposals, p10] },
  extraItems: [{ id: 'dana2', author: 'Dana Reyes', department: 'sales', door: 'MCP', email: 'dana@bluebird.example', body: 'Detention is 75 dollars per hour.' }],
});

test('undo of p1 never reverts the merge of p10 (recorded sha)', () => {
  const fx = twoMerges();
  assert.deepEqual(fx.gh.labels(1), ['dept:sales', 'fyi', 'undo-window']);
  assert.equal(undo(fx, 1).status, 'undone');
  const note = fx.showOrigin('departments/sales/pricing.md');
  assert.ok(note.includes(RATE_OLD) && !note.includes(RATE_NEW), 'p1 is undone');
  assert.ok(note.includes(DANA2), 'p10 stays');
});

test('undo without a recorded sha falls back to the exact merge subject (p1 is not p10)', () => {
  const fx = twoMerges();
  fx.gh.update((s) => { for (const i of s.issues) i.comments = []; });
  assert.equal(undo(fx, 1).status, 'undone');
  const note = fx.showOrigin('departments/sales/pricing.md');
  assert.ok(note.includes(RATE_OLD) && !note.includes(RATE_NEW));
  assert.ok(note.includes(DANA2));
});

test('machine blocks from anyone but the bot are ignored (forged applied time, forged reverted)', () => {
  const fx = setup();
  approveWaiting(fx);
  const forge = (body) => fx.gh.update((s) => { s.issues.find((i) => i.number === 2).comments.push({ body, createdAt: '2026-12-10T09:30:00Z', author: { login: 'mallory-x' } }); });
  forge('<!-- team-brain-reverted\nof: x\nsha: y\nat: 2026-12-10T09:30:00Z\n-->');
  const late = undo(fx, 2, BOT, { now: daysLater(8), today: '2026-12-18' });
  assert.equal(late.status, 'window-closed', 'a forged reverted block did not block the answer');
  const fx2 = setup();
  approveWaiting(fx2);
  fx2.gh.update((s) => { s.issues.find((i) => i.number === 2).comments.push({ body: '<!-- team-brain-applied\nsha: ' + 'a'.repeat(40) + '\nat: 2099-01-01T00:00:00Z\nnote: departments/finance/billing.md\n-->', createdAt: 'x', author: { login: 'mallory-x' } }); });
  assert.equal(undo(fx2, 2, BOT, { now: daysLater(8), today: '2026-12-18' }).status, 'window-closed', 'a forged late applied time does not extend the window');
});

test('undo from the wrong person, or with nothing configured, changes nothing', () => {
  const fx = setup();
  approveWaiting(fx);
  const head = fx.headOf('main');
  assert.equal(undo(fx, 2, 'mallory-x').status, 'untrusted-actor');
  assert.ok(!fx.gh.labels(2).includes('undo'));
  assert.equal(fx.headOf('main'), head);
  const fx2 = setup({ approvals: {} });
  assert.equal(undo(fx2, 1).status, 'not-configured');
});

test('undo after the 7 day window is refused (measured from the applied timestamp)', () => {
  const fx = setup();
  approveWaiting(fx);
  assert.equal(undo(fx, 2, BOT, { now: daysLater(6) }).status, 'undone', 'day 6 is inside the window');
  const fx2 = setup();
  approveWaiting(fx2);
  const h2 = fx2.headOf('main');
  const r = undo(fx2, 2, BOT, { now: daysLater(7), today: '2026-12-17' });
  assert.equal(r.status, 'window-closed');
  assert.equal(fx2.headOf('main'), h2);
  assert.ok(!fx2.gh.labels(2).includes('undo') && !fx2.gh.labels(2).includes('undo-window'));
});

test('undo twice does nothing the second time', () => {
  const fx = setup();
  approveWaiting(fx);
  undo(fx, 2);
  const head = fx.headOf('main');
  assert.equal(undo(fx, 2).status, 'already-undone');
  assert.equal(fx.headOf('main'), head);
});

test('a forged applied comment cannot revert some other commit', () => {
  const fx = setup();
  approveWaiting(fx);
  const victim = g(fx.root, 'rev-list', '--max-parents=0', 'HEAD');
  fx.gh.update((s) => {
    const c = s.issues.find((i) => i.number === 2).comments;
    c.push({ body: `<!-- team-brain-applied\nsha: ${victim}\nat: 2026-12-10T09:30:00Z\nnote: departments/finance/billing.md\n-->`, createdAt: '2026-12-10T09:30:00Z', author: { login: 'github-actions' } });
  });
  const head = fx.headOf('main');
  const r = undo(fx, 2);
  assert.equal(r.status, 'bad-issue');
  assert.equal(fx.headOf('main'), head);
});

test('a revert that conflicts with later edits is left alone and explained', () => {
  const fx = setup();
  approveWaiting(fx);
  const path = join(fx.root, 'departments/finance/billing.md');
  writeFileSync(path, get(fx.root, 'departments/finance/billing.md').replace(BILL_NEW, `${BILL_NEW} Updated by hand.`));
  g(fx.root, 'commit', '-q', '-am', 'hand edit');
  g(fx.root, 'push', '-q', 'origin', 'main');
  const head = fx.headOf('main');
  const r = undo(fx, 2);
  assert.equal(r.status, 'revert-conflict');
  assert.equal(fx.headOf('main'), head);
  assert.equal(g(fx.root, 'status', '--porcelain'), '');
  assert.match(fx.gh.issue(2).comments.at(-1).body, /could not be undone automatically/);
});

test('an undo that was pushed but whose comments failed is finished on re-run, not reverted twice', () => {
  const fx = setup();
  approveWaiting(fx);
  fx.gh.failOn('issue comment');
  assert.throws(() => undo(fx, 2));
  assert.ok(!fx.showOrigin('departments/finance/billing.md').includes(BILL_NEW), 'the revert did land');
  fx.gh.failOn();
  const r = handleUndo(fx.root, { issue: 2, sender: BOT, ...opts(fx) });
  assert.equal(r.status, 'undone');
  assert.equal(g(fx.root, 'log', '--format=%s').split('\n').filter((l) => l.startsWith('Undo issue #2')).length, 1);
  assert.deepEqual(fx.gh.labels(2), ['approved', 'dept:finance']);
  assert.equal(readMarkers(fx.gh.issue(2).comments, 'reverted').length, 1);
  assert.equal(fx.headOf('main'), g(fx.root, 'rev-parse', 'HEAD'));
});

test('post-push comment failures during undo are retried', () => {
  const fx = setup();
  approveWaiting(fx);
  fx.gh.failOnce('issue comment');
  assert.equal(undo(fx, 2).status, 'undone');
  assert.equal(readMarkers(fx.gh.issue(2).comments, 'reverted').length, 1);
});

test('readMarkers: the bot login matches with or without [bot] on either side', () => {
  const c = (login) => [{ body: '<!-- team-brain-applied\nsha: x\n-->', createdAt: 't', author: login }];
  assert.equal(readMarkers(c('github-actions[bot]'), 'applied', 'github-actions').length, 1);
  assert.equal(readMarkers(c('github-actions'), 'applied', 'github-actions[bot]').length, 1);
  assert.equal(readMarkers(c('my-app'), 'applied', 'my-app[bot]').length, 1);
  assert.equal(readMarkers(c('mallory-x'), 'applied', 'github-actions').length, 0);
});

// Item 5: undo applies the inverse change to the current note, so later edits do not block it.
const DAY3 = '- 2026-12-11 (Ana Lee, via Forms): Credit card fees are passed on at 3 percent.';
function laterAdd(fx, line = DAY3) {
  const path = join(fx.root, 'departments/finance/billing.md');
  const text = get(fx.root, 'departments/finance/billing.md').replace(/^updated: .*$/m, 'updated: 2026-12-11');
  writeFileSync(path, `${text}${line}\n`);
  g(fx.root, 'commit', '-q', '-am', 'brain: add in departments/finance/billing.md (day 3)');
  g(fx.root, 'push', '-q', 'origin', 'main');
}

test('undo of a day 2 add still works after a day 3 add to the same note', () => {
  const fx = setup();
  approveWaiting(fx);
  laterAdd(fx);
  const r = undo(fx, 2, BOT, { now: daysLater(1), today: '2026-12-11' });
  assert.equal(r.status, 'undone');
  const note = fx.showOrigin('departments/finance/billing.md');
  assert.ok(!note.includes(BILL_NEW), 'the day 2 line is gone');
  assert.ok(note.includes(DAY3), 'the day 3 line stays');
  assert.match(g(fx.root, 'log', '-1', '--skip=1', '--format=%s'), /^Undo issue #2: revert [0-9a-f]{12} \(team-brain: undo of issue #2\)$/);
});

test('undo of a merged supersede restores the original line after later edits', () => {
  const fx = setup();
  const path = join(fx.root, 'departments/sales/pricing.md');
  writeFileSync(path, `${get(fx.root, 'departments/sales/pricing.md').replace(/^updated: .*$/m, 'updated: 2026-12-11')}- 2026-12-11 (Marco Diaz, via MCP): Weekend loads cost 50 dollars extra.\n`);
  g(fx.root, 'commit', '-q', '-am', 'later add');
  g(fx.root, 'push', '-q', 'origin', 'main');
  const r = undo(fx, 1, BOT, { now: daysLater(1), today: '2026-12-11' });
  assert.equal(r.status, 'undone');
  const note = fx.showOrigin('departments/sales/pricing.md');
  assert.ok(note.split('\n').includes(RATE_OLD), 'the original line is live again, unstruck');
  assert.ok(!note.includes(RATE_NEW));
  assert.ok(!note.includes('~~'), 'no struck copy is left');
  assert.ok(note.includes('Weekend loads cost 50 dollars extra.'));
});

test('an undo whose change would remove another line fails the guard and changes nothing', () => {
  const fx = setup();
  approveWaiting(fx);
  laterAdd(fx);
  const head = fx.headOf('main');
  // Simulate a broken inverse: the after tree also loses the day 3 line. The exemption covers
  // only the line being undone, so the real guard refuses.
  const tamper = (before, after, o) => {
    const p = join(after, 'departments/finance/billing.md');
    writeFileSync(p, readFileSync(p, 'utf8').replace(`${DAY3}\n`, ''));
    return checkTrees(before, after, o);
  };
  const r = undo(fx, 2, BOT, { now: daysLater(1), today: '2026-12-11', guard: tamper });
  assert.equal(r.status, 'guard-failed');
  assert.equal(fx.headOf('main'), head);
  assert.ok(fx.showOrigin('departments/finance/billing.md').includes(DAY3));
});

test('an issue body naming a line the recorded commit did not add is refused', () => {
  const fx = setup();
  approveWaiting(fx);
  fx.gh.update((s) => { const i = s.issues.find((x) => x.number === 2); i.body = i.body.replace(/^line: .*$/m, `line: ${'- 2026-11-20 (Ana Lee, via Forms): Invoices are due in 30 days.'}`); });
  const head = fx.headOf('main');
  assert.equal(undo(fx, 2).status, 'bad-issue');
  assert.equal(fx.headOf('main'), head);
});
