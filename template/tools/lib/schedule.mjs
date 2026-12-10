// Scheduling helpers for workflows that run at a local hour in the company timezone.
// GitHub Actions cron is UTC only, so a workflow is scheduled at every UTC time that can be
// the wanted local time (standard and daylight time) and its first step checks the local
// hour. Zero dependencies.

function partsIn(timezone, date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date);
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  return { y: get('year'), mo: get('month'), d: get('day'), h: get('hour'), mi: get('minute'), s: get('second') };
}

/** Minutes the timezone is ahead of UTC at `date` (negative west of Greenwich). */
export function utcOffsetMinutes(timezone, date) {
  const p = partsIn(timezone, date);
  const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
}

/** The local hour (0 to 23) in a timezone. */
export const localHour = (timezone, now = new Date()) => partsIn(timezone, now).h;

/** True when it is `hour` o'clock (any minute) in the timezone. */
export const isEditorHour = (timezone, now = new Date(), hour = 2) => localHour(timezone, now) === hour;

/**
 * True at `hour` or the hour after it (any minute). The extra hour lets a delayed cron run and
 * covers the spring-forward night, when the wanted hour does not exist; callers skip a run that
 * already happened (nightly: the run record; digest: the week's marker).
 */
export const isEditorWindow = (timezone, now = new Date(), hour = 2) => {
  const h = localHour(timezone, now);
  return h === hour || h === (hour + 1) % 24;
};

/** The local day of the week in a timezone: 0 is Sunday, 1 is Monday. */
export function localWeekday(timezone, now = new Date()) {
  const p = partsIn(timezone, now);
  return new Date(Date.UTC(p.y, p.mo - 1, p.d)).getUTCDay();
}

/** True when the local hour is `hour` and, when `weekday` is given, the local day matches. */
export function isLocalTime(timezone, now = new Date(), { hour, weekday } = {}) {
  if (localHour(timezone, now) !== hour) return false;
  return weekday === undefined || localWeekday(timezone, now) === weekday;
}

/**
 * Cron lines (UTC) for `hour:minute` local time in winter and summer of `year`.
 * One line when the zone has no daylight time. With `weekday` (0 Sunday to 6 Saturday, local)
 * the day-of-week field follows the local day, which can differ from the UTC day.
 */
export function cronFor(timezone, year = new Date().getUTCFullYear(), hour = 2, minute = 5, { weekday } = {}) {
  const lines = new Set();
  for (const month of [0, 6]) {
    const off = utcOffsetMinutes(timezone, new Date(Date.UTC(year, month, 15, 12)));
    const total = hour * 60 + minute - off;
    const m = ((total % 1440) + 1440) % 1440;
    const dow = weekday === undefined ? '*' : (((weekday + Math.floor(total / 1440)) % 7) + 7) % 7;
    lines.add(`${m % 60} ${Math.floor(m / 60)} * * ${dow}`);
  }
  return [...lines].sort((a, b) => Number(a.split(' ')[1]) - Number(b.split(' ')[1]) || Number(a.split(' ')[0]) - Number(b.split(' ')[0]));
}

/** The UTC instant of a local date (YYYY-MM-DD) and clock time in a timezone. Handles daylight time. */
export function zonedTime(timezone, date, hour = 0, minute = 0) {
  const [y, mo, d] = date.split('-').map(Number);
  const wall = Date.UTC(y, mo - 1, d, hour, minute);
  let guess = wall - utcOffsetMinutes(timezone, new Date(wall)) * 60000;
  guess = wall - utcOffsetMinutes(timezone, new Date(guess)) * 60000;
  return new Date(guess);
}
