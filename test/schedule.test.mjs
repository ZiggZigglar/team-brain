import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cronFor, isLocalTime, localWeekday, zonedTime } from '../template/tools/lib/schedule.mjs';

test('localWeekday: 0 is Sunday, 1 is Monday', () => {
  assert.equal(localWeekday('UTC', new Date('2026-12-07T10:00:00Z')), 1);
  assert.equal(localWeekday('America/Chicago', new Date('2026-12-07T05:00:00Z')), 0); // Sunday 11 PM
  assert.equal(localWeekday('Pacific/Auckland', new Date('2026-12-06T20:00:00Z')), 1); // Monday 9 AM
});

test('isLocalTime: hour and optional weekday', () => {
  const monday8 = new Date('2026-12-07T14:03:00Z'); // 8 AM CST on Monday
  assert.equal(isLocalTime('America/Chicago', monday8, { hour: 8, weekday: 1 }), true);
  assert.equal(isLocalTime('America/Chicago', monday8, { hour: 8, weekday: 2 }), false);
  assert.equal(isLocalTime('America/Chicago', monday8, { hour: 9, weekday: 1 }), false);
  assert.equal(isLocalTime('America/Chicago', monday8, { hour: 8 }), true);
  assert.equal(isLocalTime('America/Chicago', new Date('2026-07-06T13:03:00Z'), { hour: 8, weekday: 1 }), true); // CDT
});

test('cronFor with a weekday: Monday 8 AM local as UTC cron lines', () => {
  assert.deepEqual(cronFor('America/Chicago', 2026, 8, 0, { weekday: 1 }), ['0 13 * * 1', '0 14 * * 1']);
  assert.deepEqual(cronFor('UTC', 2026, 8, 0, { weekday: 1 }), ['0 8 * * 1']);
  // Ahead of UTC by more than 8 hours: Monday 8 AM local is still Sunday evening in UTC.
  assert.deepEqual(cronFor('Asia/Tokyo', 2026, 8, 0, { weekday: 1 }), ['0 23 * * 0']);
  // Far behind UTC: Monday 8 AM Honolulu is Monday 18:00 UTC; Monday 20 PM would roll to Tuesday.
  assert.deepEqual(cronFor('Pacific/Honolulu', 2026, 20, 0, { weekday: 1 }), ['0 6 * * 2']);
});

test('cronFor without a weekday is unchanged', () => {
  assert.deepEqual(cronFor('America/Chicago', 2026), ['5 7 * * *', '5 8 * * *']);
});

test('zonedTime: a local date and clock time as the UTC instant, daylight time included', () => {
  assert.equal(zonedTime('America/Chicago', '2026-12-07', 8, 0).toISOString(), '2026-12-07T14:00:00.000Z');
  assert.equal(zonedTime('America/Chicago', '2026-07-06', 8, 0).toISOString(), '2026-07-06T13:00:00.000Z');
  assert.equal(zonedTime('UTC', '2026-12-07', 8, 0).toISOString(), '2026-12-07T08:00:00.000Z');
  assert.equal(zonedTime('Asia/Kolkata', '2026-12-07', 8, 0).toISOString(), '2026-12-07T02:30:00.000Z');
});
