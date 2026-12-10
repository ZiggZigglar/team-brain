// Company config: schema, defaults, validator and loader for
// `.team-brain/config.json` in the company repo. Zero dependencies.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { isIsoDate, isValidTimezone } from './dates.mjs';

export const CONFIG_PATH = '.team-brain/config.json';
export const AUTH_MODES = ['anthropic-api-key', 'claude-oauth-token', 'bedrock', 'vertex', 'foundry'];

export const DEFAULT_THRESHOLDS = Object.freeze({
  staleDays: 90,
  archiveStruckDays: 30,
  shrinkPercent: 10,
  newDepartmentReviewDays: 30,
  undoWindowDays: 7,
  approvalTimeoutDays: 28,
  pendingFlagDays: 3,
  nudgeEveryDays: 7,
});

export const DEFAULT_EDITOR = Object.freeze({ model: 'claude-sonnet-5-5', maxTurns: 30 });

// How notices and approvals reach people: 'teams' (Teams cards and Power Automate) or
// 'email' (Microsoft Graph, sent from one shared mailbox; see docs/EMAIL.md).
export const NOTICE_CHANNELS = ['teams', 'email'];
export const DEFAULT_NOTICES = Object.freeze({ channel: 'teams', mailbox: '' });

export const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// GitHub logins: letters, digits and single dashes, up to 39 characters.
export const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
export const DEFAULT_BOT_LOGIN = 'github-actions';
export const BOT_LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\[bot\])?$/;
const DEPT_NAME = /^[a-z0-9][a-z0-9-]*$/;
// Folder names the tools use for something else: `company/` holds company-wide notes,
// `archive/` holds struck lines (and is hidden from MCP search) and `log/` holds approval logs.
export const RESERVED_DEPARTMENTS = ['company', 'archive', 'log'];
const RESERVED_WHY = {
  company: 'company-wide notes live in company/',
  archive: 'archive/ folders hold struck lines and are hidden from search',
  log: 'log/ folders hold approval logs',
};

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStr = (v) => typeof v === 'string' && v.trim() !== '';

/** Fill in defaults. Returns a new object; the input is not changed. */
export function applyDefaults(raw) {
  const r = isObj(raw) ? raw : {};
  return {
    ...r,
    timezone: r.timezone ?? 'UTC',
    departments: r.departments ?? [],
    editor: { ...DEFAULT_EDITOR, ...(isObj(r.editor) ? r.editor : {}) },
    access: r.access ?? {},
    allowContactEmails: r.allowContactEmails ?? false,
    thresholds: { ...DEFAULT_THRESHOLDS, ...(isObj(r.thresholds) ? r.thresholds : {}) },
    notices: r.notices === undefined || isObj(r.notices) ? { ...DEFAULT_NOTICES, ...r.notices } : r.notices,
    approvals: r.approvals === undefined || isObj(r.approvals) ? { serviceAccount: '', admins: [], botLogin: DEFAULT_BOT_LOGIN, ...r.approvals } : r.approvals,
  };
}

const KNOWN = {
  top: ['company', 'timezone', 'admin', 'auth', 'departments', 'editor', 'access', 'allowContactEmails', 'sharepoint', 'approvals', 'thresholds', 'notices'],
  person: ['name', 'email'],
  department: ['name', 'title', 'champion', 'addedOn'],
  editor: ['model', 'maxTurns'],
  sharepoint: ['enabled', 'siteId', 'driveId', 'privateSite'],
  approvals: ['serviceAccount', 'admins', 'botLogin'],
  notices: Object.keys(DEFAULT_NOTICES),
  thresholds: Object.keys(DEFAULT_THRESHOLDS),
};

/** Report keys that are not in the known list, so a typo is not silently ignored. */
function checkKeys(obj, known, path, errors) {
  if (!isObj(obj)) return;
  for (const k of Object.keys(obj)) if (!known.includes(k)) errors.push(`unknown field ${path ? `${path}.` : ''}${k}`);
}

function checkPerson(p, path, errors) {
  if (!isObj(p)) {
    errors.push(`${path} must be an object with name and email`);
    return;
  }
  checkKeys(p, KNOWN.person, path, errors);
  if (!isStr(p.name)) errors.push(`${path}.name is required`);
  if (!isStr(p.email) || !EMAIL.test(p.email)) errors.push(`${path}.email must be a valid email address`);
}

/**
 * Validate a config (with defaults applied). Returns a list of readable errors.
 * `extraKeys` lists top-level keys that are allowed besides the company fields (setup answers).
 */
export function validateConfig(c, { extraKeys = [] } = {}) {
  const errors = [];
  if (!isObj(c)) return ['config must be a JSON object'];
  checkKeys(c, [...KNOWN.top, ...extraKeys], '', errors);
  checkKeys(c.editor, KNOWN.editor, 'editor', errors);
  checkKeys(c.sharepoint, KNOWN.sharepoint, 'sharepoint', errors);
  checkKeys(c.approvals, KNOWN.approvals, 'approvals', errors);
  checkKeys(c.thresholds, KNOWN.thresholds, 'thresholds', errors);
  checkKeys(c.notices, KNOWN.notices, 'notices', errors);

  if (!isStr(c.company)) errors.push('company is required (the company name)');
  if (!isValidTimezone(c.timezone)) errors.push(`timezone must be an IANA timezone like "America/Chicago" (got ${JSON.stringify(c.timezone)})`);
  checkPerson(c.admin, 'admin', errors);

  if (!AUTH_MODES.includes(c.auth)) errors.push(`auth must be one of ${AUTH_MODES.join(', ')} (got ${JSON.stringify(c.auth)})`);

  if (!Array.isArray(c.departments)) {
    errors.push('departments must be a list');
  } else {
    const seen = new Set();
    c.departments.forEach((d, i) => {
      const p = `departments[${i}]`;
      if (!isObj(d)) { errors.push(`${p} must be an object`); return; }
      checkKeys(d, KNOWN.department, p, errors);
      if (!isStr(d.name) || !DEPT_NAME.test(d.name)) {
        errors.push(`${p}.name must be lowercase letters, digits and dashes (got ${JSON.stringify(d.name)})`);
      } else if (RESERVED_DEPARTMENTS.includes(d.name)) {
        errors.push(`${p}.name "${d.name}" is reserved (${RESERVED_WHY[d.name]})`);
      } else if (seen.has(d.name)) {
        errors.push(`${p}.name "${d.name}" is a duplicate`);
      } else {
        seen.add(d.name);
      }
      if (!isStr(d.title)) errors.push(`${p}.title is required`);
      checkPerson(d.champion, `${p}.champion`, errors);
      if (!isIsoDate(d.addedOn)) errors.push(`${p}.addedOn must be a date like 2026-12-01 (got ${JSON.stringify(d.addedOn)})`);
    });
  }

  if (!isObj(c.editor)) {
    errors.push('editor must be an object');
  } else {
    if (!isStr(c.editor.model)) errors.push('editor.model must be a model name');
    if (!Number.isInteger(c.editor.maxTurns) || c.editor.maxTurns < 1) errors.push('editor.maxTurns must be a whole number of 1 or more');
  }

  if (!isObj(c.access)) {
    errors.push('access must be a map of group id to a list of departments');
  } else {
    const names = new Set(Array.isArray(c.departments) ? c.departments.filter(isObj).map((d) => d.name) : []);
    for (const [group, depts] of Object.entries(c.access)) {
      if (!Array.isArray(depts) || !depts.every(isStr)) {
        errors.push(`access["${group}"] must be a list of department names`);
        continue;
      }
      for (const d of depts) if (!names.has(d)) errors.push(`access["${group}"] names unknown department "${d}"`);
    }
  }

  if (typeof c.allowContactEmails !== 'boolean') errors.push('allowContactEmails must be true or false');

  if (c.sharepoint !== undefined) {
    if (!isObj(c.sharepoint)) {
      errors.push('sharepoint must be an object');
    } else {
      if (typeof c.sharepoint.enabled !== 'boolean') errors.push('sharepoint.enabled must be true or false');
      if (c.sharepoint.privateSite !== undefined && typeof c.sharepoint.privateSite !== 'boolean') errors.push('sharepoint.privateSite must be true or false');
      if (c.sharepoint.enabled === true) {
        if (!isStr(c.sharepoint.siteId)) errors.push('sharepoint.siteId is required when sharepoint is enabled');
        if (!isStr(c.sharepoint.driveId)) errors.push('sharepoint.driveId is required when sharepoint is enabled');
      }
    }
  }

  if (!isObj(c.approvals)) {
    errors.push('approvals must be an object');
  } else {
    const { serviceAccount, admins, botLogin } = c.approvals;
    if (typeof botLogin !== 'string' || !BOT_LOGIN.test(botLogin)) errors.push('approvals.botLogin must be the login that posts the workflow comments (default github-actions)');
    if (typeof serviceAccount !== 'string' || (serviceAccount !== '' && !LOGIN.test(serviceAccount))) {
      errors.push('approvals.serviceAccount must be a GitHub login (or empty until the approval flow is set up)');
    }
    if (!Array.isArray(admins)) errors.push('approvals.admins must be a list of GitHub logins');
    else admins.forEach((a, i) => { if (typeof a !== 'string' || !LOGIN.test(a)) errors.push(`approvals.admins[${i}] must be a GitHub login`); });
  }

  if (!isObj(c.notices)) {
    errors.push('notices must be an object');
  } else {
    const { channel, mailbox } = c.notices;
    if (!NOTICE_CHANNELS.includes(channel)) errors.push(`notices.channel must be one of ${NOTICE_CHANNELS.join(', ')} (got ${JSON.stringify(channel)})`);
    if (typeof mailbox !== 'string') errors.push('notices.mailbox must be text (the shared mailbox address)');
    else if (channel === 'email' && !EMAIL.test(mailbox)) errors.push('notices.mailbox must be a valid email address (the shared mailbox) when notices.channel is email');
    else if (mailbox !== '' && !EMAIL.test(mailbox)) errors.push('notices.mailbox must be a valid email address or empty');
  }

  if (!isObj(c.thresholds)) {
    errors.push('thresholds must be an object');
  } else {
    for (const k of Object.keys(DEFAULT_THRESHOLDS)) {
      const v = c.thresholds[k];
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) errors.push(`thresholds.${k} must be a number above 0`);
    }
  }

  return errors;
}

/** Defaults + validation; throws one error that lists every problem. */
export function parseConfig(raw, label = 'config') {
  const config = applyDefaults(raw);
  const errors = validateConfig(config);
  if (errors.length) {
    throw new Error(`Invalid ${label}:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
  }
  return config;
}

/** Load `.team-brain/config.json` from a company repo root. */
export function loadConfig(repoRoot = '.') {
  const file = join(repoRoot, CONFIG_PATH);
  if (!existsSync(file)) throw new Error(`Config file not found: ${file}`);
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${e.message}`);
  }
  return parseConfig(raw, CONFIG_PATH);
}
