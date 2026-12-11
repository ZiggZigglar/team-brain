#!/usr/bin/env node
// team-brain setup: creates (only if missing) the two private repos, copies the template into
// the main repo's working copy, writes .team-brain/config.json, fills the workflow auth
// placeholders, creates labels, and sets secrets. Safe to run again. Nothing is pushed unless
// you pass --push. Run `node scripts/setup.mjs --help`.
import './lib/check-node.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { resolve } from 'node:path';
import { parseArgs, HELP_TEXT } from '../lib/args.mjs';
import { readAnswers, writeAnswers, ANSWERS_FILE, ANSWERS_EXTRA_KEYS, AUTH_MODES, NOTICE_CHANNELS, validateConfig, applyDefaults } from '../lib/config.mjs';
import {
  Context, checkPrerequisites, fullName, ensureRepo, ensureWorkdir, commitAll, finishRepo, ensureLabels, ensureVariable,
  ensureSecrets, requiredSecrets, checkOwner, mergeDepartments, syncMainRepo, syncInboxRepo, normalizeDepartments, readExistingConfig, resolveDir,
  LABELS, deptLabel, INBOX_TOKEN_STEPS, defaultDir, insidePackageWarning, authPlan, AUTH_SETTINGS_DEFAULTS, keepRepoSettings, keptMessage,
} from '../lib/brain-setup.mjs';

const USAGE = `Usage: node scripts/setup.mjs [--answers <file>] [--dry-run] [--push]

Sets up (or updates) a team-brain for your company. Safe to run again.
Without --answers it asks questions; your answers are saved in ${ANSWERS_FILE} (not committed).
${HELP_TEXT}`;

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw new Error(`${file} is not valid JSON: ${e.message}`); }
}

/** A prompter on the terminal. `secret()` does not echo what is typed. */
function makePrompter() {
  const muted = { on: false };
  const out = new Writable({ write(c, _e, cb) { if (!muted.on) process.stdout.write(c); cb(); } });
  const rl = createInterface({ input: process.stdin, output: out, terminal: Boolean(process.stdin.isTTY) });
  return {
    async ask(q, def = '') {
      const a = (await rl.question(def ? `${q} [${def}] ` : `${q} `)).trim();
      return a || def;
    },
    async yesNo(q, def = false) {
      const a = (await rl.question(`${q} (${def ? 'Y/n' : 'y/N'}) `)).trim().toLowerCase();
      return a === '' ? def : a.startsWith('y');
    },
    async secret(name) {
      if (!process.stdin.isTTY) return '';
      if (name === 'TEAM_BRAIN_INBOX_TOKEN') process.stdout.write(`\nHow to make ${name}:\n${INBOX_TOKEN_STEPS.map((l) => `  ${l}`).join('\n')}\n`);
      process.stdout.write(`Value for ${name} (typing is hidden; press Enter to skip): `);
      muted.on = true;
      const v = await rl.question('');
      muted.on = false;
      process.stdout.write('\n');
      return v.trim();
    },
    close: () => rl.close(),
  };
}

async function interview(p, saved) {
  const d = saved ?? {};
  const a = {};
  a.company = await p.ask('Company name?', d.company);
  a.timezone = await p.ask('Company timezone (like America/Chicago)?', d.timezone ?? 'UTC');
  const admin = d.admin ?? {};
  a.admin = { name: await p.ask('Admin name?', admin.name), email: await p.ask('Admin email?', admin.email) };
  a.org = await p.ask('GitHub organization (or your own username)?', d.org);
  a.mainRepo = await p.ask('Name of the main (knowledge) repo?', d.mainRepo ?? 'brain');
  a.inboxRepo = await p.ask('Name of the inbox repo?', d.inboxRepo ?? 'brain-inbox');
  a.workdir = await p.ask('Folder for the main repo on this computer?', d.workdir ?? defaultDir(a.mainRepo));
  a.inboxWorkdir = await p.ask('Folder for the inbox repo on this computer?', d.inboxWorkdir ?? defaultDir(a.inboxRepo));
  a.approvals = { ...(d.approvals ?? {}) };
  a.approvals.admins = (await p.ask('GitHub logins of approval admins (comma separated)?', (d.approvals?.admins ?? []).join(','))).split(',').map((x) => x.trim()).filter(Boolean);
  a.approvals.serviceAccount = await p.ask('GitHub login the approval flow signs in with (Enter to leave empty until the flow exists)?', d.approvals?.serviceAccount ?? '');
  a.departments = [];
  const old = new Map((d.departments ?? []).map((x) => [x.name, x]));
  console.log('Departments: enter a name per department, empty to finish.');
  if ((d.departments ?? []).length) {
    console.log(`Existing departments are always kept (remove one by hand if you must): ${d.departments.map((o) => o.name).join(', ')}`);
    a.departments.push(...d.departments);
  }
  for (;;) {
    const name = await p.ask('Another department name (lowercase, like sales; Enter to finish)?');
    if (!name) break;
    if (a.departments.some((x) => x.name === name)) continue;
    const o = old.get(name) ?? {};
    a.departments.push({
      ...o, name,
      title: await p.ask('  Display title?', o.title ?? name.charAt(0).toUpperCase() + name.slice(1)),
      champion: { name: await p.ask('  Champion name?', o.champion?.name), email: await p.ask('  Champion email?', o.champion?.email) },
    });
  }
  a.auth = await p.ask(`How does the editor sign in to Claude? (${AUTH_MODES.join(', ')})`, d.auth ?? 'anthropic-api-key');
  a.authSettings = { ...(d.authSettings ?? {}) };
  if (a.auth === 'bedrock') a.authSettings.awsRegion = await p.ask('AWS region?', a.authSettings.awsRegion ?? AUTH_SETTINGS_DEFAULTS.awsRegion);
  if (a.auth === 'vertex') {
    a.authSettings.gcpProject = await p.ask('Google Cloud project id?', a.authSettings.gcpProject);
    a.authSettings.gcpRegion = await p.ask('Vertex region?', a.authSettings.gcpRegion ?? AUTH_SETTINGS_DEFAULTS.gcpRegion);
  }
  if (a.auth === 'foundry') a.authSettings.foundryBaseUrl = await p.ask('Foundry endpoint URL (https://<resource>.services.ai.azure.com)?', a.authSettings.foundryBaseUrl);
  a.editor = { ...(d.editor ?? {}), model: await p.ask('Editor model?', d.editor?.model ?? applyDefaults({}).editor.model) };
  if (await p.yesNo('Publish approved notes to SharePoint?', d.sharepoint?.enabled ?? false)) {
    a.sharepoint = { ...(d.sharepoint ?? {}), enabled: true, siteId: await p.ask('  SharePoint site id?', d.sharepoint?.siteId), driveId: await p.ask('  Document library (drive) id?', d.sharepoint?.driveId) };
  } else if (d.sharepoint) a.sharepoint = { ...d.sharepoint, enabled: false };
  let channel = '';
  while (!NOTICE_CHANNELS.includes(channel)) {
    if (channel) console.log(`  Please answer ${NOTICE_CHANNELS.join(' or ')}.`);
    channel = (await p.ask('Send notices and approvals by Teams (Power Automate) or by email from one shared mailbox? (teams, email)', d.notices?.channel ?? 'teams')).trim().toLowerCase();
  }
  if (channel === 'email') {
    a.notices = { channel: 'email', mailbox: await p.ask('  Shared mailbox address the emails come from (like brain@bluebird.example)?', d.notices?.mailbox) };
    a.teamsWebhook = false; // email mode sends every notice by email
  } else {
    a.notices = { ...(d.notices ?? {}), channel: 'teams' };
    a.teamsWebhook = await p.yesNo('Post notices to a Teams channel (incoming webhook)?', d.teamsWebhook ?? false);
  }
  console.log('Access map: which Entra group id may read which departments. Empty group id to finish (everyone reads everything).');
  a.access = {};
  for (;;) {
    const g = await p.ask('Group id?');
    if (!g) break;
    a.access[g] = (await p.ask(`  Departments ${g} may read (comma separated)?`)).split(',').map((x) => x.trim()).filter(Boolean);
  }
  if (!Object.keys(a.access).length && d.access) a.access = d.access;
  // With an access map, SharePoint must know whether its site is as private as the brain.
  if (a.sharepoint?.enabled && Object.keys(a.access).length) {
    a.sharepoint.privateSite = await p.yesNo('  Is the SharePoint site restricted to people allowed to read every department?', d.sharepoint?.privateSite ?? false);
  }
  return a;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { process.stdout.write(USAGE); return 0; }
  const ctx = new Context({ dryRun: args.dryRun });
  const say = (l) => ctx.say(l);
  if (args.dryRun) say('Dry run: nothing will be changed. Planned actions are listed as "would ...".');

  let prompter = null;
  let answers;
  if (args.answers) {
    answers = readJson(resolve(args.answers));
  } else {
    if (!process.stdin.isTTY) throw new Error('No terminal to ask questions on. Pass --answers <file> instead.');
    prompter = makePrompter();
    // Prompts start from the saved answers plus any hand edits in the repo config.
    const saved = readAnswers(ANSWERS_FILE, { raw: true });
    const seenDir = saved?.org && saved?.mainRepo ? resolveDir(saved.workdir, fullName(saved.org, saved.mainRepo)) : null;
    answers = await interview(prompter, saved && seenDir ? keepRepoSettings(saved, readExistingConfig(seenDir)).answers : saved);
  }

  const early = applyDefaults(answers);
  if (!early.org || !early.mainRepo || !early.inboxRepo) throw new Error('Answers need org, mainRepo and inboxRepo.');
  checkOwner(early.org, early.mainRepo);
  checkOwner(early.org, early.inboxRepo);
  const problems = checkPrerequisites(ctx, early.org);
  if (problems.length) {
    say('Setup cannot start yet:');
    for (const p of problems) say(`  - ${p}`);
    prompter?.close();
    return 1;
  }

  const mainRepo = fullName(early.org, early.mainRepo);
  const inboxRepo = fullName(early.org, early.inboxRepo);
  const mainDir = resolveDir(early.workdir, mainRepo);
  const inboxDir = resolveDir(early.inboxWorkdir, inboxRepo);
  for (const d of [mainDir, inboxDir]) { const w = insidePackageWarning(d); if (w) say(w); }

  // Fill department defaults, validate, and save the answers (gitignored).
  // Hand edits in the repo config (for example approvals.serviceAccount) are kept for every
  // setting the answers leave out, and copied into the saved answers.
  const existingConfig = readExistingConfig(mainDir);
  const keptSettings = keepRepoSettings(answers, existingConfig);
  if (keptSettings.kept.length) say(keptMessage(keptSettings.kept, ANSWERS_FILE));
  const merged = mergeDepartments(normalizeDepartments(early, existingConfig), existingConfig);
  if (merged.kept.length) say(`  kept department(s) already in the repo config but missing from your answers: ${merged.kept.join(', ')}`);
  const toSave = { ...keptSettings.answers, departments: merged.departments };
  answers = applyDefaults(toSave);
  const errors = validateConfig(answers, { extraKeys: ANSWERS_EXTRA_KEYS });
  if (errors.length) throw new Error(`Invalid answers:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
  authPlan(answers.auth, answers.authSettings); // validates provider settings early
  if (!args.dryRun) writeAnswers(ANSWERS_FILE, toSave);
  else say(`  would save your answers to ${ANSWERS_FILE}`);

  say('Repositories');
  const mainExists = ensureRepo(ctx, mainRepo);
  const inboxExists = ensureRepo(ctx, inboxRepo);

  say('Working copies');
  const mainReady = ensureWorkdir(ctx, mainRepo, mainDir, mainExists);
  const inboxReady = ensureWorkdir(ctx, inboxRepo, inboxDir, inboxExists);

  say('Files in the main repo');
  say(`  .team-brain/config.json is written from your answers. Settings your answers leave out are kept from the repo config (a hand edit there is kept and copied into ${ANSWERS_FILE}); a setting your answers have wins.`);
  syncMainRepo(ctx, mainDir, answers);
  say('Files in the inbox repo');
  syncInboxRepo(ctx, inboxDir);

  say('Labels');
  ensureLabels(ctx, mainRepo, [...LABELS, ...answers.departments.map((d) => deptLabel(d.name))], mainExists);

  say('Variable and secrets');
  ensureVariable(ctx, mainRepo, 'TEAM_BRAIN_INBOX_REPO', inboxRepo, mainExists);
  // Turns the 15-minute email reply reader on or off (mail-approvals.yml checks it), so Teams
  // mode spends no Actions minutes on it.
  ensureVariable(ctx, mainRepo, 'TEAM_BRAIN_MAIL', answers.notices?.channel === 'email' ? 'true' : 'false', mainExists);
  const skipped = await ensureSecrets(ctx, mainRepo, requiredSecrets(answers), { ask: prompter ? (n) => prompter.secret(n) : null, repoExists: mainExists });

  say('Commits');
  const id = answers.admin;
  for (const [ready, dir, msg] of [[mainReady, mainDir, 'Set up team-brain'], [inboxReady, inboxDir, 'Set up the Forms intake']]) {
    if (!ready && !args.dryRun) continue;
    const committed = commitAll(ctx, dir, msg, id);
    if (!args.dryRun || committed) finishRepo(ctx, dir, args.push);
  }
  prompter?.close();

  if (args.dryRun) { say('Dry run finished. Run again without --dry-run to apply.'); return 0; }
  say('');
  say('Next steps');
  if (!args.push) say('  1. Push both repos with the commands printed above (or rerun this with --push).');
  if (answers.notices?.channel === 'email') {
    say(`  ${args.push ? 1 : 2}. Email notices: if not done yet, create the shared mailbox ${answers.notices.mailbox} and the Entra app (Mail.Send and Mail.ReadWrite), and limit the app to that one mailbox (docs/EMAIL.md, step 3). Then try it as docs/EMAIL.md step 5 explains. Forms intake: power-automate/INTAKE-FORMS.md.`);
  } else {
    say(`  ${args.push ? 1 : 2}. Create the Power Automate flows: power-automate/APPROVAL-FLOW.md (approvals) and power-automate/INTAKE-FORMS.md (Teams and Forms intake).`);
  }
  say(`  ${args.push ? 2 : 3}. MCP tools for Claude: run the ready-made hosted server (mcp/docs/HOSTED-SERVER.md), or add the tools to your own MCP server (mcp/docs/ADD-TO-YOUR-MCP-SERVER.md). Then see adoption/docs/ROLLOUT.md.`);
  if (answers.auth === 'bedrock' || answers.auth === 'vertex' || answers.auth === 'foundry') {
    say(`  - Set editor.model in ${ANSWERS_FILE} to the ${answers.auth} model name, then rerun setup.`);
  }
  if (answers.sharepoint?.enabled) say('  - SharePoint: follow adoption/docs/SHAREPOINT.md for the app registration and grant.');
  if (skipped.length) say(`  - Secrets still to set: ${skipped.join(', ')} (see the gh secret set lines above).`);
  return 0;
}

main().then((code) => { process.exitCode = code; }, (e) => {
  process.stderr.write(`setup failed: ${e.message}\n`);
  process.exitCode = 1;
});
