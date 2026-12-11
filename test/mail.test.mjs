import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { put } from './helpers.mjs';
import { createFakeGraph } from './fake-graph.mjs';
import { setup, opts, daysLater, NIGHT, g, addLabel, BOT as FLOW } from './approval-fixture.mjs';
import { handleApproval } from '../template/tools/approval.mjs';
import { handleUndo } from '../template/tools/revert.mjs';
import { makeDigestRepo, NOW as DIGEST_NOW } from './digest-fixture.mjs';
import {
  newCode, hashCode, buildSubject, parseSubject, emailMarker, failedMarker, sentCodes, createMailer,
  requestEmail, nudgeEmail, fyiEmail, refusedEmail, esc, CODE_RE, EMAIL_MARKERS,
} from '../template/tools/lib/mail.mjs';
import { readMarkers } from '../template/tools/lib/approvals.mjs';
import { applyDefaults, validateConfig } from '../template/tools/lib/config.mjs';
import { loadSettings } from '../template/tools/lib/settings.mjs';
import { notify } from '../template/tools/notify.mjs';
import { sweep, emailUndoNotices } from '../template/tools/sweep.mjs';
import { runDigest } from '../template/tools/digest.mjs';

const MAILBOX = 'brain@bluebird.example';
const SECRET = 'MAIL-SECRET-VALUE-123';
const MAIL_ENV = { MAIL_TENANT_ID: 'tenant-1', MAIL_CLIENT_ID: 'client-1234', MAIL_CLIENT_SECRET: SECRET };
const creds = { tenantId: 'tenant-1', clientId: 'client-1234', clientSecret: SECRET };
const noSleep = async () => {};
const BOT = 'github-actions';

// ---- codes, subjects, machine blocks

test('codes are random, URL-safe, at least 12 characters (9 bytes); the hash is SHA-256 hex', () => {
  const a = newCode(), b = newCode();
  assert.match(a, CODE_RE);
  assert.match(a, /^[A-Za-z0-9_-]{12}$/);
  assert.notEqual(a, b);
  assert.match(hashCode(a), /^[0-9a-f]{64}$/);
  assert.equal(hashCode('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('subject: built and parsed back, through reply prefixes; odd subjects give null', () => {
  const code = 'Ab_-0123456789';
  const s = buildSubject(12, code, 'Approve a change to sales\r\nBcc: x');
  assert.equal(s, `[team-brain #12 ${code}] Approve a change to sales Bcc: x`);
  assert.deepEqual(parseSubject(s), { issue: 12, code });
  assert.deepEqual(parseSubject(`RE: AW: ${s}`), { issue: 12, code });
  assert.equal(parseSubject('Approve a change'), null);
  assert.equal(parseSubject('[team-brain #12 short] x'), null);
  assert.equal(parseSubject(`${s} [team-brain #13 ${code}]`), null, 'two different tags');
  assert.equal(parseSubject(undefined), null);
  assert.throws(() => buildSubject(0, code, 'x'));
  assert.throws(() => buildSubject(3, 'bad code!', 'x'));
});

test('email blocks record kind, code hash, address and time; failed codes and strangers do not count', () => {
  const at = '2026-12-10T08:00:00Z';
  const c = (body, login = BOT) => ({ body, createdAt: at, author: login });
  const comments = [
    c(emailMarker('request', { code: 'code-one-123456', to: 'ana@bluebird.example', at })),
    c(emailMarker('nudge', { code: 'code-two-123456', to: 'ana@bluebird.example', at: '2026-12-13T08:00:00Z' })),
    c(failedMarker({ code: 'code-two-123456', status: 503, at })),
    c(emailMarker('fyi', { code: 'code-three-1234', to: 'eve@evil.example', at }), 'stranger'),
  ];
  const [m] = readMarkers(comments, 'email-request', BOT);
  assert.deepEqual(m.fields, { kind: 'request', sha256: hashCode('code-one-123456'), to: 'ana@bluebird.example', at });
  assert.deepEqual(sentCodes(comments, BOT), [{ kind: 'request', sha256: hashCode('code-one-123456'), to: 'ana@bluebird.example', at }]);
  assert.deepEqual(EMAIL_MARKERS, { request: 'email-request', nudge: 'email-nudge', fyi: 'email-fyi' });
  assert.throws(() => emailMarker('other', { code: 'x', to: 'a@b.example', at }));
});

// ---- Graph client

test('sendMail: signs in once, posts to the shared mailbox with saveToSentItems and an HTML body', async () => {
  const fg = createFakeGraph({ mailbox: MAILBOX });
  const m = createMailer({ mailbox: MAILBOX, creds, fetch: fg.fetch, sleep: noSleep });
  await m.sendMail({ to: 'ana@bluebird.example', subject: 'One', html: '<p>hi</p>' });
  await m.sendMail({ to: 'marco@bluebird.example', subject: 'Two', html: '<p>hi</p>' });
  assert.equal(fg.calls.filter((c) => c.kind === 'token').length, 1, 'token reused');
  assert.deepEqual(fg.sent.map((s) => [s.mailbox, s.to, s.subject, s.contentType, s.saveToSentItems]), [
    [MAILBOX, 'ana@bluebird.example', 'One', 'HTML', true], [MAILBOX, 'marco@bluebird.example', 'Two', 'HTML', true],
  ]);
  const send = fg.calls.find((c) => c.kind === 'sendmail');
  assert.equal(send.url, `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(MAILBOX)}/sendMail`);
  assert.ok(!send.url.includes(SECRET));
});

test('sendMail: a 503 or 504 is not retried (Graph may have accepted the message), only 429 is', async () => {
  for (const status of [503, 504]) {
    const fg = createFakeGraph({ mailbox: MAILBOX, failures: { sendmail: [{ status }] } });
    const m = createMailer({ mailbox: MAILBOX, creds, fetch: fg.fetch, sleep: noSleep });
    const err = await m.sendMail({ to: 'ana@bluebird.example', subject: 'x', html: 'y' }).then(() => null, (e) => e);
    assert.equal(err.message, `Sending an email failed: HTTP ${status}`);
    assert.equal(fg.calls.filter((c) => c.kind === 'sendmail').length, 1);
    assert.equal(fg.sent.length, 0);
  }
});

test('sendMail: errors carry the status only (never the body or a secret); throttling is retried', async () => {
  const fg = createFakeGraph({ mailbox: MAILBOX, failures: { sendmail: [{ status: 429, headers: { 'retry-after': '1' } }, { status: 403, body: { error: { code: 'ErrorAccessDenied', message: `secret-looking ${SECRET}` } } }] } });
  const waits = [];
  const m = createMailer({ mailbox: MAILBOX, creds, fetch: fg.fetch, sleep: async (ms) => { waits.push(ms); } });
  const err = await m.sendMail({ to: 'ana@bluebird.example', subject: 'x', html: 'y' }).then(() => null, (e) => e);
  assert.equal(err.message, 'Sending an email failed: HTTP 403');
  assert.equal(err.status, 403);
  assert.deepEqual(waits, [1000]);
  const fgt = createFakeGraph({ failures: { token: [{ status: 401, body: { error: 'invalid_client', error_description: SECRET } }] } });
  const e2 = await createMailer({ mailbox: MAILBOX, creds, fetch: fgt.fetch, sleep: noSleep }).sendMail({ to: 'ana@bluebird.example', subject: 'x', html: 'y' }).then(() => null, (e) => e);
  assert.equal(e2.message, 'Sign-in to Microsoft Entra failed: HTTP 401');
  assert.throws(() => createMailer({ mailbox: 'not-an-address', creds }), /mailbox/);
  assert.throws(() => createMailer({ mailbox: MAILBOX, creds: { ...creds, clientSecret: '' } }), /MAIL_CLIENT_SECRET/);
  await assert.rejects(createMailer({ mailbox: MAILBOX, creds, fetch: fg.fetch }).sendMail({ to: 'x@y.example\r\nBcc: z@y.example', subject: 's', html: 'h' }), /not a valid email/);
});

// ---- templates

test('templates escape every value and say how to answer', () => {
  const evil = '- 2026-12-09 (Ana Lee, via Forms): <script>alert(1)</script> & "quotes"';
  const base = { issue: 7, code: 'Ab_-0123456789', department: 'finance', type: 'supersede', note: 'departments/finance/billing.md', line: evil, target: '- 2026-11-01 (Ana Lee, via MCP): old <b>line</b>', champion: 'Ana <Lee>', issueUrl: 'https://github.example/bluebird/brain/issues/7' };
  const r = requestEmail(base);
  assert.equal(r.subject, '[team-brain #7 Ab_-0123456789] Approve a change to finance');
  assert.ok(!r.html.includes('<script>') && r.html.includes('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quotes&quot;'));
  assert.ok(r.html.includes('old &lt;b&gt;line&lt;/b&gt;') && r.html.includes('Ana &lt;Lee&gt;'));
  assert.match(r.html, /Reply APPROVE or REJECT as the first word/);
  assert.ok(r.html.includes('href="https://github.example/bluebird/brain/issues/7"'));
  assert.ok(!requestEmail({ ...base, issueUrl: 'javascript:alert(1)' }).html.includes('javascript:'));
  const n = nudgeEmail({ ...base, days: 3 });
  assert.match(n.subject, /^\[team-brain #7 Ab_-0123456789\] Reminder: approve a change to finance$/);
  assert.match(n.html, /Reminder: waiting 3 days/);
  const f = fyiEmail({ ...base, undoDays: 7 });
  assert.match(f.html, /Reply UNDO within 7 days to undo/);
  assert.match(f.subject, /^\[team-brain #7 Ab_-0123456789\] /);
  const x = refusedEmail({ night: '2026-12-10', total: 2, items: [{ id: 'odd1', rules: ['editor-refused'] }, { id: 'f-1', rules: ['card-number'], sources: ['a1'] }], runUrl: 'https://github.example/r/1' });
  assert.match(x.html, /odd1<\/code> \(editor-refused\)/);
  assert.match(x.html, /f-1<\/code> \(card-number; item a1\)/);
  assert.equal(esc(`<&>"'`), '&lt;&amp;&gt;&quot;&#39;');
  assert.ok(!/\u2014/.test(r.html + n.html + f.html + x.html));
});

// ---- config

test('config: notices defaults to teams; email needs a valid mailbox; unknown keys are reported', () => {
  const base = { company: 'Bluebird Freight Co.', admin: { name: 'Jane Doe', email: 'jane@bluebird.example' }, auth: 'anthropic-api-key' };
  assert.deepEqual(applyDefaults(base).notices, { channel: 'teams', mailbox: '' });
  assert.deepEqual(validateConfig(applyDefaults(base)), []);
  assert.deepEqual(validateConfig(applyDefaults({ ...base, notices: { channel: 'email', mailbox: MAILBOX } })), []);
  const errs = (n) => validateConfig(applyDefaults({ ...base, notices: n })).join('\n');
  assert.match(errs({ channel: 'email' }), /notices.mailbox must be a valid email address \(the shared mailbox\)/);
  assert.match(errs({ channel: 'fax' }), /notices.channel must be one of teams, email/);
  assert.match(errs({ channel: 'teams', mailboxx: 'x' }), /unknown field notices.mailboxx/);
  assert.match(validateConfig(applyDefaults({ ...base, notices: 'email' })).join('\n'), /notices must be an object/);
});

// ---- the tools in email mode (approval fixture: issue 1 merged in sales, issue 2 waiting in finance)

function emailFixture() {
  const fx = setup();
  const file = join(fx.root, '.team-brain/config.json');
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, `${JSON.stringify({ ...cfg, notices: { channel: 'email', mailbox: MAILBOX } }, null, 2)}\n`);
  put(fx.root, `.editor/runs/${NIGHT}.json`, `${JSON.stringify({ ...fx.result, refused: [{ id: 'odd1', rules: ['editor-refused'] }], quarantined: [], text: 'SECRETTEXT' })}\n`);
  g(fx.root, 'add', '-A');
  g(fx.root, 'commit', '-q', '-m', 'email mode');
  g(fx.root, 'push', '-q', 'origin', 'main');
  fx.env = { ...fx.gh.env, ...MAIL_ENV };
  return fx;
}
const codeOf = (subject) => parseSubject(subject).code;

test('settings: email mode with its mailbox and the admin address', () => {
  const fx = emailFixture();
  assert.deepEqual(loadSettings(fx.root).notices, { channel: 'email', mailbox: MAILBOX });
  assert.equal(loadSettings(fx.root).adminEmail, 'jane@bluebird.example');
});

const editConfig = (root, fn) => {
  const file = join(root, '.team-brain/config.json');
  writeFileSync(file, `${JSON.stringify(fn(JSON.parse(readFileSync(file, 'utf8'))), null, 2)}\n`);
};

test('email mode with a bad mailbox stays email mode: a loud warning, nothing sent, nothing to Teams', async () => {
  const fx = emailFixture();
  editConfig(fx.root, (c) => ({ ...c, notices: { channel: 'email', mailbox: 'not-an-address' } }));
  assert.deepEqual(loadSettings(fx.root).notices, { channel: 'email', mailbox: '' });
  const calls = [];
  const fetch = async (u) => { calls.push(String(u)); throw new Error('no network'); };
  const logs = [];
  const r = await notify(fx.root, { night: NIGHT, env: fx.env, webhookUrl: 'https://hooks.bluebird.example/x', fetch, log: (l) => logs.push(l) });
  assert.deepEqual(r.emails, []);
  assert.deepEqual(r.cards, []);
  assert.equal(calls.length, 0, 'no Teams post, no Graph call');
  assert.match(logs.join('\n'), /^::warning::notices\.channel is email but notices\.mailbox is not a valid email address/m);
  const d = makeDigestRepo();
  editConfig(d.root, (c) => ({ ...c, notices: { channel: 'email', mailbox: 'bad' } }));
  const dl = [];
  const dr = await runDigest(d.root, { env: { ...d.gh.env, ...MAIL_ENV }, now: DIGEST_NOW, webhookUrl: 'https://hooks.bluebird.example/x', repoUrl: 'https://github.example/bluebird/brain/issues', fetch, log: (l) => dl.push(l) });
  assert.equal(dr.posted, false);
  assert.equal(calls.length, 0);
  assert.match(dl.join('\n'), /notices\.mailbox is not a valid email address/);
  // The sweep adds no nudge-due label and emails nothing.
  fx.gh.setNow(daysLater(3).toISOString());
  const sl = [];
  const sr = await sweep(fx.root, { ...opts(fx), env: fx.env, now: daysLater(3), today: daysLater(3).toISOString().slice(0, 10), fetch, log: (l) => sl.push(l) });
  assert.deepEqual(sr.emailed, []);
  assert.ok(!fx.gh.labels(2).includes('nudge-due'));
  assert.match(sl.join('\n'), /notices\.mailbox is not a valid email address/);
});

test('notify (email) dry run: says what it would send, sends nothing and writes no marker', async () => {
  const fx = emailFixture();
  const calls = [];
  const logs = [];
  const before = fx.gh.state().issues.map((i) => i.comments.length);
  const r = await notify(fx.root, { night: NIGHT, env: fx.gh.env, dryRun: true, fetch: async (u) => { calls.push(String(u)); throw new Error('no network'); }, log: (l) => logs.push(l) });
  assert.equal(calls.length, 0);
  assert.deepEqual(r.emails.map((e) => [e.kind, e.issue]), [['refused', null], ['fyi', 1], ['request', 2]]);
  assert.ok(logs.some((l) => /^Would email ana@bluebird\.example: \[team-brain #2 /.test(l)));
  assert.deepEqual(fx.gh.state().issues.map((i) => i.comments.length), before, 'no comment written');
  assert.deepEqual(sentCodes(fx.gh.issue(2).comments, BOT), []);
  assert.deepEqual(sentCodes(fx.gh.issue(1).comments, BOT), []);
});

test('notify (email): a waiting change that is no longer pending gets no request', async () => {
  const fx = emailFixture();
  fx.gh.update((s) => { const i = s.issues.find((x) => x.number === 2); i.labels = i.labels.filter((l) => l.name !== 'pending-approval'); });
  const fg = createFakeGraph({ mailbox: MAILBOX });
  const r = await notify(fx.root, { night: NIGHT, env: fx.env, fetch: fg.fetch, sleep: noSleep, log: () => {} });
  assert.deepEqual(r.emails.map((e) => e.kind), ['refused', 'fyi']);
  assert.deepEqual(readMarkers(fx.gh.issue(2).comments, 'email-request'), []);
});

test('notify (email): refused alert to the admin, one request per waiting change, one FYI per merged change; no Teams', async () => {
  const fx = emailFixture();
  const fg = createFakeGraph({ mailbox: MAILBOX });
  const logs = [];
  const posts = [];
  const r = await notify(fx.root, { night: NIGHT, env: fx.env, webhookUrl: 'https://hooks.bluebird.example/x', repoUrl: 'https://github.example/bluebird/brain', fetch: async (u, i) => { if (String(u).startsWith('https://hooks.')) posts.push(u); return fg.fetch(u, i); }, sleep: noSleep, now: daysLater(0), log: (l) => logs.push(l) });
  assert.equal(posts.length, 0, 'no Teams card in email mode');
  assert.deepEqual(r.emails.map((e) => [e.kind, e.issue, e.to]), [
    ['refused', null, 'jane@bluebird.example'], ['fyi', 1, 'marco@bluebird.example'], ['request', 2, 'ana@bluebird.example'],
  ]);
  const [alert, fyi, req] = fg.sent;
  assert.ok(alert.content.includes('odd1') && !alert.content.includes('SECRETTEXT'));
  assert.match(req.subject, /^\[team-brain #2 [A-Za-z0-9_-]{12}\] Approve a change to finance$/);
  assert.match(req.content, /Reply APPROVE or REJECT as the first word/);
  assert.ok(req.content.includes('need a second sign-off.'), 'shows the proposed line');
  assert.match(fyi.subject, /^\[team-brain #1 [A-Za-z0-9_-]{12}\] Brain updated: sales$/);
  assert.match(fyi.content, /Reply UNDO within 7 days to undo/);
  // The issue records the hash of the code in the subject, and the address.
  const [m2] = readMarkers(fx.gh.issue(2).comments, 'email-request');
  assert.deepEqual({ ...m2.fields, at: undefined }, { kind: 'request', sha256: hashCode(codeOf(req.subject)), to: 'ana@bluebird.example', at: undefined });
  assert.ok(!JSON.stringify(fx.gh.state().issues).includes(codeOf(req.subject)), 'the code itself is never stored');
  const [m1] = readMarkers(fx.gh.issue(1).comments, 'email-fyi');
  assert.equal(m1.fields.sha256, hashCode(codeOf(fyi.subject)));
  assert.ok(!logs.join('\n').includes(SECRET));
  // A rerun sends no request or FYI again (the refused alert is per run).
  const again = await notify(fx.root, { night: NIGHT, env: fx.env, fetch: fg.fetch, sleep: noSleep, log: () => {} });
  assert.deepEqual(again.emails.map((e) => e.kind), ['refused']);
});

test('notify (email): a failed send marks the code dead and a rerun sends it again', async () => {
  const fx = emailFixture();
  const fg = createFakeGraph({ mailbox: MAILBOX, failures: { sendmail: [{ status: 500 }, { status: 500 }] } }); // refused alert, then FYI
  const logs = [];
  const r = await notify(fx.root, { night: NIGHT, env: fx.env, fetch: fg.fetch, sleep: noSleep, log: (l) => logs.push(l) });
  assert.equal(r.failed, 2);
  assert.ok(logs.some((l) => l === '::warning::The fyi email for issue #1 failed: Sending an email failed: HTTP 500'));
  assert.equal(readMarkers(fx.gh.issue(1).comments, 'email-failed').length, 1);
  assert.deepEqual(sentCodes(fx.gh.issue(1).comments, BOT), []);
  const again = await notify(fx.root, { night: NIGHT, env: fx.env, fetch: fg.fetch, sleep: noSleep, log: () => {} });
  assert.deepEqual(again.emails.map((e) => [e.kind, e.issue]), [['refused', null], ['fyi', 1]]);
});

test('notify (email): missing MAIL_* secrets send nothing and say which', async () => {
  const fx = emailFixture();
  const logs = [];
  const r = await notify(fx.root, { night: NIGHT, env: fx.gh.env, fetch: async () => { throw new Error('no network'); }, log: (l) => logs.push(l) });
  assert.deepEqual(r.emails, []);
  assert.match(logs.join('\n'), /MAIL_TENANT_ID, MAIL_CLIENT_ID, MAIL_CLIENT_SECRET is not set/);
});

test('sweep (email): the reminder is emailed with a new code, no nudge-due label, and the nudge block follows', async () => {
  const fx = emailFixture();
  const fg = createFakeGraph({ mailbox: MAILBOX });
  const run = (days) => { fx.gh.setNow(daysLater(days).toISOString()); return sweep(fx.root, { ...opts(fx), env: fx.env, now: daysLater(days), today: daysLater(days).toISOString().slice(0, 10), fetch: fg.fetch, sleep: noSleep, log: () => {} }); };
  const r = await run(3);
  assert.deepEqual(r.nudged, [{ issue: 2, department: 'finance', days: 3, count: 1 }]);
  assert.deepEqual(r.emailed, [2]);
  assert.ok(!fx.gh.labels(2).includes('nudge-due'));
  const mail = fg.sent.find((x) => x.to === 'ana@bluebird.example');
  assert.equal(mail.to, 'ana@bluebird.example');
  assert.match(mail.subject, /^\[team-brain #2 [A-Za-z0-9_-]{12}\] Reminder: approve a change to finance$/);
  assert.match(mail.content, /Reminder: waiting 3 days/);
  const [m] = readMarkers(fx.gh.issue(2).comments, 'email-nudge');
  assert.equal(m.fields.sha256, hashCode(codeOf(mail.subject)));
  assert.deepEqual(readMarkers(fx.gh.issue(2).comments, 'nudge').map((x) => x.fields.count), ['1']);
  assert.deepEqual((await run(3)).emailed, [], 'a rerun the same day sends nothing');
});

test('sweep (email): a reminder links to its GitHub issue, like the request does', async () => {
  const fx = emailFixture();
  const fg = createFakeGraph({ mailbox: MAILBOX });
  fx.gh.setNow(daysLater(3).toISOString());
  const env = { ...fx.env, GITHUB_SERVER_URL: 'https://github.example', GITHUB_REPOSITORY: 'bluebird/brain' };
  await sweep(fx.root, { ...opts(fx), env, now: daysLater(3), today: daysLater(3).toISOString().slice(0, 10), fetch: fg.fetch, sleep: noSleep, log: () => {} });
  const mail = fg.sent.find((x) => /Reminder: approve/.test(x.subject));
  assert.ok(mail.content.includes('<a href="https://github.example/bluebird/brain/issues/2">Issue #2 on GitHub</a>'));
});

// ---- undo emails from the sweep (email mode)

const sweepAt = (fx, fg, days, o = {}) => {
  fx.gh.setNow(daysLater(days).toISOString());
  return sweep(fx.root, { ...opts(fx), env: fx.env, now: daysLater(days), today: daysLater(days).toISOString().slice(0, 10), fetch: fg.fetch, sleep: noSleep, log: () => {}, ...o });
};
const liveFyi = (fx, n) => sentCodes(fx.gh.issue(n).comments, BOT).filter((k) => k.kind === 'fyi');

test('sweep (email): an FYI whose email failed is sent again by the next sweep, once', async () => {
  const fx = emailFixture();
  const fg = createFakeGraph({ mailbox: MAILBOX, failures: { sendmail: [{ status: 200 }, { status: 503 }] } }); // alert ok, FYI fails
  await notify(fx.root, { night: NIGHT, env: fx.env, fetch: fg.fetch, sleep: noSleep, now: daysLater(0), log: () => {} });
  assert.equal(readMarkers(fx.gh.issue(1).comments, 'email-failed').length, 1);
  assert.deepEqual(liveFyi(fx, 1), []);
  const r = await sweepAt(fx, fg, 1);
  assert.deepEqual(r.undoEmailed, [1]);
  const mail = fg.sent.at(-1);
  assert.equal(mail.to, 'marco@bluebird.example');
  assert.match(mail.subject, /^\[team-brain #1 [A-Za-z0-9_-]{12}\] Brain updated: sales$/);
  assert.match(mail.content, /the nightly editor/);
  assert.match(mail.content, /Reply UNDO within 6 days to undo/);
  assert.equal(liveFyi(fx, 1).length, 1);
  assert.equal(liveFyi(fx, 1)[0].sha256, hashCode(codeOf(mail.subject)));
  assert.deepEqual((await sweepAt(fx, fg, 2)).undoEmailed, [], 'not again once a live code exists');
});

test('sweep (email): a change approved after waiting gets an undo email from the sweep', async () => {
  const fx = emailFixture();
  const fg = createFakeGraph({ mailbox: MAILBOX });
  await notify(fx.root, { night: NIGHT, env: fx.env, fetch: fg.fetch, sleep: noSleep, now: daysLater(0), log: () => {} });
  fx.gh.setNow(daysLater(1).toISOString());
  addLabel(fx.gh, 2, 'approved');
  assert.equal(handleApproval(fx.root, { issue: 2, label: 'approved', sender: FLOW, ...opts(fx), now: daysLater(1), today: daysLater(1).toISOString().slice(0, 10) }).status, 'applied');
  const sent = fg.sent.length;
  const r = await sweepAt(fx, fg, 1.5);
  assert.deepEqual(r.undoEmailed, [2]);
  assert.equal(fg.sent.length, sent + 1);
  const mail = fg.sent.at(-1);
  assert.equal(mail.to, 'ana@bluebird.example');
  assert.match(mail.subject, /^\[team-brain #2 [A-Za-z0-9_-]{12}\] Brain updated: finance$/);
  assert.match(mail.content, /an approved change/);
  assert.match(mail.content, /Reply UNDO within 7 days to undo/);
  assert.equal(liveFyi(fx, 2).length, 1);
  assert.deepEqual((await sweepAt(fx, fg, 2)).undoEmailed, []);
});

test('sweep (email): no undo email when notify already sent the FYI, and notify sends none after the sweep did', async () => {
  const fx = emailFixture();
  const fg = createFakeGraph({ mailbox: MAILBOX });
  await notify(fx.root, { night: NIGHT, env: fx.env, fetch: fg.fetch, sleep: noSleep, now: daysLater(0), log: () => {} });
  assert.deepEqual((await sweepAt(fx, fg, 0.1)).undoEmailed, []);
  assert.equal(liveFyi(fx, 1).length, 1);
  // The other order: the sweep runs first on the night, then notify.
  const fx2 = emailFixture();
  const fg2 = createFakeGraph({ mailbox: MAILBOX });
  assert.deepEqual((await sweepAt(fx2, fg2, 0)).undoEmailed, [1]);
  const n = await notify(fx2.root, { night: NIGHT, env: fx2.env, fetch: fg2.fetch, sleep: noSleep, now: daysLater(0), log: () => {} });
  assert.deepEqual(n.emails.map((e) => e.kind), ['refused', 'request']);
  assert.equal(fg2.sent.filter((m) => m.to === 'marco@bluebird.example').length, 1);
  assert.equal(liveFyi(fx2, 1).length, 1);
});

test('sweep (email): no undo email once the undo window has ended, nor for an undone change', async () => {
  const fx = emailFixture();
  const fg = createFakeGraph({ mailbox: MAILBOX });
  const r = await sweepAt(fx, fg, 7);
  assert.deepEqual(r.kept, [1]);
  assert.deepEqual(r.undoEmailed, []);
  assert.equal(fg.sent.filter((m) => /Brain updated/.test(m.subject)).length, 0);
  const fx2 = emailFixture();
  addLabel(fx2.gh, 1, 'undo');
  assert.equal(handleUndo(fx2.root, { issue: 1, sender: FLOW, ...opts(fx2) }).status, 'undone');
  assert.deepEqual((await sweepAt(fx2, createFakeGraph({ mailbox: MAILBOX }), 1)).undoEmailed, []);
  // The window check itself, with the label still on (as if the kept step had not run yet).
  const fx3 = emailFixture();
  const fg3 = createFakeGraph({ mailbox: MAILBOX });
  assert.ok(fx3.gh.labels(1).includes('undo-window'));
  assert.deepEqual(await emailUndoNotices(fx3.root, { env: fx3.env, now: daysLater(7.5), fetch: fg3.fetch, sleep: noSleep, log: () => {} }), []);
  assert.equal(fg3.sent.length, 0);
});

test('issue comments say how to undo: the undo label in Teams mode, reply UNDO in email mode', () => {
  const applied = (fx, n) => fx.gh.issue(n).comments.find((c) => c.body.includes('team-brain-applied')).body;
  const teams = setup();
  assert.match(applied(teams, 1), /To revert it within the undo window, add the label `undo`\./);
  addLabel(teams.gh, 2, 'approved');
  handleApproval(teams.root, { issue: 2, label: 'approved', sender: FLOW, ...opts(teams) });
  assert.match(applied(teams, 2), /to undo it: add the label `undo`\. No answer means keep\./);
  const email = setup({ notices: { channel: 'email', mailbox: MAILBOX } });
  assert.match(applied(email, 1), /To revert it within the undo window, reply UNDO to the team-brain email about it\./);
  assert.doesNotMatch(applied(email, 1), /add the label/);
  addLabel(email.gh, 2, 'approved');
  handleApproval(email.root, { issue: 2, label: 'approved', sender: FLOW, ...opts(email) });
  assert.match(applied(email, 2), /to undo it: reply UNDO to the team-brain email about it\. No answer means keep\./);
});

test('sweep (Teams mode): no undo email, no Graph call', async () => {
  const fx = setup();
  const calls = [];
  const fetch = async (u) => { calls.push(String(u)); throw new Error('no network'); };
  fx.gh.setNow(daysLater(1).toISOString());
  const r = await sweep(fx.root, { ...opts(fx), env: { ...fx.env, ...MAIL_ENV }, now: daysLater(1), today: daysLater(1).toISOString().slice(0, 10), fetch, log: () => {} });
  assert.equal(r.undoEmailed, undefined);
  assert.equal(calls.length, 0);
  assert.deepEqual(readMarkers(fx.gh.issue(1).comments, 'email-fyi'), []);
});

test('sweep (email): a failed reminder writes no nudge block, so the next run tries again; a leftover nudge-due is removed', async () => {
  const fx = emailFixture();
  fx.gh.update((s) => { s.issues.find((i) => i.number === 2).labels.push({ name: 'nudge-due' }); });
  const fg = createFakeGraph({ mailbox: MAILBOX, failures: { sendmail: [{ status: 403 }] } });
  const run = (days) => { fx.gh.setNow(daysLater(days).toISOString()); return sweep(fx.root, { ...opts(fx), env: fx.env, now: daysLater(days), today: daysLater(days).toISOString().slice(0, 10), fetch: fg.fetch, sleep: noSleep, log: () => {}, onError: (e) => errors.push(e) }); };
  const errors = [];
  const r = await run(3);
  assert.deepEqual(r.emailed, []);
  assert.deepEqual(errors, [{ issue: 2, error: 'Sending an email failed: HTTP 403' }]);
  assert.ok(!fx.gh.labels(2).includes('nudge-due'));
  assert.equal(readMarkers(fx.gh.issue(2).comments, 'nudge').length, 0);
  assert.equal(readMarkers(fx.gh.issue(2).comments, 'email-failed').length, 1);
  const r2 = await run(4);
  assert.deepEqual(r2.emailed, [2]);
  assert.match(fg.sent.at(-1).content, /waiting 4 days/);
});

test('digest (email): MAIL_* missing or a bad admin address sends nothing and says why', async () => {
  const { root, gh } = makeDigestRepo();
  editConfig(root, (c) => ({ ...c, notices: { channel: 'email', mailbox: MAILBOX } }));
  const fg = createFakeGraph({ mailbox: MAILBOX });
  const base = { now: DIGEST_NOW, repoUrl: 'https://github.example/bluebird/brain/issues', fetch: fg.fetch, sleep: noSleep };
  const l1 = [];
  const r1 = await runDigest(root, { ...base, env: gh.env, log: (l) => l1.push(l) });
  assert.equal(r1.posted, false);
  assert.match(l1.join('\n'), /MAIL_TENANT_ID, MAIL_CLIENT_ID, MAIL_CLIENT_SECRET is not set/);
  editConfig(root, (c) => ({ ...c, admin: { ...c.admin, email: 'nobody' } }));
  const l2 = [];
  const r2 = await runDigest(root, { ...base, env: { ...gh.env, ...MAIL_ENV }, log: (l) => l2.push(l) });
  assert.equal(r2.posted, false);
  assert.match(l2.join('\n'), /admin\.email is not a valid address/);
  assert.equal(fg.sent.length, 0);
});

test('digest (email): emailed to the admin, not posted to Teams', async () => {
  const { root, gh } = makeDigestRepo();
  const file = join(root, '.team-brain/config.json');
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, `${JSON.stringify({ ...cfg, notices: { channel: 'email', mailbox: MAILBOX } }, null, 2)}\n`);
  const fg = createFakeGraph({ mailbox: MAILBOX });
  const r = await runDigest(root, { env: { ...gh.env, ...MAIL_ENV }, now: DIGEST_NOW, webhookUrl: 'https://hooks.bluebird.example/x', repoUrl: 'https://github.example/bluebird/brain/issues', fetch: fg.fetch, sleep: noSleep, log: () => {} });
  assert.equal(r.posted, true);
  assert.equal(fg.sent.length, 1);
  assert.equal(fg.sent[0].to, cfg.admin.email);
  assert.match(fg.sent[0].subject, /^\[team-brain\] Weekly digest: /);
  assert.match(fg.sent[0].content, /Approvals:/);
  assert.ok(!fg.calls.some((c) => c.url.startsWith('https://hooks.')));
});

// ---- workflows: MAIL_* secrets reach only the steps that send mail

test('workflows: the MAIL_* secrets are passed only to the notify, sweep, digest and reply reader steps', () => {
  const wf = (f) => readFileSync(new URL(`../template/.github/workflows/${f}`, import.meta.url), 'utf8');
  const stepsOf = (text) => text.split(/^ {6}- name: /m).slice(1);
  const expected = { 'nightly-editor.yml': /tools\/notify\.mjs/, 'sweep.yml': /tools\/sweep\.mjs/, 'digest.yml': /tools\/digest\.mjs --mark/, 'mail-approvals.yml': /tools\/mail-approvals\.mjs/, 'approval.yml': null, 'sharepoint.yml': null };
  for (const [file, sender] of Object.entries(expected)) {
    const withMail = stepsOf(wf(file)).filter((s) => /secrets\.MAIL_/.test(s));
    if (!sender) { assert.equal(withMail.length, 0, `${file} gets no mail secret`); continue; }
    assert.equal(withMail.length, 1, `${file}: one step`);
    assert.match(withMail[0], sender);
    for (const k of ['MAIL_TENANT_ID', 'MAIL_CLIENT_ID', 'MAIL_CLIENT_SECRET']) assert.match(withMail[0], new RegExp(`^ {10}${k}: \\$\\{\\{ secrets\\.${k} \\}\\}$`, 'm'));
  }
});

test('notify (email): warns when the repo variable TEAM_BRAIN_MAIL is not "true" (reply reader off)', async () => {
  const fx = emailFixture();
  const fg = createFakeGraph({ mailbox: MAILBOX });
  const off = [];
  await notify(fx.root, { night: NIGHT, env: { ...fx.env, TEAM_BRAIN_MAIL: '' }, fetch: fg.fetch, sleep: noSleep, log: (l) => off.push(l) });
  assert.ok(off.some((l) => /^::warning::notices\.channel is email but the repo variable TEAM_BRAIN_MAIL is not "true".*Rerun setup after changing the channel/.test(l)));
  const fx2 = emailFixture();
  const on = [];
  await notify(fx2.root, { night: NIGHT, env: { ...fx2.env, TEAM_BRAIN_MAIL: 'true' }, fetch: createFakeGraph({ mailbox: MAILBOX }).fetch, sleep: noSleep, log: (l) => on.push(l) });
  assert.ok(!on.some((l) => /TEAM_BRAIN_MAIL/.test(l)));
  const wf = readFileSync(new URL('../template/.github/workflows/nightly-editor.yml', import.meta.url), 'utf8');
  assert.match(wf, /^ {10}TEAM_BRAIN_MAIL: \$\{\{ vars\.TEAM_BRAIN_MAIL \}\}$/m);
});

test('docs: changing the channel needs a setup rerun (it sets TEAM_BRAIN_MAIL)', () => {
  for (const f of ['CONFIG.md', 'EMAIL.md']) {
    const text = readFileSync(new URL(`../docs/${f}`, import.meta.url), 'utf8');
    assert.match(text, /[Rr]erun setup after changing the channel/, f);
  }
});
