import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAnswers, writeAnswers, ANSWERS_FILE } from '../lib/config.mjs';
import { validateConfig, loadConfig } from '../lib/config.mjs';

const answers = {
  company: 'Bluebird Freight Co.',
  admin: { name: 'Jane Doe', email: 'jane@example.com' },
  auth: 'bedrock',
  mainRepo: 'bluebird/brain',
  inboxRepo: 'bluebird/brain-inbox',
  org: 'bluebird',
};

test('re-exports validator and loader', () => {
  assert.equal(typeof validateConfig, 'function');
  assert.equal(typeof loadConfig, 'function');
  assert.equal(ANSWERS_FILE, 'team-brain.config.json');
});

test('answers round trip', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-'));
  const file = join(dir, ANSWERS_FILE);
  const r = writeAnswers(file, answers);
  assert.equal(r.changed, true);
  const back = readAnswers(file);
  assert.equal(back.mainRepo, 'bluebird/brain');
  assert.equal(back.company, 'Bluebird Freight Co.');
  assert.equal(back.timezone, 'UTC');
  assert.equal(back.editor.model, 'claude-sonnet-5-5');
  // Defaults are applied on read but never written, so unanswered settings stay missing.
  const raw = readAnswers(file, { raw: true });
  assert.equal(raw.thresholds, undefined);
  assert.equal(writeAnswers(file, raw).changed, false);
});

test('readAnswers returns null when missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-'));
  assert.equal(readAnswers(join(dir, 'none.json')), null);
});

test('writeAnswers refuses invalid answers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-'));
  assert.throws(() => writeAnswers(join(dir, 'a.json'), { auth: 'x' }), /company/);
});

test('setup-only fields must be strings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-'));
  assert.throws(() => writeAnswers(join(dir, 'a.json'), { ...answers, mainRepo: 5 }), /mainRepo/);
});

test('readAnswers throws on bad JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-'));
  const file = join(dir, 'a.json');
  writeFileSync(file, '{oops');
  assert.throws(() => readAnswers(file), /not valid JSON/);
});

test('written file is pretty JSON with trailing newline', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-'));
  const file = join(dir, 'a.json');
  writeAnswers(file, answers);
  const text = readFileSync(file, 'utf8');
  assert.ok(text.endsWith('}\n'));
  assert.ok(text.includes('\n  "company"'));
});
