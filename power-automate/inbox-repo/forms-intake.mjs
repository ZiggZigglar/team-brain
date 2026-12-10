#!/usr/bin/env node
// Runs inside the PRIVATE INBOX repo (not the main repo) when the Power Automate flow sends
// a `forms-intake` repository_dispatch event. It turns the payload into one inbox file with
// door `Forms`. The payload is untrusted, so every field is checked here; nothing runs the
// secret scanner at this door. The nightly pre-scan in the main repo does that before the
// editor reads anything. Zero dependencies.
//
// Reads the payload from environment variables (never pasted into a script):
//   P_DEPARTMENT P_AUTHOR P_EMAIL P_BODY P_RESPONSE_ID P_SUBMITTED_AT
// Usage (in the inbox repo checkout): node forms-intake.mjs   -> prints the path it wrote.
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const EMAIL = /^[^\s@,;<>()"']+@[^\s@,;<>()"']+\.[A-Za-z]{2,}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const MAX_BODY = 4000;

const oneLine = (field, v, max = 120) => {
  if (typeof v !== 'string' || v.trim() === '' || /[\r\n]/.test(v) || v.length > max) throw new Error(`Forms payload field "${field}" is not valid`);
  return v.trim();
};

/** @returns {{ path: string, text: string }} */
export function buildItem(p, now = new Date()) {
  const department = oneLine('department', p.department, 64);
  if (!SAFE_NAME.test(department)) throw new Error('Forms payload field "department" is not valid');
  const author = oneLine('author', p.author);
  const email = oneLine('email', p.email);
  if (!EMAIL.test(email)) throw new Error('Forms payload field "email" is not valid');
  const responseId = oneLine('responseId', String(p.responseId ?? ''), 20);
  if (!/^\d{1,18}$/.test(responseId)) throw new Error('Forms payload field "responseId" is not valid');
  if (typeof p.body !== 'string' || p.body.trim() === '' || p.body.length > MAX_BODY) throw new Error('Forms payload field "body" is not valid');
  let createdAt = now.toISOString();
  if (p.submittedAt !== undefined && p.submittedAt !== null && p.submittedAt !== '') {
    if (typeof p.submittedAt !== 'string' || !ISO.test(p.submittedAt)) throw new Error('Forms payload field "submittedAt" is not valid');
    createdAt = new Date(p.submittedAt).toISOString();
  }
  // One form per department, and each form numbers its own responses from 1: the department
  // goes into the id so Sales response 5 and Finance response 5 stay two items.
  const id = `forms-${department.toLowerCase()}-${responseId}`;
  if (id.length > 64) throw new Error('Forms payload field "department" is too long for an inbox id');
  const stamp = createdAt.replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '');
  const head = { author, email, sourceType: 'person', door: 'Forms', department, createdAt, id };
  const text = `---\n${Object.entries(head).map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\n${p.body.trim()}`;
  return { path: `inbox/${department}/${stamp}-${id}.md`, text };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const e = process.env;
    const { path, text } = buildItem({
      department: e.P_DEPARTMENT, author: e.P_AUTHOR, email: e.P_EMAIL, body: e.P_BODY,
      responseId: e.P_RESPONSE_ID, submittedAt: e.P_SUBMITTED_AT,
    });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { flag: 'wx' });
    process.stdout.write(`${path}\n`);
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = 1;
  }
}
