#!/usr/bin/env node
// Report weak labels and malformed fact lines. Exit code 1 when problems are found.
// Usage: node lint.mjs [repoRoot] [--json]
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseNote, listNoteFiles, STATUSES } from './lib/notes.mjs';
import { parseLine, looksLikeFactLine, splitLines } from './lib/lines.mjs';
import { isIsoDate } from './lib/dates.mjs';
import { parseArgs } from './lib/settings.mjs';

export const MIN_DESCRIPTION = 20;

/** Problems for one note's text: [{ file, line, rule, message }] (line is 0 for label problems). */
export function lintContent(file, content) {
  const problems = [];
  const add = (rule, message, line = 0) => problems.push({ file, line, rule, message });
  const note = parseNote(content);
  if (!note.hasFrontMatter) {
    add('no-front-matter', 'Missing front matter block (--- with status, updated, description) at the top.');
  } else {
    const { status, updated, description } = note.meta;
    if (!status) add('status-missing', 'Missing status label.');
    else if (!STATUSES.includes(status)) add('status-unknown', `Unknown status "${status}" (use ${STATUSES.join(', ')}).`);
    if (!updated) add('updated-missing', 'Missing updated label.');
    else if (!isIsoDate(updated)) add('updated-invalid', `updated must be a real date like 2026-12-10 (got "${updated}").`);
    if (!description) add('description-missing', 'Missing description label.');
    else if (description.length < MIN_DESCRIPTION) add('description-short', `description must be at least ${MIN_DESCRIPTION} characters (got ${description.length}).`);
  }
  splitLines(content).forEach((part, i) => {
    if (looksLikeFactLine(part.text) && !parseLine(part.text)) {
      add('malformed-fact-line', 'Line starts like a fact but does not match the fact line format.', i + 1);
    }
  });
  return problems;
}

/** Lint every note (archive files included). Sorted by file, then line. */
export function lintRepo(repoRoot) {
  const problems = [];
  for (const rel of listNoteFiles(repoRoot, { includeArchive: true })) {
    problems.push(...lintContent(rel, readFileSync(join(repoRoot, rel), 'utf8')));
  }
  return problems;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const problems = lintRepo(positional[0] ?? '.');
  if (flags.json) {
    console.log(JSON.stringify({ ok: problems.length === 0, problems }, null, 2));
  } else if (problems.length === 0) {
    console.log('Lint: no problems.');
  } else {
    for (const p of problems) console.log(`${p.file}${p.line ? `:${p.line}` : ''}  [${p.rule}] ${p.message}`);
    console.log(`\n${problems.length} problem(s).`);
  }
  process.exit(problems.length ? 1 : 0);
}
