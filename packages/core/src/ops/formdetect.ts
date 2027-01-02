/* Find where a flat form wants to be filled in, like Acrobat's "Prepare Form": empty boxes and table cells, small
 * squares (check boxes) and dotted or underlined blanks, each named after its label (the cell on its left, the
 * column heading above, or the text beside it). The page is looked at as an image, so drawn and scanned forms work
 * too; labels that are drawn rather than written as text are read with OCR when the host has it. */
import { readWords } from './ocrchoice.js';
import { PdfToolError } from '../util.js';
import type { Engine, OcrWord, Rect } from '../engine.js';
import { ocrLanguage } from './ocrlayout.js';
import type { NewField } from './forms.js';

export interface DetectedField extends NewField {
  /** where the name came from */
  label: 'left' | 'column' | 'beside' | 'inside' | 'none';
}

export interface DetectOptions {
  /** read drawn labels with OCR: default when the page has too little text and the host can OCR */
  ocr?: boolean;
  lang?: string;
}

interface Word { text: string; x: number; y: number; w: number; h: number }
interface HLine { y: number; x1: number; x2: number }
interface VLine { x: number; y1: number; y2: number }
interface Cell { x: number; y: number; w: number; h: number; filled: boolean; words: Word[]; ink: number }

const DPI = 150;

/** Reading the labels failed: say so, an empty result would look like a page without labels. */
function ocrFailed(e: unknown): never {
  throw new PdfToolError(`The labels could not be read: text recognition failed (${(e as Error)?.message ?? e})`, { why: 'the recognition data could not be loaded (no network on first use, or OCR turned off)', next: 'run again with ocr=false to make the fields without names taken from their labels' });
}

export async function detectFields(engine: Engine, bytes: Uint8Array, page: number, o: DetectOptions = {}, taken: Rect[] = []): Promise<DetectedField[]> {
  if (!engine.renderPixels) throw new Error('This host cannot render pages to pixels');
  const px = await engine.renderPixels(bytes, page, { dpi: DPI, annotations: false, maxPixels: 4000 });
  const { width: W, height: H, data } = px;
  const s = px.scale; // pixels per point
  const lum = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) lum[i] = (data[i * 4] * 299 + data[i * 4 + 1] * 587 + data[i * 4 + 2] * 114) / 1000;
  // what counts as drawn is measured against this page: its paper (the most frequent brightness) and its
  // darkest ink. A fixed limit missed pale grey rules and took a tinted scan for solid ink.
  const hist = new Uint32Array(256);
  for (let i = 0; i < W * H; i++) hist[lum[i]]++;
  let paper = 255, most = -1;
  for (let v = 0; v < 256; v++) if (hist[v] > most) { most = hist[v]; paper = v; }
  let darkest = 0, inkSeen = 0;
  while (darkest < paper && (inkSeen += hist[darkest]) < W * H * 0.002) darkest++;
  const DARK = paper - Math.max(28, (paper - darkest) * 0.2);
  const dark = (x: number, y: number) => x >= 0 && y >= 0 && x < W && y < H && lum[y * W + x] < DARK;

  /* ---------------------------------------------------------------- lines (also the edges of filled bars) */
  const minLen = Math.round(7 * s), gap = 2, thick = Math.round(2.5 * s);
  const hRuns: HLine[] = [];
  for (let y = 0; y < H; y++) {
    let start = -1, last = -10;
    for (let x = 0; x <= W; x++) {
      const edge = x < W && dark(x, y) && (!dark(x, y - 1) || !dark(x, y + 1));
      if (edge) { if (start < 0 || x - last > gap + 1) { if (start >= 0 && last - start >= minLen) hRuns.push({ y, x1: start, x2: last }); start = x; } last = x; }
    }
    if (start >= 0 && last - start >= minLen) hRuns.push({ y, x1: start, x2: last });
  }
  const vRuns: VLine[] = [];
  for (let x = 0; x < W; x++) {
    let start = -1, last = -10;
    for (let y = 0; y <= H; y++) {
      const edge = y < H && dark(x, y) && (!dark(x - 1, y) || !dark(x + 1, y));
      if (edge) { if (start < 0 || y - last > gap + 1) { if (start >= 0 && last - start >= minLen) vRuns.push({ x, y1: start, y2: last }); start = y; } last = y; }
    }
    if (start >= 0 && last - start >= minLen) vRuns.push({ x, y1: start, y2: last });
  }
  // the two edges of one stroke (or a stroke a few pixels thick) become one line
  const hLines: HLine[] = [];
  for (const r of hRuns.sort((a, b) => a.y - b.y || a.x1 - b.x1)) {
    const l = hLines.find((l) => r.y - l.y <= thick && r.x1 <= l.x2 + gap && r.x2 >= l.x1 - gap && Math.min(r.x2, l.x2) - Math.max(r.x1, l.x1) > 0.5 * Math.min(r.x2 - r.x1, l.x2 - l.x1));
    if (l) { l.x1 = Math.min(l.x1, r.x1); l.x2 = Math.max(l.x2, r.x2); } else hLines.push({ ...r });
  }
  const vLines: VLine[] = [];
  for (const r of vRuns.sort((a, b) => a.x - b.x || a.y1 - b.y1)) {
    const l = vLines.find((l) => r.x - l.x <= thick && r.y1 <= l.y2 + gap && r.y2 >= l.y1 - gap && Math.min(r.y2, l.y2) - Math.max(r.y1, l.y1) > 0.5 * Math.min(r.y2 - r.y1, l.y2 - l.y1));
    if (l) { l.y1 = Math.min(l.y1, r.y1); l.y2 = Math.max(l.y2, r.y2); } else vLines.push({ ...r });
  }

  /* ---------------------------------------------------------------- closed boxes */
  const tol = Math.round(2.5 * s), minCell = Math.round(6 * s);
  const boxes: { x: number; y: number; w: number; h: number }[] = [];
  for (const a of hLines) {
    const vs = vLines.filter((v) => v.x >= a.x1 - tol && v.x <= a.x2 + tol && v.y1 <= a.y + tol && v.y2 > a.y + minCell).sort((p, q) => p.x - q.x);
    for (let i = 0; i + 1 < vs.length; i++) {
      const L = vs[i];
      // the nearest right side that closes a box (letter stems such as "İ" stand in between and close nothing)
      let R: VLine | undefined, b: HLine | undefined;
      for (let j = i + 1; j < vs.length && !b; j++) {
        if (vs[j].x - L.x < minCell) continue;
        const bottom = Math.min(L.y2, vs[j].y2) + tol;
        b = hLines
          .filter((h) => h.y > a.y + minCell && h.y <= bottom && h.x1 <= L.x + tol && h.x2 >= vs[j].x - tol)
          .sort((p, q) => p.y - q.y)[0];
        if (b) R = vs[j];
      }
      if (!b || !R) continue;
      if (!boxes.some((c) => Math.abs(c.x - L.x) <= tol && Math.abs(c.y - a.y) <= tol && Math.abs(c.x + c.w - R.x) <= tol && Math.abs(c.y + c.h - b.y) <= tol))
        boxes.push({ x: L.x, y: a.y, w: R.x - L.x, h: b.y - a.y });
    }
  }
  /* ---------------------------------------------------------------- words of the text layer, and small squares */
  const words: Word[] = [];
  const pt = await engine.pageText(bytes, page); // a page whose text cannot be read is an error, not a page without text
  for (const it of pt?.items ?? []) if (it.str.trim()) words.push({ text: it.str.trim(), x: it.x, y: it.y, w: it.width, h: it.height });
  // squares that stand on their own, looked at as a whole: rounded corners and box characters ("□ I agree") have no
  // sides long enough to be found as lines
  for (const q of squares()) {
    const r = { x: q.x / s, y: q.y / s, w: q.w / s, h: q.h / s };
    if (!splitAtBox(words, r)) continue; // a letter
    for (let i = boxes.length - 1; i >= 0; i--) {
      const b = boxes[i];
      if (b.w <= 24 * s && b.h <= 24 * s && overlap(b, q) > 0.5) boxes.splice(i, 1); // the same one, measured less exactly
    }
    boxes.push(q);
  }

  const inset = Math.round(2 * s);
  const inkIn = (x0: number, y0: number, x1: number, y1: number) => {
    let n = 0, t = 0;
    for (let y = Math.max(0, y0); y < Math.min(H, y1); y += 1) for (let x = Math.max(0, x0); x < Math.min(W, x1); x += 1) { t++; if (lum[y * W + x] < DARK) n++; }
    return t ? n / t : 0;
  };
  const cellsPx = boxes.map((b) => ({ ...b, ink: inkIn(b.x + inset, b.y + inset, b.x + b.w - inset, b.y + b.h - inset) }));

  /* ---------------------------------------------------------------- no text layer: OCR */
  const labelArea = cellsPx.filter((c) => c.ink > 0.01 && c.ink < 0.5);
  const covered = (c: { x: number; y: number; w: number; h: number }) => words.some((w) => center(w, c.x / s, c.y / s, c.w / s, c.h / s));
  const wantOcr = o.ocr ?? (labelArea.length > 0 && labelArea.filter(covered).length < labelArea.length * 0.5);
  if (wantOcr && engine.ocr && engine.encodePixels) {
    // white text on dark bars reads better inverted
    const img = new Uint8ClampedArray(data);
    const white = (x0: number, y0: number, x1: number, y1: number) => {
      for (let y = Math.max(0, y0); y <= Math.min(H - 1, y1); y++) for (let x = Math.max(0, x0); x <= Math.min(W - 1, x1); x++) {
        const i = (y * W + x) * 4; img[i] = img[i + 1] = img[i + 2] = 255;
      }
    };
    // table rules and check box squares glue onto the letters next to them ("KlDönem"): paint them out
    const pad = Math.round(1.5 * s);
    for (const c of cellsPx) if (c.ink < 0.5 && c.w <= 24 * s && c.h <= 24 * s) white(c.x - pad, c.y - pad, c.x + c.w + pad, c.y + c.h + pad);
    for (const c of cellsPx) if (c.ink >= 0.5) {
      for (let y = c.y; y < c.y + c.h; y++) for (let x = c.x; x < c.x + c.w; x++) {
        const i = (y * W + x) * 4;
        img[i] = 255 - img[i]; img[i + 1] = 255 - img[i + 1]; img[i + 2] = 255 - img[i + 2];
      }
    }
    const long = 11 * s; // letter stems ("İ", "T") are shorter: keep them
    for (const l of hLines) if (l.x2 - l.x1 >= long && !cellsPx.some((c) => c.ink >= 0.5 && l.y >= c.y - thick && l.y <= c.y + c.h + thick && l.x1 >= c.x - tol && l.x2 <= c.x + c.w + tol)) white(l.x1, l.y - 1, l.x2, l.y + 2);
    for (const l of vLines) if (l.y2 - l.y1 >= long && !cellsPx.some((c) => c.ink >= 0.5 && l.x >= c.x - thick && l.x <= c.x + c.w + thick && l.y1 >= c.y - tol && l.y2 <= c.y + c.h + tol)) white(l.x - 1, l.y1, l.x + 2, l.y2);
    const png = await engine.encodePixels({ width: W, height: H, data: img }, 'image/png');
    const found: OcrWord[] = await readWords(engine, png, ocrLanguage(o.lang)).catch(ocrFailed);
    for (const w of found) {
      const text = w.text.replace(/[|\[\]{}“”"]/g, '').trim();
      if (!/[\p{L}\p{N}]/u.test(text) || w.confidence < 30 || (text.length === 1 && w.confidence < 80)) continue;
      const r = { text, x: w.bbox.x0 / s, y: w.bbox.y0 / s, w: (w.bbox.x1 - w.bbox.x0) / s, h: (w.bbox.y1 - w.bbox.y0) / s };
      if (!words.some((x) => overlap(x, r) > 0.5)) words.push(r);
    }
  }

  // a label the whole-page pass missed (short text on a coloured bar, mostly): read that box on its own, enlarged
  if (wantOcr && engine.ocr && engine.encodePixels) {
    for (const c of cellsPx) {
      if (c.ink < 0.01 || c.w > 300 * s || c.h > 60 * s || c.w < 18 * s) continue;
      if (words.some((w) => center(w, c.x / s, c.y / s, c.w / s, c.h / s))) continue;
      const k = 2, m = Math.round(2 * s);
      const x0 = c.x + m, y0 = c.y + m, cw = c.w - 2 * m, ch = c.h - 2 * m;
      if (cw < 4 || ch < 4) continue;
      const out = new Uint8ClampedArray(cw * k * ch * k * 4);
      for (let y = 0; y < ch * k; y++) for (let x = 0; x < cw * k; x++) {
        const v = lum[(y0 + Math.floor(y / k)) * W + x0 + Math.floor(x / k)];
        const g = c.ink >= 0.5 ? 255 - v : v;
        const i = (y * cw * k + x) * 4;
        out[i] = out[i + 1] = out[i + 2] = g; out[i + 3] = 255;
      }
      const png = await engine.encodePixels({ width: cw * k, height: ch * k, data: out }, 'image/png');
      const found: OcrWord[] = await readWords(engine, png, ocrLanguage(o.lang)).catch(ocrFailed);
      for (const w of found) {
        const text = w.text.replace(/[|\[\]{}“”"]/g, '').trim();
        if (!/[\p{L}\p{N}]/u.test(text) || w.confidence < 30) continue;
        words.push({ text, x: (x0 + w.bbox.x0 / k) / s, y: (y0 + w.bbox.y0 / k) / s, w: (w.bbox.x1 - w.bbox.x0) / k / s, h: (w.bbox.y1 - w.bbox.y0) / k / s });
      }
    }
  }

  const cells: Cell[] = cellsPx.map((c) => {
    const r = { x: c.x / s, y: c.y / s, w: c.w / s, h: c.h / s };
    return { ...r, filled: c.ink >= 0.5, ink: c.ink, words: words.filter((w) => center(w, r.x, r.y, r.w, r.h)) };
  });
  // the innermost box only: an outer frame around a whole table is not a cell
  const inner = cells.filter((c) => !cells.some((d) => d !== c && (d.w > 24 || d.h > 24) && d.x >= c.x - 1 && d.y >= c.y - 1 && d.x + d.w <= c.x + c.w + 1 && d.y + d.h <= c.y + c.h + 1 && d.w * d.h < c.w * c.h * 0.9));

  /* ---------------------------------------------------------------- fields */
  const out: DetectedField[] = [];
  const add = (f: Omit<DetectedField, 'page'>) => {
    const r = { x: f.x, y: f.y, w: f.width, h: f.height };
    if (taken.some((t) => overlap({ x: t.x, y: t.y, w: t.width, h: t.height }, r) > 0.3)) return;
    if (out.some((g) => overlap({ x: g.x, y: g.y, w: g.width, h: g.height }, r) > 0.3)) return;
    // a fixed size: "auto" fills a tall box with one huge line
    const fontSize = f.type === 'checkbox' ? undefined : f.multiline ? 10 : Math.max(7, Math.min(11, Math.round(f.height * 0.62)));
    out.push({ ...f, page, x: round1(f.x), y: round1(f.y), width: round1(f.width), height: round1(f.height), ...(fontSize ? { fontSize } : {}) });
  };
  const leftLabel = (c: Cell) => inner
    .filter((d) => d.words.length && !d.filled && Math.abs(d.y - c.y) < 4 && Math.abs(d.y + d.h - (c.y + c.h)) < 4 && d.x + d.w <= c.x + 4 && d.x + d.w >= c.x - 12)
    .sort((p, q) => q.x - p.x)[0];
  const columnHead = (c: Cell): [Cell, number] | undefined => {
    let cur = c, n = 1;
    for (let k = 0; k < 40; k++) {
      const up = inner.find((d) => Math.abs(d.y + d.h - cur.y) < 4 && Math.abs(d.x - cur.x) < 4 && Math.abs(d.x + d.w - (cur.x + cur.w)) < 4);
      if (!up) return undefined;
      if (up.words.length) return [up, n];
      if (up.filled) return undefined; // a heading bar we could not read: not the one further up
      cur = up; n++;
    }
    return undefined;
  };

  for (const c of inner) {
    if (c.filled) continue;
    const square = c.w >= MIN_SQUARE && c.w <= 24 && c.h >= MIN_SQUARE && c.h <= 24 && Math.abs(c.w - c.h) < Math.max(c.w, c.h) * 0.3;
    if (square && c.ink < 0.08) {
      // a check box: its label is the text on its right (or left), on the same line
      const mid = c.y + c.h / 2;
      const right = words.filter((w) => Math.abs(w.y + w.h / 2 - mid) < c.h && w.x >= c.x + c.w - 1 && w.x - (c.x + c.w) < 120).sort((p, q) => p.x - q.x);
      const text = firstWords(right, c.x + c.w);
      const row = rowLabel(c);
      add({ type: 'checkbox', name: row && text ? `${row} - ${text}` : text || row || 'Onay', x: c.x + 1, y: c.y + 1, width: c.w - 2, height: c.h - 2, borderColor: 'none', label: text ? 'beside' : row ? 'left' : 'none' });
      continue;
    }
    if (c.w < 18 || c.h < 9) continue;
    if (!c.words.length && c.ink < 0.02) {
      let name = '', label: DetectedField['label'] = 'none';
      const l = leftLabel(c);
      if (l) { name = firstLine(l.words); label = 'left'; }
      else {
        const head = columnHead(c);
        if (head) {
          const below = inner.some((d) => !d.words.length && !d.filled && Math.abs(d.y - (c.y + c.h)) < 4 && Math.abs(d.x - c.x) < 4 && Math.abs(d.w - c.w) < 4);
          name = head[1] > 1 || below ? `${firstLine(head[0].words)} ${head[1]}` : firstLine(head[0].words);
          label = 'column';
        }
      }
      const tall = c.h > 30;
      const src = l ?? columnHead(c)?.[0];
      add({ type: SIGN.test(name) || (src && SIGN.test(src.words.map((w) => w.text).join(' '))) ? 'signature' : 'text', name: name || 'Alan', multiline: tall || undefined, x: c.x + 2, y: c.y + 2, width: c.w - 4, height: c.h - 4, borderColor: 'none', label });
      continue;
    }
    // a big box with its label inside, at the top ("Not / Remark", "İmza / Signature"): the space below it
    const besideEmpty = inner.some((d) => d !== c && !d.filled && !d.words.length && Math.abs(d.x - (c.x + c.w)) < 4 && d.y < c.y + c.h - 2 && d.y + d.h > c.y + 2);
    if (c.words.length && c.h > 36 && c.w >= 120 && !besideEmpty) {
      const bottom = Math.max(...c.words.map((w) => w.y + w.h));
      const below = { x0: c.x + 2, y0: bottom + 3, x1: c.x + c.w - 2, y1: c.y + c.h - 2 };
      if (below.y1 - below.y0 >= 16 && inkIn(Math.round(below.x0 * s), Math.round(below.y0 * s), Math.round(below.x1 * s), Math.round(below.y1 * s)) < 0.01) {
        const name = firstLine(c.words);
        add({ type: SIGN.test(c.words.map((w) => w.text).join(' ')) ? 'signature' : 'text', name, multiline: below.y1 - below.y0 > 30 || undefined, x: below.x0, y: below.y0, width: below.x1 - below.x0, height: below.y1 - below.y0, borderColor: 'none', label: 'inside' });
      }
    }
  }

  /* ---------------------------------------------------------------- dotted or underlined blanks */
  for (const b of blanks()) {
    const height = Math.min(14, Math.max(9, b.room));
    const box = { x: b.x1, y: b.y - height, w: b.x2 - b.x1, h: height };
    // not a line that belongs to a box
    if (inner.some((c) => Math.abs(c.y - b.y) < 2.5 || Math.abs(c.y + c.h - b.y) < 2.5 ? b.x1 >= c.x - 2 && b.x2 <= c.x + c.w + 2 && b.solid : false)) continue;
    const host = inner.find((c) => center(box, c.x, c.y, c.w, c.h));
    const row = host ? rowLabel(host) : undefined;
    // the text layer may hold the label and the dots as one run ("Adres ........"): keep what comes before the dots
    const left = words
      .filter((w) => Math.abs(w.y + w.h - b.y) < 6 && w.x < b.x1 - 2 && b.x1 - (w.x + w.w) < 60)
      .map((w) => (w.x + w.w > b.x1 + 2 ? { ...w, text: w.text.split(/[.…_]{2,}/)[0].trim(), w: Math.max(1, b.x1 - w.x - 1) } : w))
      .filter((w) => w.text)
      .sort((p, q) => q.x - p.x);
    const right = words.filter((w) => Math.abs(w.y + w.h - b.y) < 6 && w.x >= b.x2 - 2 && w.x - b.x2 < 10).sort((p, q) => p.x - q.x)[0];
    const text = row && right ? clean(right.text) : left.length ? lastWords(left) : '';
    const name = row && text ? `${row} - ${text}` : row || text || 'Alan';
    add({ type: SIGN.test(name) ? 'signature' : 'text', name, x: box.x, y: box.y, width: box.w, height: box.h, borderColor: 'none', label: row ? 'left' : text ? 'beside' : 'none' });
  }

  /* ---------------------------------------------------------------- "Label:" followed by an empty stretch */
  for (const w of words) {
    if (!/[:：]$/.test(w.text) || inner.some((c) => center(w, c.x, c.y, c.w, c.h))) continue;
    const y0 = Math.round((w.y - 1) * s), y1 = Math.round((w.y + w.h + 1) * s);
    let x = Math.round((w.x + w.w + 4) * s);
    const startX = x;
    while (x < W && inkIn(x, y0, x + Math.round(4 * s), y1) < 0.005) x += Math.round(4 * s);
    const width = (x - startX) / s - 4;
    if (width >= 50) add({ type: 'text', name: w.text.replace(/[:：]$/, ''), x: startX / s, y: w.y - 2, width: Math.min(width, 220), height: w.h + 4, borderColor: 'none', label: 'beside' });
  }

  // unique names, in reading order
  out.sort((a, b) => a.y - b.y || a.x - b.x);
  const seen = new Map<string, number>();
  for (const f of out) {
    // a period splits a PDF field name into parent and child ("T.C. Kimlik No." would not be one field)
    const base = f.name.replace(/\./g, '').replace(/\s+/g, ' ').trim() || 'Alan';
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    f.name = n > 1 ? `${base} ${n}` : base;
  }
  return out;

  /** The label of the row a cell is in: the nearest cell with text on its left, in the same band. */
  function rowLabel(c: { x: number; y: number; w: number; h: number }): string | undefined {
    const host = inner.find((d) => !d.filled && c.x >= d.x - 1 && c.y >= d.y - 1 && c.x + c.w <= d.x + d.w + 1 && c.y + c.h <= d.y + d.h + 1 && d !== c) ?? c;
    const l = inner
      .filter((d) => d.words.length && !d.filled && d.x + d.w <= host.x + 4 && d.y < host.y + host.h - 2 && d.y + d.h > host.y + 2)
      .sort((p, q) => p.x - q.x)[0];
    return l ? firstLine(l.words) : undefined;
  }

  /** Connected ink shaped like an empty square: about as wide as high, ink along all four sides, nothing inside. */
  function squares(): { x: number; y: number; w: number; h: number }[] {
    const res: { x: number; y: number; w: number; h: number }[] = [];
    const seen = new Uint8Array(W * H), stack: number[] = [];
    const min = MIN_SQUARE * s, max = 24 * s;
    for (let start = 0; start < W * H; start++) {
      if (seen[start] || lum[start] >= DARK) continue;
      let x0 = W, y0 = H, x1 = 0, y1 = 0;
      seen[start] = 1; stack.push(start);
      while (stack.length) {
        const i = stack.pop()!, x = i % W, y = (i - x) / W;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const u = x + dx, v = y + dy, j = v * W + u;
          if (u < 0 || v < 0 || u >= W || v >= H || seen[j] || lum[j] >= DARK) continue;
          seen[j] = 1; stack.push(j);
        }
      }
      const w = x1 - x0 + 1, h = y1 - y0 + 1;
      if (w < min || h < min || w > max || h > max || Math.abs(w - h) >= Math.max(w, h) * 0.3) continue;
      // a letter has its neighbours close by, a box stands free
      const free = Math.max(1, Math.round(w * 0.18));
      let close = false;
      for (let y = y0; y <= y1 && !close; y++) for (let k = 1; k <= free; k++) if (dark(x0 - k, y) || dark(x1 + k, y)) { close = true; break; }
      if (close) continue;
      // round letters ("O", "D") touch the sides of their box only in the middle
      const band = Math.max(1, Math.round(Math.min(w, h) * 0.09));
      const side = (n: number, at: (k: number, d: number) => boolean) => {
        let hit = 0;
        for (let k = 0; k < n; k++) for (let d = 0; d < band; d++) if (at(k, d)) { hit++; break; }
        return hit / n >= 0.75;
      };
      if (!side(w, (k, d) => dark(x0 + k, y0 + d)) || !side(w, (k, d) => dark(x0 + k, y1 - d)) || !side(h, (k, d) => dark(x0 + d, y0 + k)) || !side(h, (k, d) => dark(x1 - d, y0 + k))) continue;
      let ink = 0, all = 0;
      for (let y = Math.round(y0 + h * 0.27); y <= y1 - h * 0.27; y++) for (let x = Math.round(x0 + w * 0.27); x <= x1 - w * 0.27; x++) { all++; if (dark(x, y)) ink++; }
      if (ink > all * 0.03) continue;
      res.push({ x: x0, y: y0, w, h });
    }
    return res;
  }

  /** Dotted rows (dots in a regular rhythm) and lone underlines with room above them. */
  function blanks(): { x1: number; x2: number; y: number; room: number; solid: boolean }[] {
    const res: { x1: number; x2: number; y: number; room: number; solid: boolean }[] = [];
    const dotMax = Math.round(1.6 * s), spaceMax = Math.round(4 * s);
    for (let y = 1; y < H - 1; y++) {
      let x = 0;
      while (x < W) {
        // a run of small dots on this row
        let first = -1, lastEnd = -1, count = 0;
        let i = x;
        while (i < W) {
          if (!dark(i, y)) { i++; if (first >= 0 && i - lastEnd > spaceMax) break; continue; }
          let j = i;
          while (j < W && dark(j, y)) j++;
          const tall = dark(i, y - Math.round(1.5 * s)) || dark(i, y + Math.round(1.5 * s));
          if (j - i > dotMax || tall) { if (first >= 0) break; i = j; continue; }
          if (first < 0) first = i;
          lastEnd = j; count++; i = j;
        }
        if (count >= 8 && (lastEnd - first) / s >= 30) {
          const yp = (y + 1) / s;
          if (!res.some((r) => Math.abs(r.y - yp) < 3 && r.x1 < lastEnd / s && r.x2 > first / s)) res.push({ x1: first / s, x2: lastEnd / s, y: yp, room: roomAbove(first, lastEnd, y), solid: false });
        }
        x = Math.max(i, x + 1);
      }
    }
    for (const l of hLines) {
      const len = (l.x2 - l.x1) / s;
      if (len < 40) continue;
      // an underline: nothing hangs from it (no box sides)
      if (vLines.some((v) => Math.abs(v.y1 - l.y) <= tol || Math.abs(v.y2 - l.y) <= tol ? v.x >= l.x1 - tol && v.x <= l.x2 + tol : false)) continue;
      const room = roomAbove(l.x1, l.x2, l.y);
      const yp = l.y / s, xa = l.x1 / s, xb = l.x2 / s;
      const labelled = words.some((w) => Math.abs(w.y + w.h - yp) < 5 && ((w.x + w.w <= xa + 2 && xa - (w.x + w.w) < 80) || (w.x >= xb - 2 && w.x - xb < 40)));
      if (room >= 9 && labelled) res.push({ x1: l.x1 / s, x2: l.x2 / s, y: l.y / s, room, solid: true });
    }
    return res;
  }
  function roomAbove(x1: number, x2: number, y: number): number {
    let h = 0;
    while (h < 16 && inkIn(x1 + 2, y - Math.round((h + 2) * s), x2 - 2, y - Math.round(h * s) - 2) < 0.01) h += 1;
    return h;
  }
}

/* ---------------------------------------------------------------- helpers */

function center(w: { x: number; y: number; w: number; h: number }, x: number, y: number, cw: number, ch: number) {
  const cx = w.x + w.w / 2, cy = w.y + w.h / 2;
  return cx >= x && cx <= x + cw && cy >= y && cy <= y + ch;
}
function overlap(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return (ix * iy) / Math.max(1e-6, Math.min(a.w * a.h, b.w * b.h));
}
/** The smallest check box: the box character of 8 pt text. */
const MIN_SQUARE = 4;
/** Box characters, and the private-use codes symbol fonts give theirs. */
const BOX_CHAR = /[□▢◻◽☐❏❐❑❒⬜¨\u0000-\u001F\uFFFD\uE000-\uF8FF]/u;
const SQUARE_LETTERS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** A square lying on a word: the word is cut there, so that the label after "□ I agree" starts behind the box.
 *  False when the square is one of the word's letters ("口"). */
function splitAtBox(words: Word[], q: { x: number; y: number; w: number; h: number }): boolean {
  const at = words.findIndex((w) => center(q, w.x, w.y - w.h * 0.3, w.w, w.h * 1.6));
  if (at < 0) return true;
  const w = words[at], chars = [...w.text], mid = q.x + q.w / 2;
  let best = -1, off = Infinity;
  chars.forEach((c, i) => {
    if (!BOX_CHAR.test(c)) return;
    const d = Math.abs(w.x + ((i + 0.5) / chars.length) * w.w - mid);
    if (d < off) { off = d; best = i; }
  });
  if (best < 0) {
    // no such character in the text: a square letter, or a box whose font does not say what it is
    if (SQUARE_LETTERS.test(w.text) || (chars.length > 1 && (mid > w.x + w.h || /\s/.test(chars[1])))) return false;
    const x = q.x + q.w + 1, text = w.text.replace(/^[^\p{L}\p{N}]+/u, '');
    if (chars.length > 1 && text) words[at] = { ...w, text, x, w: Math.max(1, w.x + w.w - x) };
    return true;
  }
  if (off > w.h * 1.5 + w.w * 0.1) return false;
  const before = chars.slice(0, best).join('').trim(), after = chars.slice(best + 1).join('').trim(), x = q.x + q.w + 1;
  words.splice(at, 1,
    ...(before ? [{ ...w, text: before, w: Math.max(1, q.x - 1 - w.x) }] : []),
    ...(after ? [{ ...w, text: after, x, w: Math.max(1, w.x + w.w - x) }] : []));
  return true;
}

const SIGN = /[iİı]mza|signature/i;
const round1 = (n: number) => Math.round(n * 10) / 10;

/** The first line of a label ("İsim Soyismi" of "İsim Soyismi / Name Surname"). */
function firstLine(ws: Word[]): string {
  if (!ws.length) return '';
  const sorted = [...ws].sort((a, b) => a.y - b.y);
  const top = sorted[0];
  const line = sorted.filter((w) => Math.abs(w.y + w.h / 2 - (top.y + top.h / 2)) < Math.max(3, top.h * 0.5)).sort((a, b) => a.x - b.x);
  return clean(line.map((w) => w.text).join(' '));
}
/** Words right after x on one line, until a wide gap (the label of a check box). */
function firstWords(ws: Word[], from: number): string {
  const out: string[] = [];
  let end = from;
  for (const w of ws) {
    if (w.x - end > 12) break;
    out.push(w.text);
    end = w.x + w.w;
  }
  return clean(out.join(' '));
}
/** The last few words before a blank ("… bulunan ben"). */
function lastWords(ws: Word[]): string {
  const out: string[] = [];
  let start = ws[0].x + ws[0].w;
  for (const w of ws) {
    if (start - (w.x + w.w) > 12 || out.length >= 4) break;
    out.unshift(w.text);
    start = w.x;
  }
  return clean(out.join(' '));
}
function clean(s: string): string {
  return s.replace(/[.…_]{2,}/g, ' ').replace(/[,:;]+$/, '').replace(/\s+/g, ' ').trim().slice(0, 60);
}

/* ---------------------------------------------------------------- drawing a field by hand */

export interface FieldSuggestion { type: NewField['type']; name: string; x: number; y: number; width: number; height: number; multiline?: boolean; fontSize?: number; borderColor?: string; snapped: boolean }

/** A field the user drew roughly: snap it to the box detected there (with its label as name), else keep the drawn
 * area and name it after the text on its left or above. */
export async function suggestField(engine: Engine, bytes: Uint8Array, page: number, r: Rect, detected: DetectedField[] = []): Promise<FieldSuggestion> {
  const drawn = { x: r.x, y: r.y, w: r.width, h: r.height };
  const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
  const hit = detected
    .filter((f) => f.page === page)
    .map((f) => ({ f, o: overlap({ x: f.x, y: f.y, w: f.width, h: f.height }, drawn), inside: cx >= f.x && cx <= f.x + f.width && cy >= f.y && cy <= f.y + f.height }))
    .filter((m) => m.inside || m.o > 0.5)
    .sort((a, b) => Number(b.inside) - Number(a.inside) || b.o - a.o)[0];
  if (hit) {
    const { f } = hit;
    return { type: f.type, name: f.name, x: f.x, y: f.y, width: f.width, height: f.height, multiline: f.multiline, fontSize: f.fontSize, borderColor: f.borderColor, snapped: true };
  }
  const pt = await engine.pageText(bytes, page); // a page whose text cannot be read is an error, not a page without text
  const ws: Word[] = (pt?.items ?? []).filter((i) => i.str.trim()).map((i) => ({ text: i.str.trim(), x: i.x, y: i.y, w: i.width, h: i.height }));
  const left = ws.filter((w) => Math.abs(w.y + w.h / 2 - cy) < Math.max(r.height / 2, w.h) && w.x + w.w <= r.x + 2 && r.x - (w.x + w.w) < 150).sort((a, b) => b.x - a.x);
  const above = ws.filter((w) => w.y + w.h <= r.y + 2 && r.y - (w.y + w.h) < 25 && w.x < r.x + r.width && w.x + w.w > r.x).sort((a, b) => b.y - a.y);
  const name = (left.length ? lastWords(left) : above.length ? firstLine(above.filter((w) => Math.abs(w.y - above[0].y) < 3)) : '').replace(/\./g, '').trim();
  const square = r.width <= 24 && r.height <= 24;
  const type: NewField['type'] = square ? 'checkbox' : SIGN.test(name) ? 'signature' : 'text';
  return { type, name, x: r.x, y: r.y, width: r.width, height: r.height, multiline: r.height > 30 || undefined, snapped: false };
}
