/*
 * Glyph-level text model of a page's content stream: the exact position of every glyph shown by
 * Tj / TJ / ' / " (from the real font widths), and a rewriter that removes glyphs and shifts the
 * rest of a line while every other byte of the stream stays as it was.
 *
 * Supported fonts: simple fonts (Type1, TrueType, MMType1, standard 14 without /Widths) and
 * Type3 and Type0 with Identity-H. Text in other fonts (other CMaps, vertical) is reported as
 * "opaque": it is left alone and callers fall back to covering it.
 */
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFPage, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream } from '@cantoo/pdf-lib';
import { Encodings, Font as AfmFont } from '@cantoo/pdf-lib/standard-fonts';
import { pageFrame } from '../util.js';
import { apply, IDENTITY, Matrix, mul, num, parseContent, type Operand, type Operation } from './contentstream.js';

const N = (s: string) => PDFName.of(s);
const nameOf = (v: unknown) => (v instanceof PDFName ? v.decodeText() : undefined);
const latin1 = (b: Uint8Array) => { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return s; };
const fromLatin1 = (s: string) => { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff; return b; };

/* ------------------------------------------------------------------ fonts */

interface FontInfo { bytes: 1 | 2; width: (code: number) => number; ok: boolean; /** letters are free drawings (Type3): they can reach past their width */ drawn?: boolean; isSpace?: (code: number) => boolean; unicode?: (code: number) => string | undefined }

/** ToUnicode CMap: code → text. */
function toUnicode(font: PDFDict): Map<number, string> | undefined {
  const tu = font.lookup(N('ToUnicode'));
  if (!(tu instanceof PDFStream)) return undefined;
  let txt: string;
  try { txt = latin1(tu instanceof PDFRawStream ? decodePDFRawStream(tu).decode() : tu.getContents()); } catch { return undefined; }
  const out = new Map<number, string>();
  const hex = (h: string) => parseInt(h, 16);
  const str = (h: string) => { let t = ''; for (let i = 0; i + 4 <= h.length; i += 4) t += String.fromCharCode(hex(h.slice(i, i + 4))); return h.length < 4 ? String.fromCharCode(hex(h)) : t; };
  for (const blk of txt.matchAll(/beginbfchar([\s\S]*?)endbfchar/g))
    for (const m of blk[1].matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]*)>/gi)) out.set(hex(m[1]), str(m[2]));
  for (const blk of txt.matchAll(/beginbfrange([\s\S]*?)endbfrange/g))
    for (const m of blk[1].matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]+)>\s*(<([0-9a-f]+)>|\[([^\]]*)\])/gi)) {
      const a = hex(m[1]), b = hex(m[2]);
      if (b - a > 65535) continue;
      if (m[4] !== undefined) {
        const base = str(m[4]);
        const last = base.charCodeAt(base.length - 1);
        for (let c = a; c <= b; c++) out.set(c, base.slice(0, -1) + String.fromCharCode(last + c - a));
      } else [...m[5].matchAll(/<([0-9a-f]+)>/gi)].forEach((x, i) => out.set(a + i, str(x[1])));
    }
  return out;
}

const SPACE = /^[\s\u00a0\u3000]$/;
const NAME_UNI = (() => { const m = new Map<string, string>(); for (const cp of Encodings.WinAnsi.supportedCodePoints) { const n = Encodings.WinAnsi.encodeUnicodeCodePoint(cp).name; if (cp !== 0xa0 && cp !== 0xad || !m.has(n)) m.set(n, String.fromCodePoint(cp)); } return m; })();
const glyphNameText = (n: string | undefined) => {
  if (!n) return undefined;
  const u = /^uni([0-9A-F]{4})$/i.exec(n) ?? /^u([0-9A-F]{4,6})$/i.exec(n);
  return u ? String.fromCodePoint(parseInt(u[1], 16)) : NAME_UNI.get(n);
};

const STD: Record<string, string> = {
  helvetica: 'Helvetica', 'helvetica-bold': 'Helvetica-Bold', 'helvetica-oblique': 'Helvetica-Oblique', 'helvetica-boldoblique': 'Helvetica-BoldOblique',
  arial: 'Helvetica', 'arial,bold': 'Helvetica-Bold', 'arial-bold': 'Helvetica-Bold', 'arial,italic': 'Helvetica-Oblique', 'arial,bolditalic': 'Helvetica-BoldOblique',
  'times-roman': 'Times-Roman', 'times-bold': 'Times-Bold', 'times-italic': 'Times-Italic', 'times-bolditalic': 'Times-BoldItalic', timesnewroman: 'Times-Roman',
  courier: 'Courier', 'courier-bold': 'Courier-Bold', 'courier-oblique': 'Courier-Oblique', 'courier-boldoblique': 'Courier-BoldOblique', couriernew: 'Courier',
  symbol: 'Symbol', zapfdingbats: 'ZapfDingbats',
};

function codeNames(doc: PDFDocument, font: PDFDict, std: string): Map<number, string> {
  const map = new Map<number, string>();
  const base = std === 'Symbol' ? Encodings.Symbol : std === 'ZapfDingbats' ? Encodings.ZapfDingbats : Encodings.WinAnsi;
  for (const cp of base.supportedCodePoints) { const e = base.encodeUnicodeCodePoint(cp); map.set(e.code, e.name); }
  const enc = font.lookup(N('Encoding'));
  const diffs = enc instanceof PDFDict ? enc.lookup(N('Differences')) : undefined;
  if (diffs instanceof PDFArray) {
    let code = 0;
    for (const v of diffs.asArray()) {
      const x = v instanceof PDFRef ? doc.context.lookup(v) : v;
      if (x instanceof PDFNumber) code = x.asNumber();
      else if (x instanceof PDFName) map.set(code++, x.decodeText());
    }
  }
  return map;
}

export function fontInfo(doc: PDFDocument, font: PDFDict | undefined): FontInfo {
  const bad: FontInfo = { bytes: 1, width: () => 0, ok: false };
  if (!font) return bad;
  const sub = nameOf(font.get(N('Subtype')));
  if (sub === 'Type0') {
    const enc = nameOf(font.get(N('Encoding')));
    if (enc !== 'Identity-H') return { ...bad, bytes: 2 };
    const desc = font.lookupMaybe(N('DescendantFonts'), PDFArray)?.lookup(0);
    if (!(desc instanceof PDFDict)) return { ...bad, bytes: 2 };
    const dw = (desc.lookup(N('DW')) as PDFNumber | undefined)?.asNumber?.() ?? 1000;
    const widths = new Map<number, number>();
    const w = desc.lookupMaybe(N('W'), PDFArray);
    if (w) {
      const a = w.asArray().map((x) => (x instanceof PDFRef ? doc.context.lookup(x) : x));
      for (let i = 0; i < a.length;) {
        const first = (a[i] as PDFNumber).asNumber();
        const next = a[i + 1];
        if (next instanceof PDFArray) { next.asArray().forEach((v, k) => widths.set(first + k, ((v instanceof PDFRef ? doc.context.lookup(v) : v) as PDFNumber).asNumber())); i += 2; }
        else { const last = (next as PDFNumber).asNumber(); const v = (a[i + 2] as PDFNumber).asNumber(); for (let c = first; c <= last && c - first < 65536; c++) widths.set(c, v); i += 3; }
      }
    }
    const tu = toUnicode(font);
    return { bytes: 2, width: (c) => (widths.get(c) ?? dw) / 1000, ok: true, isSpace: (c) => SPACE.test(tu?.get(c) ?? ''), unicode: (c) => tu?.get(c) };
  }
  if (sub === 'Type3') {
    // glyphs drawn by small procedures: their widths are in the font's own units, which FontMatrix turns into text units
    const num3 = (v: unknown) => { const x = v instanceof PDFRef ? doc.context.lookup(v) : v; return x instanceof PDFNumber ? x.asNumber() : undefined; };
    const m = font.lookupMaybe(N('FontMatrix'), PDFArray)?.asArray().map(num3), ws = font.lookupMaybe(N('Widths'), PDFArray)?.asArray().map(num3);
    if (!ws || !m || !m[0] || m[1] || m[2]) return bad; // no widths, or a slanted or turned font: positions are not known
    const k = m[0], from = num3(font.get(N('FirstChar'))) ?? 0, tu = toUnicode(font), names = codeNames(doc, font, 'Helvetica');
    const uni = (c: number) => tu?.get(c) ?? glyphNameText(names.get(c));
    return { bytes: 1, width: (c) => (ws[c - from] ?? 0) * k, ok: true, drawn: true, isSpace: (c) => SPACE.test(uni(c) ?? ''), unicode: uni };
  }
  const widthsArr = font.lookupMaybe(N('Widths'), PDFArray);
  const first = (font.lookup(N('FirstChar')) as PDFNumber | undefined)?.asNumber?.() ?? 0;
  const missing = (font.lookupMaybe(N('FontDescriptor'), PDFDict)?.lookup(N('MissingWidth')) as PDFNumber | undefined)?.asNumber?.() ?? 0;
  if (widthsArr) {
    const ws = widthsArr.asArray().map((v) => ((v instanceof PDFRef ? doc.context.lookup(v) : v) as PDFNumber)?.asNumber?.() ?? missing);
    const tu = toUnicode(font);
    const sub1 = nameOf(font.get(N('Subtype')));
    const enc = sub1 === 'Type1' || sub1 === 'MMType1' || font.get(N('Encoding')) ? codeNames(doc, font, 'Helvetica') : undefined;
    const uni = (c: number) => tu?.get(c) ?? glyphNameText(enc?.get(c)) ?? (c >= 32 && c < 127 ? String.fromCharCode(c) : undefined);
    return { bytes: 1, width: (c) => (c >= first && c - first < ws.length ? ws[c - first] : missing) / 1000, ok: true, isSpace: (c) => SPACE.test(uni(c) ?? ''), unicode: uni };
  }
  const base = (nameOf(font.get(N('BaseFont'))) ?? '').replace(/^[A-Z]{6}\+/, '');
  const std = STD[base.toLowerCase().replace(/\s+/g, '')] ?? STD[base.toLowerCase().replace(/mt$|ps$/, '').replace(/\s+/g, '')];
  if (!std) return bad;
  const afm = AfmFont.load(std as any);
  const names = codeNames(doc, font, std);
  const tu = toUnicode(font);
  const uni = (c: number) => tu?.get(c) ?? glyphNameText(names.get(c));
  return { bytes: 1, width: (c) => ((afm.getWidthOfGlyph(names.get(c) ?? '') as number | undefined) ?? 0) / 1000, ok: true, isSpace: (c) => names.get(c) === 'space', unicode: uni };
}

/* ------------------------------------------------------------------ strings */

function decodeString(o: Operand): number[] {
  const t = o.text;
  if (o.kind === 'hex') {
    const h = t.slice(1, -1).replace(/[^0-9a-f]/gi, '');
    const out: number[] = [];
    for (let i = 0; i < h.length; i += 2) out.push(parseInt((h.slice(i, i + 2) + '0').slice(0, 2), 16));
    return out;
  }
  // literal string
  const s = t.slice(1, -1);
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== '\\') { out.push(c.charCodeAt(0) & 0xff); continue; }
    const n = s[++i];
    if (n === undefined) break;
    const map: Record<string, number> = { n: 10, r: 13, t: 9, b: 8, f: 12, '(': 40, ')': 41, '\\': 92 };
    if (n in map) out.push(map[n]);
    else if (/[0-7]/.test(n)) { let o3 = n; while (o3.length < 3 && /[0-7]/.test(s[i + 1] ?? '')) o3 += s[++i]; out.push(parseInt(o3, 8) & 0xff); }
    else if (n === '\r') { if (s[i + 1] === '\n') i++; }
    else if (n === '\n') { /* line continuation */ }
    else out.push(n.charCodeAt(0) & 0xff);
  }
  return out;
}

/** Split a TJ array operand into strings and numbers. */
function splitArray(o: Operand): (Operand | number)[] {
  const inner = parseContent(o.text.slice(1, -1) + ' x');
  return (inner[0]?.operands ?? []).map((x) => (x.kind === 'number' ? parseFloat(x.text) : x));
}

/* ------------------------------------------------------------------ model */

export interface Glyph {
  /** index of the show operation in the page's operation list */
  op: number;
  /** index of the glyph within the operation */
  idx: number;
  code: number;
  /** visual coordinates (top-left origin): left/right edge along x, baseline y, font size */
  x0: number; x1: number; baseline: number; size: number;
  /** where the glyph starts on its baseline (visual coordinates), also for rotated text */
  ox: number; oy: number;
  /** horizontal text, unrotated relative to the page */
  upright: boolean;
  /** horizontal offset of the text matrix from the line matrix before this glyph (text space) */
  lineX: number;
}

export interface ShowInfo {
  op: number;
  /** segments in order: arrays of glyph codes, or TJ position adjustments */
  parts: (number[] | number)[];
  font: FontInfo;
  /** text space → visual x scale (visual units per unscaled text-space unit) */
  scaleX: number;
  tfs: number; th: number; tc: number; tw: number;
  /** current transformation matrix while the text is shown */
  ctm: Matrix;
  /** text line matrix while the text is shown, font resource name, text rise, fill colour operators */
  tlm: Matrix; fontRes: string; rise: number; fill: string;
  glyphs: Glyph[];
  opaque: boolean;
  /** drawn invisibly (render mode 3/7 or fill alpha 0), e.g. an OCR text layer over a scan */
  invisible: boolean;
  /** fill opacity while the text is shown (1 = solid) */
  alpha: number;
}

export interface PageGlyphs { ops: Operation[]; shows: Map<number, ShowInfo>; glyphs: Glyph[]; opaque: number }

export function pageContent(doc: PDFDocument, page: PDFPage): string {
  const c = page.node.lookup(N('Contents'));
  const streams: unknown[] = c instanceof PDFArray ? c.asArray().map((x) => doc.context.lookup(x)) : [c];
  return streams.map((s) => (s instanceof PDFRawStream ? latin1(decodePDFRawStream(s).decode()) : s instanceof PDFStream ? latin1(s.getContents()) : '')).join('\n');
}

/** Walk the page content and compute every glyph position. */
export function pageGlyphs(doc: PDFDocument, page: PDFPage): PageGlyphs {
  return glyphsOf(doc, page, parseContent(pageContent(doc, page)), page.node.Resources());
}

function glyphsOf(doc: PDFDocument, page: PDFPage, ops: Operation[], resources: PDFDict | undefined): PageGlyphs {
  const frame = pageFrame(page);
  const fontsDict = resources?.lookupMaybe(N('Font'), PDFDict);
  const fontCache = new Map<string, FontInfo>();
  const getFont = (name: string) => {
    let f = fontCache.get(name);
    if (!f) { const d = fontsDict?.lookup(N(name)); f = fontInfo(doc, d instanceof PDFDict ? d : undefined); fontCache.set(name, f); }
    return f;
  };
  const gsDict = resources?.lookupMaybe(N('ExtGState'), PDFDict);
  const gsAlpha = (name: string): number | undefined => {
    const d = gsDict?.lookup(N(name));
    const ca = d instanceof PDFDict ? d.lookup(N('ca')) : undefined;
    return ca instanceof PDFNumber ? ca.asNumber() : undefined;
  };
  const shows = new Map<number, ShowInfo>();
  const glyphs: Glyph[] = [];
  let opaque = 0;
  let ctm: Matrix = [...IDENTITY] as Matrix;
  const stack: { ctm: Matrix; tc: number; tw: number; th: number; tl: number; tfs: number; font: string; rise: number; fill: string; fillCs: string; tr: number; alpha: number }[] = [];
  let tm: Matrix = [...IDENTITY] as Matrix, tlm: Matrix = [...IDENTITY] as Matrix;
  let tc = 0, tw = 0, th = 1, tl = 0, tfs = 0, rise = 0, fontName = '', lineX = 0;
  let fill = '', fillCs = '', tr = 0, alpha = 1;
  ops.forEach((op, k) => {
    const a = op.operands;
    switch (op.op) {
      case 'q': stack.push({ ctm, tc, tw, th, tl, tfs, font: fontName, rise, fill, fillCs, tr, alpha }); return;
      case 'Q': { const s = stack.pop(); if (s) ({ ctm, tc, tw, th, tl, tfs, rise, fill, fillCs, tr, alpha } = s), (fontName = s.font); return; }
      case 'Tr': tr = num(a[0]); return;
      case 'gs': { const v = gsAlpha(a[0]?.text.slice(1) ?? ''); if (v !== undefined) alpha = v; return; }
      case 'cs': fillCs = op.raw; fill = op.raw; return;
      case 'sc': case 'scn': fill = `${fillCs} ${op.raw}`; return;
      case 'g': case 'rg': case 'k': fillCs = ''; fill = op.raw; return;
      case 'cm': ctm = mul([num(a[0], 1), num(a[1]), num(a[2]), num(a[3], 1), num(a[4]), num(a[5])], ctm); return;
      case 'BT': tm = [...IDENTITY] as Matrix; tlm = [...IDENTITY] as Matrix; lineX = 0; return;
      case 'Tf': fontName = a[0]?.text.slice(1) ?? ''; tfs = num(a[1]); return;
      case 'Tc': tc = num(a[0]); return;
      case 'Tw': tw = num(a[0]); return;
      case 'Tz': th = num(a[0], 100) / 100; return;
      case 'TL': tl = num(a[0]); return;
      case 'Ts': rise = num(a[0]); return;
      case 'Tm': tm = tlm = [num(a[0], 1), num(a[1]), num(a[2]), num(a[3], 1), num(a[4]), num(a[5])]; lineX = 0; return;
      case 'Td': tlm = mul([1, 0, 0, 1, num(a[0]), num(a[1])], tlm); tm = tlm; lineX = 0; return;
      case 'TD': tl = -num(a[1]); tlm = mul([1, 0, 0, 1, num(a[0]), num(a[1])], tlm); tm = tlm; lineX = 0; return;
      case 'T*': tlm = mul([1, 0, 0, 1, 0, -tl], tlm); tm = tlm; lineX = 0; return;
    }
    if (op.op !== 'Tj' && op.op !== 'TJ' && op.op !== "'" && op.op !== '"') return;
    if (op.op === '"') { tw = num(a[0]); tc = num(a[1]); }
    if (op.op === "'" || op.op === '"') { tlm = mul([1, 0, 0, 1, 0, -tl], tlm); tm = tlm; lineX = 0; }
    const font = getFont(fontName);
    const last = a[a.length - 1];
    const parts: (number[] | number)[] = [];
    if (op.op === 'TJ' && last?.kind === 'array') for (const p of splitArray(last)) parts.push(typeof p === 'number' ? p : decodeString(p));
    else if (last && (last.kind === 'string' || last.kind === 'hex')) parts.push(decodeString(last));
    const info: ShowInfo = { op: k, parts, font, scaleX: 0, tfs, th, tc, tw, ctm, tlm, fontRes: fontName, rise, fill, glyphs: [], opaque: !font.ok, invisible: tr === 3 || tr === 7 || alpha <= 0.001, alpha };
    const m0 = mul(tm, ctm);
    info.scaleX = Math.hypot(m0[0], m0[1]);
    if (!font.ok) {
      opaque++;
      lineX = NaN;
      shows.set(k, info);
      // position unknown after this: approximate nothing, later Td/Tm reset it
      return;
    }
    let gi = 0;
    for (const p of parts) {
      if (typeof p === 'number') { tm = mul([1, 0, 0, 1, (-p / 1000) * tfs * th, 0], tm); lineX += (-p / 1000) * tfs * th; continue; }
      for (let i = 0; i + font.bytes <= p.length; i += font.bytes) {
        const code = font.bytes === 2 ? (p[i] << 8) | p[i + 1] : p[i];
        const w0 = font.width(code);
        const adv = (w0 * tfs + tc + (font.bytes === 1 && code === 32 ? tw : 0)) * th;
        const m = mul(tm, ctm);
        const [ux0, uy0] = apply(m, 0, rise);
        const [ux1, uy1] = apply(m, w0 * tfs * th, rise);
        const v0 = frame.toVisual(ux0, uy0), v1 = frame.toVisual(ux1, uy1);
        const upright = Math.abs(v1.y - v0.y) < 0.01 * Math.max(1, Math.abs(v1.x - v0.x)) && v1.x >= v0.x;
        const size = tfs * Math.hypot(m[2], m[3]);
        const g: Glyph = { op: k, idx: gi++, code, x0: Math.min(v0.x, v1.x), x1: Math.max(v0.x, v1.x), baseline: v0.y, ox: v0.x, oy: v0.y, size, upright, lineX };
        info.glyphs.push(g);
        glyphs.push(g);
        tm = mul([1, 0, 0, 1, adv, 0], tm);
        lineX += adv;
      }
    }
    shows.set(k, info);
  });
  return { ops, shows, glyphs, opaque };
}

/**
 * The colour a text was painted with, from the colour operators in force when it was shown.
 * Undefined when the colour space does not give a plain colour (a spot ink, a pattern): then it is
 * measured from the picture.
 */
export function fillColor(doc: PDFDocument, page: PDFPage, fill: string): string | undefined {
  const hex = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0');
  const rgb = (r: number, g: number, b: number) => `${hex(r)}${hex(g)}${hex(b)}`.toUpperCase();
  const t = fill.trim().split(/\s+/).filter(Boolean);
  if (!t.length) return '000000'; // nothing set: black
  const op = t[t.length - 1];
  const nums = t.slice(0, -1).filter((x) => /^[-+]?(\d+\.?\d*|\.\d+)$/.test(x)).map(Number);
  let n = op === 'g' ? 1 : op === 'rg' ? 3 : op === 'k' ? 4 : 0;
  if (op === 'sc' || op === 'scn') {
    const name = t.find((x) => x.startsWith('/'))?.slice(1);
    if (!name) return undefined;
    const plain: Record<string, number> = { DeviceGray: 1, DeviceRGB: 3, DeviceCMYK: 4 };
    if (plain[name]) n = plain[name];
    else {
      const cs = (page.node.Resources()?.lookup(N('ColorSpace')) as PDFDict | undefined)?.lookup?.(N(name));
      const kind = cs instanceof PDFArray ? String(cs.lookup(0)) : String(cs);
      if (kind === '/CalGray') n = 1;
      else if (kind === '/CalRGB') n = 3;
      else if (kind === '/ICCBased' && cs instanceof PDFArray) { const comps = (cs.lookup(1) as any)?.dict?.lookup?.(N('N')); n = Number(comps?.asNumber?.() ?? 0); }
      else return undefined;
    }
  }
  const v = nums.slice(-n);
  if (!n || v.length !== n) return op === 'cs' ? '000000' : undefined;
  if (n === 1) return rgb(v[0], v[0], v[0]);
  if (n === 3) return rgb(v[0], v[1], v[2]);
  return rgb((1 - v[0]) * (1 - v[3]), (1 - v[1]) * (1 - v[3]), (1 - v[2]) * (1 - v[3]));
}

/* ------------------------------------------------------------------ rewriting */

export interface GlyphEdit {
  /** glyph indices to remove (keyed by op index) */
  remove: Map<number, Set<number>>;
  /** shift (visual units, along the text direction) inserted before a glyph (keyed by op index → glyph index) */
  shift: Map<number, Map<number, number>>;
  /** text-object content inserted before a glyph (keyed by op index → glyph index); the text state is restored after it */
  insert?: Map<number, Map<number, string>>;
}

/** Index of the ET that closes the text object containing op k (or the last op). */
export function textObjectEnd(pg: PageGlyphs, k: number): number {
  for (let i = k + 1; i < pg.ops.length; i++) if (pg.ops[i].op === 'ET') return i;
  return pg.ops.length - 1;
}

export function invert(m: Matrix): Matrix {
  const det = m[0] * m[3] - m[1] * m[2] || 1e-12;
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
}

const hexOf = (codes: number[]) => `<${codes.map((c) => c.toString(16).padStart(2, '0')).join('')}>`;
const fmt = (n: number) => (Math.round(n * 1000) / 1000).toString();

/** Rebuild the content with glyphs removed / shifted. Removed glyphs are replaced by equal advances so nothing else moves. */
export function rewriteGlyphs(pg: PageGlyphs, edit: GlyphEdit): string {
  const out: string[] = [];
  pg.ops.forEach((op, k) => rewriteOp(pg, edit, op, k, out));
  return out.join('\n');
}

function rewriteOp(pg: PageGlyphs, edit: GlyphEdit, op: Operation, k: number, out: string[]) {
  {
    const info = pg.shows.get(k);
    const rem = edit.remove.get(k), sh = edit.shift.get(k), ins = edit.insert?.get(k);
    if (!info || info.opaque || (!rem?.size && !sh?.size && !ins?.size)) { out.push(op.raw); return; }
    if (op.op === "'") out.push('T*');
    else if (op.op === '"') out.push(`${op.operands[0]?.text ?? '0'} Tw ${op.operands[1]?.text ?? '0'} Tc T*`);
    const items: string[] = [];
    const emit = () => { flush(); if (items.length) out.push(`[${items.join(' ')}] TJ`); items.length = 0; };
    let cur: number[] = [];
    const flush = () => { if (cur.length) { items.push(hexOf(cur)); cur = []; } };
    const adj = (visual: number) => {
      // TJ number n moves by -n/1000 * tfs * th text units; text units → visual: × scaleX
      const unit = (info.tfs * info.th * info.scaleX) / 1000;
      if (!unit) return;
      flush();
      items.push(fmt(-visual / unit));
    };
    let gi = 0;
    for (const p of info.parts) {
      if (typeof p === 'number') { flush(); items.push(fmt(p)); continue; }
      for (let i = 0; i + info.font.bytes <= p.length; i += info.font.bytes) {
        const g = info.glyphs[gi];
        const extra = ins?.get(gi);
        if (extra && g && Number.isFinite(g.lineX) && info.tfs) {
          emit();
          out.push(extra);
          // restore the text state; Tm resets the line matrix, so set it to the line matrix and move along with TJ
          const n = (v: number) => (Math.round(v * 100000) / 100000).toString();
          out.push(`/${info.fontRes} ${n(info.tfs)} Tf ${info.fill || '0 g'} ${n(info.tc)} Tc ${n(info.tw)} Tw ${n(info.th * 100)} Tz ${n(info.rise)} Ts ${info.tlm.map(n).join(' ')} Tm`);
          if (Math.abs(g.lineX) > 1e-6) items.push(fmt((-g.lineX * 1000) / (info.tfs * info.th)));
        }
        const s = sh?.get(gi);
        if (s) adj(s);
        if (rem?.has(gi) && g) {
          // keep the advance, drop the glyph
          const w0 = info.font.width(g.code);
          const adv = (w0 * info.tfs + info.tc + (info.font.bytes === 1 && g.code === 32 ? info.tw : 0)) * info.th;
          flush();
          items.push(fmt((-adv * 1000) / (info.tfs * info.th || 1)));
        } else {
          for (let b = 0; b < info.font.bytes; b++) cur.push(p[i + b]);
        }
        gi++;
      }
    }
    emit();
  }
}

/* ------------------------------------------------------------------ what is painted where */

interface Paint {
  ctm: Matrix;
  /** nothing makes the painting see-through: full opacity, normal blending, no soft mask */
  flat: boolean;
  /** the area painting is limited to, on the displayed page; undefined: not a plain rectangle */
  clip: Box | undefined;
  /** the fill is a colour (not a pattern) */
  solid: boolean;
}
interface Box { x0: number; y0: number; x1: number; y1: number }

/** Follow the graphics state through the operations of a page; `rect` is given for a fill of exactly one upright rectangle. */
function walkPaint(doc: PDFDocument, page: PDFPage, ops: Operation[], see: (k: number, op: Operation, s: Paint, rect?: Box) => void) {
  const frame = pageFrame(page), states = page.node.Resources()?.lookupMaybe(N('ExtGState'), PDFDict);
  let s: Paint = { ctm: [...IDENTITY] as Matrix, flat: true, clip: { x0: -1e9, y0: -1e9, x1: 1e9, y1: 1e9 }, solid: true };
  const stack: Paint[] = [];
  let path: [number, number][] = [], shapes = 0, straight = true, clipping = false;
  const boxOf = (): Box | undefined => {
    if (shapes !== 1 || !straight || path.length < 4 || path.length > 5) return undefined;
    const q = path.map(([x, y]) => { const u = apply(s.ctm, x, y); return frame.toVisual(u[0], u[1]); });
    const b = { x0: Math.min(...q.map((v) => v.x)), y0: Math.min(...q.map((v) => v.y)), x1: Math.max(...q.map((v) => v.x)), y1: Math.max(...q.map((v) => v.y)) };
    const corner = (v: { x: number; y: number }) => (Math.abs(v.x - b.x0) < 0.02 || Math.abs(v.x - b.x1) < 0.02) && (Math.abs(v.y - b.y0) < 0.02 || Math.abs(v.y - b.y1) < 0.02);
    const far = q.length === 4 || Math.hypot(q[0].x - q[4].x, q[0].y - q[4].y) < 0.02;
    return far && q.every(corner) && Math.abs(q[0].x - q[2].x) > 0.02 === b.x1 - b.x0 > 0.02 && Math.abs(q[0].y - q[2].y) > 0.02 === b.y1 - b.y0 > 0.02 ? b : undefined;
  };
  ops.forEach((op, k) => {
    const a = op.operands;
    switch (op.op) {
      case 'q': stack.push(s); s = { ...s }; return;
      case 'Q': s = stack.pop() ?? s; return;
      case 'cm': s.ctm = mul([num(a[0], 1), num(a[1]), num(a[2]), num(a[3], 1), num(a[4]), num(a[5])], s.ctm); return;
      case 'gs': {
        const d = states?.lookup(N(a[0]?.text.slice(1) ?? ''));
        if (!(d instanceof PDFDict)) return;
        const n = (key: string) => { const v = d.lookup(N(key)); return v instanceof PDFNumber ? v.asNumber() : undefined; };
        const bm = d.lookup(N('BM')), mask = d.lookup(N('SMask'));
        const bad = (n('ca') ?? 1) < 1 || (n('CA') ?? 1) < 1 || (bm !== undefined && nameOf(bm) !== 'Normal' && nameOf(bm) !== 'Compatible') || (mask !== undefined && nameOf(mask) !== 'None');
        // what a state does not mention stays as it was: it is flat again only when everything is said to be plain
        if (bad) s.flat = false; else if (n('ca') === 1 && n('CA') === 1 && bm !== undefined && mask !== undefined) s.flat = true;
        return;
      }
      case 'cs': s.solid = !/Pattern/.test(op.raw); return;
      case 'g': case 'rg': case 'k': s.solid = true; return;
      case 'sc': case 'scn': s.solid = a[a.length - 1]?.kind !== 'name'; return;
      case 're': { const [x, y, w, h] = [num(a[0]), num(a[1]), num(a[2]), num(a[3])]; shapes++; path = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]]; return; }
      case 'm': shapes++; path = [[num(a[0]), num(a[1])]]; return;
      case 'l': if (path.length < 8) path.push([num(a[0]), num(a[1])]); return;
      case 'c': case 'v': case 'y': straight = false; return;
      case 'h': return;
      case 'W': case 'W*': clipping = true; return;
    }
    if (/^(f|F|f\*|B|B\*|b|b\*|S|s|n)$/.test(op.op)) {
      const b = boxOf();
      see(k, op, s, /^[fFBb]/.test(op.op) ? b : undefined);
      if (clipping) s.clip = b && s.clip ? { x0: Math.max(b.x0, s.clip.x0), y0: Math.max(b.y0, s.clip.y0), x1: Math.min(b.x1, s.clip.x1), y1: Math.min(b.y1, s.clip.y1) } : undefined;
      path = []; shapes = 0; straight = true; clipping = false;
      return;
    }
    see(k, op, s);
  });
}

/**
 * Glyphs nobody can see: a solid rectangle was painted over them later. An edit that could not take the
 * old text out leaves such glyphs behind; read together with the text on top they give words that are not on the page.
 * `by` receives the painting operations and what each of them hides; only patches: not much higher than the text.
 */
export function coveredGlyphs(doc: PDFDocument, page: PDFPage, pg: PageGlyphs, by?: Map<number, Glyph[]>): Set<Glyph> {
  const out = new Set<Glyph>(), over: { k: number; b: Box }[] = [];
  walkPaint(doc, page, pg.ops, (k, _op, s, r) => {
    if (!r || !s.flat || !s.solid || !s.clip) return;
    const b = { x0: Math.max(r.x0, s.clip.x0), y0: Math.max(r.y0, s.clip.y0), x1: Math.min(r.x1, s.clip.x1), y1: Math.min(r.y1, s.clip.y1) };
    if (b.x1 - b.x0 > 1 && b.y1 - b.y0 > 2) over.push({ k, b });
  });
  if (!over.length || pg.glyphs.length * over.length > 5e7) return out;
  for (const g of pg.glyphs) {
    if (!g.upright || !g.size) continue;
    const slack = Math.min(1, g.size * 0.08);
    for (const { k, b } of over) if (k > g.op && b.x0 <= g.x0 + slack && b.x1 >= g.x1 - slack && b.y0 <= g.baseline - g.size * 0.6 && b.y1 >= g.baseline + slack) {
      out.add(g);
      if (!by) break;
      if (b.y1 - b.y0 < g.size * 2.5) { const l = by.get(k); if (l) l.push(g); else by.set(k, [g]); }
    }
  }
  return out;
}

/** Text of the glyphs of one line, left to right, with a space where the page leaves one; undefined when a letter is not known. */
export function glyphText(pg: PageGlyphs, line: Glyph[]): string | undefined {
  let text = '', end = -Infinity;
  const blank = (g: Glyph) => !!pg.shows.get(g.op)?.font.isSpace?.(g.code), all = [...line].sort((a, b) => a.x0 - b.x0), letters = all.filter((g) => !blank(g));
  let next = 0;
  for (const g of all) {
    const c = pg.shows.get(g.op)?.font.unicode?.(g.code);
    if (c === undefined || c === '\uFFFD') return undefined;
    while (next < letters.length && letters[next].x1 <= g.x0) next++;
    // a space left lying across a letter is not a space between words
    if (blank(g) && letters[next] && letters[next].x0 < g.x0 - 0.1 && letters[next].x1 > g.x0 + g.size * 0.05) continue;
    if (text && !/\s$/.test(text) && !/^\s/.test(c) && g.x0 - end > g.size * 0.2) text += ' ';
    text += c;
    end = Math.max(end, g.x1);
  }
  return text.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

/* ------------------------------------------------------------------ text in form XObjects */

/**
 * Text drawn through a form XObject cannot be changed on the page itself. Where `wanted` finds a glyph of it, the
 * form's content is written into the page in its place (same matrix, same clipping, its resources under new names):
 * the page looks the same and the text can be edited like any other. Forms that would then look different
 * (see-through groups, layers) or lose their tags are left as they are.
 */
export function openForms(doc: PDFDocument, page: PDFPage, wanted: (g: Glyph) => boolean): number {
  // forms can call each other without end: only so many are read, and only so much of them
  const left: Reading = { forms: 1500, bytes: 40e6 };
  let opened = 0;
  for (let round = 0; round < 6; round++) {
    const res = page.node.Resources(), forms = res?.lookupMaybe(N('XObject'), PDFDict);
    if (!res || !forms) break;
    const ops = parseContent(pageContent(doc, page)), swap = new Map<number, string>();
    let looked = 0;
    walkPaint(doc, page, ops, (k, op, s) => {
      if (op.op !== 'Do' || swap.size || ++looked > 2000) return;
      const form = forms.lookup(N(op.operands[0]?.text.slice(1) ?? ''));
      if (!(form instanceof PDFStream) || nameOf(form.dict.lookup(N('Subtype'))) !== 'Form') return;
      const made = inlined(doc, page, res, form, s, wanted, left);
      if (made) swap.set(k, made);
    });
    if (!swap.size || left.bytes < 0) break;
    setPageContent(doc, page, ops.map((op, k) => swap.get(k) ?? op.raw).join('\n'));
    opened++;
  }
  return opened;
}

interface Reading { forms: number; bytes: number }
/** The content of a form, while there is something left of what may be read; else undefined. */
function readForm(form: PDFStream, left: Reading): string | undefined {
  if (--left.forms < 0 || left.bytes < 0) return undefined;
  try {
    const src = form instanceof PDFRawStream ? latin1(decodePDFRawStream(form).decode()) : latin1(form.getContents());
    return (left.bytes -= src.length + 2000) < 0 ? undefined : src;
  } catch { return undefined; }
}

const NAMED: Record<string, string> = { Tf: 'Font', Do: 'XObject', gs: 'ExtGState', sh: 'Shading', cs: 'ColorSpace', CS: 'ColorSpace', scn: 'Pattern', SCN: 'Pattern', BDC: 'Properties', DP: 'Properties' };

function inlined(doc: PDFDocument, page: PDFPage, res: PDFDict, form: PDFStream, at: Paint, wanted: (g: Glyph) => boolean, left: Reading): string | undefined {
  const own = form.dict.lookup(N('Resources')), nums = (key: string) => { const a = form.dict.lookup(N(key)); return a instanceof PDFArray ? a.asArray().map((v) => { const x = v instanceof PDFRef ? doc.context.lookup(v) : v; return x instanceof PDFNumber ? x.asNumber() : NaN; }) : undefined; };
  if (!(own instanceof PDFDict) || form.dict.has(N('OC'))) return undefined;
  const src = readForm(form, left);
  if (src === undefined) return undefined;
  const inner = parseContent(src), m = nums('Matrix') ?? [1, 0, 0, 1, 0, 0], bb = nums('BBox');
  if (m.length !== 6 || !m.every(Number.isFinite) || !bb || bb.length !== 4 || !bb.every(Number.isFinite)) return undefined;
  const has = (key: string) => (own.lookupMaybe(N(key), PDFDict)?.keys().length ?? 0) > 0;
  if (!has('Font') && !has('XObject')) return undefined;
  // its text, where the form puts it on the page
  const start = `q ${at.ctm.join(' ')} cm ${m.join(' ')} cm`;
  const drawn = glyphsOf(doc, page, [...parseContent(start), ...inner], own).glyphs;
  const deeper = !drawn.some(wanted) && has('XObject') && inner.some((o) => o.op === 'Do') && holds(doc, page, own, [...parseContent(start), ...inner], wanted, 0, left);
  if (!deeper && !drawn.some(wanted)) return undefined;
  // would it look the same, and keep its tags?
  if (form.dict.has(N('Group'))) {
    if (!at.flat) return undefined;
    const gs = own.lookupMaybe(N('ExtGState'), PDFDict);
    for (const key of gs?.keys() ?? []) { const d = gs!.lookup(key), bm = d instanceof PDFDict ? d.lookup(N('BM')) : undefined; if (bm !== undefined && nameOf(bm) !== 'Normal' && nameOf(bm) !== 'Compatible') return undefined; }
  }
  if ((form.dict.has(N('StructParents')) || form.dict.has(N('StructParent'))) && inner.some((o) => (o.op === 'BDC') && /MCID/.test(o.raw))) return undefined;
  let deep = 0;
  for (const o of inner) { if (o.op === 'q') deep++; else if (o.op === 'Q' && --deep < 0) return undefined; else if ((o.op === 'BI' || o.op === 'EI') && has('ColorSpace')) return undefined; }
  if (deep) return undefined;
  // its resources, under names the page does not use
  const merged = doc.context.obj({}) as PDFDict, names = new Map<string, string>();
  for (const [key, v] of res.entries()) merged.set(key, v);
  for (const cat of new Set(Object.values(NAMED))) {
    const from = own.lookupMaybe(N(cat), PDFDict);
    if (!from) continue;
    const to = doc.context.obj({}) as PDFDict;
    for (const [key, v] of res.lookupMaybe(N(cat), PDFDict)?.entries() ?? []) to.set(key, v);
    for (const [key, v] of from.entries()) {
      let n = 1;
      while (to.has(N(`U${n}${key.decodeText()}`))) n++;
      const nw = N(`U${n}${key.decodeText()}`);
      to.set(nw, v);
      names.set(`${cat} ${key.decodeText()}`, nw.toString());
    }
    merged.set(N(cat), to);
  }
  page.node.set(N('Resources'), merged);
  const body = inner.map((o) => {
    const cat = NAMED[o.op];
    if (!cat) return o.raw;
    const i = o.op === 'Tf' || o.operands.length === 1 ? 0 : o.operands.length - 1, x = o.operands[i];
    const nw = x?.kind === 'name' ? names.get(`${cat} ${N(x.text.slice(1)).decodeText()}`) : undefined;
    return nw ? [...o.operands.map((y, j) => (j === i ? nw : y.text)), o.op].join(' ') : o.raw;
  });
  return `q\n${m.join(' ')} cm\n${bb[0]} ${bb[1]} ${bb[2] - bb[0]} ${bb[3] - bb[1]} re W n\n${body.join('\n')}\nQ`;
}

/** Whether a form inside these operations draws a wanted glyph. */
function holds(doc: PDFDocument, page: PDFPage, res: PDFDict, ops: Operation[], wanted: (g: Glyph) => boolean, depth: number, left: Reading): boolean {
  if (depth > 4) return false;
  const forms = res.lookupMaybe(N('XObject'), PDFDict);
  let ctm: Matrix = [...IDENTITY] as Matrix, looked = 0;
  const stack: Matrix[] = [];
  for (const op of ops) {
    const a = op.operands;
    if (op.op === 'q') stack.push(ctm);
    else if (op.op === 'Q') ctm = stack.pop() ?? ctm;
    else if (op.op === 'cm') ctm = mul([num(a[0], 1), num(a[1]), num(a[2]), num(a[3], 1), num(a[4]), num(a[5])], ctm);
    else if (op.op === 'Do' && ++looked < 200) {
      const f = forms?.lookup(N(a[0]?.text.slice(1) ?? '')), own = f instanceof PDFStream ? f.dict.lookup(N('Resources')) : undefined;
      if (!(f instanceof PDFStream) || !(own instanceof PDFDict) || nameOf(f.dict.lookup(N('Subtype'))) !== 'Form') continue;
      const m = f.dict.lookup(N('Matrix'));
      const src = readForm(f, left);
      if (src === undefined) { if (left.forms < 0 || left.bytes < 0) return false; continue; }
      const all = parseContent(`${ctm.join(' ')} cm ${m instanceof PDFArray ? `${m.asArray().map(String).join(' ')} cm` : ''}\n${src}`);
      if (glyphsOf(doc, page, all, own).glyphs.some(wanted) || holds(doc, page, own, all, wanted, depth + 1, left)) return true;
    }
  }
  return false;
}

export function setPageContent(doc: PDFDocument, page: PDFPage, content: string) {
  page.node.set(N('Contents'), doc.context.register(doc.context.flateStream(fromLatin1(content))));
}
