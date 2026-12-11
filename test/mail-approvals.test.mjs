import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { put } from './helpers.mjs';
import { createFakeGraph } from './fake-graph.mjs';
import { setup, opts, daysLater, NIGHT, g, BOT as FLOW } from './approval-fixture.mjs';
import { parseSubject, hashCode, failedMarker } from '../template/tools/lib/mail.mjs';
import { readMarkers, emailTrust, comment } from '../template/tools/lib/approvals.mjs';
import { notify } from '../template/tools/notify.mjs';
import { runSweep } from '../template/tools/sweep.mjs';
import { handleApproval } from '../template/tools/approval.mjs';
import { handleUndo } from '../template/tools/revert.mjs';
import { readReplies, firstWord, authFailed, isAutomatic, htmlToText, replyText, issueMissing, PROCESSED_FOLDER } from '../template/tools/mail-approvals.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MAILBOX = 'brain@bluebird.example';
const SECRET = 'MAIL-SECRET-VALUE-123';
const MAIL_ENV = { MAIL_TENANT_ID: 'tenant-1', MAIL_CLIENT_ID: 'client-1234', MAIL_CLIENT_SECRET: SECRET };
const noSleep = async () => {};
const ANA = 'ana@bluebird.example'; // finance champion (issue 2 waits)
const MARCO = 'marco@bluebird.example'; // sales champion (issue 1 is an FYI)
const PENDING = 2;
const FYI = 1;

const editConfig = (root, fn) => {
  const file = join(root, '.team-brain/config.json');
  writeFileSync(file, `${JSON.stringify(fn(JSON.parse(readFileSync(file, 'utf8'))), null, 2)}\n`);
};

/** Email mode, the night's emails sent (codes captured), and a fake mailbox. */
async function emailed({ approvals } = {}) {
  const fx = setup(approvals ? { approvals } : {});
  editConfig(fx.root, (c) => ({ ...c, notices: { channel: 'email', mailbox: MAILBOX } }));
  put(fx.root, `.editor/runs/${NIGHT}.json`, `${JSON.stringify({ ...fx.result, refused: [], quarantined: [] })}\n`);
  g(fx.root, 'add', '-A');
  g(fx.root, 'commit', '-q', '-m', 'email mode');
  g(fx.root, 'push', '-q', 'origin', 'main');
  fx.env = { ...fx.gh.env, ...MAIL_ENV };
  const fg = createFakeGraph({ mailbox: MAILBOX });
  await notify(fx.root, { night: NIGHT, env: fx.env, fetch: fg.fetch, sleep: noSleep, now: daysLater(0), log: () => {} });
  const codes = {};
  for (const m of fg.sent) { const t = parseSubject(m.subject); if (t) codes[t.issue] = t.code; }
  assert.ok(codes[PENDING] && codes[FYI], 'request and FYI codes were sent');
  fg.sent.length = 0;
  let seq = 0;
  const reply = (o = {}) => {
    const issue = o.issue ?? PENDING;
    const from = o.from ?? (issue === FYI ? MARCO : ANA);
    const m = {
      id: `msg-${++seq}`,
      subject: o.subject ?? `RE: [team-brain #${issue} ${o.code ?? codes[issue]}] Approve a change`,
      from: { emailAddress: { name: 'Someone', address: from } },
      sender: { emailAddress: { name: 'Someone', address: o.sender ?? from } },
      body: o.body ?? { contentType: 'text', content: `${o.word ?? 'APPROVE'}\n\nOn Tue, Dec 10, 2026 team-brain wrote:\n> Reply APPROVE or REJECT` },
      internetMessageHeaders: o.headers ?? [{ name: 'Authentication-Results', value: 'spf=pass smtp.mailfrom=bluebird.example; dkim=pass header.d=bluebird.example; dmarc=pass action=none header.from=bluebird.example' }],
      receivedDateTime: `2026-12-10T10:00:${String(seq).padStart(2, '0')}Z`,
    };
    fg.inbox.push({ isRead: false, ...m });
    return m;
  };
  const read = (o = {}) => readReplies(fx.root, { ...opts(fx), env: fx.env, fetch: fg.fetch, sleep: noSleep, log: () => {}, ...o });
  const processed = () => fg.moved.get(fg.mailFolders.find((f) => f.displayName === PROCESSED_FOLDER)?.id) ?? [];
  return { fx, fg, codes, reply, read, processed };
}

const log = (fx) => fx.showOrigin('departments/finance/log/2026-12.md');
const commentCount = (fx, n) => fx.gh.issue(n).comments.length;

// ---- the first word

test('first word: above the quoted text, any case, trailing punctuation dropped; HTML is stripped', () => {
  assert.equal(firstWord({ contentType: 'text', content: 'approve.\n\n> APPROVE' }), 'APPROVE');
  assert.equal(firstWord({ contentType: 'text', content: '  Reject!  thanks' }), 'REJECT');
  assert.equal(firstWord({ contentType: 'text', content: 'Hmm\n> APPROVE' }), 'HMM');
  assert.equal(firstWord({ contentType: 'text', content: '> APPROVE\nyes' }), '');
  assert.equal(firstWord({ contentType: 'text', content: 'On Mon, Ana wrote:\nAPPROVE' }), '');
  assert.equal(firstWord({ contentType: 'text', content: '-----Original Message-----\nAPPROVE' }), '');
  assert.equal(firstWord({ contentType: 'text', content: 'From: team-brain\nAPPROVE' }), '');
  assert.equal(firstWord({ contentType: 'text', content: '' }), '');
  assert.equal(firstWord({ contentType: 'html', content: '<html><head><style>p{}</style></head><body><p>Undo</p><div>thanks</div></body></html>' }), 'UNDO');
  assert.equal(firstWord({ contentType: 'html', content: '<p>Not sure</p><blockquote>APPROVE</blockquote>' }), 'NOT');
  assert.equal(firstWord({ contentType: 'html', content: '<div><br></div><hr><b>From:</b> team-brain<br>APPROVE' }), '');
  assert.equal(firstWord({ contentType: 'html', content: '<p>&nbsp;APPROVE&nbsp;</p>' }), 'APPROVE');
  assert.equal(htmlToText('a&amp;b<br>c'), 'a&b\nc');
  assert.equal(firstWord({ contentType: 'text', content: 'Approve?' }), 'APPROVE?', 'a question is not an answer');
  // APPROVE only inside Gmail's quote div (no blockquote, no "wrote:" line)
  assert.equal(firstWord({ contentType: 'html', content: '<div dir="ltr"><br></div><div class="gmail_quote"><div>APPROVE</div></div>' }), '');
  assert.equal(firstWord({ contentType: 'html', content: '<div dir="ltr">Thanks</div><div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">On Tue, team-brain wrote:<br></div><blockquote>APPROVE</blockquote></div>' }), 'THANKS');
  assert.equal(firstWord({ contentType: 'html', content: '<p>Reject</p><div id="divRplyFwdMsg"><b>From:</b> team-brain</div>' }), 'REJECT');
  // single-quoted and unquoted attributes
  assert.equal(firstWord({ contentType: 'html', content: "<div><br></div><div class='gmail_quote'>APPROVE</div>" }), '');
  assert.equal(firstWord({ contentType: 'html', content: '<div><br></div><div class=gmail_quote>APPROVE</div>' }), '');
  assert.equal(firstWord({ contentType: 'html', content: "<div><br></div><div id='divRplyFwdMsg'>APPROVE</div>" }), '');
  assert.equal(firstWord({ contentType: 'html', content: '<div><br></div><div dir=ltr id=appendonsend></div><div>APPROVE</div>' }), '');
  assert.equal(firstWord({ contentType: 'html', content: '<div class=signature>Approve</div>' }), 'APPROVE');
});

test('sender checks: spf, dkim or dmarc fail in Authentication-Results is refused; pass or none is fine', () => {
  const h = (v) => [{ name: 'Authentication-Results', value: v }];
  assert.equal(authFailed(h('spf=pass; dkim=pass; dmarc=fail action=none')), true);
  assert.equal(authFailed(h('spf=fail smtp.mailfrom=x')), true);
  assert.equal(authFailed([{ name: 'authentication-results', value: 'dkim=fail (body hash)' }]), true);
  assert.equal(authFailed(h('spf=pass; dkim=pass; dmarc=pass')), false);
  assert.equal(authFailed(h('spf=softfail; dkim=none; dmarc=bestguesspass')), false);
  assert.equal(authFailed(h('spf=pass; dkim=pass; dmarc=pass; compauth=fail reason=601')), true);
  assert.equal(authFailed(h('spf=permfail smtp.mailfrom=x')), true);
  assert.equal(authFailed(h('spf=pass; compauth=pass reason=100')), false);
  assert.equal(authFailed([]), false);
  assert.equal(authFailed(undefined), false);
});

test('automatic messages are recognised (out of office, lists, server rules)', () => {
  const h = (name, value) => [{ name, value }];
  assert.equal(isAutomatic(h('Auto-Submitted', 'auto-replied')), true);
  assert.equal(isAutomatic(h('auto-submitted', 'auto-generated')), true);
  assert.equal(isAutomatic(h('Auto-Submitted', 'no')), false);
  assert.equal(isAutomatic(h('X-Auto-Response-Suppress', 'All')), true);
  assert.equal(isAutomatic(h('X-MS-Exchange-Inbox-Rules-Loop', 'ana@bluebird.example')), true);
  for (const p of ['bulk', 'auto_reply', 'list', 'junk']) assert.equal(isAutomatic(h('Precedence', p)), true, p);
  assert.equal(isAutomatic(h('Precedence', 'first-class')), false);
  assert.equal(isAutomatic([]), false);
});

// ---- acting

test('APPROVE by the champion applies the change, logs "(email)", spends the code, files the message', async () => {
  const { fx, fg, codes, reply, read, processed } = await emailed();
  reply();
  const r = await read();
  assert.equal(r.mode, 'email');
  assert.deepEqual(r.handled.map((h) => [h.status, h.issue, h.answer, h.result]), [['acted', PENDING, 'APPROVE', 'applied']]);
  assert.match(log(fx), /^- 2026-12-10 \(approval\): #2 approved by Ana Lee \(email\): departments\/finance\/billing\.md$/m);
  assert.match(fx.showOrigin('departments/finance/billing.md'), /second sign-off/);
  const issue = fx.gh.issue(PENDING);
  assert.equal(issue.state, 'CLOSED');
  const [used] = readMarkers(issue.comments, 'email-used');
  assert.deepEqual({ sha256: used.fields.sha256, answer: used.fields.answer }, { sha256: hashCode(codes[PENDING]), answer: 'approve' });
  assert.ok(!fx.gh.labels(PENDING).includes('approved'), 'no label: the sweep has nothing to re-process');
  assert.equal(fg.inbox.length, 0);
  assert.equal(processed().length, 1);
  assert.equal(processed()[0].isRead, true);
  assert.equal(fg.sent.length, 0, 'no reply on success');
  assert.ok(!JSON.stringify(fx.gh.state()).includes(codes[PENDING]), 'the code itself is never stored');
  // The mailbox query: unread, oldest first, 50 at most, headers selected.
  const q = fg.calls.find((c) => c.kind === 'messages-list').query;
  assert.equal(q.$orderby, 'receivedDateTime asc');
  assert.equal(q.$top, '50');
  assert.match(q.$filter, /isRead eq false/);
  assert.match(q.$select, /internetMessageHeaders/);
});

test('REJECT by the champion rejects and closes as not planned', async () => {
  const { fx, reply, read } = await emailed();
  reply({ word: 'reject' });
  const r = await read();
  assert.deepEqual(r.handled.map((h) => h.result), ['rejected']);
  assert.match(log(fx), /#2 rejected by Ana Lee \(email\)/);
  assert.equal(fx.gh.issue(PENDING).closeReason, 'not planned');
});

test('UNDO on an FYI code undoes the merged change; APPROVE on an FYI code is refused', async () => {
  const { fx, fg, reply, read } = await emailed();
  reply({ issue: FYI, word: 'Approve' });
  let r = await read();
  assert.deepEqual(r.handled.map((h) => [h.status, h.reason]), [['refused', 'bad-answer-undo']]);
  assert.equal(fg.sent.length, 1);
  assert.equal(fg.sent[0].to, MARCO);
  assert.match(fg.sent[0].content, /first word was not UNDO/);
  reply({ issue: FYI, word: 'UNDO' });
  r = await read();
  assert.deepEqual(r.handled.map((h) => [h.status, h.result]), [['acted', 'undone']]);
  assert.match(fx.showOrigin('departments/sales/log/2026-12.md'), /#1 undone by Marco Diaz \(email\)/);
  assert.equal(readMarkers(fx.gh.issue(FYI).comments, 'reverted').length, 1);
});

// ---- refusals

async function refused(o, setupFn) {
  const t = await emailed();
  if (setupFn) await setupFn(t);
  const before = commentCount(t.fx, PENDING);
  const head = t.fx.headOf('main');
  t.reply(o);
  const r = await t.read();
  assert.equal(r.handled.length, 1);
  assert.equal(r.handled[0].status, 'refused');
  assert.equal(t.fx.headOf('main'), head, 'nothing pushed');
  assert.equal(t.fg.inbox.length, 0, 'filed even when refused');
  assert.equal(t.processed().length, 1);
  return { ...t, r: r.handled[0], before };
}

test('a stranger using the right code is refused, with no reply (no backscatter) and no comment', async () => {
  const { fx, fg, r, before } = await refused({ from: 'mallory@evil.example' });
  assert.equal(r.reason, 'not-champion');
  assert.equal(fg.sent.length, 0);
  assert.equal(commentCount(fx, PENDING), before);
  assert.ok(fx.gh.labels(PENDING).includes('pending-approval'));
});

test('From is the champion but Sender is someone else: refused, no reply', async () => {
  const { fg, r } = await refused({ sender: 'mallory@bluebird.example' });
  assert.equal(r.reason, 'wrong-sender');
  assert.equal(fg.sent.length, 0);
});

test('a code from another issue is refused; the champion gets a short reply that quotes nothing', async () => {
  const { fg, r, codes } = await refused({ issue: PENDING, code: undefined, subject: undefined }, (t) => { t.codes[PENDING] = t.codes[FYI]; });
  assert.equal(r.reason, 'unknown-code');
  assert.equal(fg.sent.length, 1);
  assert.equal(fg.sent[0].to, ANA);
  assert.equal(fg.sent[0].subject, '[team-brain] About your reply (issue #2)');
  assert.ok(!fg.sent[0].content.includes(codes[FYI]) && !fg.sent[0].content.includes('Reply APPROVE or REJECT'), 'never quotes the message');
});

test('a reused code is refused', async () => {
  const { fx, fg, reply, read } = await emailed();
  reply();
  await read();
  const head = fx.headOf('main');
  reply();
  const r = await read();
  assert.deepEqual(r.handled.map((h) => h.reason), ['used']);
  assert.equal(fx.headOf('main'), head);
  assert.equal(readMarkers(fx.gh.issue(PENDING).comments, 'email-used').length, 1);
  assert.equal(fg.sent.at(-1).content.split('\n')[0], 'This code was already used. Check the change in GitHub to see where it stands.');
});

test('dmarc=fail is refused with no reply, even from the champion address', async () => {
  const { fg, r } = await refused({ headers: [{ name: 'Authentication-Results', value: 'spf=pass; dkim=none; dmarc=fail action=quarantine header.from=bluebird.example' }] });
  assert.equal(r.reason, 'auth-failed');
  assert.equal(fg.sent.length, 0);
});

test('the address is no longer the department champion in the config: refused', async () => {
  const { fg, r } = await refused({}, ({ fx }) => {
    editConfig(fx.root, (c) => ({ ...c, departments: c.departments.map((d) => (d.name === 'finance' ? { ...d, champion: { name: 'Lee Park', email: 'lee@bluebird.example' } } : d)) }));
  });
  assert.equal(r.reason, 'not-champion');
  assert.equal(fg.sent.length, 0, 'no longer a known champion, so no reply');
});

test('another department\'s champion replying with this issue\'s code is refused', async () => {
  const { r } = await refused({ from: MARCO });
  assert.equal(r.reason, 'wrong-sender');
});

test('an issue that is already closed is not acted on', async () => {
  const { r, fg } = await refused({}, ({ fx }) => fx.gh.update((s) => { s.issues.find((i) => i.number === PENDING).state = 'CLOSED'; }));
  assert.equal(r.reason, 'not-waiting');
  assert.match(fg.sent[0].content, /no longer waiting/);
});

test('APPROVE quoted below a different first word is refused', async () => {
  const { r, fg, fx } = await refused({ body: { contentType: 'text', content: 'Wait, who wrote this?\n\n> APPROVE\n> APPROVE' } });
  assert.equal(r.reason, 'bad-answer-approve');
  assert.match(fg.sent[0].content, /first word was not APPROVE or REJECT/);
  assert.ok(!fg.sent[0].content.includes('who wrote'));
  assert.deepEqual(readMarkers(fx.gh.issue(PENDING).comments, 'email-used'), [], 'the code is not spent');
});

test('a dead code (its email failed) is refused and the champion is told a new email will come', async () => {
  const { r, fg } = await refused({}, ({ fx, codes }) => {
    comment(fx.root, fx.env, PENDING, failedMarker({ code: codes[PENDING], status: 503, at: '2026-12-10T08:00:01Z' }));
  });
  assert.equal(r.reason, 'expired');
  assert.match(fg.sent[0].content, /expired/);
  assert.match(fg.sent[0].content, /If the change is still waiting, a reminder with a fresh code will come/);
  assert.ok(!/daily check/.test(fg.sent[0].content));
});

test('a dead FYI code is refused and the champion is told the daily check sends a fresh undo email', async () => {
  const { r, fg } = await refused({ issue: FYI, word: 'UNDO' }, ({ fx, codes }) => {
    comment(fx.root, fx.env, FYI, failedMarker({ code: codes[FYI], status: 503, at: '2026-12-10T08:00:01Z' }));
  });
  assert.equal(r.reason, 'expired');
  assert.match(fg.sent[0].content, /While the undo window is open, a new email with a fresh code comes with the next daily check/);
  assert.ok(!/reminder/.test(fg.sent[0].content));
});

test('reply texts for expired and error codes depend on the kind of code', () => {
  for (const k of ['request', 'nudge']) {
    assert.match(replyText('expired', k), /reminder with a fresh code/);
    assert.match(replyText('error', k), /next reminder brings a fresh code/);
  }
  assert.match(replyText('expired', 'fyi'), /next daily check/);
  assert.match(replyText('error', 'fyi'), /can undo the change by hand/);
  assert.doesNotMatch(replyText('error', 'fyi'), /reminder/);
  assert.match(replyText('error', undefined), /Check the issue on GitHub, or ask the admin/);
  assert.doesNotMatch(replyText('error', undefined), /reminder|fresh code/);
  assert.match(replyText('used', 'fyi'), /already used/);
});

test('issueMissing matches only gh\'s issue-not-found wording', () => {
  assert.ok(issueMissing('gh issue failed (exit 1): GraphQL: Could not resolve to an issue or pull request with the number of 99. (repository.issue)'));
  assert.ok(issueMissing('gh issue failed (exit 1): HTTP 404: Not Found (https://api.github.example/repos/bluebird/brain/issues/99)'));
  assert.ok(issueMissing('gh api failed (exit 1): gh: Not Found (HTTP 404)'));
  assert.ok(!issueMissing('gh could not start: spawnSync gh ENOENT'));
  assert.ok(!issueMissing('/bin/sh: gh: command not found'));
  assert.ok(!issueMissing('gh issue failed (exit 1): error connecting to api.github.com'));
  assert.ok(!issueMissing('gh issue failed (exit 1): HTTP 502: Bad Gateway'));
});

test('a reply for an issue that does not exist is refused (unknown code), not retried', async () => {
  const { r } = await refused({ issue: 99, from: ANA, code: 'AAAAAAAAAAAA' });
  assert.equal(r.reason, 'unknown-code');
});

test('a gh failure that says "command not found" is retried later, not treated as a missing issue', async () => {
  const { fx, fg, reply, read } = await emailed();
  reply();
  fx.gh.update((s) => { s.failCommands = ['issue view']; s.failMessage = '/bin/sh: gh: command not found'; });
  const r = await read();
  assert.deepEqual(r.handled.map((h) => h.status), ['retry']);
  assert.equal(fg.inbox[0].isRead, false);
  assert.equal(fg.sent.length, 0);
});

test('no code in the subject: refused with no reply, even to a champion', async () => {
  const { fg, r } = await refused({ subject: 'Hello' });
  assert.equal(r.reason, 'no-code');
  assert.equal(fg.sent.length, 0);
});

test('an auto-reply (Auto-Submitted: auto-replied) from the champion gets no reply: no mail loop', async () => {
  const { fg, r } = await refused({
    subject: undefined,
    body: { contentType: 'text', content: 'I am out of the office until Monday.' },
    headers: [{ name: 'Auth-Ignored', value: 'x' }, { name: 'Auto-Submitted', value: 'auto-replied' }],
  });
  assert.equal(r.reason, 'bad-answer-approve');
  assert.equal(fg.sent.length, 0);
});

test('no Sender field and a From that is not a champion: refused, no reply', async () => {
  const { fx, fg, r, before } = await refused({}, (t) => {
    const orig = t.reply;
    t.reply = (o) => { const m = orig({ ...o, from: 'mallory@evil.example' }); delete t.fg.inbox.at(-1).sender; return m; };
  });
  assert.equal(r.reason, 'not-champion');
  assert.equal(fg.sent.length, 0);
  assert.equal(commentCount(fx, PENDING), before);
});

test('UNDO after the undo window ended: the change is kept and the champion is told', async () => {
  const { fx, fg, reply, read } = await emailed();
  reply({ issue: FYI, word: 'Undo' });
  fx.gh.setNow(daysLater(8).toISOString());
  const r = await read({ now: daysLater(8), today: daysLater(8).toISOString().slice(0, 10) });
  assert.deepEqual(r.handled.map((h) => [h.status, h.result, h.reason]), [['acted', 'window-closed', 'window-closed']]);
  assert.equal(readMarkers(fx.gh.issue(FYI).comments, 'reverted').length, 0);
  assert.equal(fg.sent.length, 1);
  assert.equal(fg.sent[0].to, MARCO);
  assert.match(fg.sent[0].content, /undo window for that change has ended/);
});

test('a GitHub read error leaves the message unread for the next run, with no reply', async () => {
  const { fx, fg, reply, read } = await emailed();
  reply();
  fx.gh.update((s) => { s.failCommands = ['issue view']; });
  const r = await read();
  assert.deepEqual(r.handled.map((h) => h.status), ['retry']);
  assert.equal(fg.inbox.length, 1);
  assert.equal(fg.inbox[0].isRead, false);
  assert.equal(fg.sent.length, 0);
  fx.gh.update((s) => { s.failCommands = []; });
  const again = await read();
  assert.deepEqual(again.handled.map((h) => h.result), ['applied']);
});

test('a message that cannot be marked read gets no reply, so it is never answered twice', async () => {
  const { fg, reply, read } = await emailed();
  reply({ word: 'Maybe' });
  const orig = fg.fetch;
  let failRead = true;
  const fetch = async (u, i) => (failRead && i?.method === 'PATCH' ? new Response('{}', { status: 400 }) : orig(u, i));
  const logs = [];
  await read({ fetch, log: (l) => logs.push(l) });
  await read({ fetch, log: () => {} });
  assert.equal(fg.sent.length, 0, 'no reply while it cannot be marked read');
  assert.ok(logs.includes('::warning::A message could not be marked read: Marking a message read failed: HTTP 400'));
  failRead = false;
  await read({ fetch });
  await read({ fetch });
  assert.equal(fg.sent.length, 1, 'one reply, once it is marked read');
  assert.equal(fg.inbox.length, 0);
});

// ---- the trust path cannot be reached any other way

test('label path still refuses strangers; a look-alike trust object is refused too', async () => {
  const { fx } = await emailed();
  const head = fx.headOf('main');
  assert.equal(handleApproval(fx.root, { ...opts(fx), issue: PENDING, label: 'approved', sender: 'mallory' }).status, 'untrusted-actor');
  const fake = { via: 'email', champion: { name: 'Ana Lee', email: ANA } };
  assert.equal(handleApproval(fx.root, { ...opts(fx), issue: PENDING, label: 'approved', sender: 'mallory', trust: fake }).status, 'untrusted-actor');
  assert.equal(handleApproval(fx.root, { ...opts(fx), issue: PENDING, label: 'approved', trust: JSON.parse(JSON.stringify(emailTrust({ name: 'Ana Lee', email: ANA }))) }).status, 'untrusted-actor');
  // A real trust object for another department's champion does not fit this issue.
  assert.equal(handleApproval(fx.root, { ...opts(fx), issue: PENDING, label: 'approved', trust: emailTrust({ name: 'Marco Diaz', email: MARCO }) }).status, 'untrusted-actor');
  assert.equal(handleUndo(fx.root, { ...opts(fx), issue: FYI, sender: 'mallory', trust: fake }).status, 'untrusted-actor');
  assert.equal(fx.headOf('main'), head);
  // The CLI has no way to pass it: extra flags are ignored and the login check still applies.
  const cli = execFileSync(process.execPath, [join(ROOT, 'template/tools/approval.mjs'), '--issue', String(PENDING), '--label', 'approved', '--sender', 'mallory', '--trust', 'email', '--via', 'email', '--today', '2026-12-10'], { cwd: fx.root, env: fx.env, encoding: 'utf8' });
  assert.equal(JSON.parse(cli).status, 'untrusted-actor');
  assert.ok(fx.gh.labels(PENDING).includes('pending-approval'));
});

test('the sweep after an email approval re-processes nothing and does not act twice', async () => {
  const { fx, reply, read } = await emailed({ approvals: { serviceAccount: FLOW, admins: [] } });
  reply();
  await read();
  const head = fx.headOf('main');
  fx.gh.setNow(daysLater(1).toISOString());
  const s = runSweep(fx.root, { ...opts(fx), now: daysLater(1), today: daysLater(1).toISOString().slice(0, 10) });
  assert.deepEqual(s.reprocessed, []);
  assert.equal(fx.headOf('main'), head);
  assert.equal((log(fx).match(/#2 approved/g) ?? []).length, 1);
});

// ---- mode and mailbox plumbing

test('Teams mode: nothing is read and the run is fine', async () => {
  const fx = setup();
  const calls = [];
  const r = await readReplies(fx.root, { ...opts(fx), env: { ...fx.env, ...MAIL_ENV }, fetch: async (u) => { calls.push(u); throw new Error('no network'); }, log: () => {} });
  assert.equal(r.mode, 'teams');
  assert.equal(calls.length, 0);
});

test('email mode with missing secrets: a warning, nothing read', async () => {
  const { fx, fg } = await emailed();
  const logs = [];
  const r = await readReplies(fx.root, { ...opts(fx), env: fx.gh.env, fetch: fg.fetch, log: (l) => logs.push(l) });
  assert.equal(r.mode, 'not-ready');
  assert.match(logs.join('\n'), /MAIL_TENANT_ID, MAIL_CLIENT_ID, MAIL_CLIENT_SECRET is not set, so the reply check did not run/);
});

test('the processed folder is created once and reused; an existing one is found', async () => {
  const { fg, reply, read } = await emailed();
  reply({ from: 'a@else.example' });
  reply({ from: 'b@else.example' });
  await read();
  assert.equal(fg.mailFolders.filter((f) => f.displayName === PROCESSED_FOLDER).length, 1);
  assert.equal(fg.kinds().filter((k) => k === 'mailfolder-create').length, 1);
  reply({ from: 'c@else.example' });
  await read();
  assert.equal(fg.kinds().filter((k) => k === 'mailfolder-create').length, 1, 'found by name the next run');
});

test('a Graph error on moving is logged with the status only and the run goes on', async () => {
  const { fg, reply, read } = await emailed();
  reply({ from: 'a@else.example' });
  reply();
  const logs = [];
  // Fail the first move with a body that must not be logged.
  const orig = fg.fetch;
  let failed = false;
  const fetch = async (u, i) => {
    if (!failed && /\/move$/.test(String(u))) { failed = true; return new Response(JSON.stringify({ error: { code: 'x', message: SECRET } }), { status: 400 }); }
    return orig(u, i);
  };
  const r = await read({ fetch, log: (l) => logs.push(l) });
  assert.equal(r.handled.length, 2);
  assert.equal(r.handled[1].result, 'applied');
  assert.ok(logs.some((l) => l === '::warning::A message could not be moved to "team-brain processed": Moving a message failed: HTTP 400'));
  assert.ok(!logs.join('\n').includes(SECRET));
  assert.ok(!logs.join('\n').includes(ANA), 'addresses are not logged');
});

test('a 503 on moving is not retried (the move may have happened); 429 is', async () => {
  const { fg, reply, read } = await emailed();
  reply({ from: 'a@else.example' });
  const moves = [];
  const orig = fg.fetch;
  const fetch = async (u, i) => {
    if (/\/move$/.test(String(u))) { moves.push(u); if (moves.length === 1) return new Response('{}', { status: 503 }); }
    return orig(u, i);
  };
  const logs = [];
  await read({ fetch, log: (l) => logs.push(l) });
  assert.equal(moves.length, 1, 'one move attempt only');
  assert.ok(logs.some((l) => l === '::warning::A message could not be moved to "team-brain processed": Moving a message failed: HTTP 503'));
  const t = await emailed();
  t.reply({ from: 'a@else.example' });
  const m2 = [];
  const f2 = async (u, i) => {
    if (/\/move$/.test(String(u))) { m2.push(u); if (m2.length === 1) return new Response('{}', { status: 429, headers: { 'retry-after': '0' } }); }
    return t.fg.fetch(u, i);
  };
  await t.read({ fetch: f2 });
  assert.equal(m2.length, 2);
  assert.equal(t.processed().length, 1);
});

test('an error after the code was read: the reply text fits the kind (FYI: an admin can undo by hand)', async () => {
  const { fx, fg, reply, read } = await emailed();
  reply({ issue: FYI, word: 'UNDO' });
  fx.gh.update((s) => { s.failCommands = ['issue comment']; });
  const r = await read();
  assert.deepEqual(r.handled.map((h) => [h.status, h.reason]), [['error', 'error']]);
  assert.equal(fg.sent.length, 1);
  assert.match(fg.sent[0].content, /can undo the change by hand/);
  assert.ok(!/reminder/.test(fg.sent[0].content));
});

// ---- the workflow

test('mail-approvals.yml: every 15 minutes plus manual, own group, secrets only on the reader step', () => {
  const text = readFileSync(join(ROOT, 'template/.github/workflows/mail-approvals.yml'), 'utf8');
  assert.match(text, /^on:\n {2}schedule:\n {4}- cron: '\*\/15 \* \* \* \*'\n {2}workflow_dispatch:/m);
  assert.match(text, /group: team-brain-mail-approvals\n {2}cancel-in-progress: false/);
  assert.match(text, /node tools\/mail-approvals\.mjs --push/);
  assert.match(text, /^ {2}replies:\n {4}if: vars\.TEAM_BRAIN_MAIL == 'true'\n/m, 'skipped (no billed minutes) unless setup turned email mode on');
  assert.match(text, /approval\.yml/, 'names the race with the per-issue approval workflow');
  const steps = text.split(/^ {6}- name: /m).slice(1);
  const withMail = steps.filter((s) => /secrets\.MAIL_/.test(s));
  assert.equal(withMail.length, 1);
  assert.match(withMail[0], /^Read replies/);
  assert.ok(!/^ {4}env:/m.test(text) && !/^env:/m.test(text));
  assert.ok(!text.includes(String.fromCharCode(0x2014)), 'no em dash');
});

test('docs say what the 15-minute reader costs in Actions minutes', () => {
  for (const f of ['docs/EMAIL.md', 'README.md']) {
    const text = readFileSync(join(ROOT, f), 'utf8');
    assert.match(text, /2,900[\s\S]{0,40}minutes a\s+month/, f);
    assert.match(text, /verify/, f);
  }
  assert.match(readFileSync(join(ROOT, 'docs/EMAIL.md'), 'utf8'), /TEAM_BRAIN_MAIL/);
});

test('a sender that is no champion is filed without any GitHub lookup', async () => {
  const { fx, fg, reply, read } = await emailed();
  reply({ from: 'mallory@evil.example' });
  const views = () => fx.gh.calls().filter((c) => c[0] === 'issue' && c[1] === 'view').length;
  const before = views();
  const r = await read();
  assert.deepEqual(r.handled.map((h) => [h.status, h.reason]), [['refused', 'not-champion']]);
  assert.equal(views(), before, 'no gh issue view');
  assert.equal(fg.inbox.length, 0);
  assert.equal(fg.sent.length, 0);
});

test('a GitHub read error on a message older than 24 hours files it as an error instead of retrying forever', async () => {
  const { fx, fg, reply, read, processed } = await emailed();
  reply({ from: 'mallory@bluebird.example' }); // not a champion: filed, never looked up
  reply();
  fg.inbox.at(-1).receivedDateTime = '2026-12-09T08:00:00Z'; // 25 hours before NOW
  fx.gh.update((s) => { s.failCommands = ['issue view']; });
  const r = await read();
  assert.deepEqual(r.handled.map((h) => h.status).sort(), ['error', 'refused']);
  assert.equal(fg.inbox.length, 0, 'both filed');
  assert.equal(processed().length, 2);
  assert.equal(fg.sent.length, 1, 'only the champion hears about it');
  assert.equal(fg.sent[0].to, ANA);
  assert.match(fg.sent[0].content, /something went wrong/);
});

test('APPROVE applied but marking read failed: the next run refuses it as used and changes nothing', async () => {
  const { fx, fg, reply, read } = await emailed();
  reply();
  const orig = fg.fetch;
  let failRead = true;
  const fetch = async (u, i) => (failRead && i?.method === 'PATCH' ? new Response('{}', { status: 503 }) : orig(u, i));
  const first = await read({ fetch, sleep: noSleep });
  assert.deepEqual(first.handled.map((h) => h.result), ['applied']);
  assert.equal(fg.inbox.length, 1, 'still unread in the Inbox');
  const head = fx.headOf('main');
  failRead = false;
  const second = await read({ fetch });
  assert.deepEqual(second.handled.map((h) => [h.status, h.reason]), [['refused', 'used']]);
  assert.equal(fx.headOf('main'), head);
  assert.equal((log(fx).match(/#2 approved/g) ?? []).length, 1);
  assert.equal(fg.inbox.length, 0);
});
