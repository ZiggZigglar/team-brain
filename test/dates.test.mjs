import { test } from 'node:test';
import assert from 'node:assert/strict';
import { todayIn, addDays, daysBetween, isIsoDate } from '../lib/dates.mjs';

test('todayIn respects the timezone', () => {
  const now = new Date('2026-12-10T03:30:00Z');
  assert.equal(todayIn('UTC', now), '2026-12-10');
  assert.equal(todayIn('America/Chicago', now), '2026-12-09');
  assert.equal(todayIn('Asia/Tokyo', now), '2026-12-10');
});

test('addDays crosses month, year and leap boundaries', () => {
  assert.equal(addDays('2026-12-10', 30), '2027-01-09');
  assert.equal(addDays('2026-03-01', -1), '2026-02-28');
  assert.equal(addDays('2028-02-28', 1), '2028-02-29');
  assert.equal(addDays('2026-12-10', 0), '2026-12-10');
});

test('daysBetween is signed', () => {
  assert.equal(daysBetween('2026-12-10', '2026-12-11'), 1);
  assert.equal(daysBetween('2026-12-11', '2026-12-10'), -1);
  assert.equal(daysBetween('2026-09-11', '2026-12-10'), 90);
  assert.equal(daysBetween('2026-03-01', '2026-03-01'), 0);
});

test('isIsoDate validates real dates only', () => {
  assert.equal(isIsoDate('2026-12-10'), true);
  assert.equal(isIsoDate('2026-02-30'), false);
  assert.equal(isIsoDate('12/10/2026'), false);
  assert.equal(isIsoDate(20261210), false);
});

test('bad input throws', () => {
  assert.throws(() => addDays('nope', 1), /date/);
  assert.throws(() => daysBetween('2026-01-01', 'x'), /date/);
});
