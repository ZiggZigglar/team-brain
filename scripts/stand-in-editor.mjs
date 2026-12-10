#!/usr/bin/env node
// Stand-in for the Claude editor, for the offline demo and tests: copies a fixed proposals
// file to <repoRoot>/.editor/proposals.json. No AI, no network.
// Usage: node scripts/stand-in-editor.mjs <repoRoot> [proposalsFile]
import { copyFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SAMPLE_PROPOSALS = join(dirname(fileURLToPath(import.meta.url)), '..', 'examples', 'sample-company', 'stand-in', 'proposals.json');

export function standIn(repoRoot, file = SAMPLE_PROPOSALS) {
  const target = join(repoRoot, '.editor', 'proposals.json');
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(file, target);
  return target;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [root, file] = process.argv.slice(2);
  if (!root) {
    process.stderr.write('Usage: node scripts/stand-in-editor.mjs <repoRoot> [proposalsFile]\n');
    process.exitCode = 2;
  } else process.stdout.write(`Wrote ${standIn(root, file)}\n`);
}
