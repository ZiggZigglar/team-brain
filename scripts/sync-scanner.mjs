#!/usr/bin/env node
// Copies the shared scanner and inbox format into mcp/src so the MCP package can be
// published and used on its own, byte for byte identical to the company-side tools.
// Usage: node scripts/sync-scanner.mjs [--check]
import { copyFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export const VENDORED = ['scanner.mjs', 'inbox.mjs'];

export function differing() {
  return VENDORED.filter((f) => {
    try {
      return !readFileSync(join(root, 'template/tools/lib', f)).equals(readFileSync(join(root, 'mcp/src', f)));
    } catch { return true; }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    const bad = differing();
    if (bad.length) { console.error(`Out of sync: ${bad.join(', ')}. Run npm run sync-scanner.`); process.exit(1); }
    console.log('Vendored copies are identical.');
  } else {
    for (const f of VENDORED) copyFileSync(join(root, 'template/tools/lib', f), join(root, 'mcp/src', f));
    console.log(`Copied ${VENDORED.join(', ')} into mcp/src.`);
  }
}
