// A temp company repo with dated commits and run records, plus a stateful fake gh with
// approval issues, for the weekly digest tests. Today is Monday 2026-12-07; the week window
// starts 2026-11-30.
import { execFileSync } from 'node:child_process';
import { tmp, put, fm } from './helpers.mjs';
import { config } from './night-fixture.mjs';
import { installStatefulGh } from './fake-gh-state.mjs';

export const TODAY = '2026-12-07';
export const NOW = new Date('2026-12-07T14:00:00Z');
const old = '2026-08-01'; // 128 days before TODAY: stale
const H = (date) => { const t = date.includes('T') ? date : `${date}T12:00:00Z`; return { GIT_AUTHOR_DATE: t, GIT_COMMITTER_DATE: t }; };

export function makeDigestRepo({ boundary = false } = {}) {
  const root = tmp();
  const g = (date, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, ...(date ? H(date) : {}) } }).trim();
  const commit = (date, msg) => { g(date, 'add', '-A'); g(date, 'commit', '-q', '-m', msg); };
  put(root, '.team-brain/config.json', `${JSON.stringify({ ...config(), access: {} }, null, 2)}\n`);
  g(null, 'init', '-q', '-b', 'main');
  g(null, 'config', 'user.name', 'Test Runner');
  g(null, 'config', 'user.email', 'test@bluebird.example');

  // Before the window (2026-11-20): the starting notes. Two stale-by-age facts, one fact already marked stale.
  put(root, 'departments/sales/pricing.md', `${fm()}# Pricing\n\n- ${old} (Marco Diaz, via MCP): Dry van rate is 2.10 dollars per mile.\n- 2026-11-01 (Marco Diaz, via MCP): Fuel surcharge is 15 percent.\n`);
  put(root, 'departments/finance/billing.md', `${fm()}# Billing\n\n- 2026-10-01 (Ana Lee, via Forms): Invoices are due in 30 days. [stale]\n- 2026-11-20 (Ana Lee, via Forms): Net terms are 30 days.\n`);
  put(root, 'company/holidays.md', `${fm()}# Holidays\n\n- 2026-11-01 (Jane Doe, via MCP): Office closed on New Year's Day.\n`);
  put(root, '.editor/runs/2026-11-20.json', `${JSON.stringify({ night: '2026-11-20', refused: [{ id: 'oldone', rules: ['editor-refused'] }], quarantined: [] })}\n`);
  commit('2026-11-20', 'start');

  if (boundary) {
    // On the window's first day (2026-11-30): one commit before Monday 8 AM (covered by the previous digest) and one after.
    const hol = (extra) => `${fm()}# Holidays\n\n- 2026-11-01 (Jane Doe, via MCP): Office closed on New Year's Day.\n${extra}`;
    put(root, 'company/holidays.md', hol('- 2026-11-30 (Jane Doe, via MCP): Early fact before the digest.\n'));
    commit('2026-11-30T02:00:00Z', 'company: before the previous digest');
    put(root, 'company/holidays.md', hol('- 2026-11-30 (Jane Doe, via MCP): Early fact before the digest.\n- 2026-11-30 (Jane Doe, via MCP): Late fact after the digest.\n'));
    commit('2026-11-30T12:00:00Z', 'company: after the previous digest');
    put(root, '.editor/runs/2026-11-30.json', `${JSON.stringify({ night: '2026-11-30', refused: [{ id: 'covered1', rules: ['editor-refused'] }], quarantined: [] })}\n`);
    commit('2026-11-30T12:30:00Z', 'run record on from');
  }
  // Inside the window.
  put(root, 'departments/sales/pricing.md', `${fm()}# Pricing\n\n- ${old} (Marco Diaz, via MCP): Dry van rate is 2.10 dollars per mile.\n- 2026-11-01 (Marco Diaz, via MCP): Fuel surcharge is 15 percent.\n- 2026-12-02 (Dana Reyes, via MCP): Reefer rate is 3.05 dollars per mile.\n`);
  commit('2026-12-02', 'sales: add reefer rate');
  put(root, 'departments/sales/pricing.md', `${fm()}# Pricing\n\n- ~~${old} (Marco Diaz, via MCP): Dry van rate is 2.10 dollars per mile.~~ (superseded 2026-12-04 by editor: newer)\n- 2026-11-01 (Marco Diaz, via MCP): Fuel surcharge is 15 percent.\n- 2026-12-02 (Dana Reyes, via MCP): Reefer rate is 3.05 dollars per mile.\n- 2026-12-04 (Dana Reyes, via MCP): Dry van rate is 2.40 dollars per mile.\n`);
  commit('2026-12-04', 'sales: update dry van');
  put(root, 'departments/finance/billing.md', `${fm()}# Billing\n\n- 2026-10-01 (Ana Lee, via Forms): Invoices are due in 30 days. [stale]\n- 2026-11-20 (Ana Lee, via Forms): Net terms are 30 days.\n- 2026-12-05 (Ana Lee, via Forms): Invoices over 5,000 dollars need a second sign-off.\n`);
  commit('2026-12-05', 'finance: add sign-off rule');
  const extra = boundary ? "- 2026-11-30 (Jane Doe, via MCP): Early fact before the digest.\n- 2026-11-30 (Jane Doe, via MCP): Late fact after the digest.\n" : '';
  put(root, 'company/holidays.md', `${fm()}# Holidays\n\n- 2026-11-01 (Jane Doe, via MCP): Office closed on New Year's Day.\n${extra}- 2026-12-06 (Jane Doe, via MCP): Office closes at noon on December 24.\n`);
  commit('2026-12-06', 'company: add holiday hours');
  put(root, '.editor/runs/2026-12-03.json', `${JSON.stringify({ night: '2026-12-03', refused: [{ id: 'odd1', rules: ['editor-refused'] }], quarantined: [{ id: 'f-card1', rules: ['card-number'] }] })}\n`);
  put(root, '.editor/runs/2026-12-06.json', `${JSON.stringify({ night: '2026-12-06', refused: [], quarantined: [{ id: 'pat2', rules: ['password-phrase', 'api-key'] }] })}\n`);
  put(root, '.editor/runs/bad.json', '{ not json');
  commit('2026-12-06', 'run records');

  const gh = installStatefulGh(tmp(), '2026-12-07T14:00:00Z');
  const issue = (number, extra) => ({ number, title: `Issue ${number}`, body: '', state: 'OPEN', createdAt: '2026-12-06T10:00:00Z', labels: [], comments: [], ...extra });
  const L = (...names) => names.map((name) => ({ name }));
  gh.update((s) => {
    s.issues = [
      issue(1, { createdAt: '2026-12-01T10:00:00Z', labels: L('pending-approval', 'dept:sales') }), // 6 days: overdue
      issue(2, { createdAt: '2026-12-05T10:00:00Z', labels: L('pending-approval', 'dept:finance') }), // 2 days: not overdue
      issue(3, { createdAt: '2026-11-04T10:00:00Z', labels: L('pending-approval', 'dept:finance', 'timed-out') }), // 33 days: overdue and timed out
      issue(4, { createdAt: '2026-11-01T10:00:00Z', state: 'CLOSED', labels: L('pending-approval', 'dept:sales') }), // closed: ignored
      issue(5, { createdAt: '2026-12-03T10:00:00Z', labels: L('pending-approval', 'dept:sales') }), // 4 days (3 days 4 hours at 14:00 on the 7th minus 10:00 on the 3rd = 4d 4h): overdue
      issue(6, { createdAt: '2026-12-04T14:00:00Z', labels: L('pending-approval', 'dept:sales') }), // exactly 3 days: not over 3 days
    ];
  });
  return { root, gh, git: (...a) => g(null, ...a) };
}
