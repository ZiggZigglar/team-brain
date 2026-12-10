import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseNote, formatNote } from '../template/tools/lib/notes.mjs';

test('parse and format a note with labels', () => {
  const text = '---\nstatus: active\nupdated: 2026-12-10\ndescription: Dock hours: and rules\nowner: Jane Doe\n---\n# Dock\n\nbody\n';
  const n = parseNote(text);
  assert.equal(n.hasFrontMatter, true);
  assert.deepEqual(n.meta, { status: 'active', updated: '2026-12-10', description: 'Dock hours: and rules', owner: 'Jane Doe' });
  assert.equal(n.body, '# Dock\n\nbody\n');
  assert.equal(formatNote(n), text);
});

test('no front matter', () => {
  const n = parseNote('# Just a heading\n');
  assert.equal(n.hasFrontMatter, false);
  assert.equal(n.body, '# Just a heading\n');
  assert.equal(parseNote('---\nstatus: x\nno close').hasFrontMatter, false);
});

test('formatNote orders labels and skips empty ones', () => {
  assert.equal(formatNote({ meta: { description: 'd', zed: '1', status: 's', owner: '', updated: 'u' }, body: 'b' }),
    '---\nstatus: s\nupdated: u\ndescription: d\nzed: 1\n---\nb');
});
