// Pure Node.js version check (no side effects). scripts/lib/check-node.mjs uses it to stop early.
export const MIN_NODE = [22, 18];

/** Returns the error text when `version` (like "22.17.0") is older than 22.18, else null. */
export function checkNodeVersion(version = process.versions.node) {
  const [maj, min] = String(version).split('.').map(Number);
  if (maj > MIN_NODE[0] || (maj === MIN_NODE[0] && min >= MIN_NODE[1])) return null;
  return `team-brain needs Node.js ${MIN_NODE.join('.')} or newer. This computer has ${version}. Install a newer Node.js from https://nodejs.org and run setup again.`;
}
