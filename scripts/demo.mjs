#!/usr/bin/env node
// Offline demo of the nightly editor on the made-up Bluebird Freight Co. sample company.
// Works on a temp copy: prescan, a stand-in for Claude (a fixed proposals file), validate,
// a dry-run plan, then apply-proposals with a fake `gh` that only records calls, the guard,
// and housekeeping. No network, no real GitHub, no AI.
// Usage: node scripts/demo.mjs [--keep]
import { cpSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installFakeGh } from './lib/fake-gh.mjs';
import { standIn } from './stand-in-editor.mjs';
import { stepPrescan, stepVerifyWorkspace, stepPost, stepPublish } from '../template/tools/nightly.mjs';
import { applyProposals, loadInboxItems } from '../template/tools/apply-proposals.mjs';
import { validateProposals } from '../template/tools/lib/proposals.mjs';
import { loadSettings } from '../template/tools/lib/settings.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SAMPLE = join(HERE, '..', 'examples', 'sample-company');
const TEMPLATE = join(HERE, '..', 'template');
export const DEMO_NIGHT = '2026-12-10';

export function runDemo({ quiet = false, keep = false } = {}) {
  const lines = [];
  const say = (s = '') => { lines.push(s); if (!quiet) process.stdout.write(`${s}\n`); };
  const base = mkdtempSync(join(tmpdir(), 'tb-demo-'));
  const root = join(base, 'repo');
  const cleanup = () => rmSync(base, { recursive: true, force: true });
  try {
    cpSync(join(SAMPLE, 'repo'), root, { recursive: true });
    cpSync(join(TEMPLATE, '.gitignore'), join(root, '.gitignore'));
    cpSync(join(SAMPLE, 'inbox'), join(root, '.inbox'), { recursive: true });
    const g = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    g('init', '-q', '-b', 'main');
    g('config', 'user.name', 'Demo Runner');
    g('config', 'user.email', 'demo@bluebird.example');
    g('add', '-A');
    g('commit', '-q', '-m', 'Sample company');
    const gh = installFakeGh(base);
    const o = { root, inbox: join(root, '.inbox'), work: join(base, 'work'), night: DEMO_NIGHT, env: gh.env };
    const settings = loadSettings(root);

    say('team-brain offline demo: Bluebird Freight Co. (made-up company)');
    say(`Night ${DEMO_NIGHT}. Nothing here touches the network, GitHub or an AI model.`);
    say();
    const prescan = stepPrescan(o);
    say(`1. Pre-scan: ${prescan.clean.length} inbox items look clean, ${prescan.quarantined.length} quarantined and deleted before the editor runs:`);
    for (const q of prescan.quarantined) say(`   - item ${q.id}: ${q.rules.join(', ')} (text not shown)`);

    standIn(root);
    say('2. Editor: a stand-in for Claude writes .editor/proposals.json (a fixed sample file).');
    const doc = JSON.parse(readFileSync(join(root, '.editor', 'proposals.json'), 'utf8'));
    const items = loadInboxItems(join(o.inbox, 'inbox'));
    const validation = validateProposals(doc, { night: DEMO_NIGHT, repoRoot: root, settings, items });
    say(`3. Validate: ${validation.valid.length} usable, ${validation.invalid.length} invalid, ${validation.refused.length} refused by the scanner.`);
    const WHY = {
      'agent-over-human': "an agent tried to replace a person's fact",
      'older-over-newer': 'an older statement tried to replace a newer fact',
    };
    for (const c of validation.converted) say(`   - ${c.id}: ${WHY[c.why] ?? 'the change could not be applied as is'}, so it became a question for the champion.`);

    const dry = applyProposals(root, doc, { night: DEMO_NIGHT, settings, items, dryRun: true });
    say('4. Plan (dry run):');
    for (const i of dry.plan.issues) say(`   - ${i.branch ?? '(no branch)'}  ${i.title}  [${i.labels.join(', ')}]`);

    const ws = stepVerifyWorkspace(o);
    say(`5. Workspace check: ${ws.ok ? 'the editor wrote only its proposals file' : 'unexpected files changed'}.`);
    const record = stepPost(o);
    const c = record.counts;
    say(`6. Apply + guard + housekeeping: status ${record.status}.`);
    say(`   ${c.merged} change merged now (FYI to the champion), ${c.waiting} waiting for approval, ${c.questions} question.`);
    say(`   From the real git diff: ${c.added} facts added, ${c.superseded} struck and replaced, ${c.staleMarked} marked stale by the editor, ${c.housekeepingStaleMarked} marked stale for age.`);
    say(`   Refused by the editor: ${c.refused} (ids: ${record.refused.map((r) => r.id).join(', ') || 'none'}; text not shown). Quarantined: ${c.quarantined}.`);
    say('7. Push: the workflow pushes the default branch here (skipped offline). Issues and waiting branches only follow a successful push.');
    stepPublish(o);
    const ghCalls = gh.calls();
    const issueCalls = ghCalls.filter((x) => x.argv[0] === 'issue' && x.argv[1] === 'create');
    say(`8. GitHub (fake gh, recorded only): ${issueCalls.length} issues would be opened.`);
    say(`   Inbox files the workflow would delete: ${record.processed.length}.`);
    say();
    say(`Run record: .editor/runs/${DEMO_NIGHT}.json${keep ? ` in ${root}` : ''}`);
    // With keep: false the temp copy is deleted on return, so no root is handed back.
    return { root: keep ? root : null, prescan, validation, plan: dry.plan, record, ghCalls, output: lines.join('\n'), cleanup };
  } catch (e) {
    cleanup();
    throw e;
  } finally {
    if (!keep) cleanup();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runDemo({ keep: process.argv.includes('--keep') });
}
