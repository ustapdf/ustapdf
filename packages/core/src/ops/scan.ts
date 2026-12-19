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
