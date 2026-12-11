import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync, symlinkSync } from 'node:fs';
import { join, dirname, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmp, put, get } from './helpers.mjs';
import { installSetupGh } from './fake-gh-setup.mjs';
import { AUTH_SETTINGS_DEFAULTS, authPlan, requiredSecrets, LABELS } from '../lib/brain-setup.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SETUP = join(ROOT, 'scripts', 'setup.mjs');
const ADD_DEPT = join(ROOT, 'scripts', 'add-department.mjs');
const SECRET_VALUE = 'sk-test-VALUE-that-must-never-leak-123';

function world({ repos = [] } = {}) {
  const dir = tmp();
  const gh = installSetupGh(dir, { repos });
  const main = join(dir, 'work', 'brain');
  const inbox = join(dir, 'work', 'brain-inbox');
  const answers = {
    company: 'Bluebird Freight Co.',
    timezone: 'America/Chicago',
    admin: { name: 'Jane Doe', email: 'jane.doe@bluebird.example' },
    auth: 'anthropic-api-key',
    org: 'bluebird',
    mainRepo: 'bluebird/brain',
    inboxRepo: 'bluebird/brain-inbox',
    workdir: main,
    inboxWorkdir: inbox,
    departments: [
      { name: 'sales', title: 'Sales', champion: { name: 'Marco Diaz', email: 'marco.diaz@bluebird.example' } },
      { name: 'support', title: 'Support', champion: { name: 'Priya Shah', email: 'priya.shah@bluebird.example' } },
    ],
    approvals: { serviceAccount: '', admins: ['jane-doe'], botLogin: 'github-actions' },
  };
  const w = { dir, gh, main, inbox, answers };
  w.writeAnswers = (extra = {}) => { const f = join(dir, 'answers.json'); writeFileSync(f, JSON.stringify({ ...answers, ...extra }, null, 2)); return f; };
  w.run = (script, args, env = {}) => {
    const r = spawnSync(process.execPath, [script, ...args], { cwd: dir, env: { ...gh.env, ...env }, encoding: 'utf8' });
    return { status: r.status, out: r.stdout + r.stderr, stdout: r.stdout, stderr: r.stderr };
  };
  w.setup = (extra = {}, args = [], env = { ANTHROPIC_API_KEY: SECRET_VALUE, TEAM_BRAIN_INBOX_TOKEN: 'ghp_inbox_token_value_xyz' }) =>
    w.run(SETUP, ['--answers', w.writeAnswers(extra), ...args], env);
  return w;
}

function snapshot(root) {
  const out = {};
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      if (n === '.git') continue;
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p); else out[p] = readFileSync(p, 'utf8');
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}
const gitLog = (cwd) => spawnSync('git', ['log', '--oneline'], { cwd, encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean);

test('first run creates repos, labels, secrets and files; nothing is pushed', () => {
  const w = world();
  const r = w.setup();
  assert.equal(r.status, 0, r.out);
  const s = w.gh.state();
  assert.deepEqual(s.repos.sort(), ['bluebird/brain', 'bluebird/brain-inbox']);
  const created = s.calls.filter((c) => c[0] === 'repo' && c[1] === 'create');
  assert.equal(created.length, 2);
  for (const c of created) assert.ok(c.includes('--private'));
  assert.deepEqual([...s.labels['bluebird/brain']].sort(), [...LABELS.map((l) => l.name), 'dept:sales', 'dept:support'].sort());
  assert.deepEqual(s.secrets['bluebird/brain'].sort(), ['ANTHROPIC_API_KEY', 'TEAM_BRAIN_INBOX_TOKEN']);
  assert.equal(s.variables['bluebird/brain'].TEAM_BRAIN_INBOX_REPO, 'bluebird/brain-inbox');
  assert.equal(s.variables['bluebird/brain'].TEAM_BRAIN_MAIL, 'false', 'Teams mode: the email reply reader stays off');
  // values arrive only through stdin
  assert.equal(s.secretValues['bluebird/brain ANTHROPIC_API_KEY'], SECRET_VALUE);
  assert.ok(!JSON.stringify(s.calls).includes(SECRET_VALUE));
  // files
  assert.ok(existsSync(join(w.main, 'tools/lint.mjs')));
  assert.ok(existsSync(join(w.main, 'company/README.md')));
  assert.match(get(w.main, 'departments/sales/RULES.md'), /# Sales rules\n\nChampion: Marco Diaz/);
  assert.ok(existsSync(join(w.main, 'departments/support/log/.gitkeep')));
  assert.ok(!existsSync(join(w.main, 'department')));
  const cfg = JSON.parse(get(w.main, '.team-brain/config.json'));
  assert.equal(cfg.departments.length, 2);
  assert.match(cfg.departments[0].addedOn, /^\d{4}-\d{2}-\d{2}$/);
  for (const k of ['mainRepo', 'inboxRepo', 'org', 'workdir', 'inboxWorkdir']) assert.ok(!(k in cfg), k);
  assert.ok(existsSync(join(w.inbox, '.github/workflows/forms-intake.yml')));
  assert.ok(existsSync(join(w.inbox, 'forms-intake.mjs')));
  assert.ok(existsSync(join(w.dir, 'team-brain.config.json')));
  // local commits, push command printed
  assert.equal(gitLog(w.main).length, 1);
  assert.equal(gitLog(w.inbox).length, 1);
  assert.match(r.out, /git -C .* push -u origin HEAD/);
  assert.match(r.out, /Power Automate/);
});

test('rerun with the same answers makes no create calls and no file changes', () => {
  const w = world();
  assert.equal(w.setup().status, 0);
  const before = { main: snapshot(w.main), inbox: snapshot(w.inbox), answers: readFileSync(join(w.dir, 'team-brain.config.json'), 'utf8') };
  const logs = [gitLog(w.main), gitLog(w.inbox)];
  const mark = w.gh.mark();
  const r = w.setup();
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(w.gh.since(mark).filter(([c, s]) => ['create', 'clone', 'set'].includes(s) && c !== 'secret'), []);
  assert.deepEqual(w.gh.since(mark).filter(([c, s]) => c === 'secret' && s === 'set'), []);
  assert.deepEqual(snapshot(w.main), before.main);
  assert.deepEqual(snapshot(w.inbox), before.inbox);
  assert.deepEqual([gitLog(w.main), gitLog(w.inbox)], logs);
  assert.match(r.out, /already/);
});

test('company-edited notes are kept; tools and workflows are refreshed', () => {
  const w = world();
  w.setup();
  put(w.main, 'departments/sales/overview.md', 'EDITED BY SALES\n');
  put(w.main, 'departments/sales/RULES.md', 'MY RULES\n');
  put(w.main, 'company/README.md', 'COMPANY EDIT\n');
  put(w.main, 'departments/sales/log/2026-12-01.md', 'log\n');
  put(w.main, 'tools/lint.mjs', '// tampered\n');
  put(w.main, '.github/workflows/sweep.yml', '# tampered\n');
  const r = w.setup();
  assert.equal(r.status, 0, r.out);
  assert.equal(get(w.main, 'departments/sales/overview.md'), 'EDITED BY SALES\n');
  assert.equal(get(w.main, 'departments/sales/RULES.md'), 'MY RULES\n');
  assert.equal(get(w.main, 'company/README.md'), 'COMPANY EDIT\n');
  assert.equal(get(w.main, 'departments/sales/log/2026-12-01.md'), 'log\n');
  assert.equal(get(w.main, 'tools/lint.mjs'), readFileSync(join(ROOT, 'template/tools/lint.mjs'), 'utf8'));
  assert.equal(get(w.main, '.github/workflows/sweep.yml'), readFileSync(join(ROOT, 'template/.github/workflows/sweep.yml'), 'utf8'));
});

test('a rerun keeps each department addedOn from the repo config', () => {
  const w = world();
  w.setup();
  const cfgPath = join(w.main, '.team-brain/config.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  cfg.departments[0].addedOn = '2026-01-05';
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n');
  rmAnswers(w);
  w.setup();
  assert.equal(JSON.parse(get(w.main, '.team-brain/config.json')).departments[0].addedOn, '2026-01-05');
});
function rmAnswers(w) { spawnSync('rm', ['-f', join(w.dir, 'team-brain.config.json')]); }

test('workflow cron lines follow the company timezone (standard and daylight time)', () => {
  const w = world();
  w.setup();
  const nightly = get(w.main, '.github/workflows/nightly-editor.yml');
  assert.match(nightly, /- cron: '5 7 \* \* \*'/);
  assert.match(nightly, /- cron: '5 8 \* \* \*'/);
  assert.ok(!/^\s*- cron:.*TEAM-BRAIN/m.test(nightly));
  const sp = get(w.main, '.github/workflows/sharepoint.yml');
  assert.match(sp, /- cron: '35 8 \* \* \*'/);
  assert.match(sp, /- cron: '35 9 \* \* \*'/);
  const dg = get(w.main, '.github/workflows/digest.yml');
  assert.match(dg, /- cron: '5 13 \* \* 1'/);
  assert.match(dg, /- cron: '5 14 \* \* 1'/);
});

const MODES = {
  'anthropic-api-key': { secrets: ['ANTHROPIC_API_KEY'], inputs: ['anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}'], oidc: false },
  'claude-oauth-token': { secrets: ['CLAUDE_CODE_OAUTH_TOKEN'], inputs: ['claude_code_oauth_token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}'], oidc: false },
  bedrock: {
    secrets: ['AWS_ROLE_TO_ASSUME'], inputs: ['use_bedrock: "true"'], oidc: true,
    steps: ['aws-actions/configure-aws-credentials@v4', 'role-to-assume: ${{ secrets.AWS_ROLE_TO_ASSUME }}', 'aws-region: eu-west-1'],
    settings: { awsRegion: 'eu-west-1' },
  },
  vertex: {
    secrets: ['GCP_WORKLOAD_IDENTITY_PROVIDER', 'GCP_SERVICE_ACCOUNT'], inputs: ['use_vertex: "true"'], oidc: true,
    steps: ['google-github-actions/auth@v2', 'workload_identity_provider: ${{ secrets.GCP_WORKLOAD_IDENTITY_PROVIDER }}', 'service_account: ${{ secrets.GCP_SERVICE_ACCOUNT }}',
      'ANTHROPIC_VERTEX_PROJECT_ID=bluebird-ai', 'CLOUD_ML_REGION=us-east5'],
    settings: { gcpProject: 'bluebird-ai', gcpRegion: 'us-east5' },
  },
  foundry: {
    secrets: ['AZURE_CLIENT_ID', 'AZURE_TENANT_ID', 'AZURE_SUBSCRIPTION_ID'], inputs: ['use_foundry: "true"'], oidc: true,
    steps: ['azure/login@v2', 'client-id: ${{ secrets.AZURE_CLIENT_ID }}', 'tenant-id: ${{ secrets.AZURE_TENANT_ID }}', 'subscription-id: ${{ secrets.AZURE_SUBSCRIPTION_ID }}',
      'ANTHROPIC_FOUNDRY_BASE_URL=https://bluebird-ai.services.ai.azure.example'],
    settings: { foundryBaseUrl: 'https://bluebird-ai.services.ai.azure.example' },
  },
};

for (const [mode, spec] of Object.entries(MODES)) {
  test(`auth mode ${mode}: right secrets, inputs and steps`, () => {
    const w = world();
    const env = { TEAM_BRAIN_INBOX_TOKEN: 'inbox-token-value-9' };
    for (const s of spec.secrets) env[s] = `value-of-${s}`;
    const r = w.setup({ auth: mode, authSettings: spec.settings ?? {} }, [], env);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(w.gh.state().secrets['bluebird/brain'].sort(), [...spec.secrets, 'TEAM_BRAIN_INBOX_TOKEN'].sort());
    const wf = get(w.main, '.github/workflows/nightly-editor.yml');
    const live = wf.split('\n').filter((l) => !l.trimStart().startsWith('#')).join('\n');
    for (const x of spec.inputs) assert.ok(wf.includes(x), x);
    for (const x of spec.steps ?? []) assert.ok(wf.includes(x), x);
    assert.ok(!/^\s*# TEAM-BRAIN:AUTH-(STEPS|INPUTS)\s*$/m.test(wf));
    assert.equal(/^  id-token: write$/m.test(wf), spec.oidc, 'id-token only for OIDC modes');
    // only the chosen mode's inputs
    for (const [other, o] of Object.entries(MODES)) {
      if (other === mode) continue;
      for (const x of o.inputs) assert.ok(!live.includes(x), `${other} leaked into ${mode}`);
    }
    for (const v of Object.values(w.gh.state().secretValues)) assert.ok(!wf.includes(v));
  });
}

test('authPlan and requiredSecrets are consistent', () => {
  assert.deepEqual(requiredSecrets({ auth: 'bedrock', sharepoint: { enabled: true }, teamsWebhook: true }),
    ['AWS_ROLE_TO_ASSUME', 'TEAM_BRAIN_INBOX_TOKEN', 'TEAMS_WEBHOOK_URL', 'SP_TENANT_ID', 'SP_CLIENT_ID', 'SP_CLIENT_SECRET']);
  assert.equal(authPlan('anthropic-api-key', {}).oidc, false);
  assert.equal(AUTH_SETTINGS_DEFAULTS.awsRegion, 'us-east-1');
  assert.throws(() => authPlan('vertex', { gcpProject: 'bad project; rm -rf', gcpRegion: 'us-east5' }), /gcpProject/);
});

test('email notices add the MAIL_* secrets instead of the Teams webhook', () => {
  assert.deepEqual(requiredSecrets({ auth: 'anthropic-api-key', notices: { channel: 'email', mailbox: 'brain@bluebird.example' }, teamsWebhook: true }),
    ['ANTHROPIC_API_KEY', 'TEAM_BRAIN_INBOX_TOKEN', 'MAIL_TENANT_ID', 'MAIL_CLIENT_ID', 'MAIL_CLIENT_SECRET']);
  assert.deepEqual(requiredSecrets({ auth: 'anthropic-api-key', notices: { channel: 'teams' }, teamsWebhook: true }),
    ['ANTHROPIC_API_KEY', 'TEAM_BRAIN_INBOX_TOKEN', 'TEAMS_WEBHOOK_URL']);
});

test('email mode turns the reply reader on (TEAM_BRAIN_MAIL=true); back to Teams turns it off', () => {
  const w = world();
  const env = { ANTHROPIC_API_KEY: 'a', TEAM_BRAIN_INBOX_TOKEN: 'b', MAIL_TENANT_ID: 't', MAIL_CLIENT_ID: 'client-1234', MAIL_CLIENT_SECRET: 's' };
  let r = w.setup({ notices: { channel: 'email', mailbox: 'brain@bluebird.example' } }, [], env);
  assert.equal(r.status, 0, r.out);
  assert.equal(w.gh.state().variables['bluebird/brain'].TEAM_BRAIN_MAIL, 'true');
  // Next steps: the secrets were just set, so it says what is left (the mailbox limit), and
  // offers both ways to give Claude the MCP tools.
  assert.match(r.out, /limit the app to that one mailbox \(docs\/EMAIL\.md, step 3\)/);
  assert.doesNotMatch(r.out, /then set the MAIL_\* secrets/);
  assert.match(r.out, /mcp\/docs\/HOSTED-SERVER\.md\), or add the tools to your own MCP server \(mcp\/docs\/ADD-TO-YOUR-MCP-SERVER\.md\)/);
  r = w.setup({ notices: { channel: 'teams' } }, [], env);
  assert.equal(r.status, 0, r.out);
  assert.equal(w.gh.state().variables['bluebird/brain'].TEAM_BRAIN_MAIL, 'false');
});

test('sharepoint and Teams answers add their secrets', () => {
  const w = world();
  const env = { ANTHROPIC_API_KEY: 'a', TEAM_BRAIN_INBOX_TOKEN: 'b', TEAMS_WEBHOOK_URL: 'https://hooks.example/abc', SP_TENANT_ID: 't', SP_CLIENT_ID: 'c', SP_CLIENT_SECRET: 's' };
  const r = w.setup({ teamsWebhook: true, sharepoint: { enabled: true, siteId: 'site-1', driveId: 'drive-1' } }, [], env);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(w.gh.state().secrets['bluebird/brain'].sort(), ['ANTHROPIC_API_KEY', 'SP_CLIENT_ID', 'SP_CLIENT_SECRET', 'SP_TENANT_ID', 'TEAMS_WEBHOOK_URL', 'TEAM_BRAIN_INBOX_TOKEN']);
  assert.equal(JSON.parse(get(w.main, '.team-brain/config.json')).sharepoint.siteId, 'site-1');
});

test('a missing secret value is skipped with a reminder, not an error', () => {
  const w = world();
  const r = w.setup({}, [], {});
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(w.gh.state().secrets['bluebird/brain'] ?? [], []);
  assert.match(r.out, /ANTHROPIC_API_KEY.*not set/);
  assert.match(r.out, /gh secret set ANTHROPIC_API_KEY --repo bluebird\/brain/);
  // a later run with the values sets them
  const r2 = w.setup();
  assert.equal(r2.status, 0);
  assert.equal(w.gh.state().secrets['bluebird/brain'].length, 2);
});

test('secret values never appear in output or in any written file', () => {
  const w = world();
  const r = w.setup();
  assert.ok(!r.out.includes(SECRET_VALUE));
  assert.ok(!r.out.includes('ghp_inbox_token_value_xyz'));
  for (const root of [w.main, w.inbox]) for (const text of Object.values(snapshot(root))) {
    assert.ok(!text.includes(SECRET_VALUE) && !text.includes('ghp_inbox_token_value_xyz'));
  }
  assert.ok(!readFileSync(join(w.dir, 'team-brain.config.json'), 'utf8').includes(SECRET_VALUE));
  const log = spawnSync('git', ['log', '-p'], { cwd: w.main, encoding: 'utf8' }).stdout;
  assert.ok(!log.includes(SECRET_VALUE));
});

test('existing repos are not created again', () => {
  const w = world({ repos: ['bluebird/brain', 'bluebird/brain-inbox'] });
  const r = w.setup();
  assert.equal(r.status, 0, r.out);
  assert.equal(w.gh.calls().filter((c) => c[0] === 'repo' && c[1] === 'create').length, 0);
  assert.equal(w.gh.calls().filter((c) => c[0] === 'repo' && c[1] === 'clone').length, 2);
});

test('--dry-run prints every action and changes nothing', () => {
  const w = world();
  const r = w.setup({}, ['--dry-run']);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(w.gh.mutating(), []);
  assert.ok(!existsSync(w.main) && !existsSync(w.inbox));
  assert.ok(!existsSync(join(w.dir, 'team-brain.config.json')));
  for (const x of [/would create .*bluebird\/brain\b/, /would create .*brain-inbox/, /would create label pending-approval/, /would create label dept:sales/, /would set secret ANTHROPIC_API_KEY/, /would write/, /dry run/i]) {
    assert.match(r.out, x);
  }
  assert.ok(!r.out.includes(SECRET_VALUE));
});

test('--push pushes only to the given (local bare) remote', () => {
  const w = world();
  const bare = join(w.dir, 'origin.git');
  const bareInbox = join(w.dir, 'origin-inbox.git');
  for (const [b, wd] of [[bare, w.main], [bareInbox, w.inbox]]) {
    spawnSync('git', ['init', '-q', '--bare', b]);
    mkdirSync(wd, { recursive: true });
    spawnSync('git', ['init', '-q', wd]);
    spawnSync('git', ['remote', 'add', 'origin', b], { cwd: wd });
  }
  const r = w.setup({}, ['--push']);
  assert.equal(r.status, 0, r.out);
  const heads = spawnSync('git', ['for-each-ref', '--format=%(refname)'], { cwd: bare, encoding: 'utf8' }).stdout;
  assert.match(heads, /refs\/heads\//);
  // no gh clone because the working copy already existed
  assert.equal(w.gh.calls().filter((c) => c[0] === 'repo' && c[1] === 'clone').length, 0);
  // without --push the bare repo stays empty
  const w2 = world();
  const bare2 = join(w2.dir, 'o.git');
  spawnSync('git', ['init', '-q', '--bare', bare2]);
  mkdirSync(w2.main, { recursive: true });
  spawnSync('git', ['init', '-q', w2.main]);
  spawnSync('git', ['remote', 'add', 'origin', bare2], { cwd: w2.main });
  w2.setup();
  assert.equal(spawnSync('git', ['for-each-ref'], { cwd: bare2, encoding: 'utf8' }).stdout.trim(), '');
});

test('prerequisite failures give clear messages', () => {
  let w = world();
  w.gh.update((s) => { s.notLoggedIn = true; });
  let r = w.setup();
  assert.notEqual(r.status, 0);
  assert.match(r.out, /gh auth login/);
  assert.deepEqual(w.gh.mutating(), []);

  w = world();
  r = w.setup({ org: 'nosuchorg' });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /nosuchorg/);
  assert.match(r.out, /organization/i);

  // gh missing: a PATH with node and git only
  w = world();
  const bin = join(w.dir, 'nogh');
  mkdirSync(bin);
  symlinkSync(process.execPath, join(bin, 'node'));
  const gitPath = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  symlinkSync(gitPath, join(bin, 'git'));
  r = w.setup({}, [], { PATH: bin });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /GitHub CLI \(gh\) is not installed/);

  // dry run still checks
  w = world();
  w.gh.update((s) => { s.notLoggedIn = true; });
  r = w.setup({}, ['--dry-run']);
  assert.notEqual(r.status, 0);
});

test('Node version check', async () => {
  const { checkNodeVersion } = await import('../lib/brain-setup.mjs');
  assert.equal(checkNodeVersion('22.18.0'), null);
  assert.equal(checkNodeVersion('24.1.0'), null);
  assert.match(checkNodeVersion('22.17.9'), /22\.18/);
  assert.match(checkNodeVersion('20.11.0'), /22\.18/);
});

test('invalid answers are rejected before anything is created', () => {
  const w = world();
  const r = w.setup({ auth: 'carrier-pigeon' });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /auth must be one of/);
  assert.deepEqual(w.gh.mutating(), []);
});

test('--help prints usage', () => {
  const w = world();
  const r = w.run(SETUP, ['--help']);
  assert.equal(r.status, 0);
  assert.match(r.out, /--answers/);
  assert.match(r.out, /--push/);
});

// ---- add-department

test('add-department: adds folder, config entry, label and champion; rerun changes nothing', () => {
  const w = world();
  assert.equal(w.setup().status, 0);
  const f = join(w.dir, 'dept.json');
  writeFileSync(f, JSON.stringify({ name: 'finance', title: 'Finance', champion: { name: 'Ana Lee', email: 'ana.lee@bluebird.example' } }));
  const r = w.run(ADD_DEPT, ['--answers', f]);
  assert.equal(r.status, 0, r.out);
  const cfg = JSON.parse(get(w.main, '.team-brain/config.json'));
  const fin = cfg.departments.find((d) => d.name === 'finance');
  assert.equal(fin.champion.name, 'Ana Lee');
  assert.match(fin.addedOn, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(get(w.main, 'departments/finance/RULES.md'), /# Finance rules/);
  assert.ok(w.gh.state().labels['bluebird/brain'].includes('dept:finance'));
  assert.equal(gitLog(w.main).length, 2);
  assert.ok(JSON.parse(get(w.dir, 'team-brain.config.json')).departments.some((d) => d.name === 'finance'));
  const snap = snapshot(w.main);
  const mark = w.gh.mark();
  const r2 = w.run(ADD_DEPT, ['--answers', f]);
  assert.equal(r2.status, 0, r2.out);
  assert.deepEqual(snapshot(w.main), snap);
  assert.equal(gitLog(w.main).length, 2);
  assert.deepEqual(w.gh.since(mark).filter(([c, s]) => s === 'create'), []);
  assert.match(r2.out, /already/);
});

test('add-department: bad names, reserved names and a missing setup are refused', () => {
  const w = world();
  const f = join(w.dir, 'dept.json');
  writeFileSync(f, JSON.stringify({ name: 'finance', title: 'Finance', champion: { name: 'Ana Lee', email: 'ana.lee@bluebird.example' } }));
  let r = w.run(ADD_DEPT, ['--answers', f]);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /setup/);
  w.setup();
  for (const name of ['company', 'archive', 'log', 'Bad Name']) {
    writeFileSync(f, JSON.stringify({ name, title: 'X', champion: { name: 'Ana Lee', email: 'ana.lee@bluebird.example' } }));
    r = w.run(ADD_DEPT, ['--answers', f]);
    assert.notEqual(r.status, 0, name);
  }
});

test('add-department --dry-run changes nothing', () => {
  const w = world();
  w.setup();
  const f = join(w.dir, 'dept.json');
  writeFileSync(f, JSON.stringify({ name: 'finance', title: 'Finance', champion: { name: 'Ana Lee', email: 'ana.lee@bluebird.example' } }));
  const snap = snapshot(w.main);
  const mark = w.gh.mark();
  const r = w.run(ADD_DEPT, ['--answers', f, '--dry-run']);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(snapshot(w.main), snap);
  assert.deepEqual(w.gh.since(mark).filter(([c, s]) => s === 'create'), []);
  assert.match(r.out, /would/);
});

test('no em dashes in the setup scripts', () => {
  for (const f of ['scripts/setup.mjs', 'scripts/add-department.mjs', 'lib/brain-setup.mjs', 'test/setup.test.mjs', 'test/fake-gh-setup.mjs']) {
    assert.ok(!readFileSync(join(ROOT, f), 'utf8').includes(String.fromCharCode(0x2014)), f);
  }
});

// ---- fix round 1

test('vertex: credentials file is ignored by git and denied to the model', () => {
  const w = world();
  w.setup({ auth: 'vertex', authSettings: MODES.vertex.settings }, [], { GCP_WORKLOAD_IDENTITY_PROVIDER: 'p', GCP_SERVICE_ACCOUNT: 's', TEAM_BRAIN_INBOX_TOKEN: 'x' });
  assert.match(get(w.main, '.gitignore'), /^gha-creds-\*\.json$/m);
  const wf = get(w.main, '.github/workflows/nightly-editor.yml');
  assert.match(wf, /--disallowedTools "[^"]*Read\(\.\/gha-creds-\*\.json\)/);
  const st = spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: w.main, encoding: 'utf8' }).stdout;
  writeFileSync(join(w.main, 'gha-creds-abc.json'), '{}');
  assert.equal(spawnSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: w.main, encoding: 'utf8' }).stdout, st);
});

test('an existing .gitignore gains the new template lines without losing company lines', () => {
  const w = world();
  w.setup();
  put(w.main, '.gitignore', '.inbox/\nmy-own-line\n');
  w.setup();
  const g = get(w.main, '.gitignore');
  assert.match(g, /my-own-line/);
  assert.match(g, /gha-creds-\*\.json/);
  assert.match(g, /\.editor\/work\//);
});

test('setup -> add-department -> setup with the original answers keeps the department', () => {
  const w = world();
  w.setup();
  const f = join(w.dir, 'dept.json');
  writeFileSync(f, JSON.stringify({ name: 'finance', title: 'Finance', champion: { name: 'Ana Lee', email: 'ana.lee@bluebird.example' } }));
  assert.equal(w.run(ADD_DEPT, ['--answers', f]).status, 0);
  const r = w.setup();
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /finance/);
  assert.match(r.out, /kept/i);
  const cfg = JSON.parse(get(w.main, '.team-brain/config.json'));
  assert.deepEqual(cfg.departments.map((d) => d.name).sort(), ['finance', 'sales', 'support']);
  assert.ok(existsSync(join(w.main, 'departments/finance/RULES.md')));
  assert.ok(JSON.parse(get(w.dir, 'team-brain.config.json')).departments.some((d) => d.name === 'finance'));
});

test('an existing clone with a different origin is refused', () => {
  const w = world();
  mkdirSync(w.main, { recursive: true });
  spawnSync('git', ['init', '-q', w.main]);
  spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/someone-else/other.git'], { cwd: w.main });
  const r = w.setup();
  assert.notEqual(r.status, 0);
  assert.match(r.out, /someone-else\/other/);
  assert.match(r.out, /bluebird\/brain/);
  assert.deepEqual(w.gh.mutating().filter((c) => c[0] === 'label' || c[0] === 'secret'), []);
});

test('a personal account counts as an owner when it is the logged-in user', () => {
  const w = world();
  w.gh.update((s) => { s.user = 'jane-doe'; });
  let r = w.setup({ org: 'jane-doe', mainRepo: 'jane-doe/brain', inboxRepo: 'jane-doe/brain-inbox' });
  assert.equal(r.status, 0, r.out);
  const w2 = world();
  w2.gh.update((s) => { s.user = 'jane-doe'; });
  r = w2.setup({ org: 'someone-else' });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /someone-else/);
});

test('repo owner must match the org', () => {
  const w = world();
  const r = w.setup({ mainRepo: 'other-org/brain' });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /other-org/);
  assert.match(r.out, /bluebird/);
  assert.deepEqual(w.gh.mutating(), []);
});

test('existing secret with an env value is reported as not changed', () => {
  const w = world();
  w.setup();
  const r = w.setup();
  assert.match(r.out, /ANTHROPIC_API_KEY already set; not changed \(rotate with gh secret set ANTHROPIC_API_KEY\)/);
});

test('dry run lists the commit and the push command or push', () => {
  const w = world();
  let r = w.setup({}, ['--dry-run']);
  assert.match(r.out, /would commit .*brain\b/);
  assert.match(r.out, /would print the push command/);
  r = w.setup({}, ['--dry-run', '--push']);
  assert.match(r.out, /would push/);
});

test('setup output and the template say how the repo config and the answers relate', () => {
  const w = world();
  const r = w.setup();
  assert.match(r.out, /\.team-brain\/config\.json is written from your answers/);
  assert.match(r.out, /kept/);
  assert.match(get(w.main, 'CLAUDE.md'), /\.team-brain\/config\.json[^\n]*(setup answers|team-brain\.config\.json)/);
});

const handEdit = (w, fn) => {
  const cfgPath = join(w.main, '.team-brain/config.json');
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
  fn(cfg);
  writeFileSync(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`);
};

test('a hand-edited approvals.serviceAccount survives add-department and a setup rerun', () => {
  const w = world();
  w.setup();
  handEdit(w, (c) => { c.approvals.serviceAccount = 'bluebird-flow'; });
  const f = join(w.dir, 'dept.json');
  writeFileSync(f, JSON.stringify({ name: 'finance', title: 'Finance', champion: { name: 'Ana Lee', email: 'ana.lee@bluebird.example' } }));
  const add = w.run(ADD_DEPT, ['--answers', f]);
  assert.equal(add.status, 0, add.out);
  assert.match(add.out, /kept[^\n]*approvals\.serviceAccount/);
  assert.equal(JSON.parse(get(w.main, '.team-brain/config.json')).approvals.serviceAccount, 'bluebird-flow');
  // The given answers still have serviceAccount: '' (unanswered): the repo value is kept.
  const r = w.setup();
  assert.equal(r.status, 0, r.out);
  assert.equal(JSON.parse(get(w.main, '.team-brain/config.json')).approvals.serviceAccount, 'bluebird-flow');
  assert.equal(JSON.parse(get(w.dir, 'team-brain.config.json')).approvals.serviceAccount, 'bluebird-flow', 'written back to the answers');
});

test('hand edits of settings the answers do not have are kept and named; set answers still win', () => {
  const w = world();
  w.setup();
  handEdit(w, (c) => {
    c.thresholds.staleDays = 120;
    c.allowContactEmails = true;
    c.editor.maxTurns = 12;
    c.sharepoint = { enabled: true, siteId: 'site-1', driveId: 'drive-1', privateSite: true };
    c.access = { 'g-sales': ['sales'] };
  });
  const r = w.setup();
  assert.equal(r.status, 0, r.out);
  for (const k of ['thresholds', 'allowContactEmails', 'editor', 'sharepoint', 'access']) assert.match(r.out, new RegExp(`kept[^\\n]*${k}`), k);
  const cfg = JSON.parse(get(w.main, '.team-brain/config.json'));
  assert.equal(cfg.thresholds.staleDays, 120);
  assert.equal(cfg.allowContactEmails, true);
  assert.equal(cfg.editor.maxTurns, 12);
  assert.equal(cfg.sharepoint.privateSite, true);
  assert.deepEqual(cfg.access, { 'g-sales': ['sales'] });
  // A value the answers DO set wins over the repo.
  const r2 = w.setup({ allowContactEmails: false, thresholds: { staleDays: 60 } });
  assert.equal(r2.status, 0, r2.out);
  const cfg2 = JSON.parse(get(w.main, '.team-brain/config.json'));
  assert.equal(cfg2.allowContactEmails, false);
  assert.equal(cfg2.thresholds.staleDays, 60);
});

test('add-department checks prerequisites first', () => {
  const w = world();
  w.setup();
  const f = join(w.dir, 'dept.json');
  writeFileSync(f, JSON.stringify({ name: 'finance', title: 'Finance', champion: { name: 'Ana Lee', email: 'ana.lee@bluebird.example' } }));
  w.gh.update((s) => { s.notLoggedIn = true; });
  const r = w.run(ADD_DEPT, ['--answers', f]);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /gh auth login/);
  assert.ok(!existsSync(join(w.main, 'departments/finance')));
});

// ---- fix round 2

for (const [label, url] of [
  ['an ssh host alias', 'git@github-work:other/repo.git'],
  ['ssh.github.com naming another repo', 'ssh://git@ssh.github.com:443/other/repo.git'],
  ['a gitlab origin', 'https://gitlab.com/bluebird/brain.git'],
  ['an ssh host alias even for the right repo path', 'git@github-work:bluebird/brain.git'],
]) {
  test(`origin check refuses ${label}`, () => {
    const w = world();
    mkdirSync(w.main, { recursive: true });
    spawnSync('git', ['init', '-q', w.main]);
    spawnSync('git', ['remote', 'add', 'origin', url], { cwd: w.main });
    const r = w.setup();
    assert.notEqual(r.status, 0);
    assert.match(r.out, /not bluebird\/brain|is not a clone of bluebird\/brain/);
  });
}

test('origin check accepts the exact repo over every GitHub URL form', () => {
  for (const url of ['https://github.com/bluebird/brain.git', 'git@github.com:bluebird/brain.git', 'ssh://git@github.com/bluebird/brain', 'ssh://git@ssh.github.com:443/bluebird/brain.git', 'https://x-access-token@github.com/Bluebird/Brain']) {
    const w = world();
    mkdirSync(w.main, { recursive: true });
    spawnSync('git', ['init', '-q', w.main]);
    spawnSync('git', ['remote', 'add', 'origin', url], { cwd: w.main });
    const r = w.setup();
    assert.equal(r.status, 0, `${url}: ${r.out}`);
  }
});

test('dry run says "would commit" only when something would change', () => {
  const w = world();
  assert.equal(w.setup().status, 0);
  const r = w.setup({}, ['--dry-run']);
  assert.equal(r.status, 0, r.out);
  assert.ok(!/would commit/.test(r.out), r.out);
  assert.ok(!/would push|would print the push command/.test(r.out));
  put(w.main, 'tools/lint.mjs', '// tampered\n');
  const r2 = w.setup({}, ['--dry-run']);
  assert.match(r2.out, /would commit in .*brain: /);
});

test('setup pre-creates the labels the Power Automate flows use, with descriptions', () => {
  for (const name of ['approval-sent', 'undo-asked']) {
    const l = LABELS.find((x) => x.name === name);
    assert.ok(l, name);
    assert.ok(l.description.length > 10 && /^[0-9A-F]{6}$/.test(l.color), name);
  }
});

// ---- small fixes (2026-12-10)

test('the .gitignore keeps the brain folders out and no longer hides .superpowers', () => {
  const lines = get(ROOT, '.gitignore').split('\n');
  assert.ok(lines.includes('/brain/') && lines.includes('/brain-inbox/'));
  assert.ok(!lines.includes('.superpowers/'));
});

test('the package test workflow runs npm test on push and pull_request with read-only access', () => {
  const y = get(ROOT, '.github/workflows/test.yml');
  assert.match(y, /^on:\n  push:\n  pull_request:/m);
  assert.match(y, /permissions:\n  contents: read/);
  assert.match(y, /run: npm test/);
  assert.match(y, /actions\/setup-node@v4/);
  assert.match(y, /'22\.18', '24'/);
});

test('checkNodeVersion compares against 22.18.0', async () => {
  const { checkNodeVersion } = await import('../lib/node-version.mjs');
  for (const v of ['22.18.0', '23.0.0', '100.0.0']) assert.equal(checkNodeVersion(v), null, v);
  for (const v of ['22.17.9', '21.99.0']) {
    assert.equal(checkNodeVersion(v), `team-brain needs Node.js 22.18 or newer. This computer has ${v}. Install a newer Node.js from https://nodejs.org and run setup again.`);
  }
});

test('the node check is the first import of both scripts', () => {
  for (const f of ['setup.mjs', 'add-department.mjs']) {
    const first = get(ROOT, `scripts/${f}`).split('\n').find((l) => l.startsWith('import '));
    assert.equal(first, "import './lib/check-node.mjs';", f);
  }
});

test('default folders sit next to the package folder, and a folder inside it gets a warning', async () => {
  const { defaultDir, resolveDir, insidePackageWarning } = await import('../lib/brain-setup.mjs');
  assert.equal(defaultDir('acme/brain'), '../brain');
  assert.equal(resolveDir(undefined, 'acme/brain'), join(ROOT, '..', 'brain'));
  assert.equal(insidePackageWarning(join(ROOT, '..', 'brain'), ROOT), null);
  assert.equal(insidePackageWarning(join(ROOT, '..', 'team-brain-other'), ROOT), null);
  assert.match(insidePackageWarning(join(ROOT, 'brain'), ROOT), /inside the team-brain package folder.*new files in the package repo/);
  assert.match(insidePackageWarning(ROOT, ROOT), /Warning/);
});

const DASH = String.fromCharCode(0x2014);
test('the inbox token steps are in the README, mention only the inbox repo, and have no em dash', async () => {
  const { INBOX_TOKEN_STEPS } = await import('../lib/brain-setup.mjs');
  const readme = get(ROOT, 'README.md');
  assert.match(readme, /## Create the inbox token/);
  for (const line of INBOX_TOKEN_STEPS) { assert.ok(readme.includes(line), line); assert.ok(!line.includes(DASH)); }
  assert.ok(INBOX_TOKEN_STEPS.some((l) => /Only select repositories/.test(l) && /inbox repo only/.test(l)));
  assert.ok(!readme.includes(DASH));
});

test('README has the cost estimate section', () => {
  const readme = get(ROOT, 'README.md');
  assert.match(readme, /## What the nightly Claude run costs \(estimate\)/);
  assert.match(readme, /rough estimate/);
});
