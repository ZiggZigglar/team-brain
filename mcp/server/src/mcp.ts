// SDK wiring: one fresh McpServer per HTTP request (stateless), with the four brain tools.
// This is the only file that imports the MCP SDK.
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import * as z from 'zod';
import { registerTeamBrainTools, loadInstructions } from '../../src/sdk-adapter.ts';
import type { Ctx } from '../../src/handlers.ts';

export const SERVER_INFO = { name: 'company-brain', version: '0.1.0' };

/** A Node (req, res) handler for /mcp. The caller sets req.auth after checking the token. */
export function createMcpNodeHandler(getContext: (extra: any) => Promise<Ctx>, { onerror }: { onerror?: (e: Error) => void } = {}) {
  const instructions = loadInstructions();
  const handler = createMcpHandler(() => {
    const server = new McpServer(SERVER_INFO, { instructions });
    registerTeamBrainTools(server, { z, getContext, schemaStyle: 'object' });
    return server;
  }, { onerror });
  return toNodeHandler(handler, { onerror });
}
