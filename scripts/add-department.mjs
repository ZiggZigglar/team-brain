#!/usr/bin/env node
// Add a department to an existing team-brain. Run `node scripts/setup.mjs` first.
// Answers file: { "name": "finance", "title": "Finance", "champion": { "name": "...", "email": "..." } }
import './lib/check-node.mjs';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { resolve } from 'node:path';
import { parseArgs, HELP_TEXT } from '../lib/args.mjs';
import { readAnswers, writeAnswers, ANSWERS_FILE, ANSWERS_EXTRA_KEYS, applyDefaults, validateConfig } from '../lib/config.mjs';
import { todayIn } from '../lib/dates.mjs';
import {
  Context, checkPrerequisites, fullName, ensureLabels, ensureDepartment, commitAll, finishRepo, deptLabel, configJson, resolveDir,
  keepRepoSettings, keptMessage, mergeDepartments, readExistingConfig,
} from '../lib/brain-setup.mjs';
import { CONFIG_PATH } from '../lib/config.mjs';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const USAGE = `Usage: node scripts/add-department.mjs [--answers <file>] [--dry-run] [--push]

Adds a department folder, config entry and label to the main repo. Safe to run again.
${HELP_TEXT}`;

async function askDept() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const q = async (t) => (await rl.question(`${t} `)).trim();
  const name = await q('Department name (lowercase, like finance)?');
  const title = (await q(`Display title? (Enter for ${name})`)) || name.charAt(0).toUpperCase() + name.slice(1);
  const champion = { name: await q('Champion name?'), email: await q('Champion email?') };
  rl.close();
  return { name, title, champion };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { process.stdout.write(USAGE); return 0; }
  const ctx = new Context({ dryRun: args.dryRun });
  const say = (l) => ctx.say(l);

  const problems = checkPrerequisites(ctx, null);
  if (problems.length) {
    say('Cannot continue yet:');
    for (const p of problems) say(`  - ${p}`);
    return 1;
  }
  const savedRaw = readAnswers(ANSWERS_FILE, { raw: true });
  if (!savedRaw) throw new Error(`No ${ANSWERS_FILE} here. Run \`node scripts/setup.mjs\` first (in this same folder).`);
  const saved = applyDefaults(savedRaw);
  const mainRepo = fullName(saved.org, saved.mainRepo);
  const mainDir = resolveDir(saved.workdir, mainRepo);
  if (!existsSync(join(mainDir, '.git'))) throw new Error(`The main repo working copy ${mainDir} is missing. Run \`node scripts/setup.mjs\` first.`);

  let input;
  if (args.answers) input = JSON.parse(readFileSync(resolve(args.answers), 'utf8'));
  else if (process.stdin.isTTY) input = await askDept();
  else throw new Error('No terminal to ask questions on. Pass --answers <file> instead.');

  // Hand edits in the repo config (settings and departments the answers leave out) are kept.
  const existingConfig = readExistingConfig(mainDir);
  const keptSettings = keepRepoSettings(savedRaw, existingConfig);
  if (keptSettings.kept.length) say(keptMessage(keptSettings.kept, ANSWERS_FILE));
  const known = mergeDepartments(saved.departments, existingConfig).departments;
  const existing = known.find((d) => d.name === input.name);
  const dept = existing ?? { name: input.name, title: input.title ?? input.name, champion: input.champion, addedOn: todayIn(saved.timezone) };
  const next = { ...keptSettings.answers, departments: existing ? known : [...known, dept] };
  const errors = validateConfig(applyDefaults(next), { extraKeys: ANSWERS_EXTRA_KEYS });
  if (errors.length) throw new Error(`Cannot add this department:\n${errors.map((e) => `  - ${e}`).join('\n')}`);

  if (existing) say(`  department ${dept.name} already exists`);
  if (args.dryRun) { if (!existing || keptSettings.kept.length) say(`  would update ${ANSWERS_FILE}`); }
  else writeAnswers(ANSWERS_FILE, next);

  ensureDepartment(ctx, mainDir, dept);
  ctx.put(join(mainDir, CONFIG_PATH), configJson(next), CONFIG_PATH);
  ensureLabels(ctx, mainRepo, [deptLabel(dept.name)]);
  if (commitAll(ctx, mainDir, `Add the ${dept.title} department`, next.admin)) finishRepo(ctx, mainDir, args.push);
  else if (!args.dryRun) say('  nothing to commit (already up to date)');
  if (args.dryRun) say('Dry run finished. Nothing was changed.');
  return 0;
}

main().then((c) => { process.exitCode = c; }, (e) => {
  process.stderr.write(`add-department failed: ${e.message}\n`);
  process.exitCode = 1;
});
