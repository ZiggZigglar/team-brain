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
import { parseInboxItem, SINGLE_EMAIL } from './lib/inbox.mjs';
import { listFiles } from './lib/notes.mjs';
import { loadSettings, parseArgs } from './lib/settings.mjs';

/** Span of the first `email:` line inside the front matter block, or null. */
function ownEmailLine(text) {
  const end = text.indexOf('\n---', 4);
  const m = /^email: .*$/m.exec(end === -1 ? text : text.slice(0, end));
  // Exempt only a line holding exactly one address; two addresses on it must still flag.
  return m && SINGLE_EMAIL.test(m[0].slice('email: '.length).trim()) ? { start: m.index, end: m.index + m[0].length } : null;
}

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
    // The whole raw file is scanned, so extra or duplicate header lines cannot hide anything.
    // Only the item's own `email:` header line is exempt, and only from the contact-email rule.
    const exempt = item ? ownEmailLine(text) : null;
    const rules = new Set();
    for (const f of scan(text, { allowContactEmails }).findings) {
      if (f.rule === 'contact-email' && exempt && f.index >= exempt.start && f.index < exempt.end) continue;
      rules.add(f.rule);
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
