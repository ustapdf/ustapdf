/* Embedded image extraction and QR codes. */
import QRCode from 'qrcode';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, PDFString, PDFHexString, decodePDFRawStream } from '@cantoo/pdf-lib';
import { pageFrame, parseColor, parsePages, PdfToolError, uniqueSorted } from '../util.js';
import { encodePng } from './binary.js';
import { load, save, loadToRead } from './common.js';

const N = (s: string) => PDFName.of(s);
const nameOf = (v: unknown) => (v instanceof PDFName ? v.decodeText() : undefined);

export interface ExtractedImage { page: number; name: string; width: number; height: number; colorSpace: string; bitsPerComponent: number; ext: 'jpg' | 'png' | 'jp2'; bytes: Uint8Array }
export interface SkippedImage { page: number; name: string; reason: string }

function filters(dict: PDFDict): string[] {
  const f = dict.lookup(N('Filter'));
  if (f instanceof PDFName) return [f.decodeText()];
  if (f instanceof PDFArray) return f.asArray().map((x) => nameOf(x) ?? '');
  return [];
}

function colorInfo(doc: PDFDocument, cs: unknown): { comps: number; name: string; palette?: Uint8Array; indexed?: boolean } | undefined {
  const v = cs instanceof PDFRef ? doc.context.lookup(cs) : cs;
  const n = nameOf(v);
  if (n === 'DeviceRGB' || n === 'CalRGB') return { comps: 3, name: n };
  if (n === 'DeviceGray' || n === 'CalGray') return { comps: 1, name: n };
  if (n === 'DeviceCMYK') return { comps: 4, name: n };
  if (v instanceof PDFArray) {
    const kind = nameOf(v.lookup(0));
    if (kind === 'ICCBased') {
      const s = v.lookup(1);
      const comps = s instanceof PDFStream ? (s.dict.lookup(N('N')) as PDFNumber | undefined)?.asNumber() ?? 3 : 3;
      return { comps, name: `ICCBased(${comps})` };
    }
    if (kind === 'CalRGB' || kind === 'Lab') return { comps: 3, name: kind };
    if (kind === 'CalGray') return { comps: 1, name: kind };
    if (kind === 'Indexed') {
      const base = colorInfo(doc, v.get(1));
      const hival = (v.lookup(2) as PDFNumber).asNumber();
      const lk = v.lookup(3);
      let lookup: Uint8Array | undefined;
      if (lk instanceof PDFString || lk instanceof PDFHexString) lookup = lk.asBytes();
      else if (lk instanceof PDFRawStream) lookup = decodePDFRawStream(lk).decode();
      if (!base || !lookup) return undefined;
      // palette must be RGB for PNG
      const pal = new Uint8Array((hival + 1) * 3);
      for (let i = 0; i <= hival; i++) {
        const src = lookup.subarray(i * base.comps, i * base.comps + base.comps);
        const [r, g, b] = toRgb(src, base.comps);
        pal[i * 3] = r; pal[i * 3 + 1] = g; pal[i * 3 + 2] = b;
      }
      return { comps: 1, name: `Indexed(${base.name})`, palette: pal, indexed: true };
    }
    if (kind === 'Separation' || kind === 'DeviceN') return undefined;
  }
  return undefined;
}

function toRgb(px: Uint8Array, comps: number): [number, number, number] {
  if (comps === 1) return [px[0], px[0], px[0]];
  if (comps === 3) return [px[0], px[1], px[2]];
  const c = px[0] / 255, m = px[1] / 255, y = px[2] / 255, k = px[3] / 255;
  return [Math.round(255 * (1 - c) * (1 - k)), Math.round(255 * (1 - m) * (1 - k)), Math.round(255 * (1 - y) * (1 - k))];
}

/** expand packed 1/2/4-bit samples to 8 bits */
function unpack(data: Uint8Array, width: number, height: number, comps: number, bpc: number, scale: boolean): Uint8Array {
  if (bpc === 8) return data;
  const out = new Uint8Array(width * height * comps);
  const rowBytes = Math.ceil((width * comps * bpc) / 8);
  const max = (1 << bpc) - 1;
  for (let y = 0; y < height; y++) {
    for (let i = 0; i < width * comps; i++) {
      if (bpc === 16) { out[y * width * comps + i] = data[y * rowBytes + i * 2]; continue; }
      const bit = i * bpc;
      const byte = data[y * rowBytes + (bit >> 3)];
      const v = (byte >> (8 - bpc - (bit & 7))) & max;
      out[y * width * comps + i] = scale ? Math.round((v * 255) / max) : v;
    }
  }
  return out;
}

export const imageFile = (doc: PDFDocument, stream: PDFRawStream) => imageToFile(doc, stream);
function imageToFile(doc: PDFDocument, stream: PDFRawStream): { ext: ExtractedImage['ext']; bytes: Uint8Array; cs: string; bpc: number } | string {
  const d = stream.dict;
  const fl = filters(d);
  const w = (d.lookup(N('Width')) as PDFNumber).asNumber(), h = (d.lookup(N('Height')) as PDFNumber).asNumber();
  const bpc = (d.lookup(N('BitsPerComponent')) as PDFNumber | undefined)?.asNumber() ?? (d.get(N('ImageMask')) ? 1 : 8);
  const last = fl[fl.length - 1];
  if (last === 'DCTDecode' && fl.length === 1) return { ext: 'jpg', bytes: stream.getContents(), cs: colorInfo(doc, d.get(N('ColorSpace')))?.name ?? 'JPEG', bpc };
  if (last === 'JPXDecode' && fl.length === 1) return { ext: 'jp2', bytes: stream.getContents(), cs: 'JPX', bpc };
  if (fl.some((f) => ['CCITTFaxDecode', 'JBIG2Decode', 'DCTDecode', 'JPXDecode'].includes(f))) return `unsupported compression ${fl.join('+')} (render the page instead)`;
  let data: Uint8Array;
  try { data = decodePDFRawStream(stream).decode(); } catch (e: any) { return `cannot decode: ${e?.message ?? e}`; }
  if (d.get(N('ImageMask'))) {
    const px = unpack(data, w, h, 1, 1, true);
    const decodeArr = d.lookup(N('Decode'));
    const inverted = decodeArr instanceof PDFArray && (decodeArr.lookup(0) as PDFNumber).asNumber() === 1;
    // stencil mask: 0 = paint (black) unless inverted
    for (let i = 0; i < px.length; i++) px[i] = (px[i] > 0) !== inverted ? 255 : 0;
    return { ext: 'png', bytes: encodePng(w, h, px, 1), cs: 'ImageMask', bpc: 1 };
  }
  const ci = colorInfo(doc, d.get(N('ColorSpace')));
  if (!ci) return `unsupported colour space`;
  if (ci.indexed) {
    const px = unpack(data, w, h, 1, bpc, false);
    return { ext: 'png', bytes: encodePng(w, h, px.subarray(0, w * h), 1, ci.palette), cs: ci.name, bpc };
  }
  let px = unpack(data, w, h, ci.comps, bpc, true);
  if (px.length < w * h * ci.comps) return 'truncated image data';
  let comps = ci.comps;
  if (comps === 4) {
    const rgbPx = new Uint8Array(w * h * 3);
    for (let i = 0; i < w * h; i++) { const [r, g, b] = toRgb(px.subarray(i * 4, i * 4 + 4), 4); rgbPx[i * 3] = r; rgbPx[i * 3 + 1] = g; rgbPx[i * 3 + 2] = b; }
    px = rgbPx; comps = 3;
  }
  // soft mask → alpha
  const sm = d.lookup(N('SMask'));
  if (sm instanceof PDFRawStream && comps !== 2) {
    const sw = (sm.dict.lookup(N('Width')) as PDFNumber).asNumber(), sh = (sm.dict.lookup(N('Height')) as PDFNumber).asNumber();
    const sbpc = (sm.dict.lookup(N('BitsPerComponent')) as PDFNumber | undefined)?.asNumber() ?? 8;
    if (sw === w && sh === h && !filters(sm.dict).some((f) => f !== 'FlateDecode')) {
      try {
        const a = unpack(decodePDFRawStream(sm).decode(), w, h, 1, sbpc, true);
        const out = new Uint8Array(w * h * (comps + 1));
        for (let i = 0; i < w * h; i++) { for (let c = 0; c < comps; c++) out[i * (comps + 1) + c] = px[i * comps + c]; out[i * (comps + 1) + comps] = a[i]; }
        return { ext: 'png', bytes: encodePng(w, h, out, (comps + 1) as 2 | 4), cs: ci.name + '+alpha', bpc };
      } catch { /* fall through without alpha */ }
    }
  }
  return { ext: 'png', bytes: encodePng(w, h, px.subarray(0, w * h * comps), comps as 1 | 3), cs: ci.name, bpc };
}

export async function extractEmbeddedImages(bytes: Uint8Array, o: { pages?: string; minSize?: number; limit?: number } = {}): Promise<{ images: ExtractedImage[]; skipped: SkippedImage[] }> {
  const doc = await loadToRead(bytes);
  const seen = new Set<string>();
  const images: ExtractedImage[] = [];
  const skipped: SkippedImage[] = [];
  const min = o.minSize ?? 16;
  const limit = o.limit ?? 500;
  const visit = (res: unknown, page: number, depth: number) => {
    const r = res instanceof PDFRef ? doc.context.lookup(res) : res;
    if (!(r instanceof PDFDict) || depth > 6) return;
    const xo = r.lookup(N('XObject'));
    if (!(xo instanceof PDFDict)) return;
    for (const [key, v] of xo.entries()) {
      if (images.length >= limit) return;
      const id = v instanceof PDFRef ? v.toString() : undefined;
      if (id && seen.has(id)) continue;
      if (id) seen.add(id);
      const s = v instanceof PDFRef ? doc.context.lookup(v) : v;
      if (!(s instanceof PDFStream)) continue;
      const st = nameOf(s.dict.get(N('Subtype')));
      if (st === 'Form') { visit(s.dict.get(N('Resources')), page, depth + 1); continue; }
      if (st !== 'Image' || !(s instanceof PDFRawStream)) continue;
      const w = (s.dict.lookup(N('Width')) as PDFNumber | undefined)?.asNumber() ?? 0, h = (s.dict.lookup(N('Height')) as PDFNumber | undefined)?.asNumber() ?? 0;
      const name = `p${page}-${key.decodeText()}`;
      if (w < min || h < min) continue;
      const res = imageToFile(doc, s);
      if (typeof res === 'string') skipped.push({ page, name, reason: res });
      else images.push({ page, name, width: w, height: h, colorSpace: res.cs, bitsPerComponent: res.bpc, ext: res.ext, bytes: res.bytes });
    }
  };
  for (const i of uniqueSorted(parsePages(o.pages, doc.getPageCount()))) visit(doc.getPage(i).node.Resources(), i + 1, 0);
  return { images, skipped };
}

/* ------------------------------------------------------------------ QR codes */

export interface QrOptions {
  text: string;
  pages?: string;
  /** visual top-left position and size in points */
  x?: number;
  y?: number;
  size?: number;
  color?: string;
  background?: string;
  /** error correction: L, M (default), Q, H */
  level?: 'L' | 'M' | 'Q' | 'H';
  /** quiet zone in modules (default 2) */
  margin?: number;
}

export async function addQrCode(bytes: Uint8Array, o: QrOptions): Promise<{ bytes: Uint8Array; modules: number; version: number }> {
  if (!o.text) throw new PdfToolError('QR text is empty');
  let qr: any;
  try { qr = QRCode.create(o.text, { errorCorrectionLevel: o.level ?? 'M' }); } catch (e: any) { throw new PdfToolError(`Cannot make a QR code: ${e?.message ?? e}`); }
  const n: number = qr.modules.size;
  const data: Uint8Array | boolean[] = qr.modules.data;
  const doc = await load(bytes);
  const size = o.size ?? 72;
  const margin = o.margin ?? 2;
  const cell = size / (n + margin * 2);
  const fg = parseColor(o.color ?? '#000000');
  const bg = o.background === 'none' ? undefined : parseColor(o.background ?? '#ffffff');
  for (const i of uniqueSorted(parsePages(o.pages ?? '1', doc.getPageCount()))) {
    const page = doc.getPage(i);
    const f = pageFrame(page);
    const x0 = o.x ?? f.width - size - 36, y0 = o.y ?? f.height - size - 36;
    const rect = (x: number, y: number, w: number, h: number, color: typeof fg) => {
      const [ux1, uy1, ux2, uy2] = f.rectToUser(x, y, w, h);
      page.drawRectangle({ x: ux1, y: uy1, width: ux2 - ux1, height: uy2 - uy1, color });
    };
    if (bg) rect(x0, y0, size, size, bg);
    for (let r = 0; r < n; r++) {
      let c = 0;
      while (c < n) {
        if (!data[r * n + c]) { c++; continue; }
        const start = c;
        while (c < n && data[r * n + c]) c++;
        // slight overlap avoids hairline gaps between modules in some viewers
        rect(x0 + (margin + start) * cell, y0 + (margin + r) * cell, (c - start) * cell + 0.02, cell + 0.02, fg);
      }
    }
  }
  return { bytes: await save(doc), modules: n, version: qr.version };
}

