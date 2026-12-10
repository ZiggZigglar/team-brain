import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const T = join(dirname(fileURLToPath(import.meta.url)), '..', 'template');
const read = (f) => readFileSync(join(T, '.github/workflows', f), 'utf8');
const code = (t) => t.split('\n').filter((l) => !l.trimStart().startsWith('#')).join('\n');
const runBlocks = (text) => [...text.matchAll(/^ {8}run: \|\n((?: {10}.*\n|\n)+)/gm)].map((m) => m[1]);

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

for (const file of ['sharepoint.yml', 'digest.yml']) {
  test(`${file}: simple YAML, read-only token, safe checkout, gate first, no expressions in scripts`, () => {
    const text = read(file);
    assert.ok(!text.includes('\t'));
    for (const [i, line] of text.split('\n').entries()) {
      if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
      assert.equal((line.length - line.trimStart().length) % 2, 0, `line ${i + 1} odd indentation`);
    }
    assert.match(text, /^name: /m);
    // The digest commits and pushes only its weekly marker (.editor/digests/<day>.json).
    if (file === 'digest.yml') assert.match(text, /^ {2}contents: write$/m);
    else { assert.match(text, /^ {2}contents: read$/m); assert.ok(!/contents: write/.test(text)); }
    assert.ok(!/id-token/.test(text));
    assert.match(text, /persist-credentials: false/);
    assert.match(text, /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/);
    // The digest reads git history; the SharePoint publish only needs the files.
    if (file === 'digest.yml') assert.match(text, /fetch-depth: 0/);
    else assert.ok(!/fetch-depth/.test(text));
    assert.match(text, /^ {2}workflow_dispatch:/m);
    assert.match(text, /cancel-in-progress: false/);
    assert.ok(!/^ {4}env:/m.test(text), 'no job-level env: secrets are step-scoped');
    for (const block of runBlocks(text)) assert.ok(!block.includes('${{'), `expression inside a run block:\n${block}`);
    const s = steps(text);
    assert.match(s[0].body, /actions\/checkout@v\d+/);
    assert.match(s[1].body, /actions\/setup-node@v\d+/);
    assert.match(s[2].body, /id: gate/);
    for (const step of s.slice(3)) assert.match(step.body, /if: .*steps\.gate\.outputs\.run == 'true'/, step.name);
    if (file === 'sharepoint.yml') assert.ok(!/git push|git commit/.test(text));
  });
}

test('sharepoint.yml: runs after the editor, gated by config, secrets only in the publish step', () => {
  const text = read('sharepoint.yml');
  assert.match(text, /^on:\n {2}schedule:\n {4}- cron: '\d+ \d+ \* \* \*' # TEAM-BRAIN:CRON-SHAREPOINT\n {2}workflow_dispatch:/m);
  assert.equal(text.split('# TEAM-BRAIN:CRON-SHAREPOINT').length - 1, 2, 'documented once, in place once');
  const s = steps(text);
  assert.match(s[2].body, /node tools\/sharepoint\.mjs gate --event "\$EVENT"/);
  assert.match(s[2].body, /EVENT: \$\{\{ github\.event_name \}\}/);
  const pub = s.find((x) => /node tools\/sharepoint\.mjs\n|node tools\/sharepoint\.mjs$/m.test(x.body));
  assert.ok(pub, 'publish step');
  for (const k of ['SP_TENANT_ID', 'SP_CLIENT_ID', 'SP_CLIENT_SECRET']) assert.match(pub.body, new RegExp(`${k}: \\$\\{\\{ secrets\\.${k} \\}\\}`));
  assert.equal((code(text).match(/secrets\./g) ?? []).length, 3, 'only the three Graph secrets');
  assert.match(text, /^ {2}group: team-brain-sharepoint$/m);
});

test('digest.yml: Monday 8 AM gate, read-only token for gh, Teams secret only in the post step', () => {
  const text = read('digest.yml');
  assert.match(text, /^on:\n {2}schedule:\n {4}- cron: '\d+ \d+ \* \* 1' # TEAM-BRAIN:CRON-DIGEST\n {2}workflow_dispatch:/m);
  assert.equal(text.split('# TEAM-BRAIN:CRON-DIGEST').length - 1, 2);
  assert.match(text, /^ {2}issues: read$/m);
  const s = steps(text);
  assert.match(s[2].body, /node tools\/digest\.mjs gate --event "\$EVENT"/);
  const post = s.find((x) => /node tools\/digest\.mjs( --mark)?$/m.test(x.body));
  assert.ok(post, 'digest step');
  assert.match(post.body, /GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
  assert.match(post.body, /TEAMS_WEBHOOK_URL: \$\{\{ secrets\.TEAMS_WEBHOOK_URL \}\}/);
  assert.equal((code(text).match(/secrets\.TEAMS_WEBHOOK_URL/g) ?? []).length, 1);
});

test('digest.yml: marks the week and pushes only the marker, so a second cron skips', () => {
  const text = read('digest.yml');
  const s = steps(text);
  const post = s.find((x) => /node tools\/digest\.mjs --mark/.test(x.body));
  assert.ok(post, 'the digest step writes the marker');
  const push = s.find((x) => /git push/.test(x.body));
  assert.ok(push && s.indexOf(push) > s.indexOf(post), 'a push step after the digest');
  assert.match(push.body, /GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
  assert.match(push.body, /git pull --rebase/);
  assert.ok(!/TEAMS/.test(push.body));
});

test('nightly-editor.yml: a Teams notice step after the push, skipping cleanly, secret in that step only', () => {
  const text = readFileSync(join(T, '.github/workflows/nightly-editor.yml'), 'utf8');
  const s = steps(text);
  const i = s.findIndex((x) => /tools\/notify\.mjs/.test(x.body));
  assert.ok(i > 0, 'notify step exists');
  const n = s[i];
  assert.match(n.body, /if: steps\.gate\.outputs\.run == 'true' && !cancelled\(\) && steps\.push\.outcome == 'success'/);
  assert.match(n.body, /TEAMS_WEBHOOK_URL: \$\{\{ secrets\.TEAMS_WEBHOOK_URL \}\}/);
  assert.match(n.body, /GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
  assert.match(n.body, /continue-on-error: true/);
  assert.match(n.body, /NIGHT: \$\{\{ steps\.cfg\.outputs\.night \}\}/);
  assert.match(n.body, /node tools\/notify\.mjs --night "\$NIGHT"/);
  assert.equal((code(text).match(/secrets\.TEAMS_WEBHOOK_URL/g) ?? []).length, 1, 'the secret is in exactly one step');
  const pushIdx = s.findIndex((x) => /nightly\.mjs push/.test(x.body));
  assert.ok(pushIdx >= 0 && pushIdx < i, 'after the push');
  assert.ok(i < s.length - 1, 'before the final failure step');
  for (const block of runBlocks(n.body.replace(/^/gm, ''))) assert.ok(!block.includes('${{'));
  const claude = s.find((x) => x.body.includes('claude-code-action'));
  assert.ok(!/TEAMS/.test(claude.body));
});
