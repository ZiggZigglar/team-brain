// A stateful fake `gh` for the setup tests. State lives in a JSON file: repos, labels, secrets
// (names; values only so tests can prove they arrived through stdin), variables, and every call.
// Never touches the network.
import { mkdirSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { join, delimiter } from 'node:path';

const SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs');
const cp = require('node:child_process');
const statePath = process.env.FAKE_GH_STATE;
const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const argv = process.argv.slice(2);
st.calls.push(argv);
const save = () => fs.writeFileSync(statePath, JSON.stringify(st));
const flag = (f) => { const i = argv.indexOf(f); return i === -1 ? undefined : argv[i + 1]; };
const repo = flag('--repo');
const [cmd, sub] = argv;
const fail = (m, code = 1) => { save(); process.stderr.write(m + '\\n'); process.exit(code); };
if (st.failCommands && st.failCommands.includes(cmd + ' ' + sub)) fail('forced failure');
let out = '';
if (cmd === '--version') out = 'gh version 2.0.0 (fake)\\n';
else if (cmd === 'auth' && sub === 'status') { if (st.notLoggedIn) fail('You are not logged into any GitHub hosts.'); }
else if (cmd === 'api' && argv[1] === 'user') { if (!st.user) fail('no user'); out = '{"login":"' + st.user + '"}\\n'; }
else if (cmd === 'api') { const org = argv[1].replace('orgs/', ''); if (!st.orgs.includes(org)) fail('gh: Not Found (HTTP 404)'); out = '{"login":"' + org + '"}\\n'; }
else if (cmd === 'repo' && sub === 'view') { if (!st.repos.includes(argv[2])) fail('Could not resolve to a Repository'); out = '{"name":"x"}\\n'; }
else if (cmd === 'repo' && sub === 'create') { if (!argv.includes('--private')) fail('fake gh: repo create without --private'); st.repos.push(argv[2]); }
else if (cmd === 'repo' && sub === 'clone') { fs.mkdirSync(argv[3], { recursive: true }); cp.spawnSync('git', ['init', '-q', argv[3]]); cp.spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/' + argv[2] + '.git'], { cwd: argv[3] }); }
else if (cmd === 'label' && sub === 'list') out = JSON.stringify((st.labels[repo] || []).map((name) => ({ name }))) + '\\n';
else if (cmd === 'label' && sub === 'create') { (st.labels[repo] = st.labels[repo] || []).push(argv[2]); st.labelInfo.push({ repo, name: argv[2], color: flag('--color'), description: flag('--description') }); }
else if (cmd === 'secret' && sub === 'list') out = JSON.stringify((st.secrets[repo] || []).map((name) => ({ name }))) + '\\n';
else if (cmd === 'secret' && sub === 'set') {
  if (argv.includes('--body') || argv.includes('-b')) fail('fake gh: secret value on the command line');
  const value = fs.readFileSync(0, 'utf8');
  (st.secrets[repo] = st.secrets[repo] || []).push(argv[2]);
  st.secretValues[repo + ' ' + argv[2]] = value;
}
else if (cmd === 'variable' && sub === 'list') out = JSON.stringify(Object.entries(st.variables[repo] || {}).map(([name, value]) => ({ name, value }))) + '\\n';
else if (cmd === 'variable' && sub === 'set') { (st.variables[repo] = st.variables[repo] || {})[argv[2]] = flag('--body'); }
else fail('fake gh: unsupported ' + argv.join(' '));
save();
process.stdout.write(out);
`;

export const MUTATING = [['repo', 'create'], ['repo', 'clone'], ['label', 'create'], ['secret', 'set'], ['variable', 'set']];

/** Install into `<dir>/bin`. */
export function installSetupGh(dir, { repos = [], orgs = ['bluebird'] } = {}) {
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const gh = join(binDir, 'gh');
  writeFileSync(gh, SCRIPT);
  chmodSync(gh, 0o755);
  const statePath = join(dir, 'gh-state.json');
  writeFileSync(statePath, JSON.stringify({ calls: [], repos, orgs, labels: {}, labelInfo: [], secrets: {}, secretValues: {}, variables: {} }));
  const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH}`, FAKE_GH_STATE: statePath };
  const state = () => JSON.parse(readFileSync(statePath, 'utf8'));
  const update = (fn) => { const s = state(); fn(s); writeFileSync(statePath, JSON.stringify(s)); };
  return {
    env, state, update,
    calls: () => state().calls,
    mutating: () => state().calls.filter(([c, s]) => MUTATING.some(([a, b]) => a === c && b === s)),
    mark: () => state().calls.length,
    since: (n) => state().calls.slice(n),
  };
}
