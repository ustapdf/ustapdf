/*
 * Where recognised words really are. The OCR engine reports a box and a text for each word; the box can
 * take in what stands beside the word (the edge of a frame, a rule) and the text can carry a mark read
 * from it. Here the words are put into lines and each word is measured again from its own ink: the
 * connected shapes of the page image inside its line, without the shapes that reach out of the line.
 */
import type { OcrWord, PagePixels } from '../engine.js';

/** A recognised word in page points (top-left origin). */
export interface LaidWord {
  text: string; confidence: number;
  /** the box of its ink (or the engine's box when it could not be measured) */
  x0: number; x1: number; top: number; bottom: number;
  /** baseline of its line */
  base: number;
  /** index of its line, top to bottom */
  line: number;
  /** measured from the image */
  measured: boolean;
}

const median = (v: number[]) => [...v].sort((a, b) => a - b)[v.length >> 1];
const MARK = /[;:,.'`´‘’|"_-]/;
const DESCENDS = /[gjpqyşçğŞÇ,;]/;

interface Shape { x0: number; x1: number; y0: number; y1: number; n: number }

/** Connected ink shapes of a region of the page image (pixel coordinates of the page). */
function shapes(px: PagePixels, rx0: number, ry0: number, rx1: number, ry1: number): Shape[] {
  const { width: W, data } = px;
  const w = rx1 - rx0, h = ry1 - ry0;
  if (w <= 0 || h <= 0) return [];
  // background: the most frequent colour; ink: what differs from it clearly (relative to the strongest difference there)
  const counts = new Map<number, number>();
  for (let y = ry0; y < ry1; y += 2) for (let x = rx0; x < rx1; x += 2) { const i = (y * W + x) * 4, k = ((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3); counts.set(k, (counts.get(k) ?? 0) + 1); }
  let bk = 0, best = -1;
  for (const [k, n] of counts) if (n > best) { best = n; bk = k; }
  const bg = [((bk >> 10) & 31) * 8 + 4, ((bk >> 5) & 31) * 8 + 4, (bk & 31) * 8 + 4];
  const diff = new Uint16Array(w * h);
  const hist = new Uint32Array(766);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = ((y + ry0) * W + x + rx0) * 4;
    const d = Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]);
    diff[y * w + x] = d; hist[d]++;
  }
  let strongest = 765, over = 0;
  while (strongest > 0 && (over += hist[strongest]) < w * h * 0.005) strongest--;
  const limit = Math.max(48, strongest * 0.4);
  const seen = new Uint8Array(w * h);
  const out: Shape[] = [];
  const stack: number[] = [];
  for (let s = 0; s < w * h; s++) {
    if (seen[s] || diff[s] <= limit) continue;
    const sh: Shape = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, n: 0 };
    stack.push(s); seen[s] = 1;
    while (stack.length) {
      const p = stack.pop()!, x = p % w, y = (p - x) / w;
      sh.n++; if (x < sh.x0) sh.x0 = x; if (x > sh.x1) sh.x1 = x; if (y < sh.y0) sh.y0 = y; if (y > sh.y1) sh.y1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const q = ny * w + nx;
        if (!seen[q] && diff[q] > limit) { seen[q] = 1; stack.push(q); }
      }
    }
    out.push({ x0: sh.x0 + rx0, x1: sh.x1 + rx0 + 1, y0: sh.y0 + ry0, y1: sh.y1 + ry0 + 1, n: sh.n });
  }
  return out;
}

/**
 * Put recognised words into lines and measure them. `scale` is pixels per point of the image the words
 * were recognised in; `px` is the page image to measure in (any resolution), or nothing to keep the boxes.
 */
export function layoutWords(words: OcrWord[], scale: number, px?: PagePixels): LaidWord[] {
  const ws: (LaidWord & { h: number })[] = words.map((w) => ({
    text: w.text.trim(), confidence: w.confidence, x0: w.bbox.x0 / scale, x1: w.bbox.x1 / scale, top: w.bbox.y0 / scale, bottom: w.bbox.y1 / scale,
    base: w.bbox.y1 / scale, line: 0, measured: false, h: (w.bbox.y1 - w.bbox.y0) / scale,
  })).filter((w) => w.text && w.x1 > w.x0 && w.bottom > w.top);
  // lines: the middle of a word lies near the middle of another of its line
  const lines: (typeof ws)[] = [];
  for (const q of [...ws].sort((a, b) => (a.top + a.bottom) - (b.top + b.bottom) || a.x0 - b.x0)) {
    const mid = (q.top + q.bottom) / 2;
    const line = lines.find((l) => l.some((o) => Math.abs(mid - (o.top + o.bottom) / 2) < Math.min(o.h, q.h) * 0.4 && Math.max(o.h, q.h) < Math.min(o.h, q.h) * 3));
    if (line) line.push(q); else lines.push([q]);
  }
  lines.sort((a, b) => median(a.map((q) => q.top)) - median(b.map((q) => q.top)));
  lines.forEach((line, k) => {
    line.sort((a, b) => a.x0 - b.x0);
    const h = median(line.map((q) => q.h));
    const fits = line.filter((q) => q.h <= h * 1.3);
    const top = median(fits.map((q) => q.top)), bottom = median(fits.map((q) => q.bottom));
    const flat = fits.filter((q) => !DESCENDS.test(q.text));
    let base = flat.length ? median(flat.map((q) => q.bottom)) : bottom - (bottom - top) * 0.2;
    for (const q of line) q.line = k;
    if (px) {
      const S = px.scale, band = (bottom - top) * S;
      const rx0 = Math.max(0, Math.floor((line[0].x0 - px.region.x) * S - band)), rx1 = Math.min(px.width, Math.ceil((line[line.length - 1].x1 - px.region.x) * S + band));
      const by0 = (top - px.region.y) * S, by1 = (bottom - px.region.y) * S;
      const ry0 = Math.max(0, Math.floor(by0 - band)), ry1 = Math.min(px.height, Math.ceil(by1 + band));
      // a shape that reaches out of the line, or a long thin one, is not a letter of this line
      const own = shapes(px, rx0, ry0, rx1, ry1).filter((s) => s.y0 > by0 - band * 0.6 && s.y1 < by1 + band * 0.6 && s.y0 > ry0 && s.y1 < ry1 && !(s.x1 - s.x0 > band * 3 && s.y1 - s.y0 < band * 0.2) && s.y1 > by0 && s.y0 < by1);
      const got = new Map<LaidWord, Shape[]>();
      for (const s of own) {
        // to the word whose box it overlaps most; a stroke just outside every box goes to the word it touches
        let bestW: LaidWord | undefined, bestV = 0;
        for (const q of line) {
          const a = (q.x0 - px.region.x) * S, b = (q.x1 - px.region.x) * S;
          const ov = Math.min(b, s.x1) - Math.max(a, s.x0);
          const v = ov > 0 ? ov : -Math.max(a - s.x1, s.x0 - b) > -band * 0.15 ? 0.001 : 0;
          if (v > bestV) { bestV = v; bestW = q; }
        }
        if (bestW) got.set(bestW, [...(got.get(bestW) ?? []), s]);
      }
      const bottoms: number[] = [];
      for (const q of line) {
        const g = got.get(q);
        if (!g?.length) continue;
        const was = { x0: q.x0, x1: q.x1 };
        q.x0 = Math.min(...g.map((s) => s.x0)) / S + px.region.x; q.x1 = Math.max(...g.map((s) => s.x1)) / S + px.region.x;
        q.top = Math.min(...g.map((s) => s.y0)) / S + px.region.y; q.bottom = Math.max(...g.map((s) => s.y1)) / S + px.region.y;
        q.measured = true;
        // letters stand on the baseline: the bottoms of the larger shapes say where it is
        for (const s of g) if (s.y1 - s.y0 > band * 0.45) bottoms.push(s.y1);
        // a mark the engine read where the word's own ink does not reach was read off something else
        const lead = /^[^\p{L}\p{N}]+(?=[\p{L}\p{N}])/u.exec(q.text)?.[0], trail = /(?<=[\p{L}\p{N}])[^\p{L}\p{N}]+$/u.exec(q.text)?.[0];
        const gapL = q.x0 - was.x0, gapR = was.x1 - q.x1, need = (bottom - top) * 0.2;
        if (lead && [...lead].every((ch) => MARK.test(ch)) && gapL > need) q.text = q.text.slice(lead.length);
        if (trail && [...trail].every((ch) => MARK.test(ch)) && gapR > need) q.text = q.text.slice(0, -trail.length);
      }
      if (bottoms.length) {
        // the most frequent bottom (letters without descenders outnumber the others on a line)
        const bins = new Map<number, number>();
        for (const b of bottoms) for (const d of [-1, 0, 1]) bins.set(b + d, (bins.get(b + d) ?? 0) + (d ? 1 : 2));
        let bb = bottoms[0], bn = -1;
        for (const [b, n] of bins) if (n > bn || (n === bn && b < bb)) { bn = n; bb = b; }
        base = bb / S + px.region.y;
      }
    }
    for (const q of line) q.base = base;
  });
  return ws.filter((w) => w.text).map(({ h, ...w }) => w);
}
