import { PDFDocument, PDFFont, PDFPage } from '@cantoo/pdf-lib';
import { FontProvider, resolveFont, wrapText } from '../fonts.js';
import { parseColor, PdfToolError, resolvePageSize } from '../util.js';
import type { Engine } from '../engine.js';
import * as codec from './imagecodec.js';
import { save } from './common.js';

export async function createBlank(pages = 1, size: string | [number, number] = 'A4'): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const dims = resolvePageSize(size);
  for (let i = 0; i < Math.max(1, pages); i++) doc.addPage(dims);
  doc.setProducer('UstaPDF');
  doc.setCreator('UstaPDF');
  return save(doc);
}

/** One image per page. size "fit" makes each page exactly the image size (at `dpi`). */
export async function imagesToPdf(images: Uint8Array[], o: { size?: string | [number, number] | 'fit'; margin?: number; dpi?: number } = {}, decodeImage?: Engine['decodeImage']): Promise<Uint8Array> {
  if (!images.length) throw new PdfToolError('No images given');
  const doc = await PDFDocument.create();
  const place = (width: number, height: number, dpiX?: number, dpiY?: number) => {
    // the file's own resolution wins over the default (scans: 300 dpi → real paper size)
    const iw = (width * 72) / (o.dpi ?? dpiX ?? 96), ih = (height * 72) / (o.dpi ?? dpiY ?? dpiX ?? 96);
    if (!o.size || o.size === 'fit') return { page: doc.addPage([iw, ih]), box: { x: 0, y: 0, width: iw, height: ih } };
    let [W, H] = resolvePageSize(o.size as any);
    if ((iw > ih) !== (W > H)) [W, H] = [H, W]; // auto orientation
    const m = o.margin ?? 24;
    const s = Math.min((W - 2 * m) / iw, (H - 2 * m) / ih, (o.dpi ?? dpiX ?? 96) / 72);
    const w = iw * s, h = ih * s;
    return { page: doc.addPage([W, H]), box: { x: (W - w) / 2, y: (H - h) / 2, width: w, height: h } };
  };
  for (const [i, bytes] of images.entries()) {
    const kind = codec.sniffImage(bytes);
    if (kind === 'png' || kind === 'jpeg') {
      const img = kind === 'png' ? await doc.embedPng(bytes) : await doc.embedJpg(bytes);
      const { page, box } = place(img.width, img.height);
      page.drawImage(img, box);
      continue;
    }
    let decoded: codec.DecodedImage[];
    if (kind === 'tiff') decoded = codec.decodeTiff(bytes);
    else if (kind === 'bmp') decoded = [codec.decodeBmp(bytes)];
    else if (kind && decodeImage) {
      try { decoded = [codec.fromRgba(await decodeImage(bytes))]; } catch (e: any) { throw new PdfToolError(`Image ${i + 1} (${kind}) could not be read: ${e?.message ?? e}`); }
    } else throw new PdfToolError(`Image ${i + 1} is not a supported image (${kind ?? 'unknown format'})`, { next: 'use PNG, JPEG, TIFF, BMP, WEBP or GIF' });
    for (const d of decoded) {
      const { page, box } = place(d.width, d.height, d.dpiX, d.dpiY);
      codec.drawDecoded(doc, page, d, box);
    }
  }
  doc.setProducer('UstaPDF');
  return save(doc);
}

/**
 * Typeset plain text or light Markdown into a new PDF.
 * Supported: # / ## / ### headings, -, * and 1. lists, > quotes, **bold** lines, `---` rule, | tables |,
 * blank-line paragraphs, and "\f" or "<<<pagebreak>>>" for page breaks. Unicode (Turkish etc.) works.
 */
export async function textToPdf(fonts: FontProvider, text: string, o: {
  size?: string | [number, number]; fontSize?: number; margin?: number; title?: string; color?: string; family?: string;
} = {}): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const [W, H] = resolvePageSize(o.size ?? 'A4');
  const margin = o.margin ?? 56;
  const base = o.fontSize ?? 11;
  const family = o.family ?? 'Noto Sans';
  const regular = await resolveFont(doc, fonts, { family }, text);
  const bold = await resolveFont(doc, fonts, { family, bold: true }, text);
  const italic = await resolveFont(doc, fonts, { family, italic: true }, text);
  const color = parseColor(o.color ?? '#1a1a1a');
  const maxW = W - 2 * margin;
  let page: PDFPage = doc.addPage([W, H]);
  let y = H - margin;

  const newPage = () => { page = doc.addPage([W, H]); y = H - margin; };
  const ensure = (h: number) => { if (y - h < margin) newPage(); };
  const draw = (str: string, font: PDFFont, size: number, indent = 0, gapAfter = 0.35, prefix?: string) => {
    const lines = wrapText(str, font, size, maxW - indent);
    const lh = size * 1.35;
    lines.forEach((ln, i) => {
      ensure(lh);
      y -= lh;
      if (i === 0 && prefix) page.drawText(prefix, { x: margin + indent - font.widthOfTextAtSize(prefix + ' ', size), y, size, font, color });
      page.drawText(ln, { x: margin + indent, y, size, font, color });
    });
    y -= size * gapAfter;
  };

  /** Markdown table: rows of cells; the row before a |---| line is the header. */
  const drawTable = (lines: string[]) => {
    const cellsOf = (l: string) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => stripInline(c.trim().replace(/\\\|/g, '|')));
    const sepIdx = lines.findIndex((l) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(l));
    const aligns = sepIdx >= 0 ? cellsOf(lines[sepIdx]).map((c) => (/^:-+:$/.test(c) ? 'center' : /-+:$/.test(c) ? 'right' : 'left')) : [];
    const rows = lines.filter((_, i) => i !== sepIdx).map(cellsOf);
    const cols = Math.max(...rows.map((r) => r.length));
    const size = base * 0.92, pad = 6, lh = size * 1.3;
    const want = Array.from({ length: cols }, (_, c) => Math.max(...rows.map((r, ri) => (ri === 0 && sepIdx === 1 ? bold : regular).widthOfTextAtSize(r[c] ?? '', size))) + pad * 2);
    const total = want.reduce((a, b) => a + b, 0);
    const widths = total <= maxW ? want : want.map((w) => Math.max(maxW / cols / 2, (w / total) * maxW));
    const k = Math.min(1, maxW / widths.reduce((a, b) => a + b, 0));
    for (let i = 0; i < widths.length; i++) widths[i] *= k;
    y -= base * 0.3;
    rows.forEach((row, ri) => {
      const header = ri === 0 && sepIdx === 1;
      const font = header ? bold : regular;
      const wrapped = widths.map((w, c) => wrapText(row[c] ?? '', font, size, w - pad * 2));
      const h = Math.max(...wrapped.map((l) => l.length)) * lh + pad * 2;
      ensure(h);
      let x = margin;
      widths.forEach((w, c) => {
        page.drawRectangle({ x, y: y - h, width: w, height: h, borderColor: parseColor('#9aa5b1'), borderWidth: 0.5, color: header ? parseColor('#eef1f5') : undefined });
        wrapped[c].forEach((ln, li) => {
          const tw = font.widthOfTextAtSize(ln, size);
          const tx = aligns[c] === 'right' ? x + w - pad - tw : aligns[c] === 'center' ? x + (w - tw) / 2 : x + pad;
          page.drawText(ln, { x: tx, y: y - pad - size - li * lh + size * 0.1, size, font, color });
        });
        x += w;
      });
      y -= h;
    });
    y -= base * 0.6;
  };
  let table: string[] = [];
  const flushTable = () => { if (table.length) drawTable(table); table = []; };

  const stripInline = (s: string) => s.replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1').replace(/`([^`]+)`/g, '$1').replace(/\[(.+?)\]\((.+?)\)/g, '$1 ($2)');
  const paragraphs = text.replace(/\r\n?/g, '\n').replace(/<<<pagebreak>>>/g, '\f').split('\n');
  let para: string[] = [];
  const flush = () => {
    if (para.length) draw(stripInline(para.join(' ')), regular, base, 0, 0.6);
    para = [];
  };
  for (const raw of paragraphs) {
    if (/^\s*\|.*\|\s*$/.test(raw)) { flush(); table.push(raw); continue; }
    flushTable();
    if (raw.includes('\f')) { flush(); newPage(); continue; }
    const line = raw.trimEnd();
    let m: RegExpExecArray | null;
    if (!line.trim()) { flush(); continue; }
    if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) {
      flush();
      const lvl = m[1].length;
      const size = base * [2, 1.6, 1.3, 1.15, 1.05, 1][lvl - 1];
      ensure(size * 3);
      y -= size * 0.5;
      draw(stripInline(m[2]), bold, size, 0, 0.4);
    } else if ((m = /^\s*([-*+])\s+(.*)$/.exec(line))) {
      flush();
      const indent = 14 + Math.floor((/^\s*/.exec(line)![0].length) / 2) * 14;
      draw(stripInline(m[2]), regular, base, indent, 0.2, '•');
    } else if ((m = /^\s*(\d+)[.)]\s+(.*)$/.exec(line))) {
      flush();
      draw(stripInline(m[2]), regular, base, 18, 0.2, `${m[1]}.`);
    } else if ((m = /^>\s?(.*)$/.exec(line))) {
      flush();
      const top = y;
      draw(stripInline(m[1]), italic, base, 14, 0.4);
      page.drawLine({ start: { x: margin + 4, y: Math.min(top, H - margin) - 2 }, end: { x: margin + 4, y: y + base * 0.3 }, thickness: 2, color: parseColor('#9aa5b1') });
    } else if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flush();
      ensure(base);
      y -= base * 0.6;
      page.drawLine({ start: { x: margin, y }, end: { x: W - margin, y }, thickness: 0.7, color: parseColor('#b0b8c1') });
      y -= base * 0.6;
    } else if (/^\*\*[^*]+\*\*$/.test(line.trim())) {
      flush();
      draw(stripInline(line.trim()), bold, base, 0, 0.4);
    } else para.push(line.trim());
  }
  flush();
  flushTable();
  if (o.title) doc.setTitle(o.title);
  doc.setProducer('UstaPDF');
  return save(doc);
}
