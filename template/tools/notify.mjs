#!/usr/bin/env node
// Teams notices after the nightly run (no AI). Reads the night's run record
// (.editor/runs/<night>.json, written by nightly.mjs; for a same-night rerun the newest one,
// <night>-2.json and so on) and the GitHub issues it names, and posts:
//   - ONE `refused-alert` card to the admin channel when items were quarantined or refused:
//     item ids and rule names only, never any text;
//   - ONE `fyi` card per department that had changes merged automatically: it names the
//     department's champion and links to the issues (each change can be undone from its issue).
// Both go to the webhook in TEAMS_WEBHOOK_URL (a GitHub secret). Without it the tool logs one
// line and exits 0, so companies that do not use Teams are unaffected. A failed post is a
// workflow warning (HTTP status only, never the URL) and does not stop the other cards.
//
// Email mode (config notices.channel = "email"): the same notices go out as email from the shared
// mailbox instead (tools/lib/mail.mjs; secrets MAIL_TENANT_ID, MAIL_CLIENT_ID, MAIL_CLIENT_SECRET),
// and no Teams card is posted:
//   - the refused alert to the admin (ids and rule names only);
//   - one approval request per waiting change of the night to its department champion (reply
//     APPROVE or REJECT), with a one-time code recorded on the issue (email-request block);
//   - one FYI per merged change to its champion (reply UNDO within the undo window), with its
//     own code (email-fyi block), so each reply maps to exactly one issue.
// A rerun sends nothing twice: an issue that already has a live code of that kind is skipped.
// An FYI whose email failed is sent again by the daily sweep (sweep.mjs, job 4), which also
// skips any issue that already has a live FYI code.
// A failed email is a workflow warning (HTTP status only) and does not stop the others.
//
// Usage: node notify.mjs [--root .] [--night YYYY-MM-DD] [--dry-run] [--repo-url <https url>] [--run-url <https url>]
// In Actions the addresses come from GITHUB_SERVER_URL, GITHUB_REPOSITORY and GITHUB_RUN_ID.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fillCard, postCard } from './lib/cards.mjs';
import { refusedEntries } from './lib/refused.mjs';
import { viewIssue } from './lib/approvals.mjs';
import { issueTitle, parseIssueBody } from './lib/issue-body.mjs';
import { createMailer, mailCreds, mailProblem, refusedEmail, requestEmail, fyiEmail, sentCodes, sendCodedEmail, safeMessage } from './lib/mail.mjs';
import { loadSettings, resolveToday, parseArgs } from './lib/settings.mjs';
import { isIsoDate } from './lib/dates.mjs';
import { CONFIG_PATH } from './lib/config.mjs';
import { latestRunPath } from './lib/runs.mjs';

const issueNumber = (url) => /^https:\/\/[^\s?#]+\/issues\/(\d+)$/.exec(String(url ?? ''))?.[1] ?? null;

function adminName(root) {
  try { return JSON.parse(readFileSync(join(root, CONFIG_PATH), 'utf8'))?.admin?.name || 'the admin'; } catch { return 'the admin'; }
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
export async function notify(root, { night, env = process.env, webhookUrl, repoUrl, runUrl, fetch, sleep, now = new Date(), log = (l) => process.stdout.write(`${l}\n`), dryRun = false } = {}) {
  const settings = loadSettings(root);
  night ??= resolveToday(undefined, settings.timezone);
  if (!isIsoDate(night)) throw new Error('--night must be a date like 2026-12-10');
  const rel = latestRunPath(root, night);
  const file = rel ? join(root, rel) : null;
  if (!file || !existsSync(file)) { log(`No run record for ${night}; no Teams cards to post.`); return { posted: 0, failed: 0, cards: [] }; }
  const record = JSON.parse(readFileSync(file, 'utf8'));
  const base = (repoUrl ?? (env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}` : '')).replace(/\/+$/, '');
  const run = runUrl ?? (base ? `${base}/actions${env.GITHUB_RUN_ID ? `/runs/${env.GITHUB_RUN_ID}` : ''}` : '');
  if (settings.notices.channel === 'email') return notifyByEmail(root, { record, night, settings, env, run, fetch, sleep, now, log, dryRun });
  if (!dryRun && !webhookUrl) { log('TEAMS_WEBHOOK_URL is not set; no Teams cards were posted.'); return { posted: 0, failed: 0, cards: [] }; }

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

const championOf = (settings, department) => settings.departments.find((d) => d?.name === department)?.champion ?? null;

/**
 * Email version of the night's notices (see the top of this file).
 * @returns {{ posted: 0, failed: number, cards: [], emails: { kind: string, issue: number|null, to: string }[] }}
 */
export async function notifyByEmail(root, { record, night, settings, env, run, fetch, sleep, now = new Date(), log, dryRun = false }) {
  const emails = [];
  const done = { posted: 0, failed: 0, cards: [], emails };
  const problem = mailProblem(settings, env, 'no email');
  if (problem && (!dryRun || !settings.notices.mailbox)) { log(problem); return done; }
  // The workflow passes vars.TEAM_BRAIN_MAIL; setup sets it to "true" in email mode. Without it
  // the 15-minute reply reader is switched off and no APPROVE, REJECT or UNDO reply is read.
  if (env?.TEAM_BRAIN_MAIL !== 'true') log('::warning::notices.channel is email but the repo variable TEAM_BRAIN_MAIL is not "true", so the Email replies workflow is off and champions\' replies are not read. Rerun setup after changing the channel (it sets the variable), or set TEAM_BRAIN_MAIL to true in the repo settings.');
  const mailer = dryRun ? { sendMail: async () => ({ status: 0 }) } : createMailer({ mailbox: settings.notices.mailbox, creds: mailCreds(env), fetch, sleep });
  const bot = settings.approvals.botLogin;
  const fail = (what, e) => { done.failed++; log(`::warning::${what}: ${safeMessage(e)}`); };

  // 1. Refused alert for the admin: ids and rule names only.
  const refused = refusedEntries(record);
  if (refused.total > 0 && refused.items.length > 0) {
    if (!settings.adminEmail) log('::warning::admin.email is not a valid address; the refused alert was not emailed.');
    else {
      try {
        const mail = refusedEmail({ night, total: refused.total, items: refused.items, runUrl: run });
        if (dryRun) log(`Would email ${settings.adminEmail}: ${mail.subject}`); else await mailer.sendMail({ to: settings.adminEmail, ...mail });
        emails.push({ kind: 'refused', issue: null, to: settings.adminEmail });
      } catch (e) { fail('The refused alert email failed', e); }
    }
  }

  // 2. One email per change: requests for waiting changes, FYIs for merged ones.
  const changes = Array.isArray(record.changes) ? record.changes : [];
  for (const c of changes) {
    const kind = c?.merged === true ? 'fyi' : c?.waits === true ? 'request' : null;
    const n = Number(issueNumber(c?.issue));
    if (!kind || !n) continue;
    try {
      const issue = viewIssue(root, env, n);
      if (kind === 'request' && (!issue.open || !issue.labels.includes('pending-approval'))) continue;
      if (sentCodes(issue.comments, bot).some((k) => k.kind === kind)) continue; // a rerun: already sent
      const meta = parseIssueBody(issue.body);
      if (!meta?.department) { log(`::warning::Issue #${n} has no machine block; no email was sent for it.`); continue; }
      const champion = championOf(settings, meta.department);
      if (!champion || typeof champion.email !== 'string') { log(`::warning::Department ${meta.department} has no champion email; no email was sent for issue #${n}.`); continue; }
      const data = { issue: n, department: meta.department, type: meta.type, note: meta.note, line: meta.line, target: meta.target, champion: champion.name, issueUrl: c.issue, undoDays: settings.thresholds.undoWindowDays };
      const build = (code) => (kind === 'fyi' ? fyiEmail({ ...data, code }) : requestEmail({ ...data, code }));
      if (dryRun) log(`Would email ${champion.email}: ${build('dry-run-code-0').subject}`);
      else await sendCodedEmail({ root, env, issue: n, kind, to: champion.email, build, mailer, now });
      emails.push({ kind, issue: n, to: champion.email });
    } catch (e) { fail(`The ${kind} email for issue #${n} failed`, e); }
  }
  log(`Email: ${emails.length} sent${done.failed ? `, ${done.failed} failed` : ''} for ${night}.`);
  return done;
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
