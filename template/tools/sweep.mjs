#!/usr/bin/env node
// Daily sweep (run by .github/workflows/sweep.yml). No AI. Five jobs:
//
//   0. Re-run labels that never got processed (a dropped or failed workflow run). Labels younger
//      than 60 minutes are left to the live run. A failure on one issue is reported (issue
//      number and error class only) and the sweep goes on.
//   1. Undo window: an `undo-window` issue older than thresholds.undoWindowDays (7) loses
//      the label (and an open FYI issue is closed). No answer means Keep. Age is measured from the `at` timestamp in the
//      issue's `applied` comment block (falls back to the issue's creation time).
//   2. Approval timeout: an open `pending-approval` issue older than
//      thresholds.approvalTimeoutDays (28) gets the label `timed-out`, a comment with a
//      `timeout` machine block and a log line `... timed out by <champion>: <note>`. It stays
//      open and pending: the champion can still approve, and the digest lists `timed-out`
//      issues. Age is measured from the issue's creation time (when the request was made).
//
//   3. Champion nudge: an open `pending-approval` issue (not `timed-out`) that has waited at
//      least thresholds.pendingFlagDays (3) days, and fewer than approvalTimeoutDays, gets the
//      label `nudge-due` and a `nudge` machine block (`at`, `count`). The next nudge comes
//      thresholds.nudgeEveryDays (7) days after the last one. The channel (Power Automate in
//      Teams) sends the reminder and removes the label. Nothing is nudged on the run that
//      marks it timed out, nor afterwards.
//      Email mode (notices.channel "email"): runSweep adds no label and writes no nudge block;
//      it only returns the due reminders (with their `count`). sweep() then emails each one
//      (a new one-time code, email-nudge block, see lib/mail.mjs) and writes the nudge block
//      only after the email went out, so a failed email is tried again on the next run.
//      A `nudge-due` label left over from Teams mode is removed.
//
//   4. Undo emails (email mode only, in sweep()): every issue with the `undo-window` label whose
//      window has not ended, that was not undone and has no live `email-fyi` code, gets the same
//      FYI email notify sends (reply UNDO), with a fresh code. This covers an FYI whose email
//      failed (its code is dead) and a change approved after waiting, which notify never emails.
//      The live-code check means notify and the sweep never both send for one issue: whichever
//      runs first records the code, and the other skips the issue.
//
// Safe to run twice: kept issues lose the label once, timed-out issues are skipped, and a
// nudged issue is not nudged again until nudgeEveryDays have passed. Both nudge checks allow 12
// hours of slack, so a daily run that starts a little early still counts the day.
// Usage: node sweep.mjs [--push] [--remote origin] [--today D] [--now ISO] [--out file]
import { writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseIssueBody } from './lib/issue-body.mjs';
import { loadSettings, resolveToday, parseArgs } from './lib/settings.mjs';
import { publish } from './lib/publish.mjs';
import { git } from './lib/git.mjs';
import { commitLog, handleApproval } from './approval.mjs';
import { handleUndo } from './revert.mjs';
import { createMailer, mailCreds, mailProblem, nudgeEmail, fyiEmail, sentCodes, sendCodedEmail, safeMessage } from './lib/mail.mjs';
import {
  viewIssue, listIssues, editLabels, comment, closeIssue, ensureLabels, marker, readMarkers, actorName, logLine, logPath, isoNoMs, labelActor,
  WINDOW_LABEL, TIMED_OUT_LABEL, NUDGE_LABEL,
} from './lib/approvals.mjs';

const DAY = 86400000;

/**
 * @returns {{ kept: number[], timedOut: { issue: number, department: string, note: string }[],
 *   reprocessed: { issue: number, label: string, status: string }[],
 *   nudged: { issue: number, department: string, days: number }[] }}
 */
export function runSweep(root, { push = false, remote = 'origin', env, now = new Date(), today, guard, onError = (e) => process.stderr.write(`sweep: could not re-process issue #${e.issue} (${e.label}): ${e.error}\n`) } = {}) {
  const settings = loadSettings(root);
  today ??= resolveToday(undefined, settings.timezone, now);
  const { undoWindowDays, approvalTimeoutDays, pendingFlagDays, nudgeEveryDays } = settings.thresholds;
  const bot = settings.approvals.botLogin;
  ensureLabels(root, env, [WINDOW_LABEL, TIMED_OUT_LABEL, NUDGE_LABEL]);
  const common = { push, remote, env, now, today, guard };

  // 0. Labels whose workflow run was dropped or failed (GitHub keeps only one queued run per
  //    concurrency group, and a run can fail). The actor comes from the label event, so a label
  //    added by a stranger is still refused. Nothing to do until approvals are configured.
  const reprocessed = [];
  const FRESH = 60 * 60 * 1000; // a label younger than this is still the live workflow run's job
  const retryLabel = (issue, label, fn) => {
    try {
      const who = labelActor(root, env, issue.number, label);
      if (!who) return;
      if (who.at && now.getTime() - new Date(who.at).getTime() < FRESH) return;
      reprocessed.push({ issue: issue.number, label, status: fn(who.login).status });
    } catch (e) {
      const entry = { issue: issue.number, label, error: e?.constructor?.name ?? 'Error' };
      reprocessed.push({ issue: issue.number, label, status: 'error' });
      onError(entry);
    }
  };
  if (settings.approvals.serviceAccount) {
    for (const label of ['approved', 'rejected']) {
      for (const issue of listIssues(root, env, { state: 'open', label })) {
        retryLabel(issue, label, (sender) => handleApproval(root, { ...common, issue: issue.number, label, sender }));
      }
    }
    for (const issue of listIssues(root, env, { state: 'all', label: 'undo' })) {
      retryLabel(issue, 'undo', (sender) => handleUndo(root, { ...common, issue: issue.number, sender }));
    }
  }

  // 1. Undo windows that ended: no answer means Keep. Open FYI issues are closed too.
  const kept = [];
  for (const issue of listIssues(root, env, { state: 'all', label: WINDOW_LABEL })) {
    const applied = readMarkers(issue.comments, 'applied', bot).at(-1);
    const start = new Date(applied ? applied.fields.at : issue.createdAt).getTime();
    if (!Number.isFinite(start) || now.getTime() < start + undoWindowDays * DAY) continue;
    comment(root, env, issue.number, `The ${undoWindowDays} day undo window has ended, so this change is kept.`);
    editLabels(root, env, issue, { remove: [WINDOW_LABEL] });
    if (issue.open && issue.labels.includes('fyi')) closeIssue(root, env, issue.number, 'completed');
    kept.push(issue.number);
  }

  // 2. Approvals that waited too long. The log line is committed first; the labels follow, so a
  //    failed log stops the sweep with nothing marked. A rerun skips lines that are already there.
  const due = [];
  for (const issue of listIssues(root, env, { state: 'open', label: 'pending-approval' })) {
    if (issue.labels.includes(TIMED_OUT_LABEL)) continue;
    if (now.getTime() < new Date(issue.createdAt).getTime() + approvalTimeoutDays * DAY) continue;
    const m = parseIssueBody(issue.body);
    due.push({ issue, info: { issue: issue.number, department: m?.department ?? '', note: m?.note ?? '' } });
  }
  const logged = due.map((d) => d.info).filter((t) => t.department && t.note);
  if (logged.length) {
    const res = publish(root, { push, remote, env, guard }, ({ root: r }) => {
      const G = (args) => git(r, args, env);
      for (const t of logged) {
        const file = join(r, logPath(t.department, today));
        if (existsSync(file) && readFileSync(file, 'utf8').includes(`#${t.issue} timed out by`)) continue;
        const by = actorName(settings, t.department, '');
        commitLog(G, r, { department: t.department, date: today, line: logLine({ date: today, issue: t.issue, verb: 'timed out', by, note: t.note }) });
      }
      return { status: 'logged' };
    });
    if (res.status !== 'logged') throw new Error(`The sweep could not write the approval log (${(res.rules ?? [res.status]).join(', ')}); nothing was marked timed out.`);
  }
  const timedOut = [];
  for (const { issue, info } of due) {
    comment(root, env, issue.number, `${marker('timeout', { at: isoNoMs(now) })}\nNo answer after ${approvalTimeoutDays} days. This change is still waiting; it can be approved or rejected at any time. It is listed in the weekly digest.`);
    editLabels(root, env, issue, { add: [TIMED_OUT_LABEL] });
    timedOut.push(info);
  }

  // 3. Reminders for the champion. Skips issues that are (or just became) timed out.
  const nudged = [];
  const email = settings.notices.channel === 'email';
  const justTimedOut = new Set(timedOut.map((t) => t.issue));
  const SLACK = 12 * 60 * 60 * 1000; // the daily cron drifts by minutes; do not lose a day to it
  for (const issue of listIssues(root, env, { state: 'open', label: 'pending-approval' })) {
    if (issue.labels.includes(TIMED_OUT_LABEL) || justTimedOut.has(issue.number)) continue;
    try {
      if (email && issue.labels.includes(NUDGE_LABEL)) editLabels(root, env, issue, { remove: [NUDGE_LABEL] });
      const created = new Date(issue.createdAt).getTime();
      if (!Number.isFinite(created)) continue;
      const age = now.getTime() - created;
      if (age < pendingFlagDays * DAY - SLACK || age >= approvalTimeoutDays * DAY) continue;
      const last = readMarkers(issue.comments, 'nudge', bot)
        .map((m) => ({ at: new Date(m.fields.at).getTime(), count: Number.parseInt(m.fields.count, 10) || 0 }))
        .filter((m) => Number.isFinite(m.at))
        .sort((a, b) => a.at - b.at).at(-1);
      if (last && now.getTime() < last.at + nudgeEveryDays * DAY - SLACK) continue;
      const days = Math.floor(age / DAY);
      const m = parseIssueBody(issue.body);
      if (email) { nudged.push({ issue: issue.number, department: m?.department ?? '', days, count: (last?.count ?? 0) + 1 }); continue; }
      // Label first: a failure between the two leaves a reminder without a marker (one extra
      // nudge at worst), never a marker without a reminder.
      editLabels(root, env, issue, { add: [NUDGE_LABEL] });
      comment(root, env, issue.number, `${marker('nudge', { at: isoNoMs(now), count: (last?.count ?? 0) + 1 })}\nReminder due (label nudge-due): waiting ${days} days.`);
      nudged.push({ issue: issue.number, department: m?.department ?? '', days });
    } catch (e) {
      onError({ issue: issue.number, label: NUDGE_LABEL, error: e?.constructor?.name ?? 'Error' });
    }
  }
  return { kept, timedOut, reprocessed, nudged };
}

/** The issue's GitHub address from a repo address or GITHUB_SERVER_URL and GITHUB_REPOSITORY, or ''. */
function issueLink(env, n, repoUrl) {
  const base = (repoUrl ?? (env?.GITHUB_SERVER_URL && env?.GITHUB_REPOSITORY ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}` : '')).replace(/\/+$/, '');
  return base ? `${base}/issues/${n}` : '';
}

/**
 * Email mode: send the reminders runSweep found, then record each with its nudge block.
 * Returns the issue numbers emailed. A failure on one issue is reported and the rest go on.
 */
export async function emailNudges(root, nudged, { env = process.env, now = new Date(), fetch, sleep, repoUrl, settings = loadSettings(root), onError = (e) => process.stderr.write(`sweep: could not email the reminder for issue #${e.issue}: ${e.error}\n`), log = (l) => process.stdout.write(`${l}\n`) } = {}) {
  if (!nudged.length) return [];
  const problem = mailProblem(settings, env, 'no reminder');
  if (problem) { log(problem); return []; }
  const mailer = createMailer({ mailbox: settings.notices.mailbox, creds: mailCreds(env), fetch, sleep });
  const emailed = [];
  for (const n of nudged) {
    try {
      const issue = viewIssue(root, env, n.issue);
      const meta = parseIssueBody(issue.body);
      const champion = settings.departments.find((d) => d?.name === meta?.department)?.champion;
      if (!meta || typeof champion?.email !== 'string') { onError({ issue: n.issue, error: 'no champion email for the department' }); continue; }
      const data = { issue: n.issue, department: meta.department, type: meta.type, note: meta.note, line: meta.line, target: meta.target, champion: champion.name, days: n.days, issueUrl: issueLink(env, n.issue, repoUrl) };
      await sendCodedEmail({ root, env, issue: n.issue, kind: 'nudge', to: champion.email, build: (code) => nudgeEmail({ ...data, code }), mailer, now });
      comment(root, env, n.issue, `${marker('nudge', { at: isoNoMs(now), count: n.count })}\nReminder emailed to the champion: waiting ${n.days} days.`);
      emailed.push(n.issue);
    } catch (e) {
      onError({ issue: n.issue, error: safeMessage(e) });
    }
  }
  return emailed;
}

/**
 * Email mode, job 4 (see the top of this file): undo emails for changes still in their undo
 * window that have no live FYI code. Returns the issue numbers emailed. A failure on one issue is
 * reported and the rest go on; a failed send marks its code dead, so the next run tries again.
 */
export async function emailUndoNotices(root, { env = process.env, now = new Date(), fetch, sleep, repoUrl, settings = loadSettings(root), onError = (e) => process.stderr.write(`sweep: could not email the undo notice for issue #${e.issue}: ${e.error}\n`), log = (l) => process.stdout.write(`${l}\n`) } = {}) {
  const bot = settings.approvals.botLogin;
  const days = settings.thresholds.undoWindowDays;
  const due = [];
  for (const issue of listIssues(root, env, { state: 'all', label: WINDOW_LABEL })) {
    try {
      if (readMarkers(issue.comments, 'reverted', bot).length) continue;
      const applied = readMarkers(issue.comments, 'applied', bot).at(-1);
      const start = new Date(applied ? applied.fields.at : issue.createdAt).getTime();
      const end = start + days * DAY;
      if (!Number.isFinite(start) || now.getTime() >= end) continue;
      if (sentCodes(issue.comments, bot).some((k) => k.kind === 'fyi')) continue; // notify (or an earlier sweep) sent it
      due.push({ issue, left: Math.max(1, Math.ceil((end - now.getTime()) / DAY)) });
    } catch (e) {
      onError({ issue: issue.number, error: safeMessage(e) });
    }
  }
  if (!due.length) return [];
  const problem = mailProblem(settings, env, 'no undo email');
  if (problem) { log(problem); return []; }
  const mailer = createMailer({ mailbox: settings.notices.mailbox, creds: mailCreds(env), fetch, sleep });
  const emailed = [];
  for (const { issue, left } of due) {
    try {
      const meta = parseIssueBody(issue.body);
      const champion = settings.departments.find((d) => d?.name === meta?.department)?.champion;
      if (!meta || typeof champion?.email !== 'string') { onError({ issue: issue.number, error: 'no champion email for the department' }); continue; }
      const data = {
        issue: issue.number, department: meta.department, type: meta.type, note: meta.note, line: meta.line, target: meta.target,
        champion: champion.name, issueUrl: issueLink(env, issue.number, repoUrl), undoDays: left, approved: !issue.labels.includes('fyi'),
      };
      await sendCodedEmail({ root, env, issue: issue.number, kind: 'fyi', to: champion.email, build: (code) => fyiEmail({ ...data, code }), mailer, now });
      emailed.push(issue.number);
    } catch (e) {
      onError({ issue: issue.number, error: safeMessage(e) });
    }
  }
  return emailed;
}

/**
 * runSweep, then (email mode) the reminder emails and the undo emails. Adds `emailed` (issue
 * numbers reminded) and `undoEmailed` (issue numbers sent an undo email) in email mode.
 */
export async function sweep(root, o = {}) {
  const res = runSweep(root, o);
  const settings = loadSettings(root);
  if (settings.notices.channel !== 'email') return res;
  const mo = { env: o.env, now: o.now, fetch: o.fetch, sleep: o.sleep, repoUrl: o.repoUrl, settings, ...(o.log ? { log: o.log } : {}), ...(o.onError ? { onError: o.onError } : {}) };
  const emailed = await emailNudges(root, res.nudged, mo);
  const undoEmailed = await emailUndoNotices(root, mo);
  return { ...res, emailed, undoEmailed };
}

async function main(argv) {
  const { flags } = parseArgs(argv, ['remote', 'today', 'now', 'out']);
  const res = await sweep('.', {
    push: flags.push === true, remote: typeof flags.remote === 'string' ? flags.remote : 'origin',
    now: typeof flags.now === 'string' ? new Date(flags.now) : new Date(),
    today: typeof flags.today === 'string' ? flags.today : undefined,
  });
  const json = `${JSON.stringify(res)}\n`;
  if (typeof flags.out === 'string') writeFileSync(flags.out, json);
  process.stdout.write(json);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { process.stderr.write(`${e.message}\n`); process.exitCode = 2; });
}
