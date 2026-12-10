import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { handleApproval } from '../template/tools/approval.mjs';
import { checkTrees } from '../template/tools/guard.mjs';
import { readMarkers } from '../template/tools/lib/approvals.mjs';
import { setup, addLabel, opts, g, BOT, BILL2, PROPOSALS, NIGHT } from './approval-fixture.mjs';
import { BILL, BILL_NEW } from './night-fixture.mjs';
import { get, tmp } from './helpers.mjs';

const PENDING = 2; // the waiting finance add (issue numbers follow creation order: fyi, waiting, question)
const run = (fx, n, label, sender = BOT, o = {}) => {
  addLabel(fx.gh, n, label, sender);
  return handleApproval(fx.root, { issue: n, label, sender, ...opts(fx), ...o });
};

test('fixture: nightly leaves issue 1 merged (fyi), issue 2 waiting, issue 3 a question', () => {
  const fx = setup();
  assert.deepEqual(fx.gh.labels(1), ['dept:sales', 'fyi', 'undo-window']);
  assert.deepEqual(fx.gh.labels(2), ['dept:finance', 'pending-approval']);
  assert.deepEqual(fx.originBranches(), ['brain/2026-12-10/p3']);
});

test('approved: re-applies the change on the current main, pushes, closes, logs, keeps the undo window', () => {
  const fx = setup();
  const r = run(fx, PENDING, 'approved');
  assert.equal(r.status, 'applied');
  assert.ok(fx.showOrigin('departments/finance/billing.md').includes(BILL_NEW), 'pushed to origin main');
  assert.equal(fx.headOf('main'), g(fx.root, 'rev-parse', 'HEAD'));
  assert.deepEqual(fx.originBranches(), [], 'remote branch deleted');
  assert.equal(g(fx.root, 'branch', '--list', 'brain/2026-12-10/p3'), '', 'local branch deleted');
  const issue = fx.gh.issue(PENDING);
  assert.equal(issue.state, 'CLOSED');
  assert.equal(issue.closeReason, 'completed');
  assert.deepEqual(fx.gh.labels(PENDING), ['approved', 'dept:finance', 'undo-window']);
  const [applied] = readMarkers(issue.comments, 'applied');
  assert.match(applied.fields.sha, /^[0-9a-f]{40}$/);
  assert.equal(applied.fields.at, '2026-12-10T09:00:00Z');
  assert.match(g(fx.root, 'log', '-1', '--format=%s', applied.fields.sha), /issue #2/);
  assert.equal(g(fx.root, 'show', '--name-only', '--format=', applied.fields.sha), 'departments/finance/billing.md');
  assert.equal(get(fx.root, 'departments/finance/log/2026-12.md'),
    '# Approval log 2026-12\n\n- 2026-12-10 (approval): #2 approved by Ana Lee: departments/finance/billing.md\n');
});

test('approved: two waiting branches on the same note both land (re-apply, not git merge)', () => {
  const second = { id: 'p7', type: 'add', department: 'finance', note: 'departments/finance/billing.md', line: BILL2, reason: 'New late fee rule.', conflict: false, unsure: false, sources: ['ana2'] };
  const fx = setup({
    proposals: { ...PROPOSALS, proposals: [...PROPOSALS.proposals, second] },
    extraItems: [{ id: 'ana2', body: 'Late fees start after 45 days overdue.' }],
  });
  const waiting = fx.originBranches();
  assert.deepEqual(waiting, ['brain/2026-12-10/p3', 'brain/2026-12-10/p7']);
  assert.throws(() => g(fx.root, 'merge', '--no-commit', 'origin/brain/2026-12-10/p3', 'origin/brain/2026-12-10/p7'), 'a plain merge of the two would conflict');
  g(fx.root, 'merge', '--abort');
  assert.equal(run(fx, 2, 'approved').status, 'applied');
  assert.equal(run(fx, 3, 'approved').status, 'applied');
  const note = fx.showOrigin('departments/finance/billing.md');
  assert.ok(note.includes(BILL_NEW) && note.includes(BILL2));
});

test('approved: target line already gone -> comment, closed as not planned, log, no change', () => {
  const sup = { id: 'p8', type: 'supersede', department: 'finance', note: 'departments/finance/billing.md', target: BILL, line: BILL_NEW, reason: 'Newer rule.', conflict: false, unsure: false, sources: ['ana1'] };
  const fx = setup({ proposals: { night: NIGHT, proposals: [sup] } });
  const note = join(fx.root, 'departments/finance/billing.md');
  writeFileSync(note, get(fx.root, 'departments/finance/billing.md').replace('30 days', '30 days from delivery'));
  g(fx.root, 'commit', '-q', '-am', 'someone edited it');
  g(fx.root, 'push', '-q', 'origin', 'main');
  const head = g(fx.root, 'rev-parse', 'HEAD');
  const r = run(fx, 1, 'approved');
  assert.equal(r.status, 'skipped');
  assert.equal(fx.gh.issue(1).state, 'CLOSED');
  assert.equal(fx.gh.issue(1).closeReason, 'not planned');
  assert.match(fx.gh.issue(1).comments.at(-1).body, /no longer in the note/);
  assert.ok(!get(fx.root, 'departments/finance/billing.md').includes(BILL_NEW));
  assert.equal(g(fx.root, 'diff', '--name-only', head, 'HEAD'), 'departments/finance/log/2026-12.md');
  assert.match(get(fx.root, 'departments/finance/log/2026-12.md'), /#1 skipped by Ana Lee: departments\/finance\/billing\.md/);
  assert.deepEqual(fx.originBranches(), []);
});

test('rejected: branch deleted, issue closed as not planned, log line, notes untouched', () => {
  const fx = setup();
  const r = run(fx, PENDING, 'rejected');
  assert.equal(r.status, 'rejected');
  assert.deepEqual(fx.originBranches(), []);
  assert.equal(fx.gh.issue(PENDING).state, 'CLOSED');
  assert.equal(fx.gh.issue(PENDING).closeReason, 'not planned');
  assert.ok(!fx.showOrigin('departments/finance/billing.md').includes(BILL_NEW));
  assert.match(fx.showOrigin('departments/finance/log/2026-12.md'), /^- 2026-12-10 \(approval\): #2 rejected by Ana Lee: departments\/finance\/billing\.md$/m);
  assert.ok(!fx.gh.labels(PENDING).includes('undo-window'));
});

test('a label from anyone but the service account (or a listed admin) is removed and changes nothing', () => {
  const fx = setup();
  const head = fx.headOf('main');
  const r = run(fx, PENDING, 'approved', 'mallory-x');
  assert.equal(r.status, 'untrusted-actor');
  assert.equal(fx.headOf('main'), head);
  assert.equal(fx.gh.issue(PENDING).state, 'OPEN');
  assert.ok(!fx.gh.labels(PENDING).includes('approved'));
  assert.match(fx.gh.issue(PENDING).comments.at(-1).body, /not allowed to approve/);
  assert.deepEqual(fx.originBranches(), ['brain/2026-12-10/p3']);
  // case-insensitive match, and a listed admin works
  assert.equal(run(fx, PENDING, 'approved', 'Bluebird-Flow').status, 'applied');
});

test('listed admins may approve', () => {
  const fx = setup({ approvals: { serviceAccount: BOT, admins: ['jane-doe'] } });
  assert.equal(run(fx, PENDING, 'approved', 'jane-doe').status, 'applied');
  assert.match(get(fx.root, 'departments/finance/log/2026-12.md'), /#2 approved by Ana Lee/);
});

test('no service account configured: refuses to act and explains the setup', () => {
  const fx = setup({ approvals: {} });
  const head = fx.headOf('main');
  const r = run(fx, PENDING, 'approved');
  assert.equal(r.status, 'not-configured');
  assert.equal(fx.headOf('main'), head);
  assert.equal(fx.gh.issue(PENDING).state, 'OPEN');
  assert.match(fx.gh.issue(PENDING).comments.at(-1).body, /approvals\.serviceAccount/);
});

test('guard failure: nothing lands, issue stays open, rule names only in the comment', () => {
  const fx = setup();
  const head = fx.headOf('main');
  const guard = () => ({ ok: false, violations: [{ type: 'shrunk', file: 'departments/finance/billing.md' }] });
  const r = run(fx, PENDING, 'approved', BOT, { guard });
  assert.equal(r.status, 'guard-failed');
  assert.equal(fx.headOf('main'), head);
  assert.equal(g(fx.root, 'rev-parse', 'HEAD'), head);
  assert.equal(fx.gh.issue(PENDING).state, 'OPEN');
  assert.ok(!fx.gh.labels(PENDING).includes('approved'));
  assert.match(fx.gh.issue(PENDING).comments.at(-1).body, /shrunk/);
  assert.deepEqual(fx.originBranches(), ['brain/2026-12-10/p3']);
});

test('only open pending-approval change issues are acted on', () => {
  const fx = setup();
  const head = fx.headOf('main');
  assert.equal(run(fx, 1, 'approved').status, 'not-pending', 'an FYI issue is already merged');
  assert.equal(run(fx, 3, 'approved').status, 'not-pending', 'a question has nothing to merge');
  assert.equal(fx.headOf('main'), head);
  assert.equal(run(fx, PENDING, 'approved').status, 'applied');
  assert.equal(run(fx, PENDING, 'approved').status, 'ignored-closed', 'a second label does nothing');
});

test('an edited issue body cannot point the tool at another branch or path', () => {
  const fx = setup();
  const head = fx.headOf('main');
  const tamper = (from, to) => fx.gh.update((s) => { const i = s.issues.find((x) => x.number === PENDING); i.body = i.body.replace(from, to); });
  tamper('branch: brain/2026-12-10/p3', 'branch: main');
  assert.equal(run(fx, PENDING, 'approved').status, 'bad-issue');
  tamper('branch: main', 'branch: brain/2026-12-10/p3');
  tamper('note: departments/finance/billing.md', 'note: departments/finance/../../.team-brain/config.json');
  assert.equal(run(fx, PENDING, 'approved').status, 'bad-issue');
  tamper('note: departments/finance/../../.team-brain/config.json', 'note: departments/finance/billing.md');
  tamper('line: - 2026-12-09 (Ana Lee, via Forms): Invoices over 5,000 dollars need a second sign-off.', 'line: - 2026-12-09 (Ana Lee, via Forms): Something the branch never had.');
  assert.equal(run(fx, PENDING, 'approved').status, 'bad-issue', 'the line must match what the branch holds');
  assert.equal(fx.headOf('main'), head);
});

test('a lost push race is retried from the new tip, with the same change rebuilt on top', () => {
  const fx = setup();
  const other = tmp();
  g(fx.root, 'clone', '-q', fx.origin, other);
  g(other, 'config', 'user.name', 'Other');
  g(other, 'config', 'user.email', 'other@bluebird.example');
  let raced = false;
  // The guard runs just before the push, so a push from another clone made here wins the race.
  const guard = (before, after) => {
    if (!raced) {
      raced = true;
      writeFileSync(join(other, 'company/holidays.md'), `${get(other, 'company/holidays.md')}- 2026-11-05 (Jane Doe, via MCP): Office closes at noon on Fridays.\n`);
      g(other, 'commit', '-q', '-am', 'other change');
      g(other, 'push', '-q', 'origin', 'main');
    }
    return checkTrees(before, after);
  };
  const r = run(fx, PENDING, 'approved', BOT, { guard });
  assert.equal(r.status, 'applied');
  assert.ok(fx.showOrigin('company/holidays.md').includes('noon on Fridays'));
  assert.ok(fx.showOrigin('departments/finance/billing.md').includes(BILL_NEW));
  const [applied] = readMarkers(fx.gh.issue(PENDING).comments, 'applied');
  assert.equal(g(fx.root, 'merge-base', '--is-ancestor', applied.fields.sha, 'origin/main') ?? '', '', 'recorded sha is on origin main');
});

test('rejected still closes and logs when the branch is already gone', () => {
  const fx = setup();
  g(fx.root, 'push', '-q', 'origin', '--delete', 'brain/2026-12-10/p3');
  const r = run(fx, PENDING, 'rejected');
  assert.equal(r.status, 'rejected');
  assert.equal(fx.gh.issue(PENDING).state, 'CLOSED');
  assert.match(fx.showOrigin('departments/finance/log/2026-12.md'), /#2 rejected by Ana Lee/);
});

test('a new note is built from a template header plus the line, not copied from the branch file', () => {
  const sup = { id: 'p9', type: 'add', department: 'finance', note: 'departments/finance/late-fees.md', line: BILL2, reason: 'New rule.', conflict: false, unsure: false, sources: ['ana2'], newNote: { title: 'Late fees', description: 'How late fees work at Bluebird.' } };
  const fx = setup({ proposals: { night: NIGHT, proposals: [sup] }, extraItems: [{ id: 'ana2', body: 'Late fees start after 45 days overdue.' }] });
  // someone adds extra text to the branch's copy of the note
  g(fx.root, 'checkout', '-q', 'brain/2026-12-10/p9');
  writeFileSync(join(fx.root, 'departments/finance/late-fees.md'), `${get(fx.root, 'departments/finance/late-fees.md')}\nSNEAKED IN TEXT\n`);
  g(fx.root, 'commit', '-q', '-am', 'tamper');
  g(fx.root, 'push', '-q', '-f', 'origin', 'brain/2026-12-10/p9');
  g(fx.root, 'checkout', '-q', 'main');
  assert.equal(run(fx, 1, 'approved').status, 'applied');
  const note = fx.showOrigin('departments/finance/late-fees.md');
  assert.ok(note.includes(BILL2));
  assert.ok(!note.includes('SNEAKED'));
  assert.match(note, /^---\nstatus: active\nupdated: 2026-12-10\ndescription: .{20,}\n---\n# Late fees\n/);
});

test('the log commit names the change commit so a half-finished approval can be recovered', () => {
  const fx = setup();
  const r = run(fx, PENDING, 'approved');
  assert.match(g(fx.root, 'log', '-1', '--format=%s'), new RegExp(`issue #2 .*${r.sha}`));
});

test('a failed comment after the push is retried', () => {
  const fx = setup();
  fx.gh.failOnce('issue comment');
  const r = run(fx, PENDING, 'approved');
  assert.equal(r.status, 'applied');
  assert.equal(fx.gh.issue(PENDING).state, 'CLOSED');
  assert.match(fx.gh.issue(PENDING).comments.at(-1).body, /team-brain-applied/);
});

const count = (text, part) => text.split(part).length - 1;

test('a re-run after a half-finished approval (pushed, comments failed) finishes without duplicating an add', () => {
  const fx = setup();
  fx.gh.failOn('issue comment');
  assert.throws(() => run(fx, PENDING, 'approved'));
  assert.ok(fx.showOrigin('departments/finance/billing.md').includes(BILL_NEW), 'the change did land');
  assert.equal(fx.gh.issue(PENDING).state, 'OPEN');
  fx.gh.failOn();
  const r = handleApproval(fx.root, { issue: PENDING, label: 'approved', sender: BOT, ...opts(fx) });
  assert.equal(r.status, 'applied');
  assert.equal(count(fx.showOrigin('departments/finance/billing.md'), BILL_NEW), 1);
  assert.equal(count(g(fx.root, 'log', '--format=%s'), 'brain: log approval of issue #2'), 1, 'one log commit only');
  assert.equal(fx.gh.issue(PENDING).state, 'CLOSED');
  assert.equal(fx.gh.issue(PENDING).closeReason, 'completed');
  assert.match(fx.gh.issue(PENDING).comments.at(-1).body, new RegExp(`sha: ${r.sha}`));
});

test('the same re-run does not mark an applied supersede as skipped', () => {
  const sup = { id: 'p8', type: 'supersede', department: 'finance', note: 'departments/finance/billing.md', target: BILL, line: BILL_NEW, reason: 'Newer rule.', conflict: false, unsure: false, sources: ['ana1'] };
  const fx = setup({ proposals: { night: NIGHT, proposals: [sup] } });
  fx.gh.failOn('issue comment');
  assert.throws(() => run(fx, 1, 'approved'));
  fx.gh.failOn();
  const r = handleApproval(fx.root, { issue: 1, label: 'approved', sender: BOT, ...opts(fx) });
  assert.equal(r.status, 'applied');
  assert.ok(!get(fx.root, 'departments/finance/log/2026-12.md').includes('skipped'));
  assert.equal(fx.gh.issue(1).closeReason, 'completed');
});
