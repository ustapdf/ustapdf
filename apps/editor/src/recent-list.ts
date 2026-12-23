/* The list of recently opened files and what is offered after a crash: kept apart from the window so that it can be tested. */

export interface Recent { name: string; path: string; at: number }
const same = (a: string, b: string) => a.replace(/\\/g, '/').toLowerCase() === b.replace(/\\/g, '/').toLowerCase();

/** The file moves to the top; the same file is listed once; the list keeps its newest `max`. */
export function recentAdd(list: Recent[], e: Recent, max = 12): Recent[] {
  return [e, ...list.filter((x) => !same(x.path, e.path))].slice(0, max);
}
export const recentRemove = (list: Recent[], path: string): Recent[] => list.filter((x) => !same(x.path, path));

/** A saved list as it was read: anything that is not an entry is dropped. */
export function recentClean(x: unknown): Recent[] {
  return Array.isArray(x) ? x.filter((r): r is Recent => !!r && typeof r.name === 'string' && typeof r.path === 'string' && !!r.path && typeof r.at === 'number') : [];
}

/** The folder of a path, shortened in the middle when long. */
export function folderOf(path: string, max = 46): string {
  const dir = path.replace(/[\\/][^\\/]*$/, '');
  return dir.length <= max ? dir : `${dir.slice(0, Math.floor(max / 2) - 1)}…${dir.slice(-Math.ceil(max / 2))}`;
}

export interface Unsaved { id: string; session: string; name: string; path?: string; at: number; bytes: Uint8Array }
/**
 * Unsaved work to offer at start-up. Nothing after a clean exit (the user chose not to save), and
 * nothing that belongs to another window that is still running (`alive`: session → last sign of life).
 */
export function recoverable(entries: Unsaved[], o: { clean: boolean; alive: Record<string, number>; now: number; session: string }): Unsaved[] {
  if (o.clean) return [];
  return entries.filter((e) => e.session !== o.session && !(o.now - (o.alive[e.session] ?? 0) < 45000)).sort((a, b) => b.at - a.at);
}
