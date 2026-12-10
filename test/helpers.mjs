import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';

export function tmp() {
  return mkdtempSync(join(tmpdir(), 'tb-'));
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
