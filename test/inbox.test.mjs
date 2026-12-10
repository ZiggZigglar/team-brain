import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseInboxItem, formatInboxItem, inboxPath, SOURCE_TYPES, INBOX_DOORS } from '../template/tools/lib/inbox.mjs';

const item = {
  author: 'Dana Reyes', email: 'dana@bluebird.example', sourceType: 'person', door: 'MCP',
  department: 'dispatch', createdAt: '2026-12-10T02:03:04.000Z', id: 'a1b2c3', body: 'Dock 4 closes at 6 PM.\nSecond line.\n',
};

test('constants', () => {
  assert.deepEqual(SOURCE_TYPES, ['person', 'agent']);
  assert.deepEqual(INBOX_DOORS, ['MCP', 'Forms']);
});
test('format then parse round trips', () => {
  const text = formatInboxItem(item);
  assert.ok(text.startsWith('---\nauthor: Dana Reyes\n'));
  assert.deepEqual(parseInboxItem(text), item);
});
test('round trip with colons and odd body', () => {
  const i = { ...item, author: 'Dana: the Boss', body: '---\nnot front matter: really\n' };
  assert.deepEqual(parseInboxItem(formatInboxItem(i)), i);
});
test('format rejects bad values', () => {
  assert.throws(() => formatInboxItem({ ...item, door: 'editor' }));
  assert.throws(() => formatInboxItem({ ...item, sourceType: 'robot' }));
  assert.throws(() => formatInboxItem({ ...item, author: 'A\nB' }));
  assert.throws(() => formatInboxItem({ ...item, id: '../x' }));
  assert.throws(() => formatInboxItem({ ...item, department: 'a/b' }));
  assert.throws(() => formatInboxItem({ ...item, createdAt: 'yesterday' }));
});
test('parse returns null without front matter or with missing fields', () => {
  assert.equal(parseInboxItem('just text'), null);
  assert.equal(parseInboxItem('---\nauthor: X\n---\nbody'), null);
});
test('path', () => {
  assert.equal(inboxPath(item), 'inbox/dispatch/20261210T020304Z-a1b2c3.md');
});

test('format errors name the field, never the value', () => {
  const secret = 'Zq9/very secret value';
  for (const k of ['door', 'sourceType', 'department', 'id', 'createdAt']) {
    assert.throws(() => formatInboxItem({ ...item, [k]: secret }), (e) => !e.message.includes(secret) && e.message.includes(k));
  }
});

test('email must be a single address', () => {
  for (const e of ['a@x.example, b@y.example', 'a@x.example b@y.example', 'not an email']) {
    assert.throws(() => formatInboxItem({ ...item, email: e }), /email/);
  }
  const text = formatInboxItem(item).replace('email: dana@bluebird.example', 'email: a@x.example, b@y.example');
  assert.equal(parseInboxItem(text), null);
});
