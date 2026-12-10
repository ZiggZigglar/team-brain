#!/usr/bin/env node
// Move struck lines whose superseded date is older than the threshold to
// departments/<d>/archive/<note>.md. Everything else is left byte for byte. No AI.
// Usage: node archive.mjs [repoRoot] [--today YYYY-MM-DD] [--json]
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLine, splitLines, joinLines } from './lib/lines.mjs';
import { listNoteFiles, formatNote } from './lib/notes.mjs';
import { writeIfChanged } from './lib/files.mjs';
import { daysBetween } from './lib/dates.mjs';
import { loadSettings, resolveToday, parseArgs } from './lib/settings.mjs';

/** `departments/ops/dock.md` -> `departments/ops/archive/dock.md` (null for company notes). */
export function archivePathFor(rel) {
  const m = /^(departments\/[^/]+)\/(.+)$/.exec(rel);
  return m ? `${m[1]}/archive/${m[2]}` : null;
}

/** Returns { moved, files } where files are the archive files written. */
export function archiveStruck(repoRoot, today, { days } = {}) {
  const limit = days ?? loadSettings(repoRoot).thresholds.archiveStruckDays;
  let moved = 0;
  const files = [];
  for (const rel of listNoteFiles(repoRoot)) {
    const target = archivePathFor(rel);
    if (!target) continue;
    const path = join(repoRoot, rel);
    const parts = splitLines(readFileSync(path, 'utf8'));
    const keep = [], out = [];
    for (const part of parts) {
      const p = parseLine(part.text);
      if (p && p.kind === 'struck' && daysBetween(p.supersededOn, today) > limit) out.push(part.text);
      else keep.push(part);
    }
    if (out.length === 0) continue;

    const archivePath = join(repoRoot, target);
    let existing;
    if (existsSync(archivePath)) {
      existing = readFileSync(archivePath, 'utf8');
      if (existing !== '' && !existing.endsWith('\n')) existing += '\n';
    } else {
      const name = rel.split('/').slice(2).join('/');
      existing = formatNote({
        meta: { status: 'archived', updated: today, description: `Archived struck lines from ${name}.` },
        body: '',
      });
    }
    writeIfChanged(archivePath, `${existing}${out.join('\n')}\n`);
    writeIfChanged(path, joinLines(keep));
    moved += out.length;
    files.push(target);
  }
  return { moved, files };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { positional, flags } = parseArgs(process.argv.slice(2), ['today']);
  const root = positional[0] ?? '.';
  const s = loadSettings(root);
  const res = archiveStruck(root, resolveToday(flags.today, s.timezone), { days: s.thresholds.archiveStruckDays });
  if (flags.json) console.log(JSON.stringify(res, null, 2));
  else console.log(`Archived ${res.moved} struck line(s) into ${res.files.length} file(s).`);
}
