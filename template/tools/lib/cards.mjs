// Teams Adaptive Cards: fill the templates in `cards/` and post them to a Teams Workflows
// webhook. Zero dependencies; `fetch` is injected so tests never touch the network.
//
// Values are validated and escaped before they go in. Card text never carries inbox text:
// refused alerts take an item id and rule names only, and anything else passed in is ignored.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SAFE_ID } from './proposals.mjs';
import { RULE } from './refused.mjs';
import { isIsoDate } from './dates.mjs';

export const CARD_NAMES = ['digest', 'fyi', 'refused-alert', 'approval-request'];
// cards/ sits next to tools/ in the company repo (and in template/ in this package).
const CARDS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'cards');
const PLACEHOLDER = /\$\{([A-Za-z][A-Za-z0-9]*)\}/g;
const MAX_TEXT = 200;
const MAX_LIST = 25;

/** `; item a` or `; items a, b` for safe source ids, else ''. */
export function sourcesNote(sources) {
  const ok = Array.isArray(sources) ? sources.filter((x) => typeof x === 'string' && SAFE_ID.test(x)) : [];
  return ok.length ? `; ${ok.length === 1 ? 'item' : 'items'} ${ok.join(', ')}` : '';
}

function template(name, dir = CARDS_DIR) {
  if (!CARD_NAMES.includes(name)) throw new Error(`Unknown card "${String(name).slice(0, 40)}"`);
  return JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8'));
}

function walk(node, fn, key = '') {
  if (typeof node === 'string') return fn(node, key);
  if (Array.isArray(node)) return node.map((x) => walk(x, fn, key));
  if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v, fn, k)]));
  return node;
}

/** Placeholder names a card uses. */
export function placeholdersOf(name, dir) {
  const found = new Set();
  walk(template(name, dir), (s) => { for (const m of s.matchAll(PLACEHOLDER)) found.add(m[1]); return s; });
  return [...found];
}

// Text shows in a TextBlock, which renders a markdown subset. Escape it, drop line breaks
// and angle brackets, and defuse @ mentions.
function plain(v) {
  let s = String(v).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (s.length > MAX_TEXT) s = `${s.slice(0, MAX_TEXT - 3)}...`;
  return s.replace(/[<>]/g, (c) => (c === '<' ? '‹' : '›')).replace(/@/g, '＠').replace(/[\\`*_~[\]()#|!]/g, '\\$&');
}

function checked(field, value) {
  const bad = () => { throw new Error(`Card field "${field}" is not valid`); };
  if (/Url$/.test(field)) {
    let u;
    try { u = new URL(String(value)); } catch { bad(); }
    if (u.protocol !== 'https:' || u.username || u.password) bad();
    return u.href;
  }
  if (/Count$|Days$|^issueNumber$/.test(field)) {
    if (!(Number.isInteger(value) && value >= 0) && !/^\d{1,6}$/.test(String(value))) bad();
    return String(Number(value));
  }
  if (field === 'itemId') {
    if (typeof value !== 'string' || !SAFE_ID.test(value)) bad();
    return value;
  }
  if (field === 'items' || field === 'refusedIds') {
    // [{ id, rules: [...], sources?: [...] }]: only ids and rule names, never item text. A
    // refused proposal may name its source inbox item ids (unsafe ones are left out).
    if (!Array.isArray(value) || (field === 'items' && value.length === 0)) bad();
    const one = (e) => {
      const rules = e?.rules;
      if (typeof e?.id !== 'string' || !SAFE_ID.test(e.id) || !Array.isArray(rules) || !rules.length || !rules.every((r) => typeof r === 'string' && RULE.test(r))) bad();
      return `${e.id} (${rules.join(', ')}${sourcesNote(e.sources)})`;
    };
    const shown = value.slice(0, MAX_LIST).map(one);
    if (value.length > MAX_LIST) shown.push(`+${value.length - MAX_LIST} more`);
    return shown.length ? shown.join('; ') : 'none';
  }
  if (field === 'rules') {
    const list = Array.isArray(value) ? value : String(value).split(/[,\s]+/).filter(Boolean);
    if (!list.length || !list.every((r) => typeof r === 'string' && RULE.test(r))) bad();
    return list.join(', ');
  }
  if (field === 'night' || field === 'week') {
    if (!isIsoDate(value)) bad();
    return value;
  }
  if (typeof value !== 'string' && typeof value !== 'number') bad();
  return plain(value);
}

/** Fill a card template. Returns a new card object; throws a clear error for a missing or bad field. */
export function fillCard(name, data = {}, { dir } = {}) {
  const t = template(name, dir);
  const names = placeholdersOf(name, dir);
  const missing = names.filter((n) => data[n] === undefined || data[n] === null);
  if (missing.length) throw new Error(`Card "${name}" is missing: ${missing.join(', ')}`);
  const values = Object.fromEntries(names.map((n) => [n, checked(n, data[n])]));
  return walk(t, (s) => s.replace(PLACEHOLDER, (_, n) => values[n]));
}

/**
 * POST a card to a Teams Workflows webhook. The URL is a secret: it is never put in an error.
 * @param {string} url
 * @param {object} card
 * @param {{ fetch?: Function }} o
 */
export async function postCard(url, card, { fetch = globalThis.fetch } = {}) {
  if (typeof url !== 'string' || url === '') throw new Error('No webhook URL given (set the TEAMS_WEBHOOK_URL secret).');
  if (!url.startsWith('https://')) throw new Error('The webhook URL must start with https://');
  const body = JSON.stringify({
    type: 'message',
    attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null, content: card }],
  });
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(15000) });
  } catch {
    throw new Error('Posting the card to Teams failed (network error).');
  }
  if (!res.ok) throw new Error(`Teams answered ${res.status} to the card.`);
  return { status: res.status };
}
