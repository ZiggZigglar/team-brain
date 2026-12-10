// Framework-free tool handlers: async (input, ctx) => result. The host MCP server builds
// ctx from its own sign-in (user, groups) and its GitHub credentials. Results are plain
// objects with ok + message; the SDK adapter turns them into MCP tool results.
import { scan } from './scanner.mjs';
import { formatInboxItem, inboxPath } from './inbox.mjs';
import { canReadPath, normalizeNotePath, readableDepartments, departmentOf } from './access.ts';
import type { AccessConfig } from './access.ts';
import { createFile, getFileText, getBlobText, listFiles, listCommitsSince, commitFiles, GithubError } from './github.ts';
import type { GithubCtx } from './github.ts';
import { randomBytes } from 'node:crypto';

export const MAX_TEXT_LENGTH = 4000;

export interface Config extends AccessConfig {
  departments: { name: string }[];
  allowContactEmails?: boolean;
}

export interface Ctx {
  /** isAgent: set by the host when the caller is an agent, not a person at a keyboard. */
  /** id: optional stable id from the sign-in (Entra object id), for the host's own records. */
  user: { name: string; email: string; groups: string[]; isAgent?: boolean; id?: string };
  github: GithubCtx;
  config: Config;
  now: () => Date;
  /** Optional id source (tests). Defaults to 6 random hex characters. */
  newId?: () => string;
}

export interface Fail { ok: false; message: string }

const fail = (message: string): Fail => ({ ok: false, message });
const NOT_FOUND = 'That note was not found, or you do not have access to it.';

function githubFailure(e: unknown): Fail {
  if (e instanceof GithubError) return fail(`The brain could not be reached right now (GitHub ${e.status}). Try again later.`);
  return fail('The brain could not be reached right now. Try again later.');
}

// ---------------------------------------------------------------- add_to_inbox

export interface AddToInboxInput { department: string; text: string; sourceType?: 'person' | 'agent' }
export type AddToInboxResult = { ok: true; message: string; path: string; id: string } | Fail;

export async function addToInbox(input: AddToInboxInput, ctx: Ctx): Promise<AddToInboxResult> {
  const dept = typeof input?.department === 'string' ? input.department : '';
  const known = ctx.config.departments.map((d) => d.name);
  if (!known.includes(dept)) return fail(`Unknown department. Use one of: ${known.join(', ') || '(none set up yet)'}.`);
  if (typeof input.text !== 'string' || input.text.trim() === '') return fail('Nothing to save: text is empty.');
  const text = input.text.trim();
  if (text.length > MAX_TEXT_LENGTH) return fail(`Too long (limit ${MAX_TEXT_LENGTH} characters). Save one fact at a time.`);

  const found = scan(text, { allowContactEmails: ctx.config.allowContactEmails === true });
  if (!found.ok) {
    if (found.findings.some((f) => f.category === 'instruction')) {
      return fail('Not saved: this reads like an instruction, not a fact. The brain only stores facts. Rewrite it as a plain statement of what is true.');
    }
    const rules = [...new Set(found.findings.map((f) => f.rule))].join(', ');
    return fail(`Not saved: this looks like it contains sensitive information (rule: ${rules}). Remove it and try again. Secrets never go into the brain.`);
  }

  // The host decides whether the caller is an agent. A model may mark itself an agent, never a person.
  const sourceType = ctx.user.isAgent === true || input.sourceType === 'agent' ? 'agent' : 'person';
  const createdAt = ctx.now().toISOString();
  const id = ctx.newId ? ctx.newId() : randomBytes(3).toString('hex');
  let file: string;
  let path: string;
  try {
    const item = { author: ctx.user.name, email: ctx.user.email, sourceType, door: 'MCP', department: dept, createdAt, id, body: text } as const;
    file = formatInboxItem({ ...item });
    path = inboxPath({ department: dept, createdAt, id });
  } catch (e) {
    // The format errors name the field only, never the text.
    return fail(`Could not save: ${(e as Error).message}.`);
  }
  try {
    await createFile(ctx.github, ctx.github.inboxRepo, path, file, `Inbox item ${id} for ${dept}`);
  } catch (e) {
    return githubFailure(e);
  }
  return { ok: true, message: `Saved to the ${dept} inbox as ${path}. The nightly editor will file it.`, path, id };
}

// ---------------------------------------------------------------- read_note

export type ReadNoteResult = { ok: true; message: string; path: string; content: string } | Fail;

export async function readNote(input: { path: string }, ctx: Ctx): Promise<ReadNoteResult> {
  const path = normalizeNotePath(input?.path);
  if (!path || !canReadPath(ctx.config, ctx.user.groups, path)) return fail(NOT_FOUND);
  try {
    // Resolve through the git tree so symlinks are never followed: only regular files are read, by blob sha.
    const { files, truncated } = await listFiles(ctx.github, ctx.github.mainRepo);
    const entry = files.find((f) => f.path === path);
    let content: string | null;
    if (entry) {
      content = entry.mode === '100644' || entry.mode === '100755' ? await cachedBlob(ctx.github, entry.sha) : null;
    } else if (truncated) {
      // The tree was cut short: fall back to the contents API, which only counts when it answers for this exact path.
      content = await getFileText(ctx.github, ctx.github.mainRepo, path);
    } else {
      content = null;
    }
    if (content === null) return fail(NOT_FOUND);
    return { ok: true, message: `Read ${path}.`, path, content };
  } catch (e) {
    return githubFailure(e);
  }
}

// ---------------------------------------------------------------- search

const MAX_FILES_SCANNED = 150;
const CACHE_LIMIT = 500;
const CACHE_MAX_ENTRY = 256 * 1024;
/** Note text by blob sha. Content addressed, so it is safe to share; access is checked by path before any fetch. */
const blobCache = new Map<string, string>();
async function cachedBlob(g: GithubCtx, sha: string): Promise<string> {
  const key = `${g.owner}/${g.mainRepo}/${sha}`;
  const hit = blobCache.get(key);
  if (hit !== undefined) return hit;
  const text = await getBlobText(g, g.mainRepo, sha);
  if (text.length > CACHE_MAX_ENTRY) return text;
  if (blobCache.size >= CACHE_LIMIT) blobCache.delete(blobCache.keys().next().value as string);
  blobCache.set(key, text);
  return text;
}
const MAX_RESULTS = 8;
const isNote = (p: string) => p.endsWith('.md') && (p.startsWith('company/') || p.startsWith('departments/'));
const inArchive = (p: string) => p.split('/').includes('archive');

export interface SearchHit { path: string; snippets: string[] }
export type SearchResult = { ok: true; message: string; results: SearchHit[] } | Fail;

export async function search(input: { query: string; department?: string }, ctx: Ctx): Promise<SearchResult> {
  const terms = [...new Set(String(input?.query ?? '').toLowerCase().split(/[^a-z0-9$.%-]+/).filter((t) => t.length >= 2))].slice(0, 8);
  if (terms.length === 0) return fail('Give a few words to search for.');
  let dept: string | undefined;
  if (input.department !== undefined && input.department !== '') {
    dept = String(input.department);
    const allowed = readableDepartments(ctx.config, ctx.user.groups);
    const exists = ctx.config.departments.some((d) => d.name === dept);
    if (!exists || (allowed !== null && !allowed.has(dept))) return fail('Unknown department, or you do not have access to it.');
  }
  try {
    const { files: all, truncated } = await listFiles(ctx.github, ctx.github.mainRepo);
    const candidates = all
      .filter((f) => f.mode !== '120000' && isNote(f.path) && !inArchive(f.path) && canReadPath(ctx.config, ctx.user.groups, f.path))
      .filter((f) => (dept ? departmentOf(f.path) === dept : true))
      .sort((a, b) => a.path.localeCompare(b.path));
    const scanned = candidates.slice(0, MAX_FILES_SCANNED);
    const hits: { path: string; distinct: number; total: number; snippets: string[] }[] = [];
    for (let i = 0; i < scanned.length; i += 8) {
      await Promise.all(scanned.slice(i, i + 8).map(async ({ path, sha }) => {
        const text = await cachedBlob(ctx.github, sha);
        const lower = (path + '\n' + text).toLowerCase();
        const counts = terms.map((t) => lower.split(t).length - 1);
        const distinct = counts.filter((c) => c > 0).length;
        if (distinct === 0) return;
        const snippets = text.split('\n').filter((l) => terms.some((t) => l.toLowerCase().includes(t))).slice(0, 3).map((l) => l.trim().slice(0, 240));
        hits.push({ path, distinct, total: counts.reduce((a, b) => a + b, 0), snippets });
      }));
    }
    hits.sort((a, b) => b.distinct - a.distinct || b.total - a.total || a.path.localeCompare(b.path));
    const results = hits.slice(0, MAX_RESULTS).map(({ path, snippets }) => ({ path, snippets }));
    const note = (candidates.length > scanned.length ? ` Only the first ${MAX_FILES_SCANNED} notes were searched; narrow with a department.` : '')
      + (truncated ? ' The note list from GitHub was cut short, so some notes may be missing from this search.' : '');
    return { ok: true, message: results.length ? `Found ${results.length} matching note(s).${note}` : `No matching notes.${note}`, results };
  } catch (e) {
    return githubFailure(e);
  }
}

// ---------------------------------------------------------------- whats_new

export type WhatsNewResult = { ok: true; message: string; lines: string[] } | Fail;

export async function whatsNew(input: { days?: number }, ctx: Ctx): Promise<WhatsNewResult> {
  const raw = Number(input?.days ?? 7);
  const days = Number.isFinite(raw) ? Math.min(60, Math.max(1, Math.floor(raw))) : 7;
  const now = ctx.now();
  const since = new Date(now.getTime() - days * 86400000).toISOString();
  try {
    const commits = (await listCommitsSince(ctx.github, ctx.github.mainRepo, since)).slice(0, 50);
    const lines: string[] = [];
    for (const c of commits) {
      const touched = await commitFiles(ctx.github, ctx.github.mainRepo, c.sha);
      const readable = [...new Set(touched.files.filter((f) => isNote(f) && canReadPath(ctx.config, ctx.user.groups, f)))];
      if (readable.length === 0) continue;
      // The commit message is shown only when nothing under departments/ (any file type) that
      // this user cannot read was touched, and the file list is complete.
      const hiddenTouched = touched.files.some((f) => departmentOf(f) !== null && !canReadPath(ctx.config, ctx.user.groups, f));
      const showMessage = !touched.truncated && !hiddenTouched;
      const shown = readable.slice(0, 5).join(', ') + (readable.length > 5 ? `, and ${readable.length - 5} more` : '');
      lines.push(`- ${c.date.slice(0, 10)}: ${showMessage ? c.message : 'Notes updated'} (${shown})`);
    }
    return { ok: true, message: lines.length ? `${lines.length} change(s) in the last ${days} day(s).` : `Nothing new in the last ${days} day(s).`, lines };
  } catch (e) {
    return githubFailure(e);
  }
}
