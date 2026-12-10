import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { applyProposals, applyChange, loadInboxItems, loadInboxItemsChecked } from '../template/tools/apply-proposals.mjs';
import { diffCounts } from '../template/tools/lib/git.mjs';
import { parseIssueBody } from '../template/tools/lib/issue-body.mjs';
import { loadSettings } from '../template/tools/lib/settings.mjs';
import { tmp, put, get } from './helpers.mjs';
import { makeRepo, PROPOSALS, NIGHT, RATE_OLD, RATE_NEW, FEE, FEE_BOT, BILL_NEW, g } from './night-fixture.mjs';
import { formatInboxItem, inboxPath } from '../template/tools/lib/inbox.mjs';

const SCRIPT = fileURLToPath(new URL('../template/tools/apply-proposals.mjs', import.meta.url));

function apply(fx, doc = PROPOSALS, opts = {}) {
  return applyProposals(fx.root, doc, {
    night: NIGHT, settings: loadSettings(fx.root), items: loadInboxItems(fx.inboxDir), env: fx.gh.env, ...opts,
  });
}
const branches = (root) => g(root, 'branch', '--list', 'brain/*', '--format=%(refname:short)').split('\n').filter(Boolean);

test('applyChange: add, supersede and stale, with the updated label bumped', () => {
  const note = `---\nstatus: active\nupdated: 2026-11-02\ndescription: Prices.\n---\n# Pricing\n\n${RATE_OLD}\n${FEE}\n`;
  const added = applyChange(note, { type: 'add', line: RATE_NEW }, NIGHT);
  assert.ok(added.endsWith(`${FEE}\n${RATE_NEW}\n`));
  assert.match(added, /updated: 2026-12-10/);
  const sup = applyChange(note, { type: 'supersede', target: RATE_OLD, line: RATE_NEW, reason: 'rate changed' }, NIGHT);
  assert.ok(sup.includes(`- ~~2026-11-01 (Marco Diaz, via MCP): Dry van rate is 2.10 dollars per mile.~~ (superseded 2026-12-10 by editor: rate changed)\n${RATE_NEW}\n${FEE}\n`));
  const st = applyChange(note, { type: 'stale', target: FEE }, NIGHT);
  assert.ok(st.includes(`${FEE} [stale]\n`));
  assert.ok(applyChange('no newline at end', { type: 'add', line: RATE_NEW }, NIGHT).endsWith(`end\n${RATE_NEW}\n`));
  assert.throws(() => applyChange(note, { type: 'stale', target: 'missing' }, NIGHT), /not in the note/);
});

test('diffCounts counts from a real unified diff', () => {
  const diff = [
    '--- a/x.md', '+++ b/x.md', `-${RATE_OLD}`,
    `+- ~~2026-11-01 (Marco Diaz, via MCP): Dry van rate is 2.10 dollars per mile.~~ (superseded 2026-12-10 by editor: x)`,
    `+${RATE_NEW}`, `-${FEE}`, `+${FEE} [stale]`, '+plain text', `+${BILL_NEW}`,
  ].join('\n');
  assert.deepEqual(diffCounts(diff), { added: 2, superseded: 1, staleMarked: 1, staleCleared: 0, archived: 0 });
});

test('dry run prints the plan and makes no git or gh calls', () => {
  const fx = makeRepo();
  const head = g(fx.root, 'rev-parse', 'HEAD');
  const r = apply(fx, PROPOSALS, { dryRun: true });
  assert.equal(r.status, 'dry-run');
  assert.deepEqual(r.plan.branches, ['brain/2026-12-10/p1', 'brain/2026-12-10/p3']);
  assert.deepEqual(r.plan.issues.map((i) => [i.title, i.labels, i.branch]), [
    ['[sales] Update a fact in pricing.md', ['dept:sales', 'fyi', 'undo-window'], 'brain/2026-12-10/p1'],
    ['[finance] Add a fact to billing.md', ['dept:finance', 'pending-approval'], 'brain/2026-12-10/p3'],
    ['[sales] Question about pricing.md', ['dept:sales', 'conflict'], null],
  ]);
  assert.equal(r.counts.refused, 1);
  assert.equal(g(fx.root, 'rev-parse', 'HEAD'), head);
  assert.deepEqual(branches(fx.root), []);
  assert.deepEqual(fx.gh.calls(), []);
});

test('applies changes: branches, commits, auto-merge, issues with labels, counts from the diff', () => {
  const fx = makeRepo();
  const base = g(fx.root, 'rev-parse', 'HEAD');
  const r = apply(fx);
  assert.equal(r.status, 'applied');
  assert.deepEqual(branches(fx.root).sort(), ['brain/2026-12-10/p1', 'brain/2026-12-10/p3']);
  assert.equal(g(fx.root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');

  // p1 auto-merged into main with a merge commit; p3 waits on its branch only.
  const main = get(fx.root, 'departments/sales/pricing.md');
  assert.ok(main.includes(RATE_NEW));
  assert.ok(main.includes('~~2026-11-01 (Marco Diaz, via MCP)'));
  assert.ok(main.includes(FEE) && !main.includes(FEE_BOT), 'agent line never strikes the person');
  assert.equal(g(fx.root, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').length, 3);
  assert.ok(!get(fx.root, 'departments/finance/billing.md').includes(BILL_NEW));
  assert.ok(g(fx.root, 'show', 'brain/2026-12-10/p3:departments/finance/billing.md').includes(BILL_NEW));
  assert.equal(g(fx.root, 'merge-base', 'brain/2026-12-10/p3', 'main'), g(fx.root, 'rev-parse', 'main'), 'waiting branch starts from the updated main');
  assert.notEqual(g(fx.root, 'rev-parse', 'main'), base);

  const calls = fx.gh.calls();
  const issues = calls.filter((c) => c.argv[0] === 'issue' && c.argv[1] === 'create');
  const labelsOf = (c) => c.argv.flatMap((a, i) => (c.argv[i - 1] === '--label' ? [a] : []));
  const titleOf = (c) => c.argv[c.argv.indexOf('--title') + 1];
  assert.deepEqual(issues.map((c) => [titleOf(c), labelsOf(c)]), [
    ['[sales] Update a fact in pricing.md', ['dept:sales', 'fyi', 'undo-window']],
    ['[finance] Add a fact to billing.md', ['dept:finance', 'pending-approval']],
    ['[sales] Question about pricing.md', ['dept:sales', 'conflict']],
  ]);
  const labelCreates = calls.filter((c) => c.argv[0] === 'label').map((c) => c.argv[2]).sort();
  assert.deepEqual(labelCreates, ['conflict', 'dept:finance', 'dept:sales', 'fyi', 'pending-approval', 'undo-window']);
  const b1 = parseIssueBody(issues[0].body);
  assert.equal(b1.branch, 'brain/2026-12-10/p1');
  assert.equal(b1.waits, false);
  const q = parseIssueBody(issues[2].body);
  assert.equal(q.type, 'question');
  assert.equal(q.branch, null);
  assert.equal(q.line, FEE_BOT);

  assert.deepEqual(r.counts, { added: 2, superseded: 1, staleMarked: 0, questions: 1, refused: 1, invalid: 0, merged: 1, waiting: 1 });
  assert.equal(r.changes[0].issue, 'https://github.example/bluebird/brain/issues/7');
  assert.deepEqual(r.refused, [{ id: 'odd1', rules: ['editor-refused'] }]);
});

test('refused item text is never echoed in gh calls or the result', () => {
  const fx = makeRepo();
  const doc = { ...PROPOSALS, proposals: [...PROPOSALS.proposals, { id: 'p5', type: 'add', department: 'sales', note: 'departments/sales/pricing.md', line: '- 2026-12-09 (Dana Reyes, via MCP): Dry van rate is now 2.40 dollars per mile, card 4111 1111 1111 1111.', reason: 'x', sources: ['dana1'] }] };
  const r = apply(fx, doc);
  const all = JSON.stringify(r) + readFileSync(fx.gh.logPath, 'utf8');
  assert.ok(!all.includes('SECRET-INSTRUCTION-TEXT'));
  assert.ok(!all.includes('4111 1111 1111 1111') && !all.includes('4111111111111111'));
  assert.deepEqual(r.refused, [{ id: 'odd1', rules: ['editor-refused'] }, { id: 'p5', rules: ['card-number'], sources: ['dana1'] }]);
});

test('an auto-merged change gets an applied marker with its merge commit sha on its FYI issue', () => {
  const fx = makeRepo();
  const res = apply(fx);
  const comments = fx.gh.calls().filter((c) => c.argv[0] === 'issue' && c.argv[1] === 'comment');
  assert.equal(comments.length, 1, 'only merged changes get a marker; waiting ones and questions do not');
  assert.equal(comments[0].argv[2], res.changes[0].issue.split('/').at(-1));
  const m = /<!-- team-brain-applied\nsha: ([0-9a-f]{40})\nat: (\S+)\nnote: (\S+)\n-->/.exec(comments[0].body);
  assert.ok(m, comments[0].body);
  assert.equal(m[1], g(fx.root, 'rev-list', '-n', '1', '--merges', 'main'));
  assert.equal(m[3], 'departments/sales/pricing.md');
});

test('30-day rule end to end: day 29 waits, day 30 and 31 merge', () => {
  for (const [added, label] of [['2026-11-11', 'pending-approval'], ['2026-11-10', 'fyi'], ['2026-11-09', 'fyi']]) {
    const fx = makeRepo({ salesAdded: added });
    const doc = { night: NIGHT, proposals: [PROPOSALS.proposals[0]] };
    const r = apply(fx, doc);
    assert.equal(r.changes[0].waits, label === 'pending-approval', added);
    const issue = fx.gh.calls().find((c) => c.argv[0] === 'issue' && c.argv[1] === 'create');
    assert.ok(issue.argv.includes(label), added);
  }
});

test('a guard failure throws the whole night away', () => {
  const fx = makeRepo({ financeAdded: '2026-01-01' });
  const head = g(fx.root, 'rev-parse', 'HEAD');
  let n = 0;
  const guard = () => (++n === 2 ? { ok: false, violations: [{ type: 'vanished-line', file: 'departments/finance/billing.md', line: 'x' }] } : { ok: true, violations: [] });
  const r = apply(fx, PROPOSALS, { guard });
  assert.equal(r.status, 'thrown-away');
  assert.equal(g(fx.root, 'rev-parse', 'HEAD'), head);
  assert.equal(g(fx.root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(g(fx.root, 'status', '--porcelain'), '');
  assert.deepEqual(branches(fx.root), []);
  assert.deepEqual(fx.gh.calls(), []);
  assert.deepEqual(r.alerts, [{ kind: 'guard-failed', id: 'p3', rules: ['vanished-line'] }]);
  assert.equal(r.counts.merged, 0);
});

test('a dirty working tree is refused before anything happens', () => {
  const fx = makeRepo();
  put(fx.root, 'departments/sales/pricing.md', 'changed by hand\n');
  assert.throws(() => apply(fx), /clean/);
  assert.deepEqual(fx.gh.calls(), []);
});

test('--push pushes only waiting branches to the remote (a temp bare repo)', () => {
  const fx = makeRepo();
  const bare = tmp();
  g(bare, 'init', '-q', '--bare');
  g(fx.root, 'remote', 'add', 'origin', bare);
  apply(fx, PROPOSALS, { push: true });
  const remote = g(bare, 'branch', '--list', '--format=%(refname:short)').split('\n').filter(Boolean);
  assert.deepEqual(remote, ['brain/2026-12-10/p3']);
});

test('CLI dry run prints JSON and exits 0', () => {
  const fx = makeRepo();
  put(fx.root, '.editor/proposals.json', JSON.stringify(PROPOSALS));
  const r = spawnSync(process.execPath, [SCRIPT, fx.root, '--inbox', fx.inboxDir, '--today', NIGHT, '--dry-run'], { encoding: 'utf8', env: fx.gh.env });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.status, 'dry-run');
  assert.equal(out.plan.branches.length, 2);
  assert.deepEqual(fx.gh.calls(), []);
});

test('throwing the night away also removes new untracked notes', () => {
  const fx = makeRepo({ financeAdded: '2026-01-01' });
  const doc = { night: NIGHT, proposals: [{ ...PROPOSALS.proposals[2], note: 'departments/finance/sign-off.md', newNote: { title: 'Sign-off', description: 'Who signs off on large invoices.' } }] };
  const r = apply(fx, doc, { guard: () => ({ ok: false, violations: [{ type: 'shrunk' }] }) });
  assert.equal(r.status, 'thrown-away');
  assert.equal(g(fx.root, 'status', '--porcelain', '--untracked-files=all'), '');
});

test('two inbox items with the same id are both left out and reported by id only', () => {
  const dir = tmp();
  const it = (dept, body) => ({ id: 'forms5', author: 'Ana Lee', email: 'ana@bluebird.example', sourceType: 'person', door: 'Forms', department: dept, createdAt: '2026-12-09T15:00:00.000Z', body });
  put(dir, inboxPath(it('sales', 'Sales text ONE')).replace(/^inbox\//, ''), formatInboxItem(it('sales', 'Sales text ONE')));
  put(dir, inboxPath(it('finance', 'Finance text TWO')).replace(/^inbox\//, ''), formatInboxItem(it('finance', 'Finance text TWO')));
  const ok = { ...it('sales', 'fine'), id: 'ok1' };
  put(dir, inboxPath(ok).replace(/^inbox\//, ''), formatInboxItem(ok));
  const r = loadInboxItemsChecked(dir);
  assert.deepEqual(Object.keys(r.items), ['ok1']);
  assert.deepEqual(r.duplicates, ['forms5']);
  assert.deepEqual(Object.keys(loadInboxItems(dir)), ['ok1']);
});
