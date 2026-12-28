import {
  PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFPage, PDFRef, PDFStream, PDFString,
  pushGraphicsState, popGraphicsState, concatTransformationMatrix, drawObject, rgb,
} from '@cantoo/pdf-lib';
import type { FontProvider } from '../fonts.js';
import { drawTextBlock } from './content.js';
import { colorToArray, pageFrame, parseColor, parsePages, PdfToolError, round, uniqueSorted } from '../util.js';
import { load, pruneOrphanFields, save, loadToRead } from './common.js';

export interface Rect { x: number; y: number; width: number; height: number }

const pdfDate = (d = new Date()) => {
  const p = (n: number) => String(n).padStart(2, '0');
  return `D:${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
};

/** A PDF date (D:YYYYMMDDHHmmSS+HH'mm') as ISO 8601; undefined when it is not one. */
export function isoDate(s: string | undefined): string | undefined {
  const m = /^(?:D:)?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?\s*(Z|[+-]\d{2}(?:'?\d{2})?)?/.exec(s?.trim() ?? '');
  if (!m) return undefined;
  const z = !m[7] || m[7] === 'Z' ? 'Z' : `${m[7].slice(0, 3)}:${m[7].replace(/'/g, '').slice(3, 5) || '00'}`;
  const d = new Date(`${m[1]}-${m[2] ?? '01'}-${m[3] ?? '01'}T${m[4] ?? '00'}:${m[5] ?? '00'}:${m[6] ?? '00'}${z}`);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function text(s: string) {
  return PDFHexString.fromText(s);
}

function decode(obj: unknown): string | undefined {
  if (obj instanceof PDFString || obj instanceof PDFHexString) return obj.decodeText();
  if (obj instanceof PDFName) return obj.decodeText();
  return undefined;
}

function addAnnot(page: PDFPage, doc: PDFDocument, dict: Record<string, any>): PDFRef {
  const ref = doc.context.register(doc.context.obj(dict));
  page.node.addAnnot(ref);
  return ref;
}

/** Highlight / underline / strike-out / squiggly markup over visual rects (e.g. from search_text). */
export async function addTextMarkup(bytes: Uint8Array, o: {
  page: number; rects: Rect[]; kind?: 'Highlight' | 'Underline' | 'StrikeOut' | 'Squiggly';
  color?: string; opacity?: number; note?: string; author?: string;
}): Promise<Uint8Array> {
  if (!o.rects.length) throw new PdfToolError('No rectangles to mark');
  const doc = await load(bytes);
  const page = doc.getPage(parsePages(o.page, doc.getPageCount())[0]);
  const f = pageFrame(page);
  const kind = o.kind ?? 'Highlight';
  const color = parseColor(o.color ?? (kind === 'Highlight' ? '#ffeb3b' : '#e53935'));
  const opacity = o.opacity ?? (kind === 'Highlight' ? 0.45 : 1);
  const quads: number[] = [];
  let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
  const ops: string[] = [];
  const [r, g, b] = colorToArray(color);
  for (const rc of o.rects) {
    const [x1, y1, x2, y2] = f.rectToUser(rc.x, rc.y, rc.width, rc.height);
    // QuadPoints: TL, TR, BL, BR in visual reading order
    const tl = f.toUser(rc.x, rc.y), tr = f.toUser(rc.x + rc.width, rc.y);
    const bl = f.toUser(rc.x, rc.y + rc.height), br = f.toUser(rc.x + rc.width, rc.y + rc.height);
    quads.push(tl.x, tl.y, tr.x, tr.y, bl.x, bl.y, br.x, br.y);
    minX = Math.min(minX, x1); minY = Math.min(minY, y1); maxX = Math.max(maxX, x2); maxY = Math.max(maxY, y2);
    if (kind === 'Highlight') ops.push(`${x1} ${y1} ${x2 - x1} ${y2 - y1} re f`);
    else {
      const lw = Math.max(0.6, (rc.height) / 14);
      const at = (t: number) => { // point along the bottom (t=0) .. top (t=1) of the rect, left & right
        const l = f.toUser(rc.x, rc.y + rc.height * (1 - t)); const rr = f.toUser(rc.x + rc.width, rc.y + rc.height * (1 - t));
        return [l, rr];
      };
      const [l, rr] = kind === 'StrikeOut' ? at(0.45) : at(0.08);
      if (kind === 'Squiggly') {
        const n = Math.max(2, Math.round(rc.width / 3));
        const pts = Array.from({ length: n + 1 }, (_, k) => {
          const p = f.toUser(rc.x + (rc.width * k) / n, rc.y + rc.height - (k % 2 ? rc.height * 0.1 : 0));
          return `${p.x} ${p.y} ${k ? 'l' : 'm'}`;
        });
        ops.push(`${lw} w ${pts.join(' ')} S`);
      } else ops.push(`${lw} w ${l.x} ${l.y} m ${rr.x} ${rr.y} l S`);
    }
  }
  const bbox = [minX - 2, minY - 2, maxX + 2, maxY + 2];
  const content = kind === 'Highlight'
    ? `/GS0 gs ${r} ${g} ${b} rg ${ops.join(' ')}`
    : `/GS0 gs ${r} ${g} ${b} RG ${ops.join(' ')}`;
  const ap = doc.context.register(doc.context.stream(content, {
    Type: 'XObject', Subtype: 'Form', BBox: bbox,
    Resources: { ExtGState: { GS0: { Type: 'ExtGState', BM: kind === 'Highlight' ? 'Multiply' : 'Normal', ca: opacity, CA: opacity } } },
  }));
  addAnnot(page, doc, {
    Type: 'Annot', Subtype: kind, Rect: bbox, QuadPoints: quads, C: colorToArray(color), CA: opacity, F: 4,
    Contents: text(o.note ?? ''), T: text(o.author ?? 'UstaPDF'), M: PDFString.of(pdfDate()), NM: text(`ustapdf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
    AP: { N: ap },
  });
  return save(doc);
}

/** Every comment has a name, so that importing the same comments again knows them. */
const newId = () => `ustapdf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

/** Sticky-note comment at a visual point. */
export async function addNote(bytes: Uint8Array, o: { page: number; x: number; y: number; text: string; author?: string; color?: string; icon?: string; open?: boolean }): Promise<Uint8Array> {
  const doc = await load(bytes);
  const page = doc.getPage(parsePages(o.page, doc.getPageCount())[0]);
  const f = pageFrame(page);
  const [x1, y1, x2, y2] = f.rectToUser(o.x, o.y, 20, 20);
  addAnnot(page, doc, {
    Type: 'Annot', Subtype: 'Text', Rect: [x1, y1, x2, y2], Contents: text(o.text), T: text(o.author ?? 'UstaPDF'),
    Name: o.icon ?? 'Comment', NM: text(newId()), C: colorToArray(parseColor(o.color ?? '#ffd54f')), Open: o.open ?? false, F: 4, M: PDFString.of(pdfDate()),
  });
  return save(doc);
}

/** Free-text (typewriter) annotation, editable in any PDF reader. */
export async function addFreeTextAnnotation(bytes: Uint8Array, o: Rect & { page: number; text: string; size?: number; color?: string; border?: string; background?: string; author?: string }): Promise<Uint8Array> {
  const doc = await load(bytes);
  const page = doc.getPage(parsePages(o.page, doc.getPageCount())[0]);
  const f = pageFrame(page);
  const rect = f.rectToUser(o.x, o.y, o.width, o.height);
  const [r, g, b] = colorToArray(parseColor(o.color ?? '#000000'));
  const dict: Record<string, any> = {
    Type: 'Annot', Subtype: 'FreeText', NM: text(newId()), Rect: rect, Contents: text(o.text), T: text(o.author ?? 'UstaPDF'), F: 4, M: PDFString.of(pdfDate()),
    DA: PDFString.of(`/Helv ${o.size ?? 12} Tf ${r} ${g} ${b} rg`), Rotate: f.rotation,
  };
  if (o.border) dict.C = colorToArray(parseColor(o.border));
  if (o.background) dict.IC = colorToArray(parseColor(o.background));
  dict.BS = { W: o.border ? 1 : 0 };
  addAnnot(page, doc, dict);
  return save(doc);
}

/** Clickable link to a URL or to a page of this document. */
export async function addLink(bytes: Uint8Array, o: Rect & { page: number; url?: string; toPage?: number }): Promise<Uint8Array> {
  if (!o.url && !o.toPage) throw new PdfToolError('A link needs url or toPage');
  const doc = await load(bytes);
  const page = doc.getPage(parsePages(o.page, doc.getPageCount())[0]);
  const f = pageFrame(page);
  const dict: Record<string, any> = { Type: 'Annot', Subtype: 'Link', Rect: f.rectToUser(o.x, o.y, o.width, o.height), Border: [0, 0, 0], F: 4 };
  if (o.url) dict.A = { Type: 'Action', S: 'URI', URI: PDFString.of(o.url) };
  else {
    const target = doc.getPage(parsePages(o.toPage, doc.getPageCount())[0]);
    dict.Dest = doc.context.obj([target.ref, 'Fit']);
  }
  addAnnot(page, doc, dict);
  return save(doc);
}

export interface AnnotationInfo {
  page: number;
  index: number;
  type: string;
  rect: Rect;
  contents?: string;
  author?: string;
  /** when it was last changed (ISO 8601), when the file says so */
  modified?: string;
  url?: string;
  fieldName?: string;
  /** its name in the file (NM): what replies and XFDF refer to */
  id?: string;
  /** colour as #rrggbb */
  color?: string;
  /** the index (same page) of the comment this one answers */
  replyTo?: number;
  /** review status this reply sets on its comment: Accepted, Rejected, Cancelled, Completed, None */
  state?: string;
  /** it has an interior colour (a filled shape) */
  filled?: boolean;
}

function annotsOf(page: PDFPage): PDFArray | undefined {
  return page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
}

function hexColor(c: unknown): string | undefined {
  if (!(c instanceof PDFArray)) return undefined;
  const v = c.asArray().map((n) => (n instanceof PDFNumber ? n.asNumber() : 0));
  const rgb3 = v.length === 3 ? v : v.length === 1 ? [v[0], v[0], v[0]] : undefined;
  return rgb3 && `#${rgb3.map((n) => Math.round(Math.min(1, Math.max(0, n)) * 255).toString(16).padStart(2, '0')).join('')}`;
}

/** Where in the page's list the comment stands that this one answers (IRT). */
function replyIndex(arr: PDFArray, d: PDFDict): number | undefined {
  const irt = d.get(PDFName.of('IRT'));
  if (!irt) return undefined;
  for (let k = 0; k < arr.size(); k++) if (arr.get(k) === irt || arr.lookup(k) === irt) return k;
  return undefined;
}

export async function listAnnotations(bytes: Uint8Array, pages?: string): Promise<AnnotationInfo[]> {
  const doc = await loadToRead(bytes);
  const out: AnnotationInfo[] = [];
  for (const i of uniqueSorted(parsePages(pages, doc.getPageCount()))) {
    const page = doc.getPage(i);
    const f = pageFrame(page);
    const arr = annotsOf(page);
    if (!arr) continue;
    for (let k = 0; k < arr.size(); k++) {
      const d = arr.lookup(k);
      if (!(d instanceof PDFDict)) continue;
      const rectArr = d.lookupMaybe(PDFName.of('Rect'), PDFArray);
      let rect: Rect = { x: 0, y: 0, width: 0, height: 0 };
      if (rectArr) {
        const [x1, y1, x2, y2] = rectArr.asArray().map((n) => (n instanceof PDFNumber ? n.asNumber() : 0));
        const a = f.toVisual(x1, y1), b = f.toVisual(x2, y2);
        rect = { x: round(Math.min(a.x, b.x)), y: round(Math.min(a.y, b.y)), width: round(Math.abs(b.x - a.x)), height: round(Math.abs(b.y - a.y)) };
      }
      const action = d.lookupMaybe(PDFName.of('A'), PDFDict);
      out.push({
        page: i + 1,
        index: k,
        type: decode(d.get(PDFName.of('Subtype'))) ?? 'Unknown',
        rect,
        contents: decode(d.lookup(PDFName.of('Contents'))) || undefined,
        author: decode(d.lookup(PDFName.of('T'))) || undefined,
        modified: isoDate(decode(d.lookup(PDFName.of('M'))) ?? decode(d.lookup(PDFName.of('CreationDate')))),
        url: action ? decode(action.lookup(PDFName.of('URI'))) : undefined,
        id: decode(d.lookup(PDFName.of('NM'))) || undefined,
        color: hexColor(d.lookup(PDFName.of('C'))),
        replyTo: replyIndex(arr, d),
        state: decode(d.lookup(PDFName.of('State'))) || undefined,
        filled: d.lookup(PDFName.of('IC')) instanceof PDFArray ? true : undefined,
      });
    }
  }
  return out;
}

/** Remove annotations by page and optional type filter / indices (from list_annotations). Form widgets are kept unless includeWidgets. */
export async function removeAnnotations(bytes: Uint8Array, o: { pages?: string; types?: string[]; indices?: number[]; includeWidgets?: boolean }): Promise<{ bytes: Uint8Array; removed: number }> {
  const doc = await load(bytes);
  let removed = 0;
  const types = o.types?.map((t) => t.toLowerCase());
  for (const i of uniqueSorted(parsePages(o.pages, doc.getPageCount()))) {
    const page = doc.getPage(i);
    const arr = annotsOf(page);
    if (!arr) continue;
    const gone = new Set<number>();
    for (let k = 0; k < arr.size(); k++) {
      const d = arr.lookup(k);
      if (!(d instanceof PDFDict)) continue;
      const t = (decode(d.get(PDFName.of('Subtype'))) ?? '').toLowerCase();
      if (t === 'widget' && !o.includeWidgets) continue;
      if (types && !types.includes(t)) continue;
      if (o.indices && !o.indices.includes(k)) continue;
      gone.add(k);
    }
    // what hangs on a removed comment goes with it: its replies, its status and its pop-up window
    for (let grew = true; grew;) {
      grew = false;
      for (let k = 0; k < arr.size(); k++) {
        const d = arr.lookup(k);
        if (gone.has(k) || !(d instanceof PDFDict)) continue;
        const up = replyIndex(arr, d);
        const parent = d.get(PDFName.of('Parent'));
        const owner = decode(d.get(PDFName.of('Subtype'))) === 'Popup' && parent ? Array.from({ length: arr.size() }, (_, j) => j).find((j) => arr.get(j) === parent) : undefined;
        if ((up !== undefined && gone.has(up)) || (owner !== undefined && gone.has(owner))) { gone.add(k); grew = true; }
      }
    }
    removed += [...gone].filter((k) => { const d = arr.lookup(k); return !(d instanceof PDFDict && (d.has(PDFName.of('IRT')) || decode(d.get(PDFName.of('Subtype'))) === 'Popup')) || (o.indices?.includes(k) ?? false); }).length;
    for (const k of [...gone].sort((a, b) => b - a)) arr.remove(k);
  }
  if (o.includeWidgets && removed) pruneOrphanFields(doc); // a field without a box is no field
  return { bytes: await save(doc), removed };
}

/**
 * Draw an annotation that carries no appearance of its own, from what it says about itself (the
 * way a viewer shows it). False when this kind cannot be drawn here: it is then left as it is.
 */
async function drawPlain(doc: PDFDocument, fonts: FontProvider | undefined, page: PDFPage, d: PDFDict, type: string): Promise<boolean> {
  const nums = (key: string) => d.lookupMaybe(PDFName.of(key), PDFArray)?.asArray().map((v) => (v instanceof PDFNumber ? v.asNumber() : NaN));
  const col = (key: string) => { const c = nums(key); return c?.length === 3 ? rgb(c[0], c[1], c[2]) : c?.length === 1 ? rgb(c[0], c[0], c[0]) : undefined; };
  const rect = nums('Rect');
  if (!rect || rect.length !== 4 || rect.some((v) => !Number.isFinite(v))) return false;
  const x = Math.min(rect[0], rect[2]), y = Math.min(rect[1], rect[3]), w = Math.abs(rect[2] - rect[0]), h = Math.abs(rect[3] - rect[1]);
  const bs = d.lookupMaybe(PDFName.of('BS'), PDFDict)?.lookupMaybe(PDFName.of('W'), PDFNumber)?.asNumber();
  const opacity = d.lookupMaybe(PDFName.of('CA'), PDFNumber)?.asNumber() ?? 1;
  const stroke = col('C'), fill = col('IC');
  const lw = bs ?? 1;
  if (type === 'FreeText') {
    if (!fonts) return false;
    if (fill) page.drawRectangle({ x, y, width: w, height: h, color: fill, opacity });
    if (stroke && lw > 0) page.drawRectangle({ x, y, width: w, height: h, borderColor: stroke, borderWidth: lw, borderOpacity: opacity });
    const da = decode(d.get(PDFName.of('DA'))) ?? '';
    const size = Number(/([\d.]+)\s+Tf/.exec(da)?.[1]) || 12;
    const c = /([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+rg/.exec(da)?.slice(1).map(Number) ?? (/([\d.]+)\s+g\b/.exec(da) ? Array(3).fill(Number(/([\d.]+)\s+g\b/.exec(da)![1])) : [0, 0, 0]);
    const hex = `#${c.map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`;
    const f = pageFrame(page);
    const a = f.toVisual(rect[0], rect[1]), b = f.toVisual(rect[2], rect[3]);
    const vx = Math.min(a.x, b.x), vy = Math.min(a.y, b.y), vw = Math.abs(b.x - a.x);
    const contents = decode(d.get(PDFName.of('Contents'))) ?? '';
    if (contents.trim()) await drawTextBlock(doc, fonts, page, contents, vx + 2, vy + 2, { size, color: hex, opacity, maxWidth: Math.max(size, vw - 4) });
    return true;
  }
  if (type === 'Text') {
    // a sticky note: its mark stays on the page (the comment itself was never part of the page)
    const s = Math.min(w, h) || 18;
    page.drawRectangle({ x, y: y + h - s, width: s, height: s, color: stroke ?? rgb(1, 0.84, 0.31), borderColor: rgb(0.2, 0.2, 0.2), borderWidth: 0.6, opacity, borderOpacity: opacity });
    for (const t of [0.3, 0.5, 0.7]) page.drawLine({ start: { x: x + s * 0.2, y: y + h - s * t }, end: { x: x + s * 0.8, y: y + h - s * t }, thickness: 0.6, color: rgb(0.2, 0.2, 0.2), opacity });
    return true;
  }
  if (type === 'Square') { page.drawRectangle({ x: x + lw / 2, y: y + lw / 2, width: w - lw, height: h - lw, color: fill, borderColor: stroke ?? (fill ? undefined : rgb(0, 0, 0)), borderWidth: lw, opacity, borderOpacity: opacity }); return true; }
  if (type === 'Circle') { page.drawEllipse({ x: x + w / 2, y: y + h / 2, xScale: (w - lw) / 2, yScale: (h - lw) / 2, color: fill, borderColor: stroke ?? (fill ? undefined : rgb(0, 0, 0)), borderWidth: lw, opacity, borderOpacity: opacity }); return true; }
  const poly = (p: number[]) => { for (let k = 0; k + 3 < p.length; k += 2) page.drawLine({ start: { x: p[k], y: p[k + 1] }, end: { x: p[k + 2], y: p[k + 3] }, thickness: lw, color: stroke ?? rgb(0, 0, 0), opacity }); };
  if (type === 'Line') { const l = nums('L'); if (l?.length !== 4) return false; poly(l); return true; }
  if (type === 'Ink') {
    const list = d.lookupMaybe(PDFName.of('InkList'), PDFArray);
    if (!list) return false;
    for (let k = 0; k < list.size(); k++) { const st = list.lookup(k); if (st instanceof PDFArray) poly(st.asArray().map((v) => (v as PDFNumber).asNumber())); }
    return true;
  }
  return false;
}

/**
 * Burn annotations into the page content so they can no longer be edited or removed. An annotation
 * is drawn from its appearance; one without an appearance is drawn from its own description, and
 * where that is not possible it is left in place and counted in `left` (never deleted undrawn).
 * Links and popups are dropped; form widgets are only flattened when includeWidgets is true.
 */
export async function flattenAnnotations(bytes: Uint8Array, o: { pages?: string; includeWidgets?: boolean; fonts?: FontProvider } = {}): Promise<{ bytes: Uint8Array; flattened: number; left: Record<string, number> }> {
  const doc = await load(bytes);
  let flattened = 0;
  const left: Record<string, number> = {};
  const chosen = uniqueSorted(parsePages(o.pages, doc.getPageCount())), some = chosen.length < doc.getPageCount();
  if (o.includeWidgets && doc.catalog.lookup(PDFName.of('AcroForm'))) {
    // only some pages: their boxes are drawn below like any other item; the fields of the other pages stay
    try { if (some) doc.getForm().updateFieldAppearances(); else doc.getForm().flatten(); } catch (e) { throw new PdfToolError(`The form could not be flattened: ${(e as Error).message}`, { next: 'flatten without includeForms to burn in the annotations only' }); }
  }
  for (const i of chosen) {
    const page = doc.getPage(i);
    const arr = annotsOf(page);
    if (!arr) continue;
    for (let k = arr.size() - 1; k >= 0; k--) {
      const d = arr.lookup(k);
      if (!(d instanceof PDFDict)) continue;
      const t = decode(d.get(PDFName.of('Subtype'))) ?? '';
      if (t === 'Widget' && !(o.includeWidgets && some)) continue;
      // links, pop-up windows, and replies and status notes (never part of the page) are dropped
      if (t === 'Link' || t === 'Popup' || d.has(PDFName.of('IRT'))) { arr.remove(k); continue; }
      const flags = d.lookupMaybe(PDFName.of('F'), PDFNumber)?.asNumber() ?? 0;
      const hidden = (flags & 2) !== 0;
      const ap = d.lookupMaybe(PDFName.of('AP'), PDFDict);
      let n: unknown = ap?.get(PDFName.of('N'));
      let nObj = ap?.lookup(PDFName.of('N'));
      if (nObj instanceof PDFDict && !(nObj instanceof PDFStream)) {
        const as = d.get(PDFName.of('AS'));
        n = as instanceof PDFName ? nObj.get(as) : undefined;
        nObj = as instanceof PDFName ? nObj.lookup(as) : undefined;
      }
      const rectArr = d.lookupMaybe(PDFName.of('Rect'), PDFArray);
      if (!hidden && n instanceof PDFRef && nObj instanceof PDFStream && rectArr) {
        const [x1, y1, x2, y2] = rectArr.asArray().map((v) => (v as PDFNumber).asNumber());
        const bb = nObj.dict.lookupMaybe(PDFName.of('BBox'), PDFArray)?.asArray().map((v) => (v as PDFNumber).asNumber()) ?? [0, 0, x2 - x1, y2 - y1];
        const bw = bb[2] - bb[0] || 1, bh = bb[3] - bb[1] || 1;
        const sx = (Math.abs(x2 - x1)) / bw, sy = (Math.abs(y2 - y1)) / bh;
        const name = page.node.newXObject('FlatAnnot', n);
        page.pushOperators(
          pushGraphicsState(),
          concatTransformationMatrix(sx, 0, 0, sy, Math.min(x1, x2) - bb[0] * sx, Math.min(y1, y2) - bb[1] * sy),
          drawObject(name),
          popGraphicsState(),
        );
        flattened++;
      } else if (!hidden && t !== 'Widget') {
        if (await drawPlain(doc, o.fonts, page, d, t)) flattened++;
        else { left[t || 'unknown'] = (left[t || 'unknown'] ?? 0) + 1; continue; }
      }
      arr.remove(k);
    }
  }
  if (o.includeWidgets && some) pruneOrphanFields(doc);
  return { bytes: await save(doc), flattened, left };
}
