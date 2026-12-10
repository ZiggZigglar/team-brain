// Tolerant settings for the no-AI tools: thresholds and timezone from the company
// config when one exists, else the defaults. Never throws on a missing or odd config.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_PATH, DEFAULT_THRESHOLDS, LOGIN, BOT_LOGIN, DEFAULT_BOT_LOGIN, EMAIL } from './config.mjs';
import { isValidTimezone, isIsoDate, todayIn } from './dates.mjs';

export function loadSettings(repoRoot = '.') {
  let raw = {};
  const file = join(repoRoot, CONFIG_PATH);
  if (existsSync(file)) {
    try { raw = JSON.parse(readFileSync(file, 'utf8')) ?? {}; } catch { raw = {}; }
  }
  const t = raw && typeof raw.thresholds === 'object' && raw.thresholds ? raw.thresholds : {};
  const thresholds = { ...DEFAULT_THRESHOLDS };
  for (const k of Object.keys(DEFAULT_THRESHOLDS)) {
    if (typeof t[k] === 'number' && Number.isFinite(t[k]) && t[k] > 0) thresholds[k] = t[k];
  }
  const timezone = isValidTimezone(raw.timezone) ? raw.timezone : 'UTC';
  const departments = Array.isArray(raw.departments) ? raw.departments : [];
  const allowContactEmails = raw.allowContactEmails === true;
  const a = raw && typeof raw.approvals === 'object' && raw.approvals ? raw.approvals : {};
  const approvals = {
    serviceAccount: typeof a.serviceAccount === 'string' && LOGIN.test(a.serviceAccount) ? a.serviceAccount : '',
    botLogin: typeof a.botLogin === 'string' && BOT_LOGIN.test(a.botLogin) ? a.botLogin : DEFAULT_BOT_LOGIN,
    admins: Array.isArray(a.admins) ? a.admins.filter((x) => typeof x === 'string' && LOGIN.test(x)) : [],
  };
  // Email mode stays email mode even with a bad mailbox: mailbox is then '' and the tools warn and
  // send nothing (never quietly switching to Teams). Any other channel value means Teams.
  const n = raw && typeof raw.notices === 'object' && raw.notices ? raw.notices : {};
  const mailbox = typeof n.mailbox === 'string' && EMAIL.test(n.mailbox) ? n.mailbox : '';
  const notices = { channel: n.channel === 'email' ? 'email' : 'teams', mailbox };
  const admin = raw && typeof raw.admin === 'object' && raw.admin ? raw.admin : {};
  const adminEmail = typeof admin.email === 'string' && EMAIL.test(admin.email) ? admin.email : '';
  return { thresholds, timezone, departments, allowContactEmails, approvals, notices, adminEmail };
}

/** Today for a CLI run: `--today` flag if valid, else the company's timezone. */
export function resolveToday(flag, timezone, now = new Date()) {
  if (flag !== undefined) {
    if (!isIsoDate(flag)) throw new Error(`--today must be a date like 2026-12-10 (got ${flag})`);
    return flag;
  }
  return todayIn(timezone, now);
}

/** Tiny argv parser: positionals plus --flag and --flag value pairs. */
export function parseArgs(argv, valueFlags = []) {
  const positional = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      flags[k] = valueFlags.includes(k) ? argv[++i] : true;
    } else positional.push(a);
  }
  return { positional, flags };
}
