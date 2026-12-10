import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { fillCard, postCard, placeholdersOf, CARD_NAMES } from '../template/tools/lib/cards.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'template');
const CLI = join(ROOT, 'tools', 'post-card.mjs');
const DATA = {
  digest: {
    company: 'Bluebird Freight Co.', week: '2026-12-07', pendingCount: 3, overdueCount: 1, pendingFlagDays: 3, timedOutCount: 0, staleCount: 12,
    refusedCount: 2, refusedIds: [{ id: 'dana1', rules: ['card-number'] }, { id: 'odd1', rules: ['editor-refused'] }],
    changesSummary: 'sales: 2 added, 1 replaced; finance: 1 added', staleSummary: 'sales/pricing.md (2)', repoUrl: 'https://github.example/bluebird/brain',
  },
  fyi: { department: 'sales', champion: 'Marco Diaz', night: '2026-12-10', changeCount: 2, summary: '[sales] Update a fact in pricing.md (#12); [sales] Add a fact to leads.md (#13)', issueUrl: 'https://github.example/bluebird/brain/issues?q=label%3Afyi' },
  'refused-alert': { night: '2026-12-10', itemCount: 2, items: [{ id: 'dana1', rules: ['password-phrase', 'card-number'] }, { id: 'odd1', rules: ['editor-refused'] }], runUrl: 'https://github.example/bluebird/brain/actions/runs/1' },
  'approval-request': { department: 'finance', title: '[finance] Add a fact to billing.md', issueNumber: 2, issueUrl: 'https://github.example/bluebird/brain/issues/2', champion: 'Ana Lee', waitingDays: 4 },
};

test('the four card templates exist, are valid Adaptive Cards and use only known placeholders', () => {
  assert.deepEqual([...CARD_NAMES].sort(), ['approval-request', 'digest', 'fyi', 'refused-alert']);
  assert.deepEqual(readdirSync(join(ROOT, 'cards')).sort(), CARD_NAMES.map((n) => `${n}.json`).sort());
  for (const name of CARD_NAMES) {
    const t = JSON.parse(readFileSync(join(ROOT, 'cards', `${name}.json`), 'utf8'));
    assert.equal(t.type, 'AdaptiveCard');
    assert.match(t.version, /^1\.[2-5]$/);
    assert.ok(Array.isArray(t.body) && t.body.length > 0);
    assert.deepEqual(placeholdersOf(name).sort(), Object.keys(DATA[name]).sort(), name);
  }
});

test('fillCard fills every placeholder and leaves none behind', () => {
  for (const name of CARD_NAMES) {
    const card = fillCard(name, DATA[name]);
    assert.ok(!JSON.stringify(card).includes('${'), name);
  }
  const fyi = JSON.stringify(fillCard('fyi', DATA.fyi));
  assert.ok(fyi.includes('#12') && fyi.includes('Marco Diaz'));
  assert.ok(fyi.includes('https://github.example/bluebird/brain/issues?q=label%3Afyi'));
});

test('values are escaped: no markdown, mentions, newlines or HTML survive in text', () => {
  const nasty = '[click](https://evil.example) @everyone <b>x</b>\n**bold** `code`';
  const card = fillCard('fyi', { ...DATA.fyi, summary: nasty });
  const text = JSON.stringify(card);
  assert.ok(!text.includes('[click]('), text);
  assert.ok(!text.includes('<b>') && !text.includes('\\n'));
  assert.ok(!/(^|[^\\])@everyone/.test(JSON.parse(text).body.map((b) => b.text ?? '').join('\n')));
});

test('missing data, bad numbers and non-https links are errors that do not echo the value', () => {
  assert.throws(() => fillCard('fyi', { department: 'sales' }), /missing.*summary/is);
  assert.throws(() => fillCard('digest', { ...DATA.digest, pendingCount: 'lots' }), /pendingCount/);
  assert.throws(() => fillCard('fyi', { ...DATA.fyi, issueUrl: 'javascript:alert(1)' }), /issueUrl/);
  assert.throws(() => fillCard('fyi', { ...DATA.fyi, issueUrl: 'http://example.com/x' }), /issueUrl/);
  assert.throws(() => fillCard('nope', {}), /unknown card/i);
});

test('refused alert shows the item id and rule names only: a secret passed in is never in the card', () => {
  const secret = 'sk-live-ABCDEF1234567890SECRET';
  const card = JSON.stringify(fillCard('refused-alert', { ...DATA['refused-alert'], text: secret, body: secret, snippet: secret }));
  assert.ok(!card.includes(secret) && !card.includes('SECRET'));
  assert.ok(card.includes('dana1') && card.includes('odd1') && card.includes('card-number') && card.includes('password-phrase'));
  // a secret in the id or rule slots is rejected, and the error does not repeat it
  for (const bad of [{ items: [{ id: 'password: hunter2SECRET', rules: ['card-number'] }] }, { items: [{ id: 'dana1', rules: [secret] }] }, { items: 'AKIA1234 5678' }, { items: [] }, { refusedIds: 'AKIA1234 5678' }]) {
    let msg = '';
    try { fillCard('refused-alert', { ...DATA['refused-alert'], ...bad }); if (bad.refusedIds) fillCard('digest', { ...DATA.digest, ...bad }); } catch (e) { msg = e.message; }
    assert.ok(msg, 'throws');
    assert.ok(!msg.includes('SECRET') && !msg.includes('AKIA'));
  }
});

test('postCard sends the Teams message envelope with an injected fetch', async () => {
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 202 }; };
  const card = fillCard('digest', DATA.digest);
  const url = 'https://hooks.bluebird.example/workflows/abc/triggers/manual/paths/invoke?sig=TOPSECRETSIG';
  await postCard(url, card, { fetch });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, url);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.type, 'message');
  assert.equal(body.attachments[0].contentType, 'application/vnd.microsoft.card.adaptive');
  assert.deepEqual(body.attachments[0].content, card);
});

test('postCard failures name the status but never the webhook URL', async () => {
  const url = 'https://hooks.bluebird.example/workflows/abc?sig=TOPSECRETSIG';
  await assert.rejects(postCard(url, fillCard('fyi', DATA.fyi), { fetch: async () => ({ ok: false, status: 400 }) }), (e) => /400/.test(e.message) && !e.message.includes('TOPSECRETSIG'));
  await assert.rejects(postCard(url, fillCard('fyi', DATA.fyi), { fetch: async () => { throw new Error(`boom ${url}`); } }), (e) => !e.message.includes('TOPSECRETSIG'));
  await assert.rejects(postCard('http://insecure.example/hook', fillCard('fyi', DATA.fyi), { fetch: async () => ({ ok: true }) }), /https/);
  await assert.rejects(postCard('', fillCard('fyi', DATA.fyi), { fetch: async () => ({ ok: true }) }), /webhook/i);
});

test('post-card CLI: skips quietly without TEAMS_WEBHOOK_URL, prints the card on --dry-run', () => {
  const env = { ...process.env };
  delete env.TEAMS_WEBHOOK_URL;
  const skip = spawnSync(process.execPath, [CLI, 'fyi', '--data', JSON.stringify(DATA.fyi)], { env, encoding: 'utf8' });
  assert.equal(skip.status, 0);
  assert.match(skip.stdout, /TEAMS_WEBHOOK_URL is not set/);
  const dry = spawnSync(process.execPath, [CLI, 'fyi', '--data', JSON.stringify(DATA.fyi), '--dry-run'], { env, encoding: 'utf8' });
  assert.equal(dry.status, 0);
  assert.equal(JSON.parse(dry.stdout).type, 'AdaptiveCard');
  const bad = spawnSync(process.execPath, [CLI, 'fyi', '--data', '{}', '--dry-run'], { env, encoding: 'utf8' });
  assert.equal(bad.status, 1);
});

test('item lists show id and rule names, cap their length and say none when empty', () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ id: `item${i}`, rules: ['card-number'] }));
  const text = JSON.stringify(fillCard('refused-alert', { ...DATA['refused-alert'], itemCount: 40, items: many }));
  assert.ok(text.includes('item0 (card-number)'));
  assert.ok(!text.includes('item39'));
  assert.match(text, /\+15 more/);
  assert.ok(JSON.stringify(fillCard('digest', { ...DATA.digest, refusedCount: 0, refusedIds: [] })).includes('none'));
});

test('digest card shows the configured flag threshold and every new field', () => {
  const text = JSON.stringify(fillCard('digest', { ...DATA.digest, pendingFlagDays: 5 }));
  assert.match(text, /Waiting over 5 days/);
  for (const v of ['sales: 2 added', 'sales/pricing.md', 'dana1 (card-number); odd1 (editor-refused)']) assert.ok(text.includes(v.replace(/[()]/g, '\\$&')) || text.includes(v), v);
});

test('refused entries may name their source item ids (safe ids only)', () => {
  const card = JSON.stringify(fillCard('refused-alert', { ...DATA['refused-alert'], items: [{ id: 'p5', rules: ['api-key'], sources: ['dana3', 'bad id!'] }] }));
  assert.ok(card.includes('p5 (api-key; item dana3)'));
  assert.ok(!card.includes('bad id!'));
});
