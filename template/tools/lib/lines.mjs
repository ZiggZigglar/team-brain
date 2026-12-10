// Fact lines: parse and format the exact line format. Zero dependencies.
//   fact:        - YYYY-MM-DD (Author Name, via DOOR): text
//   agent fact:  - YYYY-MM-DD (Agent Name, agent, via DOOR): text
//   struck:      - ~~YYYY-MM-DD (Author, via DOOR): text~~ (superseded YYYY-MM-DD by editor: reason)
//   reconfirmed: a fact line may end with " (reconfirmed YYYY-MM-DD)"
//   stale:       tools append " [stale]" last
import { isIsoDate, daysBetween } from './dates.mjs';

export const DOORS = ['MCP', 'Forms', 'editor'];
export const STALE_MARKER = ' [stale]';

const D = '\\d{4}-\\d{2}-\\d{2}';
const HEAD = `\\((.+?)(, agent)?, via (MCP|Forms|editor)\\)`;
const FACT = new RegExp(`^- (${D}) ${HEAD}: (.+?)(?: \\(reconfirmed (${D})\\))?( \\[stale\\])?$`);
// Authors formatFact would refuse; parseLine rejects them too so tools never crash on them.
const BAD_AUTHOR = /, via |, agent/;
const STRUCK = new RegExp(`^- ~~(${D}) ${HEAD}: (.+?)~~ \\(superseded (${D}) by ([^:]+): (.+)\\)$`);

/**
 * Parse one line. Returns null when it is not a fact line.
 * Result: { kind: 'fact'|'struck', date, author, agent, door, text,
 *   reconfirmed (date|null), stale (bool),
 *   supersededOn, supersededBy, reason (struck only) }
 */
export function parseLine(line) {
  if (typeof line !== 'string') return null;
  let m = FACT.exec(line);
  if (m && BAD_AUTHOR.test(m[2])) return null;
  if (m) {
    if (!isIsoDate(m[1]) || (m[6] && !isIsoDate(m[6]))) return null;
    return {
      kind: 'fact', date: m[1], author: m[2], agent: Boolean(m[3]), door: m[4],
      text: m[5], reconfirmed: m[6] ?? null, stale: Boolean(m[7]),
    };
  }
  m = STRUCK.exec(line);
  if (m && BAD_AUTHOR.test(m[2])) return null;
  if (m) {
    if (!isIsoDate(m[1]) || !isIsoDate(m[6])) return null;
    return {
      kind: 'struck', date: m[1], author: m[2], agent: Boolean(m[3]), door: m[4],
      text: m[5], reconfirmed: null, stale: false,
      supersededOn: m[6], supersededBy: m[7], reason: m[8],
    };
  }
  return null;
}

export const isFactLine = (line) => parseLine(line) !== null;

/** True when a line looks like it is meant to be a fact line (for lint). */
export function looksLikeFactLine(line) {
  return new RegExp(`^- (~~)?${D}`).test(line);
}

function checkFields({ date, author, door, text }) {
  if (!isIsoDate(date)) throw new Error(`Bad date: ${date}`);
  if (!DOORS.includes(door)) throw new Error(`Bad door: ${door} (use ${DOORS.join(', ')})`);
  for (const [k, v] of Object.entries({ author, text })) {
    if (typeof v !== 'string' || v.trim() === '') throw new Error(`${k} is required`);
    if (/[\r\n]/.test(v)) throw new Error(`${k} must be one line`);
  }
  if (BAD_AUTHOR.test(author)) throw new Error('author may not contain ", via" or ", agent"');
}

const headOf = (f) => `(${f.author}${f.agent ? ', agent' : ''}, via ${f.door})`;

/** Format a fact line from { date, author, agent?, door, text, reconfirmed?, stale? }. */
export function formatFact(f) {
  checkFields(f);
  let s = `- ${f.date} ${headOf(f)}: ${f.text}`;
  if (f.reconfirmed) {
    if (!isIsoDate(f.reconfirmed)) throw new Error(`Bad reconfirmed date: ${f.reconfirmed}`);
    s += ` (reconfirmed ${f.reconfirmed})`;
  }
  if (f.stale) s += STALE_MARKER;
  return s;
}

/** Format a struck line from a parsed fact plus { date, by, reason } of the supersede. */
export function formatStruck(f, { date, by, reason }) {
  checkFields(f);
  if (!isIsoDate(date)) throw new Error(`Bad superseded date: ${date}`);
  if (typeof by !== 'string' || by.trim() === '' || by.includes(':')) throw new Error('by must be a name without a colon');
  if (typeof reason !== 'string' || reason.trim() === '' || /[\r\n]/.test(reason)) throw new Error('reason must be one line');
  return `- ~~${f.date} ${headOf(f)}: ${f.text}~~ (superseded ${date} by ${by}: ${reason})`;
}

/** Strike a fact line (string in, string out). Reconfirmed and stale markers are dropped. */
export function strikeLine(line, { date, by, reason }) {
  const p = parseLine(line);
  if (!p) throw new Error(`Not a fact line: ${line}`);
  if (p.kind === 'struck') throw new Error(`Line is already struck: ${line}`);
  return formatStruck(p, { date, by, reason });
}

/** Add or replace the reconfirmed date. Clears a stale marker. */
export function reconfirmLine(line, date) {
  const p = parseLine(line);
  if (!p) return line; // unparseable (hand-edited) lines are left alone
  if (p.kind !== 'fact') throw new Error(`Not a live fact line: ${line}`);
  return formatFact({ ...p, reconfirmed: date, stale: false });
}

/** Person (2) outranks agent (1). */
export const rank = (p) => (p.agent ? 1 : 2);

/** The date that counts for age: a reconfirmed date beats the line date. */
export const effectiveDate = (p) => p.reconfirmed ?? p.date;

/**
 * Which of two parsed facts wins a conflict: higher rank first (human beats
 * agent), then the newer effective date. Returns 'a', 'b', or 'tie'.
 */
export function winner(a, b) {
  if (rank(a) !== rank(b)) return rank(a) > rank(b) ? 'a' : 'b';
  const d = daysBetween(effectiveDate(a), effectiveDate(b));
  if (d === 0) return 'tie';
  return d > 0 ? 'b' : 'a';
}

/** Whole days since the line was written or last reconfirmed. */
export const ageDays = (p, today) => daysBetween(effectiveDate(p), today);

/** Stale means strictly more than `staleDays` old (90 days old is fine, 91 is stale). */
export const isStale = (p, today, staleDays = 90) => p.kind === 'fact' && ageDays(p, today) > staleDays;

/**
 * Identity of a fact regardless of whether it was struck, reconfirmed or marked stale.
 * Used by the guard to decide whether a line "still exists".
 */
export const factKey = (p) => `${p.date}|${p.author}|${p.agent ? 'agent' : 'person'}|${p.door}|${p.text}`;

/** Split text into lines but remember each line's ending, so files can be rebuilt byte for byte. */
export function splitLines(content) {
  const out = [];
  const re = /([^\r\n]*)(\r\n|\n|$)/g;
  let m;
  while ((m = re.exec(content)) !== null) {
    if (m[0] === '' ) break;
    out.push({ text: m[1], eol: m[2] });
    if (m[2] === '') break;
  }
  return out;
}

export const joinLines = (parts) => parts.map((p) => p.text + p.eol).join('');
