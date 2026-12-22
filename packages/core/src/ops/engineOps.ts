import { PDFArray, PDFDict, PDFName, PDFRef, degrees, rgb } from '@cantoo/pdf-lib';
import type { Engine, PagePixels, PageText, Rect, RenderOptions } from '../engine.js';
import { FontProvider, resolveFont } from '../fonts.js';
import { pageFrame, parsePages, PdfToolError, uniqueSorted } from '../util.js';
import { collectGarbage, load, loadToRead, pruneOrphanFields, save } from './common.js';
import { pageGlyphs, type Glyph, type PageGlyphs } from './glyphs.js';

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
function indexPage(pt: PageText): Indexed {
  let full = '';
  const map: Indexed['map'] = [];
  pt.items.forEach((it, k) => {
    const prev = pt.items[k - 1];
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

function fold(s: string): string {
  // case-insensitive and tolerant to Turkish dotted/dotless i
  return s.replace(/[İIı]/g, 'i').toLowerCase();
}

/** The parts of a match: one per text run it touches, with the characters of that run it covers. */
interface Part { item: number; a: number; b: number }
function partsFor(idx: Indexed, start: number, end: number): Part[] {
  const byItem = new Map<number, Part>();
  for (let i = start; i < end; i++) {
    const m = idx.map[i];
    if (!m || m.item < 0) continue;
    const p = byItem.get(m.item);
    if (p) p.b = m.offset + 1; else byItem.set(m.item, { item: m.item, a: m.offset, b: m.offset + 1 });
  }
  return [...byItem.values()];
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

/**
 * Where the characters of a part really are: the glyphs the page content draws for them.
 * The part is found by counting: it is the n-th to m-th character of its line, in the text as extracted
 * and in the glyphs as drawn. Both must spell the same there, otherwise nothing is returned.
 */
function glyphExtent(pt: PageText, pg: PageGlyphs, p: Part): { x0: number; x1: number } | undefined {
  const it = pt.items[p.item];
  if (it.baseline === undefined) return undefined; // rotated: only the box of the run is known
  const tol = Math.max(1.5, it.fontSize * 0.4);
  const line = pt.items.filter((o) => o.baseline !== undefined && Math.abs(o.baseline - it.baseline!) < tol && o.str.trim()).sort((x, y) => x.x - y.x || pt.items.indexOf(x) - pt.items.indexOf(y));
  let before = 0;
  for (const o of line) { if (o === it) break; before += inkChars(o.str).length; }
  if (!line.includes(it)) return undefined;
  const first = before + inkChars(it.str.slice(0, p.a)).length;
  const want = inkChars(it.str.slice(p.a, p.b));
  if (!want.length) return undefined;
  const drawn: { ch: string; g: Glyph }[] = [];
  for (const g of pg.glyphs.filter((g) => g.upright && Math.abs(g.baseline - it.baseline!) < tol && !pg.shows.get(g.op)?.invisible).sort((x, y) => x.x0 - y.x0)) {
    const u = pg.shows.get(g.op)?.font.unicode?.(g.code);
    if (u === undefined) return undefined; // a glyph of this line cannot be read: no counting
    for (const ch of inkChars(u)) drawn.push({ ch, g });
  }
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

export interface SearchOptions { pages?: string; regex?: boolean; caseSensitive?: boolean; wholeWord?: boolean; /** stop after this many (no limit when left out) */ limit?: number; /** finds the matches in a page's text instead of the query */ matcher?: (text: string) => { start: number; end: number }[] }

export async function searchText(engine: Engine | undefined, bytes: Uint8Array, query: string, o: SearchOptions = {}): Promise<SearchHit[] & { truncated?: boolean }> {
  const e = needEngine(engine);
  if (!query) throw new PdfToolError('Empty search query');
  const count = await e.pageCount(bytes);
  const hits: SearchHit[] & { truncated?: boolean } = [];
  const q = o.regex || o.caseSensitive ? query : fold(query);
  let source = o.regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  if (o.wholeWord) source = `(?<![\\p{L}\\p{N}])(?:${source})(?![\\p{L}\\p{N}])`;
  let re: RegExp;
  try { re = new RegExp(source, o.caseSensitive ? 'gu' : 'giu'); }
  catch (err: any) { throw new PdfToolError(`Invalid regular expression: ${err.message}`); }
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
    const hay = o.caseSensitive ? idx.full : fold(idx.full);
    let pg: PageGlyphs | undefined | null = null;
    const found = o.matcher ? o.matcher(hay) : [...hay.matchAll(re)].filter((m) => m[0]).map((m) => ({ start: m.index!, end: m.index! + m[0].length }));
    for (const { start: s, end } of found) {
      const text = idx.full.slice(s, end);
      if (o.limit !== undefined && hits.length >= o.limit) { hits.truncated = true; break pages; }
      if (pg === null) pg = await glyphsOf(i + 1);
      const parts = partsFor(idx, s, end);
      let exact = parts.length > 0;
      const rects = parts.map((p) => {
        const est = estimate(pt, p, e.measureText?.bind(e));
        const g = pg ? glyphExtent(pt, pg, p) : undefined;
        if (!g) { exact = false; return est; }
        return { x: Math.round(g.x0 * 10) / 10, y: est.y, width: Math.round((g.x1 - g.x0) * 10) / 10, height: est.height };
      });
      hits.push({
        page: i + 1, text,
        context: idx.full.slice(Math.max(0, s - 40), Math.min(idx.full.length, end + 40)).replace(/\s+/g, ' '),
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

const luhn = (digits: string) => {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
};
const tckn = (s: string) => {
  if (!/^[1-9]\d{10}$/.test(s)) return false;
  const d = s.split('').map(Number);
  const d10 = ((d[0] + d[2] + d[4] + d[6] + d[8]) * 7 - (d[1] + d[3] + d[5] + d[7])) % 10;
  const d11 = d.slice(0, 10).reduce((a, b) => a + b, 0) % 10;
  return ((d10 + 10) % 10) === d[9] && d11 === d[10];
};
const iban = (s: string) => {
  const t = s.replace(/\s+/g, '').toUpperCase();
  if (t.length < 15 || t.length > 34) return false;
  const r = (t.slice(4) + t.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let mod = 0;
  for (const ch of r) mod = (mod * 10 + Number(ch)) % 97;
  return mod === 1;
};

export const SENSITIVE_PATTERNS: Record<string, { regex: string; validate?: (s: string) => boolean; label: string }> = {
  email: { regex: '[\\p{L}\\p{N}._%+-]+@[\\p{L}\\p{N}.-]+\\.[a-z]{2,}', label: 'E-mail address' },
  phone: { regex: '(?<!\\d)(?:\\+\\d{1,3}[ \\t.-]?)?(?:\\(?\\d{2,4}\\)?[ \\t.-]?){2,4}\\d{2,4}(?!\\d)', validate: (s) => s.replace(/\D/g, '').length >= 10 && s.replace(/\D/g, '').length <= 13, label: 'Phone number' },
  tckn: { regex: '(?<!\\d)[1-9]\\d{10}(?!\\d)', validate: tckn, label: 'T.C. Kimlik No' },
  iban: { regex: '\\b[a-z]{2}\\d{2}(?:[ \\t]?[a-z0-9]{4}){2,7}(?:[ \\t]?[a-z0-9]{1,4})?\\b', validate: iban, label: 'IBAN' },
  creditCard: { regex: '(?<!\\d)(?:\\d[ -]?){13,19}(?!\\d)', validate: (s) => luhn(s.replace(/\D/g, '')), label: 'Payment card number' },
  ipAddress: { regex: '\\b(?:(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)\\b', label: 'IP address' },
  date: { regex: '\\b\\d{1,2}[./-]\\d{1,2}[./-](?:19|20)\\d{2}\\b', label: 'Date' },
};

/**
 * Every valid value in a text, for a pattern that has a check (checksum, digit count). A pattern alone takes as
 * much as it can, so two numbers written one after the other come out as one invalid match and neither is found.
 * Here each place a value can begin is tried with every place it can end, longest first, and the first that
 * passes the check is taken.
 */
function validMatches(hay: string, pattern: string, validate: (s: string) => boolean): { start: number; end: number }[] {
  const whole = new RegExp(`^(?:${pattern})$`, 'iu');
  const alnum = /[\p{L}\p{N}]/u;
  const starts: number[] = [], ends: number[] = [];
  for (let i = 0; i < hay.length; i++) {
    const c = hay[i], prev = hay[i - 1] ?? ' ', next = hay[i + 1] ?? ' ';
    if ((alnum.test(c) || c === '(' || c === '+') && !alnum.test(prev)) starts.push(i);
    if ((alnum.test(c) || c === ')') && !alnum.test(next)) ends.push(i + 1);
  }
  const out: { start: number; end: number }[] = [];
  let from = 0, lo = 0;
  for (const s of starts) {
    if (s < from) continue;
    while (lo < ends.length && ends[lo] <= s) lo++;
    let hi = lo;
    while (hi < ends.length && ends[hi] - s <= 64 && !hay.slice(s, ends[hi]).includes('\n')) hi++;
    for (let k = hi - 1; k >= lo; k--) {
      const t = hay.slice(s, ends[k]);
      if (whole.test(t) && validate(t)) { out.push({ start: s, end: ends[k] }); from = ends[k]; break; }
    }
  }
  return out;
}

export async function findSensitive(engine: Engine | undefined, bytes: Uint8Array, kinds: string[] = ['email', 'phone', 'tckn', 'iban', 'creditCard'], pages?: string): Promise<(SearchHit & { kind: string })[]> {
  const out: (SearchHit & { kind: string })[] = [];
  for (const k of kinds) {
    const p = SENSITIVE_PATTERNS[k];
    if (!p) throw new PdfToolError(`Unknown kind "${k}". Known: ${Object.keys(SENSITIVE_PATTERNS).join(', ')}`);
    const v = p.validate;
    for (const h of await searchText(engine, bytes, p.regex, { regex: true, pages, matcher: v ? (hay) => validMatches(hay, p.regex, v) : undefined })) out.push({ ...h, kind: k });
  }
  // drop a hit that lies inside a longer hit of another kind (a phone number inside an IBAN): same place, not same text
  return out.filter((h, i) => !out.some((o, j) => j !== i && o.page === h.page && o.start <= h.start && o.end >= h.end && o.end - o.start > h.end - h.start));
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

async function replaceWithRaster(bytes: Uint8Array, engine: Engine, pages: Map<number, RenderOptions & { adjust?: (px: Uint8ClampedArray) => void }>, o: { metadata?: boolean } = {}): Promise<Uint8Array> {
  const doc = await load(bytes);
  const ctx = doc.context;
  const done = new Set<string>();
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
    for (const k of ['Annots', 'CropBox', 'TrimBox', 'BleedBox', 'ArtBox', 'Rotate', 'Group', 'Thumb', 'PieceInfo', 'B', 'Metadata', 'StructParents', 'AA']) node.delete(PDFName.of(k));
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
  collectGarbage(doc);
  return save(doc);
}

/**
 * True redaction: the selected areas are painted black and the whole page is replaced by an image;
 * the old content, the form fields and tagged-PDF text of those pages are removed from the file,
 * so the hidden text, vectors and images can no longer be extracted. Pages become image-only
 * (run OCR afterwards if they must stay searchable). metadata (default true) also clears the
 * document title, author, subject, keywords and XMP, which often repeat what was redacted.
 */
export async function redact(engine: Engine | undefined, bytes: Uint8Array, areas: RedactArea[], dpi = 200, o: { metadata?: boolean } = {}): Promise<{ bytes: Uint8Array; pages: number[]; grown: number; open: number }> {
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
  const map = new Map<number, RenderOptions>();
  for (const [i, p] of byPage) {
    const rects = [...p.given];
    if (p.text.length) {
      // text: the box is fitted to what is drawn there, so that no stroke of it stays outside
      if (!e.renderPixels) throw new PdfToolError('Redacting text needs pixel rendering, which is not available here', { next: 'give the areas to remove as rects (areas) instead' });
      const px = await e.renderPixels(bytes, i + 1, { dpi, annotations: true, maxPixels: 6000 });
      for (const r of p.text) {
        const g = fitToInk(px, r);
        if (g.grew) grown++;
        if (g.open) open++;
        rects.push(g.rect);
      }
    }
    map.set(i, { dpi, redact: rects, format: 'png' });
  }
  return { bytes: await replaceWithRaster(bytes, e, map, { metadata: o.metadata ?? true }), pages: [...byPage.keys()].map((i) => i + 1).sort((a, b) => a - b), grown, open };
}

/** An area to redact. text: the rects are boxes of text found by search; they are fitted to the ink before painting. */
export interface RedactArea { page: number; rects: Rect[]; text?: boolean }

/** What to remove for a search hit: its measured boxes, or the whole runs it lies in when it could not be measured. */
export const redactRects = (h: SearchHit): Rect[] => (h.exact ? h.rects : h.runs);

/**
 * Grow a text box until no ink touches its edges: descenders, accents and strokes that reach past the
 * box the text extraction reports. Each side stops at the first clear row or column, or after one box
 * height (text set so tight that the lines touch); `open` says ink was still there when it stopped.
 */
export function fitToInk(px: PagePixels, r: Rect): { rect: Rect; grew: boolean; open: boolean } {
  const { width: W, height: H, data, scale, region } = px;
  const clampX = (v: number) => Math.min(W, Math.max(0, v)), clampY = (v: number) => Math.min(H, Math.max(0, v));
  let x0 = clampX(Math.floor((r.x - region.x) * scale)), x1 = clampX(Math.ceil((r.x + r.width - region.x) * scale));
  let y0 = clampY(Math.floor((r.y - region.y) * scale)), y1 = clampY(Math.ceil((r.y + r.height - region.y) * scale));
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
  const col = (x: number) => { for (let y = y0; y < y1; y++) if (ink(x, y)) return true; return false; };
  const capV = Math.max(Math.round((y1 - y0) * 1.0), Math.round(4 * scale)), capH = Math.max(2, Math.round((y1 - y0) * 0.15));
  const start = [x0, y0, x1, y1];
  let open = false;
  for (let again = true; again;) {
    again = false;
    if (y0 > 0 && row(y0 - 1)) { if (start[1] - y0 < capV) { y0--; again = true; } else open = true; }
    if (y1 < H && row(y1)) { if (y1 - start[3] < capV) { y1++; again = true; } else open = true; }
    if (x0 > 0 && col(x0 - 1)) { if (start[0] - x0 < capH) { x0--; again = true; } else open = true; }
    if (x1 < W && col(x1)) { if (x1 - start[2] < capH) { x1++; again = true; } else open = true; }
    if (open && !again) break;
  }
  const grew = x0 < start[0] || y0 < start[1] || x1 > start[2] || y1 > start[3];
  // one pixel more: the faint edge of a stroke is lighter than what counts as ink above
  x0 = clampX(x0 - 1); y0 = clampY(y0 - 1); x1 = clampX(x1 + 1); y1 = clampY(y1 + 1);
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
 * Recognises text on scanned/image pages (tesseract.js).
 * mode "searchable" (default) adds an invisible, selectable text layer and keeps the page image as it is;
 * mode "editable" covers each recognised word in the image and draws it as real, visible text.
 */
export async function ocr(engine: Engine | undefined, fonts: FontProvider, bytes: Uint8Array, o: { pages?: string; lang?: string; dpi?: number; force?: boolean; mode?: 'searchable' | 'editable' } = {}): Promise<{ bytes: Uint8Array; pages: { page: number; words: number; skipped?: string }[] }> {
  const e = needEngine(engine);
  if (!e.ocr) throw new PdfToolError('OCR is not available in this environment', { next: 'use the UstaPDF MCP server or the desktop editor (OCR may be turned off there with USTAPDF_OFFLINE)' });
  const count = await e.pageCount(bytes);
  const doc = await load(bytes);
  const font = await resolveFont(doc, fonts, { family: 'Noto Sans' }, 'ğ');
  const editable = o.mode === 'editable';
  const boldFont = editable ? await resolveFont(doc, fonts, { family: 'Noto Sans', bold: true }, 'ğ') : font;
  if (editable && !e.renderPixels) throw new PdfToolError('Editable OCR needs pixel rendering, which this environment does not have');
  const report: { page: number; words: number; skipped?: string }[] = [];
  for (const i of uniqueSorted(parsePages(o.pages, count))) {
    if (!o.force) {
      const pt = await e.pageText(bytes, i + 1);
      if (pt.text.replace(/\s/g, '').length > 40) { report.push({ page: i + 1, words: 0, skipped: 'page already has text (use force)' }); continue; }
    }
    const r = await e.renderPage(bytes, i + 1, { dpi: o.dpi ?? 300, annotations: false, maxPixels: 5000 });
    const words = await e.ocr(r.data, o.lang ?? 'tur+eng');
    const page = doc.getPage(i);
    const f = pageFrame(page);
    const px = editable ? await e.renderPixels!(bytes, i + 1, { dpi: 300, annotations: false, maxPixels: 5000 }) : undefined;
    let n = 0;
    const kept = words.filter((w) => w.text.trim() && w.confidence >= 30);
    if (px) {
      // editable: only words that are clearly text; signatures, stamps and drawings stay as they are in the image
      const hs = kept.map((w) => (w.bbox.y1 - w.bbox.y0) / r.scale).sort((a, b) => a - b);
      const typical = hs.length ? hs[hs.length >> 1] : 0;
      const sure = kept.filter((w) => {
        const t = w.text.trim();
        const letters = [...t].filter((ch) => /[\p{L}\p{N}]/u.test(ch)).length;
        const h = (w.bbox.y1 - w.bbox.y0) / r.scale;
        return w.confidence >= 70 && letters >= Math.max(1, [...t].length * 0.6) && h <= typical * 2.2;
      });
      const m = 0.5;
      // measure every word first: colours, stroke weight and the size its width asks for
      type Measured = { t: string; x: number; y0: number; y1: number; wPts: number; hPts: number; c: ReturnType<typeof wordColours>; size: number; bold: boolean; base: number };
      const ms: Measured[] = sure.map((w) => {
        // specks beside a word are read as marks stuck to it (;ZIDANS, KASABA'): a word does not begin with one, nor end in a quote
        const t = w.text.trim().replace(/^[;:,.'`´‘’|]+(?=[\p{L}\p{N}])/u, '').replace(/(?<=[\p{L}\p{N}])['`´‘’|]+$/u, '');
        const x = w.bbox.x0 / r.scale, y0 = w.bbox.y0 / r.scale, y1 = w.bbox.y1 / r.scale;
        const wPts = (w.bbox.x1 - w.bbox.x0) / r.scale, hPts = y1 - y0;
        return { t, x, y0, y1, wPts, hPts, c: wordColours(px, { x, y: y0, width: wPts, height: hPts }), size: 0, bold: false, base: 0 };
      });
      for (const q of ms) {
        // bold: strokes thick for the letter height (scans blur thin strokes to ~2 pixels, so small text counts as regular)
        q.bold = q.c.stroke >= 1 && q.c.stroke / (q.hPts / 0.72) > 0.11;
        const unit = (q.bold ? boldFont : font).widthOfTextAtSize(q.t, 1) || 1;
        q.size = Math.max(1, Math.min(q.wPts / unit, q.hPts * 2.2));
      }
      // one size and one baseline per line of text. Words belong to a line when the middle of one lies inside
      // the other's height; the box of a single word is often a little too tall or too low (a speck, the edge
      // of a frame), which used to drop that word below its neighbours.
      const hasDesc = (t: string) => /[gjpqyşçğŞÇ,;]/.test(t);
      const sorted = [...ms].sort((a, b) => (a.y0 + a.y1) - (b.y0 + b.y1) || a.x - b.x);
      const lines: Measured[][] = [];
      for (const q of sorted) {
        const mid = (q.y0 + q.y1) / 2;
        const line = lines.find((l) => l.some((o) => Math.abs(mid - (o.y0 + o.y1) / 2) < Math.min(o.hPts, q.hPts) * 0.4 && Math.max(o.hPts, q.hPts) < Math.min(o.hPts, q.hPts) * 3));
        if (line) line.push(q); else lines.push([q]);
      }
      const median = (v: number[]) => [...v].sort((a, b) => a - b)[v.length >> 1];
      for (const line of lines) {
        // one weight per line: a single word measured differently from its neighbours is a measuring error
        const bold = line.filter((q) => q.bold).length * 2 > line.length;
        for (const q of line) if (q.bold !== bold && line.length > 2) {
          q.bold = bold;
          q.size = Math.max(1, Math.min(q.wPts / ((bold ? boldFont : font).widthOfTextAtSize(q.t, 1) || 1), q.hPts * 2.2));
        }
        const sz = median(line.map((q) => q.size));
        for (const q of line) q.size = Math.min(q.size * 1.12, Math.max(sz, q.size * 0.9));
        // the bottom of a word without descenders is the baseline; with only such words to go by, take theirs
        // a box much taller than its neighbours took in something else (a frame, a rule): it is cut back to the line
        const h = median(line.map((q) => q.hPts));
        const fits = line.filter((q) => q.hPts <= h * 1.3);
        const flat = fits.filter((q) => !hasDesc(q.t));
        const base = flat.length ? median(flat.map((q) => q.y1)) : median(fits.map((q) => q.y1 - q.size * 0.21));
        const top = median(fits.map((q) => q.y0)), bottom = median(fits.map((q) => q.y1));
        for (const q of line) {
          q.base = base;
          if (q.hPts > h * 1.3) { q.y0 = Math.max(q.y0, top); q.y1 = Math.min(q.y1, bottom); q.hPts = q.y1 - q.y0; }
        }
      }
      const draws: { t: string; x: number; base: number; size: number; font: typeof font; ink: [number, number, number] }[] = [];
      // all covers first, then all text: a later cover must never hide an earlier word
      for (const q of ms) {
        // sideways a little more: the box of a word often stops short of its first and last stroke
        const mx = Math.max(m, q.size * 0.1);
        const [ux1, uy1, ux2, uy2] = f.rectToUser(q.x - mx, q.y0 - m, q.wPts + mx * 2, q.hPts + m * 2);
        page.drawRectangle({ x: ux1, y: uy1, width: ux2 - ux1, height: uy2 - uy1, color: rgb(q.c.bg[0] / 255, q.c.bg[1] / 255, q.c.bg[2] / 255) });
        draws.push({ t: q.t, x: q.x, base: q.base, size: q.size, font: q.bold ? boldFont : font, ink: q.c.ink });
      }
      for (const d of draws) {
        const p = f.toUser(d.x, d.base);
        page.drawText(d.t, { x: p.x, y: p.y, size: d.size, font: d.font, color: rgb(d.ink[0] / 255, d.ink[1] / 255, d.ink[2] / 255), rotate: degrees(f.rotation) });
        n++;
      }
      // the rest stays as image, but still searchable through an invisible layer
      for (const w of kept) {
        if (sure.includes(w)) continue;
        const t = w.text.trim();
        const x = w.bbox.x0 / r.scale, y0 = w.bbox.y0 / r.scale, y1 = w.bbox.y1 / r.scale;
        const wPts = (w.bbox.x1 - w.bbox.x0) / r.scale, hPts = y1 - y0;
        const unit = font.widthOfTextAtSize(t, 1) || 1;
        const base = f.toUser(x, y1 - hPts * 0.15);
        page.drawText(t, { x: base.x, y: base.y, size: Math.max(1, Math.min(wPts / unit, hPts * 1.3)), font, opacity: 0, rotate: degrees(f.rotation) });
      }
      report.push({ page: i + 1, words: n });
      continue;
    }
    for (const w of kept) {
      const t = w.text.trim();
      const x = w.bbox.x0 / r.scale, y0 = w.bbox.y0 / r.scale, y1 = w.bbox.y1 / r.scale;
      const wPts = (w.bbox.x1 - w.bbox.x0) / r.scale, hPts = y1 - y0;
      const unit = font.widthOfTextAtSize(t, 1) || 1;
      const size = Math.max(1, Math.min(wPts / unit, hPts * 1.3));
      const base = f.toUser(x, y1 - hPts * 0.15);
      page.drawText(t, { x: base.x, y: base.y, size, font, opacity: 0, rotate: degrees(f.rotation) });
      n++;
    }
    report.push({ page: i + 1, words: n });
  }
  return { bytes: await save(doc), pages: report };
}

/* ------------------------------------------------------------------ compare */

export interface DiffLine { op: '=' | '+' | '-'; text: string }

export function diffLines(a: string[], b: string[]): DiffLine[] {
  const n = a.length, m = b.length;
  if (n * m > 4_000_000) {
    // too big for LCS: fall back to set difference
    const sb = new Set(b), sa = new Set(a);
    return [...a.filter((l) => !sb.has(l)).map((text) => ({ op: '-' as const, text })), ...b.filter((l) => !sa.has(l)).map((text) => ({ op: '+' as const, text }))];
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
