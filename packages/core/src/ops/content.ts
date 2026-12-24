import { PDFDocument, PDFPage, PDFFont, degrees, LineCapStyle } from '@cantoo/pdf-lib';
import { FontProvider, FontSpec, resolveFont, wrapText } from '../fonts.js';
import {
  Anchor, anchorPosition, detectImage, PageFrame, pageFrame, parseColor, parsePages, PdfToolError, uniqueSorted,
} from '../util.js';
import { load, save } from './common.js';
import { beginMark, endMark } from './docview.js';

/* ------------------------------------------------------------------ helpers */

/** Rotate a visual (y-down) offset vector counter-clockwise by `deg` as seen on screen. */
function rotVec(dx: number, dy: number, deg: number) {
  const t = (deg * Math.PI) / 180;
  const c = Math.cos(t);
  const s = Math.sin(t);
  const ux = dx, uy = -dy; // to y-up
  return { x: ux * c - uy * s, y: -(ux * s + uy * c) };
}

type PathCmd = ['M' | 'L', number, number] | ['C', number, number, number, number, number, number] | ['Z'];

/** Draw a path given in visual coordinates (top-left origin) on a page of any rotation. */
function drawVisualPath(page: PDFPage, f: PageFrame, cmds: PathCmd[], o: {
  stroke?: string; fill?: string; width?: number; opacity?: number; dash?: number[]; roundCaps?: boolean;
}) {
  const parts: string[] = [];
  for (const c of cmds) {
    if (c[0] === 'Z') { parts.push('Z'); continue; }
    const pts: number[] = [];
    for (let i = 1; i < c.length; i += 2) {
      const p = f.toUser(c[i] as number, c[i + 1] as number);
      pts.push(+p.x.toFixed(3), +(-p.y).toFixed(3)); // drawSvgPath flips Y
    }
    parts.push(`${c[0]} ${pts.join(' ')}`);
  }
  page.drawSvgPath(parts.join(' '), {
    x: 0,
    y: 0,
    borderColor: o.stroke ? parseColor(o.stroke) : undefined,
    borderWidth: o.stroke ? (o.width ?? 1) : 0,
    color: o.fill ? parseColor(o.fill) : undefined,
    opacity: o.opacity ?? 1,
    borderOpacity: o.opacity ?? 1,
    borderDashArray: o.dash,
    borderLineCap: o.roundCaps ? LineCapStyle.Round : undefined,
  });
}

function ellipsePath(x: number, y: number, w: number, h: number): PathCmd[] {
  const k = 0.5522847498;
  const rx = w / 2, ry = h / 2, cx = x + rx, cy = y + ry;
  return [
    ['M', cx + rx, cy],
    ['C', cx + rx, cy + k * ry, cx + k * rx, cy + ry, cx, cy + ry],
    ['C', cx - k * rx, cy + ry, cx - rx, cy + k * ry, cx - rx, cy],
    ['C', cx - rx, cy - k * ry, cx - k * rx, cy - ry, cx, cy - ry],
    ['C', cx + k * rx, cy - ry, cx + rx, cy - k * ry, cx + rx, cy],
    ['Z'],
  ];
}

function roundedRectPath(x: number, y: number, w: number, h: number, r: number): PathCmd[] {
  if (r <= 0) return [['M', x, y], ['L', x + w, y], ['L', x + w, y + h], ['L', x, y + h], ['Z']];
  r = Math.min(r, w / 2, h / 2);
  const k = 0.5522847498 * r;
  return [
    ['M', x + r, y], ['L', x + w - r, y], ['C', x + w - r + k, y, x + w, y + r - k, x + w, y + r],
    ['L', x + w, y + h - r], ['C', x + w, y + h - r + k, x + w - r + k, y + h, x + w - r, y + h],
    ['L', x + r, y + h], ['C', x + r - k, y + h, x, y + h - r + k, x, y + h - r],
    ['L', x, y + r], ['C', x, y + r - k, x + r - k, y, x + r, y], ['Z'],
  ];
}

export interface TextStyle extends FontSpec {
  size?: number;
  color?: string;
  opacity?: number;
  lineHeight?: number;
  align?: 'left' | 'center' | 'right';
}

/** Draw (possibly multi-line, rotated) text whose top-left corner is at visual (x, y). */
export async function drawTextBlock(doc: PDFDocument, fonts: FontProvider, page: PDFPage, text: string, x: number, y: number, s: TextStyle & {
  maxWidth?: number; rotate?: number; background?: string; padding?: number; underline?: boolean; strike?: boolean;
}) {
  const f = pageFrame(page);
  const size = s.size ?? 12;
  const font: PDFFont = await resolveFont(doc, fonts, s, text);
  const lines = wrapText(text, font, size, s.maxWidth);
  const lh = (s.lineHeight ?? 1.2) * size;
  const ascent = font.heightAtSize(size, { descender: false });
  const blockW = s.maxWidth ?? Math.max(...lines.map((l) => font.widthOfTextAtSize(l, size)), 0);
  const blockH = lh * (lines.length - 1) + font.heightAtSize(size);
  const rot = s.rotate ?? 0;
  const color = parseColor(s.color);

  if (s.background) {
    const pad = s.padding ?? 2;
    const corners: [number, number][] = [[-pad, -pad], [blockW + pad, -pad], [blockW + pad, blockH + pad], [-pad, blockH + pad]];
    const cmds: PathCmd[] = corners.map(([dx, dy], i) => {
      const v = rotVec(dx, dy, rot);
      return [i ? 'L' : 'M', x + v.x, y + v.y] as PathCmd;
    });
    cmds.push(['Z']);
    drawVisualPath(page, f, cmds, { fill: s.background, opacity: s.opacity });
  }
  lines.forEach((line, i) => {
    const w = font.widthOfTextAtSize(line, size);
    const dx = s.align === 'center' ? (blockW - w) / 2 : s.align === 'right' ? blockW - w : 0;
    const dy = ascent + i * lh;
    const v = rotVec(dx, dy, rot);
    const p = f.toUser(x + v.x, y + v.y);
    page.drawText(line, { x: p.x, y: p.y, size, font, color, opacity: s.opacity ?? 1, rotate: degrees(f.rotation + rot) });
    const deco = (offset: number) => {
      const a = rotVec(dx, dy + offset, rot);
      const b = rotVec(dx + w, dy + offset, rot);
      drawVisualPath(page, f, [['M', x + a.x, y + a.y], ['L', x + b.x, y + b.y]], { stroke: s.color ?? '#000', width: Math.max(0.5, size / 16), opacity: s.opacity });
    };
    if (s.underline) deco(size * 0.12);
    if (s.strike) deco(-ascent * 0.35);
  });
  return { width: blockW, height: blockH, font: font.name, lines: lines.length };
}

/* ------------------------------------------------------------------ text */

export interface AddTextOptions extends TextStyle {
  pages?: string;
  text: string;
  /** visual top-left x in points; ignored when anchor is given */
  x?: number;
  y?: number;
  anchor?: Anchor;
  margin?: number;
  maxWidth?: number;
  rotate?: number;
  background?: string;
  underline?: boolean;
  strike?: boolean;
}

export async function addText(bytes: Uint8Array, fonts: FontProvider, o: AddTextOptions): Promise<Uint8Array> {
  const doc = await load(bytes);
  const idx = uniqueSorted(parsePages(o.pages ?? '1', doc.getPageCount()));
  for (const i of idx) {
    const page = doc.getPage(i);
    let { x = 72, y = 72 } = o;
    if (o.anchor) {
      const font = await resolveFont(doc, fonts, o, o.text);
      const size = o.size ?? 12;
      const lines = wrapText(o.text, font, size, o.maxWidth);
      const w = o.maxWidth ?? Math.max(...lines.map((l) => font.widthOfTextAtSize(l, size)));
      const h = (o.lineHeight ?? 1.2) * size * (lines.length - 1) + font.heightAtSize(size);
      ({ x, y } = anchorPosition(o.anchor, pageFrame(page), w, h, o.margin ?? 36));
    }
    await drawTextBlock(doc, fonts, page, o.text, x, y, o);
  }
  return save(doc);
}

/* ------------------------------------------------------------------ images */

export interface AddImageOptions {
  pages?: string;
  image: Uint8Array;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  anchor?: Anchor;
  margin?: number;
  opacity?: number;
  rotate?: number;
}

export async function addImage(bytes: Uint8Array, o: AddImageOptions): Promise<Uint8Array> {
  const doc = await load(bytes);
  const img = detectImage(o.image) === 'png' ? await doc.embedPng(o.image) : await doc.embedJpg(o.image);
  const idx = uniqueSorted(parsePages(o.pages ?? '1', doc.getPageCount()));
  for (const i of idx) {
    const page = doc.getPage(i);
    const f = pageFrame(page);
    let w = o.width, h = o.height;
    if (!w && !h) {
      w = Math.min(img.width, f.width * 0.5);
      h = (w * img.height) / img.width;
    } else if (!w) w = (h! * img.width) / img.height;
    else if (!h) h = (w * img.height) / img.width;
    let { x = 72, y = 72 } = o;
    if (o.anchor) ({ x, y } = anchorPosition(o.anchor, f, w!, h!, o.margin ?? 36));
    const rot = o.rotate ?? 0;
    const v = rotVec(0, h!, rot);
    const p = f.toUser(x + v.x, y + v.y);
    page.drawImage(img, { x: p.x, y: p.y, width: w!, height: h!, opacity: o.opacity ?? 1, rotate: degrees(f.rotation + rot) });
  }
  return save(doc);
}

/* ------------------------------------------------------------------ shapes */

export type Shape =
  | { type: 'rectangle'; x: number; y: number; width: number; height: number; radius?: number }
  | { type: 'ellipse'; x: number; y: number; width: number; height: number }
  | { type: 'line'; x1: number; y1: number; x2: number; y2: number }
  | { type: 'arrow'; x1: number; y1: number; x2: number; y2: number; headSize?: number }
  | { type: 'polyline'; points: [number, number][]; closed?: boolean }
  | { type: 'ink'; strokes: [number, number][][] };

export interface ShapeStyle { stroke?: string; fill?: string; strokeWidth?: number; opacity?: number; dash?: number[] }

export async function addShapes(bytes: Uint8Array, pages: string, shapes: (Shape & ShapeStyle)[]): Promise<Uint8Array> {
  const doc = await load(bytes);
  for (const i of uniqueSorted(parsePages(pages, doc.getPageCount()))) {
    const page = doc.getPage(i);
    const f = pageFrame(page);
    for (const s of shapes) {
      const style = { stroke: s.stroke ?? (s.fill ? undefined : '#e53935'), fill: s.fill, width: s.strokeWidth ?? 2, opacity: s.opacity, dash: s.dash };
      switch (s.type) {
        case 'rectangle': drawVisualPath(page, f, roundedRectPath(s.x, s.y, s.width, s.height, s.radius ?? 0), style); break;
        case 'ellipse': drawVisualPath(page, f, ellipsePath(s.x, s.y, s.width, s.height), style); break;
        case 'line': drawVisualPath(page, f, [['M', s.x1, s.y1], ['L', s.x2, s.y2]], { ...style, fill: undefined, roundCaps: true }); break;
        case 'arrow': {
          drawVisualPath(page, f, [['M', s.x1, s.y1], ['L', s.x2, s.y2]], { ...style, fill: undefined, roundCaps: true });
          const a = Math.atan2(s.y2 - s.y1, s.x2 - s.x1);
          const hs = s.headSize ?? 6 + 3 * (style.width ?? 2);
          const p1: [number, number] = [s.x2 - hs * Math.cos(a - 0.45), s.y2 - hs * Math.sin(a - 0.45)];
          const p2: [number, number] = [s.x2 - hs * Math.cos(a + 0.45), s.y2 - hs * Math.sin(a + 0.45)];
          drawVisualPath(page, f, [['M', s.x2, s.y2], ['L', ...p1], ['L', ...p2], ['Z']], { fill: style.stroke ?? '#e53935', opacity: style.opacity });
          break;
        }
        case 'polyline': {
          if (s.points.length < 2) throw new PdfToolError('polyline needs at least 2 points');
          const cmds: PathCmd[] = s.points.map(([px, py], k) => [k ? 'L' : 'M', px, py] as PathCmd);
          if (s.closed) cmds.push(['Z']);
          drawVisualPath(page, f, cmds, { ...style, fill: s.closed ? s.fill : undefined, roundCaps: true });
          break;
        }
        case 'ink':
          for (const stroke of s.strokes) {
            if (stroke.length < 2) continue;
            drawVisualPath(page, f, stroke.map(([px, py], k) => [k ? 'L' : 'M', px, py] as PathCmd), { ...style, fill: undefined, roundCaps: true });
          }
          break;
        default:
          throw new PdfToolError(`Unknown shape type "${(s as any).type}"`);
      }
    }
  }
  return save(doc);
}

/** Cover areas with an opaque colour (visual only — use redact for real removal). */
export async function whiteout(bytes: Uint8Array, page: number, rects: { x: number; y: number; width: number; height: number }[], color = '#ffffff'): Promise<Uint8Array> {
  return addShapes(bytes, String(page), rects.map((r) => ({ type: 'rectangle', ...r, fill: color, stroke: undefined })));
}

/* ------------------------------------------------------------------ watermark */

export interface WatermarkOptions {
  pages?: string;
  text?: string;
  image?: Uint8Array;
  size?: number;
  color?: string;
  opacity?: number;
  angle?: number;
  mode?: 'center' | 'tile';
  font?: FontSpec;
  /** image width in points (image watermark) */
  width?: number;
}

export async function addWatermark(bytes: Uint8Array, fonts: FontProvider, o: WatermarkOptions): Promise<Uint8Array> {
  if (!o.text && !o.image) throw new PdfToolError('Watermark needs text or an image');
  const doc = await load(bytes);
  const angle = o.angle ?? (o.text ? 45 : 0);
  const opacity = o.opacity ?? 0.18;
  const font = o.text ? await resolveFont(doc, fonts, { bold: true, ...o.font }, o.text) : undefined;
  const img = o.image ? (detectImage(o.image) === 'png' ? await doc.embedPng(o.image) : await doc.embedJpg(o.image)) : undefined;

  for (const i of uniqueSorted(parsePages(o.pages, doc.getPageCount()))) {
    const page = doc.getPage(i);
    const f = pageFrame(page);
    const size = o.size ?? Math.round(Math.min(f.width, f.height) / Math.max(4, (o.text?.length ?? 8) * 0.55));
    const bw = font ? font.widthOfTextAtSize(o.text!, size) : (o.width ?? f.width * 0.5);
    const bh = font ? font.heightAtSize(size, { descender: false }) : (bw * img!.height) / img!.width;
    const centres: [number, number][] = [];
    if (o.mode === 'tile') {
      const stepX = bw * 0.9 + 80, stepY = bw * 0.55 + 60;
      for (let cy = stepY / 2 - stepY; cy < f.height + stepY; cy += stepY)
        for (let cx = stepX / 2 - stepX; cx < f.width + stepX; cx += stepX) centres.push([cx, cy]);
    } else centres.push([f.width / 2, f.height / 2]);
    // marked as a watermark, so that it can be taken off again (remove_page_marks, Acrobat)
    beginMark(page, 'watermark');
    for (const [cx, cy] of centres) {
      // bottom-left corner of the block, relative to its centre, rotated
      const v = rotVec(-bw / 2, bh / 2, angle);
      const p = f.toUser(cx + v.x, cy + v.y);
      if (font) page.drawText(o.text!, { x: p.x, y: p.y, size, font, color: parseColor(o.color ?? '#808080'), opacity, rotate: degrees(f.rotation + angle) });
      else page.drawImage(img!, { x: p.x, y: p.y, width: bw, height: bh, opacity, rotate: degrees(f.rotation + angle) });
    }
    endMark(page);
  }
  return save(doc);
}

/* ------------------------------------------------------------------ header / footer / numbering */

export interface HeaderFooterOptions {
  pages?: string;
  header?: { left?: string; center?: string; right?: string };
  footer?: { left?: string; center?: string; right?: string };
  size?: number;
  color?: string;
  margin?: number;
  font?: FontSpec;
  /** number shown on the first selected page (default 1) */
  startNumber?: number;
  batesPrefix?: string;
  batesDigits?: number;
  title?: string;
  date?: string;
}

/**
 * Templates: {page} {total} {date} {title} {bates}. Example footer center: "Sayfa {page} / {total}".
 */
export async function addHeaderFooter(bytes: Uint8Array, fonts: FontProvider, o: HeaderFooterOptions): Promise<Uint8Array> {
  const doc = await load(bytes);
  const idx = uniqueSorted(parsePages(o.pages, doc.getPageCount()));
  const start = o.startNumber ?? 1;
  const total = idx.length + start - 1;
  const date = o.date ?? new Date().toLocaleDateString('tr-TR');
  let title = o.title ?? '';
  if (!o.title) { try { title = doc.getTitle() ?? ''; } catch { /* malformed */ } }
  const size = o.size ?? 9;
  const margin = o.margin ?? 28;
  for (const [k, i] of idx.entries()) {
    const page = doc.getPage(i);
    const f = pageFrame(page);
    const n = start + k;
    const fill = (t: string) => t
      .replace(/\{page\}/g, String(n)).replace(/\{total\}/g, String(total))
      .replace(/\{date\}/g, date).replace(/\{title\}/g, title)
      .replace(/\{bates\}/g, (o.batesPrefix ?? '') + String(n).padStart(o.batesDigits ?? 6, '0'));
    for (const [band, slots] of [['top', o.header], ['bottom', o.footer]] as const) {
      if (!slots || !['left', 'center', 'right'].some((p) => slots[p as 'left'])) continue;
      beginMark(page, band === 'top' ? 'header' : 'footer');
      for (const pos of ['left', 'center', 'right'] as const) {
        const tpl = slots[pos];
        if (!tpl) continue;
        const text = fill(tpl);
        const font = await resolveFont(doc, fonts, o.font ?? {}, text);
        const w = font.widthOfTextAtSize(text, size);
        const h = font.heightAtSize(size);
        const x = pos === 'left' ? margin : pos === 'right' ? f.width - margin - w : (f.width - w) / 2;
        const y = band === 'top' ? margin - h / 2 : f.height - margin - h / 2;
        await drawTextBlock(doc, fonts, page, text, x, y, { ...o.font, size, color: o.color ?? '#333333' });
      }
      endMark(page);
    }
  }
  return save(doc);
}

export async function addPageNumbers(bytes: Uint8Array, fonts: FontProvider, o: {
  pages?: string; format?: string; position?: 'bottom-center' | 'bottom-right' | 'bottom-left' | 'top-center' | 'top-right' | 'top-left';
  size?: number; color?: string; margin?: number; startNumber?: number;
}): Promise<Uint8Array> {
  const pos = o.position ?? 'bottom-center';
  const [band, side] = pos.split('-') as ['top' | 'bottom', 'left' | 'center' | 'right'];
  const slot = { [side]: o.format ?? '{page} / {total}' };
  return addHeaderFooter(bytes, fonts, {
    pages: o.pages, size: o.size ?? 10, color: o.color, margin: o.margin, startNumber: o.startNumber,
    [band === 'top' ? 'header' : 'footer']: slot,
  });
}

/* ------------------------------------------------------------------ stamps */

const STAMP_PRESETS: Record<string, { text: string; color: string }> = {
  approved: { text: 'APPROVED', color: '#2e7d32' }, onaylandi: { text: 'ONAYLANDI', color: '#2e7d32' },
  draft: { text: 'DRAFT', color: '#1e63d6' }, taslak: { text: 'TASLAK', color: '#1e63d6' },
  confidential: { text: 'CONFIDENTIAL', color: '#c62828' }, gizli: { text: 'GİZLİ', color: '#c62828' },
  rejected: { text: 'REJECTED', color: '#c62828' }, reddedildi: { text: 'REDDEDİLDİ', color: '#c62828' },
  paid: { text: 'PAID', color: '#2e7d32' }, odendi: { text: 'ÖDENDİ', color: '#2e7d32' },
  copy: { text: 'COPY', color: '#6d4c41' }, kopya: { text: 'KOPYA', color: '#6d4c41' },
  final: { text: 'FINAL', color: '#00897b' }, received: { text: 'RECEIVED', color: '#8e24aa' },
  alindi: { text: 'ALINDI', color: '#8e24aa' },
};

export const stampPresets = Object.keys(STAMP_PRESETS);

/** A rubber-stamp label alone on a page of its own size (upright, opaque): what a stamp annotation shows. */
export async function stampAsPdf(fonts: FontProvider, o: { preset?: string; text?: string; subtext?: string; color?: string; size?: number }): Promise<{ bytes: Uint8Array; width: number; height: number; name: string }> {
  const preset = o.preset ? STAMP_PRESETS[o.preset.toLowerCase().replace(/[^a-z]/g, '')] : undefined;
  const text = o.text ?? preset?.text;
  if (!text) throw new PdfToolError(`Give a stamp text, a preset (${stampPresets.join(', ')}) or a picture`);
  const doc = await PDFDocument.create();
  const size = o.size ?? 28, sub = o.subtext ?? '', subSize = size * 0.4, pad = size * 0.4, line = Math.max(2, size / 9);
  const font = await resolveFont(doc, fonts, { bold: true }, text + sub);
  const w = Math.max(font.widthOfTextAtSize(text, size), sub ? font.widthOfTextAtSize(sub, subSize) : 0) + pad * 2;
  const h = size * 1.15 + (sub ? subSize * 1.4 : 0) + pad;
  doc.addPage([w + line * 2, h + line * 2]);
  const bytes = await addStamp(await doc.save(), fonts, { ...o, pages: '1', x: line, y: line, angle: 0, opacity: 1 });
  return { bytes, width: w + line * 2, height: h + line * 2, name: preset ? text[0] + text.slice(1).toLowerCase() : 'Stamp' };
}

export async function addStamp(bytes: Uint8Array, fonts: FontProvider, o: {
  pages?: string; preset?: string; text?: string; subtext?: string; color?: string;
  x?: number; y?: number; anchor?: Anchor; size?: number; angle?: number; opacity?: number;
}): Promise<Uint8Array> {
  const preset = o.preset ? STAMP_PRESETS[o.preset.toLowerCase().replace(/[^a-z]/g, '')] : undefined;
  const text = o.text ?? preset?.text;
  if (!text) throw new PdfToolError(`Give a stamp text or a preset (${stampPresets.join(', ')})`);
  const color = o.color ?? preset?.color ?? '#c62828';
  const doc = await load(bytes);
  const size = o.size ?? 28;
  const font = await resolveFont(doc, fonts, { bold: true }, text + (o.subtext ?? ''));
  const sub = o.subtext ?? '';
  const subSize = size * 0.4;
  const tw = Math.max(font.widthOfTextAtSize(text, size), sub ? font.widthOfTextAtSize(sub, subSize) : 0);
  const pad = size * 0.4;
  const w = tw + pad * 2;
  const h = size * 1.15 + (sub ? subSize * 1.4 : 0) + pad;
  const angle = o.angle ?? 12;
  const opacity = o.opacity ?? 0.85;
  for (const i of uniqueSorted(parsePages(o.pages ?? '1', doc.getPageCount()))) {
    const page = doc.getPage(i);
    const f = pageFrame(page);
    let { x = 0, y = 0 } = o;
    if (o.x === undefined || o.anchor) ({ x, y } = anchorPosition(o.anchor ?? 'top-right', f, w, h, 48));
    const corner = (dx: number, dy: number) => { const v = rotVec(dx, dy, angle); return [x + v.x, y + v.y] as [number, number]; };
    const outline: PathCmd[] = roundedRectPath(0, 0, w, h, size * 0.25).map((c) => {
      if (c[0] === 'Z') return c;
      const out: number[] = [];
      for (let k = 1; k < c.length; k += 2) out.push(...corner(c[k] as number, c[k + 1] as number));
      return [c[0], ...out] as PathCmd;
    });
    drawVisualPath(page, f, outline, { stroke: color, width: Math.max(2, size / 9), opacity });
    await drawTextBlock(doc, fonts, page, text, ...corner(pad, pad * 0.6), { bold: true, size, color, opacity, rotate: angle, maxWidth: tw, align: 'center' });
    if (sub) await drawTextBlock(doc, fonts, page, sub, ...corner(pad, pad * 0.6 + size * 1.15), { size: subSize, color, opacity, rotate: angle, maxWidth: tw, align: 'center' });
  }
  return save(doc);
}
