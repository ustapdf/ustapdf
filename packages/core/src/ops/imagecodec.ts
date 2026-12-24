/*
 * Image formats beyond PNG/JPEG for images_to_pdf and export_images (#22).
 * - TIFF is read here: uncompressed, PackBits, LZW, Deflate, multi-page, strips and tiles.
 *   CCITT G3/G4 fax scans and JPEG-compressed TIFFs are embedded as they are (CCITTFaxDecode /
 *   DCTDecode), so a 1-bit scan stays small and loses nothing.
 * - BMP is read here (the Node canvas cannot).
 * - WEBP, GIF (first frame) and AVIF go through the host's image decoder (Engine.decodeImage).
 * - TIFF is written here (Deflate, multi-page); WEBP through the host's encoder.
 */
import { PDFDocument, PDFPage, PDFRef, clip, concatTransformationMatrix, drawObject, endPath, popGraphicsState, pushGraphicsState, rectangle } from '@cantoo/pdf-lib';
import { unzlibSync, zlibSync } from 'fflate';
import { PdfToolError } from '../util.js';

export type ImageKind = 'png' | 'jpeg' | 'tiff' | 'webp' | 'gif' | 'bmp' | 'avif';

export function sniffImage(b: Uint8Array): ImageKind | undefined {
  const s = (o: number, t: string) => [...t].every((c, i) => b[o + i] === c.charCodeAt(0));
  if (b[0] === 0x89 && s(1, 'PNG')) return 'png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'jpeg';
  if ((s(0, 'II') && b[2] === 42 && b[3] === 0) || (s(0, 'MM') && b[2] === 0 && b[3] === 42)) return 'tiff';
  if (s(0, 'RIFF') && s(8, 'WEBP')) return 'webp';
  if (s(0, 'GIF8')) return 'gif';
  if (s(0, 'BM')) return 'bmp';
  if (s(4, 'ftyp') && (s(8, 'avif') || s(8, 'avis'))) return 'avif';
  return undefined;
}

/** One image ready to embed: raw samples or data a PDF filter can read as it is. */
export interface ImagePiece {
  x: number; y: number; // position in pixels from the top-left of the whole image
  width: number; height: number;
  colorSpace: 'DeviceGray' | 'DeviceRGB' | 'DeviceCMYK';
  bitsPerComponent: number;
  /** raw samples (Flate-compressed when embedded), or encoded data for `filter` */
  data: Uint8Array;
  filter?: 'CCITTFaxDecode' | 'DCTDecode';
  decodeParms?: Record<string, number | boolean>;
  decode?: number[];
  /** 8-bit alpha, same size, raw */
  alpha?: Uint8Array;
}
export interface DecodedImage { width: number; height: number; dpiX?: number; dpiY?: number; pieces: ImagePiece[] }

/* --------------------------------------------------------------------- RGBA (host decoders) */

/** The size a picture file claims is checked before memory is set aside for it. */
function sized(w: number, h: number): void {
  if (!(w > 0 && h > 0) || w > 65535 || h > 65535 || w * h > 200e6) throw new PdfToolError(`The picture is too large or damaged (${w} × ${h})`);
}

export function fromRgba(px: { width: number; height: number; data: Uint8ClampedArray | Uint8Array }): DecodedImage {
  const { width: w, height: h, data: d } = px;
  sized(w, h);
  const rgb = new Uint8Array(w * h * 3);
  const a = new Uint8Array(w * h);
  let opaque = true;
  for (let i = 0, j = 0, k = 0; i < d.length; i += 4, j += 3, k++) {
    rgb[j] = d[i]; rgb[j + 1] = d[i + 1]; rgb[j + 2] = d[i + 2]; a[k] = d[i + 3];
    if (d[i + 3] !== 255) opaque = false;
  }
  return { width: w, height: h, pieces: [{ x: 0, y: 0, width: w, height: h, colorSpace: 'DeviceRGB', bitsPerComponent: 8, data: rgb, alpha: opaque ? undefined : a }] };
}

/* --------------------------------------------------------------------- BMP */

export function decodeBmp(b: Uint8Array): DecodedImage {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const off = dv.getUint32(10, true);
  const dib = dv.getUint32(14, true);
  const core = dib === 12;
  const w = core ? dv.getUint16(18, true) : dv.getInt32(18, true);
  const hRaw = core ? dv.getInt16(20, true) : dv.getInt32(22, true);
  const bpp = dv.getUint16(core ? 24 : 28, true);
  const comp = core ? 0 : dv.getUint32(30, true);
  if (comp === 1 || comp === 2) throw new PdfToolError('RLE-compressed BMP files are not supported', { next: 'save the image as PNG first' });
  if (comp === 4 || comp === 5) throw new PdfToolError('BMP files that wrap a JPEG or PNG are not supported', { next: 'save the image as JPEG or PNG' });
  const h = Math.abs(hRaw);
  const topDown = hRaw < 0;
  let masks: number[] | undefined;
  if (comp === 3 || comp === 6) masks = [0, 1, 2, ...(comp === 6 || dib >= 56 ? [3] : [])].map((i) => dv.getUint32(54 + i * 4, true));
  else if (bpp === 16) masks = [0x7c00, 0x03e0, 0x001f];
  const palSize = core ? 3 : 4;
  const colors = bpp <= 8 ? (core ? 1 << bpp : dv.getUint32(46, true) || 1 << bpp) : 0;
  const palette = Array.from({ length: colors }, (_, i) => { const p = 14 + dib + i * palSize; return [b[p + 2], b[p + 1], b[p]]; });
  const stride = Math.ceil((w * bpp) / 32) * 4;
  sized(w, h);
  const rgb = new Uint8Array(w * h * 3);
  const alpha = new Uint8Array(w * h);
  let hasAlpha = false;
  const field = (v: number, m: number) => { if (!m) return 0; let shift = 0; while (!((m >>> shift) & 1)) shift++; const max = m >>> shift; return Math.round((((v & m) >>> shift) * 255) / max); };
  for (let y = 0; y < h; y++) {
    const row = off + (topDown ? y : h - 1 - y) * stride;
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, bl = 0, a = 255;
      if (bpp <= 8) {
        const bit = x * bpp;
        const v = (b[row + (bit >> 3)] >> (8 - bpp - (bit & 7))) & ((1 << bpp) - 1);
        [r, g, bl] = palette[v] ?? [0, 0, 0];
      } else if (bpp === 24) { const p = row + x * 3; bl = b[p]; g = b[p + 1]; r = b[p + 2]; }
      else if (bpp === 32 && !masks) { const p = row + x * 4; bl = b[p]; g = b[p + 1]; r = b[p + 2]; a = b[p + 3]; }
      else {
        const v = bpp === 16 ? dv.getUint16(row + x * 2, true) : dv.getUint32(row + x * 4, true);
        r = field(v, masks![0]); g = field(v, masks![1]); bl = field(v, masks![2]);
        if (masks![3]) a = field(v, masks![3]);
      }
      const k = y * w + x;
      rgb[k * 3] = r; rgb[k * 3 + 1] = g; rgb[k * 3 + 2] = bl; alpha[k] = a;
    }
  }
  // 32-bit BMPs often leave the 4th byte at 0 without meaning transparency
  if (bpp === 32) { let any = false, all0 = true; for (const v of alpha) { if (v !== 255) any = true; if (v !== 0) all0 = false; } hasAlpha = any && !all0; }
  const ppm = core ? 0 : dv.getInt32(38, true);
  const dpi = ppm > 0 ? ppm * 0.0254 : undefined;
  return { width: w, height: h, dpiX: dpi, dpiY: dpi, pieces: [{ x: 0, y: 0, width: w, height: h, colorSpace: 'DeviceRGB', bitsPerComponent: 8, data: rgb, alpha: hasAlpha ? alpha : undefined }] };
}

/* --------------------------------------------------------------------- TIFF */

function packBits(src: Uint8Array, expected: number): Uint8Array {
  const out = new Uint8Array(expected);
  let i = 0, o = 0;
  while (i < src.length && o < expected) {
    const n = (src[i++] << 24) >> 24;
    if (n >= 0) { for (let k = 0; k <= n && o < expected; k++) out[o++] = src[i++]; }
    else if (n !== -128) { const v = src[i++]; for (let k = 0; k < 1 - n && o < expected; k++) out[o++] = v; }
  }
  return out;
}

function lzw(src: Uint8Array, expected: number): Uint8Array {
  const out = new Uint8Array(expected);
  let o = 0, bit = 0, width = 9, next = 258;
  const table: Uint8Array[] = [];
  for (let i = 0; i < 256; i++) table[i] = Uint8Array.of(i);
  let prev: Uint8Array | undefined;
  const read = () => {
    let v = 0;
    for (let k = 0; k < width; k++) {
      const byte = src[(bit + k) >> 3];
      if (byte === undefined) return 257;
      v = (v << 1) | ((byte >> (7 - ((bit + k) & 7))) & 1);
    }
    bit += width;
    return v;
  };
  const cat = (a: Uint8Array, c: number) => { const r = new Uint8Array(a.length + 1); r.set(a); r[a.length] = c; return r; };
  while (o < expected) {
    const code = read();
    if (code === 257) break;
    if (code === 256) { width = 9; next = 258; prev = undefined; table.length = 258; continue; }
    let entry: Uint8Array;
    if (!prev) entry = table[code] ?? new Uint8Array(0);
    else if (code < next && table[code]) { entry = table[code]; table[next++] = cat(prev, entry[0]); }
    else { entry = cat(prev, prev[0]); table[next++] = entry; }
    const n = Math.min(entry.length, expected - o);
    out.set(entry.subarray(0, n), o); o += n;
    prev = entry;
    if (next >= (1 << width) - 1 && width < 12) width++;
  }
  return out;
}

const reverseBits = (d: Uint8Array) => d.map((v) => { let r = 0; for (let i = 0; i < 8; i++) r |= ((v >> i) & 1) << (7 - i); return r; });

export function decodeTiff(b: Uint8Array): DecodedImage[] {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const le = b[0] === 0x49;
  const u16 = (o: number) => dv.getUint16(o, le);
  const u32 = (o: number) => dv.getUint32(o, le);
  const SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 16: 8 };
  const pages: DecodedImage[] = [];
  const seen = new Set<number>();
  for (let ifd = u32(4); ifd && !seen.has(ifd) && ifd + 2 <= b.length; ) {
    seen.add(ifd);
    const n = u16(ifd);
    const tags = new Map<number, number[]>();
    for (let k = 0; k < n; k++) {
      const e = ifd + 2 + k * 12;
      const tag = u16(e), type = u16(e + 2), count = u32(e + 4);
      const size = (SIZE[type] ?? 1) * count;
      const at = size <= 4 ? e + 8 : u32(e + 8);
      const vals: number[] = [];
      for (let i = 0; i < Math.min(count, 1 << 20); i++) {
        const p = at + i * (SIZE[type] ?? 1);
        if (p >= b.length) break;
        vals.push(type === 3 || type === 8 ? u16(p) : type === 4 || type === 9 ? u32(p) : type === 5 || type === 10 ? u32(p) / (u32(p + 4) || 1) : b[p]);
      }
      tags.set(tag, type === 7 ? [at, count] : vals);
    }
    ifd = u32(ifd + 2 + n * 12);
    const t = (k: number, d = 0) => tags.get(k)?.[0] ?? d;
    const W = t(256), H = t(257);
    if (!W || !H) continue;
    const comp = t(259, 1), photo = t(262, 1), spp = t(277, 1), bps = t(258, 1);
    const fill = t(266, 1), planar = t(284, 1), pred = t(317, 1);
    const unit = t(296, 2), xr = t(282), yr = t(283);
    const toDpi = (v: number) => (v ? (unit === 3 ? v * 2.54 : unit === 1 ? undefined : v) : undefined);
    if (planar === 2 && spp > 1) throw new PdfToolError('TIFF with separate colour planes is not supported', { next: 'save the image as PNG or a standard TIFF first' });
    const tiled = tags.has(322);
    const cw = tiled ? t(322) : W, ch = tiled ? t(323) : Math.min(t(278, H), H) || H;
    const offs = tags.get(tiled ? 324 : 273) ?? [], counts = tags.get(tiled ? 325 : 279) ?? [];
    const across = Math.ceil(W / cw);
    const chunks = offs.map((o, i) => ({ x: (i % across) * cw, y: Math.floor(i / across) * ch, data: b.subarray(o, o + (counts[i] ?? 0)) }));
    const page: DecodedImage = { width: W, height: H, dpiX: toDpi(xr), dpiY: toDpi(yr), pieces: [] };
    // ------------------------------------------------ passthrough: CCITT fax and JPEG
    if (comp === 3 || comp === 4) {
      const t4 = t(292, 0);
      for (const c of chunks) {
        const rows = Math.min(ch, H - c.y);
        page.pieces.push({
          x: c.x, y: c.y, width: cw, height: tiled ? ch : rows, colorSpace: 'DeviceGray', bitsPerComponent: 1,
          data: fill === 2 ? reverseBits(c.data) : c.data, filter: 'CCITTFaxDecode',
          decodeParms: { K: comp === 4 ? -1 : t4 & 1 ? 1 : 0, Columns: cw, Rows: tiled ? ch : rows, BlackIs1: photo === 1, ...(comp === 3 && t4 & 4 ? { EncodedByteAlign: true } : {}) },
        });
      }
      pages.push(page);
      continue;
    }
    if (comp === 7) {
      const tables = tags.get(347);
      const tbl = tables ? b.subarray(tables[0], tables[0] + tables[1]) : undefined;
      for (const c of chunks) {
        let data = c.data;
        if (tbl && tbl.length > 4) { // tables (SOI … EOI) + strip (SOI …): one JPEG stream
          const merged = new Uint8Array(tbl.length - 2 + data.length - 2);
          merged.set(tbl.subarray(0, tbl.length - 2)); merged.set(data.subarray(2), tbl.length - 2);
          data = merged;
        }
        page.pieces.push({
          x: c.x, y: c.y, width: cw, height: tiled ? ch : Math.min(ch, H - c.y), bitsPerComponent: 8, data, filter: 'DCTDecode',
          colorSpace: spp >= 4 ? 'DeviceCMYK' : spp >= 3 ? 'DeviceRGB' : 'DeviceGray',
          ...(spp === 3 ? { decodeParms: { ColorTransform: photo === 6 ? 1 : 0 } } : {}),
        });
      }
      pages.push(page);
      continue;
    }
    if (photo === 6) throw new PdfToolError('Uncompressed YCbCr TIFF is not supported', { next: 'save the image as PNG or JPEG first' });
    if (comp === 6) throw new PdfToolError('Old-style JPEG TIFF (compression 6) is not supported', { next: 'save the image as JPEG or PNG first' });
    // ------------------------------------------------ raw samples
    const rowBytes = Math.ceil((cw * spp * bps) / 8);
    sized(W, H);
    const full = new Uint8Array(Math.ceil((W * spp * bps) / 8) * H);
    const fullRow = Math.ceil((W * spp * bps) / 8);
    for (const c of chunks) {
      const rows = tiled ? ch : Math.min(ch, H - c.y);
      const expected = rowBytes * rows;
      let raw: Uint8Array;
      if (comp === 1) raw = c.data;
      else if (comp === 32773) raw = packBits(c.data, expected);
      else if (comp === 5) raw = lzw(c.data, expected);
      else if (comp === 8 || comp === 32946) raw = unzlibSync(c.data);
      else throw new PdfToolError(`TIFF compression ${comp} is not supported`, { next: 'save the image as PNG first' });
      if (pred === 2 && bps === 8) {
        for (let y = 0; y < rows; y++) for (let x = spp; x < cw * spp; x++) raw[y * rowBytes + x] = (raw[y * rowBytes + x] + raw[y * rowBytes + x - spp]) & 255;
      }
      // copy into the whole image (byte-aligned chunks; tiles are a multiple of 16 pixels)
      const startByte = (c.x * spp * bps) / 8;
      for (let y = 0; y < rows && c.y + y < H; y++) {
        const len = Math.min(rowBytes, fullRow - startByte);
        full.set(raw.subarray(y * rowBytes, y * rowBytes + len), (c.y + y) * fullRow + startByte);
      }
    }
    if (fill === 2 && bps < 8) full.set(reverseBits(full));
    // bilevel stays 1-bit
    if (bps === 1 && spp === 1 && photo <= 1) {
      page.pieces.push({ x: 0, y: 0, width: W, height: H, colorSpace: 'DeviceGray', bitsPerComponent: 1, data: full, decode: photo === 0 ? [1, 0] : undefined });
      pages.push(page);
      continue;
    }
    // everything else → 8-bit samples
    const sample = (row: number, i: number) => {
      const p = row * fullRow;
      if (bps === 8) return full[p + i];
      if (bps === 16) return le ? full[p + i * 2 + 1] : full[p + i * 2];
      const bit = i * bps;
      const v = (full[p + (bit >> 3)] >> (8 - bps - (bit & 7))) & ((1 << bps) - 1);
      return photo === 3 ? v : Math.round((v * 255) / ((1 << bps) - 1));
    };
    const base = photo === 2 ? 3 : photo === 5 ? 4 : 1;
    const extra = tags.get(338)?.[0];
    const hasAlpha = spp > base && (extra === 1 || extra === 2);
    const outC = photo === 3 ? 3 : base;
    const out = new Uint8Array(W * H * outC);
    const alpha = hasAlpha ? new Uint8Array(W * H) : undefined;
    const cmap = tags.get(320);
    const ncol = 1 << bps;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const k = y * W + x;
        if (photo === 3) {
          const v = sample(y, x * spp);
          out[k * 3] = (cmap?.[v] ?? 0) >> 8; out[k * 3 + 1] = (cmap?.[ncol + v] ?? 0) >> 8; out[k * 3 + 2] = (cmap?.[2 * ncol + v] ?? 0) >> 8;
        } else {
          for (let c = 0; c < base; c++) { const v = sample(y, x * spp + c); out[k * outC + c] = photo === 0 ? 255 - v : v; }
        }
        if (alpha) alpha[k] = sample(y, x * spp + base);
      }
    }
    page.pieces.push({ x: 0, y: 0, width: W, height: H, colorSpace: outC === 4 ? 'DeviceCMYK' : outC === 3 ? 'DeviceRGB' : 'DeviceGray', bitsPerComponent: 8, data: out, alpha });
    pages.push(page);
  }
  if (!pages.length) throw new PdfToolError('No readable image in the TIFF file');
  return pages;
}

/** Write RGB pages as one (multi-page) TIFF, Deflate-compressed. */
export function encodeTiff(pagesIn: { width: number; height: number; data: Uint8ClampedArray | Uint8Array; dpi?: number }[]): Uint8Array {
  const parts: Uint8Array[] = [];
  let size = 8;
  const header = new Uint8Array(8); header.set([0x49, 0x49, 42, 0]);
  parts.push(header);
  const ifdOffsets: number[] = [];
  const blobs = pagesIn.map((p) => {
    const rgb = new Uint8Array(p.width * p.height * 3);
    for (let i = 0, j = 0; j < rgb.length; i += 4, j += 3) { rgb[j] = p.data[i]; rgb[j + 1] = p.data[i + 1]; rgb[j + 2] = p.data[i + 2]; }
    return zlibSync(rgb, { level: 6 });
  });
  pagesIn.forEach((p, i) => {
    const data = blobs[i];
    const dataAt = size; size += data.length + (data.length & 1);
    const bpsAt = size; size += 6;
    const resAt = size; size += 16;
    const entries: [number, number, number, number][] = [ // tag, type, count, value
      [256, 4, 1, p.width], [257, 4, 1, p.height], [258, 3, 3, bpsAt], [259, 3, 1, 8], [262, 3, 1, 2],
      [273, 4, 1, dataAt], [277, 3, 1, 3], [278, 4, 1, p.height], [279, 4, 1, data.length],
      [282, 5, 1, resAt], [283, 5, 1, resAt + 8], [296, 3, 1, 2],
    ];
    const ifdAt = size; size += 2 + entries.length * 12 + 4;
    ifdOffsets.push(ifdAt);
    const blk = new Uint8Array(size - dataAt);
    const dv = new DataView(blk.buffer);
    blk.set(data, 0);
    const rel = (abs: number) => abs - dataAt;
    [8, 8, 8].forEach((v, k) => dv.setUint16(rel(bpsAt) + k * 2, v, true));
    const dpi = Math.round(p.dpi ?? 150);
    dv.setUint32(rel(resAt), dpi, true); dv.setUint32(rel(resAt) + 4, 1, true); dv.setUint32(rel(resAt) + 8, dpi, true); dv.setUint32(rel(resAt) + 12, 1, true);
    dv.setUint16(rel(ifdAt), entries.length, true);
    entries.forEach(([tag, type, count, value], k) => {
      const e = rel(ifdAt) + 2 + k * 12;
      dv.setUint16(e, tag, true); dv.setUint16(e + 2, type, true); dv.setUint32(e + 4, count, true);
      if (type === 3 && count === 1) dv.setUint16(e + 8, value, true); else dv.setUint32(e + 8, value, true);
    });
    parts.push(blk);
  });
  const out = new Uint8Array(size);
  let o = 0;
  for (const part of parts) { out.set(part, o); o += part.length; }
  const dv = new DataView(out.buffer);
  dv.setUint32(4, ifdOffsets[0], true);
  ifdOffsets.forEach((at, i) => { const n = dv.getUint16(at, true); dv.setUint32(at + 2 + n * 12, ifdOffsets[i + 1] ?? 0, true); });
  return out;
}

/* --------------------------------------------------------------------- embedding */

function pieceToXObject(doc: PDFDocument, p: ImagePiece): PDFRef {
  const ctx = doc.context;
  const dict: Record<string, any> = {
    Type: 'XObject', Subtype: 'Image', Width: p.width, Height: p.height,
    ColorSpace: p.colorSpace, BitsPerComponent: p.bitsPerComponent,
  };
  if (p.decode) dict.Decode = p.decode;
  if (p.alpha) dict.SMask = ctx.register(ctx.flateStream(p.alpha, { Type: 'XObject', Subtype: 'Image', Width: p.width, Height: p.height, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }));
  if (p.filter) {
    dict.Filter = p.filter;
    if (p.decodeParms) dict.DecodeParms = p.decodeParms;
    return ctx.register(ctx.stream(p.data, dict));
  }
  return ctx.register(ctx.flateStream(p.data, dict));
}

/** Draw a decoded image into the box (points, bottom-left origin) on a page. */
export function drawDecoded(doc: PDFDocument, page: PDFPage, img: DecodedImage, box: { x: number; y: number; width: number; height: number }) {
  const sx = box.width / img.width, sy = box.height / img.height;
  // tiles may run past the image edge: clip to the image box
  page.pushOperators(pushGraphicsState(), rectangle(box.x, box.y, box.width, box.height), clip(), endPath());
  for (const p of img.pieces) {
    const name = page.node.newXObject('Im', pieceToXObject(doc, p));
    const w = p.width * sx, h = p.height * sy;
    const x = box.x + p.x * sx, y = box.y + box.height - p.y * sy - h;
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(w, 0, 0, h, x, y), drawObject(name), popGraphicsState());
  }
  page.pushOperators(popGraphicsState());
}

