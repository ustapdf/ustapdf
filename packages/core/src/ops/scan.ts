/*
 * Page analysis on rendered pixels: blank pages (#13), page orientation (#14) and photos scanned
 * together on one page (#20).
 */
import type { Engine, PagePixels } from '../engine.js';
import { PdfToolError, parsePages } from '../util.js';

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
 * Pages with no text and (almost) nothing drawn. `threshold` is the share of "ink" pixels, in
 * percent, below which a page counts as blank (default 0.1%: scanner dust passes, a short line
 * of handwriting does not).
 */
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
    const px = await e.renderPixels(bytes, i + 1, { dpi: 36, annotations: true, maxPixels: 600 });
    const ink = inkRatio(px);
    if (ink <= limit) blank.push({ page: i + 1, ink: Math.round(ink * 1e5) / 1e3, text: false });
  }
  return { blank, checked: idx.length };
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
