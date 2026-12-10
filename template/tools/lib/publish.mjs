// Run a change on the default branch safely: start from the latest remote tip, let `work`
// edit and commit, run the fact-loss guard on before/after, push, and roll back on any
// problem. A rejected push (someone pushed meanwhile) restarts from the new tip, so the
// commits are rebuilt instead of rebased and their shas stay the ones that were pushed.
// Zero dependencies.
import { rmSync } from 'node:fs';
import { git } from './git.mjs';
import { snapshot } from '../apply-proposals.mjs';
import { checkTrees } from '../guard.mjs';

/**
 * @param {string} root company repo checkout, on the default branch
 * @param {{ push?: boolean, remote?: string, env?: object, attempts?: number, guard?: Function, skipGuard?: boolean }} o
 * @param {(ctx: { root: string, G: Function, branch: string, remote: string, push: boolean }) => object} work
 *   edits and commits; returns a result object. `abort: true` rolls everything back, no push.
 * @returns the work result, or { status: 'guard-failed', rules } when the guard refused.
 */
export function publish(root, { push = false, remote = 'origin', env, attempts = 3, guard = checkTrees, skipGuard = false } = {}, work) {
  const G = (args) => git(root, args, env);
  const branch = G(['symbolic-ref', '--short', 'HEAD']);
  if (G(['status', '--porcelain']) !== '') throw new Error('The working tree must be clean before an approval change is made.');
  let lastError;
  for (let attempt = 1; attempt <= (push ? attempts : 1); attempt++) {
    if (push) {
      G(['fetch', '-q', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`]);
      G(['reset', '-q', '--hard', `${remote}/${branch}`]);
    }
    const base = G(['rev-parse', 'HEAD']);
    const rollback = () => {
      G(['reset', '-q', '--hard', base]);
      G(['clean', '-q', '-fd', '--', 'departments', 'company']);
    };
    const before = snapshot(root);
    try {
      const result = work({ root, G, branch, remote, push });
      if (result.abort) { rollback(); return result; }
      if (!skipGuard) {
        const res = guard(before, root);
        if (!res.ok) { rollback(); return { status: 'guard-failed', rules: [...new Set(res.violations.map((v) => v.type))] }; }
      }
      if (push) {
        try { G(['push', '-q', remote, `HEAD:refs/heads/${branch}`]); } catch (e) { rollback(); lastError = e; continue; }
      }
      return result;
    } catch (e) {
      try { rollback(); } catch { /* keep the original error */ }
      throw e;
    } finally {
      rmSync(before, { recursive: true, force: true });
    }
  }
  throw lastError;
}
