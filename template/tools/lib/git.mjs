// Small helpers to run git and gh, and to count fact changes in a real git diff.
// Zero dependencies.
import { spawnSync } from 'node:child_process';
import { parseLine, factKey } from './lines.mjs';

/** Run a command; returns trimmed stdout, throws with the command and stderr on failure. */
export function run(cmd, args, { cwd, env, input } = {}) {
  const r = spawnSync(cmd, args, { cwd, env: env ?? process.env, input, encoding: 'utf8' });
  if (r.error) throw new Error(`${cmd} could not start: ${r.error.message}`);
  if (r.status !== 0) {
    const err = new Error(`${cmd} ${args[0] ?? ''} failed (exit ${r.status}): ${(r.stderr || r.stdout || '').trim().slice(0, 500)}`);
    err.status = r.status;
    throw err;
  }
  return r.stdout.replace(/\s+$/, '');
}

export const git = (cwd, args, env) => run('git', args, { cwd, env });

/**
 * Count fact changes in a unified diff (any context size):
 *   added       new live fact lines
 *   superseded  live facts that became struck lines
 *   staleMarked live facts that gained the stale marker
 *   staleCleared stale markers removed (for example by a reconfirm)
 *   archived    struck lines that moved (removed in a note, added in an archive file)
 */
export function diffCounts(diff) {
  const removed = new Map();
  const added = [];
  for (const raw of diff.split('\n')) {
    if (raw.startsWith('+++') || raw.startsWith('---')) continue;
    const sign = raw[0];
    if (sign !== '+' && sign !== '-') continue;
    const p = parseLine(raw.slice(1));
    if (!p) continue;
    if (sign === '-') {
      const k = factKey(p);
      if (!removed.has(k)) removed.set(k, []);
      removed.get(k).push(p);
    } else added.push(p);
  }
  const take = (p, kind) => {
    const list = removed.get(factKey(p));
    const i = list ? list.findIndex((r) => r.kind === kind) : -1;
    return i === -1 ? null : list.splice(i, 1)[0];
  };
  const c = { added: 0, superseded: 0, staleMarked: 0, staleCleared: 0, archived: 0 };
  for (const p of added) {
    if (p.kind === 'struck') {
      if (take(p, 'fact')) c.superseded++;
      else if (take(p, 'struck')) c.archived++;
      continue;
    }
    const old = take(p, 'fact');
    if (!old) c.added++;
    else if (p.stale && !old.stale) c.staleMarked++;
    else if (!p.stale && old.stale) c.staleCleared++;
  }
  return c;
}
