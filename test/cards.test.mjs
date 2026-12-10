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
  digest: { company: 'Bluebird Freight Co.', week: '2026-12-07', pendingCount: 3, overdueCount: 1, timedOutCount: 0, staleCount: 12, repoUrl: 'https://github.example/bluebird/brain' },
  fyi: { department: 'sales', title: '[sales] Update a fact in pricing.md', issueNumber: 12, issueUrl: 'https://github.example/bluebird/brain/issues/12' },
  'refused-alert': { night: '2026-12-10', itemId: 'dana1', rules: ['password-phrase', 'card-number'], runUrl: 'https://github.example/bluebird/brain/actions/runs/1' },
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
  assert.ok(fyi.includes('#12'));
  assert.ok(fyi.includes('https://github.example/bluebird/brain/issues/12'));
});

test('values are escaped: no markdown, mentions, newlines or HTML survive in text', () => {
  const nasty = '[click](https://evil.example) @everyone <b>x</b>\n**bold** `code`';
  const card = fillCard('fyi', { ...DATA.fyi, title: nasty });
  const text = JSON.stringify(card);
  assert.ok(!text.includes('[click]('), text);
  assert.ok(!text.includes('<b>') && !text.includes('\\n'));
  assert.ok(!/(^|[^\\])@everyone/.test(JSON.parse(text).body.map((b) => b.text ?? '').join('\n')));
});

test('missing data, bad numbers and non-https links are errors that do not echo the value', () => {
  assert.throws(() => fillCard('fyi', { department: 'sales' }), /missing.*title/is);
  assert.throws(() => fillCard('digest', { ...DATA.digest, pendingCount: 'lots' }), /pendingCount/);
  assert.throws(() => fillCard('fyi', { ...DATA.fyi, issueUrl: 'javascript:alert(1)' }), /issueUrl/);
  assert.throws(() => fillCard('fyi', { ...DATA.fyi, issueUrl: 'http://example.com/x' }), /issueUrl/);
  assert.throws(() => fillCard('nope', {}), /unknown card/i);
});

test('refused alert shows the item id and rule names only: a secret passed in is never in the card', () => {
  const secret = 'sk-live-ABCDEF1234567890SECRET';
  const card = JSON.stringify(fillCard('refused-alert', { ...DATA['refused-alert'], text: secret, body: secret, snippet: secret }));
  assert.ok(!card.includes(secret) && !card.includes('SECRET'));
  assert.ok(card.includes('dana1') && card.includes('card-number') && card.includes('password-phrase'));
  // a secret in the id or rule slots is rejected, and the error does not repeat it
  for (const bad of [{ itemId: 'password: hunter2SECRET' }, { rules: [secret] }, { rules: 'AKIA1234 5678' }]) {
    let msg = '';
    try { fillCard('refused-alert', { ...DATA['refused-alert'], ...bad }); } catch (e) { msg = e.message; }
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
