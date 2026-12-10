export const SOURCE_TYPES: string[];
export const INBOX_DOORS: string[];
export const SINGLE_EMAIL: RegExp;
export interface InboxItem {
  author: string; email: string; sourceType: 'person' | 'agent'; door: 'MCP' | 'Forms';
  department: string; createdAt: string; id: string; body: string;
}
export function formatInboxItem(item: InboxItem): string;
export function parseInboxItem(text: string): InboxItem | null;
export function inboxPath(p: { department: string; createdAt: string; id: string }): string;
