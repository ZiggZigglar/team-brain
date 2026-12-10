#!/usr/bin/env node
// Undo a merged change when the label `undo` is added to its issue. No AI.
//
// Which commit is reverted:
//   - an approved change: the commit whose sha the approval workflow recorded in an
//     `applied` machine block in an issue comment;
//   - an auto-merged FYI change: its merge commit, whose sha the nightly run recorded the same way
//     (reverted with -m 1). Without a record, the merge is found by its exact subject.
// Machine blocks count only when the workflow's own login wrote the comment (approvals.botLogin).
// The sha is never trusted on its own: it must be on the default branch, its message must
// name this issue (or be this issue's branch merge), and it may touch only the issue's note.
//
// The undo window is config thresholds.undoWindowDays (default 7), measured from the
// `at` timestamp in the applied block (FYI issues: from the issue's creation time).
// The revert skips the fact-loss guard on purpose: undoing an add removes that fact line.
// Log lines live in their own commits, so a revert never makes a log file shrink.
//
// Usage: node revert.mjs --issue N --sender LOGIN [--push] [--remote origin] [--today D] [--now ISO]
import { fileURLToPath } from 'node:url';
import { parseIssueBody } from './lib/issue-body.mjs';
import { checkNotePath } from './lib/proposals.mjs';
import { loadSettings, resolveToday, parseArgs } from './lib/settings.mjs';
import { publish } from './lib/publish.mjs';
import { git } from './lib/git.mjs';
import { commitLog } from './approval.mjs';
import {
  viewIssue, editLabels, comment, closeIssue, marker, readMarkers, authorize, refusalText, actorName,
  logLine, isoNoMs, BRANCH_RE, SHA_RE, WINDOW_LABEL, retry,
} from './lib/approvals.mjs';

const DAY = 86400000;

/** Find and verify the commit to revert. Returns { sha, merge } or { error }. */
function findCommit(root, env, issue, m, applied) {
  const G = (args) => git(root, args, env);
  let sha;
  if (applied) {
    sha = applied.fields.sha;
    if (!SHA_RE.test(sha ?? '')) return { error: 'the recorded commit is not a valid sha' };
  } else {
    // No recorded sha (an older FYI issue): find the merge by its FULL subject, never a substring
    // (brain/<night>/p1 must not match p10).
    if (!BRANCH_RE.test(m.branch ?? '')) return { error: 'the branch name is not valid' };
    const subject = `brain: merge ${m.branch}`;
    sha = G(['log', '--format=%H%x09%s']).split('\n').map((l) => l.split('\t')).find(([, s]) => s === subject)?.[0] ?? '';
    if (!SHA_RE.test(sha)) return { error: 'the merge commit was not found' };
  }
  try { G(['cat-file', '-e', `${sha}^{commit}`]); G(['merge-base', '--is-ancestor', sha, 'HEAD']); } catch { return { error: 'the commit is not on the default branch' }; }
  const parents = G(['rev-list', '--parents', '-n', '1', sha]).split(' ').length - 1;
  const merge = parents === 2;
  if (parents !== 1 && !merge) return { error: 'the commit is not the expected kind of commit' };
  const message = G(['log', '-n', '1', '--format=%B', sha]);
  if (merge) {
    if (message.split('\n')[0] !== `brain: merge ${m.branch}`) return { error: 'the merge commit does not belong to this issue' };
  } else if (!new RegExp(`team-brain: issue #${issue.number}\\)`).test(message)) {
    return { error: 'the commit does not name this issue' };
  }
  const files = G(['diff', '--name-only', `${sha}^1`, sha]).split('\n').filter(Boolean);
  if (files.length !== 1 || files[0] !== m.note) return { error: 'the commit touches more than the issue\'s note' };
  return { sha, merge };
}

/**
 * @returns {{ status: string, sha?: string }} undone, already-undone, untrusted-actor,
 *   not-configured, no-window, window-closed, bad-issue, revert-conflict, push-failed
 */
export function handleUndo(root, { issue: n, sender, push = false, remote = 'origin', env, now = new Date(), today, guard } = {}) {
  const settings = loadSettings(root);
  today ??= resolveToday(undefined, settings.timezone, now);
  const issue = viewIssue(root, env, n);
  const bot = settings.approvals.botLogin;

  const auth = authorize(settings, sender);
  if (!auth.ok) {
    comment(root, env, n, refusalText(auth, sender));
    if (auth.reason === 'not-allowed') editLabels(root, env, issue, { remove: ['undo'] });
    return { status: auth.reason === 'no-service-account' ? 'not-configured' : 'untrusted-actor' };
  }
  if (readMarkers(issue.comments, 'reverted', bot).length) {
    editLabels(root, env, issue, { remove: ['undo', WINDOW_LABEL] });
    return { status: 'already-undone' };
  }
  const fyi = issue.labels.includes('fyi');
  if (!issue.labels.includes(WINDOW_LABEL) && !fyi) {
    comment(root, env, n, 'There is nothing to undo here: this change has no open undo window.');
    editLabels(root, env, issue, { remove: ['undo'] });
    return { status: 'no-window' };
  }
  const bad = (why) => {
    comment(root, env, n, `This change cannot be undone automatically: ${why}. Nothing was changed. Ask an admin to revert it by hand.`);
    editLabels(root, env, issue, { remove: ['undo'] });
    return { status: 'bad-issue' };
  };
  const m = parseIssueBody(issue.body);
  if (!m || m.type === 'question' || checkNotePath(m.note, m.department)) return bad('the issue does not describe a note change');
  const applied = readMarkers(issue.comments, 'applied', bot).at(-1) ?? null;
  if (!applied && !fyi) return bad('no record of the applied commit was found');

  const startedAt = new Date(applied ? applied.fields.at : issue.createdAt).getTime();
  const days = settings.thresholds.undoWindowDays;
  if (!Number.isFinite(startedAt) || now.getTime() >= startedAt + days * DAY) {
    comment(root, env, n, `The ${days} day undo window for this change has ended, so it is kept. An admin can still revert it by hand.`);
    editLabels(root, env, issue, { remove: ['undo', WINDOW_LABEL] });
    return { status: 'window-closed' };
  }

  const found = findCommit(root, env, issue, m, applied);
  if (found.error) return bad(found.error);
  const by = actorName(settings, m.department, sender);
  const G = (args) => git(root, args, env);
  const r = publish(root, { push, remote, env, guard, skipGuard: true }, ({ root: r }) => {
    // A re-run after a half-finished undo: the revert is already on the default branch.
    const prior = G(['log', '--format=%H%x09%s']).split('\n').map((l) => l.split('\t'))
      .find(([, subj]) => subj === `Undo issue #${n}: revert ${found.sha.slice(0, 12)} (team-brain: undo of issue #${n})`);
    if (prior) return { abort: true, status: 'undone', sha: prior[0] };
    try {
      G(['revert', '--no-commit', ...(found.merge ? ['-m', '1'] : []), found.sha]);
    } catch {
      return { abort: true, status: 'revert-conflict' };
    }
    G(['commit', '-q', '-m', `Undo issue #${n}: revert ${found.sha.slice(0, 12)} (team-brain: undo of issue #${n})\n\nThis reverts commit ${found.sha}.`]);
    const sha = G(['rev-parse', 'HEAD']);
    commitLog(G, r, { department: m.department, date: today, line: logLine({ date: today, issue: n, verb: 'undone', by, note: m.note }) });
    return { status: 'undone', sha };
  });
  if (r.status === 'revert-conflict') {
    comment(root, env, n, 'This change could not be undone automatically because the note was edited after it was applied. Nothing was changed. Ask an admin to fix the note by hand.');
    editLabels(root, env, issue, { remove: ['undo'] });
    return { status: 'revert-conflict' };
  }
  retry(() => comment(root, env, n, `${marker('reverted', { of: found.sha, sha: r.sha, at: isoNoMs(now) })}\nUndone. The change was reverted on the default branch (${today}).`));
  retry(() => editLabels(root, env, issue, { remove: ['undo', WINDOW_LABEL] }));
  if (issue.open) retry(() => closeIssue(root, env, n, 'not planned'));
  return { status: 'undone', sha: r.sha };
}

function main(argv) {
  const { flags } = parseArgs(argv, ['issue', 'sender', 'remote', 'today', 'now']);
  const res = handleUndo('.', {
    issue: Number(flags.issue), sender: flags.sender, push: flags.push === true,
    remote: typeof flags.remote === 'string' ? flags.remote : 'origin',
    now: typeof flags.now === 'string' ? new Date(flags.now) : new Date(),
    today: typeof flags.today === 'string' ? flags.today : undefined,
  });
  process.stdout.write(`${JSON.stringify(res)}\n`);
  return ['revert-conflict', 'bad-issue'].includes(res.status) ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { process.stderr.write(`${e.message}\n`); process.exitCode = 2; }
}
