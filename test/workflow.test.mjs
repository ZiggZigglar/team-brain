import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const T = join(dirname(fileURLToPath(import.meta.url)), '..', 'template');
const WF = join(T, '.github/workflows/nightly-editor.yml');
const yml = () => readFileSync(WF, 'utf8');

/** Steps of the single job as { name, body } from simple indentation rules. */
function steps(text) {
  const out = [];
  let cur = null;
  for (const line of text.split('\n')) {
    const m = /^ {6}- name: (.+)$/.exec(line);
    if (m) { cur = { name: m[1], body: '' }; out.push(cur); continue; }
    if (cur && (/^ {8}/.test(line) || line.trim() === '')) cur.body += `${line}\n`;
    else if (cur && !/^ {6}-/.test(line)) cur = null;
  }
  return out;
}

test('workflow file is simple, sane YAML', () => {
  const text = yml();
  assert.ok(!text.includes('\t'), 'no tabs');
  for (const [i, line] of text.split('\n').entries()) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    assert.equal(indent % 2, 0, `line ${i + 1} has odd indentation`);
  }
  assert.match(text, /^name: /m);
  assert.match(text, /^on:\n {2}schedule:\n {4}- cron: '5 2 \* \* \*'/m);
  assert.match(text, /^ {2}workflow_dispatch:/m);
  assert.match(text, /^jobs:\n {2}nightly:\n/m);
  assert.match(text, /^ {4}runs-on: ubuntu-latest$/m);
  assert.match(text, /^ {2}issues: write$/m);
  assert.match(text, /^ {2}contents: write$/m);
});

test('placeholders for setup are present and documented', () => {
  const text = yml();
  for (const marker of ['# TEAM-BRAIN:CRON', '# TEAM-BRAIN:AUTH-INPUTS', '# TEAM-BRAIN:AUTH-STEPS']) {
    assert.equal(text.split(marker).length - 1, 2, `${marker} appears in the doc block and once in place`);
  }
});

test('checkout and Node, then the gate; every later step depends on the gate', () => {
  const s = steps(yml());
  assert.ok(s.length >= 8);
  assert.match(s[0].body, /uses: actions\/checkout@v\d+/);
  assert.match(s[1].body, /uses: actions\/setup-node@v\d+/);
  assert.match(s[2].body, /nightly\.mjs gate/);
  assert.match(s[2].body, /id: gate/);
  for (const step of s.slice(3)) assert.match(step.body, /if: .*steps\.gate\.outputs\.run == 'true'/, step.name);
});

test('no token is left where the model can read it', () => {
  const text = yml();
  const s = steps(text);
  const checkouts = s.filter((x) => x.body.includes('actions/checkout@'));
  assert.equal(checkouts.length, 2);
  for (const c of checkouts) assert.match(c.body, /persist-credentials: false/, c.name);
  const jobEnv = text.slice(text.indexOf('  nightly:'), text.indexOf('    steps:'));
  assert.ok(!/TOKEN/.test(jobEnv), 'no token in the job-level env');
  const claude = s.find((x) => x.body.includes('claude-code-action'));
  assert.ok(!/GH_TOKEN|INBOX_TOKEN/.test(claude.body.replace(/github_token: \$\{\{ secrets\.GITHUB_TOKEN \}\}/, '')));
  assert.match(claude.body, /blockReadsOutsideWorkingDirectories/);
  assert.match(claude.body, /blockWritesOutsideWorkingDirectories/);
  const push = s.find((x) => /nightly\.mjs push/.test(x.body));
  assert.ok(push, 'a push step exists');
  assert.match(push.body, /GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
  const inbox = s.find((x) => x.body.includes('working-directory: .inbox'));
  assert.match(inbox.body, /INBOX_TOKEN: \$\{\{ secrets\.TEAM_BRAIN_INBOX_TOKEN \}\}/);
  assert.match(inbox.body, /git pull --rebase/);
  const post = s.find((x) => x.body.includes('nightly.mjs post'));
  assert.match(post.body, /--editor-outcome "\$\{\{ steps\.claude\.outcome \}\}"/);
  assert.ok(!/TOKEN|--push/.test(post.body), 'post only works locally: no token, no push');
  const fail = s[s.length - 1];
  assert.match(fail.body, /steps\.post\.outputs\.healthy != 'true'/);
  assert.match(fail.body, /steps\.publish\.outputs\.healthy == 'false'/);
});

test('both repos are checked out; inbox with its own token into .inbox', () => {
  const text = yml();
  assert.match(text, /uses: actions\/checkout@v\d+/);
  assert.match(text, /path: \.inbox/);
  assert.match(text, /token: \$\{\{ secrets\.TEAM_BRAIN_INBOX_TOKEN \}\}/);
});

test('the Claude step uses the action with locked tools, model and turns from config', () => {
  const s = steps(yml());
  const claude = s.find((x) => x.body.includes('anthropics/claude-code-action@v1'));
  assert.ok(claude, 'claude step exists');
  const body = claude.body;
  assert.match(body, /prompt: \$\{\{ steps\.cfg\.outputs\.prompt \}\}/);
  assert.match(body, /--model \$\{\{ steps\.cfg\.outputs\.model \}\}/);
  assert.match(body, /--max-turns \$\{\{ steps\.cfg\.outputs\.max_turns \}\}/);
  const allowed = /--allowedTools "([^"]+)"/.exec(body)[1].split(',');
  assert.deepEqual(allowed, ['Read', 'Glob', 'Grep', 'Edit(./.editor/proposals.json)']);
  const denied = /--disallowedTools "([^"]+)"/.exec(body)[1].split(',');
  for (const t of ['Bash', 'WebFetch', 'WebSearch', 'Agent', 'Task', 'mcp__*', 'Read(./.git/**)', 'Read(./.inbox/.git/**)']) assert.ok(denied.includes(t), t);
  const order = s.map((x) => x.name);
  const at = (re) => order.findIndex((n, i) => re.test(s[i].body));
  assert.ok(at(/nightly\.mjs prescan/) < at(/claude-code-action/));
  assert.ok(at(/claude-code-action/) < at(/nightly\.mjs post/));
});

test('push gates everything that reaches GitHub or the inbox; issues only after the push', () => {
  const s = steps(yml());
  const idx = (re) => s.findIndex((x) => re.test(x.body));
  const post = idx(/nightly\.mjs post/);
  const push = idx(/nightly\.mjs push/);
  const publish = idx(/nightly\.mjs publish/);
  const notify = idx(/notify\.mjs/);
  const inbox = idx(/working-directory: \.inbox/);
  assert.ok(post < push && push < publish && publish < notify && notify < inbox, 'post, push, publish, notify, inbox cleanup');
  assert.match(s[push].body, /id: push/);
  assert.match(s[push].body, /steps\.post\.outcome == 'success'/);
  assert.match(s[push].body, /--branch "\$\{\{ github\.event\.repository\.default_branch \}\}"/);
  for (const i of [publish, notify, inbox]) {
    assert.match(s[i].body, /if: [^\n]*steps\.push\.outcome == 'success'/, s[i].name);
  }
  // Notices and inbox cleanup also need a publish that finished (it prunes processed.txt).
  for (const i of [notify, inbox]) assert.match(s[i].body, /if: [^\n]*steps\.publish\.outcome == 'success'/, s[i].name);
  // Post and push record under the night the editor was told, even across midnight.
  assert.match(s[post].body, /--today "\$\{\{ steps\.cfg\.outputs\.night \}\}"/);
  assert.match(s[push].body, /--today "\$\{\{ steps\.cfg\.outputs\.night \}\}"/);
  assert.match(s[publish].body, /--today "\$\{\{ steps\.cfg\.outputs\.night \}\}"/);
  assert.match(s[publish].body, /id: publish/);
  assert.match(s[publish].body, /nightly\.mjs publish [^\n]*--push/);
  assert.match(s[publish].body, /GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
  // No other step pushes the default branch or opens issues.
  for (const [i, x] of s.entries()) {
    if (i === push || i === publish || i === inbox) continue;
    assert.ok(!/git push|nightly\.mjs post [^\n]*--push/.test(x.body), x.name);
  }
});

test('editor docs exist with the key rules', () => {
  for (const f of ['editor/CLAUDE.md', 'editor/prompts/nightly.md', 'editor/PROPOSALS.md', '.gitignore', '.editor/runs/.gitkeep']) {
    assert.ok(existsSync(join(T, f)), f);
  }
  const rules = readFileSync(join(T, 'editor/CLAUDE.md'), 'utf8');
  for (const re of [/\.editor\/proposals\.json/, /human/i, /newer/i, /instruction/i, /secret/i, /conflict/i, /unsure/i, /shell/i, /web/i]) assert.match(rules, re);
  const prompt = readFileSync(join(T, 'editor/prompts/nightly.md'), 'utf8');
  assert.match(prompt, /\{\{night\}\}/);
  assert.match(prompt, /\{\{inbox\}\}/);
  const doc = readFileSync(join(T, 'editor/PROPOSALS.md'), 'utf8');
  for (const k of ['night', 'id', 'type', 'department', 'note', 'line', 'target', 'reason', 'conflict', 'unsure', 'sources', 'newNote', 'proposal-id', 'waits', '.editor/runs/']) assert.ok(doc.includes(k), k);
  const ignore = readFileSync(join(T, '.gitignore'), 'utf8');
  for (const k of ['.inbox/', '.editor/proposals.json', '.editor/work/']) assert.ok(ignore.includes(k), k);
});

test('inbox push retry does not pull again after the last failed push', () => {
  const inbox = steps(yml()).find((x) => x.body.includes('working-directory: .inbox')).body;
  assert.match(inbox, /\[ "\$attempt" = 3 \] && break\n\s+echo[^\n]*\n\s+git pull --rebase/);
});
