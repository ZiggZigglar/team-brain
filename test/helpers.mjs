import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

// Temp dirs are removed when the test process exits (each test file is its own process), so
// repeated runs do not fill the temp folder.
const made = [];
process.on('exit', () => { for (const d of made) { try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } } });
export function tmp() {
  const d = mkdtempSync(join(tmpdir(), 'tb-'));
  made.push(d);
  return d;
}
export function put(root, rel, content) {
  const p = join(root, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
  return p;
}
export const get = (root, rel) => readFileSync(join(root, rel), 'utf8');

export const fm = (o = {}) => {
  const m = { status: 'active', updated: '2026-12-01', description: 'A description that is long enough.', ...o };
  return `---\n${Object.entries(m).map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\n`;
};
