#!/usr/bin/env node
// No-AI fact-loss guard. Compares a "before" tree and an "after" tree (directories) for
// departments/ and company/. Fails when a fact line vanished or a note shrank by more
// than the threshold (10 percent of bytes). Exit code 1 and a JSON list on violation.
// Usage: node guard.mjs <beforeDir> <afterDir> [--json]
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLine, factKey, splitLines } from './lib/lines.mjs';
import { listFiles } from './lib/notes.mjs';
import { loadSettings, parseArgs } from './lib/settings.mjs';
import { archivePathFor } from './archive.mjs';

function guardedFiles(root) {
  const out = [];
  for (const top of ['company', 'departments']) {
    for (const f of listFiles(join(root, top))) {
      if (f.endsWith('.md') && f !== 'INDEX.md' && !f.endsWith('/INDEX.md')) out.push(`${top}/${f}`);
    }
  }
  return out;
}

/** [{ key, line, bytes }] for the fact lines of a text. */
function factsOf(text) {
  const out = [];
  for (const part of splitLines(text)) {
    const p = parseLine(part.text);
    if (p) out.push({ key: factKey(p), line: part.text, bytes: Buffer.byteLength(part.text + part.eol) });
  }
  return out;
}

/**
 * Returns { ok, violations } where each violation is
 * { type: 'vanished-line'|'shrunk'|'missing-file', file, ... }.
 */
export function checkTrees(beforeDir, afterDir, { shrinkPercent = 10 } = {}) {
  const violations = [];
  for (const rel of guardedFiles(beforeDir)) {
    const before = readFileSync(join(beforeDir, rel), 'utf8');
    const afterPath = join(afterDir, rel);
    const exists = existsSync(afterPath);
    const after = exists ? readFileSync(afterPath, 'utf8') : '';
    if (!exists) violations.push({ type: 'missing-file', file: rel });

    const archRel = archivePathFor(rel);
    const archKeys = new Set();
    if (archRel && existsSync(join(afterDir, archRel))) {
      for (const f of factsOf(readFileSync(join(afterDir, archRel), 'utf8'))) archKeys.add(f.key);
    }
    const afterKeys = new Set(factsOf(after).map((f) => f.key));

    let movedBytes = 0;
    for (const f of factsOf(before)) {
      if (afterKeys.has(f.key)) continue;
      if (archKeys.has(f.key) && !rel.includes('/archive/')) { movedBytes += f.bytes; continue; }
      violations.push({ type: 'vanished-line', file: rel, line: f.line });
    }

    if (exists) {
      const b = Buffer.byteLength(before);
      const a = Buffer.byteLength(after) + movedBytes;
      if (b > 0 && (b - a) * 100 > b * shrinkPercent) {
        violations.push({ type: 'shrunk', file: rel, beforeBytes: b, afterBytes: a, percent: Math.round(((b - a) / b) * 1000) / 10 });
      }
    }
  }
  return { ok: violations.length === 0, violations };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  if (positional.length < 2) {
    console.error('Usage: node guard.mjs <beforeDir> <afterDir> [--json]');
    process.exit(2);
  }
  const [before, after] = positional;
  const { thresholds } = loadSettings(after);
  const res = checkTrees(before, after, { shrinkPercent: thresholds.shrinkPercent });
  if (flags.json) console.log(JSON.stringify(res, null, 2));
  else if (res.ok) console.log('Guard: passed.');
  else for (const v of res.violations) console.log(`${v.type}: ${v.file}${v.line ? `  ${v.line}` : ''}${v.percent ? `  (${v.percent}% smaller)` : ''}`);
  process.exit(res.ok ? 0 : 1);
}
