// Import this first in every script (before any other import) so an old Node.js stops with a
// plain message instead of a confusing error from a later module.
export const MIN_NODE = [22, 18];

/** Returns the error text when `version` (like "22.17.0") is older than 22.18, else null. */
export function checkNodeVersion(version = process.versions.node) {
  const [maj, min] = String(version).split('.').map(Number);
  if (maj > MIN_NODE[0] || (maj === MIN_NODE[0] && min >= MIN_NODE[1])) return null;
  return `team-brain needs Node.js ${MIN_NODE.join('.')} or newer. This computer has ${version}. Install a newer Node.js from https://nodejs.org and run setup again.`;
}

const problem = checkNodeVersion();
if (problem) {
  process.stderr.write(`${problem}\n`);
  process.exit(1);
}
