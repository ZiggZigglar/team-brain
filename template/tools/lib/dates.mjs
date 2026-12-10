// Date helpers. Dates are plain YYYY-MM-DD strings; all math is done in UTC
// so daylight saving time never shifts a result.

const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86400000;

function toUtc(s) {
  const m = typeof s === 'string' ? ISO.exec(s) : null;
  if (!m) throw new Error(`Not a valid date (expected YYYY-MM-DD): ${String(s)}`);
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) {
    throw new Error(`Not a valid date (no such day): ${s}`);
  }
  return d;
}

function fmt(d) {
  return d.toISOString().slice(0, 10);
}

export function isIsoDate(s) {
  try {
    toUtc(s);
    return true;
  } catch {
    return false;
  }
}

/** Today's date (YYYY-MM-DD) in an IANA timezone. `now` is injectable for tests. */
export function todayIn(timezone = 'UTC', now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function addDays(date, n) {
  const d = toUtc(date);
  d.setUTCDate(d.getUTCDate() + n);
  return fmt(d);
}

/** Whole days from `a` to `b` (positive when b is later). */
export function daysBetween(a, b) {
  return Math.round((toUtc(b) - toUtc(a)) / DAY_MS);
}

export function isValidTimezone(tz) {
  if (typeof tz !== 'string' || tz === '') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
