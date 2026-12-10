import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmp, put } from './helpers.mjs';
import { config } from './night-fixture.mjs';
import { installStatefulGh } from './fake-gh-state.mjs';
import { notify } from '../template/tools/notify.mjs';

const CLI = fileURLToPath(new URL('../template/tools/notify.mjs', import.meta.url));
const NIGHT = '2026-12-10';
const REPO = 'https://github.example/bluebird/brain';
const HOOK = 'https://hooks.bluebird.example/workflows/abc?sig=TOPSECRETSIG';
const ISSUE = (n) => `${REPO}/issues/${n}`;

function setup({ record } = {}) {
  const root = tmp();
  put(root, '.team-brain/config.json', `${JSON.stringify({ ...config(), access: {} }, null, 2)}\n`);
  const gh = installStatefulGh(tmp());
  gh.update((s) => {
    s.issues = [
      { number: 12, title: '[sales] Update a fact in pricing.md', body: '', state: 'OPEN', createdAt: '2026-12-10T02:10:00Z', labels: [{ name: 'dept:sales' }, { name: 'fyi' }], comments: [] },
      { number: 13, title: '[sales] Add a fact to leads.md', body: '', state: 'OPEN', createdAt: '2026-12-10T02:11:00Z', labels: [{ name: 'dept:sales' }, { name: 'fyi' }], comments: [] },
      { number: 14, title: '[finance] Add a fact to billing.md', body: '', state: 'OPEN', createdAt: '2026-12-10T02:12:00Z', labels: [{ name: 'dept:finance' }, { name: 'fyi' }], comments: [] },
    ];
  });
  const ch = (id, department, note, extra) => ({ id, type: 'add', department, note, branch: `brain/${NIGHT}/${id}`, waits: false, merged: true, issue: null, ...extra });
  const rec = record ?? {
    night: NIGHT, status: 'applied',
    changes: [
      ch('p1', 'sales', 'departments/sales/pricing.md', { type: 'supersede', issue: ISSUE(12) }),
      ch('p2', 'sales', 'departments/sales/leads.md', { issue: ISSUE(13) }),
      ch('p3', 'finance', 'departments/finance/billing.md', { issue: ISSUE(14) }),
      ch('p4', 'finance', 'departments/finance/billing.md', { waits: true, merged: false, issue: ISSUE(15) }),
    ],
    refused: [{ id: 'odd1', rules: ['editor-refused'] }],
    quarantined: [{ id: 'f-card1', rules: ['card-number'] }],
    text: 'SECRETTEXT', questions: [], alerts: [],
  };
  put(root, `.editor/runs/${NIGHT}.json`, `${JSON.stringify(rec)}\n`);
  return { root, gh };
}

const harness = (over = {}) => {
  const posts = [];
  const logs = [];
  const fetch = async (url, init) => { posts.push({ url, card: JSON.parse(init.body).attachments[0].content }); return { ok: true, status: 202 }; };
  return { posts, logs, o: { night: NIGHT, webhookUrl: HOOK, repoUrl: REPO, runUrl: `${REPO}/actions/runs/7`, fetch, log: (l) => logs.push(l), ...over } };
};
const textOf = (card) => JSON.stringify(card);

test('one refused-alert card for the night: ids and rule names only', async () => {
  const { root, gh } = setup();
  const h = harness();
  const r = await notify(root, { ...h.o, env: gh.env });
  const alerts = h.posts.filter((p) => p.card.body[0].text === 'Inbox items were refused');
  assert.equal(alerts.length, 1);
  const t = textOf(alerts[0].card);
  assert.ok(t.includes('odd1 (editor-refused)') && t.includes('f-card1 (card-number)'));
  assert.ok(!t.includes('SECRETTEXT'));
  assert.equal(alerts[0].card.actions[0].url, `${REPO}/actions/runs/7`);
  assert.ok(r.posted >= 1);
  assert.equal(h.posts[0].url, HOOK);
});

test('one fyi card per department with merged changes: names the champion, links to the issues', async () => {
  const { root, gh } = setup();
  const h = harness();
  await notify(root, { ...h.o, env: gh.env });
  const fyis = h.posts.map((p) => p.card).filter((c) => /^Brain updated/.test(c.body[0].text));
  assert.deepEqual(fyis.map((c) => c.body[0].text), ['Brain updated: finance', 'Brain updated: sales']);
  const sales = textOf(fyis[1]);
  assert.ok(sales.includes('Marco Diaz'));
  assert.ok(sales.includes('Update a fact in pricing.md') && sales.includes('Add a fact to leads.md'));
  assert.match(sales, /#12/); assert.match(sales, /#13/);
  assert.match(sales, /2 change\(s\) merged on 2026-12-10/);
  assert.match(fyis[1].actions[0].url, /^https:\/\/github\.example\/bluebird\/brain\/issues\?q=/);
  assert.ok(decodeURIComponent(fyis[1].actions[0].url).includes('label:"dept:sales"'));
  const fin = textOf(fyis[0]);
  assert.ok(fin.includes('Ana Lee') && fin.includes('Add a fact to billing.md'));
  assert.ok(!fin.includes('#15'), 'the waiting change (not merged) is not in the FYI');
  assert.equal(fyis[0].actions[0].url, ISSUE(14), 'a single change links straight to its issue');
});

test('nothing refused and nothing merged: no cards', async () => {
  const { root, gh } = setup({ record: { night: NIGHT, status: 'applied', changes: [{ id: 'p1', department: 'sales', note: 'departments/sales/pricing.md', type: 'add', waits: true, merged: false, issue: ISSUE(12) }], refused: [], quarantined: [] } });
  const h = harness();
  const r = await notify(root, { ...h.o, env: gh.env });
  assert.equal(h.posts.length, 0);
  assert.equal(r.posted, 0);
});

test('without TEAMS_WEBHOOK_URL it skips cleanly with a log line and posts nothing', async () => {
  const { root, gh } = setup();
  const h = harness({ webhookUrl: undefined, fetch: async () => { throw new Error('network!'); } });
  const r = await notify(root, { ...h.o, env: gh.env });
  assert.equal(r.posted, 0);
  assert.match(h.logs.join('\n'), /TEAMS_WEBHOOK_URL is not set/);
});

test('a missing run record is a log line, not a failure', async () => {
  const root = tmp();
  put(root, '.team-brain/config.json', `${JSON.stringify({ ...config(), access: {} })}\n`);
  const h = harness();
  const r = await notify(root, { ...h.o, env: process.env });
  assert.equal(r.posted, 0);
  assert.match(h.logs.join('\n'), /No run record/);
});

test('a failed post is a warning that names the status, never the URL, and the other cards still go', async () => {
  const { root, gh } = setup();
  const h = harness();
  let n = 0;
  const fetch = async (url, init) => { n++; if (n === 1) return { ok: false, status: 400 }; h.posts.push({ card: JSON.parse(init.body).attachments[0].content }); return { ok: true, status: 202 }; };
  const r = await notify(root, { ...h.o, fetch, env: gh.env });
  assert.equal(r.failed, 1);
  assert.equal(r.posted, 2);
  const log = h.logs.join('\n');
  assert.match(log, /::warning::.*400/);
  assert.ok(!log.includes('TOPSECRETSIG'));
});

test('when gh cannot be read, titles fall back to the plain description of the change', async () => {
  const { root } = setup();
  const h = harness();
  const env = { ...process.env, PATH: '/nonexistent' };
  await notify(root, { ...h.o, env });
  const sales = textOf(h.posts.map((p) => p.card).find((c) => c.body[0].text === 'Brain updated: sales'));
  assert.ok(sales.includes('Update a fact in pricing.md'));
});

test('unsafe ids in the record are dropped; if none are usable no alert is built', async () => {
  const { root, gh } = setup({ record: { night: NIGHT, changes: [], refused: [{ id: 'password: hunter2', rules: ['editor-refused'] }], quarantined: [] } });
  const h = harness();
  const r = await notify(root, { ...h.o, env: gh.env });
  assert.equal(h.posts.length, 0);
  assert.ok(!h.logs.join('\n').includes('hunter2'));
  assert.equal(r.posted, 0);
});

test('CLI: --dry-run prints the cards, and a missing secret is a clean skip', () => {
  const { root, gh } = setup();
  const env = { ...gh.env, GITHUB_REPOSITORY: 'bluebird/brain', GITHUB_SERVER_URL: 'https://github.example', GITHUB_RUN_ID: '9' };
  delete env.TEAMS_WEBHOOK_URL;
  const dry = spawnSync(process.execPath, [CLI, '--root', root, '--night', NIGHT, '--dry-run'], { env, encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /Inbox items were refused/);
  assert.match(dry.stdout, /Brain updated: sales/);
  assert.ok(dry.stdout.includes('https://github.example/bluebird/brain/actions/runs/9'));
  const skip = spawnSync(process.execPath, [CLI, '--root', root, '--night', NIGHT], { env, encoding: 'utf8' });
  assert.equal(skip.status, 0, skip.stderr);
  assert.match(skip.stdout, /TEAMS_WEBHOOK_URL is not set/);
});

test('a same-night rerun: notify reads the newest record of the night', async () => {
  const { root, gh } = setup();
  put(root, `.editor/runs/${NIGHT}-2.json`, `${JSON.stringify({ night: NIGHT, status: 'applied', changes: [], refused: [{ id: 'rerun1', rules: ['editor-refused'] }], quarantined: [], questions: [], alerts: [] })}\n`);
  const h = harness();
  await notify(root, { ...h.o, env: gh.env });
  const t = JSON.stringify(h.posts);
  assert.ok(t.includes('rerun1') && !t.includes('odd1'), 'the rerun record, not the first one');
});

test('a refused proposal names its source item ids on the admin card (ids only)', async () => {
  const { root, gh } = setup({ record: { night: NIGHT, status: 'applied', changes: [], questions: [], alerts: [], quarantined: [], refused: [{ id: 'p5', rules: ['api-key'], sources: ['dana3', 'dana4'] }] } });
  const h = harness();
  await notify(root, { ...h.o, env: gh.env });
  assert.ok(JSON.stringify(h.posts).includes('p5 (api-key; items dana3, dana4)'));
});
