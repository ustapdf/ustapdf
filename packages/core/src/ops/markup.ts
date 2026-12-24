/*
 * Drawings and stamps as real annotations (movable, removable, listed as comments), changing an
 * annotation in place, replies and review status, and comments in and out as XFDF.
 * Every annotation written here carries its own appearance, so every reader shows it the same.
 */
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFPage, PDFRef, PDFString } from '@cantoo/pdf-lib';
import type { FontProvider } from '../fonts.js';
import { stampAsPdf } from './content.js';
import { colorToArray, pageFrame, parseColor, parsePages, PdfToolError, round } from '../util.js';
import { load, save, loadToRead } from './common.js';
import { isoDate, type Rect } from './annotations.js';

const N = (k: string) => PDFName.of(k);
const txt = (s: string) => PDFHexString.fromText(s);
const pdfDate = (d = new Date()) => {
  const p = (n: number) => String(n).padStart(2, '0');
  return `D:${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
};
const newId = () => `ustapdf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const str = (o: unknown): string | undefined => (o instanceof PDFString || o instanceof PDFHexString || o instanceof PDFName ? o.decodeText() : undefined);
const nums = (d: PDFDict, key: string): number[] | undefined => {
  const a = d.lookup(N(key));
  return a instanceof PDFArray ? a.asArray().map((v) => (v instanceof PDFNumber ? v.asNumber() : NaN)) : undefined;
};
const n2 = (v: number) => String(Math.round(v * 100) / 100);
const hex = (c: number[] | undefined): string | undefined => (c?.length === 3 ? `#${c.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0')).join('')}` : c?.length === 1 ? hex([c[0], c[0], c[0]]) : undefined);
const annotsOf = (page: PDFPage) => { const a = page.node.lookup(N('Annots')); return a instanceof PDFArray ? a : undefined; };
type Pt = [number, number];

/* ------------------------------------------------------------------ appearance */

const TEXT_MARKUP = ['Highlight', 'Underline', 'StrikeOut', 'Squiggly'];
/** The kinds whose appearance is drawn here from what the annotation says about itself. */
export const DRAWN = ['Square', 'Circle', 'Line', 'PolyLine', 'Polygon', 'Ink', 'Caret', ...TEXT_MARKUP];

const CLOUD_CHORD = 14;
function cloudPath(v: Pt[]): string {
  let area = 0;
  for (let i = 0; i < v.length; i++) { const [x1, y1] = v[i], [x2, y2] = v[(i + 1) % v.length]; area += x1 * y2 - x2 * y1; }
  const out: string[] = [`${n2(v[0][0])} ${n2(v[0][1])} m`];
  for (let i = 0; i < v.length; i++) {
    const [ax, ay] = v[i], [bx, by] = v[(i + 1) % v.length];
    const d = Math.hypot(bx - ax, by - ay);
    if (d < 0.01) continue;
    const k = Math.max(1, Math.round(d / CLOUD_CHORD)), c = d / k;
    // outward: to the right of the walk when the polygon runs anticlockwise
    const nx = ((by - ay) / d) * (area >= 0 ? 1 : -1), ny = (-(bx - ax) / d) * (area >= 0 ? 1 : -1), hgt = c * 0.55;
    for (let s = 0; s < k; s++) {
      const sx = ax + ((bx - ax) * s) / k, sy = ay + ((by - ay) * s) / k, ex = ax + ((bx - ax) * (s + 1)) / k, ey = ay + ((by - ay) * (s + 1)) / k;
      out.push(`${n2(sx + nx * hgt)} ${n2(sy + ny * hgt)} ${n2(ex + nx * hgt)} ${n2(ey + ny * hgt)} ${n2(ex)} ${n2(ey)} c`);
    }
  }
  return `${out.join(' ')} h`;
}

function arrowHead(tip: Pt, from: Pt, lw: number, closed: boolean): string {
  const d = Math.hypot(tip[0] - from[0], tip[1] - from[1]) || 1, ux = (tip[0] - from[0]) / d, uy = (tip[1] - from[1]) / d;
  const len = Math.max(8, lw * 4.5), half = len * 0.42;
  const bx = tip[0] - ux * len, by = tip[1] - uy * len;
  const a: Pt = [bx - uy * half, by + ux * half], b: Pt = [bx + uy * half, by - ux * half];
  return `${n2(a[0])} ${n2(a[1])} m ${n2(tip[0])} ${n2(tip[1])} l ${n2(b[0])} ${n2(b[1])} l ${closed ? 'b' : 'S'}`;
}

/** Give the annotation an appearance drawn from its own description. False when its kind is not one drawn here. */
export function setAppearance(doc: PDFDocument, d: PDFDict): boolean {
  const type = str(d.get(N('Subtype'))) ?? '';
  const rect = nums(d, 'Rect');
  if (!DRAWN.includes(type) || !rect || rect.length !== 4 || rect.some((v) => !Number.isFinite(v))) return false;
  const [x1, y1, x2, y2] = [Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3]), Math.max(rect[0], rect[2]), Math.max(rect[1], rect[3])];
  const c = nums(d, 'C'), ic = nums(d, 'IC');
  const stroke = c?.length === 3 ? c : c?.length === 1 ? [c[0], c[0], c[0]] : undefined;
  const fill = ic?.length === 3 ? ic : ic?.length === 1 ? [ic[0], ic[0], ic[0]] : undefined;
  const bs = d.lookup(N('BS'));
  const w = bs instanceof PDFDict && bs.lookup(N('W')) instanceof PDFNumber ? (bs.lookup(N('W')) as PDFNumber).asNumber() : 1;
  const dashArr = bs instanceof PDFDict && str(bs.get(N('S'))) === 'D' ? nums(bs, 'D') ?? [3, 3] : undefined;
  const opacity = d.lookup(N('CA')) instanceof PDFNumber ? (d.lookup(N('CA')) as PDFNumber).asNumber() : 1;
  const sc = stroke ?? (fill ? undefined : [0, 0, 0]);
  const paint = (closed: boolean) => (fill && sc && w > 0 ? (closed ? 'b' : 'B') : fill ? 'f' : closed ? 's' : 'S');
  const path = (p: Pt[]) => p.map(([x, y], i) => `${n2(x)} ${n2(y)} ${i ? 'l' : 'm'}`).join(' ');
  const pairs = (a: number[] | undefined): Pt[] => { const out: Pt[] = []; for (let i = 0; a && i + 1 < a.length; i += 2) out.push([a[i], a[i + 1]]); return out; };
  let body = '';
  let multiply = false;
  if (type === 'Square') body = `${n2(x1 + w / 2)} ${n2(y1 + w / 2)} ${n2(x2 - x1 - w)} ${n2(y2 - y1 - w)} re ${paint(true).replace('s', 'S').replace('b', 'B')}`;
  else if (type === 'Circle') {
    const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2, rx = (x2 - x1 - w) / 2, ry = (y2 - y1 - w) / 2, k = 0.5523;
    body = `${n2(cx + rx)} ${n2(cy)} m ${n2(cx + rx)} ${n2(cy + ry * k)} ${n2(cx + rx * k)} ${n2(cy + ry)} ${n2(cx)} ${n2(cy + ry)} c ${n2(cx - rx * k)} ${n2(cy + ry)} ${n2(cx - rx)} ${n2(cy + ry * k)} ${n2(cx - rx)} ${n2(cy)} c ${n2(cx - rx)} ${n2(cy - ry * k)} ${n2(cx - rx * k)} ${n2(cy - ry)} ${n2(cx)} ${n2(cy - ry)} c ${n2(cx + rx * k)} ${n2(cy - ry)} ${n2(cx + rx)} ${n2(cy - ry * k)} ${n2(cx + rx)} ${n2(cy)} c ${paint(true)}`;
  } else if (type === 'Line') {
    const l = nums(d, 'L');
    if (l?.length !== 4) return false;
    const a: Pt = [l[0], l[1]], b: Pt = [l[2], l[3]];
    const le = d.lookup(N('LE'));
    const ends = le instanceof PDFArray ? le.asArray().map((e) => str(e) ?? 'None') : ['None', 'None'];
    body = `${path([a, b])} S`;
    if (/Arrow/.test(ends[0] ?? '')) body += ` ${arrowHead(a, b, w, /Closed/.test(ends[0]))}`;
    if (/Arrow/.test(ends[1] ?? '')) body += ` ${arrowHead(b, a, w, /Closed/.test(ends[1]))}`;
  } else if (type === 'PolyLine' || type === 'Polygon') {
    const v = pairs(nums(d, 'Vertices'));
    if (v.length < 2) return false;
    const be = d.lookup(N('BE'));
    const cloudy = type === 'Polygon' && be instanceof PDFDict && str(be.get(N('S'))) === 'C';
    body = cloudy ? `${cloudPath(v)} ${paint(false)}` : `${path(v)} ${type === 'Polygon' ? paint(true) : 'S'}`;
  } else if (type === 'Ink') {
    const list = d.lookup(N('InkList'));
    if (!(list instanceof PDFArray)) return false;
    const parts: string[] = [];
    for (let k = 0; k < list.size(); k++) {
      const st = list.lookup(k);
      const p = st instanceof PDFArray ? pairs(st.asArray().map((v) => (v instanceof PDFNumber ? v.asNumber() : NaN))) : [];
      if (p.length === 1) p.push([p[0][0] + 0.01, p[0][1]]);
      if (p.length) parts.push(`${path(p)} S`);
    }
    if (!parts.length) return false;
    body = parts.join(' ');
  } else if (type === 'Caret') {
    // the tip points up as the page is displayed (Rotate: the page's rotation when it was placed)
    const rot = d.lookup(N('Rotate')) instanceof PDFNumber ? (((d.lookup(N('Rotate')) as PDFNumber).asNumber() % 360) + 360) % 360 : 0;
    const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
    const tri: Pt[] = rot === 90 ? [[x2, y1], [x1, my], [x2, y2]] : rot === 180 ? [[x1, y2], [mx, y1], [x2, y2]] : rot === 270 ? [[x1, y1], [x2, my], [x1, y2]] : [[x1, y1], [mx, y2], [x2, y1]];
    body = `${path(tri)} h f`;
  } else {
    // text markup: four corners per run of text (top-left, top-right, bottom-left, bottom-right)
    const q = nums(d, 'QuadPoints');
    if (!q || q.length < 8) return false;
    multiply = type === 'Highlight';
    const parts: string[] = [];
    for (let i = 0; i + 7 < q.length; i += 8) {
      const tl: Pt = [q[i], q[i + 1]], tr: Pt = [q[i + 2], q[i + 3]], bl: Pt = [q[i + 4], q[i + 5]], br: Pt = [q[i + 6], q[i + 7]];
      if (type === 'Highlight') { parts.push(`${path([tl, tr, br, bl])} h f`); continue; }
      const hgt = Math.hypot(tl[0] - bl[0], tl[1] - bl[1]), lw = Math.max(0.6, hgt / 14);
      const at = (t: number, from: Pt, to: Pt): Pt => [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t];
      const up = type === 'StrikeOut' ? 0.45 : 0.08;
      const l = at(up, bl, tl), r = at(up, br, tr);
      if (type === 'Squiggly') {
        const len = Math.hypot(r[0] - l[0], r[1] - l[1]), k = Math.max(2, Math.round(len / 3));
        const top = at(0.18, bl, tl), dx = top[0] - at(0, bl, tl)[0], dy = top[1] - at(0, bl, tl)[1];
        parts.push(`${n2(lw)} w ${path(Array.from({ length: k + 1 }, (_, j) => { const p = at(j / k, bl, br); return (j % 2 ? [p[0] + dx, p[1] + dy] : p) as Pt; }))} S`);
      } else parts.push(`${n2(lw)} w ${path([l, r])} S`);
    }
    body = parts.join(' ');
  }
  const col = type === 'Caret' || multiply ? stroke ?? [1, 0.92, 0.23] : sc;
  const head = [`/GS0 gs ${n2(Math.max(0, w))} w 1 J 1 j`, dashArr ? `[${dashArr.map(n2).join(' ')}] 0 d` : '',
    col ? `${col.map(n2).join(' ')} RG` : '', type === 'Caret' || TEXT_MARKUP.includes(type) ? `${(col ?? [0, 0, 0]).map(n2).join(' ')} rg` : fill ? `${fill.map(n2).join(' ')} rg` : col ? `${col.map(n2).join(' ')} rg` : ''].filter(Boolean).join(' ');
  const ap = doc.context.register(doc.context.stream(`${head} ${body}`, {
    Type: 'XObject', Subtype: 'Form', BBox: [x1, y1, x2, y2],
    Resources: { ExtGState: { GS0: { Type: 'ExtGState', BM: multiply ? 'Multiply' : 'Normal', ca: opacity, CA: opacity } } },
  }));
  d.set(N('AP'), doc.context.obj({ N: ap }));
  return true;
}

/* ------------------------------------------------------------------ drawing as annotations */

export interface MarkShape {
  type: 'rectangle' | 'ellipse' | 'line' | 'arrow' | 'polyline' | 'polygon' | 'cloud' | 'ink' | 'caret';
  x?: number; y?: number; width?: number; height?: number;
  x1?: number; y1?: number; x2?: number; y2?: number;
  points?: Pt[]; strokes?: Pt[][];
  stroke?: string; fill?: string; strokeWidth?: number; opacity?: number; dash?: number[];
  text?: string;
}

/** Rectangles, ellipses, lines, arrows, polygons, clouds, freehand ink and insertion carets as annotations. Coordinates as displayed (top-left origin). */
export async function addShapeAnnotations(bytes: Uint8Array, o: { page: number; shapes: MarkShape[]; author?: string }): Promise<Uint8Array> {
  if (!o.shapes.length) throw new PdfToolError('No shapes to draw');
  const doc = await load(bytes);
  const page = doc.getPage(parsePages(o.page, doc.getPageCount())[0]);
  const f = pageFrame(page);
  const user = (p: Pt): Pt => { const u = f.toUser(p[0], p[1]); return [u.x, u.y]; };
  const need = (s: MarkShape, keys: (keyof MarkShape)[]) => { for (const k of keys) if (typeof s[k] !== 'number') throw new PdfToolError(`A ${s.type} needs ${keys.join(', ')}`); };
  for (const s of o.shapes) {
    const w = s.strokeWidth ?? 1.5;
    const dict: Record<string, any> = {
      Type: 'Annot', F: 4, Contents: txt(s.text ?? ''), T: txt(o.author ?? 'UstaPDF'), M: PDFString.of(pdfDate()), CreationDate: PDFString.of(pdfDate()), NM: txt(newId()),
      BS: s.dash?.length ? { W: w, S: 'D', D: s.dash } : { W: w },
    };
    if (s.stroke || !s.fill) dict.C = colorToArray(parseColor(s.stroke ?? '#e53935'));
    if (s.fill) dict.IC = colorToArray(parseColor(s.fill));
    if (s.opacity !== undefined && s.opacity < 1) dict.CA = Math.max(0.05, s.opacity);
    let pts: Pt[] = [];
    let pad = w / 2 + 0.5;
    if (s.type === 'rectangle' || s.type === 'ellipse' || s.type === 'caret' || (s.type === 'cloud' && !s.points?.length)) {
      need(s, ['x', 'y', 'width', 'height']);
      const [x1, y1, x2, y2] = f.rectToUser(s.x!, s.y!, s.width!, s.height!);
      pts = [[x1, y1], [x2, y1], [x2, y2], [x1, y2]];
      if (s.type === 'cloud') { dict.Subtype = 'Polygon'; dict.Vertices = pts.flat(); dict.BE = { S: 'C', I: 1 }; dict.IT = 'PolygonCloud'; pad = w + CLOUD_CHORD * 0.6; }
      else { dict.Subtype = s.type === 'rectangle' ? 'Square' : s.type === 'ellipse' ? 'Circle' : 'Caret'; pad = s.type === 'caret' ? 0 : w / 2; if (s.type === 'caret') { delete dict.BS; if (f.rotation) dict.Rotate = f.rotation; } }
    } else if (s.type === 'line' || s.type === 'arrow') {
      need(s, ['x1', 'y1', 'x2', 'y2']);
      pts = [user([s.x1!, s.y1!]), user([s.x2!, s.y2!])];
      dict.Subtype = 'Line'; dict.L = pts.flat(); dict.LE = ['None', s.type === 'arrow' ? 'OpenArrow' : 'None'];
      if (s.type === 'arrow') { dict.IT = 'LineArrow'; pad = w + Math.max(8, w * 4.5) * 0.5; }
    } else if (s.type === 'ink') {
      const strokes = (s.strokes ?? []).filter((st) => st.length).map((st) => st.map(user));
      if (!strokes.length) throw new PdfToolError('An ink drawing needs strokes: [[[x,y],[x,y],…], …]');
      dict.Subtype = 'Ink'; dict.InkList = strokes.map((st) => st.flat());
      pts = strokes.flat();
    } else {
      if (!s.points || s.points.length < 2) throw new PdfToolError(`A ${s.type} needs points: [[x,y],[x,y],…]`);
      pts = s.points.map(user);
      dict.Subtype = s.type === 'polyline' ? 'PolyLine' : 'Polygon'; dict.Vertices = pts.flat();
      if (s.type === 'cloud') { dict.BE = { S: 'C', I: 1 }; dict.IT = 'PolygonCloud'; pad = w + CLOUD_CHORD * 0.6; }
    }
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    dict.Rect = [Math.min(...xs) - pad, Math.min(...ys) - pad, Math.max(...xs) + pad, Math.max(...ys) + pad];
    const obj = doc.context.obj(dict) as PDFDict;
    setAppearance(doc, obj);
    page.node.addAnnot(doc.context.register(obj));
  }
  return save(doc);
}

/* ------------------------------------------------------------------ stamps as annotations */

const isPng = (b: Uint8Array) => b[0] === 0x89 && b[1] === 0x50;
const isJpg = (b: Uint8Array) => b[0] === 0xff && b[1] === 0xd8;

/** A stamp that stays an object of its own (it can be moved, resized and removed): a picture, or a rubber-stamp label. */
export async function addStampAnnotation(bytes: Uint8Array, fonts: FontProvider, o: {
  page: number; x: number; y: number; width?: number; height?: number; image?: Uint8Array;
  preset?: string; text?: string; subtext?: string; color?: string; opacity?: number; author?: string; note?: string;
}): Promise<Uint8Array> {
  const doc = await load(bytes);
  const page = doc.getPage(parsePages(o.page, doc.getPageCount())[0]);
  const f = pageFrame(page);
  let ref: PDFRef, nw: number, nh: number, name = 'Stamp';
  if (o.image) {
    if (!isPng(o.image) && !isJpg(o.image)) throw new PdfToolError('The stamp picture must be a PNG or JPEG');
    const img = isPng(o.image) ? await doc.embedPng(o.image) : await doc.embedJpg(o.image);
    ref = img.ref; nw = img.width; nh = img.height;
    if (!o.width && !o.height) { const k = Math.min(1, 160 / nw); nw *= k; nh *= k; }
  } else {
    const st = await stampAsPdf(fonts, o);
    const [ep] = await doc.embedPdf(st.bytes, [0]);
    ref = ep.ref; nw = st.width; nh = st.height; name = st.name;
  }
  const w = o.width ?? (o.height ? (o.height * nw) / nh : nw), h = o.height ?? (w * nh) / nw;
  const rect = f.rectToUser(o.x, o.y, w, h);
  // drawn upright as the page is displayed: the form is turned against the page's own rotation
  const a = (f.rotation * Math.PI) / 180, cos = Math.round(Math.cos(a)), sin = Math.round(Math.sin(a));
  const opacity = o.opacity ?? 1;
  const ap = doc.context.register(doc.context.stream(o.image ? `/GS0 gs q ${n2(w)} 0 0 ${n2(h)} 0 0 cm /X0 Do Q` : `/GS0 gs q ${n2(w / nw)} 0 0 ${n2(h / nh)} 0 0 cm /X0 Do Q`, {
    Type: 'XObject', Subtype: 'Form', BBox: [0, 0, w, h], Matrix: [cos, sin, -sin, cos, 0, 0],
    Resources: { XObject: { X0: ref }, ExtGState: { GS0: { Type: 'ExtGState', ca: opacity, CA: opacity } } },
  }));
  page.node.addAnnot(doc.context.register(doc.context.obj({
    Type: 'Annot', Subtype: 'Stamp', Rect: rect, Name: name, F: 4, Contents: txt(o.note ?? ''), T: txt(o.author ?? 'UstaPDF'),
    M: PDFString.of(pdfDate()), CreationDate: PDFString.of(pdfDate()), NM: txt(newId()), AP: { N: ap },
  })));
  await doc.flush();
  return save(doc);
}

/* ------------------------------------------------------------------ changing one */

function annotAt(doc: PDFDocument, page: PDFPage, index: number): { arr: PDFArray; dict: PDFDict; ref: PDFRef; type: string } {
  const arr = annotsOf(page);
  const dict = arr && index >= 0 && index < arr.size() ? arr.lookup(index) : undefined;
  if (!arr || !(dict instanceof PDFDict)) throw new PdfToolError(`No annotation #${index} on that page`, { next: 'list_annotations shows the index of each' });
  const raw = arr.get(index);
  let ref: PDFRef;
  if (raw instanceof PDFRef) ref = raw; else { ref = doc.context.register(dict); arr.set(index, ref); }
  return { arr, dict, ref, type: str(dict.get(N('Subtype'))) ?? '' };
}

/** Move, resize, recolour or reword one annotation (index from list_annotations). Coordinates as displayed. */
export async function editAnnotation(bytes: Uint8Array, o: {
  page: number; index: number; x?: number; y?: number; width?: number; height?: number; dx?: number; dy?: number;
  text?: string; color?: string; fill?: string; strokeWidth?: number; opacity?: number; author?: string;
}): Promise<{ bytes: Uint8Array; type: string }> {
  const doc = await load(bytes);
  const page = doc.getPage(parsePages(o.page, doc.getPageCount())[0]);
  const f = pageFrame(page);
  const { dict: d, type } = annotAt(doc, page, o.index);
  if (type === 'Widget' || type === 'Popup') throw new PdfToolError(type === 'Widget' ? 'That is a form field: use the form tools to change it' : 'That is the pop-up window of a comment, not a comment');
  const ours = (str(d.lookup(N('NM'))) ?? '').startsWith('ustapdf-');
  let redraw = false;
  const moving = [o.x, o.y, o.width, o.height, o.dx, o.dy].some((v) => v !== undefined);
  if (moving) {
    const r = nums(d, 'Rect');
    if (!r || r.length !== 4) throw new PdfToolError('That annotation has no area to move');
    const [ox1, oy1, ox2, oy2] = [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])];
    const a = f.toVisual(ox1, oy1), b = f.toVisual(ox2, oy2);
    const cur = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) };
    const next = { x: (o.x ?? cur.x) + (o.dx ?? 0), y: (o.y ?? cur.y) + (o.dy ?? 0), width: o.width ?? cur.width, height: o.height ?? cur.height };
    if (next.width <= 0 || next.height <= 0) throw new PdfToolError('Width and height must be positive');
    const [nx1, ny1, nx2, ny2] = f.rectToUser(next.x, next.y, next.width, next.height);
    const sx = ox2 - ox1 > 0.001 ? (nx2 - nx1) / (ox2 - ox1) : 1, sy = oy2 - oy1 > 0.001 ? (ny2 - ny1) / (oy2 - oy1) : 1;
    const map = (v: number[]) => v.map((n, i) => (i % 2 === 0 ? nx1 + (n - ox1) * sx : ny1 + (n - oy1) * sy));
    d.set(N('Rect'), doc.context.obj([nx1, ny1, nx2, ny2]));
    for (const key of ['L', 'Vertices', 'QuadPoints', 'CL']) { const v = nums(d, key); if (v) d.set(N(key), doc.context.obj(map(v))); }
    const ink = d.lookup(N('InkList'));
    if (ink instanceof PDFArray) d.set(N('InkList'), doc.context.obj(Array.from({ length: ink.size() }, (_, k) => { const st = ink.lookup(k); return st instanceof PDFArray ? map(st.asArray().map((v) => (v instanceof PDFNumber ? v.asNumber() : 0))) : []; })));
    // a pop-up window follows its comment
    const pop = d.lookup(N('Popup'));
    const pr = pop instanceof PDFDict ? nums(pop, 'Rect') : undefined;
    if (pop instanceof PDFDict && pr?.length === 4) pop.set(N('Rect'), doc.context.obj([pr[0] + nx1 - ox1, pr[1] + ny1 - oy1, pr[2] + nx1 - ox1, pr[3] + ny1 - oy1]));
    // stretched strokes look wrong: redraw when the size changed (a move alone keeps the appearance, which follows the area)
    if (Math.abs(sx - 1) > 0.001 || Math.abs(sy - 1) > 0.001) redraw = true;
  }
  if (o.text !== undefined) {
    d.set(N('Contents'), txt(o.text));
    d.delete(N('RC'));
    if (type === 'FreeText') d.delete(N('AP')); // readers draw the box again from its text
  }
  if (o.color !== undefined) {
    const c = colorToArray(parseColor(o.color));
    if (type === 'FreeText') {
      const da = str(d.lookup(N('DA'))) ?? '/Helv 12 Tf 0 g';
      d.set(N('DA'), PDFString.of(`${da.replace(/[\d.]+\s+[\d.]+\s+[\d.]+\s+rg|[\d.]+\s+g\b/g, '').trim()} ${c.map(n2).join(' ')} rg`));
      d.delete(N('AP'));
    } else d.set(N('C'), doc.context.obj(c));
    redraw = true;
  }
  if (o.fill !== undefined) { if (o.fill === '' || o.fill === 'none') d.delete(N('IC')); else d.set(N('IC'), doc.context.obj(colorToArray(parseColor(o.fill)))); redraw = true; }
  if (o.strokeWidth !== undefined) {
    const bs = d.lookup(N('BS'));
    if (bs instanceof PDFDict) bs.set(N('W'), PDFNumber.of(o.strokeWidth)); else d.set(N('BS'), doc.context.obj({ W: o.strokeWidth }));
    redraw = true;
  }
  if (o.opacity !== undefined) { d.set(N('CA'), PDFNumber.of(Math.min(1, Math.max(0.05, o.opacity)))); redraw = true; }
  if (o.author !== undefined) d.set(N('T'), txt(o.author));
  if (redraw && (ours || !d.has(N('AP')) || o.color !== undefined || o.fill !== undefined || o.strokeWidth !== undefined || o.opacity !== undefined || DRAWN.includes(type))) setAppearance(doc, d);
  d.set(N('M'), PDFString.of(pdfDate()));
  return { bytes: await save(doc), type };
}

export const REVIEW_STATES = ['Accepted', 'Rejected', 'Cancelled', 'Completed', 'None'] as const;

/** A reply under a comment, or its review status (accepted, rejected, cancelled, completed). */
export async function replyToAnnotation(bytes: Uint8Array, o: { page: number; index: number; text?: string; state?: typeof REVIEW_STATES[number]; author?: string }): Promise<Uint8Array> {
  if (!o.text?.trim() && !o.state) throw new PdfToolError('Give the reply text, or a state');
  const doc = await load(bytes);
  const page = doc.getPage(parsePages(o.page, doc.getPageCount())[0]);
  const { dict: parent, ref, type } = annotAt(doc, page, o.index);
  if (type === 'Widget' || type === 'Popup' || type === 'Link') throw new PdfToolError('Only comments can be answered');
  if (!str(parent.lookup(N('NM')))) parent.set(N('NM'), txt(newId()));
  const r = nums(parent, 'Rect') ?? [0, 0, 20, 20];
  const author = o.author ?? 'UstaPDF';
  const base = { Type: 'Annot', Subtype: 'Text', Rect: [r[0], r[3] - 20, r[0] + 20, r[3]], IRT: ref, T: txt(author), M: PDFString.of(pdfDate()), CreationDate: PDFString.of(pdfDate()), Name: 'Comment' };
  if (o.text?.trim()) page.node.addAnnot(doc.context.register(doc.context.obj({ ...base, RT: 'R', Contents: txt(o.text.trim()), NM: txt(newId()), F: 28 })));
  // the status is itself a hidden reply: that is how readers exchange it
  if (o.state) page.node.addAnnot(doc.context.register(doc.context.obj({ ...base, RT: 'R', Contents: txt(`${o.state} set by ${author}`), State: txt(o.state), StateModel: txt('Review'), NM: txt(newId()), F: 30 })));
  return save(doc);
}

/* ------------------------------------------------------------------ comments out and in */

export interface CommentRow { page: number; index: number; type: string; author?: string; modified?: string; contents?: string; replyTo?: number; state?: string }

/** The comments as a readable summary (text, Markdown) or a table (CSV): replies under their comment, the last status beside it. */
export function commentSummary(rows: CommentRow[], format: 'text' | 'md' | 'csv', name: string): string {
  const list = rows.filter((r) => !['Widget', 'Popup', 'Link'].includes(r.type));
  const when = (r: CommentRow) => (r.modified ? r.modified.slice(0, 16).replace('T', ' ') : '');
  const kids = (r: CommentRow) => list.filter((x) => x.page === r.page && x.replyTo === r.index);
  const status = (r: CommentRow) => kids(r).filter((k) => k.state).sort((a, b) => (a.modified ?? '').localeCompare(b.modified ?? '')).pop();
  const tops = list.filter((r) => r.replyTo === undefined);
  if (format === 'csv') {
    const q = (s: unknown) => `"${String(s ?? '').replace(/"/g, '""')}"`;
    const line = (r: CommentRow, parent?: CommentRow) => [r.page, parent ? 'Reply' : r.type, r.author, when(r), parent ? '' : status(r)?.state ?? '', r.contents, parent ? `${parent.type} #${parent.index}` : ''].map(q).join(',');
    return `\ufeff${['page,type,author,date,status,text,reply to', ...tops.flatMap((r) => [line(r), ...kids(r).filter((k) => !k.state).map((k) => line(k, r))])].join('\r\n')}\r\n`;
  }
  const out: string[] = [format === 'md' ? `# Comments: ${name}` : `Comments: ${name}`, '', `${tops.length} comment(s)`, ''];
  let page = 0;
  for (const r of tops) {
    if (r.page !== page) { page = r.page; out.push(format === 'md' ? `## Page ${page}` : `Page ${page}`, ''); }
    const st = status(r);
    out.push(`${format === 'md' ? '- **' : '- ['}${r.type}${format === 'md' ? '**' : ']'} ${[r.author, when(r)].filter(Boolean).join(', ')}${st ? ` (${st.state}${st.author ? `, ${st.author}` : ''})` : ''}${r.contents ? `: ${r.contents.replace(/\s*\n\s*/g, ' ')}` : ''}`);
    for (const k of kids(r).filter((x) => !x.state)) out.push(`    ${format === 'md' ? '- ' : '> '}${[k.author, when(k)].filter(Boolean).join(', ')}: ${(k.contents ?? '').replace(/\s*\n\s*/g, ' ')}`);
  }
  return `${out.join('\n')}\n`;
}

const XFDF_NAMES: Record<string, string> = { Text: 'text', Highlight: 'highlight', Underline: 'underline', StrikeOut: 'strikeout', Squiggly: 'squiggly', Square: 'square', Circle: 'circle', Line: 'line', PolyLine: 'polyline', Polygon: 'polygon', Ink: 'ink', FreeText: 'freetext', Stamp: 'stamp', Caret: 'caret' };
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
const list = (v: number[]) => v.map(n2).join(',');
const pairList = (v: number[]) => { const out: string[] = []; for (let i = 0; i + 1 < v.length; i += 2) out.push(`${n2(v[i])},${n2(v[i + 1])}`); return out.join(';'); };

/** The comments of a document as XFDF: the exchange format Acrobat and other PDF programs read. */
export async function exportXfdf(bytes: Uint8Array, o: { pages?: string; fileName?: string } = {}): Promise<{ xfdf: string; count: number }> {
  const doc = await loadToRead(bytes);
  const out: string[] = [];
  for (const i of [...new Set(parsePages(o.pages, doc.getPageCount()))].sort((a, b) => a - b)) {
    const arr = annotsOf(doc.getPage(i));
    if (!arr) continue;
    for (let k = 0; k < arr.size(); k++) {
      const d = arr.lookup(k);
      if (!(d instanceof PDFDict)) continue;
      const tag = XFDF_NAMES[str(d.get(N('Subtype'))) ?? ''];
      const rect = nums(d, 'Rect');
      if (!tag || !rect) continue;
      const at: Record<string, string | undefined> = { page: String(i), rect: list(rect), color: hex(nums(d, 'C')), name: str(d.lookup(N('NM'))), title: str(d.lookup(N('T'))), subject: str(d.lookup(N('Subj'))), date: str(d.lookup(N('M'))), creationdate: str(d.lookup(N('CreationDate'))) };
      const flags = d.lookup(N('F')) instanceof PDFNumber ? (d.lookup(N('F')) as PDFNumber).asNumber() : 0;
      const fl = [flags & 2 ? 'hidden' : '', flags & 4 ? 'print' : '', flags & 8 ? 'nozoom' : '', flags & 16 ? 'norotate' : ''].filter(Boolean).join(',');
      if (fl) at.flags = fl;
      if (d.lookup(N('CA')) instanceof PDFNumber) at.opacity = n2((d.lookup(N('CA')) as PDFNumber).asNumber());
      const bs = d.lookup(N('BS'));
      if (bs instanceof PDFDict) {
        if (bs.lookup(N('W')) instanceof PDFNumber) at.width = n2((bs.lookup(N('W')) as PDFNumber).asNumber());
        if (str(bs.get(N('S'))) === 'D') { at.style = 'dash'; at.dashes = list(nums(bs, 'D') ?? [3, 3]); }
      }
      at['interior-color'] = hex(nums(d, 'IC'));
      const q = nums(d, 'QuadPoints');
      if (q) at.coords = list(q);
      const l = nums(d, 'L');
      if (l?.length === 4) { at.start = `${n2(l[0])},${n2(l[1])}`; at.end = `${n2(l[2])},${n2(l[3])}`; }
      const le = d.lookup(N('LE'));
      if (le instanceof PDFArray) { at.head = str(le.get(0)); at.tail = str(le.get(1)); }
      if (tag === 'text' || tag === 'stamp') at.icon = str(d.get(N('Name')));
      at.intent = str(d.get(N('IT')));
      const be = d.lookup(N('BE'));
      if (be instanceof PDFDict && str(be.get(N('S'))) === 'C') { at.style = 'cloudy'; at.intensity = '1'; }
      const irt = d.lookup(N('IRT'));
      if (irt instanceof PDFDict) { at.inreplyto = str(irt.lookup(N('NM'))); at.replyType = 'reply'; }
      at.state = str(d.lookup(N('State'))); at.statemodel = str(d.lookup(N('StateModel')));
      const kids: string[] = [];
      const contents = str(d.lookup(N('Contents')));
      if (contents) kids.push(`<contents>${esc(contents)}</contents>`);
      const v = nums(d, 'Vertices');
      if (v) kids.push(`<vertices>${pairList(v)}</vertices>`);
      const ink = d.lookup(N('InkList'));
      if (ink instanceof PDFArray) kids.push(`<inklist>${Array.from({ length: ink.size() }, (_, j) => { const st = ink.lookup(j); return st instanceof PDFArray ? `<gesture>${pairList(st.asArray().map((x) => (x instanceof PDFNumber ? x.asNumber() : 0)))}</gesture>` : ''; }).join('')}</inklist>`);
      const da = str(d.lookup(N('DA')));
      if (tag === 'freetext' && da) kids.push(`<defaultappearance>${esc(da)}</defaultappearance>`);
      const attrs = Object.entries(at).filter(([, val]) => val !== undefined && val !== '').map(([key, val]) => `${key}="${esc(val!)}"`).join(' ');
      out.push(kids.length ? `<${tag} ${attrs}>${kids.join('')}</${tag}>` : `<${tag} ${attrs}/>`);
    }
  }
  const xfdf = `<?xml version="1.0" encoding="UTF-8"?>\n<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve">\n<annots>\n${out.join('\n')}\n</annots>\n${o.fileName ? `<f href="${esc(o.fileName)}"/>\n` : ''}</xfdf>\n`;
  return { xfdf, count: out.length };
}

export interface XNode { tag: string; at: Record<string, string>; kids: XNode[]; text: string }
const unesc = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&amp;/g, '&');
/** A small XML reader: elements, attributes, text and CDATA: enough for XFDF. */
export function parseXml(src: string): XNode {
  const root: XNode = { tag: '', at: {}, kids: [], text: '' };
  const stack = [root];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<\/([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[2]) { if (stack.length > 1) stack.pop(); }
    else if (m[3]) {
      const node: XNode = { tag: m[3].replace(/^.*:/, '').toLowerCase(), at: {}, kids: [], text: '' };
      for (const a of m[4].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) node.at[a[1].toLowerCase()] = unesc(a[2] ?? a[3] ?? '');
      top.kids.push(node);
      if (!m[5]) stack.push(node);
    } else if (m[6]) top.text += unesc(m[6]);
  }
  return root;
}
export const findNode = (n: XNode, tag: string): XNode | undefined => { for (const k of n.kids) { if (k.tag === tag) return k; const d = findNode(k, tag); if (d) return d; } return undefined; };
export const plainText = (n: XNode): string => n.text + n.kids.map(plainText).join('');

/** Bring in the comments of an XFDF file. Ones already in the document (same name) are skipped. */
export async function importXfdf(bytes: Uint8Array, xfdf: string): Promise<{ bytes: Uint8Array; added: number; skipped: number; unknown: Record<string, number> }> {
  const annots = findNode(parseXml(xfdf), 'annots');
  if (!annots) throw new PdfToolError('That is not an XFDF file with comments (no <annots> part)');
  const doc = await load(bytes);
  const byName = new Map<string, PDFRef>();
  for (const page of doc.getPages()) {
    const arr = annotsOf(page);
    for (let k = 0; arr && k < arr.size(); k++) { const d = arr.lookup(k), raw = arr.get(k); const nm = d instanceof PDFDict ? str(d.lookup(N('NM'))) : undefined; if (nm && raw instanceof PDFRef) byName.set(nm, raw); }
  }
  const TYPES = Object.fromEntries(Object.entries(XFDF_NAMES).map(([k, v]) => [v, k]));
  const numList = (s: string | undefined) => (s ?? '').split(/[,;\s]+/).filter(Boolean).map(Number).filter((v) => Number.isFinite(v));
  let added = 0, skipped = 0;
  const unknown: Record<string, number> = {};
  const waiting: { d: PDFDict; parent: string }[] = [];
  for (const el of annots.kids) {
    const type = TYPES[el.tag];
    const pageNo = Number(el.at.page), rect = numList(el.at.rect);
    if (!type) { unknown[el.tag] = (unknown[el.tag] ?? 0) + 1; continue; }
    if (!Number.isInteger(pageNo) || pageNo < 0 || pageNo >= doc.getPageCount() || rect.length !== 4) { skipped++; continue; }
    if (el.at.name && byName.has(el.at.name)) { skipped++; continue; }
    const kid = (tag: string) => el.kids.find((k) => k.tag === tag);
    const contents = kid('contents') ? plainText(kid('contents')!) : kid('contents-richtext') ? plainText(kid('contents-richtext')!).trim() : '';
    const flags = (el.at.flags ?? 'print').split(',').reduce((n, fl) => n | ({ hidden: 2, print: 4, nozoom: 8, norotate: 16 }[fl.trim()] ?? 0), 0);
    const dict: Record<string, any> = { Type: 'Annot', Subtype: type, Rect: rect, F: flags, Contents: txt(contents), NM: txt(el.at.name || newId()), M: PDFString.of(el.at.date || pdfDate()) };
    if (el.at.title) dict.T = txt(el.at.title);
    if (el.at.subject) dict.Subj = txt(el.at.subject);
    if (el.at.creationdate) dict.CreationDate = PDFString.of(el.at.creationdate);
    if (el.at.color) dict.C = colorToArray(parseColor(el.at.color));
    if (el.at['interior-color']) dict.IC = colorToArray(parseColor(el.at['interior-color']));
    if (el.at.opacity && Number(el.at.opacity) < 1) dict.CA = Number(el.at.opacity);
    if (el.at.width || el.at.style === 'dash') dict.BS = { W: Number(el.at.width ?? 1) || 1, ...(el.at.style === 'dash' ? { S: 'D', D: numList(el.at.dashes).length ? numList(el.at.dashes) : [3, 3] } : {}) };
    if (el.at.style === 'cloudy') dict.BE = { S: 'C', I: Number(el.at.intensity) || 1 };
    if (el.at.coords) dict.QuadPoints = numList(el.at.coords);
    if (el.at.start && el.at.end) { dict.L = [...numList(el.at.start), ...numList(el.at.end)]; dict.LE = [el.at.head || 'None', el.at.tail || 'None']; }
    if (el.at.icon) dict.Name = el.at.icon;
    if (el.at.intent) dict.IT = el.at.intent;
    if (el.at.state) { dict.State = txt(el.at.state); dict.StateModel = txt(el.at.statemodel || 'Review'); }
    if (kid('vertices')) dict.Vertices = numList(plainText(kid('vertices')!));
    if (kid('inklist')) dict.InkList = kid('inklist')!.kids.filter((g) => g.tag === 'gesture').map((g) => numList(plainText(g)));
    if (type === 'FreeText') dict.DA = PDFString.of(kid('defaultappearance') ? plainText(kid('defaultappearance')!) : '/Helv 12 Tf 0 g');
    const d = doc.context.obj(dict) as PDFDict;
    setAppearance(doc, d);
    const ref = doc.context.register(d);
    doc.getPage(pageNo).node.addAnnot(ref);
    if (el.at.name) byName.set(el.at.name, ref);
    if (el.at.inreplyto) waiting.push({ d, parent: el.at.inreplyto });
    added++;
  }
  for (const w of waiting) { const p = byName.get(w.parent); if (p) { w.d.set(N('IRT'), p); w.d.set(N('RT'), N('R')); } }
  return { bytes: await save(doc), added, skipped, unknown };
}

export { isoDate, round };
export type { Rect };
