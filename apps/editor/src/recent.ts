/* Recently opened files (desktop: files have a path there): a menu next to Open and a list on the start page. */
import { desktop } from './app';
import { t } from './i18n';
import { folderOf, recentAdd, recentClean, recentRemove, type Recent } from './recent-list';
import { h, menu, toast, type MenuItem } from './ui';

const KEY = 'ustapdf.recent';
export const canRecent = !!desktop?.readFile;
export function recents(): Recent[] { try { return recentClean(JSON.parse(localStorage.getItem(KEY) ?? '[]')); } catch { return []; } }
const store = (list: Recent[]) => { try { localStorage.setItem(KEY, JSON.stringify(list)); } catch { /* full or private */ } document.dispatchEvent(new CustomEvent('ustapdf:recent-changed')); };

/** A file with a place on disk was opened or saved. */
export function noteRecent(name: string, path?: string) {
  if (!canRecent || !path || /^content:/.test(path)) return;
  store(recentAdd(recents(), { name, path, at: Date.now() }));
  void desktop?.recentAdd?.(path).catch(() => {});
}
export function forgetRecent(path: string) { store(recentRemove(recents(), path)); }
export function clearRecent() { store([]); void desktop?.recentClear?.().catch(() => {}); }

/** Read a listed file; a file that is gone is taken off the list. */
export async function readRecent(r: Recent): Promise<Uint8Array | undefined> {
  try { return await desktop!.readFile(r.path); } catch { forgetRecent(r.path); toast(t.recentGone.replace('{name}', r.name), true, 6000); return undefined; }
}

const open = (r: Recent) => document.dispatchEvent(new CustomEvent('ustapdf:open-recent', { detail: r }));

export function recentMenu(anchor: HTMLElement) {
  const list = recents(), b = anchor.getBoundingClientRect();
  const items: MenuItem[] = list.length ? [...list.map((r) => ({ label: r.name, hint: folderOf(r.path, 34), onClick: () => open(r) })), { sep: true }, { label: t.recentClear, onClick: clearRecent }] : [{ label: t.recentNone, disabled: true }];
  menu(b.left, b.bottom + 2, items);
}

/** The list for the start page; empty when there is nothing to show. */
export function recentList(): HTMLElement | '' {
  const list = recents().slice(0, 8);
  if (!canRecent || !list.length) return '';
  return h('div', { class: 'recent' }, h('h4', {}, t.recentTitle), ...list.map((r) => h('button', { class: 'recent-item', title: r.path, onclick: () => open(r) },
    h('strong', {}, r.name), h('small', {}, folderOf(r.path)))));
}
