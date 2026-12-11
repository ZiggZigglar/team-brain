#!/usr/bin/env node
// Act on an `approved` or `rejected` label added to a change issue. No AI.
//
//   approved: re-apply the change from the issue's machine block onto the CURRENT default
//             branch (never git-merge the branch: two waiting branches on one note would
//             conflict), run the guard, commit, push, delete the branch, comment (with the
//             commit sha for undo), keep the issue's undo window and close it.
//   rejected: delete the branch, close the issue as not planned, log it.
//
// Safety: only the approval service account (config approvals.serviceAccount) and listed
// admins count. The one other way in is an email reply checked by tools/mail-approvals.mjs,
// which calls handleApproval in-process with a `trust` object (lib/approvals.mjs emailTrust);
// no CLI flag or label event can supply one. The issue body is checked against the real branch, so editing the body
// cannot point the tool at another branch, path or line.
//
// Usage: node approval.mjs --issue N --label approved|rejected --sender LOGIN [--push]
//          [--remote origin] [--today YYYY-MM-DD] [--now ISO]
// Exit code: 0 for every answer except guard-failed and push problems (1).
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyChange } from './apply-proposals.mjs';
import { parseIssueBody } from './lib/issue-body.mjs';
import { checkNotePath } from './lib/proposals.mjs';
import { isIsoDate, addDays } from './lib/dates.mjs';
import { loadSettings, resolveToday, parseArgs } from './lib/settings.mjs';
import { parseLine, formatFact } from './lib/lines.mjs';
import { publish } from './lib/publish.mjs';
import { git } from './lib/git.mjs';
import { formatNote } from './lib/notes.mjs';
import {
  viewIssue, editLabels, comment, closeIssue, ensureLabels, marker, authorize, refusalText, actorName,
  logLine, appendLog, isoNoMs, BRANCH_RE, WINDOW_LABEL, retry, emailChampion, undoHow,
} from './lib/approvals.mjs';

const CHANGE_TYPES = new Set(['add', 'supersede', 'stale']);

/** Check the machine block and return the change, or an error string. */
function readChange(body) {
  const m = parseIssueBody(body);
  if (!m) return 'The issue has no team-brain machine block.';
  if (m.type === 'question' || !m.waits) return null;
  if (!CHANGE_TYPES.has(m.type)) return 'Unknown change type.';
  if (!m.branch || !BRANCH_RE.test(m.branch)) return 'The branch name is not a brain/<night>/<id> branch.';
  if (!isIsoDate(m.night) || m.branch.split('/')[1] !== m.night) return 'The night in the issue does not match its branch.';
  const bad = checkNotePath(m.note, m.department);
  if (bad) return `The note path is not allowed (${bad}).`;
  if (m.type !== 'stale' && !m.line) return 'The new line is missing.';
  if (m.type !== 'add' && !m.target) return 'The target line is missing.';
  return m;
}

const refName = (push, remote, branch) => (push ? `refs/remotes/${remote}/${branch}` : `refs/heads/${branch}`);

/** The branch's copy of the note must contain the line the issue claims. Returns text or null. */
function branchNote(root, env, m, { push, remote }) {
  try {
    if (push) git(root, ['fetch', '-q', remote, `+refs/heads/${m.branch}:${refName(true, remote, m.branch)}`], env);
    return git(root, ['show', `${refName(push, remote, m.branch)}:${m.note}`], env);
  } catch { return null; }
}

function evidenceOk(m, text) {
  const lines = text.split('\n');
  if (m.type === 'stale') return lines.includes(formatFact({ ...parseLine(m.target), stale: true }));
  return lines.includes(m.line);
}

function deleteBranch(root, env, m, { push, remote }) {
  if (push) { try { git(root, ['push', '-q', remote, '--delete', m.branch], env); } catch { /* already gone */ } }
  try { git(root, ['branch', '-q', '-D', m.branch], env); } catch { /* no local copy */ }
}

/** Commit the log line as its own commit, so undoing the change never touches the log. */
export function commitLog(G, root, { department, date, line, message = 'brain: log approval' }) {
  const rel = appendLog(root, department, date, line);
  G(['add', '--', rel]);
  G(['commit', '-q', '-m', message]);
}

// A new note (the branch added it, the default branch has none): standard header plus the line.
function newNoteText(m, today) {
  const base = m.note.split('/').at(-1).replace(/\.md$/, '').replace(/[-_]+/g, ' ');
  const title = base.charAt(0).toUpperCase() + base.slice(1);
  return formatNote({
    meta: { status: 'active', updated: today, description: `Facts about ${base} for ${m.department}.` },
    body: `# ${title}\n\n${m.line}\n`,
  });
}

/**
 * @param {string} root company repo checkout on the default branch
 * @param {{ issue: number, label: string, sender: string, push?: boolean, remote?: string, env?: object,
 *   now?: Date, today?: string, guard?: Function, trust?: object }} o
 *   `trust`: only tools/mail-approvals.mjs passes it (an emailTrust() object for a checked email
 *   reply from the department champion); it replaces the login check for this call.
 * @returns {{ status: string, ... }} one of applied, rejected, skipped, guard-failed,
 *   not-configured, untrusted-actor, not-pending, ignored-closed, bad-issue, push-failed
 */
export function handleApproval(root, { issue: n, label, sender, push = false, remote = 'origin', env, now = new Date(), today, guard, trust } = {}) {
  const settings = loadSettings(root);
  today ??= resolveToday(undefined, settings.timezone, now);
  const issue = viewIssue(root, env, n);

  let champ = null;
  if (trust !== undefined) {
    champ = emailChampion(settings, parseIssueBody(issue.body)?.department, trust);
    if (!champ) return { status: 'untrusted-actor' };
  } else {
    const auth = authorize(settings, sender);
    if (!auth.ok) {
      comment(root, env, n, refusalText(auth, sender));
      if (auth.reason === 'not-allowed') editLabels(root, env, issue, { remove: [label] });
      return { status: auth.reason === 'no-service-account' ? 'not-configured' : 'untrusted-actor' };
    }
  }
  if (!issue.open) return { status: 'ignored-closed' };
  if (!issue.labels.includes('pending-approval')) return { status: 'not-pending' };
  if (label !== 'approved' && label !== 'rejected') return { status: 'ignored-label' };

  const m = readChange(issue.body);
  if (m === null || typeof m === 'string') {
    if (m === null) return { status: 'not-pending' };
    comment(root, env, n, `This issue cannot be approved automatically: ${m} Nothing was changed.`);
    editLabels(root, env, issue, { remove: [label] });
    return { status: 'bad-issue' };
  }
  const G = (args) => git(root, args, env);
  // After a half-finished approval the branch is already deleted; the commits on the default
  // branch are then the proof, and publish() below only has the issue steps left to finish.
  const priorSha = label === 'approved' ? findApproved(G, n, push ? { remote, push } : null) : null;
  const evidence = label === 'approved' && !priorSha ? branchNote(root, env, m, { push, remote }) : null;
  if (label === 'approved' && !priorSha && (evidence === null || !evidenceOk(m, evidence))) {
    comment(root, env, n, 'This issue cannot be approved automatically: the change branch is missing or does not hold the change described here. Nothing was changed.');
    editLabels(root, env, issue, { remove: [label] });
    return { status: 'bad-issue' };
  }
  const by = champ ? `${champ.name} (email)` : actorName(settings, m.department, sender);
  const logIt = (verb) => logLine({ date: today, issue: n, verb, by, note: m.note });
  ensureLabels(root, env, [WINDOW_LABEL]);

  if (label === 'rejected') {
    const r = publish(root, { push, remote, env, guard }, ({ root: r }) => {
      commitLog(G, r, { department: m.department, date: today, line: logIt('rejected') });
      return { status: 'rejected' };
    });
    if (r.status !== 'rejected') return fail(root, env, n, issue, label, r);
    deleteBranch(root, env, m, { push, remote });
    retry(() => comment(root, env, n, `Rejected. The change branch \`${m.branch}\` was deleted (if it still existed) and nothing was merged.`));
    retry(() => editLabels(root, env, issue, { remove: ['pending-approval'] }));
    retry(() => closeIssue(root, env, n, 'not planned'));
    return { status: 'rejected' };
  }

  const r = publish(root, { push, remote, env, guard }, ({ root: r }) => {
    // A re-run after a half-finished approval: the change and its log commit are already on the
    // default branch, so only the issue steps are left.
    const done = findApproved(G, n);
    if (done) return { abort: true, status: 'already-applied', sha: done };
    const path = join(r, m.note);
    let next = null;
    let reason = null;
    if (existsSync(path)) {
      const text = readFileSync(path, 'utf8');
      if (m.type === 'add' && text.split('\n').includes(m.line)) reason = 'The line is already in the note.';
      else {
        try { next = applyChange(text, { type: m.type, target: m.target, line: m.line, reason: 'approved by the champion' }, today); }
        catch { reason = 'The line this change was based on is no longer in the note (it was probably changed or replaced since).'; }
      }
    } else if (m.type === 'add') next = newNoteText(m, today);
    else reason = 'The note no longer exists.';
    if (reason) {
      commitLog(G, r, { department: m.department, date: today, line: logIt('skipped') });
      return { status: 'skipped', reason };
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, next);
    G(['add', '--', m.note]);
    G(['commit', '-q', '-m', `brain: ${m.type} in ${m.note} (approved, team-brain: issue #${n})`]);
    const sha = G(['rev-parse', 'HEAD']);
    commitLog(G, r, { department: m.department, date: today, line: logIt('approved'), message: `brain: log approval of issue #${n} (change commit ${sha})` });
    return { status: 'applied', sha };
  });
  if (r.status === 'guard-failed') return fail(root, env, n, issue, label, r);

  deleteBranch(root, env, m, { push, remote });
  if (r.status === 'skipped') {
    retry(() => comment(root, env, n, `${r.reason} The change was not applied. Closing this issue as not planned; the editor will propose again if it is still needed.`));
    retry(() => editLabels(root, env, issue, { remove: ['pending-approval'] }));
    retry(() => closeIssue(root, env, n, 'not planned'));
    return { status: 'skipped' };
  }
  const days = settings.thresholds.undoWindowDays;
  // The change is already pushed: the gh steps are retried, and the log commit names the sha.
  retry(() => comment(root, env, n, `${marker('applied', { sha: r.sha, at: isoNoMs(now), note: m.note })}\nApproved and applied to the default branch. You have ${days} days (until ${addDays(today, days)}) to undo it: ${undoHow(settings.notices.channel)}. No answer means keep.`));
  retry(() => editLabels(root, env, issue, { add: [WINDOW_LABEL], remove: ['pending-approval'] }));
  retry(() => closeIssue(root, env, n, 'completed'));
  return { status: 'applied', sha: r.sha };
}

/** The sha of this issue's change when its log commit is already on the default branch. */
function findApproved(G, n, fetchFrom = null) {
  let ref = 'HEAD';
  if (fetchFrom) {
    try {
      const b = G(['symbolic-ref', '--short', 'HEAD']);
      G(['fetch', '-q', fetchFrom.remote, `+refs/heads/${b}:refs/remotes/${fetchFrom.remote}/${b}`]);
      ref = `${fetchFrom.remote}/${b}`;
    } catch { /* fall back to the local branch */ }
  }
  const re = new RegExp(`^brain: log approval of issue #${n} \\(change commit ([0-9a-f]{40})\\)$`);
  for (const line of G(['log', '--format=%s', ref]).split('\n')) {
    const m = re.exec(line);
    if (m) return m[1];
  }
  return null;
}

function fail(root, env, n, issue, label, r) {
  comment(root, env, n, `The change was not applied because the safety check failed (${(r.rules ?? []).join(', ')}). The issue stays open; an admin should look at it.`);
  editLabels(root, env, issue, { remove: [label] });
  return { status: 'guard-failed', rules: r.rules };
}

function main(argv) {
  const { flags } = parseArgs(argv, ['issue', 'label', 'sender', 'remote', 'today', 'now']);
  const now = typeof flags.now === 'string' ? new Date(flags.now) : new Date();
  const res = handleApproval('.', {
    issue: Number(flags.issue), label: flags.label, sender: flags.sender, push: flags.push === true,
    remote: typeof flags.remote === 'string' ? flags.remote : 'origin', now,
    today: typeof flags.today === 'string' ? flags.today : undefined,
  });
  process.stdout.write(`${JSON.stringify(res)}\n`);
  return res.status === 'guard-failed' ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { process.stderr.write(`${e.message}\n`); process.exitCode = 2; }
}
