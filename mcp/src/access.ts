// Access filtering for the read tools. The config `access` map goes from a group id (an
// Entra group, as reported by the host server's sign-in) to the departments it may read.
// An empty map means everyone reads everything. company/ is readable by everyone.

export interface AccessConfig {
  departments?: { name: string }[];
  access?: Record<string, string[]>;
}

/** The set of departments the user may read, or null when there is no limit. */
export function readableDepartments(config: AccessConfig, groups: string[] = []): Set<string> | null {
  const map = config.access ?? {};
  if (Object.keys(map).length === 0) return null;
  const out = new Set<string>();
  for (const g of groups) if (Object.hasOwn(map, g) && Array.isArray(map[g])) for (const d of map[g]) out.add(d);
  return out;
}

/**
 * Clean a note path from the model. Returns null for anything odd: traversal, absolute or
 * backslash paths, empty or "." segments, control characters.
 */
export function normalizeNotePath(path: unknown): string | null {
  if (typeof path !== 'string' || path === '' || path.length > 300) return null;
  if (/[\\\u0000-\u001f]/.test(path) || path.startsWith('/')) return null;
  const parts = path.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  return path;
}

/** Department a note path belongs to, or null for company/ and everything else. */
export function departmentOf(path: string): string | null {
  const parts = path.split('/');
  return parts[0] === 'departments' && parts.length >= 3 ? parts[1] : null;
}

/** True when the path is under company/ or departments/<d>/ and the user may read it. */
export function canReadPath(config: AccessConfig, groups: string[], path: string): boolean {
  const clean = normalizeNotePath(path);
  if (!clean) return false;
  if (clean.startsWith('company/') && clean.length > 'company/'.length) return true;
  const dept = departmentOf(clean);
  if (!dept) return false;
  const allowed = readableDepartments(config, groups);
  return allowed === null || allowed.has(dept);
}
