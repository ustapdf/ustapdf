import { PDFArray, PDFDocument, PDFName, PDFPage, degrees, PDFEmbeddedPage } from '@cantoo/pdf-lib';

/** pdf-lib cannot embed a page that has no content stream (e.g. a fresh blank page). */
function ensureContents(doc: PDFDocument, pages: PDFPage[]) {
  for (const p of pages) {
    if (!p.node.get(PDFName.of('Contents'))) p.node.set(PDFName.of('Contents'), doc.context.register(doc.context.flateStream('')));
  }
}
import { parsePages, uniqueSorted, PdfToolError, resolvePageSize, pageFrame } from '../util.js';
import { adoptCopiedFields, edit, load, pruneOrphanFields, save, setPageOrder, setPages } from './common.js';
import { clonePage, copyIn, readLabels, settleCopies, writeLabels } from './carry.js';

/** Merge several PDFs in order. `pages` optionally selects pages per input ("all" by default). */
export async function merge(inputs: { bytes: Uint8Array; pages?: string }[]): Promise<Uint8Array> {
  if (!inputs.length) throw new PdfToolError('Nothing to merge');
  const out = await PDFDocument.create();
  for (const [k, input] of inputs.entries()) {
    const src = await load(input.bytes);
    const idx = parsePages(input.pages, src.getPageCount());
    const copied = await copyIn(out, src, idx, k);
    copied.forEach((p) => out.addPage(p));
  }
  settleCopies(out);
  adoptCopiedFields(out);
  return save(out);
}

/** New document containing only the selected pages (in the given order; duplicates allowed). */
export async function extractPages(bytes: Uint8Array, pages: string): Promise<Uint8Array> {
  const src = await load(bytes);
  const idx = parsePages(pages, src.getPageCount());
  if (!idx.length) throw new PdfToolError('No pages selected');
  const out = await PDFDocument.create();
  const copied = await copyIn(out, src, idx);
  copied.forEach((p) => out.addPage(p));
  settleCopies(out);
  adoptCopiedFields(out);
  let t: string | undefined;
  try { t = src.getTitle(); } catch { /* malformed */ }
  if (t) out.setTitle(t);
  return save(out);
}

export type SplitMode =
  | { mode: 'ranges'; ranges: string[] }
  | { mode: 'every'; n: number }
  | { mode: 'single' };

/** Split into several documents. */
export async function split(bytes: Uint8Array, opts: SplitMode): Promise<{ pages: string; bytes: Uint8Array }[]> {
  const src = await load(bytes);
  const count = src.getPageCount();
  let groups: string[];
  if (opts.mode === 'ranges') groups = opts.ranges;
  else {
    const n = opts.mode === 'single' ? 1 : Math.max(1, Math.floor(opts.n));
    groups = [];
    for (let i = 1; i <= count; i += n) groups.push(n === 1 ? `${i}` : `${i}-${Math.min(count, i + n - 1)}`);
  }
  const results: { pages: string; bytes: Uint8Array }[] = [];
  for (const g of groups) results.push({ pages: g, bytes: await extractPages(bytes, g) });
  return results;
}

export async function deletePages(bytes: Uint8Array, pages: string): Promise<Uint8Array> {
  return edit(bytes, (doc) => {
    const idx = uniqueSorted(parsePages(pages, doc.getPageCount()));
    if (idx.length >= doc.getPageCount()) throw new PdfToolError('Cannot delete every page of a document');
    const gone = new Set(idx);
    setPageOrder(doc, Array.from({ length: doc.getPageCount() }, (_, i) => i).filter((i) => !gone.has(i)));
  });
}

/** Rotate pages. `angle` must be a multiple of 90. Relative by default (adds to current rotation). */
export async function rotatePages(bytes: Uint8Array, pages: string, angle: number, absolute = false): Promise<Uint8Array> {
  if (angle % 90 !== 0) throw new PdfToolError('Rotation must be a multiple of 90 degrees');
  return edit(bytes, (doc) => {
    for (const i of uniqueSorted(parsePages(pages, doc.getPageCount()))) {
      const p = doc.getPage(i);
      const base = absolute ? 0 : p.getRotation().angle;
      p.setRotation(degrees((((base + angle) % 360) + 360) % 360));
    }
  });
}

/**
 * Rebuild the page sequence. `order` lists 1-based source pages, e.g. [3,1,2] or "3,1-2".
 * Pages may repeat (duplication) or be omitted (removal).
 */
export async function reorderPages(bytes: Uint8Array, order: string | number[]): Promise<Uint8Array> {
  const src = await load(bytes);
  const idx = parsePages(order as any, src.getPageCount());
  if (!idx.length) throw new PdfToolError('Order is empty');
  const seen = new Set<number>();
  const hasDup = idx.some((i) => (seen.has(i) ? true : (seen.add(i), false)));
  if (!hasDup) {
    setPageOrder(src, idx);
    return save(src);
  }
  // the page itself stays, with every link and bookmark that leads to it; only the repeats are new
  const pages = [...src.getPages()], had = new Set<number>();
  setPages(src, idx.map((i) => (had.has(i) ? clonePage(src, pages[i]) : (had.add(i), pages[i]))), idx);
  return save(src);
}

/** Move the selected pages so that they start at 1-based position `to` of the resulting document. */
export async function movePages(bytes: Uint8Array, pages: string, to: number): Promise<Uint8Array> {
  const src = await load(bytes);
  const count = src.getPageCount();
  const sel = parsePages(pages, count);
  const selSet = new Set(sel);
  const rest = Array.from({ length: count }, (_, i) => i).filter((i) => !selSet.has(i));
  const pos = Math.max(0, Math.min(rest.length, to - 1));
  const order = [...rest.slice(0, pos), ...sel, ...rest.slice(pos)].map((i) => i + 1);
  return reorderPages(bytes, order);
}

export async function duplicatePages(bytes: Uint8Array, pages: string, copies = 1): Promise<Uint8Array> {
  const src = await load(bytes);
  const count = src.getPageCount();
  const sel = new Set(parsePages(pages, count));
  const order: number[] = [];
  for (let i = 0; i < count; i++) {
    order.push(i + 1);
    if (sel.has(i)) for (let c = 0; c < copies; c++) order.push(i + 1);
  }
  return reorderPages(bytes, order);
}

/** Insert blank page(s). `after` is 1-based (0 = at the beginning). Size defaults to neighbour page size. */
export async function insertBlankPages(bytes: Uint8Array, after: number, count = 1, size?: string | [number, number]): Promise<Uint8Array> {
  return edit(bytes, (doc) => {
    const n = doc.getPageCount();
    if (after < 0 || after > n) throw new PdfToolError(`"after" must be between 0 and ${n}`);
    let dims: [number, number];
    if (size) dims = resolvePageSize(size);
    else if (n) {
      const f = pageFrame(doc.getPage(Math.max(0, Math.min(n - 1, after - 1))));
      dims = [f.width, f.height];
    } else dims = resolvePageSize('A4');
    const labels = readLabels(doc);
    for (let i = 0; i < count; i++) doc.insertPage(after + i, dims);
    writeLabels(doc, labels, withNew(n, after, count));
  });
}

/** The sequence of the old pages with new ones (-1) between them. */
const withNew = (n: number, after: number, count: number) => [...Array.from({ length: after }, (_, i) => i), ...Array<number>(count).fill(-1), ...Array.from({ length: n - after }, (_, i) => after + i)];

/** Insert pages of another PDF at 1-based position `after` (0 = beginning). */
export async function insertPdf(bytes: Uint8Array, other: Uint8Array, after: number, pages?: string): Promise<Uint8Array> {
  const doc = await load(bytes);
  const src = await load(other);
  const n = doc.getPageCount();
  if (after < 0 || after > n) throw new PdfToolError(`"after" must be between 0 and ${n}`);
  const labels = readLabels(doc);
  const copied = await copyIn(doc, src, parsePages(pages, src.getPageCount()));
  copied.forEach((p, i) => doc.insertPage(after + i, p));
  settleCopies(doc);
  writeLabels(doc, labels, withNew(n, after, copied.length));
  adoptCopiedFields(doc);
  return save(doc);
}

/**
 * Crop pages. Margins are in points measured on the visible page (top/right/bottom/left),
 * or give an explicit visual rect {x, y, width, height} (top-left origin).
 */
export async function cropPages(
  bytes: Uint8Array,
  pages: string,
  crop: { top?: number; right?: number; bottom?: number; left?: number } | { x: number; y: number; width: number; height: number },
): Promise<Uint8Array> {
  return edit(bytes, (doc) => {
    for (const i of uniqueSorted(parsePages(pages, doc.getPageCount()))) {
      const page = doc.getPage(i);
      const f = pageFrame(page);
      let r: { x: number; y: number; width: number; height: number };
      if ('width' in crop) r = crop;
      else {
        const { top = 0, right = 0, bottom = 0, left = 0 } = crop;
        r = { x: left, y: top, width: f.width - left - right, height: f.height - top - bottom };
      }
      if (r.width <= 1 || r.height <= 1) throw new PdfToolError('Crop leaves no visible area');
      const [x1, y1, x2, y2] = f.rectToUser(r.x, r.y, r.width, r.height);
      page.setCropBox(x1, y1, x2 - x1, y2 - y1);
    }
  });
}

/**
 * Change page size. mode "fit" scales content proportionally and centres it,
 * "stretch" fills the new size, "canvas" keeps content at 100% and only changes the paper.
 * Note: pages are re-drawn, so annotations/links on resized pages are not kept.
 */
export async function resizePages(bytes: Uint8Array, pages: string, size: string | [number, number], mode: 'fit' | 'stretch' | 'canvas' = 'fit'): Promise<Uint8Array> {
  const doc = await load(bytes);
  const [W, H] = resolvePageSize(size);
  const idx = uniqueSorted(parsePages(pages, doc.getPageCount()));
  for (const i of idx) {
    const old = doc.getPage(i);
    const f = pageFrame(old);
    ensureContents(doc, [old]);
    const cb = old.getCropBox();
    const embedded = await doc.embedPage(old, { left: cb.x, bottom: cb.y, right: cb.x + cb.width, top: cb.y + cb.height });
    await embedded.embed(); // read now: the page is emptied below
    // the page stays the one that bookmarks, links and page numbers mean; only what is on it is new
    for (const k of ['Contents', 'Annots', 'Rotate', 'CropBox', 'BleedBox', 'TrimBox', 'ArtBox', 'UserUnit', 'Group', 'StructParents', 'Thumb']) old.node.delete(PDFName.of(k));
    old.node.set(PDFName.of('Rotate'), doc.context.obj(0));
    old.node.set(PDFName.of('Resources'), doc.context.obj({ Font: {}, XObject: {}, ExtGState: {} }));
    old.node.set(PDFName.of('MediaBox'), doc.context.obj([0, 0, W, H]));
    old.node.set(PDFName.of('CropBox'), doc.context.obj([0, 0, W, H]));
    const page = PDFPage.of(old.node, old.ref, doc);
    let sx = W / f.width;
    let sy = H / f.height;
    if (mode === 'fit') sx = sy = Math.min(sx, sy);
    if (mode === 'canvas') sx = sy = 1;
    const w = f.width * sx;
    const h = f.height * sy;
    const x = (W - w) / 2;
    const y = (H - h) / 2;
    // embedPage captures the unrotated crop box; rotate it into the visual orientation
    const r = f.rotation;
    const ew = embedded.width * (r % 180 ? sy : sx);
    const eh = embedded.height * (r % 180 ? sx : sy);
    const origin =
      r === 90 ? { x: x, y: y + h } : r === 180 ? { x: x + w, y: y + h } : r === 270 ? { x: x + w, y } : { x, y };
    page.drawPage(embedded, { x: origin.x, y: origin.y, width: ew, height: eh, rotate: degrees(-r) });
  }
  pruneOrphanFields(doc);
  return save(doc);
}

/** A page as a drawing that looks the way the page is shown: only its crop box, turned by its /Rotate. */
export interface ShownPage { page: PDFEmbeddedPage; /** size as shown, in points */ width: number; height: number }

/**
 * Embed a page as it is shown. pdf-lib's own embedPage takes the whole media box and ignores /Rotate,
 * so a cropped page came back with its cut-off part and a turned page lay on its side.
 */
export async function embedShown(out: PDFDocument, page: PDFPage): Promise<ShownPage> {
  const c = page.getCropBox(), m = page.getMediaBox();
  const left = Math.max(c.x, m.x), bottom = Math.max(c.y, m.y), right = Math.min(c.x + c.width, m.x + m.width), top = Math.min(c.y + c.height, m.y + m.height);
  const rot = ((page.getRotation().angle % 360) + 360) % 360;
  // page space → the shown page with its lower left corner at the origin
  const matrix: [number, number, number, number, number, number] = rot === 90 ? [0, -1, 1, 0, -bottom, right] : rot === 180 ? [-1, 0, 0, -1, right, top] : rot === 270 ? [0, 1, -1, 0, top, -left] : [1, 0, 0, 1, -left, -bottom];
  const e = await out.embedPage(page, { left, bottom, right, top }, matrix);
  const w = right - left, h = top - bottom;
  return rot % 180 ? { page: e, width: h, height: w } : { page: e, width: w, height: h };
}

/** Put several source pages on each sheet (2-up, 4-up, ...). */
export async function nUp(bytes: Uint8Array, perSheet: 2 | 4 | 6 | 8 | 9 | 16, size: string | [number, number] = 'A4-landscape', margin = 18): Promise<Uint8Array> {
  const src = await load(bytes);
  const out = await PDFDocument.create();
  const [W, H] = resolvePageSize(size);
  const grid: Record<number, [number, number]> = { 2: [2, 1], 4: [2, 2], 6: [3, 2], 8: [4, 2], 9: [3, 3], 16: [4, 4] };
  let [cols, rows] = grid[perSheet] ?? [2, 1];
  if (H > W && cols > rows) [cols, rows] = [rows, cols];
  const cw = (W - margin * (cols + 1)) / cols;
  const ch = (H - margin * (rows + 1)) / rows;
  ensureContents(src, src.getPages());
  const all: ShownPage[] = [];
  for (const p of src.getPages()) all.push(await embedShown(out, p));
  for (let i = 0; i < all.length; i += perSheet) {
    const sheet = out.addPage([W, H]);
    for (let k = 0; k < perSheet && i + k < all.length; k++) {
      const e = all[i + k];
      const c = k % cols;
      const r = Math.floor(k / cols);
      const s = Math.min(cw / e.width, ch / e.height);
      const w = e.width * s;
      const h = e.height * s;
      sheet.drawPage(e.page, {
        x: margin + c * (cw + margin) + (cw - w) / 2,
        y: H - margin - (r + 1) * ch - r * margin + (ch - h) / 2,
        xScale: s,
        yScale: s,
      });
    }
  }
  return save(out);
}

/** Reverse page order. */
export async function reversePages(bytes: Uint8Array): Promise<Uint8Array> {
  const src = await load(bytes);
  const n = src.getPageCount();
  return reorderPages(bytes, Array.from({ length: n }, (_, i) => n - i));
}

/** Draw a shown page centred in a box of the sheet. */
function placeIn(sheet: PDFPage, e: ShownPage, box: { x: number; y: number; w: number; h: number }) {
  const s = Math.min(box.w / e.width, box.h / e.height);
  sheet.drawPage(e.page, { x: box.x + (box.w - e.width * s) / 2, y: box.y + (box.h - e.height * s) / 2, xScale: s, yScale: s });
}

/**
 * Booklet imposition for saddle stitching (#15): two pages per sheet side, ordered so that the
 * printed sheets, folded and nested, read in order. Pages are padded with blanks to a multiple of
 * four. sheetsPerSignature splits a long document into several folded sections. binding 'right'
 * is for right-to-left documents. Output pages alternate front / back of each sheet: print
 * double-sided, flipping on the short edge.
 */
export async function booklet(bytes: Uint8Array, o: { size?: string | [number, number]; binding?: 'left' | 'right'; sheetsPerSignature?: number; margin?: number } = {}): Promise<{ bytes: Uint8Array; sheets: number; blanks: number }> {
  const src = await load(bytes);
  const pages = src.getPages();
  if (!pages.length) throw new PdfToolError('The document has no pages');
  ensureContents(src, pages);
  const out = await PDFDocument.create();
  const embedded: ShownPage[] = [];
  for (const p of pages) embedded.push(await embedShown(out, p));
  // sheet size: two source pages side by side, unless given
  const f = pageFrame(pages[0]);
  let [W, H] = o.size ? resolvePageSize(o.size) : [f.width * 2, f.height];
  if (H > W) [W, H] = [H, W];
  const margin = o.margin ?? 0;
  const per = o.sheetsPerSignature ? o.sheetsPerSignature * 4 : Math.ceil(pages.length / 4) * 4;
  let sheets = 0, blanks = 0;
  for (let start = 0; start < pages.length; start += per) {
    const count = Math.min(per, Math.ceil((pages.length - start) / 4) * 4);
    blanks += Math.max(0, start + count - pages.length);
    const at = (k: number) => (start + k < pages.length ? start + k : -1);
    for (let s = 0; s < count / 4; s++) {
      const sides: [number, number][] = [
        [at(count - 1 - 2 * s), at(2 * s)], // front: last … first
        [at(2 * s + 1), at(count - 2 - 2 * s)], // back
      ];
      for (let [left, right] of sides) {
        if (o.binding === 'right') [left, right] = [right, left];
        const sheet = out.addPage([W, H]);
        const cw = W / 2 - margin * 1.5;
        if (left >= 0) placeIn(sheet, embedded[left], { x: margin, y: margin, w: cw, h: H - 2 * margin });
        if (right >= 0) placeIn(sheet, embedded[right], { x: W / 2 + margin / 2, y: margin, w: cw, h: H - 2 * margin });
      }
      sheets++;
    }
  }
  return { bytes: await save(out), sheets, blanks };
}

/**
 * Overlay / underlay (#16): draw pages of another PDF over or under pages of this one, kept as
 * vector form XObjects. mode 'repeat' puts one page (sourcePage) on every selected page,
 * 'first' only on page 1, 'pages' matches page by page (page i of the other PDF on page i).
 */
export async function overlayPdf(bytes: Uint8Array, other: Uint8Array, o: { pages?: string; mode?: 'repeat' | 'first' | 'pages'; position?: 'over' | 'under'; sourcePage?: number; opacity?: number } = {}): Promise<{ bytes: Uint8Array; pages: number[] }> {
  const doc = await load(bytes);
  const ov = await load(other);
  const ovPages = ov.getPages();
  if (!ovPages.length) throw new PdfToolError('The overlay document has no pages');
  ensureContents(ov, ovPages);
  const targets = doc.getPages();
  const mode = o.mode ?? 'repeat';
  const idx = mode === 'first' ? [0] : parsePages(o.pages ?? 'all', targets.length);
  const sp = (o.sourcePage ?? 1) - 1;
  if (mode !== 'pages' && (sp < 0 || sp >= ovPages.length)) throw new PdfToolError(`The overlay document has ${ovPages.length} page(s); sourcePage ${sp + 1} does not exist`);
  const cache = new Map<number, ShownPage>();
  const done: number[] = [];
  for (const i of idx) {
    const k = mode === 'pages' ? i : sp;
    if (k >= ovPages.length) continue;
    if (!cache.has(k)) cache.set(k, await embedShown(doc, ovPages[k]));
    const e = cache.get(k)!;
    const page = targets[i];
    const fr = pageFrame(page);
    // fit the overlay page, as it is shown, into the page as it is shown, centred; then follow the page's own turn
    const s = Math.min(fr.width / e.width, fr.height / e.height);
    const vx = (fr.width - e.width * s) / 2, vyb = (fr.height - e.height * s) / 2;
    const u = fr.toUser(vx, fr.height - vyb);
    page.drawPage(e.page, { x: u.x, y: u.y, xScale: s, yScale: s, rotate: degrees(fr.rotation), opacity: o.opacity });
    if (o.position === 'under') {
      const contents = page.node.Contents();
      if (contents instanceof PDFArray && contents.size() > 1) {
        const last = contents.get(contents.size() - 1);
        contents.remove(contents.size() - 1);
        contents.insert(0, last);
      }
    }
    done.push(i + 1);
  }
  if (!done.length) throw new PdfToolError('No page received the overlay', { next: mode === 'pages' ? 'the overlay document has fewer pages than the selection' : 'check pages' });
  return { bytes: await save(doc), pages: done };
}
