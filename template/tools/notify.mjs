#!/usr/bin/env node
// Teams notices after the nightly run (no AI). Reads the night's run record
// (.editor/runs/<night>.json, written by nightly.mjs) and the GitHub issues it names, and posts:
//   - ONE `refused-alert` card to the admin channel when items were quarantined or refused:
//     item ids and rule names only, never any text;
//   - ONE `fyi` card per department that had changes merged automatically: it names the
//     department's champion and links to the issues (each change can be undone from its issue).
// Both go to the webhook in TEAMS_WEBHOOK_URL (a GitHub secret). Without it the tool logs one
// line and exits 0, so companies that do not use Teams are unaffected. A failed post is a
// workflow warning (HTTP status only, never the URL) and does not stop the other cards.
//
// Usage: node notify.mjs [--root .] [--night YYYY-MM-DD] [--dry-run] [--repo-url <https url>] [--run-url <https url>]
// In Actions the addresses come from GITHUB_SERVER_URL, GITHUB_REPOSITORY and GITHUB_RUN_ID.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fillCard, postCard } from './lib/cards.mjs';
import { SAFE_ID } from './lib/proposals.mjs';
import { viewIssue } from './lib/approvals.mjs';
import { issueTitle } from './lib/issue-body.mjs';
import { loadSettings, resolveToday, parseArgs } from './lib/settings.mjs';
import { isIsoDate } from './lib/dates.mjs';
import { CONFIG_PATH } from './lib/config.mjs';

const RULE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const issueNumber = (url) => /^https:\/\/[^\s?#]+\/issues\/(\d+)$/.exec(String(url ?? ''))?.[1] ?? null;

function adminName(root) {
  try { return JSON.parse(readFileSync(join(root, CONFIG_PATH), 'utf8'))?.admin?.name || 'the admin'; } catch { return 'the admin'; }
}

function refusedEntries(record) {
  const all = [...(Array.isArray(record.quarantined) ? record.quarantined : []), ...(Array.isArray(record.refused) ? record.refused : [])];
  const items = [];
  for (const e of all) {
    if (typeof e?.id !== 'string' || !SAFE_ID.test(e.id)) continue;
    const rules = (Array.isArray(e.rules) ? e.rules : []).filter((r) => typeof r === 'string' && RULE.test(r));
    items.push({ id: e.id, rules: rules.length ? rules : ['unknown'] });
  }
  return { total: all.length, items };
}

function mergedByDepartment(record) {
  const by = new Map();
  for (const c of Array.isArray(record.changes) ? record.changes : []) {
    if (c?.merged !== true || typeof c.department !== 'string') continue;
    if (!by.has(c.department)) by.set(c.department, []);
    by.get(c.department).push(c);
  }
  return [...by].sort((a, b) => (a[0] < b[0] ? -1 : 1));
}

function titleFor(root, env, c, number) {
  if (number) {
    try {
      const t = viewIssue(root, env, number).title;
      if (typeof t === 'string' && t.trim()) return t;
    } catch { /* fall back to the plain description */ }
  }
  try { return issueTitle(c); } catch { return `[${c.department}] A change`; }
}

/**
 * Build and post the night's cards.
 * @returns {{ posted: number, failed: number, cards: object[] }}
 */
export async function notify(root, { night, env = process.env, webhookUrl, repoUrl, runUrl, fetch, log = (l) => process.stdout.write(`${l}\n`), dryRun = false } = {}) {
  const settings = loadSettings(root);
  night ??= resolveToday(undefined, settings.timezone);
  if (!isIsoDate(night)) throw new Error('--night must be a date like 2026-12-10');
  const file = join(root, '.editor', 'runs', `${night}.json`);
  if (!existsSync(file)) { log(`No run record for ${night}; no Teams cards to post.`); return { posted: 0, failed: 0, cards: [] }; }
  const record = JSON.parse(readFileSync(file, 'utf8'));
  if (!dryRun && !webhookUrl) { log('TEAMS_WEBHOOK_URL is not set; no Teams cards were posted.'); return { posted: 0, failed: 0, cards: [] }; }

  const base = (repoUrl ?? (env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}` : '')).replace(/\/+$/, '');
  const run = runUrl ?? (base ? `${base}/actions${env.GITHUB_RUN_ID ? `/runs/${env.GITHUB_RUN_ID}` : ''}` : '');
  const cards = [];
  const build = (name, data) => {
    try { cards.push(fillCard(name, data)); } catch (e) { log(`::warning::Could not build the ${name} card: ${e.message}`); }
  };

  const refused = refusedEntries(record);
  if (refused.total > 0 && refused.items.length > 0) {
    build('refused-alert', { night, itemCount: refused.total, items: refused.items, runUrl: run });
  }

  for (const [department, changes] of mergedByDepartment(record)) {
    const champion = settings.departments.find((d) => d?.name === department)?.champion?.name || adminName(root);
    const parts = changes.map((c) => {
      const n = issueNumber(c.issue);
      return `${titleFor(root, env, c, n)}${n ? ` (#${n})` : ''}`;
    });
    const numbers = changes.map((c) => issueNumber(c.issue)).filter(Boolean);
    const issueUrl = numbers.length === 1 && changes.length === 1
      ? changes[0].issue
      : base ? `${base}/issues?q=${encodeURIComponent(`is:issue label:fyi label:"dept:${department}"`)}` : '';
    build('fyi', { department, champion, night, changeCount: changes.length, summary: parts.join('; '), issueUrl });
  }

  if (dryRun) {
    for (const c of cards) log(JSON.stringify(c, null, 2));
    return { posted: 0, failed: 0, cards };
  }
  let posted = 0, failed = 0;
  for (const card of cards) {
    try { await postCard(webhookUrl, card, { fetch }); posted++; } catch (e) { failed++; log(`::warning::${e.message}`); }
  }
  log(`Teams: ${posted} card(s) posted${failed ? `, ${failed} failed` : ''} for ${night}.`);
  return { posted, failed, cards };
}

async function main(argv) {
  const { flags } = parseArgs(argv, ['root', 'night', 'repo-url', 'run-url']);
  await notify(typeof flags.root === 'string' ? flags.root : '.', {
    night: typeof flags.night === 'string' ? flags.night : undefined,
    webhookUrl: process.env.TEAMS_WEBHOOK_URL,
    repoUrl: typeof flags['repo-url'] === 'string' ? flags['repo-url'] : undefined,
    runUrl: typeof flags['run-url'] === 'string' ? flags['run-url'] : undefined,
    dryRun: flags['dry-run'] === true,
  });
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { process.stderr.write(`${e.message}\n`); process.exitCode = 1; });
}
