// Refused and quarantined entries of a nightly run record: ids and rule names only.
// One shared reader for the digest, the Teams notices and the card checks, so an id or a rule
// that is not plain never reaches a card, a log or a summary.
import { SAFE_ID } from './proposals.mjs';

/** Rule names are short lowercase words with dashes. */
export const RULE = /^[a-z0-9][a-z0-9-]{0,40}$/;

/**
 * @param {object} record a parsed `.editor/runs/<night>.json`
 * @returns {{ total: number, items: { id: string, rules: string[], sources?: string[] }[] }}
 *   total counts every refused and quarantined entry; items keeps only those with a plain id
 *   (rules filtered to plain names, or ['unknown'] when none is usable; `sources`, the plain
 *   source item ids of a refused proposal, when there are any). Refused first, then quarantined.
 */
export function refusedEntries(record) {
  const list = (v) => (Array.isArray(v) ? v : []);
  const all = [...list(record?.refused), ...list(record?.quarantined)];
  const items = [];
  for (const e of all) {
    if (typeof e?.id !== 'string' || !SAFE_ID.test(e.id)) continue;
    const rules = list(e.rules).filter((r) => typeof r === 'string' && RULE.test(r));
    const sources = list(e.sources).filter((x) => typeof x === 'string' && SAFE_ID.test(x));
    items.push({ id: e.id, rules: rules.length ? rules : ['unknown'], ...(sources.length ? { sources } : {}) });
  }
  return { total: all.length, items };
}
