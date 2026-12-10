// A fake `gh` command for tests and the offline demo. It never touches the network: it
// appends each call (argv, plus the --body-file text) as one JSON line to a log file and
// prints a made-up issue URL for `gh issue create`.
import { mkdirSync, writeFileSync, chmodSync, existsSync, readFileSync } from 'node:fs';
import { join, delimiter } from 'node:path';

const SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs');
const log = process.env.FAKE_GH_LOG;
const argv = process.argv.slice(2);
const entry = { argv };
const i = argv.indexOf('--body-file');
if (i !== -1) entry.body = fs.readFileSync(argv[i + 1], 'utf8');
let n = 0;
if (fs.existsSync(log)) n = fs.readFileSync(log, 'utf8').split('\\n').filter(Boolean).length;
fs.appendFileSync(log, JSON.stringify(entry) + '\\n');
if (argv[0] === 'issue' && argv[1] === 'create') process.stdout.write('https://github.example/bluebird/brain/issues/' + (n + 1) + '\\n');
`;

/**
 * Install a fake gh into `<dir>/bin`. Returns { binDir, logPath, env, calls() }.
 * `env` is a copy of process.env with the fake first on PATH.
 */
export function installFakeGh(dir) {
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const gh = join(binDir, 'gh');
  // CommonJS on purpose: the file has no extension, so Node treats it as CommonJS.
  writeFileSync(gh, SCRIPT);
  chmodSync(gh, 0o755);
  const logPath = join(dir, 'gh-calls.jsonl');
  const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH}`, FAKE_GH_LOG: logPath };
  const calls = () => (existsSync(logPath)
    ? readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { binDir, logPath, env, calls };
}
