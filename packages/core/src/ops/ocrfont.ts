/*
 * What kind of type a scanned line is set in, measured in the page image: upright or leaning, strokes of one
 * thickness or thick and thin, letters of one width or of their own widths. Editable OCR draws the words it
 * read in the bundled face that is nearest (sans, serif or monospaced; regular, bold, italic).
 */
import type { PagePixels } from '../engine.js';

export interface Box { x0: number; x1: number; top: number; bottom: number }

/** The ink of a box of the page image, as a mask. */
function inkOf(px: PagePixels, b: Box): { w: number; h: number; on: Uint8Array; dark: Float32Array } | undefined {
  const { width: W, height: H, data, scale } = px;
  const x0 = Math.max(0, Math.floor(b.x0 * scale)), x1 = Math.min(W, Math.ceil(b.x1 * scale)), y0 = Math.max(0, Math.floor(b.top * scale)), y1 = Math.min(H, Math.ceil(b.bottom * scale));
  const w = x1 - x0, h = y1 - y0;
  if (w < 3 || h < 3) return undefined;
  // the paper is the lightest tenth of the box, the ink what is clearly darker than half-way to the darkest
  const lum = new Uint8Array(w * h), hist = new Uint32Array(256);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = ((y + y0) * W + x + x0) * 4, l = (data[i] * 3 + data[i + 1] * 6 + data[i + 2]) / 10 | 0; lum[y * w + x] = l; hist[l]++; }
  let lo = 0, hi = 255, n = 0;
  while (hi > 0 && (n += hist[hi]) < w * h * 0.1) hi--;
  n = 0;
  while (lo < 255 && (n += hist[lo]) < w * h * 0.02) lo++;
  if (hi - lo < 40) return undefined;
  const limit = (hi + lo) / 2;
  const on = new Uint8Array(w * h), dark = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) { on[i] = lum[i] < limit ? 1 : 0; dark[i] = Math.min(1, Math.max(0, (hi - lum[i]) / (hi - lo))); }
  return { w, h, on, dark };
}

/**
 * How much the letters lean: the shear that makes their upright strokes stand straight again, as the tangent
 * of the angle (0 upright, about 0.2 italic). Sheared back by the right amount, the strokes fall into few
 * columns and the count of ink per column is at its most uneven.
 */
export function slantOf(px: PagePixels, words: Box[]): number {
  const shears = [-0.1, -0.05, 0, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.35];
  const score = shears.map(() => 0);
  for (const b of words) {
    const m = inkOf(px, b);
    if (!m || m.w < m.h) continue;
    let total = 0;
    const each = shears.map((s) => {
      const off = Math.ceil(Math.abs(s) * m.h) + 1;
      const cols = new Float64Array(m.w + off * 2);
      for (let y = 0; y < m.h; y++) { const dx = Math.round(s * (m.h - 1 - y)); for (let x = 0; x < m.w; x++) if (m.on[y * m.w + x]) cols[x - dx + off]++; }
      let q = 0;
      for (const c of cols) q += c * c;
      return q;
    });
    for (const q of each) total += q;
    if (total) each.forEach((q, i) => { score[i] += q / total; });
  }
  let best = 2;
  for (let i = 0; i < shears.length; i++) if (score[i] > score[best]) best = i;
  // between the neighbours of the best, by how much each scores
  const a = score[best - 1] ?? score[best], c = score[best + 1] ?? score[best], d = a - 2 * score[best] + c;
  return shears[best] + (d < 0 ? (0.05 * (a - c)) / (2 * d) : 0);
}

/**
 * The strokes crossed along the rows (the standing ones): how much ink each crossing holds, in pixels. A scan spreads a thin stroke over two pixels and makes it paler, and the ink
 * it holds stays the same; so the ink is added up instead of counting the pixels that are dark.
 */
function crossings(m: { w: number; h: number; dark: Float32Array }, out: number[]): void {
  for (let a = 0; a < m.h; a++) {
    let mass = 0, peak = 0;
    for (let b = 0; b <= m.w; b++) {
      const d = b < m.w ? m.dark[a * m.w + b] : 0;
      if (d > 0.15) { mass += d; if (d > peak) peak = d; }
      else { if (peak > 0.5) out.push(mass); mass = 0; peak = 0; }
    }
  }
}

/** The middle one of the crossings, told more finely than a whole pixel: the mean of those near it. */
function middle(v: number[]): number {
  if (!v.length) return 0;
  v.sort((p, q) => p - q);
  const mid = v[v.length >> 1], near = v.filter((r) => r >= mid * 0.6 && r <= mid * 1.6);
  return near.reduce((a, r) => a + r, 0) / near.length;
}

/** The thickness of the standing strokes of some words, in points. */
export function strokeOf(px: PagePixels, words: Box[]): number {
  const rows: number[] = [];
  for (const b of words) { const m = inkOf(px, b); if (m) crossings(m, rows); }
  return middle(rows) / px.scale;
}

/**
 * How well a face's letter widths explain the widths the words have on the page: the spread of
 * (width on the page) / (width in the face at size 1) over the words, as a share of its middle value.
 * Small when the face is like the page's; a monospaced page fits only a monospaced face.
 */
export function fitOf(words: (Box & { text: string })[], unit: (text: string) => number): number {
  const r = words.filter((w) => [...w.text].length >= 3).map((w) => (w.x1 - w.x0) / (unit(w.text) || 1)).sort((a, b) => a - b);
  if (r.length < 4) return 1;
  const mid = r[r.length >> 1];
  const dev = r.map((v) => Math.abs(v - mid)).sort((a, b) => a - b);
  return dev[dev.length >> 1] / mid;
}

export type Family = 'sans' | 'serif' | 'mono';
export interface TypeLine { words: (Box & { text: string })[]; bold: boolean; italic: boolean }
export type Unit = (text: string, bold: boolean, italic: boolean) => number;

/**
 * fitOf for a page whose lines differ in size and weight: each line is measured with the face's own bold
 * or italic, and against its own middle value (a line has one size), and the lines are taken together.
 */
export function familyFit(lines: TypeLine[], unit: Unit): { spread: number; words: number } {
  const dev: number[] = [];
  for (const l of lines) {
    const r = l.words.filter((w) => [...w.text].length >= 3).map((w) => (w.x1 - w.x0) / (unit(w.text, l.bold, l.italic) || 1)).sort((a, b) => a - b);
    if (r.length < 2) continue;
    const mid = r[r.length >> 1];
    for (const v of r) dev.push(Math.abs(v - mid) / mid);
  }
  dev.sort((a, b) => a - b);
  return { spread: dev.length ? dev[dev.length >> 1] : 1, words: dev.length };
}

/**
 * The bundled family nearest to the type of the page. The widths of the words decide: monospaced type fits only
 * a monospaced face, and of the two others the one whose letter widths explain the page better. Where they
 * explain it equally well (within a seventh), or the page has too few words to tell, it stays sans.
 * (The thickness of lying strokes against standing ones was tried as a second sign for serif type and left out:
 * in scans of 9 to 12 point type it does not tell Times from Helvetica.)
 */
export function chooseFamily(lines: TypeLine[], units: Record<Family, Unit>): { family: Family; fit: Record<Family, number>; words: number } {
  const f = { sans: familyFit(lines, units.sans), serif: familyFit(lines, units.serif), mono: familyFit(lines, units.mono) };
  const fit = { sans: f.sans.spread, serif: f.serif.spread, mono: f.mono.spread };
  let family: Family = 'sans';
  if (f.sans.words >= 12) {
    if (fit.mono < Math.min(fit.sans, fit.serif) * 0.6) family = 'mono';
    else if (fit.serif < fit.sans * (6 / 7)) family = 'serif';
  }
  return { family, fit, words: f.sans.words };
}
