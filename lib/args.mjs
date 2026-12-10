// Small argument parser shared by the setup scripts.

export const HELP_TEXT = `Options:
  --answers <file>   read answers from a JSON file instead of asking questions
  --dry-run          show what would change without writing anything
  --push             push the commits to GitHub (default: commit locally and print the command)
  --help, -h         show this help
`;

export function parseArgs(argv) {
  const out = { answers: null, dryRun: false, help: false, push: false, rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--push') out.push = true;
    else if (a === '--answers' || a.startsWith('--answers=')) {
      let v;
      if (a === '--answers') {
        v = argv[i + 1];
        if (v === undefined || v.startsWith('--')) throw new Error('--answers needs a file path');
        i++;
      } else {
        v = a.slice('--answers='.length);
        if (v === '') throw new Error('--answers needs a file path');
      }
      out.answers = v;
    } else if (a.startsWith('-') && a !== '-') throw new Error(`Unknown option: ${a}`);
    else out.rest.push(a);
  }
  return out;
}
