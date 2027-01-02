import { PDFArray, PDFDict, PDFDocument, PDFFont, PDFName, PDFRef, PDFStream, degrees, popGraphicsState, pushGraphicsState, rgb, setCharacterSqueeze } from '@cantoo/pdf-lib';
import { readWords } from './ocrchoice.js';
import type { Engine, PagePixels, PageText, Rect, RenderOptions } from '../engine.js';
import { FontProvider, resolveFont } from '../fonts.js';
import { pageFrame, parsePages, PdfToolError, uniqueSorted } from '../util.js';
import { checkPages, collectGarbage, contentRefs, dropContent, load, loadToRead, pruneOrphanFields, save } from './common.js';
import { IDENTITY, apply, mul, num, type Matrix } from './contentstream.js';
import { pageGlyphs, rewriteGlyphs, setPageContent, type Glyph, type PageGlyphs } from './glyphs.js';
import { BlankFont, canDraw, RTL } from './blankfont.js';
import { DEFAULT_LANG, layoutWords, ocrLanguage, wellRead, type LaidWord } from './ocrlayout.js';
import { chooseFamily, slantOf, strokeOf, type Family, type Unit } from './ocrfont.js';
import { writtenOnScan } from './scan.js';
import { DEFAULT_KINDS, findKinds, textFinder, type Range } from './finders.js';

function needEngine(engine?: Engine): Engine {
  if (!engine) throw new PdfToolError('This operation needs the rendering engine, which is not available here', { next: 'use the UstaPDF MCP server or the editor, which include it' });
  return engine;
}

/* ------------------------------------------------------------------ text */

export async function extractText(engine: Engine | undefined, bytes: Uint8Array, pages?: string): Promise<{ page: number; text: string }[]> {
  const e = needEngine(engine);
  const count = await e.pageCount(bytes);
  const out: { page: number; text: string }[] = [];
  for (const i of parsePages(pages, count)) out.push({ page: i + 1, text: (await e.pageText(bytes, i + 1)).text });
  return out;
}

interface Indexed { full: string; map: { item: number; offset: number }[] }

/** Join text items into one searchable string, remembering where each character came from. */
function indexPage(pt: PageText, order: number[] = pt.items.map((_, k) => k)): Indexed {
  let full = '';
  const map: Indexed['map'] = [];
  order.forEach((k, at) => {
    const it = pt.items[k], prev = pt.items[order[at - 1]];
    if (prev) {
      const newLine = Math.abs(it.y - prev.y) > Math.max(it.height, prev.height) * 0.5;
      const gap = it.x - (prev.x + prev.width);
      if (newLine) { full += '\n'; map.push({ item: -1, offset: 0 }); }
      else if (gap > it.fontSize * 0.2 && !prev.str.endsWith(' ') && !it.str.startsWith(' ')) { full += ' '; map.push({ item: -1, offset: 0 }); }
    }
    for (let c = 0; c < it.str.length; c++) { full += it.str[c]; map.push({ item: k, offset: c }); }
  });
  return { full, map };
}

/**
 * The text of each column by itself, for a page that sets text side by side: read across the page, a phrase that
 * goes on in the next line of its column is cut by the words of the column beside it.
 */
function columnsOf(pt: PageText): Indexed[] {
  interface Seg { items: number[]; x0: number; x1: number; y: number; size: number; next?: Seg; follows?: boolean }
  const lines: { y: number; size: number; items: number[] }[] = [];
  const upright = pt.items.map((it, k) => ({ it, k })).filter(({ it }) => it.baseline !== undefined && it.str.trim()).sort((a, b) => a.it.baseline! - b.it.baseline!);
  for (const { it, k } of upright) {
    const l = lines[lines.length - 1];
    if (l && Math.abs(it.baseline! - l.y) < Math.min(it.fontSize, l.size) * 0.4) l.items.push(k); else lines.push({ y: it.baseline!, size: it.fontSize, items: [k] });
  }
  const segs = lines.map((l) => {
    const out: Seg[] = [];
    for (const k of l.items.sort((a, b) => pt.items[a].x - pt.items[b].x)) {
      const it = pt.items[k], s = out[out.length - 1];
      if (s && it.x - s.x1 < Math.max(s.size, it.fontSize) * 1.5) { s.items.push(k); s.x1 = Math.max(s.x1, it.x + it.width); } else out.push({ items: [k], x0: it.x, x1: it.x + it.width, y: l.y, size: it.fontSize });
    }
    return out;
  });
  // (hundreds of pieces side by side are a drawing, not columns)
  if (!segs.some((l) => l.length > 1) || segs.some((l) => l.length > 100)) return [];
  segs.forEach((line, i) => {
    for (const s of line) for (let j = i + 1; j < segs.length && !s.next; j++) {
      const gap = segs[j][0].y - s.y;
      if (gap > s.size * 2.2) break;
      if (gap < s.size * 0.5) continue;
      let best = 0;
      for (const t of segs[j]) {
        const over = (Math.min(s.x1, t.x1) - Math.max(s.x0, t.x0)) / Math.max(1, Math.min(s.x1 - s.x0, t.x1 - t.x0));
        if (over > 0.3 && over > best && Math.max(s.size, t.size) / Math.min(s.size, t.size) < 1.3) { best = over; s.next = t; }
      }
      if (s.next) s.next.follows = true;
    }
  });
  const out: Indexed[] = [];
  for (const s of segs.flat()) {
    if (s.follows) continue;
    const order: number[] = [];
    for (let t: Seg | undefined = s; t; t = t.next) order.push(...t.items);
    out.push(indexPage(pt, order));
  }
  return out;
}

/** The parts of a match: one per text run it touches, with the characters of that run it covers. */
interface Part { item: number; a: number; b: number }
function partsFor(pt: PageText, idx: Indexed, start: number, end: number): Part[] {
  const byItem = new Map<number, Part>();
  for (let i = start; i < end; i++) {
    const m = idx.map[i];
    if (!m || m.item < 0) continue;
    const p = byItem.get(m.item);
    if (p) p.b = m.offset + 1; else byItem.set(m.item, { item: m.item, a: m.offset, b: m.offset + 1 });
  }
  // the blank between two table cells can be a run of its own: there is nothing to take there
  const all = [...byItem.values()], words = all.filter((p) => pt.items[p.item].str.slice(p.a, p.b).trim());
  return words.length ? words : all;
}

/** Where a part lies when only the run's box is known: an estimate (the real font's widths are not known here). */
function estimate(pt: PageText, p: Part, measure?: (s: string) => number): Rect {
  const it = pt.items[p.item];
  let x0: number, x1: number;
  const total = measure ? measure(it.str) : 0;
  if (measure && total > 0) {
    x0 = (measure(it.str.slice(0, p.a)) / total) * it.width;
    x1 = (measure(it.str.slice(0, p.b)) / total) * it.width;
  } else {
    const len = it.str.length || 1;
    x0 = (it.width * p.a) / len;
    x1 = (it.width * p.b) / len;
  }
  return { x: Math.round((it.x + x0) * 10) / 10, y: it.y, width: Math.round((x1 - x0) * 10) / 10, height: it.height };
}

const inkChars = (t: string) => [...t.normalize('NFKC')].filter((ch) => !/\s/.test(ch));

/** What stands at one height of a page: where each run begins among the characters of the line, and the characters as drawn. */
interface Line { before: Map<PageText['items'][number], number>; drawn: { ch: string; g: Glyph }[] | undefined }
/** Runs and characters of the lines kept at one time. */
const KEEP_LINES = 1_500_000;
/** The lines of a page, each put together once however many matches it has. Runs and glyphs are kept by height, so that a page crowded with text does not read all of it for every line. */
class Lines {
  private runs: { it: PageText['items'][number]; at: number; y: number }[];
  private glyphs: { g: Glyph; y: number }[];
  private made = new Map<string, Line>();
  private kept = 0;
  constructor(pt: PageText, private pg: PageGlyphs) {
    this.runs = pt.items.flatMap((it, at) => (it.baseline !== undefined && it.str.trim() ? [{ it, at, y: it.baseline }] : [])).sort((a, b) => a.y - b.y);
    this.glyphs = pg.glyphs.filter((g) => g.upright && !pg.shows.get(g.op)?.invisible).map((g) => ({ g, y: g.baseline })).sort((a, b) => a.y - b.y);
  }

  private near<T extends { y: number }>(all: T[], y: number, tol: number): T[] {
    let lo = 0, hi = all.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (all[mid].y <= y - tol) lo = mid + 1; else hi = mid; }
    const out: T[] = [];
    for (; lo < all.length && all[lo].y < y + tol; lo++) if (Math.abs(all[lo].y - y) < tol) out.push(all[lo]);
    return out;
  }

  at(y: number, tol: number): Line {
    const key = `${y} ${tol}`;
    let line = this.made.get(key);
    if (line) return line;
    line = { before: new Map(), drawn: [] };
    let n = 0;
    for (const { it } of this.near(this.runs, y, tol).sort((a, b) => a.it.x - b.it.x || a.at - b.at)) { line.before.set(it, n); n += inkChars(it.str).length; }
    for (const { g } of this.near(this.glyphs, y, tol).sort((a, b) => a.g.x0 - b.g.x0)) {
      const u = this.pg.shows.get(g.op)?.font.unicode?.(g.code);
      if (u === undefined) { line.drawn = undefined; break; } // a glyph of this line cannot be read: no counting
      for (const ch of inkChars(u)) line.drawn!.push({ ch, g });
    }
    const size = (l: Line) => l.before.size + (l.drawn?.length ?? 0);
    this.kept += size(line);
    for (const [k, l] of this.made) { if (this.kept <= KEEP_LINES) break; this.made.delete(k); this.kept -= size(l); }
    this.made.set(key, line);
    return line;
  }
}

/**
 * Where the characters of a part really are: the glyphs the page content draws for them.
 * The part is found by counting: it is the n-th to m-th character of its line, in the text as extracted
 * and in the glyphs as drawn. Both must spell the same there, otherwise nothing is returned.
 */
function glyphExtent(pt: PageText, lines: Lines, p: Part): { x0: number; x1: number } | undefined {
  const it = pt.items[p.item];
  if (it.baseline === undefined) return undefined; // rotated: only the box of the run is known
  const want = inkChars(it.str.slice(p.a, p.b));
  if (!want.length) return undefined;
  const { before, drawn } = lines.at(it.baseline, Math.max(1.5, it.fontSize * 0.4)), from = before.get(it);
  if (from === undefined || !drawn) return undefined;
  const first = from + inkChars(it.str.slice(0, p.a)).length;
  let x0 = Infinity, x1 = -Infinity;
  for (let k = 0; k < want.length; k++) {
    const d = drawn[first + k];
    if (!d || d.ch.toLowerCase() !== want[k].toLowerCase()) return undefined;
    x0 = Math.min(x0, d.g.x0, d.g.x1); x1 = Math.max(x1, d.g.x0, d.g.x1);
  }
  return x1 > x0 ? { x0, x1 } : undefined;
}

export interface SearchHit {
  page: number; text: string; context: string;
  /** one box per text run the match touches */
  rects: Rect[];
  /** true: every box is measured from the glyphs the page draws. false: at least one is an estimate inside its run */
  exact: boolean;
  /** the whole runs the match lies in: what to remove when the match itself cannot be measured */
  runs: Rect[];
  /** baseline of each box (undefined for rotated text) */
  baselines: (number | undefined)[];
  /** character range in the text of the page */
  start: number; end: number;
}

export interface SearchOptions { /** the pattern is one of UstaPDF's own, not written by a user or a model: not checked for runaway repetition */ builtIn?: boolean; pages?: string; regex?: boolean; caseSensitive?: boolean; wholeWord?: boolean; /** stop after this many (no limit when left out) */ limit?: number; /** false: only as the page reads across, not each column by itself */ columns?: boolean }

export async function searchText(engine: Engine | undefined, bytes: Uint8Array, query: string, o: SearchOptions = {}): Promise<SearchHit[] & { truncated?: boolean }> {
  return findOnPages(engine, bytes, textFinder(query, o), o);
}

/** Everything a finder finds in the text of the pages, with the place of each match on its page. */
export async function findOnPages<R extends Range>(engine: Engine | undefined, bytes: Uint8Array, find: (text: string) => R[], o: { pages?: string; limit?: number; columns?: boolean } = {}): Promise<(SearchHit & Omit<R, 'start' | 'end'>)[] & { truncated?: boolean }> {
  const e = needEngine(engine);
  const count = await e.pageCount(bytes);
  const hits: (SearchHit & Omit<R, 'start' | 'end'>)[] & { truncated?: boolean } = [];
  // the page content is read only for pages that have a match
  let doc: Awaited<ReturnType<typeof load>> | undefined | null;
  const glyphsOf = async (page: number): Promise<PageGlyphs | undefined> => {
    if (doc === undefined) doc = await loadToRead(bytes).catch(() => null);
    if (!doc) return undefined;
    try { return pageGlyphs(doc, doc.getPage(page - 1)); } catch { return undefined; }
  };
  pages: for (const i of parsePages(o.pages, count)) {
    const pt = await e.pageText(bytes, i + 1);
    const idx = indexPage(pt);
    let lines: Lines | undefined | null = null;
    const found = find(idx.full).map((r) => ({ r, idx, parts: partsFor(pt, idx, r.start, r.end), from: r.start }));
    const taken = new Map<number, { a: number; b: number }[]>();
    const cols = o.columns !== false ? columnsOf(pt) : [];
    if (cols.length) for (const f of found) for (const p of f.parts) taken.set(p.item, [...taken.get(p.item) ?? [], p]);
    for (const col of cols) for (const r of find(col.full)) {
      const parts = partsFor(pt, col, r.start, r.end);
      const known = parts.every((p) => taken.get(p.item)?.some((q) => q.a <= p.a && q.b >= p.b));
      if (!known && parts.length) found.push({ r, idx: col, parts, from: idx.map.findIndex((m) => m.item === parts[0].item && m.offset === parts[0].a) });
    }
    for (const { r: { start: a, end: b, ...more }, idx: src, parts, from: s } of found.sort((x, y) => x.from - y.from)) {
      const text = src.full.slice(a, b), end = s + b - a;
      if (o.limit !== undefined && hits.length >= o.limit) { hits.truncated = true; break pages; }
      if (lines === null) { const pg = await glyphsOf(i + 1); lines = pg && new Lines(pt, pg); }
      let exact = parts.length > 0;
      const rects = parts.map((p) => {
        const est = estimate(pt, p, e.measureText?.bind(e));
        const g = lines ? glyphExtent(pt, lines, p) : undefined;
        if (!g) { exact = false; return est; }
        return { x: Math.round(g.x0 * 10) / 10, y: est.y, width: Math.round((g.x1 - g.x0) * 10) / 10, height: est.height };
      });
      hits.push({
        ...more,
        page: i + 1, text,
        context: src.full.slice(Math.max(0, a - 40), Math.min(src.full.length, b + 40)).replace(/\s+/g, ' '),
        rects, exact,
        runs: parts.map((p) => { const it = pt.items[p.item]; return { x: it.x, y: it.y, width: it.width, height: it.height }; }),
        baselines: parts.map((p) => pt.items[p.item].baseline),
        start: s, end,
      });
    }
  }
  return hits;
}

/* ------------------------------------------------------------------ sensitive data */

export async function findSensitive(engine: Engine | undefined, bytes: Uint8Array, kinds: readonly string[] = DEFAULT_KINDS, pages?: string): Promise<(SearchHit & { kind: string })[]> {
  findKinds('', kinds); // an unknown kind is an error, also in a document without text
  return findOnPages(engine, bytes, (t) => findKinds(t, kinds), { pages });
}

/* ------------------------------------------------------------------ raster replacement (redaction, compression) */

/**
 * Text kept outside the page content that describes it: struct elements of the tagged-PDF tree
 * whose page is one of `pages` lose their alternate / actual / expansion text and title.
 */
function scrubStructure(doc: Awaited<ReturnType<typeof load>>, pages: Set<string>) {
  const root = doc.catalog.lookupMaybe(PDFName.of('StructTreeRoot'), PDFDict);
  if (!root) return;
  const seen = new Set<unknown>();
  const visit = (o: unknown, depth: number) => {
    if (depth > 256) return;
    const d = o instanceof PDFRef ? doc.context.lookup(o) : o;
    if (!(d instanceof PDFDict) && !(d instanceof PDFArray)) return;
    if (seen.has(d)) return;
    seen.add(d);
    if (d instanceof PDFArray) { for (const v of d.asArray()) visit(v, depth + 1); return; }
    const pg = d.get(PDFName.of('Pg'));
    if (pg instanceof PDFRef && pages.has(pg.toString())) for (const k of ['Alt', 'ActualText', 'E', 'T']) d.delete(PDFName.of(k));
    const kids = d.get(PDFName.of('K'));
    if (kids) visit(kids, depth + 1);
  };
  visit(root.get(PDFName.of('K')), 0);
}

/**
 * What a page keeps beside its content that can still show what was taken out of it: its thumbnail
 * (a small picture of the page as it was) and the private data of the program that made it.
 * Every way of redacting a page goes through here.
 */
function dropPageLeftovers(node: PDFDict) {
  for (const k of ['Thumb', 'PieceInfo']) node.delete(PDFName.of(k));
}

async function replaceWithRaster(bytes: Uint8Array, engine: Engine, pages: Map<number, RenderOptions & { adjust?: (px: Uint8ClampedArray) => void }>, o: { metadata?: boolean } = {}): Promise<Uint8Array> {
  const doc = await load(bytes);
  const ctx = doc.context;
  const done = new Set<string>();
  const old = [...pages.keys()].flatMap((i) => contentRefs(doc, doc.getPage(i).node));
  for (const [i, ro] of pages) {
    let img;
    if (ro.adjust && engine.renderPixels && engine.encodePixels) {
      // pixel changes (colour adjustments) between rendering and encoding
      const px = await engine.renderPixels(bytes, i + 1, { dpi: ro.dpi, annotations: true, maxPixels: 6000 });
      ro.adjust(px.data);
      img = await doc.embedJpg(await engine.encodePixels(px, 'image/jpeg'));
    } else {
      const r = await engine.renderPage(bytes, i + 1, { annotations: true, ...ro });
      img = r.mimeType === 'image/jpeg' ? await doc.embedJpg(r.data) : await doc.embedPng(r.data);
    }
    const page = doc.getPage(i);
    const f = pageFrame(page);
    const W = +f.width.toFixed(3), H = +f.height.toFixed(3);
    // Keep the page object (so bookmarks/links pointing to it stay valid) but replace everything drawn on it.
    const node = page.node;
    for (const k of ['Annots', 'CropBox', 'TrimBox', 'BleedBox', 'ArtBox', 'Rotate', 'Group', 'B', 'Metadata', 'StructParents', 'AA']) node.delete(PDFName.of(k));
    dropPageLeftovers(node);
    node.set(PDFName.of('MediaBox'), ctx.obj([0, 0, W, H]));
    node.set(PDFName.of('Resources'), ctx.obj({ XObject: { Im0: img.ref } }));
    node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(`q ${W} 0 0 ${H} 0 0 cm /Im0 Do Q`)));
    done.add(page.ref.toString());
  }
  // form fields whose widgets were on these pages (their values), text describing the old content
  pruneOrphanFields(doc);
  scrubStructure(doc, done);
  if (o.metadata) {
    const info = (doc as any).getInfoDict() as PDFDict;
    for (const k of ['Title', 'Author', 'Subject', 'Keywords']) info.delete(PDFName.of(k));
    doc.catalog.delete(PDFName.of('Metadata'));
  }
  // the old page streams, fonts and images are now unreferenced: drop them from the file
  dropContent(doc, old);
  collectGarbage(doc);
  return save(doc);
}

/* ------------------------------------------------------------------ redaction */

const overlap = (a0: number, a1: number, b0: number, b1: number) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
const touches = (r: Rect, x0: number, y0: number, x1: number, y1: number) => x1 > r.x && x0 < r.x + r.width && y1 > r.y && y0 < r.y + r.height;

/** What taking the areas out of one page means: its content without them, or why that cannot be done safely. */
interface RemovalPlan { content: string; annots: Set<number>; cleared: Rect[] }

/**
 * Remove what lies in the areas from the page itself: the glyphs there are taken out of the content
 * and the notes there are dropped. That is only safe when nothing else is drawn in the areas, so the
 * content is walked and the place of every picture and drawing is worked out; a plain filled rectangle
 * that covers an area whole (a page or cell background) says nothing and may stay. Anything else there,
 * or anything whose place cannot be worked out, gives a reason instead of a plan.
 */
function removalPlan(doc: Awaited<ReturnType<typeof load>>, pageIndex: number, rects: Rect[]): RemovalPlan | string {
  const page = doc.getPage(pageIndex);
  const frame = pageFrame(page);
  let pg: PageGlyphs;
  try { pg = pageGlyphs(doc, page); } catch { return 'its content could not be read'; }
  // letters that are free drawings can show more than their place says: not safe enough for removal
  if (pg.opaque || [...pg.shows.values()].some((s) => s.font.drawn)) return 'it has text in a font whose letters cannot be placed';
  const res = page.node.Resources();
  const xobjects = res?.lookupMaybe(PDFName.of('XObject'), PDFDict);
  const props = res?.lookupMaybe(PDFName.of('Properties'), PDFDict);
  const hit = (pts: [number, number][], pad = 0) => {
    if (!pts.length) return undefined;
    const v = pts.map(([x, y]) => frame.toVisual(x, y));
    const x0 = Math.min(...v.map((q) => q.x)) - pad, x1 = Math.max(...v.map((q) => q.x)) + pad, y0 = Math.min(...v.map((q) => q.y)) - pad, y1 = Math.max(...v.map((q) => q.y)) + pad;
    const on = rects.filter((r) => touches(r, x0, y0, x1, y1));
    return on.length ? { on, covers: on.every((r) => x0 <= r.x && y0 <= r.y && x1 >= r.x + r.width && y1 >= r.y + r.height) } : undefined;
  };
  // one rectangle with its sides along the page's: written as `re`, or as four corners joined by lines
  const isBox = (pts: [number, number][], shape: string[]) => {
    const one = shape.length === 1 && shape[0] === 're';
    const drawn = shape[0] === 'm' && shape.slice(1).every((c, k) => c === 'l' || (c === 'h' && k === shape.length - 2)) && shape.filter((c) => c === 'l').length >= 3;
    if (!one && !drawn) return false;
    const eq = (a: number, b: number) => Math.abs(a - b) < 0.01;
    const c = pts.length === 5 && eq(pts[4][0], pts[0][0]) && eq(pts[4][1], pts[0][1]) ? pts.slice(0, 4) : pts;
    return c.length === 4 && c.every((q, k) => { const nx = c[(k + 1) % 4]; return eq(q[0], nx[0]) !== eq(q[1], nx[1]); });
  };
  let ctm: Matrix = [...IDENTITY] as Matrix;
  const stack: { ctm: Matrix; pattern: boolean; lw: number }[] = [];
  let path: [number, number][] = [], shape: string[] = [], pattern = false, lw = 1, at: [number, number] = [0, 0];
  const unit = (m: Matrix): [number, number][] => [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => apply(m, x, y));
  for (const op of pg.ops) {
    const a = op.operands, n = (k: number, d = 0) => num(a[k], d);
    const add = (x: number, y: number) => { at = [x, y]; path.push(apply(ctm, x, y)); };
    switch (op.op) {
      case 'q': stack.push({ ctm, pattern, lw }); break;
      case 'Q': { const t = stack.pop(); if (t) ({ ctm, pattern, lw } = t); break; }
      case 'cm': ctm = mul([n(0, 1), n(1), n(2), n(3, 1), n(4), n(5)], ctm); break;
      case 'w': lw = n(0, 1); break;
      case 'cs': pattern = a[0]?.text === '/Pattern'; break;
      case 'g': case 'rg': case 'k': pattern = false; break;
      case 'sc': case 'scn': if (a[a.length - 1]?.kind === 'name') pattern = true; break;
      case 'm': case 'l': add(n(0), n(1)); shape.push(op.op); break;
      case 'c': add(n(0), n(1)); add(n(2), n(3)); add(n(4), n(5)); shape.push('c'); break;
      case 'v': case 'y': add(n(0), n(1)); add(n(2), n(3)); shape.push('c'); break;
      case 'h': shape.push('h'); break;
      case 're': { const [x, y, w, h] = [n(0), n(1), n(2), n(3)]; add(x, y); add(x + w, y); add(x + w, y + h); add(x, y + h); at = [x, y]; shape.push('re'); break; }
      case 'n': path = []; shape = []; break;
      case 'S': case 's': case 'f': case 'F': case 'f*': case 'B': case 'B*': case 'b': case 'b*': {
        const fillOnly = op.op === 'f' || op.op === 'F' || op.op === 'f*';
        const h = hit(path, fillOnly ? 0 : (lw * Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]))) / 2 + 0.5);
        // a flat rectangle that covers the area whole is a background: nothing is to be read from it
        if (h && !(fillOnly && !pattern && h.covers && isBox(path, shape))) return 'a line or drawing lies in the area';
        path = []; shape = [];
        break;
      }
      case 'sh': return 'a colour gradient is drawn on it';
      case 'BI': if (hit(unit(ctm))) return 'a picture lies in the area'; break;
      case 'Do': {
        const x = xobjects?.lookup(PDFName.of(a[0]?.text.slice(1) ?? ''));
        const d = x instanceof PDFStream ? x.dict : undefined;
        if (!d) return 'a part of it could not be read';
        if (d.get(PDFName.of('Subtype')) === PDFName.of('Image')) { if (hit(unit(ctm))) return 'a picture lies in the area'; break; }
        // a group of drawing: its box says where it can draw
        const nums = (k: string) => { const v = d.lookup(PDFName.of(k)); return v instanceof PDFArray ? v.asArray().map((q) => Number(String(doc.context.lookup(q)))) : undefined; };
        const bb = nums('BBox'), fm = nums('Matrix') ?? [1, 0, 0, 1, 0, 0];
        if (!bb || bb.length !== 4 || fm.length !== 6 || [...bb, ...fm].some((q) => !Number.isFinite(q))) return 'a part of it could not be read';
        const m = mul(fm as Matrix, ctm);
        if (hit([[bb[0], bb[1]], [bb[2], bb[1]], [bb[0], bb[3]], [bb[2], bb[3]]].map(([px, py]) => apply(m, px, py)))) return 'a group of drawing or text lies in the area';
        break;
      }
      case 'BDC': case 'DP': {
        // words kept beside the drawing (what a screen reader says) can repeat what is removed
        const p = a[1];
        const named = p?.kind === 'name' ? props?.lookup(PDFName.of(p.text.slice(1))) : undefined;
        const says = (d: unknown) => d instanceof PDFDict && ['ActualText', 'Alt', 'E'].some((k) => d.has(PDFName.of(k)));
        if (/\/(ActualText|Alt|E)\b/.test(p?.kind === 'dict' ? p.text : '') || says(named)) return 'it carries replacement text for its content';
        break;
      }
    }
  }
  // glyphs: a letter goes when a real part of it is in an area (a fifth of its width and of its height)
  const remove = new Map<number, Set<number>>();
  const cleared: Rect[] = [];
  for (const g of pg.glyphs) {
    const s = Math.abs(g.size) || 1;
    const box = g.upright ? { x0: g.x0, x1: g.x1, y0: g.baseline - s * 0.75, y1: g.baseline + s * 0.25 } : { x0: g.ox - s, x1: g.ox + s, y0: g.oy - s, y1: g.oy + s };
    const inside = rects.some((r) => {
      if (!g.upright) return touches(r, box.x0, box.y0, box.x1, box.y1);
      const w = box.x1 - box.x0;
      const ox = w > 0.01 ? overlap(box.x0, box.x1, r.x, r.x + r.width) / w : (box.x0 >= r.x && box.x0 <= r.x + r.width ? 1 : 0);
      return ox > 0.2 && overlap(box.y0, box.y1, r.y, r.y + r.height) / (box.y1 - box.y0) > 0.2;
    });
    if (!inside) continue;
    (remove.get(g.op) ?? remove.set(g.op, new Set()).get(g.op)!).add(g.idx);
    cleared.push({ x: box.x0 - s * 0.3, y: g.upright ? g.baseline - s * 1.15 : box.y0, width: box.x1 - box.x0 + s * 0.6, height: g.upright ? s * 1.6 : box.y1 - box.y0 });
  }
  // notes, links and form fields that reach into an area go whole
  const annots = new Set<number>();
  const list = page.node.Annots();
  list?.asArray().forEach((ref, k) => {
    const d = doc.context.lookup(ref);
    const rc = d instanceof PDFDict ? d.lookup(PDFName.of('Rect')) : undefined;
    const v = rc instanceof PDFArray ? rc.asArray().map((q) => Number(String(doc.context.lookup(q)))) : [];
    if (v.length !== 4 || v.some((q) => !Number.isFinite(q))) { annots.add(k); return; }
    const p0 = frame.toVisual(v[0], v[1]), p1 = frame.toVisual(v[2], v[3]);
    const x0 = Math.min(p0.x, p1.x), x1 = Math.max(p0.x, p1.x), y0 = Math.min(p0.y, p1.y), y1 = Math.max(p0.y, p1.y);
    if (rects.some((r) => touches(r, x0, y0, x1, y1))) { annots.add(k); cleared.push({ x: x0 - 1, y: y0 - 1, width: x1 - x0 + 2, height: y1 - y0 + 2 }); }
  });
  return { content: `q\n${rewriteGlyphs(pg, { remove, shift: new Map() })}\nQ`, annots, cleared };
}

/** Put a plan into the page; black: also paint the areas. */
function applyRemoval(doc: Awaited<ReturnType<typeof load>>, pageIndex: number, plan: RemovalPlan, black: Rect[] | undefined) {
  const page = doc.getPage(pageIndex);
  const frame = pageFrame(page);
  const f = (v: number) => (Math.round(v * 1000) / 1000).toString();
  const boxes = (black ?? []).map((r) => { const [x0, y0, x1, y1] = frame.rectToUser(r.x, r.y, r.width, r.height); return `${f(x0)} ${f(y0)} ${f(x1 - x0)} ${f(y1 - y0)} re`; });
  setPageContent(doc, page, boxes.length ? `${plan.content}\nq 0 g\n${boxes.join('\n')}\nf Q` : plan.content);
  const list = page.node.Annots();
  if (list) for (let k = list.size() - 1; k >= 0; k--) if (plan.annots.has(k)) list.remove(k);
  dropPageLeftovers(page.node);
}

/**
 * Has the removal done what it must, and nothing else? Looked at in the picture of the page before the
 * areas are painted: every area is one flat colour (nothing is left to read under the paint), and outside
 * the areas and the removed letters the page looks as it did. beside: where strokes of the next lines
 * reach into an area (their letters stay in the page, so what is seen there is theirs).
 */
function removalHolds(before: PagePixels, after: PagePixels, rects: Rect[], cleared: Rect[], beside: Rect[] = []): string | undefined {
  if (before.width !== after.width || before.height !== after.height) return 'the page changed size';
  const { width: W, height: H, scale } = after;
  const span = (r: Rect, grow: number) => ({
    x0: Math.max(0, Math.floor((r.x - grow) * scale)), x1: Math.min(W, Math.ceil((r.x + r.width + grow) * scale)),
    y0: Math.max(0, Math.floor((r.y - grow) * scale)), y1: Math.min(H, Math.ceil((r.y + r.height + grow) * scale)),
  });
  for (const r of rects) {
    const s = span(r, -Math.min(0.75, r.width / 4, r.height / 4));
    const counts = new Map<number, number>();
    for (let y = s.y0; y < s.y1; y++) for (let x = s.x0; x < s.x1; x++) { const i = (y * W + x) * 4, k = ((after.data[i] >> 3) << 10) | ((after.data[i + 1] >> 3) << 5) | (after.data[i + 2] >> 3); counts.set(k, (counts.get(k) ?? 0) + 1); }
    let bk = 0, best = -1;
    for (const [k, n] of counts) if (n > best) { best = n; bk = k; }
    const bg = [((bk >> 10) & 31) * 8 + 4, ((bk >> 5) & 31) * 8 + 4, (bk & 31) * 8 + 4];
    const theirs = beside.filter((b) => touches(b, r.x, r.y, r.x + r.width, r.y + r.height)).map((b) => span(b, 0.5));
    for (let y = s.y0; y < s.y1; y++) for (let x = s.x0; x < s.x1; x++) {
      const i = (y * W + x) * 4;
      if (theirs.some((b) => x >= b.x0 && x < b.x1 && y >= b.y0 && y < b.y1)) continue;
      if (Math.abs(after.data[i] - bg[0]) + Math.abs(after.data[i + 1] - bg[1]) + Math.abs(after.data[i + 2] - bg[2]) > 36) return 'something is still drawn in the area';
    }
  }
  const mask = new Uint8Array(W * H);
  for (const r of [...rects, ...cleared]) { const s = span(r, 1.5); for (let y = s.y0; y < s.y1; y++) mask.fill(1, y * W + s.x0, y * W + s.x1); }
  let changed = 0;
  for (let p = 0; p < W * H; p++) {
    if (mask[p]) continue;
    const i = p * 4;
    if (Math.abs(after.data[i] - before.data[i]) + Math.abs(after.data[i + 1] - before.data[i + 1]) + Math.abs(after.data[i + 2] - before.data[i + 2]) > 60 && ++changed > 8) return 'the page would look different outside the area';
  }
  return undefined;
}

/**
 * True redaction: what lies in the areas is removed from the file and the areas are painted black.
 *
 * Where only text (and notes) lie in the areas, the letters are taken out of the page and everything
 * else on it stays as it was: text stays text, drawings stay sharp. The result is checked in the
 * picture of the page before it is accepted. Where a picture or drawing lies in an area, or the check
 * does not hold, the whole page is replaced by an image of itself with the areas painted, as the only
 * way that is sure to leave nothing behind; `pictures` names those pages and says why.
 *
 * The form fields and tagged-PDF text of the pages are removed too. metadata (default true) also clears
 * the document title, author, subject, keywords and XMP, which often repeat what was redacted.
 */
export async function redact(engine: Engine | undefined, bytes: Uint8Array, areas: RedactArea[], dpi = 200, o: { metadata?: boolean; picture?: boolean } = {}): Promise<{ bytes: Uint8Array; pages: number[]; grown: number; open: number; pictures: { page: number; why: string }[] }> {
  const e = needEngine(engine);
  const byPage = new Map<number, { given: Rect[]; text: Rect[] }>();
  const count = await e.pageCount(bytes);
  for (const a of areas) {
    const i = parsePages(a.page, count)[0];
    const p = byPage.get(i) ?? { given: [], text: [] };
    (a.text ? p.text : p.given).push(...a.rects);
    byPage.set(i, p);
  }
  if (!byPage.size) throw new PdfToolError('Nothing to redact');
  let grown = 0, open = 0;
  const all = new Map<number, Rect[]>(), beside = new Map<number, Rect[]>();
  for (const [i, p] of byPage) {
    const rects = [...p.given];
    if (p.text.length) {
      // text: the box is fitted to what is drawn there, so that no stroke of it stays outside
      if (!e.renderPixels) throw new PdfToolError('Redacting text needs pixel rendering, which is not available here', { next: 'give the areas to remove as rects (areas) instead' });
      const px = await e.renderPixels(bytes, i + 1, { dpi, annotations: true, maxPixels: 6000 });
      const lines = (await e.pageText(bytes, i + 1)).items;
      for (const r of p.text) {
        const room = roomFor(r, lines);
        if (room.beside.length) beside.set(i, [...(beside.get(i) ?? []), ...room.beside]);
        const g = fitToInk(px, r, room);
        if (g.grew) grown++;
        if (g.open) open++;
        rects.push(g.rect);
      }
    }
    all.set(i, rects);
  }
  const metadata = o.metadata ?? true;
  const why = new Map<number, string>();
  let out = bytes;
  if (o.picture || !e.renderPixels) for (const i of all.keys()) why.set(i, o.picture ? 'asked for' : 'the page cannot be checked here');
  else {
    // 1. what can be taken out of the page itself, 2. checked in the picture before painting, 3. written with the paint
    const plans = new Map<number, RemovalPlan>();
    const trial = await load(bytes);
    for (const [i, rects] of all) {
      let plan: RemovalPlan | string;
      try { plan = removalPlan(trial, i, rects); } catch { plan = 'its content could not be read'; }
      if (typeof plan === 'string') why.set(i, plan); else { plans.set(i, plan); applyRemoval(trial, i, plan, undefined); }
    }
    if (plans.size) {
      const trialBytes = await save(trial);
      for (const [i, plan] of [...plans]) {
        let bad: string | undefined;
        try {
          const before = await e.renderPixels(bytes, i + 1, { dpi: 110, annotations: true, maxPixels: 6000 });
          const after = await e.renderPixels(trialBytes, i + 1, { dpi: 110, annotations: true, maxPixels: 6000 });
          bad = removalHolds(before, after, all.get(i)!, plan.cleared, beside.get(i));
        } catch { bad = 'the result could not be checked'; }
        if (bad) { why.set(i, bad); plans.delete(i); }
      }
    }
    if (plans.size) {
      const doc = await load(bytes);
      const done = new Set<string>();
      const old = [...plans.keys()].flatMap((i) => contentRefs(doc, doc.getPage(i).node));
      for (const [i, plan] of plans) { applyRemoval(doc, i, plan, all.get(i)!); done.add(doc.getPage(i).ref.toString()); }
      pruneOrphanFields(doc);
      scrubStructure(doc, done);
      if (metadata) {
        const info = (doc as any).getInfoDict() as PDFDict;
        for (const k of ['Title', 'Author', 'Subject', 'Keywords']) info.delete(PDFName.of(k));
        doc.catalog.delete(PDFName.of('Metadata'));
      }
      dropContent(doc, old);
      collectGarbage(doc);
      out = await save(doc);
    }
  }
  if (why.size) out = await replaceWithRaster(out, e, new Map([...why.keys()].map((i) => [i, { dpi, redact: all.get(i)!, format: 'png' as const }])), { metadata });
  const sorted = (v: Iterable<number>) => [...v].map((i) => i + 1).sort((a, b) => a - b);
  return { bytes: out, pages: sorted(all.keys()), grown, open, pictures: sorted(why.keys()).map((page) => ({ page, why: why.get(page - 1)! })) };
}

/** Take what lies outside the visible part out of cropped pages. pages: those where something was there. */
export async function dropOutside(engine: Engine | undefined, bytes: Uint8Array, pages?: string): Promise<{ bytes: Uint8Array; pages: number[] }> {
  const e = needEngine(engine);
  const doc = await load(bytes);
  // the whole sheet is looked at, with the strips around the visible part as the areas
  const crops = new Map<number, { crop: [number, number, number, number]; seen: Rect; height: number }>(), areas: RedactArea[] = [];
  for (const i of uniqueSorted(parsePages(pages, doc.getPageCount()))) {
    const page = doc.getPage(i), c = page.getCropBox(), m = page.getMediaBox();
    if (c.x <= m.x + 0.01 && c.y <= m.y + 0.01 && c.x + c.width >= m.x + m.width - 0.01 && c.y + c.height >= m.y + m.height - 0.01) continue;
    page.setCropBox(m.x, m.y, m.width, m.height);
    const f = pageFrame(page), a = f.toVisual(c.x, c.y), b = f.toVisual(c.x + c.width, c.y + c.height);
    const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x), y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y);
    crops.set(i, { crop: [c.x, c.y, c.width, c.height], seen: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 }, height: f.height });
    const strips = [{ x: 0, y: 0, width: f.width, height: y0 }, { x: 0, y: y1, width: f.width, height: f.height - y1 }, { x: 0, y: y0, width: x0, height: y1 - y0 }, { x: x1, y: y0, width: f.width - x1, height: y1 - y0 }];
    areas.push({ page: i + 1, rects: strips.filter((r) => r.width > 0.5 && r.height > 0.5) });
  }
  const real = areas.filter((a) => a.rects.length);
  if (!real.length) return { bytes, pages: [] };
  const r = await redact(e, await save(doc), real, 200, { metadata: false });
  const done = await load(r.bytes);
  const pictures = new Set(r.pictures.map((p) => p.page - 1));
  for (const [i, { crop, seen, height }] of crops) {
    // a page that became a picture is laid out anew: upright, from its lower left corner
    if (pictures.has(i)) done.getPage(i).setCropBox(seen.x, height - seen.y - seen.height, seen.width, seen.height);
    else done.getPage(i).setCropBox(...crop);
  }
  return { bytes: await save(done), pages: r.pages };
}

/** An area to redact. text: the rects are boxes of text found by search; they are fitted to the ink before painting. */
export interface RedactArea { page: number; rects: Rect[]; text?: boolean }

/** Refuses a document of which a page cannot be read for writing. */
export async function checkRedactable(engine: Engine | undefined, bytes: Uint8Array) {
  checkPages(await loadToRead(bytes), engine ? await engine.pageCount(bytes) : undefined);
}

/** What to remove for a search hit: its measured boxes, or the whole runs it lies in when it could not be measured. */
export const redactRects = (h: SearchHit): Rect[] => (h.exact ? h.rects : h.runs);

/**
 * How far the box of a text may reach up and down without taking letters of the lines beside it. A "ğ" of the
 * line above comes down to the capitals of this one, so following the ink alone runs on into that line.
 * The box may cover the strokes that hang in between, not the letters themselves.
 */
function roomFor(r: Rect, items: PageText['items']): { top?: number; bottom?: number; beside: Rect[] } {
  const near = items.filter((t) => t.baseline !== undefined && t.str.trim() && t.x < r.x + r.width && t.x + t.width > r.x);
  const mid = r.y + r.height / 2;
  const off = (t: (typeof near)[number]) => Math.abs(t.y + t.height / 2 - mid);
  const own = near.slice().sort((a, b) => off(a) - off(b))[0];
  if (!own || off(own) > own.height * 0.6) return { beside: [] };
  let top: number | undefined, bottom: number | undefined;
  const beside: Rect[] = [];
  for (const t of near) {
    const d = t.baseline! - own.baseline!, s = t.fontSize;
    if (Math.abs(d) < own.fontSize * 0.5) continue; // the same line (an index or exponent moves with it)
    if (d < 0) { top = Math.max(top ?? -Infinity, t.baseline! + s * 0.06); beside.push({ x: t.x - 1, y: t.baseline!, width: t.width + 2, height: s * 0.34 }); }
    else { bottom = Math.min(bottom ?? Infinity, t.baseline! - s * 0.57); beside.push({ x: t.x - 1, y: t.baseline! - s * 1.1, width: t.width + 2, height: s * 0.55 }); }
  }
  // lines set over each other: the text itself comes first
  if (top !== undefined) top = Math.min(top, own.baseline! - own.fontSize * 0.6);
  if (bottom !== undefined) bottom = Math.max(bottom, own.baseline! + own.fontSize * 0.05);
  return { top, bottom, beside };
}

/**
 * Grow a text box until no ink touches its edges: descenders, accents and strokes that reach past the
 * box the text extraction reports. Each side stops at the first clear row or column, or after one box
 * height (text set so tight that the lines touch); `open` says ink was still there when it stopped.
 */
export function fitToInk(px: PagePixels, r: Rect, room: { top?: number; bottom?: number; beside?: Rect[] } = {}): { rect: Rect; grew: boolean; open: boolean } {
  const { width: W, height: H, data, scale, region } = px;
  const clampX = (v: number) => Math.min(W, Math.max(0, v)), clampY = (v: number) => Math.min(H, Math.max(0, v));
  let x0 = clampX(Math.floor((r.x - region.x) * scale)), x1 = clampX(Math.ceil((r.x + r.width - region.x) * scale));
  let y0 = clampY(Math.floor((r.y - region.y) * scale)), y1 = clampY(Math.ceil((r.y + r.height - region.y) * scale));
  const minY = room.top === undefined ? 0 : clampY(Math.ceil((room.top - region.y) * scale)), maxY = room.bottom === undefined ? H : clampY(Math.floor((room.bottom - region.y) * scale));
  if (minY < maxY) { y0 = Math.max(y0, minY); y1 = Math.min(y1, maxY); }
  if (x1 <= x0 || y1 <= y0) return { rect: r, grew: false, open: false };
  // background: the most frequent colour in and just around the box
  const counts = new Map<number, number>();
  const m = Math.max(2, Math.round(scale));
  for (let y = clampY(y0 - m); y < clampY(y1 + m); y++) for (let x = clampX(x0 - m); x < clampX(x1 + m); x++) {
    const i = (y * W + x) * 4, k = ((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  let bk = 0, best = -1;
  for (const [k, n] of counts) if (n > best) { best = n; bk = k; }
  const bg = [((bk >> 10) & 31) * 8 + 4, ((bk >> 5) & 31) * 8 + 4, (bk & 31) * 8 + 4];
  const ink = (x: number, y: number) => { const i = (y * W + x) * 4; return Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]) > 30; };
  const row = (y: number) => { for (let x = x0; x < x1; x++) if (ink(x, y)) return true; return false; };
  // strokes of the lines above and below say nothing about where this text ends sideways
  const others = (room.beside ?? []).map((b) => ({ x0: (b.x - region.x) * scale, x1: (b.x + b.width - region.x) * scale, y0: (b.y - region.y) * scale - 1, y1: (b.y + b.height - region.y) * scale + 1 })).filter((b) => b.y1 > y0 - 1 && b.y0 < y1 + 1);
  const col = (x: number) => { for (let y = y0; y < y1; y++) if (ink(x, y) && !others.some((b) => x >= b.x0 && x < b.x1 && y >= b.y0 && y < b.y1)) return true; return false; };
  const capV = Math.max(Math.round((y1 - y0) * 1.0), Math.round(4 * scale)), capH = Math.max(2, Math.round((y1 - y0) * 0.15));
  const start = [x0, y0, x1, y1];
  let open = false;
  for (let again = true; again;) {
    again = false;
    if (y0 > minY && row(y0 - 1)) { if (start[1] - y0 < capV) { y0--; again = true; } else open = true; }
    if (y1 < maxY && row(y1)) { if (y1 - start[3] < capV) { y1++; again = true; } else open = true; }
    if (x0 > 0 && col(x0 - 1)) { if (start[0] - x0 < capH) { x0--; again = true; } else open = true; }
    if (x1 < W && col(x1)) { if (x1 - start[2] < capH) { x1++; again = true; } else open = true; }
    if (open && !again) break;
  }
  const grew = x0 < start[0] || y0 < start[1] || x1 > start[2] || y1 > start[3];
  // one pixel more: the faint edge of a stroke is lighter than what counts as ink above
  x0 = clampX(x0 - 1); y0 = Math.max(Math.min(minY, y0), y0 - 1); x1 = clampX(x1 + 1); y1 = Math.min(Math.max(maxY, y1), y1 + 1);
  return { rect: { x: x0 / scale + region.x, y: y0 / scale + region.y, width: (x1 - x0) / scale, height: (y1 - y0) / scale }, grew, open };
}

/** Rasterise pages to JPEG (shrinks scanned / image-heavy files, removes all vector content). */
export async function rasterize(engine: Engine | undefined, bytes: Uint8Array, pages?: string, dpi = 150, quality = 0.75): Promise<Uint8Array> {
  const e = needEngine(engine);
  const count = await e.pageCount(bytes);
  const map = new Map<number, RenderOptions>(uniqueSorted(parsePages(pages, count)).map((i) => [i, { dpi, format: 'jpeg', quality }]));
  return replaceWithRaster(bytes, e, map);
}

/* ------------------------------------------------------------------ OCR */

/** Background, ink colour and stroke weight of one word box in a rendered page. */
function wordColours(px: PagePixels, r: Rect): { bg: [number, number, number]; ink: [number, number, number]; density: number; stroke: number } {
  const { width, height, data, scale } = px;
  const X = (v: number) => Math.min(width - 1, Math.max(0, Math.round(v * scale))), Y = (v: number) => Math.min(height - 1, Math.max(0, Math.round(v * scale)));
  const x0 = X(r.x), x1 = X(r.x + r.width), y0 = Y(r.y), y1 = Y(r.y + r.height);
  const pad = Math.max(2, Math.round(scale * 1.2));
  // background: the median of a ring just outside the box
  const ring: number[][] = [[], [], []];
  const take = (x: number, y: number) => { if (x < 0 || y < 0 || x >= width || y >= height) return; const i = (y * width + x) * 4; for (let c = 0; c < 3; c++) ring[c].push(data[i + c]); };
  for (let x = x0 - pad; x <= x1 + pad; x++) { take(x, y0 - pad); take(x, y1 + pad); }
  for (let y = y0 - pad; y <= y1 + pad; y++) { take(x0 - pad, y); take(x1 + pad, y); }
  const med = (a: number[]) => { if (!a.length) return 255; a.sort((p, q) => p - q); return a[a.length >> 1]; };
  const bg: [number, number, number] = [med(ring[0]), med(ring[1]), med(ring[2])];
  let n = 0, total = 0;
  const sum = [0, 0, 0];
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const i = (y * width + x) * 4;
    total++;
    if (Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]) > 120) { n++; sum[0] += data[i]; sum[1] += data[i + 1]; sum[2] += data[i + 2]; }
  }
  const ink: [number, number, number] = n ? [sum[0] / n, sum[1] / n, sum[2] / n] : [0, 0, 0];
  // stroke weight: the typical horizontal run of ink, in points
  const runs: number[] = [];
  for (let y = y0; y <= y1; y++) {
    let run = 0;
    for (let x = x0; x <= x1 + 1; x++) {
      const i = (y * width + x) * 4;
      const on = x <= x1 && Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]) > 120;
      if (on) run++; else if (run) { runs.push(run); run = 0; }
    }
  }
  runs.sort((p, q) => p - q);
  const stroke = runs.length ? runs[runs.length >> 1] / scale : 0;
  return { bg, ink, density: total ? n / total : 0, stroke };
}

/**
 * From which thickness of stroke, as a share of the type size, a line is bold. Measured on 150 dpi scans of
 * 9 to 12 point type: Helvetica, Times, Noto Sans and Noto Serif are 0.089 to 0.108 regular and 0.136 to 0.159
 * bold. Monospaced type is thinner and its two weights lie nearer: 0.059 to 0.095 regular (Courier is thin) and
 * 0.105 to 0.152 bold (Courier Bold is the lightest).
 */
const BOLD_FROM: Record<Family, number> = { sans: 0.122, serif: 0.122, mono: 0.1 };

/** The type editable OCR found on a page: the family its words were drawn in, and how many of its lines are bold and italic. */
export interface OcrFace { family: Family; bold: number; italic: number; lines: number }

/**
 * Where the ink of a word begins and how wide it is when drawn in a font, at size 1. A word is set from the origin
 * of its first letter to the end of the advance of its last; its ink begins and ends elsewhere (a little inside
 * in upright type, well outside for a leaning f or j). The font's own outlines tell; where they cannot be read
 * (a standard font), the set width stands in.
 */
function inkOfText(font: PDFFont, text: string): { start: number; width: number } {
  const set = font.widthOfTextAtSize(text, 1) || 1;
  try {
    const fk = (font as any).embedder?.font;
    const glyphs = fk?.layout?.(text)?.glyphs as { bbox: { minX: number; maxX: number }; advanceWidth: number }[] | undefined;
    if (!glyphs?.length) return { start: 0, width: set };
    const upm = fk.unitsPerEm || 1000, last = glyphs[glyphs.length - 1];
    const start = glyphs[0].bbox.minX / upm, end = set - (last.advanceWidth - last.bbox.maxX) / upm;
    return Number.isFinite(start) && Number.isFinite(end) && end - start > set * 0.5 ? { start, width: end - start } : { start: 0, width: set };
  } catch { return { start: 0, width: set }; }
}

/** The widths of the bundled faces, for measuring only (in a document of their own: none of them is embedded for it). */
const unitCache = new WeakMap<FontProvider, Promise<Record<Family, Unit>>>();
function faceUnits(fonts: FontProvider): Promise<Record<Family, Unit>> {
  let u = unitCache.get(fonts);
  if (!u) {
    u = (async () => {
      const scratch = await PDFDocument.create();
      const out = {} as Record<Family, Unit>;
      for (const [family, name] of [['sans', 'Noto Sans'], ['serif', 'Noto Serif'], ['mono', 'Noto Sans Mono']] as const) {
        const faces = await Promise.all([[false, false], [true, false], [false, true], [true, true]].map(([bold, italic]) => resolveFont(scratch, fonts, { family: name, bold, italic, embed: true }, 'ğ')));
        out[family] = (text, bold, italic) => inkOfText(faces[(bold ? 1 : 0) + (italic ? 2 : 0)], text).width;
      }
      return out;
    })();
    unitCache.set(fonts, u);
  }
  return u;
}

/** Take the unseen text (an earlier recognition) out of a page's own content. */
function dropHidden(doc: PDFDocument, page: ReturnType<PDFDocument['getPage']>): void {
  let pg: PageGlyphs;
  try { pg = pageGlyphs(doc, page); } catch { return; }
  const remove = new Map<number, Set<number>>();
  for (const g of pg.glyphs) if (pg.shows.get(g.op)?.invisible) { if (!remove.has(g.op)) remove.set(g.op, new Set()); remove.get(g.op)!.add(g.idx); }
  if (remove.size) setPageContent(doc, page, rewriteGlyphs(pg, { remove, shift: new Map() }));
}

/**
 * Recognises text on scanned/image pages (tesseract.js).
 * mode "searchable" (default) adds an invisible, selectable text layer and keeps the page image as it is;
 * mode "editable" covers each recognised word in the image and draws it as real, visible text.
 * A page that was not really read (its script is another one than `lang`) is left as it is and reported as `unread`.
 */
export async function ocr(engine: Engine | undefined, fonts: FontProvider, bytes: Uint8Array, o: { pages?: string; lang?: string; dpi?: number; force?: boolean; mode?: 'searchable' | 'editable' } = {}): Promise<{ bytes: Uint8Array; pages: { page: number; words: number; skipped?: string; asImage?: number; face?: OcrFace; unread?: boolean; unsure?: boolean }[] }> {
  const e = needEngine(engine);
  if (!e.ocr) throw new PdfToolError('OCR is not available in this environment', { next: 'use the UstaPDF MCP server or the desktop editor (OCR may be turned off there with USTAPDF_OFFLINE)' });
  const lang = ocrLanguage(o.lang);
  const count = await e.pageCount(bytes);
  const doc = await load(bytes);
  const font = await resolveFont(doc, fonts, { family: 'Noto Sans' }, 'ğ');
  const editable = o.mode === 'editable';
  if (editable && !e.renderPixels) throw new PdfToolError('Editable OCR needs pixel rendering, which this environment does not have');
  const blank = new BlankFont(doc, font);
  const report: { page: number; words: number; skipped?: string; asImage?: number; face?: OcrFace; unread?: boolean; unsure?: boolean }[] = [];
  for (const i of uniqueSorted(parsePages(o.pages, count))) {
    if (!o.force) {
      const pt = await e.pageText(bytes, i + 1);
      // a scan that something was written on later (a file number, a stamp) has text and still needs reading
      if (pt.text.replace(/\s/g, '').length > 40 && !(await writtenOnScan(e, bytes, i + 1, pt).catch(() => false))) { report.push({ page: i + 1, words: 0, skipped: 'page already has text (use force)' }); continue; }
    }
    const r = await e.renderPage(bytes, i + 1, { dpi: o.dpi ?? 300, annotations: false, maxPixels: 5000 });
    const all = (await readWords(e, r.data, lang)).filter((w) => w.text.trim()), verdict = wellRead(all);
    // nothing but guesses: neither shown nor hidden, they would stand in the page as if they were its text. Where a
    // language was chosen the script is known, and a poor reading (vocalised Arabic) still helps to find words.
    const chosenLang = lang.split('+').some((l) => !DEFAULT_LANG.split('+').includes(l));
    if (all.length && !verdict.read && !chosenLang) { report.push({ page: i + 1, words: 0, unread: true, skipped: `the writing could not be read as ${lang}: another alphabet or language, or too unclear a scan; the page was left as it is (give its language in lang, e.g. ara, rus, ell, heb, deu)` }); continue; }
    const read = all.filter((w) => w.confidence >= 30 && (chosenLang || !verdict.lost.has(w)));
    const page = doc.getPage(i);
    const f = pageFrame(page);
    // the words are measured again in the page image: lines, baselines and the real extent of each word
    const px = e.renderPixels ? await e.renderPixels(bytes, i + 1, { dpi: 300, annotations: false, maxPixels: 5000 }) : undefined;
    const words = layoutWords(read, r.scale, px);
    if (words.length) dropHidden(doc, page); // read again: the layer of the earlier reading goes, or every word would be there twice
    const lines = new Map<number, LaidWord[]>();
    for (const w of words) lines.set(w.line, [...(lines.get(w.line) ?? []), w]);
    // the word that follows each word on its line. A word is to end a space before the next one begins: where its
    // letters would reach nearer (a line drawn at one size, a leaning r over the tail of an f), nothing in the file
    // would tell a reader that these are two words.
    const nextOf = new Map<LaidWord, LaidWord>();
    for (const line of lines.values()) { const inOrder = [...line].sort((a, b) => a.x0 - b.x0); inOrder.forEach((w, k) => { if (inOrder[k + 1]) nextOf.set(w, inOrder[k + 1]); }); }
    const SPACE = 0.2;
    const medianOf = (v: number[]) => [...v].sort((a, b) => a - b)[v.length >> 1];
    const unitOf = (t: string, fnt = font) => fnt.widthOfTextAtSize(t, 1) || 1;
    // an invisible word: the size of its line, squeezed to the width it has on the page, on the line's baseline
    const hidden = (w: LaidWord, size: number) => {
      const p = f.toUser(w.x0, w.base);
      const next = nextOf.get(w);
      const width = next ? Math.max((w.x1 - w.x0) * 0.8, Math.min(w.x1 - w.x0, next.x0 - w.x0 - SPACE * size)) : w.x1 - w.x0;
      if (!canDraw(font, w.text)) return blank.draw(page, [{ text: w.text, at: 0, width }], { x: p.x, y: p.y, size, turn: f.rotation });
      const squeeze = Math.min(400, Math.max(25, (width / (unitOf(w.text) * size)) * 100));
      page.pushOperators(pushGraphicsState(), setCharacterSqueeze(squeeze));
      page.drawText(w.text, { x: p.x, y: p.y, size, font, opacity: 0, rotate: degrees(f.rotation) });
      page.pushOperators(popGraphicsState());
    };
    // (letters the font does not have say nothing about the size: there it is the height of the taller words)
    const lineSize = (line: LaidWord[]) => {
      const known = line.filter((w) => canDraw(font, w.text)), tall = line.map((w) => w.bottom - w.top).sort((a, b) => a - b);
      return Math.max(1, known.length * 2 >= line.length ? medianOf(known.map((w) => (w.x1 - w.x0) / unitOf(w.text))) : tall[Math.floor((tall.length - 1) * 0.8)] * 1.2);
    };
    // the words of one line. A line with right-to-left writing is written as a whole from its left end on, as
    // other programs store it: readers turn such a line round.
    const hideLine = (words: LaidWord[], size: number) => {
      if (!words.some((w) => RTL.test(w.text))) { for (const w of words) hidden(w, size); return; }
      const inOrder = [...words].sort((a, b) => a.x0 - b.x0), x0 = inOrder[0].x0, p = f.toUser(x0, inOrder[0].base);
      // the gaps of the line are its spaces: at too small a size readers would take them for the gaps of columns
      const gaps = inOrder.slice(1).map((w, k) => w.x0 - inOrder[k].x1);
      if (gaps.length) size = Math.min(size * 3, Math.max(size, medianOf(gaps) * 2.5));
      blank.draw(page, inOrder.map((w, k) => ({ text: w.text, at: w.x0 - x0, width: Math.max(0.1, Math.min(w.x1, (inOrder[k + 1]?.x0 ?? Infinity) - SPACE * size) - w.x0) })), { x: p.x, y: p.y, size, turn: f.rotation });
    };
    let n = 0, left = 0;
    let face: OcrFace | undefined;
    if (editable && px) {
      const draws: { t: string; x: number; base: number; size: number; font: typeof font; ink: [number, number, number] }[] = [];
      const later: [LaidWord[], number][] = [];
      type Measured = { w: LaidWord; c: ReturnType<typeof wordColours>; size: number };
      const rows: { ms: Measured[]; bold: boolean; italic: boolean; stroke: number }[] = [];
      for (const line of lines.values()) {
        const size0 = lineSize(line);
        // the line decides: where most of it was read with confidence it is text, and its words become real text.
        // A word read badly, one that is not mostly letters, or one the bundled fonts cannot draw stays as it is
        // in the image (and searchable).
        const isText = (w: LaidWord) => { const ch = [...w.text]; return w.measured && verdict.sure.has(w.from) && w.confidence >= 55 && canDraw(font, w.text) && ch.filter((c) => /[\p{L}\p{N}]/u.test(c)).length >= Math.max(1, ch.length * 0.6); };
        const ms: Measured[] = line.filter(isText).map((w) => {
          const c = wordColours(px, { x: w.x0, y: w.top, width: w.x1 - w.x0, height: w.bottom - w.top });
          return { w, c, size: 0 };
        });
        const rest = line.filter((w) => !ms.some((q) => q.w === w));
        if (rest.length) { later.push([rest, size0]); left += rest.length; }
        if (!ms.length) continue;
        // leaning letters: italic (measured over the whole line, as one word is little to go by)
        const italic = slantOf(px, ms.map((q) => q.w)) > 0.09;
        // weight: how thick the standing strokes are for the size of the type; here against the size the line
        // would have in the sans face, and again below against the face that is chosen for the page
        const stroke = strokeOf(px, ms.map((q) => q.w));
        const bold = stroke / size0 > BOLD_FROM.sans;
        rows.push({ ms, bold, italic, stroke });
      }
      // the face of the page: the bundled family whose letter widths are nearest to the page's
      const kinds = { sans: 'Noto Sans', serif: 'Noto Serif', mono: 'Noto Sans Mono' } as const;
      const typeLines = rows.map((r) => ({ words: r.ms.map((q) => q.w), bold: r.bold, italic: r.italic }));
      const chosen = chooseFamily(typeLines, await faceUnits(fonts));
      const fontOf = new Map<string, typeof font>();
      const plain = (await faceUnits(fonts))[chosen.family];
      for (const r of rows) {
        r.bold = r.stroke / medianOf(r.ms.map((q) => (q.w.x1 - q.w.x0) / plain(q.w.text, false, r.italic))) > BOLD_FROM[chosen.family];
        const key = `${r.bold}${r.italic}`;
        if (!fontOf.has(key)) fontOf.set(key, await resolveFont(doc, fonts, { family: kinds[chosen.family], bold: r.bold, italic: r.italic, embed: true }, 'ğ'));
        const fnt = fontOf.get(key)!;
        // the box of a word is the box of its ink: the size is the one at which the ink of the drawn word is as wide,
        // and the word begins where its ink begins (a leaning f or j begins left of where it is set)
        for (const q of r.ms) q.size = (q.w.x1 - q.w.x0) / inkOfText(fnt, q.w.text).width;
        const sz = medianOf(r.ms.map((q) => q.size));
        for (const q of r.ms) {
          // one size per line; a word may differ a little from it, never be wider than it was
          const own = q.size, ink = inkOfText(fnt, q.w.text), next = nextOf.get(q.w);
          q.size = Math.max(1, Math.min(q.size * 1.12, Math.max(sz, q.size * 0.9)));
          if (next) q.size = Math.max(own * 0.9, Math.min(q.size, (next.x0 - q.w.x0) / (fnt.widthOfTextAtSize(q.w.text, 1) - ink.start + SPACE)));
          // cover exactly the ink of the word (and the faint edge of its strokes)
          const e1 = 1 / px.scale;
          const [ux1, uy1, ux2, uy2] = f.rectToUser(q.w.x0 - e1, q.w.top - e1, q.w.x1 - q.w.x0 + e1 * 2, q.w.bottom - q.w.top + e1 * 2);
          page.drawRectangle({ x: ux1, y: uy1, width: ux2 - ux1, height: uy2 - uy1, color: rgb(q.c.bg[0] / 255, q.c.bg[1] / 255, q.c.bg[2] / 255) });
          draws.push({ t: q.w.text, x: q.w.x0 - inkOfText(fnt, q.w.text).start * q.size, base: q.w.base, size: q.size, font: fnt, ink: q.c.ink });
        }
      }
      face = { family: chosen.family, bold: rows.filter((r) => r.bold).length, italic: rows.filter((r) => r.italic).length, lines: rows.length };
      // all covers first, then all text: a later cover must never hide an earlier word
      for (const d of draws) {
        const p = f.toUser(d.x, d.base);
        page.drawText(d.t, { x: p.x, y: p.y, size: d.size, font: d.font, color: rgb(d.ink[0] / 255, d.ink[1] / 255, d.ink[2] / 255), rotate: degrees(f.rotation) });
        n++;
      }
      for (const [rest, size] of later) hideLine(rest, size);
      report.push({ page: i + 1, words: n, ...(verdict.read ? {} : { unsure: true }), ...(left ? { asImage: left } : {}), ...(face ? { face } : {}) });
      continue;
    }
    for (const line of lines.values()) { hideLine(line, lineSize(line)); n += line.length; }
    report.push({ page: i + 1, words: n, ...(verdict.read || !n ? {} : { unsure: true }) });
  }
  blank.finish();
  return { bytes: await save(doc), pages: report };
}

/* ------------------------------------------------------------------ compare */

export interface DiffLine { op: '=' | '+' | '-'; text: string }

/** Longer texts are cut at the lines that stand once in both; what is between two of them is compared by itself. */
export function diffLines(a: string[], b: string[], depth = 0): DiffLine[] {
  let s = 0, e = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  const same = (l: string[]): DiffLine[] => l.map((text) => ({ op: '=', text }));
  if (s || e) return [...same(a.slice(0, s)), ...diffMiddle(a.slice(s, a.length - e), b.slice(s, b.length - e), depth), ...same(a.slice(a.length - e))];
  return diffMiddle(a, b, depth);
}

function diffMiddle(a: string[], b: string[], depth: number): DiffLine[] {
  const n = a.length, m = b.length;
  if (n * m > 4_000_000) {
    const once = (l: string[]) => { const at = new Map<string, number>(); l.forEach((t, i) => at.set(t, at.has(t) ? -1 : i)); return at; };
    const ia = once(a), ib = once(b), pairs: [number, number][] = [];
    if (depth < 12) for (const [t, i] of ia) { const j = ib.get(t); if (i >= 0 && j !== undefined && j >= 0) pairs.push([i, j]); }
    // the longest run of them that is in the same order in both
    const tails: number[] = [], back = new Int32Array(pairs.length).fill(-1);
    pairs.forEach(([, j], k) => {
      let lo = 0, hi = tails.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (pairs[tails[mid]][1] < j) lo = mid + 1; else hi = mid; }
      if (lo) back[k] = tails[lo - 1];
      tails[lo] = k;
    });
    const anchors: [number, number][] = [];
    for (let k = tails.length ? tails[tails.length - 1] : -1; k >= 0; k = back[k]) anchors.push(pairs[k]);
    // nothing to hold on to: all of the one, then all of the other (true, if not the shortest way to say it)
    if (!anchors.length) return [...a.map((text) => ({ op: '-' as const, text })), ...b.map((text) => ({ op: '+' as const, text }))];
    const out: DiffLine[] = [];
    let pa = 0, pb = 0;
    for (const [i, j] of [...anchors.reverse(), [n, m]]) {
      for (const d of diffLines(a.slice(pa, i), b.slice(pb, j), depth + 1)) out.push(d);
      if (i < n) out.push({ op: '=', text: a[i] });
      pa = i + 1; pb = j + 1;
    }
    return out;
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ op: '=', text: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ op: '-', text: a[i++] });
    else out.push({ op: '+', text: b[j++] });
  }
  while (i < n) out.push({ op: '-', text: a[i++] });
  while (j < m) out.push({ op: '+', text: b[j++] });
  return out;
}

export async function compareText(engine: Engine | undefined, a: Uint8Array, b: Uint8Array): Promise<{ added: number; removed: number; unchanged: number; changes: { page?: string; op: '+' | '-'; text: string }[] }> {
  const ta = await extractText(engine, a);
  const tb = await extractText(engine, b);
  const lines = (pages: { page: number; text: string }[]) => pages.flatMap((p) => p.text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => ({ p: p.page, l })));
  const la = lines(ta), lb = lines(tb);
  const d = diffLines(la.map((x) => x.l), lb.map((x) => x.l));
  let ia = 0, ib = 0;
  const changes: { page?: string; op: '+' | '-'; text: string }[] = [];
  let added = 0, removed = 0, unchanged = 0;
  for (const x of d) {
    if (x.op === '=') { unchanged++; ia++; ib++; }
    else if (x.op === '-') { removed++; changes.push({ op: '-', text: x.text, page: `A:${la[ia]?.p}` }); ia++; }
    else { added++; changes.push({ op: '+', text: x.text, page: `B:${lb[ib]?.p}` }); ib++; }
  }
  return { added, removed, unchanged, changes: changes.slice(0, 400) };
}

export interface ColorAdjust { grayscale?: boolean; invert?: boolean; brightness?: number; contrast?: number }

/** Change every pixel: grayscale, brightness (-1…1), contrast (-1…1), invert, in that order. */
export function adjustPixels(d: Uint8ClampedArray, a: ColorAdjust) {
  const b = (a.brightness ?? 0) * 255;
  const c = a.contrast ?? 0;
  const f = c >= 0 ? 1 / Math.max(0.01, 1 - c) : 1 + c; // contrast factor around mid grey
  for (let i = 0; i < d.length; i += 4) {
    let r = d[i], g = d[i + 1], bl = d[i + 2];
    if (a.grayscale) r = g = bl = 0.299 * r + 0.587 * g + 0.114 * bl;
    if (b || c) { r = (r - 128) * f + 128 + b; g = (g - 128) * f + 128 + b; bl = (bl - 128) * f + 128 + b; }
    if (a.invert) { r = 255 - r; g = 255 - g; bl = 255 - bl; }
    d[i] = r; d[i + 1] = g; d[i + 2] = bl;
  }
}

/** Colour changes by re-drawing pages as images (text becomes part of the picture). */
export async function adjustColorsRaster(engine: Engine | undefined, bytes: Uint8Array, pages: string | undefined, a: ColorAdjust, dpi = 150): Promise<{ bytes: Uint8Array; pages: number[] }> {
  const e = needEngine(engine);
  const idx = parsePages(pages ?? 'all', await e.pageCount(bytes));
  const map = new Map(idx.map((i) => [i, { dpi, adjust: (d: Uint8ClampedArray) => adjustPixels(d, a) }]));
  return { bytes: await replaceWithRaster(bytes, e, map), pages: idx.map((i) => i + 1) };
}
