import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, HELP_TEXT } from '../lib/args.mjs';

test('no args gives defaults', () => {
  assert.deepEqual(parseArgs([]), { answers: null, dryRun: false, help: false, push: false, rest: [] });
});

test('--answers takes a value (space and = forms)', () => {
  assert.equal(parseArgs(['--answers', 'a.json']).answers, 'a.json');
  assert.equal(parseArgs(['--answers=b.json']).answers, 'b.json');
});

test('--dry-run and --help flags', () => {
  const r = parseArgs(['--dry-run', '--help']);
  assert.equal(r.dryRun, true);
  assert.equal(r.help, true);
  assert.equal(parseArgs(['-h']).help, true);
});

test('positionals are kept in rest', () => {
  assert.deepEqual(parseArgs(['sales', '--dry-run', 'extra']).rest, ['sales', 'extra']);
});

test('missing value and unknown flags throw readable errors', () => {
  assert.throws(() => parseArgs(['--answers']), /--answers needs a file/);
  assert.throws(() => parseArgs(['--answers', '--dry-run']), /--answers needs a file/);
  assert.throws(() => parseArgs(['--bogus']), /Unknown option: --bogus/);
});

test('help text mentions every option', () => {
  for (const f of ['--answers', '--dry-run', '--help']) assert.ok(HELP_TEXT.includes(f));
});

test('--push flag', () => {
  assert.equal(parseArgs(['--push']).push, true);
  assert.equal(parseArgs([]).push, false);
});
