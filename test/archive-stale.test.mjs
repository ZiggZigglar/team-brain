import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { archiveStruck } from '../template/tools/archive.mjs';
import { markStaleContent, markStaleRepo } from '../template/tools/stale.mjs';
import { addDays } from '../template/tools/lib/dates.mjs';
import { parseNote } from '../template/tools/lib/notes.mjs';
import { tmp, put, get, fm } from './helpers.mjs';

const TODAY = '2027-03-01';
const struck = (sup) => `- ~~2026-10-01 (Jane Doe, via MCP): Old fact ${sup}.~~ (superseded ${sup} by editor: replaced)`;

test('archive moves struck lines at 31 days, keeps them at 30', () => {
  const r = tmp();
  const old31 = struck(addDays(TODAY, -31)), edge30 = struck(addDays(TODAY, -30));
  const live = '- 2026-12-01 (Jane Doe, via MCP): Live fact.';
  put(r, 'departments/ops/dock.md', `${fm()}# Dock\n\n${live}\n${old31}\n${edge30}\nSome prose.\n`);
  const res = archiveStruck(r, TODAY);
  assert.equal(res.moved, 1);
  assert.deepEqual(res.files, ['departments/ops/archive/dock.md']);
  assert.equal(get(r, 'departments/ops/dock.md'), `${fm()}# Dock\n\n${live}\n${edge30}\nSome prose.\n`);
  const arch = get(r, 'departments/ops/archive/dock.md');
  const n = parseNote(arch);
  assert.equal(n.hasFrontMatter, true);
  assert.equal(n.meta.status, 'archived');
  assert.ok(n.meta.description.length >= 20);
  assert.equal(n.body.trim().split('\n').pop(), old31);
});

test('archive appends to an existing archive file and is a no-op when nothing is due', () => {
  const r = tmp();
  const a = struck('2026-12-01'), b = struck('2026-12-02');
  put(r, 'departments/ops/dock.md', `${fm()}${a}\n`);
  put(r, 'departments/ops/archive/dock.md', `${fm({ status: 'archived' })}${b}\n`);
  archiveStruck(r, TODAY);
  assert.equal(get(r, 'departments/ops/archive/dock.md'), `${fm({ status: 'archived' })}${b}\n${a}\n`);
  assert.equal(archiveStruck(r, TODAY).moved, 0);
  assert.equal(get(r, 'departments/ops/dock.md'), fm());
});

test('archive leaves untouched notes byte-identical and never creates empty archives', () => {
  const r = tmp();
  const text = `${fm()}- 2026-12-01 (Jane Doe, via MCP): Live.\r\n${struck('2027-02-20')}\n`;
  put(r, 'departments/ops/dock.md', text);
  assert.equal(archiveStruck(r, TODAY).moved, 0);
  assert.equal(get(r, 'departments/ops/dock.md'), text);
  assert.equal(existsSync(join(r, 'departments/ops/archive/dock.md')), false);
});

test('archive honors config threshold', () => {
  const r = tmp();
  put(r, '.team-brain/config.json', JSON.stringify({ thresholds: { archiveStruckDays: 5 } }));
  put(r, 'departments/ops/dock.md', `${fm()}${struck(addDays(TODAY, -6))}\n`);
  assert.equal(archiveStruck(r, TODAY).moved, 1);
});

test('stale marks at 91 days, not at 90, and reports counts', () => {
  const l = (d) => `- ${d} (Jane Doe, via MCP): Fact.`;
  const body = `# T\n${l(addDays(TODAY, -90))}\n${l(addDays(TODAY, -91))}\n`;
  const res = markStaleContent(body, TODAY);
  assert.equal(res.marked, 1);
  assert.equal(res.cleared, 0);
  assert.equal(res.content, `# T\n${l(addDays(TODAY, -90))}\n${l(addDays(TODAY, -91))} [stale]\n`);
});

test('stale is idempotent, clears when reconfirmed, ignores struck lines', () => {
  const s = '- 2026-01-01 (Jane Doe, via MCP): Fact. [stale]';
  assert.equal(markStaleContent(`${s}\n`, TODAY).marked, 0);
  assert.equal(markStaleContent(`${s}\n`, TODAY).content, `${s}\n`);
  const re = '- 2026-01-01 (Jane Doe, via MCP): Fact. (reconfirmed 2027-02-20) [stale]';
  const res = markStaleContent(`${re}\n`, TODAY);
  assert.equal(res.cleared, 1);
  assert.equal(res.content, '- 2026-01-01 (Jane Doe, via MCP): Fact. (reconfirmed 2027-02-20)\n');
  const st = struck('2026-01-01');
  assert.equal(markStaleContent(`${st}\n`, TODAY).content, `${st}\n`);
  // reconfirmed 90 days ago is not stale; 91 is
  assert.equal(markStaleContent(`- 2025-01-01 (A B, via MCP): x (reconfirmed ${addDays(TODAY, -90)})\n`, TODAY).marked, 0);
  assert.equal(markStaleContent(`- 2025-01-01 (A B, via MCP): x (reconfirmed ${addDays(TODAY, -91)})\n`, TODAY).marked, 1);
});

test('stale preserves CRLF endings and non-fact text', () => {
  const c = '# T\r\n- 2026-01-01 (Jane Doe, via MCP): Fact.\r\nprose\r\n';
  assert.equal(markStaleContent(c, TODAY).content, '# T\r\n- 2026-01-01 (Jane Doe, via MCP): Fact. [stale]\r\nprose\r\n');
});

test('markStaleRepo walks notes and writes only changed files', () => {
  const r = tmp();
  put(r, 'departments/ops/a.md', `${fm()}- 2026-01-01 (Jane Doe, via MCP): Old.\n`);
  put(r, 'departments/ops/b.md', `${fm()}- 2027-02-01 (Jane Doe, via MCP): New.\n`);
  const res = markStaleRepo(r, TODAY);
  assert.equal(res.marked, 1);
  assert.deepEqual(res.files, ['departments/ops/a.md']);
  assert.equal(markStaleRepo(r, TODAY).marked, 0);
});

test('stale run skips hand-edited lines it cannot parse instead of crashing', () => {
  const bad = '- 2026-01-01 (A, via B, via MCP): odd author';
  const good = '- 2026-01-01 (Jane Doe, via MCP): Fact.';
  const res = markStaleContent(`${bad}\n${good}\n`, TODAY);
  assert.equal(res.marked, 1);
  assert.equal(res.content, `${bad}\n${good} [stale]\n`);
});
