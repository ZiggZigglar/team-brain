import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseLine, formatFact, formatStruck, strikeLine, reconfirmLine, rank, effectiveDate,
  winner, isStale, factKey, looksLikeFactLine,
} from '../template/tools/lib/lines.mjs';

const FACT = '- 2026-12-10 (Jane Doe, via MCP): Dock 4 opens at 6 AM.';
const AGENT = '- 2026-12-10 (Quote Bot, agent, via Forms): Rate is 2 dollars.';

test('parse a person fact, an agent fact', () => {
  assert.deepEqual(parseLine(FACT), {
    kind: 'fact', date: '2026-12-10', author: 'Jane Doe', agent: false, door: 'MCP',
    text: 'Dock 4 opens at 6 AM.', reconfirmed: null, stale: false,
  });
  const a = parseLine(AGENT);
  assert.equal(a.agent, true);
  assert.equal(a.author, 'Quote Bot');
  assert.equal(a.door, 'Forms');
});

test('format round-trips fact, agent, reconfirmed, stale', () => {
  for (const l of [
    FACT, AGENT,
    `${FACT} (reconfirmed 2027-01-02)`,
    `${FACT} [stale]`,
    `${FACT} (reconfirmed 2027-01-02) [stale]`,
    '- 2026-12-10 (Editor Bot, agent, via editor): text: with colon (and parens)',
  ]) assert.equal(formatFact(parseLine(l)), l);
});

test('strike and supersede formatting and parsing', () => {
  const struck = strikeLine(FACT, { date: '2026-12-11', by: 'editor', reason: 'Dock moved' });
  assert.equal(struck, '- ~~2026-12-10 (Jane Doe, via MCP): Dock 4 opens at 6 AM.~~ (superseded 2026-12-11 by editor: Dock moved)');
  const p = parseLine(struck);
  assert.equal(p.kind, 'struck');
  assert.equal(p.text, 'Dock 4 opens at 6 AM.');
  assert.equal(p.supersededOn, '2026-12-11');
  assert.equal(p.supersededBy, 'editor');
  assert.equal(p.reason, 'Dock moved');
  assert.equal(formatStruck(p, { date: p.supersededOn, by: p.supersededBy, reason: p.reason }), struck);
  assert.throws(() => strikeLine(struck, { date: '2026-12-12', by: 'editor', reason: 'x' }), /already struck/);
  assert.throws(() => strikeLine('hello', { date: '2026-12-12', by: 'editor', reason: 'x' }), /Not a fact/);
});

test('striking drops reconfirmed and stale markers', () => {
  const s = strikeLine(`${FACT} (reconfirmed 2027-01-02) [stale]`, { date: '2027-02-01', by: 'Sam Roe', reason: 'changed' });
  assert.ok(s.startsWith('- ~~2026-12-10 (Jane Doe, via MCP): Dock 4 opens at 6 AM.~~'));
  assert.equal(parseLine(s).supersededBy, 'Sam Roe');
});

test('non-fact lines and bad dates do not parse', () => {
  for (const l of ['# Heading', 'plain prose', '- a bullet', '- 2026-13-40 (Jane Doe, via MCP): x',
    '- 2026-12-10 (Jane Doe, via Email): x', '- 2026-12-10 (Jane Doe, via MCP):']) {
    assert.equal(parseLine(l), null, l);
  }
  assert.equal(looksLikeFactLine('- 2026-13-40 (Jane Doe, via MCP): x'), true);
  assert.equal(looksLikeFactLine('- a bullet'), false);
});

test('formatFact validates input', () => {
  assert.throws(() => formatFact({ date: 'nope', author: 'A', door: 'MCP', text: 'x' }), /date/);
  assert.throws(() => formatFact({ date: '2026-12-10', author: 'A', door: 'Email', text: 'x' }), /door/);
  assert.throws(() => formatFact({ date: '2026-12-10', author: 'A', door: 'MCP', text: 'a\nb' }), /one line/);
});

test('rank, effective date and winner', () => {
  const person = parseLine(FACT), agent = parseLine(AGENT);
  assert.equal(rank(person), 2);
  assert.equal(rank(agent), 1);
  assert.equal(winner(person, agent), 'a');
  assert.equal(winner(agent, person), 'b');
  const older = parseLine('- 2026-01-01 (Jane Doe, via MCP): old');
  const newer = parseLine('- 2026-02-01 (Sam Roe, via MCP): new');
  assert.equal(winner(older, newer), 'b');
  assert.equal(winner(newer, older), 'a');
  assert.equal(winner(older, older), 'tie');
  // an old agent line is still outranked by an older human line
  assert.equal(winner(parseLine('- 2020-01-01 (Jane Doe, via MCP): x'), parseLine('- 2026-01-01 (Bot, agent, via MCP): y')), 'a');
});

test('reconfirmed date beats the line date', () => {
  const p = parseLine(`${FACT} (reconfirmed 2027-01-02)`);
  assert.equal(effectiveDate(p), '2027-01-02');
  assert.equal(effectiveDate(parseLine(FACT)), '2026-12-10');
  const older = parseLine('- 2026-12-20 (Sam Roe, via MCP): x');
  assert.equal(winner(older, p), 'b');
  assert.equal(parseLine(reconfirmLine(`${FACT} (reconfirmed 2027-01-02) [stale]`, '2027-03-01')).stale, false);
  assert.equal(parseLine(reconfirmLine(FACT, '2027-03-01')).reconfirmed, '2027-03-01');
});

test('isStale is strict at 90 days', () => {
  const p = parseLine('- 2026-01-01 (Jane Doe, via MCP): x');
  assert.equal(isStale(p, '2026-04-01'), false); // 90 days
  assert.equal(isStale(p, '2026-04-02'), true); // 91 days
});

test('factKey ignores struck, reconfirmed and stale state', () => {
  const k = factKey(parseLine(FACT));
  assert.equal(factKey(parseLine(`${FACT} (reconfirmed 2027-01-02) [stale]`)), k);
  assert.equal(factKey(parseLine(strikeLine(FACT, { date: '2026-12-11', by: 'editor', reason: 'r' }))), k);
});

test('parseLine rejects authors that formatFact would reject', () => {
  assert.equal(parseLine('- 2026-12-10 (Bob, agent smith, via MCP): x'), null);
  assert.equal(parseLine('- 2026-12-10 (A, via B, via MCP): x'), null);
  assert.equal(looksLikeFactLine('- 2026-12-10 (A, via B, via MCP): x'), true);
});

test('reconfirmLine leaves unparseable lines alone instead of throwing', () => {
  const bad = '- 2026-12-10 (A, via B, via MCP): x';
  assert.equal(reconfirmLine(bad, '2027-01-01'), bad);
});
