// Write GitHub Actions step outputs ($GITHUB_OUTPUT). Does nothing outside Actions.
import { appendFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

export function setOutput(pairs, file = process.env.GITHUB_OUTPUT) {
  if (!file) return;
  for (const [k, v] of Object.entries(pairs)) {
    const s = String(v);
    if (s.includes('\n')) {
      const tag = `EOF_${randomBytes(12).toString('hex')}`;
      appendFileSync(file, `${k}<<${tag}\n${s}\n${tag}\n`);
    } else appendFileSync(file, `${k}=${s}\n`);
  }
}
