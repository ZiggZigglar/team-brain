// Notes: markdown files with a small front matter block of labels.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { writeIfChanged } from './files.mjs';

export const STATUSES = ['active', 'draft', 'archived'];
const KEY_ORDER = ['status', 'updated', 'description', 'owner'];

/**
 * Split a note into labels and body.
 * Returns { hasFrontMatter, meta, body }. Without a closed `---` block at the very top,
 * hasFrontMatter is false and body is the whole text.
 */
export function parseNote(content) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content);
  if (!m) return { hasFrontMatter: false, meta: {}, body: content };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i < 1) continue;
    meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { hasFrontMatter: true, meta, body: content.slice(m[0].length) };
}

/** Build note text. Known labels come first in a fixed order, then others sorted. */
export function formatNote({ meta, body }) {
  const keys = Object.keys(meta).filter((k) => meta[k] !== undefined && meta[k] !== null && meta[k] !== '');
  keys.sort((a, b) => {
    const ia = KEY_ORDER.indexOf(a), ib = KEY_ORDER.indexOf(b);
    if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    return a < b ? -1 : a > b ? 1 : 0;
  });
  return `---\n${keys.map((k) => `${k}: ${meta[k]}`).join('\n')}\n---\n${body}`;
}

export function readNote(path) {
  return parseNote(readFileSync(path, 'utf8'));
}

/** Write a note; only touches the file when the text changed. Returns true if written. */
export function writeNote(path, note) {
  return writeIfChanged(path, formatNote(note));
}

/** First `# Heading` of a body, or null. */
export function firstHeading(body) {
  const m = /^# +(.+?)\s*$/m.exec(body);
  return m ? m[1] : null;
}

function walk(dir, base, out) {
  if (!existsSync(dir)) return;
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) walk(join(dir, e.name), rel, out);
    else if (e.isFile()) out.push(rel);
  }
}

/** All files under `dir`, relative, forward slashes, sorted by name per folder. */
export function listFiles(dir) {
  const out = [];
  walk(dir, '', out);
  return out;
}

/** Folder names in `departments/`, sorted. */
export function listDepartments(repoRoot) {
  const dir = join(repoRoot, 'departments');
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
}

// Only files the indexer or setup own at these exact spots are not notes. Everything
// deeper (for example departments/x/sub/INDEX.md) is a note. The guard uses the same rule.
const DEPT_NOT_NOTES = new Set(['INDEX.md', 'RULES.md', 'README.md']);
const COMPANY_NOT_NOTES = new Set(['README.md']);

/** True for the generated index at the root of a department folder (path relative to departments/). */
export const isGeneratedIndex = (relFromDepartments) => /^[^/]+\/INDEX\.md$/.test(relFromDepartments);

/**
 * Note files of a repo, as repo-relative paths: `company/*.md` (not README.md) and
 * `departments/<d>/**.md` (not INDEX.md, RULES.md, or anything in log/). `company/log/` is not a note either.
 * Archive files are included only with { includeArchive: true }.
 */
export function listNoteFiles(repoRoot, { includeArchive = false } = {}) {
  const out = [];
  for (const f of listFiles(join(repoRoot, 'company'))) {
    if (f.endsWith('.md') && !COMPANY_NOT_NOTES.has(f) && !f.startsWith('log/')) out.push(`company/${f}`);
  }
  for (const d of listDepartments(repoRoot)) {
    for (const f of listFiles(join(repoRoot, 'departments', d))) {
      if (!f.endsWith('.md') || DEPT_NOT_NOTES.has(f)) continue;
      if (f.startsWith('log/')) continue;
      if (f.startsWith('archive/') && !includeArchive) continue;
      out.push(`departments/${d}/${f}`);
    }
  }
  return out;
}
