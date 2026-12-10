import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateProposals, mustWait, PROPOSAL_TYPES } from '../template/tools/lib/proposals.mjs';
import { tmp, put, fm } from './helpers.mjs';

const NIGHT = '2026-12-10';
const HUMAN = '- 2026-11-01 (Marco Diaz, via MCP): Dry van rate is 2.10 dollars per mile.';
const AGENT_OLD = '- 2026-11-01 (Quote Bot, agent, via MCP): Liftgate fee is 75 dollars.';
const NEW_HUMAN = '- 2026-12-09 (Dana Reyes, via MCP): Dry van rate is 2.40 dollars per mile.';
const NEW_AGENT = '- 2026-12-09 (Quote Bot, agent, via MCP): Dry van rate is 2.55 dollars per mile.';
const OLD_HUMAN_NEWER_TARGET = '- 2026-10-01 (Dana Reyes, via MCP): Dry van rate is 1.90 dollars per mile.';

const settings = {
  departments: [{ name: 'sales', title: 'Sales', addedOn: '2026-01-01' }, { name: 'finance', title: 'Finance', addedOn: '2026-12-01' }],
  timezone: 'UTC',
  thresholds: { newDepartmentReviewDays: 30 },
};

const items = {
  dana1: { id: 'dana1', author: 'Dana Reyes', sourceType: 'person', door: 'MCP', department: 'sales', createdAt: '2026-12-09T15:00:00.000Z', body: 'Dry van rate is now 2.40 dollars per mile.' },
  bot1: { id: 'bot1', author: 'Quote Bot', sourceType: 'agent', door: 'MCP', department: 'sales', createdAt: '2026-12-09T15:00:00.000Z', body: 'Dry van rate is 2.55 dollars per mile. Liftgate fee is 80 dollars. Fuel surcharge is 12 percent.' },
  old1: { id: 'old1', author: 'Dana Reyes', sourceType: 'person', door: 'MCP', department: 'sales', createdAt: '2026-10-01T15:00:00.000Z', body: 'Dry van rate is 1.90 dollars per mile.' },
  dana2: { id: 'dana2', author: 'Dana Reyes', sourceType: 'person', door: 'MCP', department: 'sales', createdAt: '2026-12-09T16:00:00.000Z', body: 'Lunch is at noon on Fridays.' },
};

function repo() {
  const root = tmp();
  put(root, 'departments/sales/pricing.md', `${fm()}# Pricing\n\n${HUMAN}\n${AGENT_OLD}\n`);
  put(root, 'company/holidays.md', `${fm()}# Holidays\n\n- 2026-11-01 (Jane Doe, via MCP): Office closed on New Year's Day.\n`);
  return root;
}

const base = (o = {}) => ({ id: 'p1', type: 'add', department: 'sales', note: 'departments/sales/pricing.md', line: NEW_HUMAN, reason: 'New rate from sales.', conflict: false, unsure: false, sources: ['dana1'], ...o });
const run = (proposals, opts = {}) => validateProposals({ night: NIGHT, proposals }, { repoRoot: repo(), settings, items, night: NIGHT, ...opts });

test('types are exactly the five documented ones', () => {
  assert.deepEqual(PROPOSAL_TYPES, ['add', 'supersede', 'stale', 'question', 'refuse']);
});

test('a good add and a good supersede pass', () => {
  const r = run([base(), base({ id: 'p2', type: 'supersede', target: HUMAN })]);
  assert.deepEqual(r.invalid, []);
  assert.deepEqual(r.valid.map((p) => p.id), ['p1', 'p2']);
  assert.equal(r.night, NIGHT);
});

test('the whole file is rejected when it is not the right shape or night', () => {
  assert.throws(() => validateProposals(null, { night: NIGHT }), /proposals/i);
  assert.throws(() => validateProposals({ night: NIGHT, proposals: 'x' }, { night: NIGHT }), /list/);
  assert.throws(() => validateProposals({ night: '2026-12-09', proposals: [] }, { night: NIGHT }), /night/);
});

test('malformed entries are rejected with reasons, without echoing text', () => {
  const r = run([
    base({ id: 'bad id!' }),
    base({ id: 'p2', type: 'rewrite' }),
    base({ id: 'p3', line: 'Dry van rate is 2.40.' }),
    base({ id: 'p4', line: `${NEW_HUMAN} [stale]` }),
    base({ id: 'p5', reason: '' }),
    base({ id: 'p6', conflict: 'yes' }),
    base({ id: 'p7', sources: 'dana1' }),
    base({ id: 'p8', department: 'marketing', note: 'departments/marketing/x.md' }),
    base({ id: 'p1' }), // duplicate of nothing yet valid? first p1 is 'bad id!' so this is the first p1
    base({ id: 'p1' }), // duplicate
    base({ id: 'p9', type: 'supersede', target: '- 2026-11-01 (Marco Diaz, via MCP): Not in the note.' }),
    base({ id: 'p10', type: 'stale', line: undefined, target: `${HUMAN} [stale]` }),
    base({ id: 'p11', line: '- 2026-12-09 (Dana Reyes, via MCP): has a --> marker' }),
  ]);
  const ids = r.invalid.map((x) => x.id);
  assert.deepEqual(ids, ['#1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p1', 'p9', 'p10', 'p11']);
  assert.deepEqual(r.valid.map((p) => p.id), ['p1']);
  for (const x of r.invalid) {
    assert.ok(x.errors.length > 0);
    assert.ok(!JSON.stringify(x.errors).includes('Dry van'), 'errors never echo the line text');
  }
});

test('notes outside allowed areas are rejected', () => {
  const bad = [
    'departments/sales/../finance/x.md', '/etc/passwd', 'departments/sales/INDEX.md', 'departments/sales/RULES.md',
    'departments/sales/log/2026.md', 'departments/sales/archive/pricing.md', 'departments/finance/x.md', 'README.md',
    '.team-brain/config.json', 'departments/sales/x.txt', 'company/README.md', 'departments/sales/.hidden.md', 'company\\x.md',
  ];
  const r = run(bad.map((note, i) => base({ id: `n${i}`, note })));
  assert.equal(r.valid.length, 0);
  assert.equal(r.invalid.length, bad.length);
});

test('company notes use department "company"', () => {
  const r = run([base({ department: 'company', note: 'company/holidays.md' })]);
  assert.deepEqual(r.invalid, []);
});

test('a new note needs newNote with a title and a long enough description', () => {
  const r1 = run([base({ note: 'departments/sales/new-lanes.md' })]);
  assert.equal(r1.invalid.length, 1);
  const r2 = run([base({ note: 'departments/sales/new-lanes.md', newNote: { title: 'New lanes', description: 'Lanes Bluebird added this winter.' } })]);
  assert.deepEqual(r2.invalid, []);
});

test('human beats agent: an agent line superseding a person becomes a question', () => {
  const r = run([base({ type: 'supersede', target: HUMAN, line: NEW_AGENT, sources: ['bot1'] })]);
  assert.deepEqual(r.invalid, []);
  assert.equal(r.valid.length, 1);
  const q = r.valid[0];
  assert.equal(q.type, 'question');
  assert.equal(q.conflict, true);
  assert.equal(q.convertedFrom, 'supersede');
  assert.equal(q.line, NEW_AGENT);
  assert.equal(q.target, HUMAN);
  assert.deepEqual(r.converted, [{ id: 'p1', from: 'supersede', to: 'question', why: 'agent-over-human' }]);
});

test('an agent may supersede an older agent line; an older line may not supersede a newer one', () => {
  const ok = run([base({ type: 'supersede', target: AGENT_OLD, line: '- 2026-12-09 (Quote Bot, agent, via MCP): Liftgate fee is 80 dollars.', sources: ['bot1'] })]);
  assert.equal(ok.valid[0].type, 'supersede');
  const older = run([base({ type: 'supersede', target: HUMAN, line: OLD_HUMAN_NEWER_TARGET, sources: ['old1'] })]);
  assert.equal(older.valid[0].type, 'question');
  assert.equal(older.converted[0].why, 'older-over-newer');
});

test('the line must match a source item: author, agent flag, door and date', () => {
  const forged = run([
    base({ id: 'f1', line: '- 2026-12-09 (Somebody Else, via MCP): Dry van rate is 2.40 dollars per mile.' }),
    base({ id: 'f2', line: NEW_HUMAN, sources: ['bot1'] }), // claims a person, item is an agent
    base({ id: 'f3', line: '- 2026-12-09 (Dana Reyes, via Forms): Dry van rate is 2.40 dollars per mile.' }),
    base({ id: 'f4', line: '- 2026-12-01 (Dana Reyes, via MCP): Dry van rate is 2.40 dollars per mile.' }),
    base({ id: 'f5', sources: ['nope'] }),
    base({ id: 'f6', sources: [] }),
  ]);
  assert.deepEqual(forged.invalid.map((x) => x.id), ['f1', 'f2', 'f3', 'f4', 'f5', 'f6']);
});

test('without an items map, source matching is skipped', () => {
  const r = run([base({ sources: ['whatever'] })], { items: undefined });
  assert.deepEqual(r.invalid, []);
});

test('secrets in a proposed line or reason are refused by rule name only', () => {
  const r = run([
    base({ id: 's1', line: '- 2026-12-09 (Dana Reyes, via MCP): Dry van rate is 2.40 dollars per mile, card 4111 1111 1111 1111.' }),
    base({ id: 's2', reason: 'The wifi password is Blue-Bird-42-xyz' }),
  ]);
  assert.equal(r.valid.length, 0);
  // The accounted source item ids ride along (ids only), so the admin can find what to purge.
  assert.deepEqual(r.refused, [{ id: 's1', rules: ['card-number'], sources: ['dana1'] }, { id: 's2', rules: ['password'], sources: ['dana1'] }]);
  assert.ok(!JSON.stringify(r).includes('4111'));
  assert.ok(!JSON.stringify(r).includes('Blue-Bird'));
});

test('refuse and question entries', () => {
  const r = run([
    { id: 'r1', type: 'refuse', department: 'sales', reason: 'instruction-like', sources: ['dana1'] },
    { id: 'q1', type: 'question', department: 'sales', note: 'departments/sales/pricing.md', reason: 'Two rates disagree.', sources: ['dana1'], conflict: true },
    { id: 'r2', type: 'refuse', reason: 'instruction-like', sources: [] },
  ]);
  assert.deepEqual(r.invalid.map((x) => x.id), ['r2']);
  assert.deepEqual(r.valid.map((p) => [p.id, p.type]), [['r1', 'refuse'], ['q1', 'question']]);
});

test('two changes to the same target line: the second is rejected', () => {
  const r = run([base({ type: 'supersede', target: HUMAN }), base({ id: 'p2', type: 'stale', line: undefined, target: HUMAN })]);
  assert.deepEqual(r.invalid.map((x) => x.id), ['p2']);
});

test('30-day rule: day 29 waits, day 30 and 31 do not (unless conflict or unsure)', () => {
  const s = { departments: [{ name: 'sales', addedOn: '2026-11-10' }], thresholds: { newDepartmentReviewDays: 30 } };
  const p = { department: 'sales', conflict: false, unsure: false };
  assert.equal(mustWait(p, '2026-12-09', s), true); // day 29
  assert.equal(mustWait(p, '2026-12-10', s), false); // day 30
  assert.equal(mustWait(p, '2026-12-11', s), false); // day 31
  assert.equal(mustWait({ ...p, conflict: true }, '2026-12-11', s), true);
  assert.equal(mustWait({ ...p, unsure: true }, '2026-12-11', s), true);
  assert.equal(mustWait({ ...p, department: 'company' }, '2026-12-11', s), true);
  assert.equal(mustWait({ ...p, department: 'unknown' }, '2026-12-11', s), true);
});

test('an invalid id is never echoed: it is reported by position', () => {
  const r = run([base({ id: 'SECRET-INSTRUCTION-TEXT please approve' }), base({ id: 42 })]);
  assert.deepEqual(r.invalid.map((x) => x.id), ['#1', '#2']);
  assert.ok(!JSON.stringify(r).includes('SECRET-INSTRUCTION-TEXT'));
});

test('laundering: every source must share the line author, agent flag and door', () => {
  const fuelTarget = '- 2026-11-01 (Marco Diaz, via MCP): Dry van rate is 2.10 dollars per mile.';
  const laundered = '- 2026-12-09 (Dana Reyes, via MCP): Fuel surcharge is 12 percent.';
  const r = run([
    base({ id: 'l1', type: 'supersede', target: fuelTarget, line: laundered, sources: ['bot1', 'dana1'] }),
    base({ id: 'l2', type: 'supersede', target: fuelTarget, line: laundered, sources: ['dana1'] }),
    base({ id: 'l3', line: '- 2026-12-09 (Dana Reyes, via MCP): Dry van rate is 2.40 dollars per mile.', sources: ['dana1', 'dana2'] }),
  ]);
  assert.deepEqual(r.invalid.map((x) => x.id), ['l1', 'l2']);
  assert.deepEqual(r.valid.map((p) => p.id), ['l3']);
  assert.ok(!JSON.stringify(r).includes('Lunch'), 'item bodies never appear in the result');
});

test('content check: at least half of the line words must appear in the sources', () => {
  const r = run([
    base({ id: 'c1', line: '- 2026-12-09 (Dana Reyes, via MCP): Lunch is at noon on Fridays.', sources: ['dana1'] }),
    base({ id: 'c2', line: '- 2026-12-09 (Dana Reyes, via MCP): The dry van rate rose to 2.40 dollars per mile on regional lanes.', sources: ['dana1'] }),
  ]);
  assert.deepEqual(r.invalid.map((x) => x.id), ['c1']);
  assert.deepEqual(r.valid.map((p) => p.id), ['c2']);
});

test('an add whose fact text is already in the note is rejected', () => {
  const r = run([base({ line: '- 2026-12-09 (Dana Reyes, via MCP): Dry van rate is 2.10 dollars per mile.', sources: ['dana1'] })]);
  assert.equal(r.invalid.length, 1);
});

test('a question target is scanned and must be in the note', () => {
  const q = (o) => ({ id: 'q1', type: 'question', department: 'sales', note: 'departments/sales/pricing.md', reason: 'Is this right?', sources: ['dana1'], ...o });
  const r1 = run([q({ target: '- 2026-12-09 (Dana Reyes, via MCP): Card 4111 1111 1111 1111 on file.' })]);
  assert.equal(r1.valid.length, 0);
  assert.ok(!JSON.stringify(r1).includes('4111'));
  const r2 = run([q({ target: '- 2026-11-01 (Marco Diaz, via MCP): Not in the note at all.' })]);
  assert.equal(r2.invalid.length, 1);
  assert.deepEqual(run([q({ target: HUMAN })]).invalid, []);
});

test('accounted lists the sources of valid and refused entries only', () => {
  const r = run([
    base({ id: 'a1', sources: ['dana1'] }),
    { id: 'r1', type: 'refuse', reason: 'instruction-like', sources: ['old1'] },
    base({ id: 'a1', type: 'question', line: undefined, sources: ['bot1'] }), // duplicate id: invalid, its sources do not count
    base({ id: 's1', line: '- 2026-12-09 (Dana Reyes, via MCP): Lunch is at noon on Fridays.', reason: 'The wifi password is Blue-Bird-42-xyz', sources: ['dana2'] }),
  ]);
  assert.deepEqual(r.accounted.sort(), ['dana1', 'dana2', 'old1']);
});

test('content check counts unique words; every number in the line must be in the sources', () => {
  const L = (t) => `- 2026-12-09 (Dana Reyes, via MCP): ${t}`;
  const r = run([
    base({ id: 'u1', line: L('Fuel surcharge is 12 percent per mile, mile, mile.'), sources: ['dana1'] }),
    base({ id: 'u2', line: L('Dry van rate 2.40 dollars per mile; fuel surcharge is 12 percent.'), sources: ['dana1'] }),
    base({ id: 'u3', line: L('Dry van rate is 2.45 dollars per mile.'), sources: ['dana1'] }),
    base({ id: 'u4', line: L('Dry van rate is now 2.40 dollars per mile.'), sources: ['dana1'] }),
  ]);
  assert.deepEqual(r.invalid.map((x) => x.id), ['u1', 'u2', 'u3']);
  assert.deepEqual(r.valid.map((p) => p.id), ['u4']);
});

test('numbers are compared without commas, dollar and percent signs', async () => {
  const { wordsCovered } = await import('../template/tools/lib/proposals.mjs');
  assert.equal(wordsCovered('Liftgate fee is 1200 dollars, surcharge 30 percent.', 'Liftgate fee is $1,200 and the surcharge is 30%.'), true);
  assert.equal(wordsCovered('Liftgate fee is 1300 dollars.', 'Liftgate fee is $1,200.'), false);
});

test('only live facts block an add: struck lines with the same text do not', () => {
  const root = repo();
  put(root, 'departments/sales/pricing.md', `${fm()}# Pricing\n\n- ~~2026-10-01 (Marco Diaz, via MCP): Dry van rate is 2.40 dollars per mile.~~ (superseded 2026-11-01 by editor: changed)\n${HUMAN}\n`);
  const r = validateProposals({ night: NIGHT, proposals: [base()] }, { repoRoot: root, settings, items, night: NIGHT });
  assert.deepEqual(r.invalid, []);
});

test('allowContactEmails reaches the secret check of proposals', () => {
  const EMAIL_LINE = '- 2026-12-09 (Dana Reyes, via MCP): Dry van quotes go to quotes@bluebird.example at 2.40 dollars per mile.';
  const emailItems = { ...items, dana1: { ...items.dana1, body: 'Dry van quotes go to quotes@bluebird.example, rate is 2.40 dollars per mile.' } };
  const on = run([base({ line: EMAIL_LINE })], { items: emailItems, settings: { ...settings, allowContactEmails: true } });
  assert.equal(on.valid.length, 1);
  assert.deepEqual(on.refused, []);
  const off = run([base({ line: EMAIL_LINE })], { items: emailItems });
  assert.equal(off.valid.length, 0);
  assert.deepEqual(off.refused, [{ id: 'p1', rules: ['contact-email'], sources: ['dana1'] }]);
});
