#!/usr/bin/env node
// Nightly editor: the no-AI steps around the Claude step. Each step runs on its own:
//
//   gate              exit early unless it is 2 AM in config.timezone (manual runs always go)
//   editor-config     model, max turns and the filled-in prompt for the Claude step
//   prescan           quarantine flagged inbox items (deleted from the inbox checkout at
//                     once, so the editor never reads them); ids and rule names only
//   (Claude writes .editor/proposals.json)
//   verify-workspace  the editor may only have written .editor/proposals.json
//   validate          check the proposals file and print a summary
//   apply             apply-proposals, locally only (branches, commits, merges); the issues
//                     and waiting branches are saved for `publish`
//   finish            stale marking, archive, indexes (guarded), run record, alert file,
//                     processed.txt (inbox files the workflow deletes), one commit
//   post              verify-workspace + apply + finish (what the workflow runs)
//   push              push the default branch (fetch and retry; fails, keeping the inbox,
//                     when someone else pushed meanwhile)
//   publish           only after a successful push: push the waiting branches, open the
//                     issues (and applied markers), add their addresses to the run record
//                     and push that record update
//
// Usage: node nightly.mjs <step> [--root .] [--inbox .inbox] [--work .editor/work]
//          [--today YYYY-MM-DD] [--push] [--remote origin] [--event <name>] [--now <iso>]
//          [--editor-outcome success|failure|cancelled|skipped] [--branch <default branch>]
// When GITHUB_OUTPUT is set, gate/editor-config/post also write step outputs there.
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, appendFileSync, cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { prescan } from './prescan.mjs';
import { applyProposals, loadInboxItems, loadInboxItemsChecked, publishPending, withIssues } from './apply-proposals.mjs';
import { validateProposals, BAD_PROPOSALS_FILE } from './lib/proposals.mjs';
import { markStaleRepo } from './stale.mjs';
import { archiveStruck } from './archive.mjs';
import { rebuildIndexes } from './indexer.mjs';
import { checkTrees } from './guard.mjs';
import { git, diffCounts } from './lib/git.mjs';
import { applyDefaults, CONFIG_PATH } from './lib/config.mjs';
import { loadSettings, resolveToday, parseArgs } from './lib/settings.mjs';
import { isEditorWindow } from './lib/schedule.mjs';
import { nextRunName, hasRun, RUNS_DIR, ALERTS_DIR } from './lib/runs.mjs';

export const PROPOSALS_FILE = '.editor/proposals.json';
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,127}$/;

const itemsDir = (o) => join(o.inbox, 'inbox');
const workFile = (o, name) => join(o.work, name);
const readJson = (path, fallback) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback);
function writeJson(path, value) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Scheduled runs go at 2 or 3 AM company time (3 AM covers a late cron and the spring-forward
 * night, when 2 AM does not exist), but only once a night: a night that already has a run
 * record is skipped. Manual runs always go.
 */
export function gate(root, { event, timezone, now = new Date(), night }) {
  if (event === 'workflow_dispatch') return { run: true, message: `Running the nightly editor for ${night} (manual run).` };
  if (!isEditorWindow(timezone, now)) return { run: false, message: `Not 2 or 3 AM in ${timezone}; skipping.` };
  if (hasRun(root, night)) return { run: false, message: `The nightly editor already ran for ${night}; skipping.` };
  return { run: true, message: `Running the nightly editor for ${night}.` };
}

/** Model, max turns and prompt for the Claude step. Throws on an unsafe model name. */
export function editorConfig(root, night) {
  let raw = {};
  try { raw = JSON.parse(readFileSync(join(root, CONFIG_PATH), 'utf8')); } catch { raw = {}; }
  const c = applyDefaults(raw);
  if (typeof c.editor.model !== 'string' || !MODEL.test(c.editor.model)) throw new Error('editor.model in the config is not a plain model name');
  if (!Number.isInteger(c.editor.maxTurns) || c.editor.maxTurns < 1 || c.editor.maxTurns > 500) throw new Error('editor.maxTurns must be a whole number from 1 to 500');
  const promptPath = join(root, 'editor', 'prompts', 'nightly.md');
  const template = existsSync(promptPath) ? readFileSync(promptPath, 'utf8') : '';
  const prompt = template.replaceAll('{{night}}', night).replaceAll('{{inbox}}', '.inbox/inbox')
    .replaceAll('{{company}}', typeof c.company === 'string' ? c.company : 'the company');
  return { model: c.editor.model, maxTurns: c.editor.maxTurns, prompt };
}

/** Prescan the inbox checkout; delete quarantined files right away; forget old proposals. */
export function stepPrescan(o) {
  const settings = loadSettings(o.root);
  const r = prescan(itemsDir(o), { allowContactEmails: settings.allowContactEmails });
  const rel = (p) => relative(o.inbox, p).split('\\').join('/');
  const out = {
    night: o.night,
    clean: r.clean.map(rel),
    quarantined: r.quarantined.map((q) => ({ id: q.id, rules: q.rules, path: rel(q.path) })),
  };
  for (const q of r.quarantined) rmSync(q.path, { force: true });
  rmSync(join(o.root, PROPOSALS_FILE), { force: true });
  writeJson(workFile(o, 'prescan.json'), out);
  return out;
}

/** Files changed in the main checkout (tracked or untracked, not ignored). */
export function stepVerifyWorkspace(o) {
  const out = git(o.root, ['status', '--porcelain', '--untracked-files=all'], o.env);
  const changed = out === '' ? [] : out.split('\n').map((l) => l.slice(3).replace(/^.* -> /, '').replace(/^"|"$/g, ''));
  return { ok: changed.length === 0, changed };
}

/** Validate the proposals file and return counts only. */
export function stepValidate(o) {
  const path = join(o.root, PROPOSALS_FILE);
  if (!existsSync(path)) return { status: 'no-proposals' };
  const items = loadInboxItems(itemsDir(o));
  const r = validateProposals(JSON.parse(readFileSync(path, 'utf8')), { night: o.night, repoRoot: o.root, settings: loadSettings(o.root), items });
  return { status: 'ok', valid: r.valid.length, invalid: r.invalid, refused: r.refused, converted: r.converted };
}

/** Run apply-proposals. The result's `accounted` lists the inbox items the night may consume. */
export function stepApply(o) {
  const path = join(o.root, PROPOSALS_FILE);
  let res;
  if (!existsSync(path)) res = { status: 'no-proposals', alerts: [] };
  else {
    try {
      const doc = JSON.parse(readFileSync(path, 'utf8'));
      res = applyProposals(o.root, doc, {
        night: o.night, settings: loadSettings(o.root), items: loadInboxItems(itemsDir(o)),
        env: o.env, remote: o.remote, guard: o.guard, defer: true,
      });
    } catch (e) {
      if (!(e instanceof SyntaxError) && e.code !== BAD_PROPOSALS_FILE) throw e;
      res = { status: 'invalid-file', alerts: [{ kind: 'invalid-file', id: 'night', rules: ['proposals-file'] }] };
    }
  }
  writeJson(workFile(o, 'apply.json'), res);
  return res;
}

function housekeeping(o) {
  const G = (args) => git(o.root, args, o.env);
  const snap = mkdtempSync(join(tmpdir(), 'tb-house-'));
  for (const rel of ['company', 'departments', CONFIG_PATH]) if (existsSync(join(o.root, rel))) cpSync(join(o.root, rel), join(snap, rel), { recursive: true });
  const settings = loadSettings(o.root);
  markStaleRepo(o.root, o.night, { staleDays: settings.thresholds.staleDays });
  archiveStruck(o.root, o.night, { days: settings.thresholds.archiveStruckDays });
  rebuildIndexes(o.root);
  const res = checkTrees(snap, o.root);
  rmSync(snap, { recursive: true, force: true });
  if (!res.ok) {
    G(['reset', '-q', '--hard', 'HEAD']);
    G(['clean', '-q', '-fd', '--', 'departments', 'company']);
    return { counts: { staleMarked: 0, staleCleared: 0, archived: 0 }, alert: { kind: 'housekeeping-guard-failed', id: 'night', rules: [...new Set(res.violations.map((v) => v.type))] } };
  }
  G(['add', '-A', '--', 'departments', 'company', 'INDEX.md']);
  const d = diffCounts(G(['diff', '--cached', '--unified=0']));
  return { counts: { staleMarked: d.staleMarked, staleCleared: d.staleCleared, archived: d.archived }, alert: null };
}

/** Housekeeping, run record, alert file, processed list, and one commit on the default branch. */
export function stepFinish(o, applied = readJson(workFile(o, 'apply.json'), { status: 'no-proposals', alerts: [] })) {
  const pre = readJson(workFile(o, 'prescan.json'), { clean: [], quarantined: [] });
  const ok = applied.status === 'applied' || applied.status === 'no-proposals';
  const alerts = [...(applied.alerts ?? [])];
  let house = { staleMarked: 0, staleCleared: 0, archived: 0 };
  if (ok) {
    const h = housekeeping(o);
    house = h.counts;
    if (h.alert) alerts.push(h.alert);
  }

  // Inbox paths. Quarantined items always go. A clean item goes only when the night was
  // applied and a valid, refused or question entry names it in `sources`; the rest stay
  // for another night and are alerted as unaccounted.
  const { items, duplicates, duplicatePaths } = loadInboxItemsChecked(itemsDir(o));
  const idOf = Object.fromEntries(Object.values(items).map((it) => [`inbox/${it.path}`, it.id]));
  const isDuplicate = (p) => Object.hasOwn(duplicatePaths, p.replace(/^inbox\//, ''));
  const accounted = new Set(applied.status === 'applied' ? applied.accounted ?? [] : []);
  const consumed = pre.clean.filter((p) => !isDuplicate(p) && accounted.has(idOf[p]));
  const retained = pre.clean.filter((p) => !consumed.includes(p));
  const processed = [...consumed, ...pre.quarantined.map((q) => q.path)];
  // Two inbox files with one id (for example a Forms id from before ids named the department):
  // neither is used or deleted; the admin gets the id (never the text) and fixes it by hand.
  for (const id of duplicates) alerts.push({ kind: 'duplicate-id', id, rules: ['duplicate-inbox-id'] });
  if (applied.status === 'applied') {
    for (const p of retained) if (!isDuplicate(p)) alerts.push({ kind: 'unaccounted', id: idOf[p] ?? p.split('/').pop().replace(/\.md$/, ''), rules: ['no-proposal'] });
  } else if (applied.status === 'no-proposals' && pre.clean.length > 0) {
    alerts.push({ kind: 'no-proposals', id: 'night', rules: ['editor-wrote-nothing'] });
  }

  const c = applied.counts ?? {};
  const quarantined = pre.quarantined.map(({ id, rules }) => ({ id, rules }));
  const record = JSON.parse(JSON.stringify({
    night: o.night,
    status: applied.status,
    counts: {
      added: c.added ?? 0, superseded: c.superseded ?? 0, staleMarked: c.staleMarked ?? 0,
      questions: c.questions ?? 0, refused: c.refused ?? 0, quarantined: quarantined.length,
      invalid: c.invalid ?? 0, merged: c.merged ?? 0, waiting: c.waiting ?? 0,
      housekeepingStaleMarked: house.staleMarked, staleCleared: house.staleCleared, archived: house.archived,
    },
    changes: applied.changes ?? [],
    questions: applied.questions ?? [],
    refused: applied.refused ?? [],
    quarantined,
    invalid: applied.invalid ?? [],
    converted: applied.converted ?? [],
    alerts,
    processed,
    retained,
    // Healthy: the night ran as designed with nothing for the admin to look at.
    healthy: alerts.length === 0 && (applied.status === 'applied' || applied.status === 'no-proposals'),
  }));

  // A same-night rerun gets its own record (<night>-2.json, ...), never overwriting the first.
  const name = nextRunName(o.root, o.night);
  writeJson(join(o.root, RUNS_DIR, name), record);
  const entries = [
    ...quarantined.map((q) => ({ kind: 'quarantined', ...q })),
    ...record.refused.map((r) => ({ kind: 'refused', ...r })),
    ...record.invalid.map((x) => ({ kind: 'invalid', id: x.id, rules: ['invalid-proposal'] })),
    ...alerts,
  ];
  if (entries.length) writeJson(join(o.root, ALERTS_DIR, name), { night: o.night, entries });
  mkdirSync(o.work, { recursive: true });
  writeJson(workFile(o, 'run.json'), { record: `${RUNS_DIR}/${name}`, alerts: `${ALERTS_DIR}/${name}` });
  writeFileSync(workFile(o, 'processed.txt'), processed.length ? `${processed.join('\n')}\n` : '');

  const paths = ['.editor/runs', '.editor/alerts', 'departments', 'company', 'INDEX.md'].filter((p) => existsSync(join(o.root, p)));
  git(o.root, ['add', '-A', '--', ...paths], o.env);
  if (git(o.root, ['diff', '--cached', '--name-only'], o.env) !== '') {
    git(o.root, ['commit', '-q', '-m', `brain: nightly run ${o.night} (${record.status})`], o.env);
  }
  return record;
}

const defaultBranch = (o) => o.branch ?? git(o.root, ['symbolic-ref', '--short', 'HEAD'], o.env);

/**
 * Push the default branch. A failed push is retried while the remote tip is still an ancestor
 * of ours (a passing network problem). When someone else pushed meanwhile (not a fast-forward
 * any more) nothing is forced and nothing is rebuilt: the run fails, the inbox is kept, and the
 * next run files the same items again from the new tip (no issue or branch exists yet, so
 * nothing is filed twice).
 * @returns {{ status: 'pushed'|'remote-moved'|'push-failed' }}
 */
export function stepPush(o, attempts = 3) {
  const G = (args) => { o.beforeGit?.(args); return git(o.root, args, o.env); };
  const branch = defaultBranch(o);
  const remote = o.remote ?? 'origin';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try { G(['push', '-q', remote, `HEAD:refs/heads/${branch}`]); return { status: 'pushed' }; } catch { /* look at the remote */ }
    try { G(['fetch', '-q', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`]); } catch { continue; }
    try { G(['merge-base', '--is-ancestor', `refs/remotes/${remote}/${branch}`, 'HEAD']); } catch { return { status: 'remote-moved' }; }
  }
  return { status: 'push-failed' };
}

/** Push a commit that only touches .editor/ files; rebasing it onto a moved remote is safe. */
function pushRecordUpdate(o, attempts = 3) {
  const G = (args) => git(o.root, args, o.env);
  const branch = defaultBranch(o);
  const remote = o.remote ?? 'origin';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try { G(['push', '-q', remote, `HEAD:refs/heads/${branch}`]); return true; } catch { /* rebase and retry */ }
    try {
      G(['fetch', '-q', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`]);
      G(['rebase', '-q', `refs/remotes/${remote}/${branch}`]);
    } catch { try { G(['rebase', '--abort']); } catch { /* not rebasing */ } }
  }
  return false;
}

/**
 * After the default branch push: waiting branches, issues and applied markers, then the run
 * record gets the issue addresses (and any publish alerts) in a small extra commit.
 * @returns {{ status: 'published'|'nothing', healthy: boolean, alerts?: object[], pushed?: boolean }}
 */
export function stepPublish(o) {
  const applied = readJson(workFile(o, 'apply.json'), null);
  const run = readJson(workFile(o, 'run.json'), null);
  if (!applied || applied.status !== 'applied' || !applied.pending || !run) return { status: 'nothing', healthy: true };
  const settings = loadSettings(o.root);
  // The night the changes were applied for (a manual run can cross midnight between steps).
  const night = typeof applied.night === 'string' ? applied.night : o.night;
  const pub = publishPending(o.root, applied.pending, {
    night, env: o.env, push: o.push, remote: o.remote, now: o.now, staleDays: settings.thresholds.staleDays, channel: settings.notices.channel,
  });
  const recPath = join(o.root, run.record);
  const rec = withIssues(readJson(recPath, {}), pub);
  rec.healthy = rec.healthy === true && pub.alerts.length === 0;

  // Items behind a waiting change or a question that did not get its branch or issue stay in
  // the inbox and are filed again next night (the change never reached the default branch, so
  // nothing is filed twice). A merged change already landed: refiling it could only be
  // rejected (its line or target is already there), so its item is consumed and the
  // issue-failed alert tells the admin to open the issue by hand.
  const failed = new Set(pub.alerts.filter((a) => a.kind === 'branch-push-failed' || a.kind === 'issue-failed').map((a) => a.id));
  const keep = new Set();
  for (const c of applied.pending.issues ?? []) {
    if (failed.has(c.id) && (c.waits || c.type === 'question')) for (const id of c.sources ?? []) keep.add(id);
  }
  if (keep.size) {
    const { items } = loadInboxItemsChecked(itemsDir(o));
    const keepPaths = new Set([...keep].filter((id) => items[id]).map((id) => `inbox/${items[id].path}`));
    const processedPath = workFile(o, 'processed.txt');
    const list = existsSync(processedPath) ? readFileSync(processedPath, 'utf8').split('\n').filter(Boolean) : [];
    const pruned = list.filter((p) => !keepPaths.has(p));
    writeFileSync(processedPath, pruned.length ? `${pruned.join('\n')}\n` : '');
    rec.processed = (rec.processed ?? []).filter((p) => !keepPaths.has(p));
    rec.retained = [...new Set([...(rec.retained ?? []), ...[...keepPaths].filter((p) => list.includes(p))])];
  }
  writeJson(recPath, rec);
  if (pub.alerts.length) {
    const alertPath = join(o.root, run.alerts);
    const file = readJson(alertPath, { night, entries: [] });
    writeJson(alertPath, { ...file, entries: [...file.entries, ...pub.alerts] });
  }
  git(o.root, ['add', '-A', '--', RUNS_DIR, ...(existsSync(join(o.root, ALERTS_DIR)) ? [ALERTS_DIR] : [])], o.env);
  let pushed = true;
  if (git(o.root, ['diff', '--cached', '--name-only'], o.env) !== '') {
    git(o.root, ['commit', '-q', '-m', `brain: nightly run ${night} issues`], o.env);
    if (o.push) pushed = pushRecordUpdate(o);
  }
  return { status: 'published', healthy: rec.healthy && pushed, alerts: pub.alerts, pushed };
}

function discardNoteEdits(o) {
  git(o.root, ['reset', '-q', '--hard', 'HEAD'], o.env);
  git(o.root, ['clean', '-q', '-fd', '--', 'departments', 'company'], o.env);
}

/**
 * verify-workspace + apply + finish. `o.editorOutcome` is the Claude step's outcome; anything
 * but 'success' (when given) means nothing from tonight's proposals is applied or consumed.
 */
export function stepPost(o) {
  if (o.editorOutcome !== undefined && o.editorOutcome !== 'success') {
    // Whatever a failed editor run left in the notes is discarded before anything is committed.
    discardNoteEdits(o);
    const applied = { status: 'editor-failed', alerts: [{ kind: 'editor-failed', id: 'night', rules: ['editor-step-failed'] }] };
    writeJson(workFile(o, 'apply.json'), applied);
    return stepFinish(o, applied);
  }
  const v = stepVerifyWorkspace(o);
  let applied;
  if (!v.ok) {
    discardNoteEdits(o);
    git(o.root, ['clean', '-q', '-fd'], o.env);
    applied = { status: 'workspace-changed', alerts: [{ kind: 'workspace-changed', id: 'night', rules: ['files-outside-proposals'] }] };
    writeJson(workFile(o, 'apply.json'), applied);
  } else applied = stepApply(o);
  return stepFinish(o, applied);
}

function output(pairs) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  for (const [k, v] of Object.entries(pairs)) {
    const s = String(v);
    if (s.includes('\n')) {
      const tag = `EOF_${randomBytes(12).toString('hex')}`;
      appendFileSync(file, `${k}<<${tag}\n${s}\n${tag}\n`);
    } else appendFileSync(file, `${k}=${s}\n`);
  }
}

function main(argv) {
  const { positional, flags } = parseArgs(argv, ['root', 'inbox', 'work', 'today', 'remote', 'event', 'now', 'editor-outcome', 'branch']);
  const step = positional[0];
  const root = typeof flags.root === 'string' ? flags.root : '.';
  const settings = loadSettings(root);
  const now = typeof flags.now === 'string' ? new Date(flags.now) : new Date();
  const night = resolveToday(flags.today, settings.timezone, now);
  const o = {
    root, night, now, push: flags.push === true,
    branch: typeof flags.branch === 'string' && flags.branch ? flags.branch : undefined,
    inbox: typeof flags.inbox === 'string' ? flags.inbox : join(root, '.inbox'),
    work: typeof flags.work === 'string' ? flags.work : join(root, '.editor', 'work'),
    remote: typeof flags.remote === 'string' ? flags.remote : 'origin',
    editorOutcome: typeof flags['editor-outcome'] === 'string' ? flags['editor-outcome'] : undefined,
  };
  const print = (v) => process.stdout.write(`${JSON.stringify(v, null, 2)}\n`);
  switch (step) {
    case 'gate': {
      const g = gate(root, { event: flags.event, timezone: settings.timezone, now, night });
      output({ run: g.run });
      process.stdout.write(`${g.message}\n`);
      return 0;
    }
    case 'editor-config': {
      const c = editorConfig(root, night);
      output({ model: c.model, max_turns: c.maxTurns, prompt: c.prompt, night });
      print({ model: c.model, maxTurns: c.maxTurns, night });
      return 0;
    }
    case 'prescan': { const r = stepPrescan(o); print({ clean: r.clean.length, quarantined: r.quarantined.map(({ id, rules }) => ({ id, rules })) }); return 0; }
    case 'verify-workspace': { const r = stepVerifyWorkspace(o); print(r); return r.ok ? 0 : 1; }
    case 'validate': print(stepValidate(o)); return 0;
    case 'apply': { const r = stepApply(o); print({ status: r.status, counts: r.counts }); return 0; }
    case 'push': {
      const r = stepPush(o);
      if (r.status === 'pushed') { process.stdout.write('The default branch was pushed.\n'); return 0; }
      process.stderr.write(r.status === 'remote-moved'
        ? 'Someone pushed to the default branch while the editor ran, so tonight\'s changes were not pushed. Nothing was published and the inbox is kept: the next run files these items again from the new tip (or run the workflow by hand now).\n'
        : 'The default branch could not be pushed (after retries). Nothing was published and the inbox is kept: the next run files these items again.\n');
      return 1;
    }
    case 'publish': {
      const r = stepPublish(o);
      output({ healthy: r.healthy });
      print(r);
      // Not a step failure: the issues exist, so the inbox cleanup (pruned list) must still run.
      if (r.pushed === false) process.stdout.write('::warning::The run record update (issue addresses) could not be pushed; the issues were opened.\n');
      return 0;
    }
    case 'finish':
    case 'post': {
      const r = step === 'post' ? stepPost(o) : stepFinish(o);
      output({ status: r.status, healthy: r.healthy });
      print({ status: r.status, counts: r.counts, alerts: r.alerts });
      return 0;
    }
    default:
      process.stderr.write('Usage: node nightly.mjs <gate|editor-config|prescan|verify-workspace|validate|apply|finish|post|push|publish> [options]\n');
      return 2;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { process.stderr.write(`${e.message}\n`); process.exitCode = 2; }
}
