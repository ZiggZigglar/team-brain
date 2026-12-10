export type Category = 'secret' | 'instruction';
export interface Finding { rule: string; category: Category; index: number; length: number; masked: string }
export interface ScanResult { ok: boolean; findings: Finding[] }
export const RULES: string[];
export const RULE_CATEGORY: Record<string, Category>;
export function luhnValid(digits: string): boolean;
export function abaValid(digits: string): boolean;
export function scan(text: string, options?: { allowContactEmails?: boolean }): ScanResult;
