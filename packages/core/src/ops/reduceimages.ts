/*
 * Smaller files by making the pictures smaller: every picture that has more pixels than it needs at
 * the size it is shown is sampled down to a chosen resolution and stored as JPEG. Text, drawings and
 * the layout of the pages are not touched (unlike compress_as_images, which turns pages into pictures).
 */
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream } from '@cantoo/pdf-lib';
import type { Engine } from '../engine.js';
import { PdfToolError } from '../util.js';
import { collectGarbage, load } from './common.js';
import { IDENTITY, mul, num, parseContent, type Matrix } from './contentstream.js';
import { pageContent } from './glyphs.js';
import { imageFile } from './images.js';

const N = (k: string) => PDFName.of(k);
const latin1 = (b: Uint8Array) => { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return s; };
const numOf = (d: PDFDict, k: string) => { const v = d.lookup(N(k)); return v instanceof PDFNumber ? v.asNumber() : 0; };
const nameOf = (o: unknown) => (o instanceof PDFName ? o.decodeText() : undefined);

export interface ReduceOptions {
  /** pictures shown at more than this many pixels per inch are sampled down to it (default 150) */
  maxPpi?: number;
  /** JPEG quality 0.2-0.95 (default 0.75) */
  quality?: number;
  /** also store pictures again as JPEG that are not sampled down, when that makes them smaller (default true) */
  recompress?: boolean;
  /** only report what would change */
  dryRun?: boolean;
}
export interface ReducedImage { pages: number[]; width: number; height: number; newWidth: number; newHeight: number; ppi: number; before: number; after: number }
export interface ReduceResult { bytes: Uint8Array; before: number; after: number; changed: ReducedImage[]; kept: number; skipped: { reason: string; count: number }[] }

/** How large each picture is shown at most: the lowest resolution (pixels per inch) among its uses, and the pages it is on. */
function usage(doc: PDFDocument): Map<string, { ref: PDFRef; ppi: number; pages: Set<number> }> {
  const out = new Map<string, { ref: PDFRef; ppi: number; pages: Set<number> }>();
  let left = 3e7; // forms drawn in forms: a file made for it could go on for ever
  const read = new Map<PDFStream, ReturnType<typeof parseContent>>(), inside = new Set<PDFStream>();
  const walk = (content: ReturnType<typeof parseContent>, res: PDFDict | undefined, base: Matrix, page: number, depth: number) => {
    const xo = res?.lookup(N('XObject'));
    if (!(xo instanceof PDFDict) || depth > 6 || left <= 0) return;
    let ctm = base;
    const stack: Matrix[] = [];
    for (const op of content) {
      const a = op.operands;
      if (op.op === 'q') stack.push(ctm);
      else if (op.op === 'Q') ctm = stack.pop() ?? ctm;
      else if (op.op === 'cm') ctm = mul([num(a[0], 1), num(a[1]), num(a[2]), num(a[3], 1), num(a[4]), num(a[5])], ctm);
      else if (op.op === 'Do' && a[0]?.kind === 'name') {
        const key = N(a[0].text.slice(1));
        const ref = xo.get(key), s = xo.lookup(key);
        if (!(s instanceof PDFStream)) continue;
        const sub = nameOf(s.dict.lookup(N('Subtype')));
        if (sub === 'Image' && ref instanceof PDFRef) {
          const w = Math.hypot(ctm[0], ctm[1]), h = Math.hypot(ctm[2], ctm[3]);
          const pw = numOf(s.dict, 'Width'), ph = numOf(s.dict, 'Height');
          if (!(w > 0) || !(h > 0) || !pw || !ph) continue;
          const ppi = Math.min((pw / w) * 72, (ph / h) * 72);
          const u = out.get(ref.toString()) ?? { ref, ppi: Infinity, pages: new Set<number>() };
          u.ppi = Math.min(u.ppi, ppi);
          u.pages.add(page);
          out.set(ref.toString(), u);
        } else if (sub === 'Form') {
          const m = s.dict.lookup(N('Matrix'));
          const fm: Matrix = m instanceof PDFArray && m.size() === 6 ? (m.asArray().map((x) => (x instanceof PDFNumber ? x.asNumber() : 0)) as Matrix) : ([...IDENTITY] as Matrix);
          if (inside.has(s)) continue; // it draws itself
          let body = read.get(s);
          if (!body) { try { body = parseContent(latin1(s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : s.getContents())); } catch { continue; } read.set(s, body); }
          const r = s.dict.lookup(N('Resources'));
          if ((left -= 20 + body.length) <= 0) return;
          inside.add(s);
          walk(body, r instanceof PDFDict ? r : res, mul(fm, ctm), page, depth + 1);
          inside.delete(s);
        }
      }
    }
  };
  doc.getPages().forEach((p, i) => {
    try { walk(parseContent(pageContent(doc, p)), p.node.Resources(), [...IDENTITY] as Matrix, i + 1, 0); } catch { /* unreadable page: its pictures stay as they are */ }
  });
  // not every use was seen, so nobody knows how large a picture is shown: none is made smaller
  return left > 0 ? out : new Map();
}

/** Average blocks of pixels down to a smaller picture (RGBA in, RGBA out). */
export function sampleDown(src: { width: number; height: number; data: Uint8ClampedArray | Uint8Array }, w: number, h: number): { width: number; height: number; data: Uint8ClampedArray } {
  const out = new Uint8ClampedArray(w * h * 4);
  const sx = src.width / w, sy = src.height / h;
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y * sy), y1 = Math.max(y0 + 1, Math.min(src.height, Math.floor((y + 1) * sy)));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x * sx), x1 = Math.max(x0 + 1, Math.min(src.width, Math.floor((x + 1) * sx)));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) {
        let i = (yy * src.width + x0) * 4;
        for (let xx = x0; xx < x1; xx++, i += 4) { r += src.data[i]; g += src.data[i + 1]; b += src.data[i + 2]; a += src.data[i + 3]; n++; }
      }
      const o = (y * w + x) * 4;
      out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = a / n;
    }
  }
  return { width: w, height: h, data: out };
}

export async function reduceImages(engine: Engine | undefined, bytes: Uint8Array, o: ReduceOptions = {}): Promise<ReduceResult> {
  if (!engine?.decodeImage || !engine.encodePixels) throw new PdfToolError('Making pictures smaller needs an image encoder, which is not available here', { next: 'use the UstaPDF MCP server or the editor' });
  const maxPpi = Math.min(1200, Math.max(36, o.maxPpi ?? 150)), quality = Math.min(0.95, Math.max(0.2, o.quality ?? 0.75));
  const doc = await load(bytes);
  const changed: ReducedImage[] = [];
  const skip = new Map<string, number>();
  const pass = (reason: string) => { skip.set(reason, (skip.get(reason) ?? 0) + 1); };
  let kept = 0;
  for (const u of usage(doc).values()) {
    const s = doc.context.lookup(u.ref);
    if (!(s instanceof PDFRawStream)) { pass('not readable'); continue; }
    const d = s.dict;
    const w = numOf(d, 'Width'), h = numOf(d, 'Height');
    const scale = Math.min(1, maxPpi / u.ppi);
    const shrink = scale < 0.87;
    if (!shrink && o.recompress === false) { kept++; continue; }
    // pictures that are not photographs gain nothing from JPEG and lose their sharp edges
    if (d.get(N('ImageMask'))) { pass('stencil (one colour)'); continue; }
    if (d.has(N('Mask'))) { pass('colour-key transparency'); continue; }
    if ((numOf(d, 'BitsPerComponent') || 8) < 8) { pass('line art (1-4 bit)'); continue; }
    const cs = d.lookup(N('ColorSpace'));
    const csName = nameOf(cs) ?? (cs instanceof PDFArray ? nameOf(cs.lookup(0)) : undefined);
    if (csName === 'Indexed') { pass('few colours (indexed)'); continue; }
    if (csName === 'DeviceCMYK' || csName === 'Separation' || csName === 'DeviceN' || (csName === 'ICCBased' && cs instanceof PDFArray && (() => { const p = cs.lookup(1); return p instanceof PDFStream && numOf(p.dict, 'N') === 4; })())) { pass('print colours (CMYK)'); continue; }
    if (w * h < 64 * 64) { pass('very small'); continue; }
    const file = imageFile(doc, s);
    if (typeof file === 'string' || file.ext === 'jp2') { pass(typeof file === 'string' ? file.replace(/ \(.*$/, '') : 'JPEG 2000'); continue; }
    const wasJpeg = file.ext === 'jpg';
    if (!shrink && wasJpeg) { kept++; continue; }
    const sm = d.lookup(N('SMask'));
    const oldSize = s.getContentsSize() + (sm instanceof PDFRawStream ? sm.getContentsSize() : 0);
    let px: { width: number; height: number; data: Uint8ClampedArray };
    try { px = await engine.decodeImage(file.bytes); } catch { pass('cannot be decoded here'); continue; }
    // a JPEG's soft mask is a stream of its own: its alpha is not in the decoded picture
    let alpha: Uint8Array | undefined;
    if (wasJpeg && sm instanceof PDFRawStream) {
      const sw = numOf(sm.dict, 'Width'), sh = numOf(sm.dict, 'Height');
      const sf = sm.dict.lookup(N('Filter'));
      const plain = !sf || nameOf(sf) === 'FlateDecode' || (sf instanceof PDFArray && sf.size() === 1 && nameOf(sf.lookup(0)) === 'FlateDecode');
      if (sw !== w || sh !== h || !plain || (numOf(sm.dict, 'BitsPerComponent') || 8) !== 8) { pass('transparency of another size'); continue; }
      try { alpha = decodePDFRawStream(sm).decode(); } catch { pass('transparency cannot be read'); continue; }
      if (alpha.length < w * h) { pass('transparency cannot be read'); continue; }
      for (let i = 0; i < w * h; i++) px.data[i * 4 + 3] = alpha[i];
    }
    const nw = shrink ? Math.max(1, Math.round(w * scale)) : px.width, nh = shrink ? Math.max(1, Math.round(h * scale)) : px.height;
    const small = shrink ? sampleDown(px, nw, nh) : px;
    let hasAlpha = false;
    const a = new Uint8Array(nw * nh);
    for (let i = 0; i < nw * nh; i++) { a[i] = small.data[i * 4 + 3]; if (a[i] < 255) hasAlpha = true; }
    if (hasAlpha) for (let i = 0; i < nw * nh; i++) small.data[i * 4 + 3] = 255;
    const jpeg = await engine.encodePixels(small, 'image/jpeg', quality);
    const mask = hasAlpha ? doc.context.flateStream(a, { Type: 'XObject', Subtype: 'Image', Width: nw, Height: nh, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }) : undefined;
    const newSize = jpeg.length + (mask ? mask.getContentsSize() : 0);
    // worth it only when it really is smaller
    if (newSize > oldSize * 0.9) { kept++; continue; }
    changed.push({ pages: [...u.pages].sort((x, y) => x - y), width: w, height: h, newWidth: nw, newHeight: nh, ppi: Math.round(u.ppi), before: oldSize, after: newSize });
    if (o.dryRun) continue;
    const dict: Record<string, unknown> = { Type: 'XObject', Subtype: 'Image', Width: nw, Height: nh, ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'DCTDecode' };
    if (mask) dict.SMask = doc.context.register(mask);
    if (d.has(N('Interpolate'))) dict.Interpolate = d.get(N('Interpolate'));
    doc.context.assign(u.ref, doc.context.stream(jpeg, dict as any));
  }
  const skipped = [...skip].map(([reason, count]) => ({ reason, count })).sort((x, y) => y.count - x.count);
  if (o.dryRun || !changed.length) return { bytes, before: bytes.length, after: bytes.length - changed.reduce((n, c) => n + c.before - c.after, 0), changed, kept, skipped };
  collectGarbage(doc);
  const out = await doc.save({ useObjectStreams: true, objectsPerTick: 5000 });
  return { bytes: out, before: bytes.length, after: out.length, changed, kept, skipped };
}
