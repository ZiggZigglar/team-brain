#!/usr/bin/env node
// Email reply reader (run by .github/workflows/mail-approvals.yml every 15 minutes). No AI.
// Only in email mode (config notices.channel "email"); otherwise it does nothing and exits 0.
//
// Champions answer approval requests and reminders with APPROVE or REJECT, and FYI notices with
// UNDO, as the first word of a reply (see lib/mail.mjs for the emails and their one-time codes).
// This tool reads the unread messages in the shared mailbox's Inbox, oldest first, at most 50 a
// run, and for each one checks, in this order:
//
//   1. the receiving server's Authentication-Results header does not say spf=fail,
//      spf=permfail, dkim=fail, dmarc=fail or compauth=fail (a forged sender is refused, with
//      no reply);
//   2. the subject carries `[team-brain #<n> <code>]`;
//   3. issue #n has a live bot-written email block (email-request, email-nudge or email-fyi)
//      whose sha256 is the SHA-256 of that code (a code marked email-failed is dead: refused,
//      and the champion is told how a fresh code comes); the code was not used before (an
//      email-used block with the same hash);
//      (an expired request or reminder code: a later reminder brings a fresh one; an expired
//      FYI code: the daily sweep sends a fresh undo email while the window is open)
//   4. the From address AND the Sender address both equal the address the code was sent to,
//      and that address is still the champion of the issue's department in the config;
//   5. the first word of the reply body (above any quoted text) is APPROVE or REJECT for a
//      request or reminder code, UNDO for an FYI code (any letter case);
//   6. the issue is still waiting (open and pending-approval; for UNDO: an FYI or undo-window
//      issue that was not undone yet), checked again on a fresh read of the issue just before
//      acting.
//
// Then it writes an email-used block (the code is single use), and calls the same in-process
// handlers as the label workflow (approval.mjs handleApproval, revert.mjs handleUndo) with an
// emailTrust() object instead of a GitHub login. The log line reads
// `approved by <champion name> (email)`. No label is added for the email path, so the sweep's
// label re-processing never sees it.
//
// Every message, acted on or not, is then marked read and moved to the mail folder
// "team-brain processed" (created when missing). The one exception: when GitHub could not be
// read, nothing is decided and the message stays unread for the next run, for up to 24 hours
// after it arrived; after that it is filed as an error. Messages whose From is not any
// configured champion are filed without a GitHub lookup.
//
// A refusal gets a short reply only when From and Sender are both a configured champion, the
// sender checks did not fail, the subject carried a code, and the message is not automatic
// (Auto-Submitted other than "no", X-Auto-Response-Suppress, Precedence bulk, auto_reply, list
// or junk, X-MS-Exchange-Inbox-Rules-Loop). No replies to strangers, forged senders or
// auto-replies, so no backscatter and no mail loops. A reply is sent only after the message
// was marked read, so one message never gets two replies. Replies never quote the message.
//
// Usage: node mail-approvals.mjs [--push] [--remote origin] [--today D] [--now ISO]
import { fileURLToPath } from 'node:url';
import { loadSettings, resolveToday, parseArgs } from './lib/settings.mjs';
import { parseIssueBody } from './lib/issue-body.mjs';
import { viewIssue, comment, marker, readMarkers, isoNoMs, emailTrust, WINDOW_LABEL } from './lib/approvals.mjs';
import { parseSubject, sentCodes, hashCode, createMailer, mailCreds, mailProblem, safeMessage, EMAIL_FAILED_MARKER, EMAIL_MARKERS } from './lib/mail.mjs';
import { GRAPH, graphCall, getToken } from './lib/graph-auth.mjs';
import { handleApproval } from './approval.mjs';
import { handleUndo } from './revert.mjs';

export const USED_MARKER = 'email-used';
export const PROCESSED_FOLDER = 'team-brain processed';
const MAX_MESSAGES = 50;
/** A message GitHub could not be read for is retried for this many hours, then filed as an error. */
export const RETRY_HOURS = 24;

// ---- reading a message

const addr = (x) => (typeof x?.emailAddress?.address === 'string' ? x.emailAddress.address.trim().toLowerCase() : '');

const headerValues = (headers, name) => (Array.isArray(headers) ? headers : [])
  .filter((h) => typeof h?.name === 'string' && h.name.toLowerCase() === name)
  .map((h) => String(h.value ?? '').trim());

/**
 * True when an Authentication-Results header says the sender checks failed: spf=fail,
 * spf=permfail, dkim=fail, dmarc=fail or compauth=fail (Microsoft's composite check).
 */
export function authFailed(headers) {
  return headerValues(headers, 'authentication-results')
    .some((v) => /\b(?:(?:spf|dkim|dmarc|compauth)\s*=\s*fail|spf\s*=\s*permfail)\b/i.test(v));
}

/**
 * True when the headers mark the message as sent automatically (an out-of-office or other
 * auto-reply, a mailing list, a server rule): it never gets a reply, so two mailboxes cannot
 * answer each other in a loop.
 */
export function isAutomatic(headers) {
  if (headerValues(headers, 'auto-submitted').some((v) => v.toLowerCase() !== 'no')) return true;
  if (headerValues(headers, 'x-auto-response-suppress').length) return true;
  if (headerValues(headers, 'x-ms-exchange-inbox-rules-loop').length) return true;
  return headerValues(headers, 'precedence').some((v) => /^(bulk|auto_reply|list|junk)$/i.test(v));
}

const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'" };

/** Plain text from an HTML body: blocks become line breaks, tags go, common entities decoded. */
export function htmlToText(html) {
  return String(html ?? '')
    .replace(/<(style|script|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    // Everything from the first quote block is quoted text: a blockquote, Gmail's gmail_quote
    // div, Outlook's reply header div, Thunderbird's cite prefix.
    // Attribute values may be in double quotes, single quotes or none.
    .replace(/<(?:blockquote\b|div\b[^>]*\b(?:class\s*=\s*["']?[^"'>]*\b(?:gmail_quote|moz-cite-prefix)\b|id\s*=\s*["']?(?:divRplyFwdMsg|appendonsend)\b))[\s\S]*$/i, '\n>')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])\s*>/gi, '\n')
    .replace(/<hr\b[^>]*>/gi, '\n________________________________\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(nbsp|amp|lt|gt|quot|#39|apos);/gi, (_, e) => ENTITIES[e.toLowerCase()]);
}

const QUOTE_START = [
  /^\s*>/, // quoted line
  /^\s*On\b.*\bwrote:\s*$/i, // "On Mon, 10 Dec 2026, Ana wrote:"
  /^\s*From:/i, // Outlook header block
  /^\s*-{2,}\s*Original Message\s*-{2,}/i,
  /^\s*_{10,}\s*$/, // Outlook's separator line above the header block
];

/** The first word of a reply, above any quoted text, upper-cased without trailing punctuation ('' when none). */
export function firstWord(body) {
  const text = body?.contentType?.toLowerCase() === 'html' ? htmlToText(body.content) : String(body?.content ?? '');
  const own = [];
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (QUOTE_START.some((re) => re.test(line))) break;
    own.push(line);
  }
  const word = own.join('\n').trim().split(/\s+/)[0] ?? '';
  // A trailing "?" stays, so "Approve?" is a question, not an answer.
  return word.replace(/[.,;:!)\]"'*_]+$/, '').replace(/^[("'*_[]+/, '').toUpperCase();
}

const ANSWERS = { request: ['APPROVE', 'REJECT'], nudge: ['APPROVE', 'REJECT'], fyi: ['UNDO'] };

// ---- deciding

/** The configured champion with this address, or null. */
function championOf(settings, address) {
  if (!address) return null;
  const d = settings.departments.find((x) => typeof x?.champion?.email === 'string' && x.champion.email.toLowerCase() === address);
  return d ? d.champion : null;
}

const REPLY = {
  'unknown-code': 'The code in your reply does not belong to that change, so nothing was changed. Reply to the team-brain email itself and keep its subject line as it is.',
  used: 'This code was already used. Check the change in GitHub to see where it stands.',
  'wrong-sender': 'Your reply came from a different address than the one the team-brain email went to, so nothing was changed. Reply from the address that got the email.',
  'not-champion': 'Your reply was not used because the address it came from is not the champion of that change\'s department in the team-brain settings. Nothing was changed.',
  'bad-answer-approve': 'Your reply was not used because its first word was not APPROVE or REJECT. Nothing was changed. Reply again with APPROVE or REJECT as the very first word, above anything else.',
  'bad-answer-undo': 'Your reply was not used because its first word was not UNDO. Nothing was changed. To undo the change, reply again with UNDO as the very first word.',
  'not-waiting': 'That change is no longer waiting for an answer (it was already decided, undone or closed), so nothing was changed.',
  'window-closed': 'The undo window for that change has ended, so it is kept. An admin can still undo it by hand.',
  'not-done': 'Your answer was received, but team-brain could not complete it automatically. The issue on GitHub says why, and an admin will look at it.',
};

// Texts whose promise depends on the kind of code replied to ('approve' for a request or
// reminder code, 'undo' for an FYI code, 'unknown' when the code was not read yet).
const REPLY_BY_KIND = {
  expired: {
    approve: 'The code in your reply has expired (that email could not be delivered properly), so nothing was changed. If the change is still waiting, a reminder with a fresh code will come within a few days. Once a change has waited too long, reminders stop: ask the admin.',
    undo: 'The code in your reply has expired (that email could not be delivered properly), so nothing was changed. While the undo window is open, a new email with a fresh code comes with the next daily check.',
  },
  error: {
    approve: 'Your answer was received, but something went wrong while handling it, so it may not have been used. An admin can see the details in the workflow log. If the change is still waiting, the next reminder brings a fresh code. Once a change has waited too long, reminders stop: ask the admin.',
    undo: 'Your answer was received, but something went wrong while handling it, so the change may not have been undone. An admin can see the details in the workflow log and can undo the change by hand.',
    unknown: 'Your answer was received, but something went wrong while handling it, so it may not have been used. An admin can see the details in the workflow log. Check the issue on GitHub, or ask the admin, to see where the change stands.',
  },
};

/** The reply text for a refusal reason and the kind of code it was about (request, nudge or fyi). */
export function replyText(reason, kind) {
  const k = kind === 'fyi' ? 'undo' : kind === 'request' || kind === 'nudge' ? 'approve' : 'unknown';
  const byKind = REPLY_BY_KIND[reason];
  if (byKind) return byKind[k] ?? byKind.approve;
  return REPLY[reason] ?? REPLY_BY_KIND.error[k];
}

/** The kind (request, nudge or fyi) of a code recorded on the issue, dead or alive, or null. */
function sentKindOf(comments, bot, sha) {
  for (const [kind, name] of Object.entries(EMAIL_MARKERS)) {
    if (readMarkers(comments, name, bot).some((m) => m.fields.sha256 === sha)) return kind;
  }
  return null;
}

/** A GitHub error that may pass (not "no such issue"): the message is left for the next run. */
export class RetryLater extends Error {}

/**
 * True when a gh error says the issue does not exist: the GraphQL wording ("Could not resolve to
 * an issue or pull request with the number of 99") or the REST 404 form gh prints ("HTTP 404:
 * Not Found (...)" or "Not Found (HTTP 404)"). Anything else ("command not found", a network
 * error) may pass, so the message is tried again later.
 */
export const issueMissing = (message) => /could not resolve to an issue\b|\bHTTP 404\b/i.test(String(message ?? ''));

/**
 * Check one message and act on it. Returns { status, issue?, answer?, result?, replyTo?, reason? }:
 * status 'acted' (the handler ran; result is its status) or 'refused' (reason says why).
 * `replyTo` is set only when a reply may be sent: From and Sender are the same configured
 * champion, the sender checks passed, the message is not automatic, and it carried a code.
 * Throws RetryLater when GitHub could not be read (the caller leaves the message unread).
 */
export function decide(root, msg, { settings, env, push, remote, now, today, guard }, seen = {}) {
  const from = addr(msg.from);
  const sender = addr(msg.sender) || from; // Graph fills sender; without it From is the sender
  const known = from && from === sender && !isAutomatic(msg.internetMessageHeaders) ? championOf(settings, from) : null;
  const refuse = (reason, extra = {}) => ({ status: 'refused', reason, ...extra, ...(known ? { replyTo: from } : {}) });

  // No reply at all for these three: no sender, a sender the receiving server says is forged,
  // or no code (any email to the mailbox would otherwise get an answer).
  if (!from) return { status: 'refused', reason: 'no-sender' };
  if (authFailed(msg.internetMessageHeaders)) return { status: 'refused', reason: 'auth-failed' };
  const tag = parseSubject(msg.subject);
  if (!tag) return { status: 'refused', reason: 'no-code' };
  // Not any department's champion: filed without asking GitHub (and with no reply).
  if (!championOf(settings, from)) return { status: 'refused', reason: 'not-champion' };

  const view = () => {
    try { return viewIssue(root, env, tag.issue); } catch (e) {
      if (issueMissing(e?.message)) return null;
      throw new RetryLater('GitHub could not be read');
    }
  };
  let issue = view();
  if (!issue) return refuse('unknown-code');
  const bot = settings.approvals.botLogin;
  const sha = hashCode(tag.code);
  const sent = sentCodes(issue.comments, bot).find((c) => c.sha256 === sha);
  if (!sent) {
    const dead = readMarkers(issue.comments, EMAIL_FAILED_MARKER, bot).some((m) => m.fields.sha256 === sha);
    const kind = dead ? sentKindOf(issue.comments, bot, sha) : null;
    return refuse(dead ? 'expired' : 'unknown-code', { issue: tag.issue, ...(kind ? { kind } : {}) });
  }
  seen.kind = sent.kind;
  if (readMarkers(issue.comments, USED_MARKER, bot).some((m) => m.fields.sha256 === sha)) return refuse('used', { issue: tag.issue, kind: sent.kind });

  const to = String(sent.to).trim().toLowerCase();
  if (from !== to || sender !== to) return refuse('wrong-sender', { issue: tag.issue });
  const meta = parseIssueBody(issue.body);
  const champion = settings.departments.find((d) => d?.name === meta?.department)?.champion;
  if (typeof champion?.email !== 'string' || champion.email.toLowerCase() !== from) return refuse('not-champion', { issue: tag.issue });

  const answer = firstWord(msg.body);
  if (!ANSWERS[sent.kind].includes(answer)) return refuse(sent.kind === 'fyi' ? 'bad-answer-undo' : 'bad-answer-approve', { issue: tag.issue });

  const undo = answer === 'UNDO';
  const waiting = (i) => (undo
    ? (i.labels.includes('fyi') || i.labels.includes(WINDOW_LABEL)) && !readMarkers(i.comments, 'reverted', bot).length
    : i.open && i.labels.includes('pending-approval'));
  if (!waiting(issue)) return refuse('not-waiting', { issue: tag.issue });
  // Read the issue again right before acting: a label workflow run (or another reader run) may
  // have decided it in the meantime. The handlers check again under their own rules.
  issue = view();
  if (!issue || !waiting(issue) || readMarkers(issue.comments, USED_MARKER, bot).some((m) => m.fields.sha256 === sha)) return refuse('not-waiting', { issue: tag.issue });

  // Single use: the code is spent before acting, so a crash part way can never let it act twice.
  comment(root, env, tag.issue, `${marker(USED_MARKER, { sha256: sha, answer: answer.toLowerCase(), at: isoNoMs(now) })}\nThe department champion answered ${answer} by email.`);
  const trust = emailTrust(champion);
  const common = { issue: tag.issue, push, remote, env, now, today, guard, trust };
  const result = undo
    ? handleUndo(root, common).status
    : handleApproval(root, { ...common, label: answer === 'APPROVE' ? 'approved' : 'rejected' }).status;
  const ok = ['applied', 'rejected', 'skipped', 'undone', 'already-undone'].includes(result);
  return {
    status: 'acted', issue: tag.issue, answer, result, kind: sent.kind,
    ...(ok ? {} : { reason: result === 'window-closed' ? 'window-closed' : 'not-done', ...(known ? { replyTo: from } : {}) }),
  };
}

// ---- the mailbox (Graph). Each call is one small function so a Graph detail is easy to fix.

/**
 * A mailbox reader for the shared mailbox. Reads and marking read are retried on 429, 503 and
 * 504 (safe to repeat); the move only on 429 (see move). Errors carry the HTTP status only.
 */
export function createMailbox({ mailbox, creds, fetch = globalThis.fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const ctx = { fetch, sleep };
  const base = `${GRAPH}/users/${encodeURIComponent(mailbox)}`;
  let token = null;
  const call = async (what, method, url, body, headers = {}, extra = {}) => {
    token ??= await getToken(ctx, creds, { showCode: false });
    return graphCall(ctx, what, method, url, {
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined, showCode: false, timeoutMs: 30000, ...extra,
    });
  };

  /** Unread Inbox messages, oldest first, at most 50. */
  async function unread() {
    // Graph wants a property in $orderby to appear in $filter too (in the same order), so the
    // filter starts with an always-true receivedDateTime test (verify in docs/EMAIL.md).
    const q = new URLSearchParams({
      $filter: 'receivedDateTime ge 1900-01-01T00:00:00Z and isRead eq false',
      $orderby: 'receivedDateTime asc',
      $top: String(MAX_MESSAGES),
      $select: 'id,subject,from,sender,body,internetMessageHeaders,receivedDateTime',
    });
    const { json } = await call('Reading the mailbox', 'GET', `${base}/mailFolders/inbox/messages?${q.toString().replace(/\+/g, '%20')}`, null, { Prefer: 'outlook.body-content-type="text"' });
    return Array.isArray(json?.value) ? json.value.slice(0, MAX_MESSAGES) : [];
  }

  let folderId = null;
  /** The id of the "team-brain processed" folder under the mailbox root, created when missing. */
  async function processedFolder() {
    if (folderId) return folderId;
    const q = new URLSearchParams({ $filter: `displayName eq '${PROCESSED_FOLDER}'`, $select: 'id,displayName' });
    const { json } = await call('Finding the processed folder', 'GET', `${base}/mailFolders?${q.toString().replace(/\+/g, '%20')}`);
    const hit = Array.isArray(json?.value) ? json.value.find((f) => f?.displayName === PROCESSED_FOLDER) : null;
    if (hit?.id) return (folderId = hit.id);
    const made = await call('Creating the processed folder', 'POST', `${base}/mailFolders`, { displayName: PROCESSED_FOLDER, isHidden: false });
    if (typeof made.json?.id !== 'string') throw new Error('Creating the processed folder gave no folder id');
    return (folderId = made.json.id);
  }

  const msgUrl = (id) => `${base}/messages/${encodeURIComponent(id)}`;
  /** Mark a message read (it then never comes back in unread()). */
  const markRead = (id) => call('Marking a message read', 'PATCH', msgUrl(id), { isRead: true });
  /**
   * Move a message to the processed folder (the move gives it a new id). Retried on 429 only:
   * after a 503 or 504 the move may already have happened, and a second move of the old id
   * would fail. A message that stays in the Inbox is already marked read, so nothing is lost.
   */
  const move = async (id) => call('Moving a message', 'POST', `${msgUrl(id)}/move`, { destinationId: await processedFolder() }, {}, { retry: [429] });

  return { unread, processedFolder, markRead, move };
}

// ---- the run

/**
 * Read and act on the replies. Returns { mode, handled: [{ id, status, issue?, answer?, result?, reason? }] }.
 * mode is 'teams' (nothing done), 'not-ready' (email mode but mailbox or secrets missing) or 'email'.
 */
export async function readReplies(root, { push = false, remote = 'origin', env = process.env, now = new Date(), today, guard, fetch, sleep, log = (l) => process.stdout.write(`${l}\n`) } = {}) {
  const settings = loadSettings(root);
  if (settings.notices.channel !== 'email') { log('notices.channel is not email, so there is no mailbox to read.'); return { mode: 'teams', handled: [] }; }
  const problem = mailProblem(settings, env, 'the reply check');
  if (problem) { log(problem.replace('was not sent', 'did not run')); return { mode: 'not-ready', handled: [] }; }
  today ??= resolveToday(undefined, settings.timezone, now);
  const creds = mailCreds(env);
  const box = createMailbox({ mailbox: settings.notices.mailbox, creds, fetch, sleep });
  const mailer = createMailer({ mailbox: settings.notices.mailbox, creds, fetch, sleep });
  const handled = [];
  for (const msg of await box.unread()) {
    if (typeof msg?.id !== 'string' || !msg.id) continue;
    let r;
    const seen = {};
    try {
      r = decide(root, msg, { settings, env, push, remote, now, today, guard }, seen);
    } catch (e) {
      const received = Date.parse(msg.receivedDateTime ?? '');
      const fresh = Number.isFinite(received) && now.getTime() - received < RETRY_HOURS * 3600000;
      if (e instanceof RetryLater && fresh) {
        // Nothing was decided or spent: leave the message unread for the next run.
        log('::warning::GitHub could not be read for a reply; it stays unread and is tried again next run.');
        handled.push({ id: msg.id, status: 'retry' });
        continue;
      }
      // Anything else, or a message that has been retried for a day: filed as an error.
      const from = addr(msg.from);
      const known = from && from === (addr(msg.sender) || from) && !authFailed(msg.internetMessageHeaders) && !isAutomatic(msg.internetMessageHeaders) ? championOf(settings, from) : null;
      r = { status: 'error', reason: 'error', ...(seen.kind ? { kind: seen.kind } : {}), ...(known ? { replyTo: from } : {}) };
      log(`::warning::A reply could not be handled: ${safeMessage(e)}`);
    }
    // Mark read first, and reply only once that worked: a message that cannot be marked read
    // comes back next run, and must not get a second reply then (or one every 15 minutes).
    let markedRead = false;
    try { await box.markRead(msg.id); markedRead = true; } catch (e) { log(`::warning::A message could not be marked read: ${safeMessage(e)}`); }
    if (markedRead) {
      try { await box.move(msg.id); } catch (e) { log(`::warning::A message could not be moved to "${PROCESSED_FOLDER}": ${safeMessage(e)}`); }
    }
    if (r.replyTo && markedRead) {
      const n = r.issue ? ` (issue #${r.issue})` : '';
      try {
        await mailer.sendMail({ to: r.replyTo, subject: `[team-brain] About your reply${n}`, text: `${replyText(r.reason, r.kind)}\n\nThis is an automatic message from team-brain.` });
      } catch (e) { log(`::warning::A reply to the champion could not be sent: ${safeMessage(e)}`); }
    }
    const { replyTo, kind, ...entry } = r;
    handled.push({ id: msg.id, ...entry });
    log(`${r.status}${r.issue ? ` #${r.issue}` : ''}${r.answer ? ` ${r.answer}` : ''}${r.result ? ` -> ${r.result}` : ''}${r.reason ? ` (${r.reason})` : ''}`);
  }
  return { mode: 'email', handled };
}

async function main(argv) {
  const { flags } = parseArgs(argv, ['remote', 'today', 'now']);
  const res = await readReplies('.', {
    push: flags.push === true, remote: typeof flags.remote === 'string' ? flags.remote : 'origin',
    now: typeof flags.now === 'string' ? new Date(flags.now) : new Date(),
    today: typeof flags.today === 'string' ? flags.today : undefined,
  });
  process.stdout.write(`${JSON.stringify({ mode: res.mode, handled: res.handled.length })}\n`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { process.stderr.write(`${safeMessage(e)}\n`); process.exitCode = 2; });
}
