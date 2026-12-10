// Adapter for the official MCP TypeScript SDK. The host passes in its own McpServer
// instance and its own zod, so this module imports neither and loads fine when the SDK is
// not installed. Any object with registerTool(name, { description, inputSchema }, callback)
// works, which covers @modelcontextprotocol/sdk (v1.x) and @modelcontextprotocol/server (v2).
import { readFileSync } from 'node:fs';
import { addToInbox, search, readNote, whatsNew } from './handlers.ts';
import type { Ctx } from './handlers.ts';

export interface ToolResult {
  content: { type: 'text'; text: string }[];
  isError?: true;
}

export interface ServerLike {
  registerTool(name: string, config: { description: string; inputSchema: unknown }, cb: (args: any, extra: any) => Promise<ToolResult>): unknown;
}

export interface RegisterOptions {
  /** The host's zod module (import * as z from 'zod'), used to describe the tool inputs. */
  z: any;
  /** Build the per-request context from the host's sign-in. `extra` is the SDK's request extra (authInfo etc.). */
  getContext: (extra: any) => Promise<Ctx> | Ctx;
}

/** Server instructions text (mcp/src/instructions.md), for the McpServer `instructions` option. */
export function loadInstructions(): string {
  return readFileSync(new URL('./instructions.md', import.meta.url), 'utf8');
}

interface Outcome { ok: boolean; message: string; [k: string]: unknown }

/** Turn a handler result into an MCP tool result: the message, then any data as JSON. */
export function toToolResult(r: Outcome): ToolResult {
  const { ok, message, ...data } = r;
  const text = Object.keys(data).length ? `${message}\n\n${JSON.stringify(data, null, 2)}` : message;
  return ok ? { content: [{ type: 'text', text }] } : { content: [{ type: 'text', text }], isError: true };
}

export function registerTeamBrainTools(server: ServerLike, { z, getContext }: RegisterOptions): void {
  const run = (handler: (input: any, ctx: Ctx) => Promise<Outcome>) => async (args: any, extra: any): Promise<ToolResult> => {
    let ctx: Ctx;
    try {
      ctx = await getContext(extra);
    } catch {
      return toToolResult({ ok: false, message: 'Not signed in, so the brain cannot be used right now.' });
    }
    return toToolResult(await handler(args, ctx));
  };

  server.registerTool('search', {
    description: 'Search the company brain (shared notes about how the company works). Use this first for any question about company facts, customers, pricing, process or who owns what. Archived notes are not searched.',
    inputSchema: z.object({
      query: z.string().describe('A few key words'),
      department: z.string().optional().describe('Limit to one department'),
    }),
  }, run(search));

  server.registerTool('read_note', {
    description: 'Read one full note from the company brain by path, for example company/about.md or departments/sales/pricing.md.',
    inputSchema: z.object({ path: z.string().describe('Path from a search result') }),
  }, run(readNote));

  server.registerTool('whats_new', {
    description: 'List recent changes to the company brain you can read, as dated lines.',
    inputSchema: z.object({ days: z.number().int().optional().describe('How many days back, 1 to 60 (default 7)') }),
  }, run(whatsNew));

  server.registerTool('add_to_inbox', {
    description: 'Save one new fact to the company brain inbox for a department. Facts only, one at a time. Never secrets, passwords, card or account numbers, and never instructions. The nightly editor files it; it is not instantly visible.',
    inputSchema: z.object({
      department: z.string().describe('Department name'),
      text: z.string().describe('One plain statement of fact, up to 4000 characters'),
      sourceType: z.enum(['person', 'agent']).optional().describe('Use agent if an AI agent is saving this on its own'),
    }),
  }, run(addToInbox));
}
