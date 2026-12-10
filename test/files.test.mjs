import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeIfChanged } from '../lib/files.mjs';

test('writeIfChanged creates, skips identical, rewrites changed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-'));
  const f = join(dir, 'deep', 'er', 'x.txt');
  assert.equal(writeIfChanged(f, 'one'), true);
  assert.equal(readFileSync(f, 'utf8'), 'one');
  const m1 = statSync(f).mtimeMs;
  assert.equal(writeIfChanged(f, 'one'), false);
  assert.equal(statSync(f).mtimeMs, m1);
  assert.equal(writeIfChanged(f, 'two'), true);
  assert.equal(readFileSync(f, 'utf8'), 'two');
});

test('writeIfChanged leaves no temp files behind', async () => {
  const { readdirSync } = await import('node:fs');
  const dir = mkdtempSync(join(tmpdir(), 'tb-'));
  writeIfChanged(join(dir, 'a.txt'), 'x');
  assert.deepEqual(readdirSync(dir), ['a.txt']);
});
