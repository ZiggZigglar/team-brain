import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatIssueBody, parseIssueBody, issueTitle } from '../template/tools/lib/issue-body.mjs';

const fields = {
  branch: 'brain/2026-12-10/p1', proposalId: 'p1', department: 'sales', night: '2026-12-10',
  type: 'supersede', waits: true, note: 'departments/sales/pricing.md',
  target: '- 2026-11-01 (Marco Diaz, via MCP): Dry van rate is 2.10 dollars per mile.',
  line: '- 2026-12-09 (Dana Reyes, via MCP): Dry van rate is 2.40 dollars per mile.',
  reason: 'Newer rate from a person in Sales.', conflict: true, unsure: false,
};

test('format then parse gives back the machine fields', () => {
  const body = formatIssueBody(fields);
  const back = parseIssueBody(body);
  assert.deepEqual(back, {
    branch: fields.branch, proposalId: 'p1', department: 'sales', night: '2026-12-10', type: 'supersede',
    waits: true, note: fields.note, conflict: true, unsure: false, target: fields.target, line: fields.line,
  });
});

test('the body has a plain-language summary with old line, new line, reason and flags', () => {
  const body = formatIssueBody(fields);
  assert.match(body, /<!-- team-brain/);
  assert.match(body, /Old line/);
  assert.match(body, /New line/);
  assert.match(body, /Newer rate from a person in Sales\./);
  assert.match(body, /conflict/i);
  assert.match(body, /waits for the champion/i);
});

test('questions have no branch; FYI changes say they are already merged', () => {
  const q = parseIssueBody(formatIssueBody({ ...fields, type: 'question', branch: '', waits: false }));
  assert.equal(q.branch, null);
  assert.equal(q.type, 'question');
  const fyi = formatIssueBody({ ...fields, waits: false, conflict: false });
  assert.match(fyi, /already merged/i);
});

test('stale info is shown for a stale-marked line', () => {
  const body = formatIssueBody({ ...fields, type: 'stale', line: undefined, target: '- 2026-07-01 (Ana Lee, via Forms): Old fact.' });
  assert.match(body, /stale/i);
  assert.equal(parseIssueBody(body).line, null);
});

test('parse returns null without the machine block and rejects comment breakers', () => {
  assert.equal(parseIssueBody('just text'), null);
  assert.throws(() => formatIssueBody({ ...fields, reason: 'bad --> here' }), /comment/);
});

test('titles name the department, type and note only', () => {
  assert.equal(issueTitle({ department: 'sales', type: 'supersede', note: 'departments/sales/pricing.md' }), '[sales] Update a fact in pricing.md');
  assert.equal(issueTitle({ department: 'sales', type: 'add', note: 'departments/sales/a/b.md' }), '[sales] Add a fact to a/b.md');
  assert.equal(issueTitle({ department: 'sales', type: 'question', note: 'departments/sales/pricing.md' }), '[sales] Question about pricing.md');
  assert.equal(issueTitle({ department: 'company', type: 'stale', note: 'company/holidays.md' }), '[company] Mark a fact stale in holidays.md');
});

test('model-written text is shown as inline code: no links, images or mentions render', () => {
  const body = formatIssueBody({ ...fields, reason: 'Ask @marco, see ![x](https://evil.example/a.png) and [y](https://evil.example) `ok`' });
  const summary = body.split('-->')[1];
  const why = summary.split('\n').find((l) => l.startsWith('**Why:**'));
  assert.match(why, /^\*\*Why:\*\* `[^`]*`$/);
  assert.ok(why.includes("'ok'"), 'backticks in the text cannot close the code span');
  for (const l of summary.split('\n').filter((x) => x.startsWith('> ') || x.startsWith('**Why'))) {
    assert.ok(!/(^|[^`])!?\[[^\]]*\]\(/.test(l.replace(/`[^`]*`/g, '')), `nothing renders outside code: ${l}`);
  }
  assert.match(summary, /> `- 2026-12-09 \(Dana Reyes, via MCP\): Dry van rate is 2\.40 dollars per mile\.`/);
});
