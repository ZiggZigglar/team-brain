#!/usr/bin/env node
// Daily sweep (run by .github/workflows/sweep.yml). No AI. Two jobs:
//
//   1. Undo window: an `undo-window` issue older than thresholds.undoWindowDays (7) loses
//      the label. No answer means Keep. Age is measured from the `at` timestamp in the
//      issue's `applied` comment block (falls back to the issue's creation time).
//   2. Approval timeout: an open `pending-approval` issue older than
//      thresholds.approvalTimeoutDays (28) gets the label `timed-out`, a comment with a
//      `timeout` machine block and a log line `... timed out by <champion>: <note>`. It stays
//      open and pending: the champion can still approve, and the digest lists `timed-out`
//      issues. Age is measured from the issue's creation time (when the request was made).
//
// Safe to run twice: kept issues lose the label once, timed-out issues are skipped.
// Usage: node sweep.mjs [--push] [--remote origin] [--today D] [--now ISO] [--out file]
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseIssueBody } from './lib/issue-body.mjs';
import { loadSettings, resolveToday, parseArgs } from './lib/settings.mjs';
import { publish } from './lib/publish.mjs';
import { git } from './lib/git.mjs';
import { commitLog } from './approval.mjs';
import {
  listIssues, editLabels, comment, ensureLabels, marker, readMarkers, actorName, logLine, isoNoMs,
  WINDOW_LABEL, TIMED_OUT_LABEL,
} from './lib/approvals.mjs';

const DAY = 86400000;

/** @returns {{ kept: number[], timedOut: { issue: number, department: string, note: string }[] }} */
export function runSweep(root, { push = false, remote = 'origin', env, now = new Date(), today, guard } = {}) {
  const settings = loadSettings(root);
  today ??= resolveToday(undefined, settings.timezone, now);
  const { undoWindowDays, approvalTimeoutDays } = settings.thresholds;
  ensureLabels(root, env, [WINDOW_LABEL, TIMED_OUT_LABEL]);

  const kept = [];
  for (const issue of listIssues(root, env, { state: 'all', label: WINDOW_LABEL })) {
    const applied = readMarkers(issue.comments, 'applied').at(-1);
    const start = new Date(applied ? applied.fields.at : issue.createdAt).getTime();
    if (!Number.isFinite(start) || now.getTime() < start + undoWindowDays * DAY) continue;
    comment(root, env, issue.number, `The ${undoWindowDays} day undo window has ended, so this change is kept.`);
    editLabels(root, env, issue, { remove: [WINDOW_LABEL] });
    kept.push(issue.number);
  }

  const timedOut = [];
  for (const issue of listIssues(root, env, { state: 'open', label: 'pending-approval' })) {
    if (issue.labels.includes(TIMED_OUT_LABEL)) continue;
    if (now.getTime() < new Date(issue.createdAt).getTime() + approvalTimeoutDays * DAY) continue;
    const m = parseIssueBody(issue.body);
    comment(root, env, issue.number, `${marker('timeout', { at: isoNoMs(now) })}\nNo answer after ${approvalTimeoutDays} days. This change is still waiting; it can be approved or rejected at any time. It is listed in the weekly digest.`);
    editLabels(root, env, issue, { add: [TIMED_OUT_LABEL] });
    timedOut.push({ issue: issue.number, department: m?.department ?? '', note: m?.note ?? '' });
  }

  const logged = timedOut.filter((t) => t.department && t.note);
  if (logged.length) {
    publish(root, { push, remote, env, guard }, ({ root: r }) => {
      const G = (args) => git(r, args, env);
      for (const t of logged) {
        const by = actorName(settings, t.department, '');
        commitLog(G, r, { department: t.department, date: today, line: logLine({ date: today, issue: t.issue, verb: 'timed out', by, note: t.note }) });
      }
      return { status: 'logged' };
    });
  }
  return { kept, timedOut };
}

function main(argv) {
  const { flags } = parseArgs(argv, ['remote', 'today', 'now', 'out']);
  const res = runSweep('.', {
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
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { process.stderr.write(`${e.message}\n`); process.exitCode = 2; }
}
