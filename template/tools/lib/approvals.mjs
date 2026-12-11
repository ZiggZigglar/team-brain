// Shared helpers for the approval tools (approval.mjs, revert.mjs, sweep.mjs): gh wrappers,
// who may act, machine blocks in comments, and the approval log. Zero dependencies.
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, existsSync, readFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { run } from './git.mjs';
import { DEFAULT_BOT_LOGIN } from './config.mjs';

export const WINDOW_LABEL = 'undo-window';

/**
 * How a champion undoes a merged change, for issue comments: by email reply in email mode
 * (notices.channel "email"), by the `undo` label otherwise.
 */
export const undoHow = (channel) => (channel === 'email'
  ? 'reply UNDO to the team-brain email about it'
  : 'add the label `undo`');
export const TIMED_OUT_LABEL = 'timed-out';
export const NUDGE_LABEL = 'nudge-due';
export const BRANCH_RE = /^brain\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9][A-Za-z0-9_-]{0,71}$/;
export const SHA_RE = /^[0-9a-f]{40}$/;
const LABEL_INFO = {
  [WINDOW_LABEL]: ['C5DEF5', 'Merged; the champion can still undo this'],
  [TIMED_OUT_LABEL]: ['B60205', 'Waited too long for the champion'],
  [NUDGE_LABEL]: ['FEF2C0', 'The champion is due a reminder'],
};

const names = (list) => (Array.isArray(list) ? list.map((l) => l.name) : []);

function normalize(i) {
  return {
    number: i.number, title: i.title, body: i.body ?? '', open: String(i.state).toUpperCase() === 'OPEN',
    createdAt: i.createdAt, labels: names(i.labels),
    comments: (i.comments ?? []).map((c) => ({ body: c.body ?? '', createdAt: c.createdAt, author: c.author?.login ?? '' })),
  };
}
const FIELDS = 'number,title,body,state,createdAt,labels,comments';

export function viewIssue(root, env, n) {
  return normalize(JSON.parse(run('gh', ['issue', 'view', String(n), '--json', FIELDS], { cwd: root, env })));
}

export function listIssues(root, env, { state = 'open', label }) {
  const out = run('gh', ['issue', 'list', '--state', state, '--label', label, '--limit', '500', '--json', FIELDS], { cwd: root, env });
  return JSON.parse(out || '[]').map(normalize);
}

export function ensureLabels(root, env, labels) {
  for (const l of labels) {
    const [color, description] = LABEL_INFO[l] ?? ['1D76DB', l];
    try { run('gh', ['label', 'create', l, '--color', color, '--description', description, '--force'], { cwd: root, env }); } catch { /* may exist */ }
  }
}

export function comment(root, env, n, text) {
  const dir = mkdtempSync(join(tmpdir(), 'tb-comment-'));
  try {
    const file = join(dir, 'body.md');
    writeFileSync(file, `${text}\n`);
    run('gh', ['issue', 'comment', String(n), '--body-file', file], { cwd: root, env });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Add and remove labels in one call. Only removes labels the issue is known to have. */
export function editLabels(root, env, issue, { add = [], remove = [] }) {
  const rm = remove.filter((l) => issue.labels.includes(l));
  const ad = add.filter((l) => !issue.labels.includes(l));
  if (!rm.length && !ad.length) return;
  run('gh', ['issue', 'edit', String(issue.number), ...ad.flatMap((l) => ['--add-label', l]), ...rm.flatMap((l) => ['--remove-label', l])], { cwd: root, env });
}

export function closeIssue(root, env, n, reason = 'completed') {
  run('gh', ['issue', 'close', String(n), '--reason', reason], { cwd: root, env });
}

/** `<!-- team-brain-<kind> ... -->` with `key: value` lines. Values must be single-line. */
export function marker(kind, fields) {
  const lines = Object.entries(fields).map(([k, v]) => {
    const s = String(v);
    if (/[\r\n]/.test(s) || s.includes('-->')) throw new Error(`marker field ${k} is not safe`);
    return `${k}: ${s}`;
  });
  return [`<!-- team-brain-${kind}`, ...lines, '-->'].join('\n');
}

/** `github-actions[bot]` and `github-actions` are the same account. */
const stripBot = (login) => String(login ?? '').replace(/\[bot\]$/, '');

/**
 * All blocks of one kind in a list of comments, oldest first: [{ fields, createdAt }].
 * Only comments written by the workflow's own login (`trusted`, config approvals.botLogin,
 * default github-actions) count: anyone else can type a machine block into a comment.
 */
export function readMarkers(comments, kind, trusted = DEFAULT_BOT_LOGIN) {
  const open = `<!-- team-brain-${kind}\n`;
  const out = [];
  for (const c of comments) {
    const who = typeof c.author === 'string' ? c.author : c.author?.login;
    if (stripBot(who) !== stripBot(trusted)) continue;
    const start = c.body.indexOf(open);
    if (start === -1) continue;
    const end = c.body.indexOf('-->', start);
    if (end === -1) continue;
    const fields = {};
    for (const line of c.body.slice(start + open.length, end).split('\n')) {
      const i = line.indexOf(': ');
      if (i > 0) fields[line.slice(0, i)] = line.slice(i + 2);
    }
    out.push({ fields, createdAt: c.createdAt });
  }
  return out;
}

const SAFE_LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\[bot\])?$/;
/** A login that is safe to print in a comment, or a placeholder. */
export const showLogin = (s) => (typeof s === 'string' && SAFE_LOGIN.test(s) ? s : 'unknown-user');

/**
 * Who may act on approval labels. Returns { ok, reason } where reason is
 * 'no-service-account' (nothing configured yet) or 'not-allowed'.
 * GitHub logins are case-insensitive.
 */
export function authorize(settings, sender) {
  const { serviceAccount, admins } = settings.approvals;
  if (!serviceAccount) return { ok: false, reason: 'no-service-account' };
  const s = String(sender ?? '').toLowerCase();
  const allowed = [serviceAccount, ...admins].map((x) => x.toLowerCase());
  return allowed.includes(s) ? { ok: true } : { ok: false, reason: 'not-allowed' };
}

/** Comment text for a refused actor. Names no secret; the login is sanitized. */
export function refusalText(auth, sender) {
  if (auth.reason === 'no-service-account') {
    return 'Approvals are not set up yet, so this label was ignored. An admin must set `approvals.serviceAccount` to the GitHub login the Power Automate flow signs in with: in the setup answers (`team-brain.config.json`) followed by a setup rerun, or directly in `.team-brain/config.json` (setup keeps that edit). See power-automate/APPROVAL-FLOW.md. Then add the label again.';
  }
  return `The label was added by \`${showLogin(sender)}\`, who is not allowed to approve or undo changes, so it was removed and nothing changed. Only the approval service account (and any admins listed in \`approvals.admins\`) count.`;
}

const oneLine = (s) => String(s).replace(/[\r\n]+/g, ' ').trim();

/** Who the log names: the department champion when known, else the acting login. */
export function actorName(settings, department, sender) {
  const d = settings.departments.find((x) => x.name === department);
  const name = d?.champion?.name;
  return typeof name === 'string' && name.trim() ? oneLine(name) : showLogin(sender);
}

/** `- YYYY-MM-DD (approval): #12 approved by Name: path` */
export function logLine({ date, issue, verb, by, note }) {
  return `- ${date} (approval): #${issue} ${verb} by ${oneLine(by)}: ${note}`;
}

/** Folder for the approval log of a department (company changes log under company/log). */
export const logPath = (department, date) => `${department === 'company' ? 'company' : `departments/${department}`}/log/${date.slice(0, 7)}.md`;

/** Append a line to the month's log file, creating it with a heading. Returns the repo path. */
export function appendLog(root, department, date, line) {
  const rel = logPath(department, date);
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  if (!existsSync(abs)) writeFileSync(abs, `# Approval log ${date.slice(0, 7)}\n\n`);
  else if (!readFileSync(abs, 'utf8').endsWith('\n')) appendFileSync(abs, '\n');
  appendFileSync(abs, `${line}\n`);
  return rel;
}

export const isoNoMs = (d) => d.toISOString().replace(/\.\d+Z$/, 'Z');

/** Run `fn`, trying again (up to 3 times in all) when it throws. Rethrows the last error. */
export function retry(fn, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return fn(); } catch (e) { last = e; }
  }
  throw last;
}

/**
 * Who added the latest `label` on an issue, and when (from the issue events).
 * Returns { login, at } or null. `gh api --paginate --slurp` (gh 2.48 or newer) wraps the
 * pages in one array.
 */
export function labelActor(root, env, n, label) {
  const out = run('gh', ['api', '--paginate', '--slurp', `repos/{owner}/{repo}/issues/${n}/events`], { cwd: root, env });
  const events = JSON.parse(out || '[]').flat();
  const hit = events.filter((e) => e.event === 'labeled' && e.label?.name === label).at(-1);
  return hit?.actor?.login ? { login: hit.actor.login, at: hit.created_at ?? null } : null;
}

// ---- the email reply path (tools/mail-approvals.mjs)
//
// approval.mjs and revert.mjs normally check the GitHub login that added the label (authorize()).
// In email mode the champion answers by email instead, and tools/mail-approvals.mjs has already
// checked the reply (code, From and Sender, sender checks, still the department's champion). It
// passes a trust object made by emailTrust(); the handlers then skip the login check for that
// call only. The object is recognised by a Symbol, which no JSON, CLI flag or label event can
// produce, and the handlers check again that the champion is the issue's department champion.
const EMAIL_TRUST = Symbol('team-brain email reply');

/** A trust object for one checked email reply (only tools/mail-approvals.mjs makes these). */
export const emailTrust = (champion) => Object.freeze({ [EMAIL_TRUST]: true, champion: Object.freeze({ name: String(champion?.name ?? ''), email: String(champion?.email ?? '') }) });

/**
 * The champion for an email-trusted call, or null. Valid only when `trust` was made by
 * emailTrust() and its address is (case-insensitive) the configured champion of `department`.
 */
export function emailChampion(settings, department, trust) {
  if (!trust || typeof trust !== 'object' || trust[EMAIL_TRUST] !== true) return null;
  const c = settings.departments.find((d) => d?.name === department)?.champion;
  const want = typeof c?.email === 'string' ? c.email.toLowerCase() : '';
  if (!want || trust.champion.email.toLowerCase() !== want) return null;
  return { name: typeof c.name === 'string' && c.name.trim() ? oneLine(c.name) : want, email: want };
}
