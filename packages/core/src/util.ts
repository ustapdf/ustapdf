import { PDFPage, rgb, RGB } from '@cantoo/pdf-lib';

/** Error type whose message is safe and useful to show to an AI agent or a user. */
export class PdfToolError extends Error {
  /** likely reason, when it is not obvious from the message */
  why?: string;
  /** what the caller (often an AI agent) should do next */
  next?: string;
  /** for programs: what kind of refusal this is */
  code?: 'restricted' | 'slow';
  constructor(message: string, o: { why?: string; next?: string; code?: 'restricted' | 'slow' } = {}) {
    super(message);
    this.name = 'PdfToolError';
    this.why = o.why;
    this.next = o.next;
    this.code = o.code;
  }
}

/**
 * Parse a human page selection into zero-based page indices.
 * Accepts: "all", "1", "1-3", "2,4,7-9", "odd", "even", "last", "last-2" (third from end),
 * "5-" (5 to end), "-3" (1 to 3). Pages are 1-based in the input.
 */
export function parsePages(spec: string | number | number[] | undefined, pageCount: number): number[] {
  if (spec === undefined || spec === null || spec === '' || spec === 'all') {
    return Array.from({ length: pageCount }, (_, i) => i);
  }
  if (typeof spec === 'number') spec = [spec];
  if (Array.isArray(spec)) {
    return spec.map((p) => checkPage(p, pageCount) - 1);
  }
  const out: number[] = [];
  const resolve = (tok: string): number => {
    tok = tok.trim().toLowerCase();
    if (tok === 'last' || tok === 'end') return pageCount;
    const n = Number(tok);
    if (!Number.isInteger(n)) throw new PdfToolError(`Invalid page "${tok}"`, { next: 'pages are 1-based: "3", "1-3", "2,4,7-9", "odd", "even", "last", "5-" or "all"' });
    return n;
  };
  for (const raw of String(spec).split(/[,;\s]+/).filter(Boolean)) {
    const part = raw.toLowerCase();
    const range = /^(\d+|last|end)?-(\d+|last|end)?$/.exec(part);
    if (part === 'all') {
      for (let i = 0; i < pageCount; i++) out.push(i);
    } else if (part === 'odd' || part === 'even') {
      for (let i = part === 'odd' ? 0 : 1; i < pageCount; i += 2) out.push(i);
    } else if (range && (range[1] || range[2])) {
      const a = range[1] || '1';
      const b = range[2] || 'last';
      const from = checkPage(resolve(a), pageCount);
      const to = checkPage(resolve(b), pageCount);
      const step = from <= to ? 1 : -1;
      for (let p = from; step > 0 ? p <= to : p >= to; p += step) out.push(p - 1);
    } else {
      out.push(checkPage(resolve(part), pageCount) - 1);
    }
  }
  return out;
}

function checkPage(p: number, pageCount: number): number {
  if (!Number.isInteger(p) || p < 1 || p > pageCount) {
    throw new PdfToolError(`Page ${p} is out of range (document has ${pageCount} page${pageCount === 1 ? '' : 's'})`, { next: 'pages are numbered from 1; check the active document with list_documents' });
  }
  return p;
}

export function uniqueSorted(idx: number[]): number[] {
  return [...new Set(idx)].sort((a, b) => a - b);
}

const NAMED_COLORS: Record<string, string> = {
  black: '#000000', white: '#ffffff', red: '#e53935', green: '#2e7d32', blue: '#1e63d6',
  yellow: '#ffeb3b', orange: '#fb8c00', purple: '#8e24aa', pink: '#ec407a', gray: '#808080',
  grey: '#808080', lightgray: '#d3d3d3', darkgray: '#404040', cyan: '#00bcd4', magenta: '#d81b60',
  navy: '#1a237e', teal: '#00897b', brown: '#6d4c41',
};

/** Parse "#rgb", "#rrggbb", "rgb(r,g,b)", [r,g,b] (0-1 or 0-255) or a CSS-like name. */
export function parseColor(c: unknown, fallback = '#000000'): RGB {
  if (c === undefined || c === null || c === '') c = fallback;
  if (Array.isArray(c) && c.length >= 3) {
    const max = Math.max(...c.slice(0, 3).map(Number));
    const d = max > 1 ? 255 : 1;
    return rgb(Number(c[0]) / d, Number(c[1]) / d, Number(c[2]) / d);
  }
  let s = String(c).trim().toLowerCase();
  if (NAMED_COLORS[s]) s = NAMED_COLORS[s];
  const m = /^rgba?\(([^)]+)\)$/.exec(s);
  if (m) {
    const [r, g, b] = m[1].split(',').map((v) => Number(v.trim()));
    return rgb(r / 255, g / 255, b / 255);
  }
  if (s.startsWith('#')) s = s.slice(1);
  if (s.length === 3) s = s.split('').map((ch) => ch + ch).join('');
  if (!/^[0-9a-f]{6}$/.test(s)) throw new PdfToolError(`Invalid color "${String(c)}"`);
  return rgb(parseInt(s.slice(0, 2), 16) / 255, parseInt(s.slice(2, 4), 16) / 255, parseInt(s.slice(4, 6), 16) / 255);
}

export function colorToArray(c: RGB): [number, number, number] {
  return [c.red, c.green, c.blue];
}

/**
 * Visual frame of a page: what a reader actually sees (crop box + /Rotate applied).
 * All public coordinates in UstaPDF use this frame: origin top-left, y grows downward,
 * units are PDF points (1/72 inch). This matches rendered page images, which makes it
 * natural for vision-capable AI models.
 */
export interface PageFrame {
  width: number;
  height: number;
  rotation: number;
  /** visual top-left point -> PDF user space */
  toUser(x: number, yTop: number): { x: number; y: number };
  /** PDF user space -> visual top-left point */
  toVisual(ux: number, uy: number): { x: number; y: number };
  /** visual rect -> user-space bottom-left origin to draw from with rotate=rotation */
  rectOrigin(x: number, yTop: number, h: number): { x: number; y: number };
  /** visual rect -> axis-aligned rect in user space [x1,y1,x2,y2] */
  rectToUser(x: number, yTop: number, w: number, h: number): [number, number, number, number];
}

export function pageFrame(page: PDFPage): PageFrame {
  const box = page.getCropBox();
  const r = (((page.getRotation().angle || 0) % 360) + 360) % 360;
  const W = box.width;
  const H = box.height;
  const vw = r % 180 === 0 ? W : H;
  const vh = r % 180 === 0 ? H : W;
  const blToUser = (vx: number, vyb: number) => {
    switch (r) {
      case 90: return { x: box.x + W - vyb, y: box.y + vx };
      case 180: return { x: box.x + W - vx, y: box.y + H - vyb };
      case 270: return { x: box.x + vyb, y: box.y + H - vx };
      default: return { x: box.x + vx, y: box.y + vyb };
    }
  };
  const userToBl = (ux: number, uy: number) => {
    const dx = ux - box.x;
    const dy = uy - box.y;
    switch (r) {
      case 90: return { x: dy, y: W - dx };
      case 180: return { x: W - dx, y: H - dy };
      case 270: return { x: H - dy, y: dx };
      default: return { x: dx, y: dy };
    }
  };
  return {
    width: vw,
    height: vh,
    rotation: r,
    toUser: (x, yTop) => blToUser(x, vh - yTop),
    toVisual: (ux, uy) => {
      const p = userToBl(ux, uy);
      return { x: p.x, y: vh - p.y };
    },
    rectOrigin: (x, yTop, h) => blToUser(x, vh - yTop - h),
    rectToUser: (x, yTop, w, h) => {
      const a = blToUser(x, vh - yTop - h);
      const b = blToUser(x + w, vh - yTop);
      return [Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x, b.x), Math.max(a.y, b.y)];
    },
  };
}

export type Anchor =
  | 'top-left' | 'top-center' | 'top-right'
  | 'center-left' | 'center' | 'center-right'
  | 'bottom-left' | 'bottom-center' | 'bottom-right';

/** Resolve an anchor preset into a visual top-left position for a box of size w x h. */
export function anchorPosition(anchor: Anchor, frame: { width: number; height: number }, w: number, h: number, margin = 36) {
  const [v, hz] = anchor === 'center' ? ['center', 'center'] : anchor.split('-');
  const x = hz === 'left' ? margin : hz === 'right' ? frame.width - margin - w : (frame.width - w) / 2;
  const y = v === 'top' ? margin : v === 'bottom' ? frame.height - margin - h : (frame.height - h) / 2;
  return { x, y };
}

export const PAGE_SIZES: Record<string, [number, number]> = {
  A3: [841.89, 1190.55], A4: [595.28, 841.89], A5: [419.53, 595.28], A6: [297.64, 419.53],
  B4: [708.66, 1000.63], B5: [498.9, 708.66], LETTER: [612, 792], LEGAL: [612, 1008],
  TABLOID: [792, 1224], EXECUTIVE: [521.86, 756],
};

export function resolvePageSize(size: string | [number, number] | undefined, fallback: [number, number] = PAGE_SIZES.A4): [number, number] {
  if (!size) return fallback;
  if (Array.isArray(size)) return size;
  const m = /^(\w+?)(?:[-_ ]?(landscape|portrait))?$/i.exec(size.trim());
  const key = (m?.[1] ?? size).toUpperCase();
  const dims = PAGE_SIZES[key];
  if (!dims) throw new PdfToolError(`Unknown page size "${size}". Use one of ${Object.keys(PAGE_SIZES).join(', ')} (optionally "-landscape") or [width, height] in points.`);
  return m?.[2]?.toLowerCase() === 'landscape' ? [dims[1], dims[0]] : [...dims] as [number, number];
}

export function toBase64(bytes: Uint8Array): string {
  const g = globalThis as any;
  if (g.Buffer) return g.Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  if (typeof (bytes as any).toBase64 === 'function') return (bytes as any).toBase64();
  // in pieces that end on a whole group of 3 bytes: letter by letter, 40 MB took a gigabyte and most of a minute
  const parts: string[] = [], step = 3 * 8192;
  for (let i = 0; i < bytes.length; i += step) parts.push(btoa(String.fromCharCode.apply(null, bytes.subarray(i, i + step) as unknown as number[])));
  return parts.join('');
}

export function fromBase64(s: string): Uint8Array {
  s = s.replace(/^data:[^,]*,/, '');
  const g = globalThis as any;
  if (g.Buffer) return new Uint8Array(g.Buffer.from(s, 'base64'));
  if (typeof (Uint8Array as any).fromBase64 === 'function') { try { return (Uint8Array as any).fromBase64(s); } catch { /* the older way reads a little more, or says what is wrong */ } }
  const bin = atob(s.replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export type ImageKind = 'png' | 'jpg';

export function detectImage(bytes: Uint8Array): ImageKind {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'jpg';
  throw new PdfToolError('Unsupported image format: only PNG and JPEG can be embedded');
}

export function isPdf(bytes: Uint8Array): boolean {
  const head = new TextDecoder().decode(bytes.subarray(0, 1024));
  return head.includes('%PDF-');
}

export function round(n: number, d = 1): number {
  const f = 10 ** d;
  return Math.round(n * f) / f;
}

const latin1 = new TextDecoder('latin1');
const sigCache = new WeakMap<Uint8Array, number>();
const BYTE_RANGE = [...'/ByteRange'].map((c) => c.charCodeAt(0));

/**
 * Number of digital signatures in a PDF (filled /ByteRange arrays), found by a byte scan so it
 * is cheap enough to run around every edit: only the bytes after each "/ByteRange" are decoded,
 * never the whole file. Cached per byte array.
 */
export function countSignatures(bytes: Uint8Array): number {
  const hit = sigCache.get(bytes);
  if (hit !== undefined) return hit;
  let n = 0;
  for (let i = bytes.indexOf(0x2f); i >= 0; i = bytes.indexOf(0x2f, i + 1)) {
    let k = 1;
    while (k < BYTE_RANGE.length && bytes[i + k] === BYTE_RANGE[k]) k++;
    if (k < BYTE_RANGE.length) continue;
    const m = /^\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(latin1.decode(bytes.subarray(i, i + 160)));
    if (m && Number(m[2]) > 0 && Number(m[4]) > 0) n++;
  }
  sigCache.set(bytes, n);
  return n;
}

const pageCounts = new WeakMap<Uint8Array, number>();
/** Remember the page count of bytes just written by pdf-lib, so nothing parses them again to count. */
export function notePageCount(bytes: Uint8Array, n: number) { pageCounts.set(bytes, n); }
export function knownPageCount(bytes: Uint8Array): number | undefined { return pageCounts.get(bytes); }

/**
 * Cheap look at the end of a PDF for signs of truncation: a missing %%EOF, a missing or
 * out-of-range startxref, or one that does not point at a cross-reference section.
 * pdf-lib ignores all of these and may then open the file with pages missing.
 */
export function tailProblems(bytes: Uint8Array): string[] {
  const tailStart = Math.max(0, bytes.length - 2048);
  const tail = latin1.decode(bytes.subarray(tailStart));
  const out: string[] = [];
  if (!/%%EOF\s*$/.test(tail.slice(-1024))) out.push('the file does not end with %%EOF');
  const sx = /startxref\s+(\d+)\s*(?:%%EOF[\s\S]*)?$/.exec(tail);
  if (!sx) out.push('there is no startxref at the end');
  else {
    const off = Number(sx[1]);
    if (off >= bytes.length) out.push('startxref points past the end of the file');
    else {
      const at = latin1.decode(bytes.subarray(off, off + 40)).replace(/^\s+/, '');
      if (!/^(xref|\d+\s+\d+\s+obj)/.test(at)) out.push('startxref does not point at a cross-reference section');
    }
  }
  return out;
}

/** True when `after` keeps `before` byte for byte as its start (an incremental update). */
export function isIncrementalOf(before: Uint8Array, after: Uint8Array): boolean {
  if (after.byteLength < before.byteLength) return false;
  for (let i = 0; i < before.byteLength; i++) if (before[i] !== after[i]) return false;
  return true;
}

/**
 * A regular expression written by the caller, checked before it is used: short, and without a repeated group
 * that itself repeats ("(a+)+", "(.*)*"), the shape that makes a search take forever on an ordinary text.
 */
export function userRegex(source: string, flags: string): RegExp {
  if (source.length > 1000) throw new PdfToolError('The regular expression is too long (1000 characters at most)');
  const bare = source.replace(/\\./g, 'x').replace(/\[[^\]]*\]/g, 'x');
  if (/\((?:[^()]|\([^()]*\))*[+*}](?:[^()]|\([^()]*\))*\)\s*(?:[+*]|\{\d*,\d*\})/.test(bare)) {
    throw new PdfToolError('This regular expression repeats a group that already repeats, which can take forever', { next: 'write it without nesting + or * (for example "a+" in place of "(a+)+")' });
  }
  try { return new RegExp(source, flags); } catch (err: any) { throw new PdfToolError(`Invalid regular expression: ${err.message}`); }
}

/** TeX faces say their style in two or three letters: CMTI10, SFBX1200, CMMIB10. (CMSY and CMEX carry a slant in the file, but their signs stand upright.) */
const TEX_ITALIC = /^(?:CM(?:TI|BXTI|SL|BXSL|MIB?|SSI|SSQI|ITT|SLTT|U|FI|FIB)|(?:SF|EC|TC|LA)(?:TI|BI|SL|BL|SI|SO|IT|ST))\d+$/i;
const TEX_BOLD = /^(?:CM(?:BX|BXTI|BXSL|B|MIB|BSY|SSBX|SSDC|BXCSC)|(?:SF|EC|TC|LA)(?:BX|BI|BL|RB|XC|SX|SO))\d+$/i;

/** Bold and italic as a font's name gives them away: "Arial,BoldItalic", "NimbusRomNo9L-MediItal", "CMTI10". */
export function faceStyle(name: string | undefined): { bold: boolean; italic: boolean } {
  const n = (name ?? '').replace(/^[A-Z]{6}\+/, '');
  return {
    bold: /bold|black|heavy|demi|-bd\b|,bd?\b|ultra(?!-?light)/i.test(n) || /[-a-z]Medi(?![a-z])/.test(n) || TEX_BOLD.test(n),
    italic: /italic|oblique|slant|-it\b|,i\b/i.test(n) || /[-a-z](?:Ital|Obli)(?![a-z])/.test(n) || TEX_ITALIC.test(n),
  };
}

/** The codes of the TeX fonts below the letters, for files that do not say what they stand for. */
const TEX_CODES: [RegExp, string[]][] = [[/^(CMMI|LMMathIt)/i, [...'\u0393\u0394\u0398\u039b\u039e\u03a0\u03a3\u03a5\u03a6\u03a8\u03a9\u03b1\u03b2\u03b3\u03b4\u03f5\u03b6\u03b7\u03b8\u03b9\u03ba\u03bb\u03bc\u03bd\u03be\u03c0\u03c1\u03c3\u03c4\u03c5\u03d5\u03c7']], [/^(CMB?SY|LMMathSy)/i, [...'\u2212\u22c5\u00d7\u2217\u00f7\u22c4\u00b1\u2213\u2295\u2296\u2297\u2298\u2299\u25cb\u2218\u2022\u224d\u2261\u2286\u2287\u2264\u2265\u2aaf\u2ab0\u223c\u2248\u2282\u2283\u226a\u226b\u227a\u227b']],
  [/^CM(R|BX|B|TI|SL|SS|SSBX|SSI|BXTI|BXSL|CSC|DUNH)\d/i, [...'\u0393\u0394\u0398\u039b\u039e\u03a0\u03a3\u03a5\u03a6\u03a8\u03a9', 'ff', 'fi', 'fl', 'ffi', 'ffl', ...'\u0131\u0237`\u00b4\u02c7\u02d8\u00af\u02da\u00b8\u00df\u00e6\u0153\u00f8\u00c6\u0152\u00d8']]];

export const texSign = (face: string, code: number): string | undefined => TEX_CODES.find(([re]) => re.test(face))?.[1][code];

/** Text of a TeX font whose signs came as bare codes, because the file does not say what they are: "for small \x0f" is "for small \u03f5". */
export function texText(fontName: string | undefined, s: string): string {
  if (!fontName || !/[\u0000-\u001f]/.test(s)) return s;
  const face = fontName.replace(/^[A-Z]{6}\+/, '');
  // (\u03d5: named phi in these fonts, as in the files that do say it)
  return s.replace(/[\u0000-\u001f]/g, (c) => (texSign(face, c.charCodeAt(0)) ?? c).replace('\u03d5', '\u03c6'));
}
