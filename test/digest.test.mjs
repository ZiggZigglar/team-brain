import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, put, fm } from './helpers.mjs';
import { makeDigestRepo, TODAY, NOW } from './digest-fixture.mjs';
import { buildDigest, digestCard, digestMarkdown, runDigest } from '../template/tools/digest.mjs';

const CLI = fileURLToPath(new URL('../template/tools/digest.mjs', import.meta.url));
const REPO_URL = 'https://github.example/bluebird/brain/issues';

test('changes per department come from the real git diff of the week, not from model text', () => {
  const { root, gh } = makeDigestRepo();
  const d = buildDigest(root, { env: gh.env, now: NOW });
  assert.equal(d.today, TODAY);
  assert.equal(d.from, '2026-11-30');
  assert.deepEqual(d.changes.sales, { added: 2, superseded: 1, staleMarked: 0, archived: 0, commits: 2, notes: ['departments/sales/pricing.md'] });
  assert.deepEqual(d.changes.finance, { added: 1, superseded: 0, staleMarked: 0, archived: 0, commits: 1, notes: ['departments/finance/billing.md'] });
  assert.deepEqual(d.changes.company, { added: 1, superseded: 0, staleMarked: 0, archived: 0, commits: 1, notes: ['company/holidays.md'] });
});

test('a week with no changes says so, and a young repo (no commit before the window) counts everything', () => {
  const { root, gh } = makeDigestRepo();
  const quiet = buildDigest(root, { env: gh.env, now: new Date('2026-12-20T14:00:00Z') });
  assert.ok(Object.values(quiet.changes).every((c) => c.added === 0 && c.commits === 0));
  assert.match(digestMarkdown(quiet), /No changes/);
  const first = buildDigest(root, { env: gh.env, now: new Date('2026-11-23T14:00:00Z'), today: '2026-11-23' });
  assert.equal(first.changes.sales.added, 3, 'a window that starts before the first commit diffs against the empty tree');
});

test('pending approvals: total, over 3 days (strictly), timed out; closed issues ignored', () => {
  const { root, gh } = makeDigestRepo();
  const d = buildDigest(root, { env: gh.env, now: NOW });
  assert.equal(d.approvals.pendingCount, 5);
  assert.deepEqual(d.approvals.overdue.map((i) => [i.number, i.department, i.days]).sort((a, b) => a[0] - b[0]), [[1, 'sales', 6], [3, 'finance', 33], [5, 'sales', 4]]);
  assert.deepEqual(d.approvals.timedOut.map((i) => i.number), [3]);
  assert.equal(d.approvals.flagDays, 3);
});

test('the pending threshold comes from config', () => {
  const { root, gh } = makeDigestRepo();
  const cfg = JSON.parse(readFileSync(join(root, '.team-brain/config.json'), 'utf8'));
  cfg.thresholds = { pendingFlagDays: 5 };
  put(root, '.team-brain/config.json', JSON.stringify(cfg));
  const d = buildDigest(root, { env: gh.env, now: NOW });
  assert.deepEqual(d.approvals.overdue.map((i) => i.number).sort(), [1, 3]);
  assert.equal(d.approvals.flagDays, 5);
});

test('stale facts come from the current notes: the marker or age over 90 days', () => {
  const { root, gh } = makeDigestRepo();
  const d = buildDigest(root, { env: gh.env, now: NOW });
  // sales: the 2026-08-01 fact is struck now, so it is not live; 2026-11-01 is 36 days old. finance: one marked [stale].
  assert.equal(d.stale.count, 1);
  assert.deepEqual(d.stale.notes, [{ path: 'departments/finance/billing.md', count: 1 }]);
  assert.match(d.stale.facts[0].text, /Invoices are due in 30 days/);

  put(root, 'departments/sales/old.md', `${fm()}# Old\n\n- 2026-08-01 (Marco Diaz, via MCP): An old fact never touched.\n- 2026-08-01 (Marco Diaz, via MCP): A reconfirmed fact. (reconfirmed 2026-12-01)\n`);
  const d2 = buildDigest(root, { env: gh.env, now: NOW });
  assert.equal(d2.stale.count, 2, 'old by age counts, reconfirmed does not');
  assert.deepEqual(d2.stale.notes.map((n) => n.path), ['departments/finance/billing.md', 'departments/sales/old.md']);
});

test('refused and quarantined: ids and rules for the week from the run records, with the count', () => {
  const { root, gh } = makeDigestRepo();
  const d = buildDigest(root, { env: gh.env, now: NOW });
  assert.equal(d.refused.count, 3);
  assert.deepEqual(d.refused.items.map((i) => [i.night, i.id, i.rules]), [
    ['2026-12-03', 'odd1', ['editor-refused']],
    ['2026-12-03', 'f-card1', ['card-number']],
    ['2026-12-06', 'pat2', ['password-phrase', 'api-key']],
  ]);
  assert.ok(!JSON.stringify(d).includes('oldone'), 'the record from before the window is not counted');
});

test('only safe ids reach the digest, and the card carries ids and rules only', () => {
  const { root, gh } = makeDigestRepo();
  put(root, '.editor/runs/2026-12-05.json', JSON.stringify({ night: '2026-12-05', refused: [{ id: 'password: hunter2', rules: ['editor-refused'] }, { id: 'ok1', rules: ['bad rule!'] }], quarantined: [], text: 'SECRETTEXT' }));
  const d = buildDigest(root, { env: gh.env, now: NOW });
  assert.equal(d.refused.count, 5, 'unusable entries still count');
  assert.ok(!d.refused.items.some((i) => /hunter2/.test(i.id)));
  const card = JSON.stringify(digestCard(d, { repoUrl: REPO_URL }));
  assert.ok(!card.includes('hunter2') && !card.includes('SECRETTEXT'));
});

test('the card has the numbers and the lists', () => {
  const { root, gh } = makeDigestRepo();
  const d = buildDigest(root, { env: gh.env, now: NOW });
  const card = digestCard(d, { repoUrl: REPO_URL });
  const text = JSON.stringify(card);
  assert.ok(text.includes('Bluebird Freight Co.') && text.includes('2026-12-07'));
  const facts = Object.fromEntries(card.body.find((b) => b.type === 'FactSet').facts.map((f) => [f.title, f.value]));
  assert.deepEqual(facts, {
    'Waiting for a champion': '5', 'Waiting over 3 days': '3', 'Timed out': '1', 'Stale facts': '1', 'Refused or quarantined': '3',
  });
  assert.match(text, /sales: 2 added, 1 replaced/);
  assert.match(text, /finance: 1 added/);
  assert.match(text, /company: 1 added/);
  assert.match(text, /Stale notes: finance\/billing\.md/);
  assert.match(text, /odd1 \(editor-refused\); f-card1 \(card-number\); pat2 \(password-phrase, api-key\)/);
  assert.equal(card.actions[0].url, REPO_URL);
});

test('the markdown summary lists approvals, stale facts and refused ids', () => {
  const { root, gh } = makeDigestRepo();
  const md = digestMarkdown(buildDigest(root, { env: gh.env, now: NOW }));
  assert.match(md, /#1 \(sales, 6 days\)/);
  assert.match(md, /#3 \(finance, 33 days, timed out\)/);
  assert.match(md, /billing\.md.*2026-10-01.*Ana Lee/s);
  assert.match(md, /f-card1: card-number/);
  assert.ok(!md.includes(String.fromCharCode(0x2014)));
});

test('runDigest: posts the digest card to the webhook with an injected fetch', async () => {
  const { root, gh } = makeDigestRepo();
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 202 }; };
  const logs = [];
  const r = await runDigest(root, { env: gh.env, now: NOW, webhookUrl: 'https://hooks.bluebird.example/x?sig=TOPSECRETSIG', repoUrl: REPO_URL, fetch, log: (l) => logs.push(l) });
  assert.equal(r.posted, true);
  assert.equal(calls.length, 1);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.attachments[0].content.type, 'AdaptiveCard');
  assert.ok(JSON.stringify(body).includes('Waiting for a champion'));
  assert.ok(!logs.join('\n').includes('TOPSECRETSIG'));
});

test('runDigest: no webhook is a clean skip with a log line; dry run posts nothing; summary file is written', async () => {
  const { root, gh } = makeDigestRepo();
  const fetch = async () => { throw new Error('network!'); };
  const logs = [];
  const dir = tmp();
  const summaryFile = join(dir, 'summary.md');
  const r = await runDigest(root, { env: gh.env, now: NOW, repoUrl: REPO_URL, fetch, log: (l) => logs.push(l), summaryFile });
  assert.equal(r.posted, false);
  assert.match(logs.join('\n'), /TEAMS_WEBHOOK_URL is not set/);
  assert.match(readFileSync(summaryFile, 'utf8'), /Weekly digest/);
  const dry = await runDigest(root, { env: gh.env, now: NOW, webhookUrl: 'https://hooks.bluebird.example/x', repoUrl: REPO_URL, fetch, dryRun: true, log: (l) => logs.push(l) });
  assert.equal(dry.posted, false);
  assert.equal(dry.card.type, 'AdaptiveCard');
});

test('runDigest: a failed post names the status and never the URL', async () => {
  const { root, gh } = makeDigestRepo();
  await assert.rejects(
    runDigest(root, { env: gh.env, now: NOW, webhookUrl: 'https://hooks.bluebird.example/x?sig=TOPSECRETSIG', repoUrl: REPO_URL, fetch: async () => ({ ok: false, status: 400 }), log: () => {} }),
    (e) => /400/.test(e.message) && !e.message.includes('TOPSECRETSIG'),
  );
});

test('CLI: gate runs Monday 8 AM company time (manual runs always go); --dry-run prints the card', () => {
  const { root, gh } = makeDigestRepo();
  const env = { ...gh.env, GITHUB_REPOSITORY: 'bluebird/brain', GITHUB_SERVER_URL: 'https://github.example' };
  delete env.TEAMS_WEBHOOK_URL;
  const gate = (extra) => spawnSync(process.execPath, [CLI, 'gate', '--root', root, ...extra], { env, encoding: 'utf8' });
  assert.match(gate(['--event', 'workflow_dispatch']).stdout, /Building/); // config timezone is UTC
  assert.match(gate(['--event', 'schedule', '--now', '2026-12-07T08:10:00Z']).stdout, /Building/);
  assert.match(gate(['--event', 'schedule', '--now', '2026-12-08T08:10:00Z']).stdout, /Not Monday 8 or 9 AM/);
  assert.match(gate(['--event', 'schedule', '--now', '2026-12-07T09:10:00Z']).stdout, /Building/, 'a late cron at 9 AM still goes');
  assert.match(gate(['--event', 'schedule', '--now', '2026-12-07T10:10:00Z']).stdout, /Not Monday 8 or 9 AM/);
  // Once this week's digest marker exists, the second cron (or a late one) is skipped.
  put(root, '.editor/digests/2026-12-07.json', '{}');
  assert.match(gate(['--event', 'schedule', '--now', '2026-12-07T09:10:00Z']).stdout, /already/);
  assert.match(gate(['--event', 'workflow_dispatch', '--now', '2026-12-07T09:10:00Z']).stdout, /Building/);
  const dry = spawnSync(process.execPath, [CLI, '--root', root, '--dry-run', '--now', '2026-12-07T14:00:00Z'], { env, encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /"type": "AdaptiveCard"/);
  assert.ok(dry.stdout.includes('https://github.example/bluebird/brain/issues'));
  const skip = spawnSync(process.execPath, [CLI, '--root', root, '--now', '2026-12-07T14:00:00Z'], { env, encoding: 'utf8' });
  assert.equal(skip.status, 0, skip.stderr);
  assert.match(skip.stdout, /TEAMS_WEBHOOK_URL is not set/);
});

test('consecutive digests do not overlap: the window starts at the previous digest, Monday 8 AM company time', () => {
  const { root, gh } = makeDigestRepo({ boundary: true });
  const d = buildDigest(root, { env: gh.env, now: NOW });
  // The 02:00 commit and the record dated on `from` belong to the previous digest; the 12:00 commit is new.
  assert.equal(d.changes.company.added, 2, 'the late fact and the December holiday only');
  assert.equal(d.changes.company.commits, 2, 'the 12:00 commit and the holiday commit');
  assert.ok(!d.refused.items.some((i) => i.id === 'covered1'), 'a record on the previous Monday is not repeated');
  assert.equal(d.refused.count, 3);
});

test('the window start follows the company timezone (Monday 8 AM Chicago is 14:00 UTC)', () => {
  const { root, gh } = makeDigestRepo({ boundary: true });
  const cfg = JSON.parse(readFileSync(join(root, '.team-brain/config.json'), 'utf8'));
  cfg.timezone = 'America/Chicago';
  put(root, '.team-brain/config.json', JSON.stringify(cfg));
  // 12:00Z on the 30th is before 14:00Z, so both November 30 commits belong to the previous digest.
  const d = buildDigest(root, { env: gh.env, now: new Date('2026-12-07T14:03:00Z') });
  assert.equal(d.changes.company.added, 1, 'only the December holiday');
});

test('CLI --mark writes and commits this week\'s digest marker (dates only)', () => {
  const { root, gh } = makeDigestRepo();
  const env = { ...gh.env, GITHUB_REPOSITORY: 'bluebird/brain', GITHUB_SERVER_URL: 'https://github.example' };
  delete env.TEAMS_WEBHOOK_URL;
  const r = spawnSync(process.execPath, [CLI, '--root', root, '--mark', '--now', '2026-12-07T14:00:00Z'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const marker = JSON.parse(readFileSync(join(root, '.editor/digests/2026-12-07.json'), 'utf8'));
  assert.deepEqual(marker, { week: '2026-12-07', posted: false });
  const files = spawnSync('git', ['show', '--name-only', '--format=', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
  assert.equal(files, '.editor/digests/2026-12-07.json');
});

test('a same-night rerun record (<night>-2.json) is read by the digest too', () => {
  const { root, gh } = makeDigestRepo();
  put(root, '.editor/runs/2026-12-03-2.json', JSON.stringify({ night: '2026-12-03', refused: [{ id: 'rerun1', rules: ['editor-refused'] }], quarantined: [] }));
  const d = buildDigest(root, { env: gh.env, now: NOW });
  assert.equal(d.refused.count, 4);
  assert.ok(d.refused.items.some((i) => i.id === 'rerun1' && i.night === '2026-12-03'));
});

test('the digest lists the source item ids of a refused proposal (ids only)', () => {
  const { root, gh } = makeDigestRepo();
  put(root, '.editor/runs/2026-12-04.json', JSON.stringify({ night: '2026-12-04', refused: [{ id: 'p5', rules: ['api-key'], sources: ['dana3'] }], quarantined: [] }));
  const d = buildDigest(root, { env: gh.env, now: NOW });
  assert.deepEqual(d.refused.items.find((i) => i.id === 'p5').sources, ['dana3']);
  assert.match(digestMarkdown(d), /- 2026-12-04 p5: api-key \(item dana3\)/);
});
