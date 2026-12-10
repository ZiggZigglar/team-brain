#!/usr/bin/env node
// No-AI inbox pre-scan. Reads inbox item files (*.md) under a directory, runs the safety
// scanner on each item's text and author, and prints JSON:
//   { clean: [paths], quarantined: [{ path, id, rules }] }
// It moves and deletes nothing, and never prints flagged text (ids and rule names only).
// Exit code 0 when it ran (quarantine is not an error), 2 on a usage error.
// Usage: node prescan.mjs <inboxDir> [--root <repoRoot>] [--allow-contact-emails] [--json]
import { existsSync, readFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scan } from './lib/scanner.mjs';
import { parseInboxItem } from './lib/inbox.mjs';
import { listFiles } from './lib/notes.mjs';
import { loadSettings, parseArgs } from './lib/settings.mjs';

/**
 * @param {string} inboxDir
 * @param {{ allowContactEmails?: boolean }} [options]
 * @returns {{ clean: string[], quarantined: { path: string, id: string, rules: string[] }[] }}
 */
export function prescan(inboxDir, { allowContactEmails = false } = {}) {
  const clean = [];
  const quarantined = [];
  if (!existsSync(inboxDir)) return { clean, quarantined };
  for (const rel of listFiles(inboxDir)) {
    if (!rel.endsWith('.md')) continue;
    const path = join(inboxDir, rel);
    const text = readFileSync(path, 'utf8');
    const item = parseInboxItem(text);
    // The body is what gets scanned, plus the author field. An item that does not parse is
    // scanned whole so nothing slips through on a malformed header.
    const parts = item ? [item.body, item.author] : [text];
    const rules = new Set();
    for (const part of parts) {
      for (const f of scan(part, { allowContactEmails }).findings) rules.add(f.rule);
    }
    if (rules.size === 0) clean.push(path);
    else quarantined.push({ path, id: item ? item.id : basename(rel, '.md'), rules: [...rules] });
  }
  return { clean, quarantined };
}

function main(argv) {
  const { positional, flags } = parseArgs(argv, ['root']);
  if (positional.length !== 1) {
    process.stderr.write('Usage: node prescan.mjs <inboxDir> [--root <repoRoot>] [--allow-contact-emails] [--json]\n');
    return 2;
  }
  const root = typeof flags.root === 'string' ? flags.root : '.';
  const allowContactEmails = flags['allow-contact-emails'] === true || loadSettings(root).allowContactEmails;
  process.stdout.write(`${JSON.stringify(prescan(positional[0], { allowContactEmails }), null, 2)}\n`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
