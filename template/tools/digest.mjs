#!/usr/bin/env node
// Weekly digest for the admin, Monday 8 AM company time (no AI). Everything is counted from
// real data, never from model text:
//   - changes per department: the git diff of departments/<d> (and company/) over the last
//     7 days, counted with diffCounts (facts added, replaced, marked stale, archived)
//   - approvals: open `pending-approval` issues from gh, those waiting more than
//     thresholds.pendingFlagDays (3), and open `timed-out` issues
//   - stale facts: counted in the current notes (the [stale] marker, or older than staleDays)
//   - refused and quarantined items: ids and rule names from the editor's run records
//     (.editor/runs/<night>.json and same-night reruns <night>-2.json, ...) of the week, so an
//     admin can spot an editor that refuses too much
// and posted to Teams as cards/digest.json.
//
// Usage: node digest.mjs [--root .] [--dry-run] [--now <iso>] [--today D] [--repo-url <https url>]
//          [--summary-file <path>]
//          [--mark]   also write and commit this week's marker .editor/digests/<today>.json
//        node digest.mjs gate --event <name> [--now <iso>]    step output run=true on Monday 8 or
//                     9 AM company time (9 covers a late cron) unless this week's marker exists;
//                     manual runs always go
// The webhook is the TEAMS_WEBHOOK_URL environment variable (a GitHub secret); without it the
// digest is still built (and written to the job summary) and the post is skipped with a log line.
// Email mode (notices.channel "email"): the digest is emailed to the admin from the shared
// mailbox instead (tools/lib/mail.mjs, secrets MAIL_TENANT_ID, MAIL_CLIENT_ID, MAIL_CLIENT_SECRET).
import { readFileSync, existsSync, appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git, run, diffCounts } from './lib/git.mjs';
import { listNoteFiles, listDepartments } from './lib/notes.mjs';
import { parseLine, isStale } from './lib/lines.mjs';
import { addDays, isIsoDate } from './lib/dates.mjs';
import { loadSettings, resolveToday, parseArgs } from './lib/settings.mjs';
import { CONFIG_PATH } from './lib/config.mjs';
import { listIssues, TIMED_OUT_LABEL } from './lib/approvals.mjs';
import { refusedEntries } from './lib/refused.mjs';
import { fillCard, postCard } from './lib/cards.mjs';
import { createMailer, mailCreds, missingMailSecrets, digestEmail } from './lib/mail.mjs';
import { isEditorWindow, localWeekday, zonedTime } from './lib/schedule.mjs';
import { runFiles } from './lib/runs.mjs';
import { setOutput } from './lib/output.mjs';

const DAY = 86400000;
const NOT_NOTES = /(^|\/)(INDEX|RULES|README)\.md$|\/log\//;
const WINDOW_DAYS = 7;
const DIGEST_HOUR = 8;

function companyName(root) {
  try {
    const c = JSON.parse(readFileSync(join(root, CONFIG_PATH), 'utf8'))?.company;
    return typeof c === 'string' && c.trim() ? c.trim() : 'The company';
  } catch { return 'The company'; }
}

function weekChanges(root, since, scopes, env) {
  const before = git(root, ['rev-list', '-1', `--before=${since.toISOString()}`, 'HEAD'], env);
  // No commit before the window (a young repo): compare with the empty tree, so everything counts.
  const left = before || run('git', ['mktree'], { cwd: root, env, input: '' });
  const out = {};
  for (const scope of scopes) {
    const path = scope === 'company' ? 'company' : `departments/${scope}`;
    const diff = git(root, ['diff', '--no-renames', '--unified=0', left, 'HEAD', '--', path], env);
    const names = git(root, ['diff', '--no-renames', '--name-only', left, 'HEAD', '--', path], env).split('\n').filter((n) => n.endsWith('.md') && !NOT_NOTES.test(n));
    const commits = Number(git(root, before ? ['rev-list', '--count', `${before}..HEAD`, '--', path] : ['rev-list', '--count', 'HEAD', '--', path], env));
    const c = diffCounts(diff);
    out[scope] = { added: c.added, superseded: c.superseded, staleMarked: c.staleMarked, archived: c.archived, commits, notes: names };
  }
  return out;
}

const deptOf = (issue) => issue.labels.find((l) => l.startsWith('dept:'))?.slice(5) ?? '';

function approvals(root, env, now, flagDays) {
  const pending = listIssues(root, env, { state: 'open', label: 'pending-approval' });
  const timedOut = listIssues(root, env, { state: 'open', label: TIMED_OUT_LABEL });
  const age = (i) => now.getTime() - new Date(i.createdAt).getTime();
  const row = (i) => ({ number: i.number, department: deptOf(i), days: Math.floor(age(i) / DAY) });
  return {
    pendingCount: pending.length,
    flagDays,
    overdue: pending.filter((i) => age(i) > flagDays * DAY).map(row).sort((a, b) => a.number - b.number),
    timedOut: timedOut.map(row).sort((a, b) => a.number - b.number),
  };
}

function staleFacts(root, today, staleDays) {
  const facts = [];
  for (const path of listNoteFiles(root)) {
    for (const line of readFileSync(join(root, path), 'utf8').split(/\r?\n/)) {
      const p = parseLine(line);
      if (p && p.kind === 'fact' && (p.stale || isStale(p, today, staleDays))) facts.push({ path, date: p.date, author: p.author, text: p.text });
    }
  }
  const per = new Map();
  for (const f of facts) per.set(f.path, (per.get(f.path) ?? 0) + 1);
  const notes = [...per].map(([path, count]) => ({ path, count })).sort((a, b) => b.count - a.count || (a.path < b.path ? -1 : 1));
  return { count: facts.length, notes, facts };
}

function refusedItems(root, from, today) {
  const dir = join(root, '.editor', 'runs');
  const items = [];
  let count = 0;
  if (!existsSync(dir)) return { count, items };
  for (const { name: f, night } of runFiles(root)) {
    // `from` is the night of the previous digest day: its 2 AM run came before that digest, so it was reported then.
    if (!isIsoDate(night) || night <= from || night > today) continue;
    let rec;
    try { rec = JSON.parse(readFileSync(join(dir, f), 'utf8')); } catch { continue; }
    const r = refusedEntries(rec);
    count += r.total;
    for (const i of r.items) items.push({ night, ...i });
  }
  return { count, items };
}

/** Everything the digest says, as plain data. */
export function buildDigest(root, { env, now = new Date(), today } = {}) {
  const settings = loadSettings(root);
  today ??= resolveToday(undefined, settings.timezone, now);
  const from = addDays(today, -WINDOW_DAYS);
  const depts = [...new Set([...listDepartments(root), ...settings.departments.map((d) => d?.name).filter((n) => typeof n === 'string')])].sort();
  // The previous digest ran at 8 AM company time on `from`; changes after that moment are new.
  const since = zonedTime(settings.timezone, from, DIGEST_HOUR, 0);
  const changes = weekChanges(root, since, [...depts, 'company'], env);
  return {
    company: companyName(root), today, from,
    changes,
    approvals: approvals(root, env, now, settings.thresholds.pendingFlagDays),
    stale: staleFacts(root, today, settings.thresholds.staleDays),
    refused: refusedItems(root, from, today),
  };
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function changeLine(c) {
  const parts = [];
  if (c.added) parts.push(`${c.added} added`);
  if (c.superseded) parts.push(`${c.superseded} replaced`);
  if (c.staleMarked) parts.push(`${c.staleMarked} marked stale`);
  if (c.archived) parts.push(`${c.archived} archived`);
  return parts.join(', ');
}

const short = (p) => p.replace(/^departments\//, '');

/** The filled digest card. `repoUrl` is the https address the button opens. */
/** The two short summary lines the card and the email share. */
function summaries(d) {
  const changed = Object.entries(d.changes).map(([scope, c]) => [scope, changeLine(c)]).filter(([, l]) => l);
  return {
    changesSummary: changed.length ? changed.map(([s, l]) => `${s}: ${l}`).join('; ') : 'no changes',
    staleSummary: d.stale.notes.length ? d.stale.notes.map((n) => `${short(n.path)} (${n.count})`).join(', ') : 'none',
  };
}

/** The digest email for the admin: { subject, html }. */
export const digestMail = (d, { repoUrl }) => digestEmail(d, { repoUrl, ...summaries(d) });

export function digestCard(d, { repoUrl }) {
  const { changesSummary, staleSummary } = summaries(d);
  return fillCard('digest', {
    company: d.company, week: d.today,
    pendingCount: d.approvals.pendingCount, overdueCount: d.approvals.overdue.length, pendingFlagDays: d.approvals.flagDays,
    timedOutCount: d.approvals.timedOut.length, staleCount: d.stale.count, refusedCount: d.refused.count,
    changesSummary, staleSummary,
    refusedIds: d.refused.items,
    repoUrl,
  });
}

/** A fuller version for the job summary (note paths, issue numbers, ids and rule names; no refused text). */
export function digestMarkdown(d) {
  const L = [`# Weekly digest: ${d.company}, week of ${d.today}`, '', `Window: ${d.from} to ${d.today}.`, '', '## Changes this week'];
  const changed = Object.entries(d.changes).filter(([, c]) => changeLine(c));
  if (!changed.length) L.push('- No changes this week.');
  for (const [scope, c] of changed) L.push(`- ${scope}: ${changeLine(c)} (${plural(c.commits, 'commit')}; ${c.notes.map((n) => n.split('/').at(-1)).join(', ') || 'no notes'})`);
  const a = d.approvals;
  const overdue = a.overdue.map((i) => `#${i.number} (${i.department || 'no department'}, ${plural(i.days, 'day')}${a.timedOut.some((t) => t.number === i.number) ? ', timed out' : ''})`);
  L.push('', '## Approvals', `- Waiting for a champion: ${a.pendingCount}`, `- Waiting over ${a.flagDays} days: ${a.overdue.length}${overdue.length ? `: ${overdue.join(', ')}` : ''}`,
    `- Timed out: ${a.timedOut.length}${a.timedOut.length ? `: ${a.timedOut.map((i) => `#${i.number} (${i.department || 'no department'})`).join(', ')}` : ''}`);
  L.push('', `## Stale facts (${d.stale.count})`);
  if (!d.stale.count) L.push('- None.');
  for (const f of d.stale.facts) L.push(`- ${f.path}: ${f.date} (${f.author}): ${f.text.length > 80 ? `${f.text.slice(0, 77)}...` : f.text}`);
  L.push('', `## Refused or quarantined (${d.refused.count})`);
  if (!d.refused.count) L.push('- None.');
  for (const i of d.refused.items) L.push(`- ${i.night} ${i.id}: ${i.rules.join(', ')}${i.sources ? ` (${i.sources.length === 1 ? 'item' : 'items'} ${i.sources.join(', ')})` : ''}`);
  if (d.refused.count > d.refused.items.length) L.push(`- ${d.refused.count - d.refused.items.length} more entries had no usable id.`);
  return `${L.join('\n')}\n`;
}

function defaultRepoUrl(env) {
  const server = env.GITHUB_SERVER_URL, repo = env.GITHUB_REPOSITORY;
  return server && repo ? `${server.replace(/\/+$/, '')}/${repo}/issues` : null;
}

/**
 * Build the digest, write the job summary, and post the card.
 * @returns {{ digest: object, card: object, posted: boolean }}
 */
export async function runDigest(root, { env = process.env, now = new Date(), today, webhookUrl, repoUrl, fetch, sleep, log = (l) => process.stdout.write(`${l}\n`), dryRun = false, summaryFile } = {}) {
  const digest = buildDigest(root, { env, now, today });
  const url = repoUrl ?? defaultRepoUrl(env);
  if (!url) throw new Error('No repository address for the card button: set GITHUB_REPOSITORY (and GITHUB_SERVER_URL) or pass --repo-url.');
  const card = digestCard(digest, { repoUrl: url });
  const md = digestMarkdown(digest);
  if (summaryFile) appendFileSync(summaryFile, `${md}\n`);
  const settings = loadSettings(root);
  if (settings.notices.channel === 'email') {
    const mail = digestMail(digest, { repoUrl: url });
    if (dryRun) { log(`Would email ${settings.adminEmail || 'the admin'}: ${mail.subject}`); log(md); return { digest, card, mail, posted: false }; }
    const missing = missingMailSecrets(env);
    if (missing.length) { log(`::warning::Email notices are on but ${missing.join(', ')} is not set; the digest was not emailed (see the job summary).`); return { digest, card, mail, posted: false }; }
    if (!settings.adminEmail) { log('::warning::admin.email is not a valid address; the digest was not emailed.'); return { digest, card, mail, posted: false }; }
    await createMailer({ mailbox: settings.notices.mailbox, creds: mailCreds(env), fetch, sleep }).sendMail({ to: settings.adminEmail, ...mail });
    log(`Digest for the week of ${digest.today} emailed to the admin.`);
    return { digest, card, mail, posted: true };
  }
  if (dryRun) {
    log(JSON.stringify(card, null, 2));
    log(md);
    return { digest, card, posted: false };
  }
  if (!webhookUrl) {
    log('TEAMS_WEBHOOK_URL is not set; the digest was not posted to Teams (see the job summary).');
    return { digest, card, posted: false };
  }
  await postCard(webhookUrl, card, { fetch });
  log(`Digest for the week of ${digest.today} posted to Teams.`);
  return { digest, card, posted: true };
}

export const markerPath = (day) => `.editor/digests/${day}.json`;

/**
 * Scheduled runs go on Monday at 8 or 9 AM company time (9 lets a late cron through), but only
 * once a week: the marker written after a digest makes the second cron skip. Manual runs always go.
 */
export function digestGate(root, { event, timezone, now = new Date(), day }) {
  if (event === 'workflow_dispatch') return { run: true, message: `Building the weekly digest for ${day} (manual run).` };
  if (localWeekday(timezone, now) !== 1 || !isEditorWindow(timezone, now, DIGEST_HOUR)) return { run: false, message: `Not Monday 8 or 9 AM in ${timezone}; skipping.` };
  if (existsSync(join(root, markerPath(day)))) return { run: false, message: `The digest for ${day} was already sent; skipping.` };
  return { run: true, message: `Building the weekly digest for ${day}.` };
}

/** This week's marker (dates and a flag only), committed so the workflow can push it. */
export function writeMarker(root, day, posted, env) {
  const rel = markerPath(day);
  mkdirSync(join(root, '.editor', 'digests'), { recursive: true });
  writeFileSync(join(root, rel), `${JSON.stringify({ week: day, posted: posted === true })}\n`);
  git(root, ['add', '--', rel], env);
  if (git(root, ['diff', '--cached', '--name-only'], env) !== '') git(root, ['commit', '-q', '-m', `brain: weekly digest ${day}`], env);
}

async function main(argv) {
  const { positional, flags } = parseArgs(argv, ['root', 'event', 'now', 'today', 'repo-url', 'summary-file']);
  const root = typeof flags.root === 'string' ? flags.root : '.';
  const now = typeof flags.now === 'string' ? new Date(flags.now) : new Date();
  const settings = loadSettings(root);
  const day = resolveToday(undefined, settings.timezone, now);
  if (positional[0] === 'gate') {
    const g = digestGate(root, { event: flags.event, timezone: settings.timezone, now, day });
    setOutput({ run: g.run });
    process.stdout.write(`${g.message}\n`);
    return 0;
  }
  const res = await runDigest(root, {
    now, today: typeof flags.today === 'string' ? flags.today : undefined,
    webhookUrl: process.env.TEAMS_WEBHOOK_URL, repoUrl: typeof flags['repo-url'] === 'string' ? flags['repo-url'] : undefined,
    dryRun: flags['dry-run'] === true,
    summaryFile: typeof flags['summary-file'] === 'string' ? flags['summary-file'] : process.env.GITHUB_STEP_SUMMARY,
  });
  if (flags.mark === true) writeMarker(root, res.digest.today, res.posted);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { process.stderr.write(`${e.message}\n`); process.exitCode = 1; });
}
