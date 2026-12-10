import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkTrees } from '../template/tools/guard.mjs';
import { listNoteFiles } from '../template/tools/lib/notes.mjs';
import { lintRepo } from '../template/tools/lint.mjs';
import { tmp, put, fm } from './helpers.mjs';

const T = join(dirname(fileURLToPath(import.meta.url)), '..', 'template');
const read = (f) => readFileSync(join(T, '.github/workflows', f), 'utf8');

/** The text of every `run: |` block. */
const runBlocks = (text) => [...text.matchAll(/^ {8}run: \|\n((?: {10}.*\n|\n)+)/gm)].map((m) => m[1]);

for (const file of ['approval.yml', 'sweep.yml', 'mail-approvals.yml']) {
  test(`${file}: simple YAML, safe checkout, no event values pasted into scripts`, () => {
    const text = read(file);
    assert.ok(!text.includes('\t'));
    assert.match(text, /^name: /m);
    assert.match(text, /^ {2}contents: write$/m);
    assert.match(text, /^ {2}issues: write$/m);
    assert.ok(!/id-token/.test(text));
    assert.match(text, /persist-credentials: false/);
    assert.match(text, /group: team-brain-[a-z-]+[^\n]*\n {2}cancel-in-progress: false/);
    for (const block of runBlocks(text)) assert.ok(!block.includes('${{'), `expression inside a run block:\n${block}`);
    assert.match(text, /GIT_CONFIG_KEY_0="http\.https:\/\/github\.com\/\.extraheader"/);
    assert.ok(!/GITHUB_TOKEN.*\n.*persist/.test(text));
  });
}

test('approval.yml: runs on issue labeled, only for the three labels, passes sender through env', () => {
  const text = read('approval.yml');
  assert.match(text, /^on:\n {2}issues:\n {4}types: \[labeled\]$/m);
  assert.match(text, /if: github\.event\.label\.name == 'approved' \|\| github\.event\.label\.name == 'rejected' \|\| github\.event\.label\.name == 'undo'/);
  assert.match(text, /SENDER: \$\{\{ github\.event\.sender\.login \}\}/);
  assert.match(text, /node tools\/approval\.mjs --issue "\$ISSUE" --label "\$LABEL" --sender "\$SENDER" --push/);
  assert.match(text, /node tools\/revert\.mjs --issue "\$ISSUE" --sender "\$SENDER" --push/);
  assert.match(text, /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/);
  // the token is only in steps that need it, never in job-level env
  assert.ok(!/^ {4}env:/m.test(text));
});

test('approval.yml queues per issue; sweep has its own group (a shared group would drop queued runs)', () => {
  assert.match(read('approval.yml'), /group: team-brain-approval-\$\{\{ github\.event\.issue\.number \}\}\n/);
  assert.match(read('sweep.yml'), /group: team-brain-sweep\n/);
});

test('sweep.yml: daily cron plus manual runs', () => {
  const text = read('sweep.yml');
  assert.match(text, /^on:\n {2}schedule:\n {4}- cron: '\d+ \d+ \* \* \*'\n {2}workflow_dispatch:/m);
  assert.match(text, /node tools\/sweep\.mjs --push/);
});

test('guard: a log file that loses a line is a violation; appending is fine', () => {
  const log = '# Approval log 2026-12\n\n- 2026-12-01 (approval): #1 approved by Ana Lee: departments/finance/a.md\n- 2026-12-02 (approval): #2 approved by Ana Lee: departments/finance/a.md\n- 2026-12-03 (approval): #3 rejected by Ana Lee: departments/finance/a.md\n';
  const before = tmp(); const shrunk = tmp(); const grown = tmp();
  put(before, 'departments/finance/log/2026-12.md', log);
  put(shrunk, 'departments/finance/log/2026-12.md', log.split('\n').slice(0, 3).join('\n') + '\n');
  put(grown, 'departments/finance/log/2026-12.md', `${log}- 2026-12-04 (approval): #4 undone by Ana Lee: departments/finance/a.md\n`);
  const bad = checkTrees(before, shrunk);
  assert.equal(bad.ok, false);
  assert.ok(bad.violations.some((v) => v.type === 'shrunk' && v.file.endsWith('log/2026-12.md')));
  assert.equal(checkTrees(before, grown).ok, true);
});

test('log files are not notes (department and company) so lint ignores them', () => {
  const root = tmp();
  put(root, 'company/holidays.md', `${fm()}# Holidays\n`);
  put(root, 'company/log/2026-12.md', '# Approval log 2026-12\n');
  put(root, 'departments/sales/pricing.md', `${fm()}# Pricing\n`);
  put(root, 'departments/sales/log/2026-12.md', '# Approval log 2026-12\n');
  assert.deepEqual(listNoteFiles(root), ['company/holidays.md', 'departments/sales/pricing.md']);
  assert.deepEqual(lintRepo(root), []);
  assert.ok(readdirSync(join(root, 'company')).includes('log'));
});
