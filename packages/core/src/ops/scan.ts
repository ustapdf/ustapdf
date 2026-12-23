/*
 * Page analysis on rendered pixels: blank pages (#13), page orientation (#14) and photos scanned
 * together on one page (#20).
 */
import { PDFDict, PDFName, PDFStream, type PDFDocument } from '@cantoo/pdf-lib';
import type { Engine, PagePixels, PageText } from '../engine.js';
import { PdfToolError, pageFrame, parsePages } from '../util.js';
import { loadToRead } from './common.js';
import { IDENTITY, apply, mul, num, parseContent, type Matrix } from './contentstream.js';
import { pageContent, pageGlyphs } from './glyphs.js';

function needEngine(engine?: Engine): Engine & { renderPixels: NonNullable<Engine['renderPixels']> } {
  if (!engine?.renderPixels) throw new PdfToolError('This operation needs the rendering engine, which is not available here', { next: 'use the UstaPDF MCP server or the editor, which include it' });
  return engine as any;
}

const lum = (d: Uint8ClampedArray, i: number) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];

/** Background luminance: the most common brightness (scans are rarely pure white). */
function background(px: PagePixels): number {
  const hist = new Uint32Array(256);
  const d = px.data;
  for (let i = 0; i < d.length; i += 4) hist[Math.round(lum(d, i))]++;
  let best = 255;
  for (let v = 0; v < 256; v++) if (hist[v] > hist[best]) best = v;
  return best;
}

/** Share of pixels that differ clearly from the background, ignoring a thin border (scanner edges). */
export function inkRatio(px: PagePixels, tolerance = 48): number {
  const { width: w, height: h, data: d } = px;
  const bg = background(px);
  const mx = Math.floor(w * 0.03), my = Math.floor(h * 0.03);
  let ink = 0, total = 0;
  for (let y = my; y < h - my; y++) {
    for (let x = mx; x < w - mx; x++) {
      const i = (y * w + x) * 4;
      total++;
      if (Math.abs(lum(d, i) - bg) > tolerance) ink++;
    }
  }
  return total ? ink / total : 0;
}

export interface BlankPage { page: number; ink: number; text: boolean }

/**
 * Pages with no text and nothing drawn. A page is not blank when it has a stroke: a connected shape at
 * least `STROKE_PT` long (a signature, a line of handwriting, a rule), however little of the page it
 * covers. Scanner dust is many small specks and passes. `threshold` is the share of ink pixels, in
 * percent, above which a page is not blank either (default 0.1%).
 */
const STROKE_PT = 5;
export async function findBlankPages(engine: Engine | undefined, bytes: Uint8Array, o: { pages?: string; threshold?: number } = {}): Promise<{ blank: BlankPage[]; checked: number }> {
  const e = needEngine(engine);
  const count = await e.pageCount(bytes);
  const idx = parsePages(o.pages ?? 'all', count);
  const limit = (o.threshold ?? 0.1) / 100;
  const blank: BlankPage[] = [];
  for (const i of idx) {
    const pt = await e.pageText(bytes, i + 1);
    const hasText = /\S/.test(pt.text);
    if (hasText) continue;
    const px = await e.renderPixels(bytes, i + 1, { dpi: 72, annotations: true, maxPixels: 1400 });
    const ink = inkRatio(px);
    if (ink > limit || hasStroke(px, STROKE_PT * px.scale)) continue;
    blank.push({ page: i + 1, ink: Math.round(ink * 1e5) / 1e3, text: false });
  }
  return { blank, checked: idx.length };
}

/** Is there a connected shape at least `min` pixels long, away from the outer 3% of the page (scan edges)? */
function hasStroke(px: PagePixels, min: number, tolerance = 48): boolean {
  const { width: w, height: h, data: d } = px;
  const bg = background(px);
  const mx = Math.floor(w * 0.03), my = Math.floor(h * 0.03);
  const seen = new Uint8Array(w * h);
  const ink = (x: number, y: number) => Math.abs(lum(d, (y * w + x) * 4) - bg) > tolerance;
  const stack: number[] = [];
  for (let y = my; y < h - my; y++) for (let x = mx; x < w - mx; x++) {
    const s = y * w + x;
    if (seen[s] || !ink(x, y)) continue;
    let x0 = x, x1 = x, y0 = y, y1 = y;
    stack.push(s); seen[s] = 1;
    while (stack.length) {
      const p = stack.pop()!, cx = p % w, cy = (p - cx) / w;
      if (cx < x0) x0 = cx; if (cx > x1) x1 = cx; if (cy < y0) y0 = cy; if (cy > y1) y1 = cy;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = cx + dx, ny = cy + dy;
        if (nx < mx || ny < my || nx >= w - mx || ny >= h - my) continue;
        const q = ny * w + nx;
        if (!seen[q] && ink(nx, ny)) { seen[q] = 1; stack.push(q); }
      }
    }
    if (Math.max(x1 - x0, y1 - y0) + 1 >= min) return true;
  }
  return false;
}

/* --------------------------------------------------------------------- #14 page orientation */

/** Rotate RGBA pixels clockwise by k quarter turns. */
export function rotatePixels(px: { width: number; height: number; data: Uint8ClampedArray }, k: number): { width: number; height: number; data: Uint8ClampedArray } {
  k = ((k % 4) + 4) % 4;
  if (!k) return px;
  const { width: w, height: h, data: d } = px;
  const W = k % 2 ? h : w, H = k % 2 ? w : h;
  const out = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [X, Y] = k === 1 ? [h - 1 - y, x] : k === 2 ? [w - 1 - x, h - 1 - y] : [y, w - 1 - x];
      const s = (y * w + x) * 4, t = (Y * W + X) * 4;
      out[t] = d[s]; out[t + 1] = d[s + 1]; out[t + 2] = d[s + 2]; out[t + 3] = d[s + 3];
    }
  }
  return { width: W, height: H, data: out };
}

/**
 * Are the text lines horizontal? Text lines make the row profile of dark pixels alternate (lines /
 * gaps) far more than the column profile. >1: horizontal, <1: vertical.
 */
export function lineDirection(px: PagePixels): number {
  const { width: w, height: h, data: d } = px;
  const bg = background(px);
  const rows = new Float64Array(h), cols = new Float64Array(w);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (bg - lum(d, (y * w + x) * 4) > 60) { rows[y]++; cols[x]++; }
  const variance = (a: Float64Array, n: number) => {
    // differences between neighbours: high for alternating lines and gaps, low for smooth margins
    let s = 0; for (let i = 1; i < a.length; i++) s += (a[i] - a[i - 1]) ** 2;
    return s / Math.max(1, a.length) / Math.max(1, n * n);
  };
  const vr = variance(rows, w), vc = variance(cols, h);
  return vc ? vr / vc : vr ? Infinity : 1;
}

export interface Orientation { page: number; rotate: 0 | 90 | 180 | 270; sure: boolean; scores: Record<number, number> }

/**
 * Find how far each page must be turned (clockwise) to stand upright: the line direction narrows
 * it to two candidates, OCR decides between them (recognisable words only come out upright).
 */
export async function detectOrientation(engine: Engine | undefined, bytes: Uint8Array, o: { pages?: string; lang?: string; onlyWithoutText?: boolean } = {}): Promise<Orientation[]> {
  const e = needEngine(engine);
  if (!e.ocr || !e.encodePixels) throw new PdfToolError('Finding the page direction needs OCR, which is not available here', { next: 'use the UstaPDF MCP server or the desktop editor' });
  const count = await e.pageCount(bytes);
  const out: Orientation[] = [];
  for (const i of parsePages(o.pages ?? 'all', count)) {
    if (o.onlyWithoutText) {
      const pt = await e.pageText(bytes, i + 1);
      if (pt.text.replace(/\s/g, '').length > 40) continue;
    }
    const px = await e.renderPixels(bytes, i + 1, { dpi: 150, maxPixels: 2000, annotations: false });
    if (inkRatio(px) < 0.002) { out.push({ page: i + 1, rotate: 0, sure: true, scores: {} }); continue; } // blank
    const dir = lineDirection(await e.renderPixels(bytes, i + 1, { dpi: 40, maxPixels: 600, annotations: false }));
    const order: number[] = dir >= 1 ? [0, 2, 1, 3] : [1, 3, 0, 2];
    const scores: Record<number, number> = {};
    const score = async (k: number) => {
      const png = await e.encodePixels!(rotatePixels(px, k), 'image/png');
      const words = await e.ocr!(png, o.lang ?? 'tur+eng');
      // words that look like words, weighted by confidence
      return words.filter((w) => w.confidence >= 55 && /\p{L}{2,}/u.test(w.text)).reduce((s, w) => s + w.confidence / 100, 0);
    };
    for (const k of order.slice(0, 2)) scores[k * 90] = Math.round((await score(k)) * 10) / 10;
    // nothing readable along this axis: the line direction was wrong, try the other two
    if (Math.max(...Object.values(scores)) < 3) for (const k of order.slice(2)) scores[k * 90] = Math.round((await score(k)) * 10) / 10;
    const ranked = Object.entries(scores).sort((a, b) => b[1] - a[1]);
    const [best, second] = ranked;
    const sure = best[1] >= 3 && best[1] >= (second?.[1] ?? 0) * 1.6 + 1;
    out.push({ page: i + 1, rotate: (sure ? Number(best[0]) : 0) as Orientation['rotate'], sure, scores });
  }
  return out;
}

/* --------------------------------------------------------------------- #20 photos on one scan */

export interface FoundPhoto { page: number; index: number; angle: number; width: number; height: number; pixels: { width: number; height: number; data: Uint8ClampedArray } }

/**
 * Find photos scanned together on one page (rectangles on the plain scanner background), and cut
 * each one out straightened. Works on a low-resolution mask: pixels clearly unlike the background,
 * closed with a small dilation, then connected areas; the tilt is the angle whose bounding box
 * around the area is smallest.
 */
export async function findPhotos(engine: Engine | undefined, bytes: Uint8Array, o: { pages?: string; dpi?: number; minSize?: number; tolerance?: number } = {}): Promise<FoundPhoto[]> {
  const e = needEngine(engine);
  const count = await e.pageCount(bytes);
  const out: FoundPhoto[] = [];
  for (const pi of parsePages(o.pages ?? 'all', count)) {
    const full = await e.renderPixels(bytes, pi + 1, { dpi: o.dpi ?? 200, annotations: false, maxPixels: 5000 });
    // detection on a small copy (~1/6)
    const f = Math.max(1, Math.round(full.width / 400));
    const w = Math.floor(full.width / f), h = Math.floor(full.height / f);
    const bgPx = { ...full };
    const bgL = background(bgPx);
    // background colour: average of pixels near the background brightness
    let br = 0, bgc = 0, bb = 0, n = 0;
    for (let i = 0; i < full.data.length; i += 4 * 97) if (Math.abs(lum(full.data, i) - bgL) < 6) { br += full.data[i]; bgc += full.data[i + 1]; bb += full.data[i + 2]; n++; }
    const bg = n ? [br / n, bgc / n, bb / n] : [bgL, bgL, bgL];
    const tol = o.tolerance ?? 28;
    const mask = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      // a cell is "photo" when any of a few samples in it differs from the background
      let hit = 0;
      for (const [dx, dy] of [[0, 0], [f >> 1, f >> 1], [f - 1, 0], [0, f - 1]]) {
        const i = ((y * f + dy) * full.width + x * f + dx) * 4;
        if (Math.abs(full.data[i] - bg[0]) + Math.abs(full.data[i + 1] - bg[1]) + Math.abs(full.data[i + 2] - bg[2]) > tol * 3) hit++;
      }
      mask[y * w + x] = hit ? 1 : 0;
    }
    // close small holes (white areas inside photos) with a dilation of 2 cells
    const dil = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const X = x + dx, Y = y + dy; if (X >= 0 && Y >= 0 && X < w && Y < h) dil[Y * w + X] = 1; }
    }
    // connected areas
    const label = new Int32Array(w * h);
    let next = 0;
    const minArea = (o.minSize ?? 0.02) * w * h;
    for (let s = 0; s < w * h; s++) {
      if (!dil[s] || label[s]) continue;
      next++;
      const stack = [s];
      label[s] = next;
      const pts: number[] = [];
      while (stack.length) {
        const p = stack.pop()!;
        pts.push(p);
        const x = p % w, y = (p / w) | 0;
        for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, y > 0 ? p - w : -1, y < h - 1 ? p + w : -1]) if (q >= 0 && dil[q] && !label[q]) { label[q] = next; stack.push(q); }
      }
      if (pts.length < minArea) continue;
      // smallest bounding box over tilt angles −20…20° (the dilation adds 2 cells all round)
      let best = { area: Infinity, a: 0, minU: 0, maxU: 0, minV: 0, maxV: 0 };
      for (let deg = -20; deg <= 20; deg += 0.5) {
        const r = (deg * Math.PI) / 180, c = Math.cos(r), sn = Math.sin(r);
        let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
        for (const p of pts) { const x = p % w, y = (p / w) | 0; const u = x * c + y * sn, v = -x * sn + y * c; if (u < minU) minU = u; if (u > maxU) maxU = u; if (v < minV) minV = v; if (v > maxV) maxV = v; }
        const area = (maxU - minU) * (maxV - minV);
        if (area < best.area - 1e-6) best = { area, a: deg, minU, maxU, minV, maxV };
      }
      // back to full resolution, without the dilation margin, plus a small inset
      const r = (best.a * Math.PI) / 180, c = Math.cos(r), sn = Math.sin(r);
      const inset = 2.5;
      const u0 = (best.minU + inset) * f, u1 = (best.maxU + 1 - inset) * f, v0 = (best.minV + inset) * f, v1 = (best.maxV + 1 - inset) * f;
      const W = Math.max(1, Math.round(u1 - u0)), H = Math.max(1, Math.round(v1 - v0));
      const data = new Uint8ClampedArray(W * H * 4);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const u = u0 + x + 0.5, v = v0 + y + 0.5;
        // inverse rotation, bilinear
        const sx = u * c - v * sn - 0.5, sy = u * sn + v * c - 0.5;
        const x0 = Math.floor(sx), y0 = Math.floor(sy), fx = sx - x0, fy = sy - y0;
        const t = (y * W + x) * 4;
        for (let ch = 0; ch < 3; ch++) {
          const px = (X: number, Y: number) => full.data[(Math.min(full.height - 1, Math.max(0, Y)) * full.width + Math.min(full.width - 1, Math.max(0, X))) * 4 + ch];
          data[t + ch] = px(x0, y0) * (1 - fx) * (1 - fy) + px(x0 + 1, y0) * fx * (1 - fy) + px(x0, y0 + 1) * (1 - fx) * fy + px(x0 + 1, y0 + 1) * fx * fy;
        }
        data[t + 3] = 255;
      }
      out.push({ page: pi + 1, index: out.filter((p) => p.page === pi + 1).length + 1, angle: best.a, width: W, height: H, pixels: { width: W, height: H, data } });
    }
  }
  return out;
}

/**
 * Pages that are only a picture. checked: how many pages were read (all of them, unless the caller
 * asked for a part). unseen: textless pages among `pages` that were not looked at, so an empty one
 * may be among them.
 */
export interface ScannedPages { pages: number[]; checked: number; total: number; unseen?: number; /** pages whose text could not be read */ unread?: number[] }
const INK_LOOKS = 40;

/** Share of the page that its text covers (the boxes of its words). */
const textCover = (pt: PageText) => (pt.width && pt.height ? pt.items.reduce((a, it) => a + (it.str.trim() ? it.width * it.height : 0), 0) / (pt.width * pt.height) : 1);
/** Text that covers less of the page than this may be something written on a scan; a page of writing covers more. */
const STAMP_COVER = 0.05;

let lastDoc: { bytes: Uint8Array; doc: Promise<PDFDocument> } | undefined;
const docOf = (bytes: Uint8Array) => (lastDoc?.bytes === bytes ? lastDoc : (lastDoc = { bytes, doc: loadToRead(bytes) })).doc;

/** Does one picture cover (nearly) the whole page? Read from the page's content, where the picture is placed. */
function pictureCoversPage(doc: PDFDocument, index: number): boolean {
  const page = doc.getPage(index);
  const frame = pageFrame(page);
  const xo = page.node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict);
  let ctm: Matrix = [...IDENTITY] as Matrix;
  const stack: Matrix[] = [];
  for (const op of parseContent(pageContent(doc, page))) {
    const a = op.operands;
    if (op.op === 'q') stack.push(ctm);
    else if (op.op === 'Q') ctm = stack.pop() ?? ctm;
    else if (op.op === 'cm') ctm = mul([num(a[0], 1), num(a[1]), num(a[2]), num(a[3], 1), num(a[4]), num(a[5])], ctm);
    else if (op.op === 'Do' || op.op === 'BI') {
      if (op.op === 'Do') {
        const x = xo?.lookup(PDFName.of(a[0]?.text.slice(1) ?? ''));
        if (!(x instanceof PDFStream) || x.dict.get(PDFName.of('Subtype')) !== PDFName.of('Image')) continue;
      }
      const v = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => { const [ux, uy] = apply(ctm, x, y); return frame.toVisual(ux, uy); });
      const x0 = Math.max(0, Math.min(...v.map((q) => q.x))), x1 = Math.min(frame.width, Math.max(...v.map((q) => q.x)));
      const y0 = Math.max(0, Math.min(...v.map((q) => q.y))), y1 = Math.min(frame.height, Math.max(...v.map((q) => q.y)));
      if ((x1 - x0) * (y1 - y0) >= frame.width * frame.height * 0.8) return true;
    }
  }
  return false;
}

/**
 * A page with a little text: is it a scan that something was written on? It is when
 * - the text stands only in the head or foot of the page, where page numbers, file numbers and fax lines
 *   are written (a title on a cover photograph, a caption under a figure stand elsewhere);
 * - a picture covers the page, and none of the text is an invisible layer over it (that page has been
 *   read already);
 * - the picture shows marks where the page has no text, as paper with writing does: on a part of the
 *   page, not all over it as in a photograph.
 */
export const writtenOnScan = (engine: Engine, bytes: Uint8Array, page: number, pt: PageText) => stampedScan(engine, bytes, page, pt);
async function stampedScan(engine: Engine, bytes: Uint8Array, page: number, pt: PageText): Promise<boolean> {
  if (!engine.renderPixels || textCover(pt) >= STAMP_COVER) return false;
  if (pt.items.some((it) => it.str.trim() && it.y + it.height > pt.height * 0.12 && it.y < pt.height * 0.88)) return false;
  const doc = await docOf(bytes);
  if (!pictureCoversPage(doc, page - 1)) return false;
  if ([...pageGlyphs(doc, doc.getPage(page - 1)).shows.values()].some((sh) => sh.invisible)) return false;
  const px = await engine.renderPixels(bytes, page, { dpi: 24 });
  const { width: w, height: h, data: d, scale } = px;
  const bg = background(px);
  const mask = new Uint8Array(w * h);
  for (const it of pt.items) {
    if (!it.str.trim()) continue;
    const x0 = Math.max(0, Math.floor((it.x - 2) * scale)), x1 = Math.min(w, Math.ceil((it.x + it.width + 2) * scale));
    const y0 = Math.max(0, Math.floor((it.y - 2) * scale)), y1 = Math.min(h, Math.ceil((it.y + it.height + 2) * scale));
    for (let y = y0; y < y1; y++) mask.fill(1, y * w + x0, y * w + x1);
  }
  const mx = Math.floor(w * 0.03), my = Math.floor(h * 0.03);
  let ink = 0, total = 0;
  for (let y = my; y < h - my; y++) for (let x = mx; x < w - mx; x++) {
    if (mask[y * w + x]) continue;
    total++;
    if (Math.abs(lum(d, (y * w + x) * 4) - bg) > 48) ink++;
  }
  const share = total ? ink / total : 0;
  return share > 0.0015 && share < 0.45;
}

/**
 * Which pages are scans, without OCR: no text, but something drawn; or a picture of a page with a
 * little text written on it later. The text of every page is read:
 * a sample would miss a scanned page between two that were read. `from`/`to` (1-based, inclusive)
 * read a part, for a host that finishes the rest later. Looking at a page is about a hundred times
 * slower than reading its text, so of many textless pages `looks` are looked at; the others are
 * taken as scans (reading an empty page finds nothing, missing a scan loses its text) and counted
 * in `unseen`.
 */
export async function scannedPages(engine: Engine | undefined, bytes: Uint8Array, pageCount: number, o: { from?: number; to?: number; looks?: number } = {}): Promise<ScannedPages | undefined> {
  if (!engine || pageCount < 1) return undefined;
  const from = Math.max(1, o.from ?? 1), to = Math.min(pageCount, o.to ?? pageCount);
  if (to < from) return undefined;
  const textless: number[] = [], unread: number[] = [], written: { page: number; text: PageText }[] = [];
  for (let p = from; p <= to; p++) {
    try {
      const pt = await engine.pageText(bytes, p);
      if (pt.text.replace(/\s/g, '').length < 3) textless.push(p);
      else if (textCover(pt) < STAMP_COVER) written.push({ page: p, text: pt });
    } catch { unread.push(p); }
  }
  // a scan with something written on it later (a page number, a file number, a stamp) has text, and is a scan
  for (const p of written) {
    try { if (await stampedScan(engine, bytes, p.page, p.text)) textless.push(p.page); } catch { /* stays a text page */ }
  }
  textless.sort((a, b) => a - b);
  let pages = textless, unseen = 0;
  if (textless.length && engine.renderPixels) {
    const max = o.looks ?? INK_LOOKS;
    const look = textless.length <= max ? textless : Array.from({ length: max }, (_, i) => textless[Math.round((i * (textless.length - 1)) / (max - 1))]);
    const looked = new Set(look), drawn = new Set<number>();
    for (const p of look) {
      try { if (inkRatio(await engine.renderPixels(bytes, p, { dpi: 24 })) > 0.0015) drawn.add(p); } catch { looked.delete(p); }
    }
    unseen = textless.length - looked.size;
    // nothing drawn on any page looked at: the others are not called scans on no evidence (unseen still counts them)
    pages = drawn.size ? textless.filter((p) => !looked.has(p) || drawn.has(p)) : [];
  }
  if (!pages.length && !unseen && !unread.length) return undefined;
  return { pages, checked: to - from + 1, total: pageCount, ...(unseen ? { unseen } : {}), ...(unread.length ? { unread } : {}) };
}

/** [1,2,3,7] → "1-3,7", the form every pages parameter takes. */
export function pageRanges(pages: number[]): string {
  const out: string[] = [];
  for (let i = 0; i < pages.length; i++) {
    let j = i;
    while (j + 1 < pages.length && pages[j + 1] === pages[j] + 1) j++;
    out.push(j > i ? `${pages[i]}-${pages[j]}` : String(pages[i]));
    i = j;
  }
  return out.join(',');
}
