#!/usr/bin/env node
// Fill a card and post it to Teams. The webhook URL comes from the TEAMS_WEBHOOK_URL
// environment variable (a GitHub secret); without it the tool says so and exits 0, so
// workflows keep working for companies that do not use Teams.
// Usage: node post-card.mjs <digest|fyi|refused-alert|approval-request>
//          (--data '<json>' | --data-file <path>) [--dry-run]
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fillCard, postCard } from './lib/cards.mjs';
import { parseArgs } from './lib/settings.mjs';

async function main(argv) {
  const { positional, flags } = parseArgs(argv, ['data', 'data-file']);
  const name = positional[0];
  const raw = typeof flags.data === 'string' ? flags.data : typeof flags['data-file'] === 'string' ? readFileSync(flags['data-file'], 'utf8') : '{}';
  const card = fillCard(name, JSON.parse(raw));
  if (flags['dry-run']) { process.stdout.write(`${JSON.stringify(card, null, 2)}\n`); return 0; }
  const url = process.env.TEAMS_WEBHOOK_URL;
  if (!url) { process.stdout.write('TEAMS_WEBHOOK_URL is not set; no Teams card was posted.\n'); return 0; }
  await postCard(url, card);
  process.stdout.write('Teams card posted.\n');
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { process.stderr.write(`${e.message}\n`); process.exitCode = 1; });
}
