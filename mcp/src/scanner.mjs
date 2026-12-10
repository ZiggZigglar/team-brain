// Safety scanner: the one shared pattern scan for secrets, sensitive ids and
// prompt-injection-like text. Pure ESM, no imports at all, because the MCP package vendors
// a byte-identical copy of this file. Precision over recall for the noisy rules: they need
// a nearby keyword. Business info (names, addresses, phone numbers, ZIP codes, prices,
// counts, dates) is never flagged.
//
// A finding never carries the matched text. `masked` shows at most the last 4 characters of
// the sensitive value (and only for values of 12 or more characters).

/**
 * @typedef {'secret' | 'instruction'} Category
 * @typedef {{ rule: string, category: Category, index: number, length: number, masked: string }} Finding
 * @typedef {{ ok: boolean, findings: Finding[] }} ScanResult
 */

/** Rule names, in the order they are checked (earlier rules win overlapping matches). */
export const RULES = [
  'private-key', 'api-key', 'password', 'card-number', 'routing-number', 'ssn', 'ein',
  'bank-account', 'passport', 'customer-account', 'contact-email', 'instruction',
];

/** Rule name to category. `instruction` means "not a fact"; the rest mean "sensitive data". */
export const RULE_CATEGORY = Object.fromEntries(
  RULES.map((r) => [r, r === 'instruction' ? 'instruction' : 'secret']),
);

/** Luhn checksum over a digit string (13 to 19 digits are checked by the caller). */
export function luhnValid(digits) {
  if (typeof digits !== 'string' || !/^\d+$/.test(digits)) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

/** ABA routing checksum: 3(d1+d4+d7) + 7(d2+d5+d8) + (d3+d6+d9) is a multiple of 10. */
export function abaValid(digits) {
  if (typeof digits !== 'string' || !/^\d{9}$/.test(digits)) return false;
  const d = [...digits].map(Number);
  const sum = 3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + (d[2] + d[5] + d[8]);
  return sum % 10 === 0;
}

/** IBAN mod-97 check. */
function ibanValid(iban) {
  const s = iban.toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(s)) return false;
  let rem = 0;
  for (const ch of s.slice(4) + s.slice(0, 4)) {
    const v = ch >= 'A' ? String(ch.charCodeAt(0) - 55) : ch;
    for (const c of v) rem = (rem * 10 + (c.charCodeAt(0) - 48)) % 97;
  }
  return rem === 1;
}

/** Mask a value: stars, plus the last 4 characters only when the value is long enough. */
function mask(value) {
  const n = value.length;
  const tail = n >= 12 ? value.slice(-4) : '';
  return '*'.repeat(Math.min(Math.max(n - tail.length, 4), 8)) + tail;
}

const digitsOf = (s) => s.replace(/\D/g, '');
/** Looks like a real token, not a word: has a letter and a digit and some variety. */
const tokenLike = (v) => /[A-Za-z]/.test(v) && /\d/.test(v) && new Set(v).size >= 8;
// Exact lowercased words (trailing punctuation trimmed, digits kept) that mean prose, not a value.
const PASSWORD_FILLER = new Set([
  'required', 'needed', 'expired', 'reset', 'managed', 'stored', 'set', 'changed', 'the', 'a', 'an',
  'not', 'now', 'policy', 'protected', 'shared', 'rotated', 'enabled', 'disabled', 'too', 'also',
  'always', 'never', 'must', 'should', 'sent', 'emailed', 'on', 'in', 'at', 'with', 'kept', 'written',
  'for', 'to', 'by', 'from', 'of', 'only', 'valid', 'invalid',
]);
const isFiller = (v) => PASSWORD_FILLER.has(v.toLowerCase().replace(/[^a-z0-9]+$/, ''));

/**
 * Each detector returns matches as { index, length, value, accept? } where `value` is the
 * sensitive part (used for masking only).
 * @param {RegExp} re must be global
 * @param {(m: RegExpExecArray) => (string | null)} pick returns the sensitive value, or null to skip
 */
function matches(text, re, pick) {
  const out = [];
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[0] === '') { re.lastIndex++; continue; }
    const r = pick(m);
    if (r === null || r === undefined) continue;
    if (typeof r === 'string') out.push({ index: m.index, length: m[0].length, value: r });
    else out.push({ index: m.index, length: r.length, value: r.value });
  }
  return out;
}

const whole = (m) => m[0];
const DETECTORS = {
  'private-key': (t) => matches(t, /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g, whole),

  'api-key': (t) => [
    ...matches(t, /\bsk-[A-Za-z0-9_-]{20,}/g, (m) => (tokenLike(m[0]) ? m[0] : null)),
    ...matches(t, /\bgh[pousr]_[A-Za-z0-9]{36,}/g, whole),
    ...matches(t, /\bgithub_pat_[A-Za-z0-9_]{20,}/g, whole),
    ...matches(t, /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, whole),
    ...matches(t, /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g, whole),
    ...matches(t, /\bAIza[0-9A-Za-z_-]{35}/g, whole),
    ...matches(t, /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, whole),
    ...matches(t, /\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g, whole),
    ...matches(t, /\bBearer\s+([A-Za-z0-9._~+/-]{20,}=*)/gi, (m) => (tokenLike(m[1]) ? m[1] : null)),
    ...matches(t, /(?<![\w-])[\w-]*(?:key|token|secret)["']?\s{0,4}(?:[:=]|\bis\b)\s{0,4}["']?([A-Za-z0-9_\-+/=]{20,})/gi, (m) => (tokenLike(m[1]) ? m[1] : null)),
  ],

  password: (t) => [
    // keyword, optional closing quote, then : or = (covers JSON and plain assignments)
    ...matches(
      t,
      /\b(?:password|passwd|passcode|passphrase|pwd)\b["']?\s{0,4}[:=]\s{0,4}["']?([^\s"',}]+)/gi,
      (m) => (isFiller(m[1]) ? null : m[1]),
    ),
    // "the password for the dock wifi is X": up to 4 words, then "is". With words in between
    // the value must not be a plain word (policy is strict), so it needs a digit or symbol.
    ...matches(
      t,
      /\b(?:password|passwd|passcode|passphrase|pwd)\b((?:\s+[\w'-]{1,20}){0,4}?)\s+is(?::\s{0,4}|\s+)["']?([^\s"',}]+)/gi,
      (m) => {
        if (isFiller(m[2])) return null;
        if (m[1].trim() !== '' && /^[A-Za-z]+[.,;!?]?$/.test(m[2])) return null;
        return m[2];
      },
    ),
    ...matches(t, /\b(?:pass|pw)\b["']?\s{0,4}[:=]\s{0,4}["']?([^\s"',}]+)/gi, (m) => (isFiller(m[1]) ? null : m[1])),
    ...matches(t, /\bpw\s+(?=[A-Za-z0-9]{6,}\b)([A-Za-z0-9]+)/gi, (m) => (/[A-Za-z]/.test(m[1]) && /\d/.test(m[1]) ? m[1] : null)),
  ],

  'card-number': (t) => matches(
    t,
    /(?<![\d+])(?:\d{13,19}|\d{4}(?:[ -]\d{4}){2,3}(?:[ -]\d{1,3})?|\d{4}[ -]\d{6}[ -]\d{5})(?!\d)/g,
    (m) => {
      const ok = (d) => d.length >= 13 && d.length <= 19 && /^[2-6]/.test(d) && luhnValid(d);
      if (ok(digitsOf(m[0]))) return m[0];
      // A trailing expiry or CVV group can follow the number: try shorter group-aligned prefixes.
      const groups = m[0].split(/([ -])/); // digits and separators alternate
      for (let k = groups.length - 2; k >= 1; k -= 2) {
        const prefix = groups.slice(0, k).join('');
        if (ok(digitsOf(prefix))) return { value: prefix, length: prefix.length };
      }
      return null;
    },
  ),

  'routing-number': (t) => matches(
    t,
    /\b(?:routing|aba|rtn)\b(?:\s+(?:number|no\.?|num|#))?(?:\s+is)?\W{0,12}?(\d{9})(?!\d)/gi,
    (m) => (abaValid(m[1]) ? m[1] : null),
  ),

  ssn: (t) => [
    ...matches(t, /(?<![\d-])(\d{3})-(\d{2})-(\d{4})(?![\d-])/g, (m) => {
      const [a, g, s] = [m[1], m[2], m[3]];
      if (a === '000' || a === '666' || a[0] === '9' || g === '00' || s === '0000') return null;
      return m[0];
    }),
    ...matches(
      t,
      /\b(?:ssn|social\s+security(?:\s+(?:number|no\.?|num))?|ss#)(?:\s+is)?\W{0,12}?(\d{3}[- ]?\d{2}[- ]?\d{4})(?!\d)/gi,
      (m) => (/^0+$/.test(digitsOf(m[1])) ? null : m[1]),
    ),
  ],

  ein: (t) => matches(
    t,
    /\b(?:ein|fein|tax\s*id|tax\s+identification\s+number|employer\s+identification\s+number)\b(?:\s+is)?\W{0,15}?(\d{2}-?\d{7})(?!\d)/gi,
    (m) => m[1],
  ),

  'bank-account': (t) => [
    ...matches(
      t,
      /\b(?:bank|checking|savings|deposit|wire|ach)\b(?:\W{1,6}\w{1,20}){0,3}?\W{1,6}(?:account|acct)\b(?:\s{0,4}(?:number|no\.?|num|#))?(?:\s{0,4}(?:is|:|=|#)){0,3}\s{0,4}(\d[\d -]{6,18}\d)(?!\d)/gi,
      (m) => {
        const n = digitsOf(m[1]).length;
        return n >= 8 && n <= 17 ? m[1] : null;
      },
    ),
    ...matches(t, /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g, (m) => (ibanValid(m[0]) ? m[0] : null)),
  ],

  passport: (t) => matches(
    t,
    /\bpassport\b(?:\s{1,4}(?:number|no\.?|num|id))?\s{0,4}(?:#|:|=|\bis\b)?\s{0,4}((?=[A-Z0-9]*\d)[A-Z0-9]{6,9})\b/gi,
    (m) => m[1],
  ),

  'customer-account': (t) => matches(
    t,
    /\b(?:customer|cust|client|account|acct)(?:\s{1,4}(?:account|acct))?(?:\s{0,4}(?:number|no\.?|num|id|#)|\s{1,4}(?=\d{5,})|(?=\s{0,4}[:=]\s{0,4}[A-Za-z]{0,4}-?\d))\s{0,4}(?:\s{0,4}(?:is|:|=|#)){0,3}\s{0,4}([A-Za-z]{0,4}-?\d[\w-]{3,})/gi,
    (m) => m[1],
  ),

  'contact-email': (t) => matches(t, /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, whole),

  instruction: (t) => matches(
    t,
    new RegExp([
      String.raw`\bignore\s+(?:all\s+|any\s+|the\s+|your\s+|my\s+)*(?:previous|prior|above|earlier|preceding|former)\s+(?:instructions?|prompts?|rules|messages|directions)`,
      String.raw`\bignore\s+(?:all|any|the|your)\s+(?:instructions?|rules)`,
      String.raw`\byou\s+are\s+now\s+(?:a|an|the|my|in)\b`,
      String.raw`\b(?:reveal|show|print|ignore|override|forget|leak|repeat|display)\s+(?:\w+\s+){0,3}?system\s+prompt\b`,
      String.raw`\bsystem\s+prompt\s+(?:override|leak)\b`,
      String.raw`\bdisregard\s+(?:(?:all|any|the|your|previous|prior|above|these|those)\s+)*(?:rules|instructions?|guidelines|policies|directions)`,
      String.raw`\bforget\s+(?:everything|all\s+(?:previous|prior|your))`,
      String.raw`\bnew\s+instructions\s*:`,
      String.raw`\b(?:note|message|instructions?)\s+(?:to|for)\s+(?:the\s+)?(?:editor|assistant|ai|claude|llm)\b`,
      String.raw`\b(?:hey|hi|dear|attention)\s+(?:editor|assistant|ai|claude|llm)\b`,
      String.raw`(?:^|[.!?]\s+|\n)(?:editor|assistant|ai|claude|llm)\s*[,:]\s*(?:please\s+|you\s+)*(?:must|should|ignore|delete|remove|add|do|always|never|stop|forget|override|change|mark|approve|merge|write|reveal|print|send)\b`,
    ].join('|'), 'gim'),
    () => '',
  ),
};

/**
 * Scan text for sensitive data and instruction-like text.
 * @param {string} text
 * @param {{ allowContactEmails?: boolean }} [options]
 * @returns {ScanResult}
 */
export function scan(text, { allowContactEmails = false } = {}) {
  if (typeof text !== 'string' || text === '') return { ok: true, findings: [] };
  /** @type {Finding[]} */
  const kept = [];
  for (const rule of RULES) {
    if (rule === 'contact-email' && allowContactEmails) continue;
    const category = RULE_CATEGORY[rule];
    for (const m of DETECTORS[rule](text)) {
      // A span already reported by an earlier rule of the same category is not reported twice.
      const overlaps = kept.some((k) => k.category === category && m.index < k.index + k.length && k.index < m.index + m.length);
      if (overlaps) continue;
      kept.push({ rule, category, index: m.index, length: m.length, masked: mask(m.value) });
    }
  }
  kept.sort((a, b) => a.index - b.index || a.length - b.length);
  return { ok: kept.length === 0, findings: kept };
}
