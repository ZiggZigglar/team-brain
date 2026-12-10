// Inbox item file format. One small markdown file per item at
// inbox/<department>/<timestamp>-<id>.md with a front matter block, then the item text:
//
//   ---
//   author: Dana Reyes
//   email: dana@bluebird.example
//   sourceType: person        (person | agent)
//   door: MCP                 (MCP | Forms)
//   department: dispatch
//   createdAt: 2026-12-10T02:03:04.000Z
//   id: a1b2c3
//   ---
//   The item text, exactly as submitted.
//
// Zero dependencies.

export const SOURCE_TYPES = ['person', 'agent'];
export const INBOX_DOORS = ['MCP', 'Forms'];
const FIELDS = ['author', 'email', 'sourceType', 'door', 'department', 'createdAt', 'id'];
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** One plain address, nothing else on the line. */
export const SINGLE_EMAIL = /^[^\s@,;<>()"']+@[^\s@,;<>()"']+\.[A-Za-z]{2,}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/**
 * @typedef {{ author: string, email: string, sourceType: 'person'|'agent', door: 'MCP'|'Forms',
 *   department: string, createdAt: string, id: string, body: string }} InboxItem
 */

function check(item) {
  for (const k of FIELDS) {
    if (typeof item[k] !== 'string' || item[k].trim() === '') throw new Error(`Inbox item needs ${k}`);
    if (/[\r\n]/.test(item[k])) throw new Error(`Inbox item ${k} must be one line`);
  }
  if (typeof item.body !== 'string') throw new Error('Inbox item needs a body');
  if (!SINGLE_EMAIL.test(item.email)) throw new Error('Bad email (one address only)');
  if (!SOURCE_TYPES.includes(item.sourceType)) throw new Error('Bad sourceType (use person or agent)');
  if (!INBOX_DOORS.includes(item.door)) throw new Error(`Bad door (use ${INBOX_DOORS.join(' or ')})`);
  if (!SAFE_NAME.test(item.department)) throw new Error('Bad department (letters, digits, - and _ only)');
  if (!SAFE_NAME.test(item.id)) throw new Error('Bad id (letters, digits, - and _ only)');
  if (!ISO.test(item.createdAt)) throw new Error('Bad createdAt (ISO UTC like 2026-12-10T02:03:04.000Z)');
}

/** Format an inbox item file. Throws on a bad field. @param {InboxItem} item */
export function formatInboxItem(item) {
  check(item);
  const head = FIELDS.map((k) => `${k}: ${item[k]}`).join('\n');
  return `---\n${head}\n---\n${item.body}`;
}

/**
 * Parse an inbox item file. Returns null when the front matter or a field is missing or odd.
 * @returns {InboxItem | null}
 */
export function parseInboxItem(text) {
  if (typeof text !== 'string') return null;
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return null;
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(': ');
    if (i > 0) meta[line.slice(0, i)] = line.slice(i + 2);
  }
  const item = { ...Object.fromEntries(FIELDS.map((k) => [k, meta[k]])), body: m[2] };
  try { check(item); } catch { return null; }
  return /** @type {InboxItem} */ (item);
}

/** Repo-relative path: inbox/<department>/<timestamp>-<id>.md, timestamp like 20261210T020304Z. */
export function inboxPath({ department, createdAt, id }) {
  const stamp = createdAt.replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '');
  return `inbox/${department}/${stamp}-${id}.md`;
}
