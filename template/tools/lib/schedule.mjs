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
 * Cron lines (UTC) for `hour:minute` local time in winter and summer of `year`.
 * One line when the zone has no daylight time.
 */
export function cronFor(timezone, year = new Date().getUTCFullYear(), hour = 2, minute = 5) {
  const lines = new Set();
  for (const month of [0, 6]) {
    const off = utcOffsetMinutes(timezone, new Date(Date.UTC(year, month, 15, 12)));
    const m = (((hour * 60 + minute - off) % 1440) + 1440) % 1440;
    lines.add(`${m % 60} ${Math.floor(m / 60)} * * *`);
  }
  return [...lines].sort((a, b) => Number(a.split(' ')[1]) - Number(b.split(' ')[1]) || Number(a.split(' ')[0]) - Number(b.split(' ')[0]));
}
