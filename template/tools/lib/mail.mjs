// Email notices through Microsoft Graph, sent from one shared mailbox (config notices.mailbox)
// when notices.channel is "email". Zero dependencies; `fetch` and `sleep` are injected so tests
// never touch the network. See docs/EMAIL.md for the one-time Microsoft setup.
//
// Secrets come from the environment (GitHub secrets): MAIL_TENANT_ID, MAIL_CLIENT_ID and
// MAIL_CLIENT_SECRET (an Entra app with the Mail.Send and Mail.ReadWrite application
// permissions, limited to the shared mailbox). They are never logged, and errors carry the
// HTTP status only, never a response body.
//
// One-time codes. Every email a champion can answer (approval request, reminder, FYI with undo)
// carries a fresh random code in its subject:
//
//   [team-brain #<issue> <code>] <what it is about>
//
// The code itself is never stored. The issue gets a bot comment with a machine block that
// records its SHA-256, so the reply reader (a later workflow) can check a reply's subject
// against the issue. One block per email sent, one of three kinds:
//
//   <!-- team-brain-email-request      (approval request; also email-nudge, email-fyi)
//   kind: request                      (request | nudge | fyi; the same word as the block name)
//   sha256: <64 hex characters>        (SHA-256 of the code, as lowercase hex)
//   to: ana@bluebird.example           (the champion address the email went to)
//   at: 2026-12-10T08:00:00Z           (when it was sent, UTC, no milliseconds)
//   -->
//
// The block is written BEFORE the email is sent (so a code is never out in an email without its
// record). When sending then fails, a second block marks that code dead:
//
//   <!-- team-brain-email-failed
//   sha256: <the same hex>
//   status: 503                        (HTTP status, or "network")
//   at: 2026-12-10T08:00:01Z
//   -->
//
// sentCodes() reads all of them and leaves out the dead codes. Only blocks written by the
// workflow's own login count (see readMarkers).
//
// Email bodies are simple HTML (Graph takes one body type per message) and every value put into
// them is HTML-escaped. They never carry inbox text from refused items: the refused alert has
// item ids and rule names only, and a change shows only its proposed line and the line it
// replaces (already-checked brain text).
import { randomBytes, createHash } from 'node:crypto';
import { marker, readMarkers, comment, isoNoMs } from './approvals.mjs';
import { EMAIL } from './config.mjs';
import { sourcesNote } from './cards.mjs';
import { GRAPH, GraphError, checkCreds, graphCall, getToken } from './graph-auth.mjs';

export const MAIL_SECRETS = ['MAIL_TENANT_ID', 'MAIL_CLIENT_ID', 'MAIL_CLIENT_SECRET'];

// ---- one-time codes, subjects and machine blocks

/** Machine block names per email kind. */
export const EMAIL_MARKERS = Object.freeze({ request: 'email-request', nudge: 'email-nudge', fyi: 'email-fyi' });
export const EMAIL_FAILED_MARKER = 'email-failed';
export const EMAIL_KINDS = Object.keys(EMAIL_MARKERS);
/** A code: 12 or more URL-safe base64 characters (letters, digits, - and _). */
export const CODE_RE = /^[A-Za-z0-9_-]{12,64}$/;
const SUBJECT_TAG = /\[team-brain #(\d{1,9}) ([A-Za-z0-9_-]{12,64})\]/;

/** A fresh one-time code: 9 random bytes (72 bits) as 12 URL-safe characters. */
export const newCode = () => randomBytes(9).toString('base64url');

/** SHA-256 of a code, lowercase hex. */
export const hashCode = (code) => createHash('sha256').update(String(code), 'utf8').digest('hex');

const oneLine = (s, max = 150) => {
  const t = String(s ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
};

/** `[team-brain #12 <code>] text`. Throws on a bad issue number or code. */
export function buildSubject(issue, code, text) {
  if (!Number.isInteger(issue) || issue < 1 || issue > 999999999) throw new Error('buildSubject: issue must be a positive whole number');
  if (typeof code !== 'string' || !CODE_RE.test(code)) throw new Error('buildSubject: the code is not valid');
  return `[team-brain #${issue} ${code}] ${oneLine(text)}`;
}

/**
 * Read `[team-brain #<n> <code>]` from a subject (anywhere, so "RE: " and "AW: " prefixes are
 * fine). Returns { issue, code } or null. A subject with two different tags is refused (null).
 */
export function parseSubject(subject) {
  if (typeof subject !== 'string') return null;
  const all = [...subject.matchAll(new RegExp(SUBJECT_TAG, 'g'))];
  if (!all.length) return null;
  if (all.some((m) => m[1] !== all[0][1] || m[2] !== all[0][2])) return null;
  return { issue: Number(all[0][1]), code: all[0][2] };
}

/** The machine block for one sent email (see the top of this file). */
export function emailMarker(kind, { code, to, at }) {
  if (!EMAIL_KINDS.includes(kind)) throw new Error(`Unknown email kind "${String(kind).slice(0, 20)}"`);
  return marker(EMAIL_MARKERS[kind], { kind, sha256: hashCode(code), to, at });
}

/** The block that marks a code dead after its email could not be sent. */
export const failedMarker = ({ code, status, at }) => marker(EMAIL_FAILED_MARKER, { sha256: hashCode(code), status: String(status ?? 'unknown'), at });

/**
 * Every live code recorded on an issue, oldest first: [{ kind, sha256, to, at }].
 * Codes whose email failed are left out. Only blocks by the workflow's login (`bot`) count.
 */
export function sentCodes(comments, bot) {
  const dead = new Set(readMarkers(comments, EMAIL_FAILED_MARKER, bot).map((m) => m.fields.sha256));
  const out = [];
  for (const kind of EMAIL_KINDS) {
    for (const m of readMarkers(comments, EMAIL_MARKERS[kind], bot)) {
      const { sha256, to, at } = m.fields;
      if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256) || dead.has(sha256)) continue;
      out.push({ kind, sha256, to: to ?? '', at: at ?? '' });
    }
  }
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

// ---- Graph client

/** Mail errors are GraphError (lib/graph-auth.mjs): what failed and the HTTP status, nothing else. */
export { GraphError };

/** A message that is safe to log for any error: Graph errors say what failed and the status;
 * anything else (a gh failure may quote its output) gives the error class only. */
export const safeMessage = (e) => (e instanceof GraphError ? e.message : `${e?.constructor?.name ?? 'Error'} (details left out of the log)`);

/** The MAIL_* secrets from an environment. */
export const mailCreds = (env = process.env) => ({ tenantId: env.MAIL_TENANT_ID, clientId: env.MAIL_CLIENT_ID, clientSecret: env.MAIL_CLIENT_SECRET });

/** Names of the MAIL_* secrets that are missing (empty list when all are set). */
export const missingMailSecrets = (env = process.env) => MAIL_SECRETS.filter((k) => typeof env[k] !== 'string' || env[k] === '');

/**
 * Why email cannot be sent right now, as one log line, or null when it can: a missing or bad
 * notices.mailbox, or missing MAIL_* secrets. `what` names what was not sent.
 */
export function mailProblem(settings, env, what) {
  if (!settings?.notices?.mailbox) return `::warning::notices.channel is email but notices.mailbox is not a valid email address, so ${what} was not sent (and nothing goes to Teams either). Fix notices.mailbox in the config.`;
  const missing = missingMailSecrets(env);
  if (missing.length) return `::warning::Email notices are on but ${missing.join(', ')} is not set, so ${what} was not sent.`;
  return null;
}

const isAddress = (s) => typeof s === 'string' && s.length <= 254 && EMAIL.test(s);

/**
 * A mail sender for one shared mailbox. Signs in once (client credentials) and reuses the token.
 *
 * Sending is retried only on 429 (throttled: Graph did not accept the message), waiting the
 * Retry-After time. A 503, 504 or a timeout is NOT retried: Graph may already have accepted the
 * message, and a retry could send it twice. In that case the caller marks the code dead
 * (email-failed block) and the champion gets a fresh code on the next run, which may mean one
 * extra email but never a code that counts without a record.
 * @param {{ mailbox: string, creds: object, fetch?: Function, sleep?: Function }} o
 * @returns {{ sendMail: (m: { to: string, subject: string, html?: string, text?: string }) => Promise<{ status: number }> }}
 */
export function createMailer({ mailbox, creds, fetch = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  if (!isAddress(mailbox)) throw new Error('notices.mailbox must be the shared mailbox address');
  checkCreds(creds, 'MAIL');
  const ctx = { fetch, sleep };
  let token = null;

  async function sendMail({ to, subject, html, text } = {}) {
    if (!isAddress(to)) throw new Error('sendMail: "to" is not a valid email address');
    if (typeof subject !== 'string' || subject.trim() === '' || /[\r\n]/.test(subject)) throw new Error('sendMail: the subject must be one line of text');
    const isHtml = typeof html === 'string' && html !== '';
    if (!isHtml && (typeof text !== 'string' || text === '')) throw new Error('sendMail: give html or text');
    token ??= await getToken(ctx, creds, { showCode: false });
    const body = JSON.stringify({
      message: {
        subject,
        body: { contentType: isHtml ? 'HTML' : 'Text', content: isHtml ? html : text },
        toRecipients: [{ emailAddress: { address: to } }],
      },
      saveToSentItems: true,
    });
    const res = await graphCall(ctx, 'Sending an email', 'POST', `${GRAPH}/users/${encodeURIComponent(mailbox)}/sendMail`, {
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body, retry: [429], showCode: false, timeoutMs: 30000,
    });
    return { status: res.status };
  }

  return { sendMail };
}

// ---- HTML templates

/** Escape text for HTML element content and attribute values. */
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const safeUrl = (u) => {
  try {
    const x = new URL(String(u));
    return x.protocol === 'https:' && !x.username && !x.password ? x.href : null;
  } catch { return null; }
};

const P = (inner) => `<p style="margin:0 0 12px 0">${inner}</p>`;
const LINE = (label, line) => `${P(`<strong>${esc(label)}</strong>`)}<p style="margin:0 0 12px 0;padding:8px 12px;background:#f4f4f4;border-left:3px solid #999;font-family:Consolas,Menlo,monospace;font-size:13px">${esc(line)}</p>`;
const LINK = (url, text) => {
  const u = safeUrl(url);
  return u ? P(`<a href="${esc(u)}">${esc(text)}</a>`) : '';
};
const page = (parts) => `<!DOCTYPE html><html><body style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#222;line-height:1.4">${parts.join('')}${P('<span style="color:#777;font-size:12px">Sent by team-brain, the company brain.</span>')}</body></html>`;

const WHAT = {
  add: 'add a new fact',
  supersede: 'replace an older fact with a newer one (the old line is struck through, never deleted)',
  stale: 'mark a fact as possibly out of date',
};
const DONE = {
  add: 'added a new fact',
  supersede: 'replaced an older fact with a newer one (the old line is struck through, never deleted)',
  stale: 'marked a fact as possibly out of date',
};

function changeLines(c) {
  const out = [];
  if (c.type === 'stale') {
    if (c.target) out.push(LINE('Line:', c.target));
    return out;
  }
  if (c.line) out.push(LINE('Proposed line:', c.line));
  if (c.target) out.push(LINE('The line it replaces:', c.target));
  return out;
}

const hello = (name) => P(`Hello ${esc(oneLine(name, 100) || 'there')},`);
const where = (c) => `<code>${esc(c.note)}</code> (${esc(c.department)})`;

/**
 * Approval request (kind request) or reminder (kind nudge, with `days`) to the champion.
 * @param {{ issue: number, code: string, department: string, type: string, note: string,
 *   line?: string|null, target?: string|null, champion?: string, issueUrl?: string, days?: number }} c
 */
export function requestEmail(c, { reminder = false } = {}) {
  const subject = buildSubject(c.issue, c.code, `${reminder ? 'Reminder: approve' : 'Approve'} a change to ${c.department}`);
  const parts = [hello(c.champion)];
  if (reminder) parts.push(P(`<strong>Reminder: waiting ${esc(Number(c.days) || 0)} days.</strong>`));
  parts.push(
    P(`The nightly editor wants to ${esc(WHAT[c.type] ?? 'change a fact')} in ${where(c)}. Nothing changes until you answer.`),
    ...changeLines(c),
    P('<strong>Reply APPROVE or REJECT as the first word</strong> of your reply. Keep the subject line as it is: the code in it shows the reply belongs to this change. The code works for this change only.'),
    LINK(c.issueUrl, `Issue #${c.issue} on GitHub`),
  );
  return { subject, html: page(parts) };
}

/** Reminder for a waiting change (same subject shape, a new code). */
export const nudgeEmail = (c) => requestEmail(c, { reminder: true });

/**
 * FYI for one merged change (kind fyi): reply UNDO within the window. Sent by notify for changes
 * merged without waiting, and by the daily sweep (`approved` true for a change that was approved,
 * `undoDays` then the days left).
 * @param {{ issue: number, code: string, department: string, type: string, note: string,
 *   line?: string|null, target?: string|null, champion?: string, issueUrl?: string, undoDays: number,
 *   approved?: boolean }} c
 */
export function fyiEmail(c) {
  const subject = buildSubject(c.issue, c.code, `Brain updated: ${c.department}`);
  const days = Number(c.undoDays) || 7;
  const parts = [
    hello(c.champion),
    P(`For your information: ${c.approved ? 'an approved change' : 'the nightly editor'} ${esc(DONE[c.type] ?? 'changed a fact')} in ${where(c)}. It is already in the brain.`),
    ...changeLines(c),
    P(`<strong>Reply UNDO within ${esc(days)} ${Number(days) === 1 ? 'day' : 'days'} to undo</strong> (as the first word of your reply, keeping the subject line as it is). No reply means the change is kept.`),
    LINK(c.issueUrl, `Issue #${c.issue} on GitHub`),
  ];
  return { subject, html: page(parts) };
}

/**
 * Refused alert for the admin: item ids and rule names only, never item text.
 * @param {{ night: string, total: number, items: { id: string, rules: string[], sources?: string[] }[], runUrl?: string }} r
 *   `items` as returned by refusedEntries (already filtered to plain ids and rule names).
 */
export function refusedEmail({ night, total, items, runUrl }) {
  const list = items.slice(0, 50).map((e) => `<li><code>${esc(e.id)}</code> (${esc(e.rules.join(', '))}${esc(sourcesNote(e.sources))})</li>`);
  if (items.length > 50) list.push(`<li>+${items.length - 50} more</li>`);
  const parts = [
    P(`The nightly editor refused or quarantined ${esc(total)} inbox item(s) on ${esc(night)}. Only ids and rule names are shown here; the items stay out of the brain.`),
    `<ul style="margin:0 0 12px 0">${list.join('')}</ul>`,
    P('See .editor/alerts/ in the main repo, or the run, for what to do next.'),
    LINK(runUrl, 'Open the run'),
  ];
  return { subject: `[team-brain] Inbox items were refused on ${oneLine(night, 20)}`, html: page(parts) };
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Weekly digest for the admin, from buildDigest's data (counts, note paths, ids and rule names).
 * `changesSummary` and `staleSummary` are the same short lines the Teams card shows.
 */
export function digestEmail(d, { repoUrl, changesSummary, staleSummary }) {
  const a = d.approvals;
  const refused = d.refused.items.slice(0, 50).map((i) => `<li>${esc(i.night ?? '')} <code>${esc(i.id)}</code> (${esc(i.rules.join(', '))}${esc(sourcesNote(i.sources))})</li>`);
  if (d.refused.items.length > 50) refused.push(`<li>+${d.refused.items.length - 50} more</li>`);
  const parts = [
    P(`<strong>Weekly digest: ${esc(d.company)}, week of ${esc(d.today)}</strong>`),
    P(`<strong>Changes this week:</strong> ${esc(changesSummary)}`),
    P(`<strong>Approvals:</strong> ${esc(plural(a.pendingCount, 'change'))} waiting for a champion; ${esc(a.overdue.length)} waiting over ${esc(a.flagDays)} days; ${esc(a.timedOut.length)} timed out.`),
    P(`<strong>Stale facts:</strong> ${esc(d.stale.count)} (${esc(staleSummary)})`),
    P(`<strong>Refused or quarantined items:</strong> ${esc(d.refused.count)}`),
    refused.length ? `<ul style="margin:0 0 12px 0">${refused.join('')}</ul>` : '',
    LINK(repoUrl, 'Open the issues'),
  ];
  return { subject: `[team-brain] Weekly digest: ${oneLine(d.company, 80)}, week of ${oneLine(d.today, 20)}`, html: page(parts) };
}

// ---- sending a coded email for an issue

/**
 * Record the code on the issue, then send. A failed send gets an email-failed block (so the code
 * is dead and a rerun may send again) and the error is rethrown (status only).
 * @param {{ root: string, env?: object, issue: number, kind: 'request'|'nudge'|'fyi', to: string,
 *   build: (code: string) => { subject: string, html: string }, mailer: object, now?: Date }} o
 * @returns {Promise<{ code: string }>} the code (callers never store or log it)
 */
export async function sendCodedEmail({ root, env, issue, kind, to, build, mailer, now = new Date() }) {
  const code = newCode();
  const mail = build(code);
  const what = { request: 'An approval request', nudge: 'A reminder', fyi: 'A notice with an undo option' }[kind];
  comment(root, env, issue, `${emailMarker(kind, { code, to, at: isoNoMs(now) })}\n${what} was emailed to the department champion.`);
  try {
    await mailer.sendMail({ to, ...mail });
  } catch (e) {
    try {
      comment(root, env, issue, `${failedMarker({ code, status: e?.status ?? 'unknown', at: isoNoMs(new Date()) })}\nThe email could not be sent; its code does not count.`);
    } catch { /* the error below is what matters */ }
    throw e;
  }
  return { code };
}
