// Validator for `.editor/proposals.json`, the file the nightly Claude editor writes.
// The format is documented in editor/PROPOSALS.md. Zero dependencies.
//
// validateProposals(doc, options) returns
//   { night, valid: [proposal], invalid: [{ id, errors }], refused: [{ id, rules, sources }],
//     converted: [{ id, from, to, why }], accounted: [inbox item ids] }
// `accounted` holds the sources of valid and refused entries: the inbox items the night
// may consume. Item bodies (options.items[id].body) are only read here, never returned.
// Error messages never repeat a proposal's line, target or reason text, so they are safe
// to put in logs and run records.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseLine, winner, splitLines } from './lines.mjs';
import { isIsoDate, daysBetween, todayIn } from './dates.mjs';
import { scan } from './scanner.mjs';
import { DEFAULT_THRESHOLDS } from './config.mjs';

export const PROPOSAL_TYPES = ['add', 'supersede', 'stale', 'question', 'refuse'];
export const COMPANY = 'company';
export const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DEPT_RESERVED = new Set(['INDEX.md', 'RULES.md', 'README.md']);
const MAX_TEXT = 500;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isText = (v) => typeof v === 'string' && v.trim() !== '' && !/[\r\n]/.test(v) && v.length <= MAX_TEXT;
// Text that would break the HTML comment carrying machine fields in issue bodies.
const breaksComment = (v) => typeof v === 'string' && (v.includes('-->') || v.includes('<!--'));

/**
 * Check a note path. Allowed: `company/<name>.md` (not README.md) and
 * `departments/<department>/<path>.md` (not INDEX.md, RULES.md, README.md, log/ or archive/).
 * Returns an error string or null.
 */
export function checkNotePath(note, department) {
  if (typeof note !== 'string' || note === '') return 'note is required';
  if (note.includes('\\') || note.startsWith('/')) return 'note must be a relative path with forward slashes';
  const parts = note.split('/');
  if (!parts.every((s) => SEGMENT.test(s))) return 'note path has an unsafe part';
  if (!note.endsWith('.md')) return 'note must be a .md file';
  if (parts[0] === COMPANY) {
    if (department !== COMPANY) return 'company notes need department "company"';
    if (parts.length < 2 || note === 'company/README.md') return 'note is not a company note';
    return null;
  }
  if (parts[0] !== 'departments' || parts.length < 3) return 'note must be under departments/<department>/ or company/';
  if (parts[1] !== department) return 'note is not in the proposal department';
  if (parts.length === 3 && DEPT_RESERVED.has(parts[2])) return 'note may not be an index, rules or readme file';
  if (parts[2] === 'log' || parts[2] === 'archive') return 'note may not be in log/ or archive/';
  return null;
}

/** The date a source item counts as written on: UTC date or the company-timezone date. */
function itemDates(item, timezone) {
  const at = new Date(item.createdAt);
  if (Number.isNaN(at.getTime())) return [];
  return [item.createdAt.slice(0, 10), todayIn(timezone || 'UTC', at)];
}

const STOPWORDS = new Set(('the and for are was were has have had with this that from now per its our your their there '
  + 'they them then than not but all any each who what when which also only about after before over under more most some '
  + 'such very can may must should would could will been into out off our you she him her his been being does did done '
  + 'just like new old one two').split(' '));

/** Content words: lowercase, 3+ characters, not stopwords; decimals like 2.40 and 5,000 stay whole. */
export function contentWords(text) {
  const words = String(text).toLowerCase().match(/[a-z0-9]+(?:[.,][0-9]+)*/g) ?? [];
  return words.filter((w) => w.length >= 3 && !STOPWORDS.has(w));
}

/** Number-like tokens with commas, dollar and percent signs dropped: $1,200 -> 1200, 30% -> 30. */
export function numbersIn(text) {
  return (String(text).match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map((n) => n.replaceAll(',', ''));
}

/**
 * True when at least half of the line's unique content words appear in the source text and
 * every number in the line appears in the source text too (so figures cannot be padded in
 * or silently changed).
 */
export function wordsCovered(lineText, sourceText) {
  const words = [...new Set(contentWords(lineText))];
  if (words.length === 0) return false;
  const have = new Set(contentWords(sourceText));
  const nums = new Set(numbersIn(sourceText));
  if (!numbersIn(lineText).every((n) => nums.has(n))) return false;
  return words.filter((w) => have.has(w)).length * 2 >= words.length;
}

/**
 * True when a change must wait for the champion: company notes always, unknown departments
 * always, every change in a department added fewer than `newDepartmentReviewDays` days ago
 * (day 0 to 29 by default), and after that only conflict or unsure changes.
 */
export function mustWait(p, night, settings = {}) {
  if (p.conflict || p.unsure) return true;
  if (p.department === COMPANY) return true;
  const dept = (settings.departments ?? []).find((d) => d && d.name === p.department);
  if (!dept || !isIsoDate(dept.addedOn)) return true;
  const days = settings.thresholds?.newDepartmentReviewDays ?? DEFAULT_THRESHOLDS.newDepartmentReviewDays;
  return daysBetween(dept.addedOn, night) < days;
}

function readLines(repoRoot, note) {
  const path = join(repoRoot, note);
  if (!existsSync(path)) return null;
  return splitLines(readFileSync(path, 'utf8')).map((l) => l.text);
}

function secretRules(p, { allowContactEmails = false } = {}) {
  const rules = new Set();
  const texts = [p.line, p.target, p.reason, p.newNote?.title, p.newNote?.description];
  for (const t of texts) if (typeof t === 'string') for (const f of scan(t, { allowContactEmails }).findings) rules.add(f.rule);
  return [...rules];
}

/** Field checks for one entry. Returns { errors, p } where p is a normalized copy. */
function checkEntry(raw, ctx) {
  const errors = [];
  if (!isObj(raw)) return { errors: ['entry must be an object'], p: null };
  const p = { ...raw, conflict: raw.conflict ?? false, unsure: raw.unsure ?? false };
  if (!PROPOSAL_TYPES.includes(p.type)) errors.push(`type must be one of ${PROPOSAL_TYPES.join(', ')}`);
  if (!isText(p.reason)) errors.push(`reason is required (one line, up to ${MAX_TEXT} characters)`);
  if (typeof p.conflict !== 'boolean') errors.push('conflict must be true or false');
  if (typeof p.unsure !== 'boolean') errors.push('unsure must be true or false');
  if (!Array.isArray(p.sources) || !p.sources.every((s) => typeof s === 'string' && SAFE_ID.test(s))) {
    errors.push('sources must be a list of inbox item ids');
  } else if (p.sources.length === 0 && p.type !== 'stale') {
    errors.push('sources must name at least one inbox item');
  }
  for (const k of ['line', 'target', 'reason']) if (breaksComment(p[k])) errors.push(`${k} may not contain an HTML comment marker`);

  const deptOk = p.department === COMPANY || ctx.deptNames.has(p.department);
  if (p.type === 'refuse') {
    if (p.department !== undefined && !deptOk) errors.push('department is not a configured department');
    return { errors, p };
  }
  if (!deptOk) errors.push('department is not a configured department');
  const noteErr = checkNotePath(p.note, p.department);
  if (noteErr) errors.push(noteErr);

  const needsLine = p.type === 'add' || p.type === 'supersede';
  const needsTarget = p.type === 'supersede' || p.type === 'stale';
  let line = null, target = null;
  if (needsLine || (p.type === 'question' && p.line !== undefined)) {
    line = parseLine(p.line);
    if (!line || line.kind !== 'fact') errors.push('line is not in the exact fact line format');
    else if (line.stale || line.reconfirmed) errors.push('line may not carry a stale or reconfirmed marker');
  } else if (p.line !== undefined) errors.push(`line is not used for ${p.type}`);
  if (needsTarget || (p.type === 'question' && p.target !== undefined)) {
    target = parseLine(p.target);
    if (!target || target.kind !== 'fact') errors.push('target must be a live fact line');
    else if (p.type === 'stale' && target.stale) errors.push('target is already marked stale');
  } else if (p.target !== undefined) errors.push(`target is not used for ${p.type}`);
  if (errors.length) return { errors, p };

  if (ctx.repoRoot) {
    const lines = readLines(ctx.repoRoot, p.note);
    if (lines === null) {
      if (p.type !== 'add') errors.push('note does not exist');
      else if (!isObj(p.newNote) || !isText(p.newNote.title) || !isText(p.newNote.description) || p.newNote.description.length < 20) {
        errors.push('a new note needs newNote { title, description (20 characters or more) }');
      }
    } else {
      if (target && !lines.includes(p.target)) errors.push('target line is not in the note');
      if (p.type === 'add' && line && lines.some((l) => { const q = parseLine(l); return q?.kind === 'fact' && q.text === line.text; })) {
        errors.push('the same fact text is already in the note');
      }
    }
  }

  if (ctx.items && needsLine && line) {
    const srcs = p.sources.map((id) => ctx.items[id]);
    if (srcs.some((s) => !s)) errors.push('a source is not a clean inbox item of tonight');
    else if (!srcs.every((s) => s.author === line.author && (s.sourceType === 'agent') === line.agent && s.door === line.door)) {
      errors.push('every source must have the line author, agent flag and door');
    } else if (!srcs.some((s) => itemDates(s, ctx.timezone).includes(line.date))) {
      errors.push('line date must be the date of a source item');
    } else if (!wordsCovered(line.text, srcs.map((s) => s.body ?? '').join('\n'))) {
      errors.push('line wording must come from its source items');
    }
  }
  return { errors, p: { ...p, parsedLine: line, parsedTarget: target } };
}

/** Error code for a proposals file that is unusable as a whole. */
export const BAD_PROPOSALS_FILE = 'BAD_PROPOSALS_FILE';
function fileError(message) {
  const e = new Error(message);
  e.code = BAD_PROPOSALS_FILE;
  return e;
}

/**
 * Validate a proposals document.
 * @param {any} doc parsed JSON
 * @param {{ night?: string, repoRoot?: string, settings?: object, items?: Record<string, object> }} options
 */
export function validateProposals(doc, { night, repoRoot, settings = {}, items } = {}) {
  if (!isObj(doc)) throw fileError('proposals file must be a JSON object');
  if (!isIsoDate(doc.night)) throw fileError('proposals night must be a date like 2026-12-10');
  if (night && doc.night !== night) throw fileError(`proposals night ${doc.night} is not tonight (${night})`);
  if (!Array.isArray(doc.proposals)) throw fileError('proposals must be a list');

  const ctx = {
    repoRoot, items, timezone: settings.timezone,
    deptNames: new Set((settings.departments ?? []).filter(isObj).map((d) => d.name)),
  };
  const out = { night: doc.night, valid: [], invalid: [], refused: [], converted: [], accounted: [] };
  const account = (p) => { for (const s of p.sources) if (!out.accounted.includes(s)) out.accounted.push(s); };
  const seenIds = new Set();
  const seenTargets = new Set();

  doc.proposals.forEach((raw, i) => {
    // A model-written id is only repeated when it is a safe id; otherwise its position is used.
    const id = isObj(raw) && typeof raw.id === 'string' && SAFE_ID.test(raw.id) ? raw.id : `#${i + 1}`;
    const { errors, p } = checkEntry(raw, ctx);
    if (!(isObj(raw) && typeof raw.id === 'string' && SAFE_ID.test(raw.id))) errors.unshift('id must be letters, digits, - and _ (up to 64)');
    else if (seenIds.has(raw.id)) errors.push('id is a duplicate');
    if (errors.length === 0 && p.target !== undefined && p.type !== 'question') {
      const key = `${p.note}\n${p.target}`;
      if (seenTargets.has(key)) errors.push('another proposal already changes this target line');
      else seenTargets.add(key);
    }
    if (typeof raw?.id === 'string') seenIds.add(raw.id);

    // A secret wins over every other problem: the entry is refused (rule names only) and its
    // source items are consumed so the secret leaves the inbox.
    const rules = isObj(raw) ? secretRules(raw, { allowContactEmails: settings.allowContactEmails === true }) : [];
    if (rules.length) {
      // The source item ids (ids only) are kept next to the proposal id, so the admin can find
      // the inbox item to purge from the inbox repo's history.
      const sources = Array.isArray(raw.sources) ? [...new Set(raw.sources.filter((x) => typeof x === 'string' && SAFE_ID.test(x)))] : [];
      out.refused.push({ id, rules, sources });
      account({ sources });
      return;
    }
    if (errors.length) { out.invalid.push({ id, errors }); return; }

    let entry = p;
    if (p.type === 'supersede') {
      const w = winner(p.parsedLine, p.parsedTarget);
      let why = null;
      if (p.parsedLine.agent && !p.parsedTarget.agent) why = 'agent-over-human';
      else if (w === 'b') why = 'older-over-newer';
      if (why) {
        entry = { ...p, type: 'question', convertedFrom: 'supersede', conflict: true };
        out.converted.push({ id, from: 'supersede', to: 'question', why });
      }
    }
    const { parsedLine, parsedTarget, ...clean } = entry;
    out.valid.push(clean);
    account(clean);
  });
  return out;
}
