import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { stepPrescan, stepVerifyWorkspace, stepPost, stepFinish, stepPush, stepPublish, editorConfig, gate } from '../template/tools/nightly.mjs';
import { isEditorHour, cronFor } from '../template/tools/lib/schedule.mjs';
import { formatInboxItem, inboxPath } from '../template/tools/lib/inbox.mjs';
import { tmp, put, get } from './helpers.mjs';
import { makeRepo, PROPOSALS, NIGHT, g } from './night-fixture.mjs';

const SCRIPT = fileURLToPath(new URL('../template/tools/nightly.mjs', import.meta.url));
const CARD = '4111 1111 1111 1111';
const OLD = '- 2026-08-01 (Marco Diaz, via MCP): Weekend pickups need a day of notice.';

function fixture() {
  const fx = makeRepo();
  // An old fact for housekeeping to mark stale.
  const note = get(fx.root, 'departments/sales/pricing.md');
  put(fx.root, 'departments/sales/pricing.md', `${note}${OLD}\n`);
  g(fx.root, 'commit', '-q', '-am', 'old fact');
  const card = { id: 'card1', author: 'Ana Lee', email: 'ana@bluebird.example', sourceType: 'person', door: 'Forms', department: 'finance', createdAt: '2026-12-09T16:00:00.000Z', body: `Customer paid with card ${CARD}.` };
  put(fx.root, join('.inbox', inboxPath(card)), formatInboxItem(card));
  const work = tmp();
  const opts = { root: fx.root, inbox: join(fx.root, '.inbox'), work, night: NIGHT, env: fx.gh.env };
  return { ...fx, work, opts, cardPath: join(fx.root, '.inbox', inboxPath(card)) };
}

const writeProposals = (fx, doc = PROPOSALS) => put(fx.root, '.editor/proposals.json', JSON.stringify(doc));

test('isEditorHour: 2 AM local in standard and daylight time', () => {
  assert.equal(isEditorHour('America/Chicago', new Date('2026-12-10T08:05:00Z')), true); // CST
  assert.equal(isEditorHour('America/Chicago', new Date('2026-12-10T07:05:00Z')), false);
  assert.equal(isEditorHour('America/Chicago', new Date('2026-07-10T07:05:00Z')), true); // CDT
  assert.equal(isEditorHour('UTC', new Date('2026-07-10T02:59:00Z')), true);
});

test('cronFor gives the UTC times that can be 2 AM local', () => {
  assert.deepEqual(cronFor('America/Chicago', 2026), ['5 7 * * *', '5 8 * * *']);
  assert.deepEqual(cronFor('UTC', 2026), ['5 2 * * *']);
  assert.deepEqual(cronFor('Asia/Kolkata', 2026), ['35 20 * * *']);
  assert.deepEqual(cronFor('Europe/Berlin', 2026), ['5 0 * * *', '5 1 * * *']);
});

test('gate CLI: manual runs always go, scheduled runs check the hour', () => {
  const fx = makeRepo();
  const out = join(tmp(), 'out.txt');
  writeFileSync(out, '');
  const run = (args) => spawnSync(process.execPath, [SCRIPT, 'gate', '--root', fx.root, ...args], { encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: out } });
  assert.equal(run(['--event', 'workflow_dispatch', '--now', '2026-12-10T12:00:00Z']).status, 0);
  assert.equal(run(['--event', 'schedule', '--now', '2026-12-10T12:00:00Z']).status, 0);
  assert.equal(run(['--event', 'schedule', '--now', '2026-12-10T02:10:00Z']).status, 0);
  assert.deepEqual(readFileSync(out, 'utf8').trim().split('\n'), ['run=true', 'run=false', 'run=true']);
});

test('editorConfig reads model and turns from config and fills the prompt', () => {
  const fx = makeRepo();
  put(fx.root, 'editor/prompts/nightly.md', 'Night {{night}}, inbox {{inbox}}, company {{company}}.');
  const c = editorConfig(fx.root, NIGHT);
  assert.equal(c.model, 'claude-sonnet-5-5');
  assert.equal(c.maxTurns, 30);
  assert.equal(c.prompt, 'Night 2026-12-10, inbox .inbox/inbox, company Bluebird Freight Co..');
  put(fx.root, '.team-brain/config.json', JSON.stringify({ editor: { model: 'bad model; rm -rf', maxTurns: 3 } }));
  assert.throws(() => editorConfig(fx.root, NIGHT), /model/);
});

test('prescan step deletes quarantined items at once and records ids and rules only', () => {
  const fx = fixture();
  writeProposals(fx); // a leftover from an earlier night
  const r = stepPrescan(fx.opts);
  assert.equal(existsSync(fx.cardPath), false, 'the editor never sees a quarantined item');
  assert.equal(existsSync(join(fx.root, '.editor/proposals.json')), false);
  assert.deepEqual(r.quarantined, [{ id: 'card1', rules: ['card-number'], path: 'inbox/finance/20261209T160000Z-card1.md' }]);
  assert.equal(r.clean.length, 4);
  const saved = readFileSync(join(fx.work, 'prescan.json'), 'utf8');
  assert.ok(!saved.includes(CARD) && !saved.includes(CARD.replaceAll(' ', '')));
});

test('verify-workspace flags any change outside the proposals file', () => {
  const fx = fixture();
  writeProposals(fx);
  assert.deepEqual(stepVerifyWorkspace(fx.opts), { ok: true, changed: [] });
  put(fx.root, 'departments/sales/pricing.md', 'edited by the model\n');
  put(fx.root, '.editor/runs/fake.json', '{}');
  const r = stepVerifyWorkspace(fx.opts);
  assert.equal(r.ok, false);
  assert.deepEqual(r.changed.sort(), ['.editor/runs/fake.json', 'departments/sales/pricing.md']);
});

test('post: applies, housekeeps, writes and commits the run record, lists processed items', () => {
  const fx = fixture();
  stepPrescan(fx.opts);
  writeProposals(fx);
  const rec = stepPost(fx.opts);
  assert.equal(rec.status, 'applied');
  assert.equal(rec.healthy, true);
  assert.deepEqual(rec.counts, {
    added: 2, superseded: 1, staleMarked: 0, questions: 1, refused: 1, quarantined: 1, invalid: 0,
    merged: 1, waiting: 1, housekeepingStaleMarked: 1, staleCleared: 0, archived: 0,
  });
  assert.deepEqual(rec.quarantined, [{ id: 'card1', rules: ['card-number'] }]);
  assert.deepEqual(rec.refused, [{ id: 'odd1', rules: ['editor-refused'] }]);
  assert.deepEqual(rec.processed, [
    'inbox/finance/20261209T150000Z-ana1.md', 'inbox/sales/20261209T150000Z-bot1.md', 'inbox/sales/20261209T150000Z-dana1.md',
    'inbox/sales/20261209T150000Z-odd1.md', 'inbox/finance/20261209T160000Z-card1.md',
  ]);
  assert.equal(readFileSync(join(fx.work, 'processed.txt'), 'utf8'), `${rec.processed.join('\n')}\n`);

  // Committed on main: run record, alerts, stale marker, rebuilt indexes.
  assert.equal(g(fx.root, 'status', '--porcelain'), '');
  assert.equal(g(fx.root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  const saved = JSON.parse(g(fx.root, 'show', `HEAD:.editor/runs/${NIGHT}.json`));
  assert.deepEqual(saved, rec);
  const alerts = JSON.parse(g(fx.root, 'show', `HEAD:.editor/alerts/${NIGHT}.json`));
  assert.deepEqual(alerts.entries, [
    { kind: 'quarantined', id: 'card1', rules: ['card-number'] },
    { kind: 'refused', id: 'odd1', rules: ['editor-refused'] },
  ]);
  assert.ok(get(fx.root, 'departments/sales/pricing.md').includes(`${OLD} [stale]`));
  assert.ok(existsSync(join(fx.root, 'departments/sales/INDEX.md')));

  stepPublish(fx.opts);
  const everything = JSON.stringify(rec) + JSON.stringify(alerts) + readFileSync(fx.gh.logPath, 'utf8');
  assert.ok(!everything.includes('SECRET-INSTRUCTION-TEXT'));
  // The full fake card number, spaced and unspaced (a short digit run could appear in a random sha).
  assert.ok(!everything.includes(CARD));
  assert.ok(!everything.includes(CARD.replaceAll(' ', '')));
});

test('post: a thrown-away night keeps clean items for tomorrow and alerts the admin', () => {
  const fx = fixture();
  stepPrescan(fx.opts);
  writeProposals(fx);
  const head = g(fx.root, 'rev-parse', 'HEAD');
  const rec = stepPost({ ...fx.opts, guard: () => ({ ok: false, violations: [{ type: 'shrunk' }] }) });
  assert.equal(rec.status, 'thrown-away');
  assert.deepEqual(rec.processed, ['inbox/finance/20261209T160000Z-card1.md']);
  assert.deepEqual(g(fx.root, 'diff', '--name-only', head, 'HEAD').split('\n').sort(), [`.editor/alerts/${NIGHT}.json`, `.editor/runs/${NIGHT}.json`]);
  const alerts = JSON.parse(get(fx.root, `.editor/alerts/${NIGHT}.json`));
  assert.ok(alerts.entries.some((e) => e.kind === 'guard-failed'));
  assert.deepEqual(fx.gh.calls(), []);
});

test('post: model edits outside the proposals file throw the night away', () => {
  const fx = fixture();
  stepPrescan(fx.opts);
  writeProposals(fx);
  put(fx.root, 'departments/sales/pricing.md', 'edited by the model\n');
  const rec = stepPost(fx.opts);
  assert.equal(rec.status, 'workspace-changed');
  assert.ok(!get(fx.root, 'departments/sales/pricing.md').includes('edited by the model'));
  assert.deepEqual(rec.alerts, [{ kind: 'workspace-changed', id: 'night', rules: ['files-outside-proposals'] }]);
  assert.deepEqual(rec.processed, ['inbox/finance/20261209T160000Z-card1.md']);
});

test('post: no proposals file means no edits and clean items stay', () => {
  const fx = fixture();
  stepPrescan(fx.opts);
  const rec = stepPost(fx.opts);
  assert.equal(rec.status, 'no-proposals');
  assert.deepEqual(rec.processed, ['inbox/finance/20261209T160000Z-card1.md']);
  assert.deepEqual(rec.alerts, [{ kind: 'no-proposals', id: 'night', rules: ['editor-wrote-nothing'] }]);
  assert.equal(rec.healthy, false);
});

test('post: items behind an invalid proposal are kept for another try', () => {
  const fx = fixture();
  stepPrescan(fx.opts);
  const bad = { ...PROPOSALS.proposals[2], id: 'p3', line: 'not a fact line' };
  writeProposals(fx, { night: NIGHT, proposals: [PROPOSALS.proposals[0], bad] });
  const rec = stepPost(fx.opts);
  assert.equal(rec.counts.invalid, 1);
  assert.ok(!rec.processed.includes('inbox/finance/20261209T150000Z-ana1.md'));
  assert.deepEqual(rec.retained, [
    'inbox/finance/20261209T150000Z-ana1.md', 'inbox/sales/20261209T150000Z-bot1.md', 'inbox/sales/20261209T150000Z-odd1.md',
  ]);
  assert.equal(rec.healthy, false);
});

test('post: items no proposal mentions are kept and alerted as unaccounted', () => {
  const fx = fixture();
  stepPrescan(fx.opts);
  writeProposals(fx, { night: NIGHT, proposals: [] });
  const rec = stepPost(fx.opts);
  assert.equal(rec.status, 'applied');
  assert.deepEqual(rec.processed, ['inbox/finance/20261209T160000Z-card1.md']);
  assert.equal(rec.retained.length, 4);
  assert.deepEqual(rec.alerts.filter((a) => a.kind === 'unaccounted').map((a) => a.id).sort(), ['ana1', 'bot1', 'dana1', 'odd1']);
  assert.equal(rec.healthy, false);
});

test('post: a duplicate id cannot borrow a valid entry to consume its item', () => {
  const fx = fixture();
  stepPrescan(fx.opts);
  const dup = { ...PROPOSALS.proposals[2], id: 'p1' }; // ana1 behind a reused id
  writeProposals(fx, { night: NIGHT, proposals: [PROPOSALS.proposals[0], dup] });
  const rec = stepPost(fx.opts);
  assert.ok(rec.retained.includes('inbox/finance/20261209T150000Z-ana1.md'));
  assert.ok(!rec.processed.includes('inbox/finance/20261209T150000Z-ana1.md'));
});

test('post: when the Claude step failed nothing is consumed but quarantined items', () => {
  const fx = fixture();
  stepPrescan(fx.opts);
  writeProposals(fx);
  const rec = stepPost({ ...fx.opts, editorOutcome: 'failure' });
  assert.equal(rec.status, 'editor-failed');
  assert.deepEqual(rec.processed, ['inbox/finance/20261209T160000Z-card1.md']);
  assert.deepEqual(rec.alerts, [{ kind: 'editor-failed', id: 'night', rules: ['editor-step-failed'] }]);
  assert.equal(rec.healthy, false);
  assert.deepEqual(fx.gh.calls(), []);
});

test('finish stages only run records, alerts and housekeeping paths', () => {
  const fx = fixture();
  stepPrescan(fx.opts);
  put(fx.root, 'stray.txt', 'not ours');
  stepFinish(fx.opts, { status: 'no-proposals', alerts: [] });
  assert.equal(g(fx.root, 'status', '--porcelain'), '?? stray.txt');
});

test('post: a broken proposals file is recorded as invalid-file, clean items stay', () => {
  const fx = fixture();
  stepPrescan(fx.opts);
  put(fx.root, '.editor/proposals.json', '{ not json');
  const rec = stepPost(fx.opts);
  assert.equal(rec.status, 'invalid-file');
  assert.deepEqual(rec.processed, ['inbox/finance/20261209T160000Z-card1.md']);
  writeProposals(fx, { ...PROPOSALS, night: '2026-12-01' });
  assert.equal(stepPost(fx.opts).status, 'invalid-file');
});

test('post: editor-failed discards stray edits before committing anything', () => {
  const fx = fixture();
  stepPrescan(fx.opts);
  const before = get(fx.root, 'departments/sales/pricing.md');
  put(fx.root, 'departments/sales/pricing.md', 'edited by the model\n');
  put(fx.root, 'company/new-note.md', 'planted\n');
  const rec = stepPost({ ...fx.opts, editorOutcome: 'failure' });
  assert.equal(rec.status, 'editor-failed');
  assert.equal(get(fx.root, 'departments/sales/pricing.md'), before);
  assert.equal(existsSync(join(fx.root, 'company/new-note.md')), false);
  assert.ok(!g(fx.root, 'show', 'HEAD:departments/sales/pricing.md').includes('edited by the model'));
  assert.equal(g(fx.root, 'status', '--porcelain'), '');
});

// Item 1: push the default branch first; issues and waiting branches only after it landed.
function withOrigin(fx) {
  const origin = tmp();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  g(fx.root, 'remote', 'add', 'origin', origin);
  g(fx.root, 'push', '-q', 'origin', 'main');
  g(fx.root, 'fetch', '-q', 'origin');
  const show = (...args) => execFileSync('git', ['--git-dir', origin, ...args], { encoding: 'utf8' }).trim();
  return { origin, show };
}

test('post makes no GitHub calls and pushes nothing; publish runs only after the push', () => {
  const fx = fixture();
  const { show } = withOrigin(fx);
  stepPrescan(fx.opts);
  writeProposals(fx);
  const rec = stepPost({ ...fx.opts, push: true });
  assert.deepEqual(fx.gh.calls(), [], 'no issues before the default branch landed');
  assert.equal(show('branch', '--list', 'brain/*'), '', 'no waiting branch before the default branch landed');
  assert.ok(rec.changes.every((c) => c.issue === null));
  assert.equal(stepPush(fx.opts).status, 'pushed');
  assert.equal(show('rev-parse', 'main'), g(fx.root, 'rev-parse', 'HEAD'));
  const pub = stepPublish({ ...fx.opts, push: true });
  assert.equal(pub.status, 'published');
  assert.match(show('branch', '--list', 'brain/*'), /brain\/2026-12-10\/p3/);
  const creates = fx.gh.calls().filter((c) => c.argv[0] === 'issue' && c.argv[1] === 'create');
  assert.equal(creates.length, 3);
  // The record names the issues and is pushed again.
  const saved = JSON.parse(show('show', `main:.editor/runs/${NIGHT}.json`));
  assert.ok(saved.changes.every((c) => /\/issues\/\d+$/.test(c.issue)));
  assert.ok(saved.questions.every((c) => /\/issues\/\d+$/.test(c.issue)));
  // Merged changes get their applied marker comment with the merge sha that reached the remote.
  const comments = fx.gh.calls().filter((c) => c.argv[0] === 'issue' && c.argv[1] === 'comment');
  assert.equal(comments.length, 1);
});

test('push: when the remote moved the run fails, nothing is published and nothing reached the remote', () => {
  const fx = fixture();
  const { origin, show } = withOrigin(fx);
  // Someone pushes to main while the editor runs.
  const other = tmp();
  execFileSync('git', ['clone', '-q', origin, other]);
  g(other, 'config', 'user.name', 'Other Person');
  g(other, 'config', 'user.email', 'other@bluebird.example');
  put(other, 'company/holidays.md', `${get(other, 'company/holidays.md')}- 2026-12-09 (Jane Doe, via MCP): Office closed on July 4.\n`);
  g(other, 'commit', '-q', '-am', 'meanwhile');
  g(other, 'push', '-q', 'origin', 'main');
  const remoteTip = show('rev-parse', 'main');
  stepPrescan(fx.opts);
  writeProposals(fx);
  stepPost({ ...fx.opts, push: true });
  const r = stepPush(fx.opts);
  assert.equal(r.status, 'remote-moved');
  assert.equal(show('rev-parse', 'main'), remoteTip, 'the remote is untouched');
  assert.equal(show('branch', '--list', 'brain/*'), '');
  assert.deepEqual(fx.gh.calls(), [], 'no issue, no marker, no card data');
  // The CLI exits non-zero and says the inbox is kept.
  const cli = spawnSync(process.execPath, [SCRIPT, 'push', '--root', fx.root, '--work', fx.work], { encoding: 'utf8', env: fx.gh.env });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /inbox is kept/);
});

test('push: a failed push with an unmoved remote is retried', () => {
  const fx = fixture();
  withOrigin(fx);
  stepPrescan(fx.opts);
  writeProposals(fx);
  stepPost(fx.opts);
  let calls = 0;
  const flaky = (args) => { if (args[0] === 'push' && calls++ === 0) throw new Error('network'); };
  assert.equal(stepPush({ ...fx.opts, beforeGit: flaky }).status, 'pushed');
  assert.equal(calls, 2);
});

// Item 13: 2 or 3 AM local, once a night.
test('gate: 2 or 3 AM local, skipped when the night already has a run record; DST spring-forward runs at 3', () => {
  const fx = makeRepo();
  const at = (iso, event = 'schedule', tz = 'America/Chicago') => gate(fx.root, { event, timezone: tz, now: new Date(iso), night: iso.slice(0, 10) }).run;
  assert.equal(at('2026-12-10T08:05:00Z'), true); // 2:05 CST
  assert.equal(at('2026-12-10T09:20:00Z'), true); // 3:20 CST, a late cron
  assert.equal(at('2026-12-10T07:05:00Z'), false); // 1:05 CST
  assert.equal(at('2026-12-10T10:05:00Z'), false); // 4:05 CST
  // Spring forward 2027-03-14: 2 AM does not exist. 07:05 UTC is 1:05 CST, 08:05 UTC is 3:05 CDT.
  assert.equal(at('2027-03-14T07:05:00Z'), false);
  assert.equal(at('2027-03-14T08:05:00Z'), true);
  // Summer: the crons land at 2:05 and 3:05 CDT; the second one is skipped once a record exists.
  assert.equal(at('2026-07-10T07:05:00Z'), true);
  put(fx.root, '.editor/runs/2026-07-10.json', '{}');
  assert.equal(at('2026-07-10T08:05:00Z'), false);
  assert.equal(at('2026-07-10T08:05:00Z', 'workflow_dispatch'), true, 'manual runs always go');
});

// Item 12: a same-night rerun keeps the first record and uses fresh branch names.
test('a same-night rerun writes <night>-2.json and suffixes a waiting branch that already exists', () => {
  const fx = fixture();
  const { show } = withOrigin(fx);
  stepPrescan(fx.opts);
  writeProposals(fx);
  stepPost(fx.opts);
  assert.equal(stepPush(fx.opts).status, 'pushed');
  stepPublish({ ...fx.opts, push: true });
  const first = get(fx.root, `.editor/runs/${NIGHT}.json`);
  // The admin runs it again by hand the same night, with a new inbox item and the same ids.
  const item = { id: 'ana9', author: 'Ana Lee', email: 'ana@bluebird.example', sourceType: 'person', door: 'Forms', department: 'finance', createdAt: '2026-12-09T18:00:00.000Z', body: 'Invoices over 9,000 dollars need a third sign-off.' };
  put(fx.root, join('.inbox', inboxPath(item)), formatInboxItem(item));
  const work2 = tmp();
  const o2 = { ...fx.opts, work: work2 };
  stepPrescan(o2);
  writeProposals(fx, { night: NIGHT, proposals: [{ id: 'p3', type: 'add', department: 'finance', note: 'departments/finance/billing.md', line: '- 2026-12-09 (Ana Lee, via Forms): Invoices over 9,000 dollars need a third sign-off.', reason: 'New rule.', conflict: false, unsure: false, sources: ['ana9'] }] });
  const rec2 = stepPost(o2);
  assert.equal(rec2.changes[0].branch, `brain/${NIGHT}/p3-2`);
  assert.equal(stepPush(o2).status, 'pushed');
  const pub = stepPublish({ ...o2, push: true });
  assert.deepEqual(pub.alerts, [], 'the branch push and the issue went through');
  assert.equal(get(fx.root, `.editor/runs/${NIGHT}.json`), first, 'the first record is untouched');
  const second = JSON.parse(show('show', `main:.editor/runs/${NIGHT}-2.json`));
  assert.equal(second.changes[0].branch, `brain/${NIGHT}/p3-2`);
  assert.match(show('branch', '--list', 'brain/*'), /p3-2/);
  const body = fx.gh.calls().filter((c) => c.argv[1] === 'create').at(-1).body;
  assert.match(body, new RegExp(`branch: brain/${NIGHT}/p3-2`));
});

test('post: duplicate inbox ids are kept, not used, and alerted by id only', () => {
  const fx = fixture();
  const twin = { id: 'dana1', author: 'Ana Lee', email: 'ana@bluebird.example', sourceType: 'person', door: 'Forms', department: 'finance', createdAt: '2026-12-09T17:00:00.000Z', body: 'TWIN-TEXT about invoices.' };
  put(fx.root, join('.inbox', inboxPath(twin)), formatInboxItem(twin));
  stepPrescan(fx.opts);
  writeProposals(fx);
  const rec = stepPost(fx.opts);
  assert.ok(rec.alerts.some((a) => a.kind === 'duplicate-id' && a.id === 'dana1' && a.rules[0] === 'duplicate-inbox-id'));
  assert.ok(rec.retained.includes('inbox/sales/20261209T150000Z-dana1.md'));
  assert.ok(rec.retained.includes(`inbox/finance/20261209T170000Z-dana1.md`));
  assert.ok(!JSON.stringify(rec).includes('TWIN-TEXT'));
  assert.equal(rec.alerts.filter((a) => a.id === 'dana1').length, 1, 'one alert per duplicate id, no extra unaccounted alerts');
});

test('publish uses the night the changes were applied for, even after midnight', () => {
  const fx = fixture();
  withOrigin(fx);
  stepPrescan(fx.opts);
  writeProposals(fx);
  stepPost(fx.opts);
  stepPush(fx.opts);
  stepPublish({ ...fx.opts, night: '2026-12-11', push: true });
  const bodies = fx.gh.calls().filter((c) => c.argv[0] === 'issue' && c.argv[1] === 'create').map((c) => c.body);
  assert.ok(bodies.length > 0 && bodies.every((b) => /^night: 2026-12-10$/m.test(b)), JSON.stringify(bodies.map((b) => b.slice(0, 200))));
});

// Re-review item 1: items behind a change or question that did not get published stay in the inbox.
const processedList = (fx) => readFileSync(join(fx.work, 'processed.txt'), 'utf8').split('\n').filter(Boolean);
const ANA1 = 'inbox/finance/20261209T150000Z-ana1.md';
const BOT1 = 'inbox/sales/20261209T150000Z-bot1.md';
const DANA1 = 'inbox/sales/20261209T150000Z-dana1.md';

test('publish: a waiting branch that cannot be pushed keeps its source item in the inbox', () => {
  const fx = fixture();
  const { origin } = withOrigin(fx);
  stepPrescan(fx.opts);
  writeProposals(fx);
  stepPost(fx.opts);
  assert.ok(processedList(fx).includes(ANA1));
  // Someone else's brain/<night>/p3 appears on the remote after the checkout: the push is rejected.
  const other = tmp();
  execFileSync('git', ['clone', '-q', origin, other]);
  g(other, 'checkout', '-q', '-b', `brain/${NIGHT}/p3`);
  g(other, '-c', 'user.name=O', '-c', 'user.email=o@bluebird.example', 'commit', '-q', '--allow-empty', '-m', 'other');
  g(other, 'push', '-q', 'origin', `brain/${NIGHT}/p3`);
  assert.equal(stepPush(fx.opts).status, 'pushed');
  const pub = stepPublish({ ...fx.opts, push: true });
  assert.deepEqual(pub.alerts.map((a) => [a.kind, a.id]), [['branch-push-failed', 'p3']]);
  assert.equal(pub.healthy, false);
  const list = processedList(fx);
  assert.ok(!list.includes(ANA1), 'the waiting change refiles next night');
  assert.ok(list.includes(DANA1), 'the merged change is consumed');
  const rec = JSON.parse(get(fx.root, `.editor/runs/${NIGHT}.json`));
  assert.ok(rec.retained.includes(ANA1) && !rec.processed.includes(ANA1));
});

function failingIssueGh(fx) {
  const bin = join(tmp(), 'bin');
  put(bin, 'gh', `#!/usr/bin/env node\nconst a = process.argv.slice(2);\nif (a[0] === 'issue' && a[1] === 'create') process.exit(1);\n`);
  execFileSync('chmod', ['755', join(bin, 'gh')]);
  return { ...fx.opts.env, PATH: `${bin}:${process.env.PATH}` };
}

test('publish: when issues cannot be opened, waiting changes and questions refile; merged changes do not', () => {
  const fx = fixture();
  withOrigin(fx);
  stepPrescan(fx.opts);
  writeProposals(fx);
  stepPost(fx.opts);
  stepPush(fx.opts);
  const pub = stepPublish({ ...fx.opts, push: true, env: failingIssueGh(fx) });
  assert.deepEqual(pub.alerts.map((a) => a.kind), ['issue-failed', 'issue-failed', 'issue-failed']);
  const list = processedList(fx);
  assert.ok(!list.includes(ANA1), 'waiting change (p3) refiles');
  assert.ok(!list.includes(BOT1), 'question (p2) refiles');
  // The merged supersede already landed: refiling it would only be rejected (its target is struck),
  // so its item is consumed and the admin gets the issue-failed alert to open the issue by hand.
  assert.ok(list.includes(DANA1));
});

test('publish CLI: a publish that throws exits non-zero (the workflow then skips inbox cleanup)', () => {
  const fx = fixture();
  stepPrescan(fx.opts);
  writeProposals(fx);
  stepPost(fx.opts);
  put(fx.work, 'run.json', '{ broken');
  const cli = spawnSync(process.execPath, [SCRIPT, 'publish', '--root', fx.root, '--work', fx.work], { encoding: 'utf8', env: fx.gh.env });
  assert.notEqual(cli.status, 0);
});
