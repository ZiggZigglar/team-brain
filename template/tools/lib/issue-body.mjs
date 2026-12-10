// GitHub issue body for one editor change. Zero dependencies.
//
// The body starts with a machine block in an HTML comment (hidden on GitHub), then a
// plain-language summary for the champion. The approval workflow parses the machine block:
//
//   <!-- team-brain
//   branch: brain/2026-12-10/p1        (empty for questions)
//   proposal-id: p1
//   department: sales
//   night: 2026-12-10
//   type: supersede                    (add | supersede | stale | question)
//   waits: true                        (true = needs approval, false = already merged)
//   note: departments/sales/pricing.md
//   conflict: false
//   unsure: false
//   target: - 2026-11-01 (...): old line   (supersede, stale, some questions)
//   line: - 2026-12-09 (...): new line     (add, supersede, some questions)
//   -->
//
// Nothing from an inbox item appears here except the proposed fact line itself.

const KEYS = [
  ['branch', 'branch'], ['proposal-id', 'proposalId'], ['department', 'department'], ['night', 'night'],
  ['type', 'type'], ['waits', 'waits'], ['note', 'note'], ['conflict', 'conflict'], ['unsure', 'unsure'],
  ['target', 'target'], ['line', 'line'],
];
const BOOLS = new Set(['waits', 'conflict', 'unsure']);
const OPTIONAL = new Set(['branch', 'target', 'line']);
const OPEN = '<!-- team-brain';

const one = (v) => (v === undefined || v === null ? '' : String(v));
// Model-written text is shown as inline code, so links, images, mentions and other markdown
// never render. A backtick inside the text would close the span, so it becomes a quote.
const shown = (v) => `\`${one(v).replaceAll('`', "'")}\``;

function checkValue(k, v) {
  if (v.includes('-->') || v.includes('<!--')) throw new Error(`${k} may not contain an HTML comment marker`);
  if (/[\r\n]/.test(v)) throw new Error(`${k} must be one line`);
}

const noteName = (note) => note.split('/').slice(note.startsWith('company/') ? 1 : 2).join('/');

/** Short title with no inbox text: department, kind of change and note name. */
export function issueTitle({ department, type, note }) {
  const n = noteName(note);
  const what = {
    add: `Add a fact to ${n}`, supersede: `Update a fact in ${n}`,
    stale: `Mark a fact stale in ${n}`, question: `Question about ${n}`,
  }[type] ?? `Change in ${n}`;
  return `[${department}] ${what}`;
}

/**
 * @param {{ branch?: string, proposalId: string, department: string, night: string, type: string,
 *   waits: boolean, note: string, target?: string, line?: string, reason: string,
 *   conflict?: boolean, unsure?: boolean, staleDays?: number }} f
 */
export function formatIssueBody(f) {
  const vals = Object.fromEntries(KEYS.map(([, prop]) => [prop, BOOLS.has(prop) ? String(Boolean(f[prop])) : one(f[prop])]));
  for (const [k, v] of Object.entries(vals)) checkValue(k, v);
  checkValue('reason', one(f.reason));
  const machine = [OPEN, ...KEYS.map(([key, prop]) => `${key}: ${vals[prop]}`), '-->'].join('\n');

  const out = [machine, ''];
  const intro = {
    add: 'The nightly editor wants to add a new fact.',
    supersede: 'The nightly editor wants to replace an older fact with a newer one. The old line is struck through, never deleted.',
    stale: 'The nightly editor thinks this fact may be out of date and wants to mark it stale.',
    question: 'The nightly editor has a question for the department champion. Nothing changes until someone answers.',
  }[f.type] ?? 'The nightly editor proposes a change.';
  out.push(intro, '', `**Note:** \`${f.note}\``, '');
  if (f.target) out.push('**Old line:**', '', `> ${shown(f.target)}`, '');
  if (f.line) out.push('**New line:**', '', `> ${shown(f.line)}`, '');
  if (f.type === 'stale') out.push(`**Stale:** this line will get the \` [stale]\` marker until someone reconfirms it.`, '');
  out.push(`**Why:** ${shown(f.reason)}`, '');
  const flags = [];
  if (f.conflict) flags.push('**Conflict:** this disagrees with something already in the notes. Please check which is right.');
  if (f.unsure) flags.push('**Unsure:** the editor was not confident about this one.');
  if (flags.length) out.push(...flags, '');
  if (f.type === 'question') out.push('Answer by commenting on this issue or telling the admin.');
  else if (f.waits) out.push('This change **waits for the champion**: approve it to merge, or reject it to drop it.');
  else out.push('This change was **already merged** (FYI). You can still undo it within the undo window.');
  return `${out.join('\n')}\n`;
}

/** Parse the machine block. Returns null when there is none. */
export function parseIssueBody(text) {
  if (typeof text !== 'string') return null;
  const start = text.indexOf(OPEN);
  if (start === -1) return null;
  const end = text.indexOf('-->', start);
  if (end === -1) return null;
  const raw = {};
  for (const line of text.slice(start + OPEN.length, end).split(/\r?\n/)) {
    const i = line.indexOf(': ');
    const j = line.indexOf(':');
    if (i > 0) raw[line.slice(0, i)] = line.slice(i + 2);
    else if (j > 0 && line.slice(j + 1).trim() === '') raw[line.slice(0, j)] = '';
  }
  const out = {};
  for (const [key, prop] of KEYS) {
    const v = raw[key] ?? '';
    if (BOOLS.has(prop)) out[prop] = v === 'true';
    else if (OPTIONAL.has(prop)) out[prop] = v === '' ? null : v;
    else out[prop] = v;
  }
  return out;
}
