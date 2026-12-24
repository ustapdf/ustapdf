/* Small pure helpers for things on a page: which picture lies under a point, and marked areas grouped by page. No DOM here. */
export interface Box { x: number; y: number; width: number; height: number }
export interface PagePicture extends Box { page: number; index: number }

/** The picture under a point of a page: the one drawn last (it lies on top). */
export function imageAt<T extends PagePicture>(list: T[], page: number, x: number, y: number): T | undefined {
  let hit: T | undefined;
  for (const i of list) if (i.page === page && x >= i.x && x <= i.x + i.width && y >= i.y && y <= i.y + i.height) hit = i;
  return hit;
}

export interface Mark { page: number; rect: Box }
/** Marked areas as the redact tool takes them: one entry per page, pages in order. */
export function groupAreas(marks: Mark[]): { page: number; rects: Box[] }[] {
  const by = new Map<number, Box[]>();
  for (const m of marks) by.set(m.page, [...(by.get(m.page) ?? []), m.rect]);
  return [...by].sort((a, b) => a[0] - b[0]).map(([page, rects]) => ({ page, rects }));
}

/** The pages argument of a crop: this page, all pages, or a range the user typed (undefined when the range is empty). */
export function cropPages(choice: 'this' | 'all' | 'range', page: number, range: string): string | undefined {
  if (choice === 'this') return String(page);
  if (choice === 'all') return 'all';
  const r = range.replace(/\s+/g, '');
  return /^\d+(-\d+)?(,\d+(-\d+)?)*$/.test(r) ? r : undefined;
}

/**
 * The box of a callout: sized for its words, put where the drag ended (on the far side from the target) and kept on
 * the page; `from` is the point of its edge the arrow starts at.
 */
export function calloutBox(text: string, size: number, tx: number, ty: number, bx: number, by: number, pageW: number, pageH: number): Box & { from: [number, number] } {
  const lines = text.split('\n'), longest = Math.max(...lines.map((l) => l.length), 4);
  const width = Math.min(Math.max(60, longest * size * 0.55 + 12), Math.max(60, pageW - 8)), height = Math.max(size * 1.6, lines.length * size * 1.3 + 8);
  // the box grows away from the target
  let x = bx >= tx ? bx : bx - width, y = by >= ty ? by : by - height;
  x = Math.min(Math.max(4, x), Math.max(4, pageW - width - 4)); y = Math.min(Math.max(4, y), Math.max(4, pageH - height - 4));
  // the arrow leaves from the point of the box's edge nearest the target
  const from: [number, number] = [Math.min(Math.max(tx, x), x + width), Math.min(Math.max(ty, y), y + height)];
  return { x, y, width, height, from };
}
