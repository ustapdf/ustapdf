/* The comments list: which comments are shown and in what order. Kept apart from the window so that it can be tested. */
export interface Comment { page: number; index: number; type: string; contents?: string; author?: string; modified?: string; url?: string; rect: { x: number; y: number; width: number; height: number } }
export interface CommentView { sort: 'page' | 'date' | 'author' | 'type'; type: string; author: string; text: string }
export const DEFAULT_VIEW: CommentView = { sort: 'page', type: '', author: '', text: '' };

/** The types and authors there are to choose from, in alphabetical order. */
export function commentFacets(list: Comment[], locale?: string): { types: string[]; authors: string[] } {
  const sorted = (xs: (string | undefined)[]) => [...new Set(xs.filter((x): x is string => !!x))].sort((a, b) => a.localeCompare(b, locale));
  return { types: sorted(list.map((c) => c.type)), authors: sorted(list.map((c) => c.author)) };
}

export function commentView(list: Comment[], v: CommentView, locale?: string): Comment[] {
  const q = v.text.trim().toLocaleLowerCase(locale);
  const place = (a: Comment, b: Comment) => a.page - b.page || a.rect.y - b.rect.y || a.rect.x - b.rect.x || a.index - b.index;
  const out = list.filter((c) => (!v.type || c.type === v.type) && (!v.author || c.author === v.author)
    && (!q || `${c.contents ?? ''} ${c.author ?? ''} ${c.url ?? ''}`.toLocaleLowerCase(locale).includes(q)));
  return out.sort((a, b) =>
    v.sort === 'date' ? (b.modified ?? '').localeCompare(a.modified ?? '') || place(a, b) // newest first, undated last
      : v.sort === 'author' ? (a.author ?? '\uffff').localeCompare(b.author ?? '\uffff', locale) || place(a, b)
        : v.sort === 'type' ? a.type.localeCompare(b.type, locale) || place(a, b)
          : place(a, b));
}
