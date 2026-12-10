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
//   apply             apply-proposals (branches, commits, merges, issues)
//   finish            stale marking, archive, indexes (guarded), run record, alert file,
//                     processed.txt (inbox files the workflow deletes), one commit
//   post              verify-workspace + apply + finish (what the workflow runs)
//
// Usage: node nightly.mjs <step> [--root .] [--inbox .inbox] [--work .editor/work]
//          [--today YYYY-MM-DD] [--push] [--remote origin] [--event <name>] [--now <iso>]
//          [--editor-outcome success|failure|cancelled|skipped]
// When GITHUB_OUTPUT is set, gate/editor-config/post also write step outputs there.
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, appendFileSync, cpSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { prescan } from './prescan.mjs';
import { applyProposals, loadInboxItems } from './apply-proposals.mjs';
import { validateProposals, BAD_PROPOSALS_FILE } from './lib/proposals.mjs';
import { markStaleRepo } from './stale.mjs';
import { archiveStruck } from './archive.mjs';
import { rebuildIndexes } from './indexer.mjs';
import { checkTrees } from './guard.mjs';
import { git, diffCounts } from './lib/git.mjs';
import { applyDefaults, CONFIG_PATH } from './lib/config.mjs';
import { loadSettings, resolveToday, parseArgs } from './lib/settings.mjs';
import { isEditorHour } from './lib/schedule.mjs';

export const PROPOSALS_FILE = '.editor/proposals.json';
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,127}$/;

const itemsDir = (o) => join(o.inbox, 'inbox');
const workFile = (o, name) => join(o.work, name);
const readJson = (path, fallback) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : fallback);
function writeJson(path, value) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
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
        env: o.env, push: o.push, remote: o.remote, guard: o.guard,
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
  const items = loadInboxItems(itemsDir(o));
  const idOf = Object.fromEntries(Object.values(items).map((it) => [`inbox/${it.path}`, it.id]));
  const accounted = new Set(applied.status === 'applied' ? applied.accounted ?? [] : []);
  const consumed = pre.clean.filter((p) => accounted.has(idOf[p]));
  const retained = pre.clean.filter((p) => !consumed.includes(p));
  const processed = [...consumed, ...pre.quarantined.map((q) => q.path)];
  if (applied.status === 'applied') {
    for (const p of retained) alerts.push({ kind: 'unaccounted', id: idOf[p] ?? p.split('/').pop().replace(/\.md$/, ''), rules: ['no-proposal'] });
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

  writeJson(join(o.root, '.editor', 'runs', `${o.night}.json`), record);
  const entries = [
    ...quarantined.map((q) => ({ kind: 'quarantined', ...q })),
    ...record.refused.map((r) => ({ kind: 'refused', ...r })),
    ...record.invalid.map((x) => ({ kind: 'invalid', id: x.id, rules: ['invalid-proposal'] })),
    ...alerts,
  ];
  if (entries.length) writeJson(join(o.root, '.editor', 'alerts', `${o.night}.json`), { night: o.night, entries });
  mkdirSync(o.work, { recursive: true });
  writeFileSync(workFile(o, 'processed.txt'), processed.length ? `${processed.join('\n')}\n` : '');

  const paths = ['.editor/runs', '.editor/alerts', 'departments', 'company', 'INDEX.md'].filter((p) => existsSync(join(o.root, p)));
  git(o.root, ['add', '-A', '--', ...paths], o.env);
  if (git(o.root, ['diff', '--cached', '--name-only'], o.env) !== '') {
    git(o.root, ['commit', '-q', '-m', `brain: nightly run ${o.night} (${record.status})`], o.env);
  }
  return record;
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
  const { positional, flags } = parseArgs(argv, ['root', 'inbox', 'work', 'today', 'remote', 'event', 'now', 'editor-outcome']);
  const step = positional[0];
  const root = typeof flags.root === 'string' ? flags.root : '.';
  const settings = loadSettings(root);
  const now = typeof flags.now === 'string' ? new Date(flags.now) : new Date();
  const night = resolveToday(flags.today, settings.timezone, now);
  const o = {
    root, night, push: flags.push === true,
    inbox: typeof flags.inbox === 'string' ? flags.inbox : join(root, '.inbox'),
    work: typeof flags.work === 'string' ? flags.work : join(root, '.editor', 'work'),
    remote: typeof flags.remote === 'string' ? flags.remote : 'origin',
    editorOutcome: typeof flags['editor-outcome'] === 'string' ? flags['editor-outcome'] : undefined,
  };
  const print = (v) => process.stdout.write(`${JSON.stringify(v, null, 2)}\n`);
  switch (step) {
    case 'gate': {
      const go = flags.event === 'workflow_dispatch' || isEditorHour(settings.timezone, now);
      output({ run: go });
      process.stdout.write(go ? `Running the nightly editor for ${night}.\n` : `Not 2 AM in ${settings.timezone}; skipping.\n`);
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
    case 'finish':
    case 'post': {
      const r = step === 'post' ? stepPost(o) : stepFinish(o);
      output({ status: r.status, healthy: r.healthy });
      print({ status: r.status, counts: r.counts, alerts: r.alerts });
      return 0;
    }
    default:
      process.stderr.write('Usage: node nightly.mjs <gate|editor-config|prescan|verify-workspace|validate|apply|finish|post> [options]\n');
      return 2;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { process.stderr.write(`${e.message}\n`); process.exitCode = 2; }
}
