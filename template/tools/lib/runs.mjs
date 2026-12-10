// Nightly run records: `.editor/runs/<night>.json`, and for a same-night manual rerun
// `.editor/runs/<night>-2.json`, `-3`, ... (a rerun never overwrites an earlier record).
// The alert file of a run uses the same name under `.editor/alerts/`. Zero dependencies.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const RUNS_DIR = '.editor/runs';
export const ALERTS_DIR = '.editor/alerts';
/** File names of run records: night plus an optional rerun number (2 or more). */
export const RUN_FILE = /^(\d{4}-\d{2}-\d{2})(?:-([2-9]|[1-9]\d+))?\.json$/;

/** Every run record file, oldest night first and reruns after the first run. */
export function runFiles(root) {
  const dir = join(root, RUNS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).map((name) => {
    const m = RUN_FILE.exec(name);
    return m ? { name, night: m[1], n: m[2] ? Number(m[2]) : 1 } : null;
  }).filter(Boolean).sort((a, b) => (a.night === b.night ? a.n - b.n : a.night < b.night ? -1 : 1));
}

const fileName = (night, n) => (n === 1 ? `${night}.json` : `${night}-${n}.json`);

/** True when a run record exists for the night (first run or a rerun). */
export const hasRun = (root, night) => runFiles(root).some((f) => f.night === night);

/** Repo-relative path for the next run record of a night (never an existing one). */
export function nextRunName(root, night) {
  const n = Math.max(0, ...runFiles(root).filter((f) => f.night === night).map((f) => f.n)) + 1;
  return fileName(night, n);
}

/** Repo-relative path of the newest run record of a night, or null. */
export function latestRunPath(root, night) {
  const last = runFiles(root).filter((f) => f.night === night).at(-1);
  return last ? `${RUNS_DIR}/${last.name}` : null;
}
