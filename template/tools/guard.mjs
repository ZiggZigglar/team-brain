#!/usr/bin/env node
// No-AI fact-loss guard. Compares a "before" tree and an "after" tree (directories) for
// departments/ and company/. Fails when a fact line vanished or a note shrank by more
// than the threshold (10 percent of bytes). Exit code 1 and a JSON list on violation.
// Usage: node guard.mjs <beforeDir> <afterDir> [--json]
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLine, factKey, splitLines } from './lib/lines.mjs';
import { listFiles, isGeneratedIndex } from './lib/notes.mjs';
import { loadSettings, parseArgs } from './lib/settings.mjs';
import { archivePathFor } from './archive.mjs';

function guardedFiles(root) {
  const out = [];
  for (const top of ['company', 'departments']) {
    for (const f of listFiles(join(root, top))) {
      if (!f.endsWith('.md')) continue;
      if (top === 'departments' && isGeneratedIndex(f)) continue;
      out.push(`${top}/${f}`);
    }
  }
  return out;
}

/** [{ key, line, bytes }] for the fact lines of a text. */
function factsOf(text) {
  const out = [];
  for (const part of splitLines(text)) {
    const p = parseLine(part.text);
    if (p) out.push({ key: factKey(p), struck: p.kind === 'struck', line: part.text, bytes: Buffer.byteLength(part.text + part.eol) });
  }
  return out;
}

/**
 * Returns { ok, violations } where each violation is
 * { type: 'vanished-line'|'shrunk'|'missing-file', file, ... }.
 * `exempt` ({ file, key, restore? }) is used only by undo: exactly ONE fact line with fact key
 * `key` may leave that one note (its bytes do not count as shrink). With `restore` (undoing a
 * supersede), the one struck line with that key may turn back into its live line without the
 * shorter line counting as shrink. Nothing else is relaxed.
 */
export function checkTrees(beforeDir, afterDir, { shrinkPercent, exempt } = {}) {
  const violations = [];
  // Thresholds come from the trusted before tree (or the explicit option), never from
  // the tree under test. Any change to them between the trees is itself a violation.
  const beforeT = loadSettings(beforeDir).thresholds;
  const afterT = loadSettings(afterDir).thresholds;
  shrinkPercent ??= beforeT.shrinkPercent;
  for (const k of Object.keys(beforeT)) {
    if (beforeT[k] !== afterT[k]) violations.push({ type: 'thresholds-changed', file: '.team-brain/config.json', key: k, before: beforeT[k], after: afterT[k] });
  }
  for (const rel of guardedFiles(beforeDir)) {
    const before = readFileSync(join(beforeDir, rel), 'utf8');
    const afterPath = join(afterDir, rel);
    const exists = existsSync(afterPath);
    const after = exists ? readFileSync(afterPath, 'utf8') : '';
    if (!exists) violations.push({ type: 'missing-file', file: rel });

    const archRel = archivePathFor(rel);
    const keysOf = (dir) => (archRel && existsSync(join(dir, archRel))
      ? new Set(factsOf(readFileSync(join(dir, archRel), 'utf8')).map((f) => f.key)) : new Set());
    const archKeys = keysOf(afterDir);
    const beforeArchKeys = keysOf(beforeDir);
    const afterCounts = new Map();
    const afterFacts = factsOf(after);
    for (const f of afterFacts) afterCounts.set(f.key, (afterCounts.get(f.key) ?? 0) + 1);

    let movedBytes = 0;
    const mine = exempt && exempt.file === rel;
    let exemptLeft = mine && typeof exempt.key === 'string' ? 1 : 0;
    let restoreLeft = mine && typeof exempt.restore === 'string' ? 1 : 0;
    for (const f of factsOf(before)) {
      const n = afterCounts.get(f.key) ?? 0;
      if (n > 0) {
        afterCounts.set(f.key, n - 1);
        if (restoreLeft && f.struck && f.key === exempt.restore) {
          const live = afterFacts.find((x) => !x.struck && x.key === f.key);
          if (live && live.bytes < f.bytes) { movedBytes += f.bytes - live.bytes; restoreLeft = 0; }
        }
        continue;
      }
      if (exemptLeft && f.key === exempt.key && !f.struck) { exemptLeft = 0; movedBytes += f.bytes; continue; }
      // Archive credit only for a struck line that was not already archived before.
      if (f.struck && archKeys.has(f.key) && !beforeArchKeys.has(f.key) && !rel.includes('/archive/')) { movedBytes += f.bytes; continue; }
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
  const res = checkTrees(before, after);
  if (flags.json) console.log(JSON.stringify(res, null, 2));
  else if (res.ok) console.log('Guard: passed.');
  else for (const v of res.violations) console.log(`${v.type}: ${v.file}${v.line ? `  ${v.line}` : ''}${v.percent ? `  (${v.percent}% smaller)` : ''}`);
  process.exit(res.ok ? 0 : 1);
}
