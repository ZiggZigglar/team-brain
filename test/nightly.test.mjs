import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { stepPrescan, stepVerifyWorkspace, stepPost, stepFinish, editorConfig } from '../template/tools/nightly.mjs';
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
  assert.ok(!saved.includes(CARD) && !saved.includes('4111'));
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

  const everything = JSON.stringify(rec) + JSON.stringify(alerts) + readFileSync(fx.gh.logPath, 'utf8');
  assert.ok(!everything.includes('SECRET-INSTRUCTION-TEXT'));
  assert.ok(!everything.includes('4111'));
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
