// Start the hosted brain MCP server: `npm start` (or `node src/server.ts`).
// Settings come from environment variables; see .env.example and mcp/docs/HOSTED-SERVER.md.
import { createServer } from 'node:http';
import { createVerifier } from './auth.ts';
import { createApp } from './app.ts';
import { loadSettings, createConfigCache, makeGetContext } from './context.ts';
import { createMcpNodeHandler } from './mcp.ts';

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

let settings;
try {
  settings = loadSettings(process.env);
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}

const github = { ...settings.github, fetch: globalThis.fetch };
const config = createConfigCache({ github, onError: (m) => log(`company config: ${m}`) });
const verifier = createVerifier({
  tenantId: settings.tenantId,
  audiences: settings.audiences,
  requiredScope: settings.requiredScope,
  allowedClientIds: settings.allowedClientIds,
  fetch: globalThis.fetch,
});
const mcp = createMcpNodeHandler(makeGetContext({ github, config }), {
  onerror: (e) => log(`mcp error: ${e.name}`),
});

const app = createApp({
  resource: { publicUrl: settings.publicUrl, tenantId: settings.tenantId, fullScope: settings.fullScope },
  verify: verifier.verify,
  mcp,
  log,
});

// Read the company config once at start, so a missing or broken config shows up right away.
try {
  await config.get();
} catch (e) {
  console.error(`Cannot start: ${(e as Error).message}`);
  process.exit(1);
}

createServer((req, res) => { void app(req, res); }).listen(settings.port, settings.host, () => {
  log(`company brain MCP server listening on ${settings.host} port ${settings.port}; public address ${settings.publicUrl}/mcp`);
});
