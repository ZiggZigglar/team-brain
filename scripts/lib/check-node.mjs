// Import this first in every script (before any other import) so an old Node.js stops with a
// plain message instead of a confusing error from a later module.
import { checkNodeVersion } from '../../lib/node-version.mjs';

export { checkNodeVersion };

const problem = checkNodeVersion();
if (problem) {
  process.stderr.write(`${problem}\n`);
  process.exit(1);
}
