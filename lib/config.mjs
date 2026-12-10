// Setup-side config: re-exports the company schema and adds the gitignored
// answers file (`team-brain.config.json`), which is the company config plus
// setup-only fields.
import { readFileSync, existsSync } from 'node:fs';
import { applyDefaults, validateConfig } from '../template/tools/lib/config.mjs';
import { writeIfChanged } from '../template/tools/lib/files.mjs';

export * from '../template/tools/lib/config.mjs';

export const ANSWERS_FILE = 'team-brain.config.json';
export const SETUP_ONLY_FIELDS = ['mainRepo', 'inboxRepo', 'org'];
// Every setup-only key the answers file may hold (see SETUP_ONLY in brain-setup.mjs).
export const ANSWERS_EXTRA_KEYS = [...SETUP_ONLY_FIELDS, 'workdir', 'inboxWorkdir', 'authSettings', 'teamsWebhook'];

function answersErrors(a) {
  const errors = validateConfig(a, { extraKeys: ANSWERS_EXTRA_KEYS });
  for (const f of SETUP_ONLY_FIELDS) {
    if (a[f] !== undefined && typeof a[f] !== 'string') errors.push(`${f} must be text`);
  }
  return errors;
}

/**
 * Read the answers file with defaults applied (or as written, with `{ raw: true }`, so settings
 * the answers leave out stay missing). Returns null if it does not exist.
 */
export function readAnswers(file = ANSWERS_FILE, { raw: asWritten = false } = {}) {
  if (!existsSync(file)) return null;
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`${file} is not valid JSON: ${e.message}`);
  }
  return asWritten ? raw : applyDefaults(raw);
}

/**
 * Validate (with defaults applied) and write answers as given: defaults are not written, so a
 * setting the admin never answered stays missing and setup keeps a hand edit of it in
 * .team-brain/config.json. Returns { changed } (false when the file already matched).
 */
export function writeAnswers(file, answers) {
  const errors = answersErrors(applyDefaults(answers));
  if (errors.length) throw new Error(`Invalid answers:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
  return { changed: writeIfChanged(file, `${JSON.stringify(answers, null, 2)}\n`) };
}
