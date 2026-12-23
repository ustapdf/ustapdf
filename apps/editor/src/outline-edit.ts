/* Changes to the bookmark tree, each giving a new tree. A place in the tree is a path of indexes: [2, 0] is the first child of the third bookmark. */
export interface Mark { title: string; page: number | null; children?: Mark[] }
export type Path = number[];

const copy = (items: Mark[]): Mark[] => items.map((i) => ({ title: i.title, page: i.page, ...(i.children?.length ? { children: copy(i.children) } : {}) }));
const listAt = (items: Mark[], path: Path): Mark[] | undefined => path.reduce<Mark[] | undefined>((l, i) => l?.[i] ? (l[i].children ??= []) : undefined, items);
export const markAt = (items: Mark[], path: Path): Mark | undefined => listAt(items, path.slice(0, -1))?.[path[path.length - 1]];
const tidy = (items: Mark[]): Mark[] => items.map((i) => { const c = i.children?.length ? tidy(i.children) : undefined; return { title: i.title, page: i.page, ...(c ? { children: c } : {}) }; });
const inside = (a: Path, b: Path) => a.length <= b.length && a.every((x, i) => x === b[i]);

export function markRename(items: Mark[], path: Path, title: string): Mark[] {
  const out = copy(items), m = markAt(out, path);
  if (m && title.trim()) m.title = title.trim();
  return tidy(out);
}
export function markRemove(items: Mark[], path: Path): Mark[] {
  const out = copy(items);
  listAt(out, path.slice(0, -1))?.splice(path[path.length - 1], 1);
  return tidy(out);
}
/** Put a new bookmark after the one at `after` (at the end of the top level when there is none). */
export function markAdd(items: Mark[], mark: Mark, after?: Path): Mark[] {
  const out = copy(items), list = after?.length ? listAt(out, after.slice(0, -1)) : undefined;
  if (list) list.splice(after![after!.length - 1] + 1, 0, mark); else out.push(mark);
  return tidy(out);
}
/** Move a bookmark (with what is under it) before or after another, or make it the other's last child. Into itself: unchanged. */
export function markMove(items: Mark[], from: Path, to: Path, where: 'before' | 'after' | 'child'): Mark[] {
  if (inside(from, to)) return items;
  const out = copy(items), moved = markAt(out, from), target = markAt(out, to);
  if (!moved || !target) return items;
  listAt(out, from.slice(0, -1))!.splice(from[from.length - 1], 1);
  if (where === 'child') { (target.children ??= []).push(moved); return tidy(out); }
  // the target is found again by identity: taking the moved one out may have shifted its index
  const find = (list: Mark[]): Mark[] | undefined => (list.includes(target) ? list : list.reduce<Mark[] | undefined>((f, i) => f ?? (i.children ? find(i.children) : undefined), undefined));
  const list = find(out)!;
  list.splice(list.indexOf(target) + (where === 'after' ? 1 : 0), 0, moved);
  return tidy(out);
}
export function markStep(items: Mark[], path: Path, by: 1 | -1): Mark[] {
  const i = path[path.length - 1], n = listAt(items, path.slice(0, -1))?.length ?? 0;
  if (i + by < 0 || i + by >= n) return items;
  return markMove(items, path, [...path.slice(0, -1), i + by], by === 1 ? 'after' : 'before');
}
/** One level deeper: under the bookmark above it. */
export function markIndent(items: Mark[], path: Path): Mark[] {
  const i = path[path.length - 1];
  return i === 0 ? items : markMove(items, path, [...path.slice(0, -1), i - 1], 'child');
}
/** One level up: after the bookmark it was under. */
export function markOutdent(items: Mark[], path: Path): Mark[] {
  return path.length < 2 ? items : markMove(items, path, path.slice(0, -1), 'after');
}
export const markCount = (items: Mark[]): number => items.reduce((a, i) => a + 1 + markCount(i.children ?? []), 0);
