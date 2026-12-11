#!/usr/bin/env node
// Apply the editor's proposals with plain code. No AI. For each valid change:
//   branch brain/<night>/<id> -> edit the note -> guard -> commit -> (auto-merge into the
//   default branch, or leave the branch waiting) -> GitHub issue via `gh`.
// Questions become issues only. Refusals become a count and an alert entry (id + rule).
// If any guard check fails, the whole night is thrown away: the default branch is reset,
// every brain/<night>/* branch is deleted, nothing is pushed and no issue is opened.
//
// Usage: node apply-proposals.mjs [repoRoot] [--proposals <file>] [--inbox <dir>]
//          [--today YYYY-MM-DD] [--dry-run] [--push] [--remote origin] [--out <file>]
import { readFileSync, existsSync, cpSync, mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strikeLine, parseLine, formatFact, splitLines, joinLines } from './lib/lines.mjs';
import { formatNote, listFiles } from './lib/notes.mjs';
import { parseInboxItem } from './lib/inbox.mjs';
import { validateProposals, mustWait } from './lib/proposals.mjs';
import { formatIssueBody, issueTitle } from './lib/issue-body.mjs';
import { git, run, diffCounts } from './lib/git.mjs';
import { marker, comment, isoNoMs, undoHow } from './lib/approvals.mjs';
import { checkTrees } from './guard.mjs';
import { loadSettings, resolveToday, parseArgs } from './lib/settings.mjs';

export const EDITOR_REFUSED = 'editor-refused';
const LABEL_INFO = {
  'pending-approval': ['FBCA04', 'Waits for the department champion'],
  conflict: ['D93F0B', 'Disagrees with an existing fact'],
  fyi: ['0E8A16', 'Already merged; for your information'],
  'undo-window': ['C5DEF5', 'Merged; the champion can still undo this'],
};

/**
 * Inbox items by id (with body, for the validator's wording check, and `path` relative to
 * `dir`). Two files with the same id are BOTH left out (neither can be told apart from the
 * other) and listed in `duplicates` (ids) and `duplicatePaths` (path -> id), so the night alerts
 * them by id and keeps them in the inbox. Bodies stay in memory: nothing here writes them anywhere.
 * @returns {{ items: Record<string, object>, duplicates: string[], duplicatePaths: Record<string, string> }}
 */
export function loadInboxItemsChecked(dir) {
  const byId = new Map();
  if (dir && existsSync(dir)) {
    for (const rel of listFiles(dir)) {
      if (!rel.endsWith('.md')) continue;
      const item = parseInboxItem(readFileSync(join(dir, rel), 'utf8'));
      if (!item) continue;
      if (!byId.has(item.id)) byId.set(item.id, []);
      byId.get(item.id).push({ ...item, path: rel });
    }
  }
  const items = {}, duplicates = [], duplicatePaths = {};
  for (const [id, list] of byId) {
    if (list.length === 1) { items[id] = list[0]; continue; }
    duplicates.push(id);
    for (const it of list) duplicatePaths[it.path] = id;
  }
  return { items, duplicates, duplicatePaths };
}

/** Map of inbox item id -> item; duplicate ids are left out (see loadInboxItemsChecked). */
export const loadInboxItems = (dir) => loadInboxItemsChecked(dir).items;

export function bumpUpdated(content, night) {
  return content.replace(/^(---\r?\n[\s\S]*?^updated:)[ \t]*\S*[ \t]*$/m, `$1 ${night}`);
}

/** Apply one change to a note's text (pure). Throws when the target line is missing. */
export function applyChange(content, p, night) {
  const parts = splitLines(content);
  if (p.type === 'add') {
    if (parts.length && parts[parts.length - 1].eol === '') {
      if (parts[parts.length - 1].text === '') parts.pop();
      else parts[parts.length - 1].eol = '\n';
    }
    parts.push({ text: p.line, eol: '\n' });
  } else {
    const i = parts.findIndex((x) => x.text === p.target);
    if (i === -1) throw new Error(`proposal ${p.id ?? ''}: target line is not in the note`);
    if (p.type === 'supersede') {
      const eol = parts[i].eol || '\n';
      const struck = strikeLine(p.target, { date: night, by: 'editor', reason: p.reason });
      parts.splice(i, 1, { text: struck, eol: '\n' }, { text: p.line, eol });
    } else if (p.type === 'stale') {
      parts[i] = { ...parts[i], text: formatFact({ ...parseLine(p.target), stale: true }) };
    } else throw new Error(`cannot apply a ${p.type} proposal`);
  }
  return bumpUpdated(joinLines(parts), night);
}

function newNote(p, night) {
  return formatNote({
    meta: { status: 'active', updated: night, description: p.newNote.description },
    body: `# ${p.newNote.title}\n\n${p.line}\n`,
  });
}

function labelsFor(p, waits, isQuestion) {
  const l = [`dept:${p.department}`];
  if (!isQuestion) l.push(...(waits ? ['pending-approval'] : ['fyi', 'undo-window']));
  if (p.conflict) l.push('conflict');
  return l;
}

/** Build the plan (no side effects): ordered changes, questions, refusals. */
export function planNight(validated, { night, settings }) {
  const changes = [], questions = [], editorRefused = [];
  for (const p of validated.valid) {
    if (p.type === 'refuse') {
      for (const id of p.sources) editorRefused.push({ id, rules: [EDITOR_REFUSED] });
      continue;
    }
    if (p.type === 'question') {
      questions.push({ ...p, waits: false, branch: null, labels: labelsFor(p, false, true), title: issueTitle(p) });
      continue;
    }
    const waits = mustWait(p, night, settings);
    changes.push({ ...p, waits, branch: `brain/${night}/${p.id}`, labels: labelsFor(p, waits, false), title: issueTitle(p) });
  }
  // Auto-merge changes first, so waiting branches start from the updated default branch.
  changes.sort((a, b) => Number(a.waits) - Number(b.waits));
  // Editor refusals (by inbox item id) first, then proposals the validator refused.
  return { changes, questions, refused: [...editorRefused, ...validated.refused] };
}

/**
 * A rerun on the same night must not reuse a branch name that already exists (locally or on the
 * remote, as last fetched): such a branch gets a -2, -3, ... suffix. The issue body records the
 * name actually used, so approvals find the right branch.
 */
export function renameTakenBranches(repoRoot, changes, { night, remote = 'origin', env } = {}) {
  let refs = '';
  try { refs = git(repoRoot, ['for-each-ref', '--format=%(refname)', `refs/heads/brain/${night}/`, `refs/remotes/${remote}/brain/${night}/`], env); } catch { return; }
  const taken = new Set(refs.split('\n').filter(Boolean).map((r) => r.replace(/^refs\/heads\//, '').replace(`refs/remotes/${remote}/`, '')));
  for (const c of changes) {
    if (taken.has(c.branch)) {
      let k = 2;
      while (taken.has(`${c.branch}-${k}`)) k++;
      c.branch = `${c.branch}-${k}`;
    }
    taken.add(c.branch);
  }
}

export function snapshot(repoRoot) {
  const dir = mkdtempSync(join(tmpdir(), 'tb-before-'));
  for (const rel of ['company', 'departments', '.team-brain/config.json']) {
    const src = join(repoRoot, rel);
    if (existsSync(src)) cpSync(src, join(dir, rel), { recursive: true });
  }
  return dir;
}

function issueBody(c, night, staleDays) {
  return formatIssueBody({
    branch: c.branch ?? '', proposalId: c.id, department: c.department, night, type: c.type,
    waits: c.waits, note: c.note, target: c.target, line: c.line, reason: c.reason,
    conflict: c.conflict, unsure: c.unsure, staleDays,
  });
}

const summary = (c, extra = {}) => ({
  id: c.id, type: c.type, department: c.department, note: c.note, branch: c.branch,
  waits: c.waits, conflict: c.conflict, unsure: c.unsure, labels: c.labels, ...extra,
});

/**
 * Apply a proposals document to a company repo checkout (on its default branch, clean).
 * @param {string} repoRoot
 * @param {object} doc parsed proposals JSON
 * @param {{ night: string, settings?: object, items?: object, dryRun?: boolean, push?: boolean,
 *   remote?: string, env?: object, guard?: Function, now?: Date, defer?: boolean }} options
 * `defer: true` applies locally only and returns `pending` for publishPending (no push, no gh).
 */
export function applyProposals(repoRoot, doc, { night, settings = loadSettings(repoRoot), items, dryRun = false, push = false, remote = 'origin', env, guard = checkTrees, now = new Date(), defer = false } = {}) {
  const validated = validateProposals(doc, { night, repoRoot, settings, items });
  const plan = planNight(validated, { night, settings });
  renameTakenBranches(repoRoot, plan.changes, { night, remote, env });
  const counts = {
    added: 0, superseded: 0, staleMarked: 0, questions: plan.questions.length,
    refused: plan.refused.length, invalid: validated.invalid.length, merged: 0, waiting: 0,
  };
  const common = { night, refused: plan.refused, invalid: validated.invalid, converted: validated.converted, accounted: validated.accounted };
  if (dryRun) {
    return {
      status: 'dry-run', ...common, counts,
      plan: {
        branches: plan.changes.map((c) => c.branch),
        issues: [...plan.changes, ...plan.questions].map((c) => ({ title: c.title, labels: c.labels, branch: c.branch, waits: c.waits })),
      },
      changes: plan.changes.map((c) => summary(c)),
      questions: plan.questions.map((c) => summary(c)),
    };
  }

  const G = (args) => git(repoRoot, args, env);
  if (G(['status', '--porcelain']) !== '') throw new Error('The working tree must be clean before proposals are applied.');
  const defaultBranch = G(['symbolic-ref', '--short', 'HEAD']);
  const base = G(['rev-parse', 'HEAD']);
  const baseSnap = snapshot(repoRoot);
  const made = [];
  const done = [];
  const throwAway = () => {
    G(['checkout', '-q', '-f', defaultBranch]);
    G(['reset', '-q', '--hard', base]);
    G(['clean', '-q', '-fd', '--', 'departments', 'company']);
    for (const b of made) G(['branch', '-q', '-D', b]);
  };

  let failed = null;
  try {
    for (const c of plan.changes) {
      const parent = G(['rev-parse', 'HEAD']);
      const before = snapshot(repoRoot);
      let res;
      try {
        G(['checkout', '-q', '-b', c.branch]);
        made.push(c.branch);
        const path = join(repoRoot, c.note);
        const text = existsSync(path) ? applyChange(readFileSync(path, 'utf8'), c, night) : newNote(c, night);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
        res = guard(before, repoRoot);
      } finally {
        rmSync(before, { recursive: true, force: true });
      }
      if (!res.ok) { failed = { kind: 'guard-failed', id: c.id, rules: [...new Set(res.violations.map((v) => v.type))] }; break; }
      G(['add', '--', c.note]);
      G(['commit', '-q', '-m', `brain: ${c.type} in ${c.note} (${c.id})`]);
      const diff = diffCounts(G(['diff', '--unified=0', parent, c.branch, '--', 'departments', 'company']));
      G(['checkout', '-q', defaultBranch]);
      let mergeSha = null;
      if (!c.waits) {
        G(['merge', '-q', '--no-ff', '-m', `brain: merge ${c.branch}`, c.branch]);
        mergeSha = G(['rev-parse', 'HEAD']);
      }
      done.push({ c, diff, mergeSha });
    }
    if (!failed) {
      const res = guard(baseSnap, repoRoot);
      if (!res.ok) failed = { kind: 'guard-failed', id: 'night', rules: [...new Set(res.violations.map((v) => v.type))] };
    }
  } catch (e) {
    // Never let a cleanup problem hide the error that caused it.
    try { throwAway(); } catch (cleanupError) { e.message += ` (and cleanup failed: ${cleanupError.message})`; }
    throw e;
  } finally {
    rmSync(baseSnap, { recursive: true, force: true });
  }
  if (failed) {
    throwAway();
    return { status: 'thrown-away', ...common, counts: { ...counts, questions: 0 }, changes: [], questions: [], alerts: [failed], defaultBranch, base };
  }

  for (const { c, diff } of done) {
    counts.added += diff.added;
    counts.superseded += diff.superseded;
    counts.staleMarked += diff.staleMarked;
    if (c.waits) counts.waiting++; else counts.merged++;
  }
  const pending = {
    waiting: done.filter((d) => d.c.waits).map((d) => d.c.branch),
    issues: [...done.map((d) => ({ ...d.c, mergeSha: d.mergeSha })), ...plan.questions.map((c) => ({ ...c, mergeSha: null }))],
  };
  const result = {
    status: 'applied', ...common, counts, defaultBranch, base,
    changes: done.map(({ c, diff }) => summary(c, { merged: !c.waits, issue: null, diff })),
    questions: plan.questions.map((c) => summary(c, { issue: null, convertedFrom: c.convertedFrom ?? null })),
    alerts: [],
  };
  // The nightly workflow defers this until the default branch reached the remote, so no issue,
  // marker or waiting branch ever describes a change that did not land.
  if (defer) return { ...result, pending };
  const pub = publishPending(repoRoot, pending, { night, env, push, remote, now, staleDays: settings.thresholds?.staleDays, channel: settings.notices?.channel });
  return withIssues(result, pub);
}

/** Copy the issue addresses and publish alerts into an applied result (or run record). */
export function withIssues(result, pub) {
  const url = (c) => (Object.hasOwn(pub.issues, c.id) ? pub.issues[c.id] : c.issue ?? null);
  return {
    ...result,
    changes: (result.changes ?? []).map((c) => ({ ...c, issue: url(c) })),
    questions: (result.questions ?? []).map((c) => ({ ...c, issue: url(c) })),
    alerts: [...(result.alerts ?? []), ...pub.alerts],
  };
}

/**
 * Push the waiting branches and open the GitHub issues (plus the applied marker of each merged
 * change). Run only once the default branch is on the remote. A failed branch push or issue is
 * alerted (ids only); the rest still go out. A waiting change whose branch did not reach the
 * remote gets no issue (there would be nothing to approve).
 * @returns {{ issues: Record<string, string|null>, alerts: object[] }}
 */
export function publishPending(repoRoot, pending, { night, env, push = false, remote = 'origin', now = new Date(), staleDays, channel } = {}) {
  const G = (args) => git(repoRoot, args, env);
  const alerts = [];
  const unpushed = new Set();
  if (push) {
    for (const b of pending.waiting ?? []) {
      try { G(['push', '-q', remote, `refs/heads/${b}:refs/heads/${b}`]); } catch { unpushed.add(b); }
    }
  }
  const issues = {};
  const all = [];
  for (const c of pending.issues ?? []) {
    if (c.waits && unpushed.has(c.branch)) { issues[c.id] = null; alerts.push({ kind: 'branch-push-failed', id: c.id, rules: ['git-push-branch'] }); } else all.push(c);
  }
  const used = [...new Set(all.flatMap((c) => c.labels))].sort();
  for (const l of used) {
    const [color, description] = LABEL_INFO[l] ?? ['1D76DB', `Department ${l.slice(5)}`];
    try { run('gh', ['label', 'create', l, '--color', color, '--description', description, '--force'], { cwd: repoRoot, env }); } catch { /* labels may already exist */ }
  }
  const tmpBodies = mkdtempSync(join(tmpdir(), 'tb-issue-'));
  try {
    for (const c of all) {
      const file = join(tmpBodies, `${c.id}.md`);
      writeFileSync(file, issueBody(c, night, staleDays));
      try {
        const out = run('gh', ['issue', 'create', '--title', c.title, '--body-file', file, ...c.labels.flatMap((l) => ['--label', l])], { cwd: repoRoot, env });
        const url = out.split('\n').pop().trim() || null;
        issues[c.id] = url;
        // Merged changes record their merge commit, so undo reverts exactly that change.
        const num = /\/issues\/(\d+)$/.exec(url ?? '')?.[1];
        if (c.mergeSha && num) {
          try {
            comment(repoRoot, env, num, `${marker('applied', { sha: c.mergeSha, at: isoNoMs(now), note: c.note })}\nAlready merged by the nightly editor. To revert it within the undo window, ${undoHow(channel)}.`);
          } catch { alerts.push({ kind: 'issue-failed', id: c.id, rules: ['gh-issue-comment'] }); }
        }
      } catch {
        issues[c.id] = null;
        alerts.push({ kind: 'issue-failed', id: c.id, rules: ['gh-issue-create'] });
      }
    }
  } finally {
    rmSync(tmpBodies, { recursive: true, force: true });
  }
  return { issues, alerts };
}

function main(argv) {
  const { positional, flags } = parseArgs(argv, ['proposals', 'inbox', 'today', 'remote', 'out']);
  const root = positional[0] ?? '.';
  const settings = loadSettings(root);
  const night = resolveToday(flags.today, settings.timezone);
  const file = typeof flags.proposals === 'string' ? flags.proposals : join(root, '.editor', 'proposals.json');
  const doc = JSON.parse(readFileSync(file, 'utf8'));
  const inbox = typeof flags.inbox === 'string' ? flags.inbox : join(root, '.inbox', 'inbox');
  const res = applyProposals(root, doc, {
    night, settings, items: loadInboxItems(inbox), dryRun: flags['dry-run'] === true,
    push: flags.push === true, remote: typeof flags.remote === 'string' ? flags.remote : 'origin',
  });
  const json = `${JSON.stringify(res, null, 2)}\n`;
  if (typeof flags.out === 'string') writeFileSync(flags.out, json);
  process.stdout.write(json);
  return res.status === 'thrown-away' ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { process.stderr.write(`${e.message}\n`); process.exitCode = 2; }
}
