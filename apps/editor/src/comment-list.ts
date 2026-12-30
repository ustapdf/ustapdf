/* The comments list: which comments are shown and in what order. Kept apart from the window so that it can be tested. */
import { finders } from '@ustapdf/core';

export interface Comment { page: number; index: number; type: string; contents?: string; author?: string; modified?: string; url?: string; id?: string; color?: string; replyTo?: number; state?: string; filled?: boolean; rect: { x: number; y: number; width: number; height: number } }
export interface CommentView { sort: 'page' | 'date' | 'author' | 'type'; type: string; author: string; text: string }
export const DEFAULT_VIEW: CommentView = { sort: 'page', type: '', author: '', text: '' };

/** The types and authors there are to choose from, in alphabetical order. */
export function commentFacets(list: Comment[], locale?: string): { types: string[]; authors: string[] } {
  const sorted = (xs: (string | undefined)[]) => [...new Set(xs.filter((x): x is string => !!x))].sort((a, b) => a.localeCompare(b, locale));
  return { types: sorted(list.map((c) => c.type)), authors: sorted(list.map((c) => c.author)) };
}

/** A comment with what hangs on it: its replies (oldest first) and the status set last. */
export interface Thread extends Comment { replies: Comment[]; status?: { state: string; author?: string } }

/** Comments with their replies under them. A reply to a reply joins the same comment; one whose comment is gone stands alone. */
export function commentThreads(list: Comment[]): Thread[] {
  const at = new Map(list.map((c) => [`${c.page}:${c.index}`, c]));
  const root = (c: Comment): Comment | undefined => {
    let cur: Comment | undefined = c;
    for (let hops = 0; cur && cur.replyTo !== undefined && hops < 50; hops++) cur = at.get(`${cur.page}:${cur.replyTo}`);
    return cur && cur !== c ? cur : undefined;
  };
  const tops = new Map<Comment, Thread>();
  for (const c of list) if (c.replyTo === undefined || !root(c)) tops.set(c, { ...c, replyTo: undefined, replies: [] });
  const byDate = (a: Comment, b: Comment) => (a.modified ?? '').localeCompare(b.modified ?? '') || a.index - b.index;
  for (const c of [...list].sort(byDate)) {
    const top = c.replyTo === undefined ? undefined : tops.get(root(c)!);
    if (!top || tops.has(c)) continue;
    if (c.state) top.status = c.state === 'None' ? undefined : { state: c.state, author: c.author };
    else top.replies.push(c);
  }
  return [...tops.values()];
}

export function commentView<T extends Comment>(list: T[], v: CommentView, locale?: string): T[] {
  const q = finders.foldText(v.text.trim());
  const place = (a: T, b: T) => a.page - b.page || a.rect.y - b.rect.y || a.rect.x - b.rect.x || a.index - b.index;
  const out = list.filter((c) => (!v.type || c.type === v.type) && (!v.author || c.author === v.author)
    && (!q || finders.foldText(`${c.contents ?? ''} ${c.author ?? ''} ${c.url ?? ''} ${((c as Partial<Thread>).replies ?? []).map((r) => `${r.contents ?? ''} ${r.author ?? ''}`).join(' ')}`).includes(q)));
  return out.sort((a, b) =>
    v.sort === 'date' ? (b.modified ?? '').localeCompare(a.modified ?? '') || place(a, b) // newest first, undated last
      : v.sort === 'author' ? (a.author ?? '\uffff').localeCompare(b.author ?? '\uffff', locale) || place(a, b)
        : v.sort === 'type' ? a.type.localeCompare(b.type, locale) || place(a, b)
          : place(a, b));
}
