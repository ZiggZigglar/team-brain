#!/usr/bin/env node
// Mark fact lines older than the stale threshold with " [stale]" and remove the marker
// when a line has been reconfirmed. No AI. Usage: node stale.mjs [repoRoot] [--today YYYY-MM-DD] [--json]
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLine, formatFact, isStale, splitLines, joinLines } from './lib/lines.mjs';
import { listNoteFiles } from './lib/notes.mjs';
import { writeIfChanged } from './lib/files.mjs';
import { loadSettings, resolveToday, parseArgs } from './lib/settings.mjs';

/** Returns { content, marked, cleared } for one note's text. Struck lines are never touched. */
export function markStaleContent(content, today, staleDays = 90) {
  let marked = 0, cleared = 0;
  const parts = splitLines(content).map((part) => {
    const p = parseLine(part.text);
    if (!p || p.kind !== 'fact') return part;
    const stale = isStale(p, today, staleDays);
    if (stale === p.stale) return part;
    let text;
    try { text = formatFact({ ...p, stale }); } catch { return part; }
    if (stale) marked++; else cleared++;
    return { ...part, text };
  });
  return { content: joinLines(parts), marked, cleared };
}

/** Run over every note in a company repo. Returns { marked, cleared, files }. */
export function markStaleRepo(repoRoot, today, { staleDays } = {}) {
  const days = staleDays ?? loadSettings(repoRoot).thresholds.staleDays;
  let marked = 0, cleared = 0;
  const files = [];
  for (const rel of listNoteFiles(repoRoot)) {
    const path = join(repoRoot, rel);
    const r = markStaleContent(readFileSync(path, 'utf8'), today, days);
    if (writeIfChanged(path, r.content)) files.push(rel);
    marked += r.marked;
    cleared += r.cleared;
  }
  return { marked, cleared, files };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { positional, flags } = parseArgs(process.argv.slice(2), ['today']);
  const root = positional[0] ?? '.';
  const s = loadSettings(root);
  const res = markStaleRepo(root, resolveToday(flags.today, s.timezone), { staleDays: s.thresholds.staleDays });
  if (flags.json) console.log(JSON.stringify(res, null, 2));
  else console.log(`Stale: ${res.marked} marked, ${res.cleared} cleared in ${res.files.length} file(s).`);
}
