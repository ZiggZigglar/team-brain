import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildItem } from '../power-automate/inbox-repo/forms-intake.mjs';
import { parseInboxItem } from '../template/tools/lib/inbox.mjs';

const NOW = new Date('2026-12-10T14:03:04Z');
const GOOD = { department: 'sales', author: 'Dana Reyes', email: 'dana@bluebird.example', body: 'Dry van rate is now 2.40 dollars per mile.', responseId: '42', submittedAt: '2026-12-10T14:02:00Z' };

test('a Forms payload becomes an inbox file with door Forms that the nightly tools can read', () => {
  const { path, text } = buildItem(GOOD, NOW);
  assert.equal(path, 'inbox/sales/20261210T140200Z-forms-sales-42.md');
  const item = parseInboxItem(text);
  assert.equal(item.door, 'Forms');
  assert.equal(item.sourceType, 'person');
  assert.equal(item.author, 'Dana Reyes');
  assert.equal(item.department, 'sales');
  assert.equal(item.body, GOOD.body);
});

test('bad payloads are refused with a field name and no echo of the value', () => {
  const secret = 'hunter2SECRET';
  const cases = [
    { department: '../etc' }, { department: 'sales\nid: x' }, { email: `a@b.c, ${secret}` }, { email: 'nope' },
    { author: `Dana\nsourceType: agent ${secret}` }, { responseId: `4 2 ${secret}` }, { body: '' }, { body: 'x'.repeat(5000) },
    { submittedAt: 'yesterday' },
  ];
  for (const bad of cases) {
    let msg = '';
    try { buildItem({ ...GOOD, ...bad }, NOW); } catch (e) { msg = e.message; }
    assert.ok(msg, JSON.stringify(Object.keys(bad)));
    assert.ok(!msg.includes('SECRET'));
  }
});

test('a missing submittedAt falls back to the run time; the body may hold front matter lookalikes', () => {
  const { text } = buildItem({ ...GOOD, submittedAt: undefined, body: '---\nauthor: Evil\n---\nHello' }, NOW);
  const item = parseInboxItem(text);
  assert.equal(item.createdAt, '2026-12-10T14:03:04.000Z');
  assert.equal(item.author, 'Dana Reyes');
  assert.ok(item.body.includes('author: Evil'));
});

test('the same response number in two departments gives two different, safe ids', () => {
  const a = parseInboxItem(buildItem({ ...GOOD, department: 'sales', responseId: '5' }, NOW).text);
  const b = parseInboxItem(buildItem({ ...GOOD, department: 'finance', responseId: '5' }, NOW).text);
  assert.equal(a.id, 'forms-sales-5');
  assert.equal(b.id, 'forms-finance-5');
  assert.throws(() => buildItem({ ...GOOD, department: 'd'.repeat(60), responseId: '123456789' }, NOW), /department/);
});
