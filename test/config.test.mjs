import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyDefaults, validateConfig, loadConfig, DEFAULT_THRESHOLDS, AUTH_MODES,
} from '../template/tools/lib/config.mjs';

const minimal = {
  company: 'Bluebird Freight Co.',
  admin: { name: 'Jane Doe', email: 'jane@example.com' },
  auth: 'anthropic-api-key',
};

test('defaults are filled in', () => {
  const c = applyDefaults(minimal);
  assert.equal(c.timezone, 'UTC');
  assert.deepEqual(c.departments, []);
  assert.equal(c.editor.model, 'claude-sonnet-5-5');
  assert.equal(c.editor.maxTurns, 30);
  assert.deepEqual(c.access, {});
  assert.equal(c.allowContactEmails, false);
  assert.deepEqual(c.thresholds, DEFAULT_THRESHOLDS);
  assert.equal(c.thresholds.staleDays, 90);
  assert.equal(c.thresholds.archiveStruckDays, 30);
  assert.equal(c.thresholds.shrinkPercent, 10);
  assert.equal(c.thresholds.newDepartmentReviewDays, 30);
  assert.equal(c.thresholds.undoWindowDays, 7);
  assert.equal(c.thresholds.approvalTimeoutDays, 28);
  assert.equal(c.thresholds.pendingFlagDays, 3);
});

test('partial overrides keep other defaults and do not mutate input', () => {
  const input = { ...minimal, editor: { maxTurns: 10 }, thresholds: { staleDays: 60 } };
  const c = applyDefaults(input);
  assert.equal(c.editor.maxTurns, 10);
  assert.equal(c.editor.model, 'claude-sonnet-5-5');
  assert.equal(c.thresholds.staleDays, 60);
  assert.equal(c.thresholds.undoWindowDays, 7);
  assert.equal(input.editor.model, undefined);
});

test('valid config has no errors', () => {
  const c = applyDefaults({
    ...minimal,
    timezone: 'America/Chicago',
    departments: [{ name: 'sales', title: 'Sales', champion: { name: 'Sam Lee', email: 'sam@example.com' }, addedOn: '2026-12-01' }],
    access: { 'group-1': ['sales'] },
    sharepoint: { enabled: true, siteId: 's', driveId: 'd' },
  });
  assert.deepEqual(validateConfig(c), []);
});

test('all auth modes are accepted', () => {
  for (const auth of AUTH_MODES) {
    assert.deepEqual(validateConfig(applyDefaults({ ...minimal, auth })), []);
  }
});

test('validation lists readable errors', () => {
  const errors = validateConfig(applyDefaults({
    company: '',
    timezone: 'Mars/Base',
    admin: { name: 'X' },
    auth: 'password',
    departments: [
      { name: 'Sales Dept', title: 'Sales', champion: { name: 'A' }, addedOn: '12/01/2026' },
      { name: 'ops', title: 'Ops', champion: { name: 'B', email: 'b@example.com' }, addedOn: '2026-12-01' },
      { name: 'ops', title: 'Ops 2', champion: { name: 'C', email: 'c@example.com' }, addedOn: '2026-12-01' },
    ],
    access: { g: ['nowhere'] },
    editor: { maxTurns: 0 },
    allowContactEmails: 'yes',
  }));
  const text = errors.join('\n');
  for (const needle of ['company', 'timezone', 'admin.email', 'auth', 'departments[0].name',
    'departments[0].champion.email', 'departments[0].addedOn', 'duplicate', 'access', 'editor.maxTurns', 'allowContactEmails']) {
    assert.ok(text.includes(needle), `missing error about ${needle}:\n${text}`);
  }
});

test('non-object config is an error', () => {
  assert.ok(validateConfig(null).length > 0);
  assert.ok(validateConfig([]).length > 0);
});

test('loadConfig reads defaults from .team-brain/config.json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-'));
  mkdirSync(join(dir, '.team-brain'));
  writeFileSync(join(dir, '.team-brain', 'config.json'), JSON.stringify(minimal));
  const c = loadConfig(dir);
  assert.equal(c.company, 'Bluebird Freight Co.');
  assert.equal(c.timezone, 'UTC');
});

test('loadConfig throws one error listing every problem', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-'));
  mkdirSync(join(dir, '.team-brain'));
  writeFileSync(join(dir, '.team-brain', 'config.json'), JSON.stringify({ auth: 'nope' }));
  assert.throws(() => loadConfig(dir), (e) => {
    assert.match(e.message, /company/);
    assert.match(e.message, /admin/);
    assert.match(e.message, /auth/);
    return true;
  });
});

test('loadConfig reports missing and unparseable files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tb-'));
  assert.throws(() => loadConfig(dir), /config\.json/);
  mkdirSync(join(dir, '.team-brain'));
  writeFileSync(join(dir, '.team-brain', 'config.json'), '{ not json');
  assert.throws(() => loadConfig(dir), /not valid JSON/);
});

test('approvals default to no service account and no extra admins', () => {
  const c = applyDefaults(minimal);
  assert.deepEqual(c.approvals, { serviceAccount: '', admins: [], botLogin: 'github-actions' });
  assert.deepEqual(validateConfig(c), []);
});

test('approvals: valid logins pass, odd ones are named in the error', () => {
  const ok = applyDefaults({ ...minimal, approvals: { serviceAccount: 'bluebird-flow', admins: ['jane-doe'] } });
  assert.deepEqual(validateConfig(ok), []);
  assert.equal(ok.approvals.serviceAccount, 'bluebird-flow');
  const bad = applyDefaults({ ...minimal, approvals: { serviceAccount: 'not a login', admins: ['ok-one', 'bad/one'] } });
  const errors = validateConfig(bad);
  assert.ok(errors.some((e) => e.includes('approvals.serviceAccount')));
  assert.ok(errors.some((e) => e.includes('approvals.admins[1]')));
  assert.ok(validateConfig(applyDefaults({ ...minimal, approvals: 'x' })).some((e) => e.includes('approvals must be an object')));
});

test('approvals.botLogin can be overridden (GitHub App token) and is validated', () => {
  assert.deepEqual(validateConfig(applyDefaults({ ...minimal, approvals: { botLogin: 'my-app[bot]' } })), []);
  assert.ok(validateConfig(applyDefaults({ ...minimal, approvals: { botLogin: 'not a login' } })).some((e) => e.includes('approvals.botLogin')));
});

test('sharepoint.privateSite must be true or false when given', () => {
  const base = { ...minimal, sharepoint: { enabled: true, siteId: 's', driveId: 'd' } };
  assert.deepEqual(validateConfig(applyDefaults({ ...base, sharepoint: { ...base.sharepoint, privateSite: true } })), []);
  assert.deepEqual(validateConfig(applyDefaults({ ...base, sharepoint: { ...base.sharepoint, privateSite: false } })), []);
  const bad = validateConfig(applyDefaults({ ...base, sharepoint: { ...base.sharepoint, privateSite: 'yes' } }));
  assert.ok(bad.some((e) => /sharepoint\.privateSite must be true or false/.test(e)));
});

test('a department may not be named company (the folder name is reserved for company notes)', () => {
  const c = applyDefaults({
    ...minimal,
    departments: [{ name: 'company', title: 'Company', champion: { name: 'Sam Lee', email: 'sam@example.com' }, addedOn: '2026-12-01' }],
  });
  assert.ok(validateConfig(c).some((e) => /"company" is reserved/.test(e)));
});

test('unknown fields are reported with their path', () => {
  const c = applyDefaults({
    ...minimal, timezoen: 'UTC', editor: { modle: 'x' }, thresholds: { staleDay: 5 },
    approvals: { admin: [] }, sharepoint: { enabled: false, siteid: 'a' },
    admin: { name: 'Jane Doe', email: 'jane@example.com', phone: '1' },
    departments: [{ name: 'sales', title: 'Sales', addedOn: '2026-01-01', champion: { name: 'A', email: 'a@b.co', nick: 'x' }, colour: 'red' }],
  });
  const errors = validateConfig(c);
  for (const p of ['timezoen', 'editor.modle', 'thresholds.staleDay', 'approvals.admin', 'sharepoint.siteid', 'admin.phone', 'departments[0].colour', 'departments[0].champion.nick']) {
    assert.ok(errors.includes(`unknown field ${p}`), `missing: unknown field ${p}\n${errors.join('\n')}`);
  }
});

test('extra keys are allowed only when the caller lists them', () => {
  const c = applyDefaults({ ...minimal, org: 'acme' });
  assert.ok(validateConfig(c).includes('unknown field org'));
  assert.deepEqual(validateConfig(c, { extraKeys: ['org'] }), []);
});

test('the answers file accepts setup-only fields and rejects typos', async () => {
  const { writeAnswers } = await import('../lib/config.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'tb-ans-'));
  const ok = { ...minimal, org: 'acme', mainRepo: 'brain', inboxRepo: 'inbox', workdir: './b', inboxWorkdir: './i', authSettings: {}, teamsWebhook: false };
  writeAnswers(join(dir, 'a.json'), ok);
  assert.throws(() => writeAnswers(join(dir, 'b.json'), { ...ok, mainRepos: 'x' }), /unknown field mainRepos/);
});

test('archive and log are reserved department names (the tools use those folder names)', () => {
  for (const name of ['archive', 'log']) {
    const c = applyDefaults({
      ...minimal,
      departments: [{ name, title: 'X', champion: { name: 'Sam Lee', email: 'sam@example.com' }, addedOn: '2026-12-01' }],
    });
    assert.ok(validateConfig(c).some((e) => new RegExp(`"${name}" is reserved`).test(e)), name);
  }
});
