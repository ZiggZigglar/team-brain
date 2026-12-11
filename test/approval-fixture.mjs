// Shared fixture for approval tests: a company repo with a bare local origin, the nightly
// changes applied (one auto-merged FYI, one waiting add, one question) and a stateful fake gh.
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmp, put, fm } from './helpers.mjs';
import { makeRepo, PROPOSALS, NIGHT, config, g } from './night-fixture.mjs';
import { installStatefulGh } from './fake-gh-state.mjs';
import { applyProposals, loadInboxItems } from '../template/tools/apply-proposals.mjs';
import { loadSettings } from '../template/tools/lib/settings.mjs';
import { formatInboxItem, inboxPath } from '../template/tools/lib/inbox.mjs';

export { NIGHT };
export const BOT = 'bluebird-flow';
export const ANA = 'Ana Lee';
export const BILL2 = '- 2026-12-09 (Ana Lee, via Forms): Late fees start after 45 days overdue.';
export const NOW = new Date('2026-12-10T09:00:00Z');
export const daysLater = (n) => new Date(NOW.getTime() + n * 86400000);

const item = (o) => ({ email: 'ana@bluebird.example', door: 'Forms', sourceType: 'person', createdAt: '2026-12-09T15:00:00.000Z', author: ANA, department: 'finance', ...o });

/**
 * @param {{ proposals?: object, extraItems?: object[], approvals?: object, notices?: object }} o
 * Returns { root, origin, gh, env, result, headOf(ref) }.
 */
export function setup({ proposals = PROPOSALS, extraItems = [], approvals = { serviceAccount: BOT, admins: [] }, notices } = {}) {
  const fx = makeRepo();
  const { root } = fx;
  const cfg = { ...config(), approvals, ...(notices ? { notices } : {}) };
  put(root, '.team-brain/config.json', `${JSON.stringify(cfg, null, 2)}\n`);
  g(root, 'add', '-A');
  g(root, 'commit', '-q', '-m', 'approvals config');
  for (const raw of extraItems) { const it = item(raw); put(root, join('.inbox', inboxPath(it)), formatInboxItem(it)); }
  const origin = tmp();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  g(root, 'remote', 'add', 'origin', origin);
  g(root, 'push', '-q', 'origin', 'main');
  const gh = installStatefulGh(tmp());
  const result = applyProposals(root, proposals, {
    night: NIGHT, settings: loadSettings(root), items: loadInboxItems(fx.inboxDir), env: gh.env, push: true, now: NOW,
  });
  g(root, 'push', '-q', 'origin', 'main');
  const headOf = (ref) => execFileSync('git', ['--git-dir', origin, 'rev-parse', ref], { encoding: 'utf8' }).trim();
  const showOrigin = (path) => execFileSync('git', ['--git-dir', origin, 'show', `main:${path}`], { encoding: 'utf8' });
  const originBranches = () => execFileSync('git', ['--git-dir', origin, 'branch', '--list', 'brain/*', '--format=%(refname:short)'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  return { root, origin, gh, env: gh.env, result, headOf, showOrigin, originBranches, inboxDir: fx.inboxDir };
}

/** Add a label to an issue the way Power Automate would (state only; the tool is then run). */
export const addLabel = (gh, n, label, actor = BOT) => gh.update((s) => {
  s.issues.find((i) => i.number === n).labels.push({ name: label });
  s.events ??= {};
  (s.events[n] ??= []).push({ event: 'labeled', label: { name: label }, actor: { login: actor }, created_at: s.now });
});

export const opts = (fx, o = {}) => ({ push: true, env: fx.env, now: NOW, today: '2026-12-10', ...o });
export { PROPOSALS, g, fm };
