// A stateful fake `gh` for the approval tests. It keeps issues in a JSON file, supports the
// few commands the approval tools use (issue create, view, list, comment, close, edit and
// label create) and logs every call. Never touches the network.
import { mkdirSync, writeFileSync, chmodSync, existsSync, readFileSync } from 'node:fs';
import { join, delimiter } from 'node:path';

const SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs');
const statePath = process.env.FAKE_GH_STATE;
const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const argv = process.argv.slice(2);
st.calls.push(argv);
const all = (flag) => argv.flatMap((a, i) => (argv[i - 1] === flag ? [a] : []));
const one = (flag) => all(flag)[0];
const bodyOf = () => (one('--body-file') ? fs.readFileSync(one('--body-file'), 'utf8') : one('--body') ?? '');
const [cmd, sub] = argv;
const issue = (n) => { const i = st.issues.find((x) => x.number === Number(n)); if (!i) { console.error('GraphQL: Could not resolve to an issue or pull request with the number of ' + n + '. (repository.issue)'); process.exit(1); } return i; };
const names = (i) => i.labels.map((l) => l.name);
let out = '';
if (st.failOnce && st.failOnce.includes(cmd + ' ' + sub)) { st.failOnce.splice(st.failOnce.indexOf(cmd + ' ' + sub), 1); fs.writeFileSync(statePath, JSON.stringify(st)); console.error('forced one-time failure'); process.exit(1); }
if (st.failCommands && st.failCommands.includes(cmd + ' ' + sub)) { fs.writeFileSync(statePath, JSON.stringify(st)); console.error(st.failMessage || 'forced failure'); process.exit(1); }
if (cmd === 'issue' && sub === 'create') {
  const n = st.issues.length + 1;
  st.issues.push({ number: n, title: one('--title'), body: bodyOf(), state: 'OPEN', createdAt: st.now, labels: all('--label').map((name) => ({ name })), comments: [], closeReason: null });
  out = 'https://github.example/bluebird/brain/issues/' + n + '\\n';
} else if (cmd === 'issue' && sub === 'view') {
  out = JSON.stringify(issue(argv[2])) + '\\n';
} else if (cmd === 'issue' && sub === 'list') {
  const state = one('--state') || 'open';
  const labels = all('--label');
  out = JSON.stringify(st.issues.filter((i) => (state === 'all' || i.state.toLowerCase() === state) && labels.every((l) => names(i).includes(l)))) + '\\n';
} else if (cmd === 'issue' && sub === 'comment') {
  issue(argv[2]).comments.push({ body: bodyOf(), createdAt: st.now, author: { login: process.env.FAKE_GH_USER || 'github-actions' } });
} else if (cmd === 'issue' && sub === 'close') {
  const i = issue(argv[2]); i.state = 'CLOSED'; i.closeReason = one('--reason') || 'completed';
} else if (cmd === 'issue' && sub === 'edit') {
  const i = issue(argv[2]);
  for (const l of all('--remove-label')) i.labels = i.labels.filter((x) => x.name !== l);
  for (const l of all('--add-label')) if (!names(i).includes(l)) i.labels.push({ name: l });
} else if (cmd === 'api') {
  const m = /issues\\/(\\d+)\\/events/.exec(argv.join(' '));
  const ev = (st.events && st.events[m[1]]) || [];
  out = JSON.stringify(argv.includes('--slurp') ? [ev] : ev) + '\\n';
} else if (cmd === 'label') {
  // nothing to do
} else { console.error('fake gh: unsupported ' + argv.join(' ')); process.exit(1); }
fs.writeFileSync(statePath, JSON.stringify(st));
process.stdout.write(out);
`;

/** Install into `<dir>/bin`. Returns { env, state(), update(fn), setNow(iso), issue(n), calls(), failOn(...cmds) }. */
export function installStatefulGh(dir, now = '2026-12-10T08:00:00Z') {
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const gh = join(binDir, 'gh');
  writeFileSync(gh, SCRIPT);
  chmodSync(gh, 0o755);
  const statePath = join(dir, 'gh-state.json');
  writeFileSync(statePath, JSON.stringify({ now, issues: [], calls: [] }));
  const env = { ...process.env, PATH: `${binDir}${delimiter}${process.env.PATH}`, FAKE_GH_STATE: statePath };
  const state = () => JSON.parse(readFileSync(statePath, 'utf8'));
  const update = (fn) => { const s = state(); fn(s); writeFileSync(statePath, JSON.stringify(s)); };
  return {
    env, state, update,
    setNow: (iso) => update((s) => { s.now = iso; }),
    issue: (n) => state().issues.find((i) => i.number === n),
    labels: (n) => state().issues.find((i) => i.number === n).labels.map((l) => l.name).sort(),
    calls: () => state().calls,
    failOn: (...cmds) => update((s) => { s.failCommands = cmds; }),
    failOnce: (...cmds) => update((s) => { s.failOnce = cmds; }),
    exists: () => existsSync(statePath),
  };
}
