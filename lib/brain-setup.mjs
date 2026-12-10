// Shared setup helpers for scripts/setup.mjs and scripts/add-department.mjs. Everything that
// talks to `gh` or `git` goes through one Context so --dry-run can print instead of act.
// Secret values are only ever passed to `gh secret set` on stdin; they are never logged,
// written to a file, or put in an argument list.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyDefaults, CONFIG_PATH } from './config.mjs';
import { writeIfChanged } from './files.mjs';
import { todayIn } from './dates.mjs';
import { checkNodeVersion, MIN_NODE } from './node-version.mjs';
import { cronFor } from '../template/tools/lib/schedule.mjs';

const PKG = join(dirname(fileURLToPath(import.meta.url)), '..');
export const TEMPLATE_DIR = join(PKG, 'template');
export const INBOX_TEMPLATE_DIR = join(PKG, 'power-automate', 'inbox-repo');

export { MIN_NODE, checkNodeVersion };

// ---- labels (the set the tools use: see template/tools/apply-proposals.mjs and lib/approvals.mjs)

export const LABELS = [
  { name: 'pending-approval', color: 'FBCA04', description: 'Waits for the department champion' },
  { name: 'approved', color: '0E8A16', description: 'The champion approved this change' },
  { name: 'rejected', color: 'B60205', description: 'The champion rejected this change' },
  { name: 'conflict', color: 'D93F0B', description: 'Disagrees with an existing fact' },
  { name: 'fyi', color: '0E8A16', description: 'Already merged; for your information' },
  { name: 'undo-window', color: 'C5DEF5', description: 'Merged; the champion can still undo this' },
  { name: 'undo', color: '5319E7', description: 'The champion asked to undo this merged change' },
  { name: 'timed-out', color: 'B60205', description: 'Waited too long for the champion' },
  { name: 'nudge-due', color: 'FEF2C0', description: 'The champion is due a reminder' },
  // Used by the Power Automate flows (power-automate/APPROVAL-FLOW.md) to claim an issue once.
  { name: 'approval-sent', color: 'BFD4F2', description: 'The approval flow sent this to the champion' },
  { name: 'undo-asked', color: 'BFD4F2', description: 'The flow asked the champion whether to keep or undo this' },
];
export const deptLabel = (name) => ({ name: `dept:${name}`, color: '1D76DB', description: `Department ${name}` });

// ---- auth modes (sources: anthropics/claude-code-action docs/usage.md and docs/cloud-providers.md,
// checked 2026-12-10)

export const AUTH_SETTINGS_DEFAULTS = { awsRegion: 'us-east-1', gcpProject: '', gcpRegion: 'us-east5', foundryBaseUrl: '' };
const SAFE_SETTING = /^[A-Za-z0-9._:/-]+$/;

function setting(settings, key) {
  const v = settings[key] ?? AUTH_SETTINGS_DEFAULTS[key];
  if (typeof v !== 'string' || !SAFE_SETTING.test(v)) {
    throw new Error(`authSettings.${key} is required and may only contain letters, digits and . _ : / - (got ${JSON.stringify(v)})`);
  }
  return v;
}

const AUTH_SECRETS = {
  'anthropic-api-key': ['ANTHROPIC_API_KEY'],
  'claude-oauth-token': ['CLAUDE_CODE_OAUTH_TOKEN'],
  bedrock: ['AWS_ROLE_TO_ASSUME'],
  vertex: ['GCP_WORKLOAD_IDENTITY_PROVIDER', 'GCP_SERVICE_ACCOUNT'],
  foundry: ['AZURE_CLIENT_ID', 'AZURE_TENANT_ID', 'AZURE_SUBSCRIPTION_ID'],
};

const GATE = "        if: steps.gate.outputs.run == 'true'";

/**
 * What an auth mode writes into the nightly workflow.
 * Returns { secrets, inputs (lines for the Claude step's `with:`), steps (lines of extra steps), oidc }.
 */
export function authPlan(mode, settings = {}) {
  const s = settings ?? {};
  switch (mode) {
    case 'anthropic-api-key':
      return { secrets: ['ANTHROPIC_API_KEY'], inputs: ['anthropic_api_key: ${{ secrets.ANTHROPIC_API_KEY }}'], steps: [], oidc: false };
    case 'claude-oauth-token':
      return { secrets: ['CLAUDE_CODE_OAUTH_TOKEN'], inputs: ['claude_code_oauth_token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}'], steps: [], oidc: false };
    case 'bedrock':
      return {
        secrets: ['AWS_ROLE_TO_ASSUME'], inputs: ['use_bedrock: "true"'], oidc: true,
        steps: [
          '      - name: Sign in to AWS (OIDC)', GATE, '        uses: aws-actions/configure-aws-credentials@v4', '        with:',
          '          role-to-assume: ${{ secrets.AWS_ROLE_TO_ASSUME }}', `          aws-region: ${setting(s, 'awsRegion')}`,
        ],
      };
    case 'vertex':
      return {
        secrets: ['GCP_WORKLOAD_IDENTITY_PROVIDER', 'GCP_SERVICE_ACCOUNT'], inputs: ['use_vertex: "true"'], oidc: true,
        steps: [
          '      - name: Sign in to Google Cloud (OIDC)', GATE, '        uses: google-github-actions/auth@v2', '        with:',
          '          workload_identity_provider: ${{ secrets.GCP_WORKLOAD_IDENTITY_PROVIDER }}', '          service_account: ${{ secrets.GCP_SERVICE_ACCOUNT }}',
          '', '      - name: Vertex project and region for Claude', GATE, '        run: |',
          `          echo "ANTHROPIC_VERTEX_PROJECT_ID=${setting(s, 'gcpProject')}" >> "$GITHUB_ENV"`,
          `          echo "CLOUD_ML_REGION=${setting(s, 'gcpRegion')}" >> "$GITHUB_ENV"`,
        ],
      };
    case 'foundry':
      return {
        secrets: ['AZURE_CLIENT_ID', 'AZURE_TENANT_ID', 'AZURE_SUBSCRIPTION_ID'], inputs: ['use_foundry: "true"'], oidc: true,
        steps: [
          '      - name: Sign in to Azure (OIDC)', GATE, '        uses: azure/login@v2', '        with:',
          '          client-id: ${{ secrets.AZURE_CLIENT_ID }}', '          tenant-id: ${{ secrets.AZURE_TENANT_ID }}', '          subscription-id: ${{ secrets.AZURE_SUBSCRIPTION_ID }}',
          '', '      - name: Foundry endpoint for Claude', GATE, '        run: |',
          `          echo "ANTHROPIC_FOUNDRY_BASE_URL=${setting(s, 'foundryBaseUrl')}" >> "$GITHUB_ENV"`,
        ],
      };
    default:
      throw new Error(`Unknown auth mode ${JSON.stringify(mode)}`);
  }
}

/**
 * The numbered steps for making TEAM_BRAIN_INBOX_TOKEN. Setup prints these before it asks for
 * the value, and README.md carries the same lines (a test keeps the two from drifting). The
 * token is used only to check out the inbox repo and to push the removal of filed items back
 * to it, so it needs the inbox repo and nothing else.
 */
export const INBOX_TOKEN_STEPS = [
  '1. On GitHub, open Settings, then Developer settings, then Personal access tokens, then Fine-grained tokens, then Generate new token.',
  '2. Resource owner: choose your organization (the one that owns the two repos).',
  '3. Expiration: pick a date and set a calendar reminder to make a new token before it runs out.',
  '4. Repository access: choose "Only select repositories" and pick the inbox repo only. The main repo is not needed.',
  '5. Repository permissions: set Contents to "Read and write". Metadata is "Read-only" and is added for you. Leave everything else at "No access".',
  '6. Generate the token and copy it. If your organization requires approval for tokens, an organization owner must approve it before it works.',
];

/** Every secret the workflows read, in the order setup asks for them. */
export function requiredSecrets(a) {
  const names = [...AUTH_SECRETS[a.auth], 'TEAM_BRAIN_INBOX_TOKEN'];
  if (a.notices?.channel === 'email') names.push('MAIL_TENANT_ID', 'MAIL_CLIENT_ID', 'MAIL_CLIENT_SECRET');
  else if (a.teamsWebhook) names.push('TEAMS_WEBHOOK_URL');
  if (a.sharepoint?.enabled) names.push('SP_TENANT_ID', 'SP_CLIENT_ID', 'SP_CLIENT_SECRET');
  return names;
}

// ---- workflow placeholders

const indent = (n, lines) => lines.map((l) => (l === '' ? '' : ' '.repeat(n) + l));

function replaceCron(text, marker, lines) {
  const re = new RegExp(`^(?!\\s*#)(\\s*)- cron:.*# ${marker}\\s*$`, 'm');
  if (!re.test(text)) throw new Error(`workflow template is missing the ${marker} marker`);
  return text.replace(re, (_, ws) => lines.map((l) => `${ws}- cron: '${l}'`).join('\n'));
}

function replaceLine(text, marker, lines) {
  const re = new RegExp(`^[ \\t]*# ${marker}[ \\t]*\\r?\\n`, 'm');
  if (!re.test(text)) throw new Error(`workflow template is missing the ${marker} marker`);
  return text.replace(re, () => (lines.length ? `${lines.join('\n')}\n` : ''));
}

/** Fill the nightly workflow: cron, extra auth steps, auth inputs, and id-token only for OIDC. */
export function fillNightly(text, { cron, plan }) {
  let out = replaceCron(text, 'TEAM-BRAIN:CRON', cron);
  out = replaceLine(out, 'TEAM-BRAIN:AUTH-STEPS', plan.steps);
  out = replaceLine(out, 'TEAM-BRAIN:AUTH-INPUTS', indent(10, plan.inputs));
  if (!plan.oidc) out = out.replace(/^  id-token: write\r?\n/m, '');
  return out;
}

/** Cron lines (UTC) for the three scheduled workflows in a timezone. */
export function cronsFor(timezone, year = new Date().getUTCFullYear()) {
  return {
    nightly: cronFor(timezone, year, 2, 5),
    sharepoint: cronFor(timezone, year, 3, 35),
    digest: cronFor(timezone, year, 8, 5, { weekday: 1 }),
  };
}

// ---- context

/**
 * Wraps gh and git so that --dry-run prints "would ..." and changes nothing.
 * `say` prints one line. Read-only gh calls (view, list, auth) always run.
 */
export class Context {
  constructor({ dryRun = false, say = (l) => process.stdout.write(`${l}\n`), env = process.env } = {}) {
    this.dryRun = dryRun;
    this.say = say;
    this.env = env;
    this.planned = [];
  }

  /** Run a command. Throws with stderr (never with the input). Returns trimmed stdout. */
  exec(cmd, args, { cwd, input } = {}) {
    const r = spawnSync(cmd, args, { cwd, input, env: this.env, encoding: 'utf8' });
    if (r.error) throw new Error(`${cmd} could not start: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 2).join(' ')} failed: ${(r.stderr || r.stdout || '').trim().slice(0, 300)}`);
    return r.stdout.replace(/\s+$/, '');
  }

  ok(cmd, args, opts) {
    try { this.exec(cmd, args, opts); return true; } catch { return false; }
  }

  gh(args, opts) { return this.exec('gh', args, opts); }

  /** Write a file (only if it changed). In a dry run prints the plan. Returns true if it changed. */
  put(path, content, label = path) {
    if (this.dryRun) {
      if (existsSync(path) && readFileSync(path, 'utf8') === content) return false;
      this.planned.push(path);
      this.say(`  would write ${label}`);
      return true;
    }
    const changed = writeIfChanged(path, content);
    if (changed) this.say(`  wrote ${label}`);
    return changed;
  }
}

// ---- prerequisites

/** Returns a list of problems (empty when all is well). Read-only. */
export function checkPrerequisites(ctx, org) {
  const problems = [];
  const nodeProblem = checkNodeVersion();
  if (nodeProblem) problems.push(nodeProblem);
  if (!ctx.ok('git', ['--version'])) problems.push('git is not installed. Install it from https://git-scm.com and run this again.');
  if (!ctx.ok('gh', ['--version'])) {
    problems.push('The GitHub CLI (gh) is not installed. Install it from https://cli.github.com and run this again.');
    return problems;
  }
  if (!ctx.ok('gh', ['auth', 'status'])) {
    problems.push('The GitHub CLI is not logged in. Run `gh auth login` (choose your GitHub account, and allow the repo and workflow scopes), then run this again.');
    return problems;
  }
  if (org && !ctx.ok('gh', ['api', `orgs/${org}`])) {
    let login = '';
    try { login = JSON.parse(ctx.gh(['api', 'user'])).login ?? ''; } catch { /* not available */ }
    if (login.toLowerCase() !== org.toLowerCase()) {
      problems.push(`Could not reach the GitHub organization "${org}", and it is not your own account (${login || 'unknown'}). Check the spelling, and that the account you are logged in as (see \`gh auth status\`) is a member of that organization.`);
    }
  }
  return problems;
}

// ---- repos, working copies, git

export const fullName = (org, name) => (name.includes('/') ? name : `${org}/${name}`);

/** Throws when a repo name names a different owner than the organization answer. */
export function checkOwner(org, repoName) {
  const owner = repoName.includes('/') ? repoName.split('/')[0] : org;
  if (owner.toLowerCase() !== org.toLowerCase()) {
    throw new Error(`Repo "${repoName}" belongs to "${owner}" but the organization answer is "${org}". Use one owner for both repos.`);
  }
}

/** Create the private repo when missing. Returns true when it exists (or will, after a dry run is false). */
export function ensureRepo(ctx, repo) {
  if (ctx.ok('gh', ['repo', 'view', repo, '--json', 'name'])) {
    ctx.say(`  repo ${repo} already exists`);
    return true;
  }
  if (ctx.dryRun) { ctx.say(`  would create private repo ${repo}`); return false; }
  ctx.gh(['repo', 'create', repo, '--private']);
  ctx.say(`  created private repo ${repo}`);
  return true;
}

const GITHUB_URL = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@(?:ssh\.)?github\.com(?::\d+)?\/)([^/]+\/[^/]+?)(?:\.git)?\/?$/i;

/** Make sure `dir` is a git working copy of `repo` (clone it when missing). Returns true if usable now. */
export function ensureWorkdir(ctx, repo, dir, repoExists) {
  if (existsSync(join(dir, '.git'))) {
    let origin = '';
    try { origin = ctx.exec('git', ['remote', 'get-url', 'origin'], { cwd: dir }); } catch { /* none */ }
    if (!origin) throw new Error(`${dir} is a git folder with no "origin" remote. Expected a clone of ${repo}. Pick another folder (answer "workdir") or add the remote.`);
    const m = GITHUB_URL.exec(origin);
    const isLocal = /^(\/|\.\.?\/|file:\/\/|[A-Za-z]:[\\/])/.test(origin);
    if (m ? m[1].toLowerCase() !== repo.toLowerCase() : !isLocal) {
      throw new Error(`${dir} has origin ${origin}, which is not a clone of ${repo}. Pick another folder (answer "workdir") or fix the remote. Accepted origins: a github.com URL for ${repo} (https, git@github.com:, ssh://git@github.com/, ssh://git@ssh.github.com:443/) or a local path.`);
    }
    ctx.say(`  using existing working copy ${dir}`);
    return true;
  }
  if (ctx.dryRun) { ctx.say(`  would clone ${repo} into ${dir}`); return false; }
  if (!repoExists) throw new Error(`${repo} does not exist`);
  ctx.gh(['repo', 'clone', repo, dir]);
  ctx.say(`  cloned ${repo} into ${dir}`);
  return true;
}

/** Commit everything that changed. Returns true when a commit was made. */
export function commitAll(ctx, dir, message, identity) {
  if (ctx.dryRun) {
    const any = ctx.planned.some((p) => p === dir || p.startsWith(`${dir}/`) || p.startsWith(`${dir}\\`));
    if (any) ctx.say(`  would commit in ${dir}: ${message}`);
    return any;
  }
  ctx.exec('git', ['add', '-A'], { cwd: dir });
  if (ctx.ok('git', ['diff', '--cached', '--quiet'], { cwd: dir })) return false;
  const hasName = ctx.ok('git', ['config', 'user.name'], { cwd: dir }) && ctx.ok('git', ['config', 'user.email'], { cwd: dir });
  const id = hasName ? [] : ['-c', `user.name=${identity.name}`, '-c', `user.email=${identity.email}`];
  ctx.exec('git', [...id, 'commit', '-q', '-m', message], { cwd: dir });
  ctx.say(`  committed in ${dir}: ${message}`);
  return true;
}

/** Push when asked, otherwise print the command. */
export function finishRepo(ctx, dir, push) {
  if (ctx.dryRun) { ctx.say(push ? `  would push ${dir}` : `  would print the push command for ${dir}`); return; }
  if (push) {
    ctx.exec('git', ['push', '-u', 'origin', 'HEAD'], { cwd: dir });
    ctx.say(`  pushed ${dir}`);
  } else {
    ctx.say(`  not pushed. To publish it: git -C ${dir} push -u origin HEAD`);
  }
}

// ---- labels, variables, secrets

function listNames(ctx, args) {
  return JSON.parse(ctx.gh(args) || '[]').map((x) => x.name);
}

export function ensureLabels(ctx, repo, labels, repoExists = true) {
  const have = repoExists ? new Set(listNames(ctx, ['label', 'list', '--repo', repo, '--json', 'name', '--limit', '500'])) : new Set();
  for (const l of labels) {
    if (have.has(l.name)) continue;
    if (ctx.dryRun) { ctx.say(`  would create label ${l.name}`); continue; }
    ctx.gh(['label', 'create', l.name, '--repo', repo, '--color', l.color, '--description', l.description]);
    ctx.say(`  created label ${l.name}`);
  }
}

export function ensureVariable(ctx, repo, name, value, repoExists = true) {
  const have = repoExists ? JSON.parse(ctx.gh(['variable', 'list', '--repo', repo, '--json', 'name,value']) || '[]') : [];
  if (have.some((v) => v.name === name && v.value === value)) return;
  if (ctx.dryRun) { ctx.say(`  would set variable ${name} to ${value}`); return; }
  ctx.gh(['variable', 'set', name, '--repo', repo, '--body', value]);
  ctx.say(`  set variable ${name}`);
}

/**
 * Set each missing secret. A value comes from the environment variable of the same name or,
 * when `ask` is given (interactive), from a no-echo prompt. Existing secrets are left alone.
 * A missing value is skipped with a reminder. Returns the names that were skipped.
 */
export async function ensureSecrets(ctx, repo, names, { ask = null, repoExists = true } = {}) {
  const have = new Set(repoExists ? listNames(ctx, ['secret', 'list', '--repo', repo, '--json', 'name']) : []);
  const skipped = [];
  for (const name of names) {
    if (have.has(name)) {
      ctx.say(ctx.env[name] ? `  secret ${name} already set; not changed (rotate with gh secret set ${name})` : `  secret ${name} already set`);
      continue;
    }
    if (ctx.dryRun) { ctx.say(`  would set secret ${name} (value from $${name} or a prompt)`); continue; }
    let value = ctx.env[name];
    if (!value && ask) value = await ask(name);
    if (!value) {
      skipped.push(name);
      ctx.say(`  secret ${name} not set (no value). Set it later with: gh secret set ${name} --repo ${repo}`);
      continue;
    }
    ctx.gh(['secret', 'set', name, '--repo', repo], { input: value });
    ctx.say(`  set secret ${name}`);
  }
  return skipped;
}

// ---- files

function listAll(root, dir = root) {
  const out = [];
  for (const n of readdirSync(dir).sort()) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) out.push(...listAll(root, p)); else out.push(relative(root, p).split('\\').join('/'));
  }
  return out;
}

const REFRESHED = ['tools/', 'editor/', 'cards/', '.github/workflows/'];

/** The config written to the company repo: the answers without the setup-only fields. */
export const SETUP_ONLY = ['mainRepo', 'inboxRepo', 'org', 'workdir', 'inboxWorkdir', 'authSettings', 'teamsWebhook'];
export function companyConfig(answers) {
  const full = applyDefaults(answers);
  const out = {};
  for (const [k, v] of Object.entries(full)) if (!SETUP_ONLY.includes(k)) out[k] = v;
  return out;
}

export const configJson = (answers) => `${JSON.stringify(companyConfig(answers), null, 2)}\n`;

const fill = (text, dept) => text.replaceAll('{{title}}', dept.title).replaceAll('{{champion}}', dept.champion.name);

/** Create departments/<name>/ from template/department/ (never overwrites an existing file). */
export function ensureDepartment(ctx, workdir, dept) {
  const root = join(TEMPLATE_DIR, 'department');
  for (const rel of listAll(root)) {
    const dest = join(workdir, 'departments', dept.name, rel);
    if (existsSync(dest)) continue;
    ctx.put(dest, fill(readFileSync(join(root, rel), 'utf8'), dept), `departments/${dept.name}/${rel}`);
  }
}

/** Copy template/ into the company working copy and fill the workflow placeholders. */
export function syncMainRepo(ctx, workdir, answers) {
  const plan = authPlan(answers.auth, answers.authSettings);
  const crons = cronsFor(answers.timezone);
  for (const rel of listAll(TEMPLATE_DIR)) {
    if (rel.startsWith('department/')) continue;
    const dest = join(workdir, rel);
    if (rel === '.gitignore' && existsSync(dest)) {
      const have = readFileSync(dest, 'utf8');
      const lines = new Set(have.split('\n').map((l) => l.trim()));
      const add = readFileSync(join(TEMPLATE_DIR, rel), 'utf8').split('\n').filter((l) => l.trim() && !lines.has(l.trim()));
      if (add.length) ctx.put(dest, `${have.endsWith('\n') || have === '' ? have : `${have}\n`}${add.join('\n')}\n`, rel);
      continue;
    }
    if (!REFRESHED.some((p) => rel.startsWith(p)) && existsSync(dest)) continue;
    let text = readFileSync(join(TEMPLATE_DIR, rel), 'utf8');
    if (rel === '.github/workflows/nightly-editor.yml') text = fillNightly(text, { cron: crons.nightly, plan });
    else if (rel === '.github/workflows/sharepoint.yml') text = replaceCron(text, 'TEAM-BRAIN:CRON-SHAREPOINT', crons.sharepoint);
    else if (rel === '.github/workflows/digest.yml') text = replaceCron(text, 'TEAM-BRAIN:CRON-DIGEST', crons.digest);
    ctx.put(dest, text, rel);
  }
  for (const d of answers.departments) ensureDepartment(ctx, workdir, d);
  ctx.put(join(workdir, CONFIG_PATH), configJson(answers), CONFIG_PATH);
}

/** Copy the Forms intake files into the inbox working copy. */
export function syncInboxRepo(ctx, workdir) {
  ctx.put(join(workdir, 'forms-intake.mjs'), readFileSync(join(INBOX_TEMPLATE_DIR, 'forms-intake.mjs'), 'utf8'), 'forms-intake.mjs');
  ctx.put(join(workdir, '.github/workflows/forms-intake.yml'), readFileSync(join(INBOX_TEMPLATE_DIR, 'forms-intake.yml'), 'utf8'), '.github/workflows/forms-intake.yml');
  const keep = join(workdir, 'inbox', '.gitkeep');
  if (!existsSync(keep)) ctx.put(keep, '', 'inbox/.gitkeep');
}

/** Fill in department defaults (title, addedOn) using the repo's existing config when it has the department. */
export function normalizeDepartments(answers, existingConfig = null) {
  const old = new Map((existingConfig?.departments ?? []).map((d) => [d.name, d]));
  const today = todayIn(answers.timezone ?? 'UTC');
  return (answers.departments ?? []).map((d) => ({
    ...d,
    title: d.title ?? (typeof d.name === 'string' ? d.name.charAt(0).toUpperCase() + d.name.slice(1) : d.name),
    addedOn: d.addedOn ?? old.get(d.name)?.addedOn ?? today,
  }));
}

/**
 * Departments in the repo's config that the answers do not list (for example added later with
 * add-department) are kept. Returns { departments, kept: names }.
 */
export function mergeDepartments(departments, existingConfig) {
  const names = new Set(departments.map((d) => d.name));
  const extra = (existingConfig?.departments ?? []).filter((d) => !names.has(d.name));
  return { departments: [...departments, ...extra], kept: extra.map((d) => d.name) };
}

// Settings an admin may hand-edit in .team-brain/config.json (the docs say so for
// approvals.serviceAccount, the SharePoint settings and notices). Setup and add-department keep a repo
// value whenever the answers leave that setting out (missing, null or empty text).
export const KEEP_KEYS = ['approvals', 'sharepoint', 'allowContactEmails', 'thresholds', 'editor', 'access', 'notices'];
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const blank = (v) => v === undefined || v === null || v === '';
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Copy hand-edited repo config values into the answers where the answers leave them out.
 * Top-level keys are copied whole; inside approvals, sharepoint, thresholds, editor and notices each
 * missing sub-key is copied (access is one map and is copied whole). Values equal to what the
 * answers already produce (defaults included) are not counted. Returns { answers, kept } with
 * kept naming each key, like `approvals.serviceAccount` or `access`.
 */
export function keepRepoSettings(answers, existingConfig) {
  const out = { ...answers };
  const kept = [];
  if (!isPlain(existingConfig)) return { answers: out, kept };
  for (const k of KEEP_KEYS) {
    const repo = existingConfig[k];
    if (repo === undefined) continue;
    const would = applyDefaults(out)[k];
    if (blank(out[k])) {
      if (!same(repo, would)) { out[k] = structuredClone(repo); kept.push(k); }
      continue;
    }
    if (k === 'access' || !isPlain(repo) || !isPlain(out[k])) continue;
    const merged = { ...out[k] };
    for (const [sub, v] of Object.entries(repo)) {
      if (blank(merged[sub]) && !blank(v) && !same(v, would?.[sub])) { merged[sub] = structuredClone(v); kept.push(`${k}.${sub}`); }
    }
    out[k] = merged;
  }
  return { answers: out, kept };
}

/** The warning setup and add-department print when they kept hand edits. */
export const keptMessage = (kept, answersFile) => `  kept setting(s) from .team-brain/config.json that your answers leave out: ${kept.join(', ')} (copied into ${answersFile}; change them there from now on)`;

export function readExistingConfig(workdir) {
  const f = join(workdir, CONFIG_PATH);
  if (!existsSync(f)) return null;
  try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; }
}

export const resolveDir = (dir, fallbackName) => resolve(dir ?? defaultDir(fallbackName));

/** Default folder for a repo: next to the package folder, as ../<repo name>. */
export const defaultDir = (name) => `../${String(name).split('/').pop()}`;

/** A one-line warning when `dir` is inside the package folder, else null. */
export function insidePackageWarning(dir, pkgRoot = PKG) {
  const rel = relative(resolve(pkgRoot), resolve(dir));
  if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
    return `Warning: ${resolve(dir)} is inside the team-brain package folder, so it will show up as new files in the package repo unless you ignore it. A folder next to the package folder (like ../brain) avoids that.`;
  }
  return null;
}
