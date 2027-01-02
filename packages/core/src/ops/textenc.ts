/*
 * Text that copies as garbage: fonts that do not say which character each code is.
 *
 * A simple font (Type1, TrueType, Type3) without a ToUnicode map leaves readers to guess the text
 * from the glyph names or the encoding. When the names mean nothing ("/C41", "/g17") or the
 * generator used its own code layout, the page looks right but copy, search and text extraction
 * give nonsense. Mainframe statements in IBM EBCDIC are the common case ("TALIMAT" copies as
 * "ãÁÓÉÔÁã"), but the same happens with custom codes, odd subsets and other languages.
 *
 * The fix does not depend on the code layout. Each code of the suspect fonts gets a private marker
 * character, the pages are read with OCR, and every OCR word is paired with the marked glyphs that
 * sit inside it: a word of the same length is one vote per glyph for what that glyph is. The votes
 * become a ToUnicode map on each font, which every reader then uses; the page looks the same.
 * Known layouts (EBCDIC 037) are only a first guess for codes that no word voted on.
 *
 * Composite fonts have the same fault in another form: a Type0 font with Identity encoding and no
 * ToUnicode map writes glyph numbers, and readers take each number for a character ("Natural" copies
 * as "1DWXUDO", digits vanish). Here the font file itself often settles the matter: its cmap table,
 * or, when the producer cut that table out, the order of its glyphs. TrueType fonts keep their first
 * 258 glyphs in one standard order (the Macintosh set), and whether a font does shows in its shapes
 * and widths. What the font file says needs no OCR and is not open to its misreadings; only codes
 * beyond it are learned from the page.
 */
import { readWords } from './ocrchoice.js';
import { PdfToolError } from '../util.js';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFString, decodePDFRawStream } from '@cantoo/pdf-lib';
import fontkit from '@cantoo/fontkit';
import type { Engine } from '../engine.js';

/** EBCDIC 037: the first guess when a document's codes look like it. */
const EBCDIC: Record<number, string> = (() => {
  const m: Record<number, string> = {};
  const run = (from: number, chars: string) => { for (let i = 0; i < chars.length; i++) m[from + i] = chars[i]; };
  run(0x81, 'abcdefghi'); run(0x91, 'jklmnopqr'); run(0xa2, 'stuvwxyz');
  run(0xc1, 'ABCDEFGHI'); run(0xd1, 'JKLMNOPQR'); run(0xe2, 'STUVWXYZ');
  run(0xf0, '0123456789');
  run(0x4b, '.<(+|&'); run(0x5a, '!$*);'); run(0x60, '-/'); run(0x6b, ',%_>?'); run(0x7a, ':#@\'="');
  Object.assign(m, { 0x40: ' ', 0x48: 'ç', 0x68: 'Ç', 0xcc: 'ö', 0xec: 'Ö', 0xdc: 'ü', 0xfc: 'Ü' });
  return m;
})();
const isEbcdicLetter = (c: number) => (c >= 0x81 && c <= 0x89) || (c >= 0x91 && c <= 0x99) || (c >= 0xa2 && c <= 0xa9) || (c >= 0xc1 && c <= 0xc9) || (c >= 0xd1 && c <= 0xd9) || (c >= 0xe2 && c <= 0xe9);
const isAsciiLetter = (c: number) => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);

/** `spacers`: codes drawn far narrower than the font's letters, used to nudge glyphs apart (no text) */
/**
 * `shapes`: for Type3 fonts, a fingerprint of each glyph's drawing. Mainframe generators make one
 * font per typeface and size; the same letter in two of them is the same drawing, so what is
 * learned for it in one font holds in all of them.
 */
interface FontInfo {
  ref: PDFRef; dict: PDFDict; codes: number[]; spacers: Set<number>; widths: Map<number, number>; shapes: Map<number, string>;
  /** a composite font: its codes are two bytes */
  wide?: boolean;
  /** what the font file itself says each code is (its cmap, or the standard order of its glyphs) */
  own?: Map<number, string>;
  /** a first guess for codes no word voted on: the part of the standard order the font gives no proof of */
  guess?: Map<number, string>;
}

/**
 * What looking at the fonts of one document may take. The check runs whenever a file is opened, and a small file
 * can ask for a lot: a compressed font that unpacks to gigabytes, thousands of fonts that share one long table.
 */
class Budget {
  private left = 6e6; private bytes = 96e6; private files = new Map<PDFRawStream, Uint8Array | undefined>();
  /** false when the steps are used up: no more fonts are looked at */
  spend(n: number): boolean { this.left -= n; return this.left > 0; }
  /** An unpacked stream, or undefined when it is larger than `max`. Read once however many fonts share it. */
  unpack(s: PDFRawStream, max: number): Uint8Array | undefined {
    if (this.files.has(s)) return this.files.get(s);
    if (!this.spend(50)) return undefined;
    // piece by piece: asked for the limit at once, the decoder sets that much memory aside for every glyph
    const from = decodePDFRawStream(s), limit = Math.min(max, this.bytes), pieces: Uint8Array[] = [];
    let n = 0;
    while (n <= limit) { const p = from.getBytes(PIECE); if (!p.length) break; pieces.push(new Uint8Array(p)); n += p.length; }
    this.bytes -= n;
    let ok: Uint8Array | undefined;
    if (n <= limit) { ok = new Uint8Array(n); let at = 0; for (const p of pieces) { ok.set(p, at); at += p.length; } }
    this.files.set(s, ok);
    return ok;
  }
}
const PIECE = 16384, FONT_FILE = 48e6, GLYPH = 1e6, CMAP = 2e6; // bytes, unpacked

/** FNV-1a of a glyph drawing, with the font matrix (same drawing, other scale = other glyph size). */
function fingerprint(bytes: Uint8Array, matrix: string): string {
  let h = 0x811c9dc5;
  for (const b of bytes) h = Math.imul(h ^ b, 0x01000193);
  return `${matrix}:${bytes.length}:${(h >>> 0).toString(36)}`;
}

/** Simple fonts without a ToUnicode map, with the codes they define. */
function suspectFonts(doc: PDFDocument, budget = new Budget()): FontInfo[] {
  const fonts: FontInfo[] = [];
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFDict) || obj.get(PDFName.of('Type')) !== PDFName.of('Font') || obj.get(PDFName.of('ToUnicode'))) continue;
    const sub = obj.get(PDFName.of('Subtype'));
    if (sub !== PDFName.of('Type3') && sub !== PDFName.of('Type1') && sub !== PDFName.of('TrueType') && sub !== PDFName.of('MMType1')) continue;
    const codes = new Set<number>();
    const names = new Map<number, PDFName>();
    const enc = obj.lookup(PDFName.of('Encoding')); // a dictionary, or just the name of a standard encoding
    const diffs = enc instanceof PDFDict ? enc.lookup(PDFName.of('Differences')) : undefined;
    if (diffs instanceof PDFArray) {
      let code = 0;
      if (!budget.spend(diffs.size())) break;
      for (let i = 0; i < diffs.size(); i++) {
        const v = diffs.get(i);
        if (v instanceof PDFNumber) code = v.asNumber();
        else if (v instanceof PDFName) { names.set(code, v); codes.add(code++); }
      }
    }
    const shapes = new Map<number, string>();
    /** Type3 glyphs that draw nothing readable */
    const flat = new Set<number>();
    const procs = obj.lookup(PDFName.of('CharProcs'));
    if (procs instanceof PDFDict) {
      const matrix = String(obj.lookup(PDFName.of('FontMatrix')) ?? '');
      for (const [code, name] of names) {
        const st = procs.lookup(name);
        if (!(st instanceof PDFRawStream)) continue;
        try {
          const bytes = budget.unpack(st, GLYPH);
          if (!bytes || !budget.spend(bytes.length / 8)) continue;
          shapes.set(code, fingerprint(bytes, matrix));
          const head = new TextDecoder('latin1').decode(bytes.subarray(0, 160));
          const m = /(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+d1/.exec(head);
          // blank: nothing drawn after d0/d1, or a d1 box at most one unit tall
          const rest = new TextDecoder('latin1').decode(bytes).replace(/^[\s\S]*?\bd[01]\b/, '').trim();
          if (!rest || (m && Math.abs(+m[6] - +m[4]) <= 1)) flat.add(code);
        } catch { /* unreadable glyph */ }
      }
    }
    const fc = obj.lookup(PDFName.of('FirstChar')), first = fc instanceof PDFNumber ? fc.asNumber() : 0;
    const wa = obj.lookup(PDFName.of('Widths')), widths = wa instanceof PDFArray ? wa : undefined;
    const width = new Map<number, number>();
    if (widths) for (let i = 0; i < Math.min(widths.size(), 256); i++) { /* one-byte codes */ const wv = widths.lookup(i), w = wv instanceof PDFNumber ? wv.asNumber() : 0; if (w) { codes.add(first + i); width.set(first + i, w); } }
    const list = [...codes].filter((c) => c >= 0 && c < 256).sort((a, b) => a - b);
    const ws = [...width.values()].sort((a, b) => a - b), median = ws[ws.length >> 1] ?? 0;
    // spacers: Type3 glyphs that draw nothing and are narrow; other fonts: far narrower than any letter
    // (a wide title font's "ı" can be a tenth of its median width, so width alone is not enough there)
    const narrow = (c: number, share: number) => median > 0 && width.has(c) && width.get(c)! < median * share;
    const spacers = new Set(list.filter((c) => (shapes.size ? flat.has(c) && narrow(c, 0.15) : narrow(c, 0.06))));
    if (list.length) fonts.push({ ref, dict: obj, codes: list, spacers, widths: width, shapes });
  }
  return fonts;
}

/* ---------------------------------------------------------------- composite fonts */

/** Mac Roman 0x80-0xFF: glyphs 98-225 of the standard TrueType glyph order follow it. */
const MAC_HIGH = 'ÄÅÇÉÑÖÜáàâäãåçéèêëíìîïñóòôöõúùûü†°¢£§•¶ß®©™´¨≠ÆØ∞±≤≥¥µ∂∑∏π∫ªºΩæø¿¡¬√ƒ≈∆«»…\u00a0ÀÃÕŒœ–—“”‘’÷◊ÿŸ⁄¤‹›\ufb01\ufb02‡·‚„‰ÂÊÁËÈÍÎÏÌÓÔ\uf8ffÒÚÛÙıˆ˜¯˘˙˚¸˝˛ˇ';
/** …and glyphs 226-257 */
const MAC_REST = 'ŁłŠšŽž¦ÐðÝýÞþ−×¹²³½¼¾₣ĞğİŞşĆćČčđ';
/**
 * The fonts of Windows keep that order without its no-break space: from glyph 172 on, everything stands one
 * earlier. Up to glyph 257 they all agree; what follows is the order of Arial, Times New Roman and Courier
 * New (Greek, Cyrillic, more marks; \0: a glyph that says nothing as text).
 */
const WINDOWS = 'ÀÃÕŒœ–—“”‘’÷◊ÿŸ⁄€‹›ﬁﬂ‡∙‚„‰ÂÊÁËÈÍÎÏÌÓÔ·ÚÛÙıˆ˜ˉ˘˙˚¸˝˛ˇŁłŠšŽž¦ÐðÝýÞþ−×¹²³½¼¾₣ĞğİŞşĆćČčđ¯·ĂăĄąĎďĐĘęĚěĹĺĽľĿŀŃńŇňŐőŔŕŘřŚśŢţŤťŮůŰűŹźŻżΓΘΦαδεστφ‗‼ⁿ₧←↑→↓↔↕↨∟∩≡⌂⌐⌠⌡\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0\0■▬▲►▼◄○◘◙☺☻☼♀♂♠♣♥♦♪♫Ĳĳŉ′″℅ℓ□▪▫●◦ĀāĈĉĊċĒēĔĕĖėĜĝĠġĢģĤĥĦħĨĩĪīĬĭĮįĴĵĶķĸĻļŅņŊŋŌōŎŏŖŗŜŝŦŧŨũŪūŬŭŲųŴŵŶŷſǺǻǼǽǾǿ·ẀẁẂẃẄẅỲỳ‛‾₤℮⅛⅜⅝⅞\0\0΄΅ΆΈΉΊΌΎΏΐΑΒΔΕΖΗΙΚΛΜΝΞΟΠΡΣΤΥΧΨΩΪΫάέήίΰβγζηθικλμνξορςυχψωϊϋόύώЁЂЃЄЅІЇЈЉЊЋЌЎЏАБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯабвгдежзийклмнопрстуфхцч';
/** Times as it comes with the Mac (not Times New Roman), past the standard order. */
const MAC_TIMES = /[/+]Times(-(Roman|Bold|Italic|BoldItalic))?$/;
const MAC_TIMES_MORE = new Map<number, string>([[395, '\u0394'], [440, '\u00b7'], [564, '\u2260'], [572, '\u221a'], [574, '\u2248'], [581, '\u00b0C'], [582, '\u00b0F'],
  ...[...'\u03b1\u03b2\u03b3\u03b4\u03b5\u03b6\u03b7\u03b8\u03b9\u03ba\u03bb\u03bc\u03bd\u03be\u03bf\u03c0\u03c1\u03c3\u03c4\u03c5\u03c6\u03c7\u03c8\u03c9'].map((c, i) => [416 + i, c] as [number, string])]);
/** What a glyph of the standard order is, as text: ligatures as their letters, the no-break space as a space. */
function standardGlyph(g: number, windows = false): string | undefined {
  const w = windows && g >= 172 ? WINDOWS[g - 172] : undefined;
  if (windows && g >= 172) return !w || w === '\0' ? undefined : w === '\ufb01' ? 'fi' : w === '\ufb02' ? 'fl' : w;
  const ch = g >= 3 && g <= 97 ? String.fromCharCode(g + 29) : g >= 98 && g <= 225 ? MAC_HIGH[g - 98] : g >= 226 && g <= 257 ? MAC_REST[g - 226] : undefined;
  return ch === '\ufb01' ? 'fi' : ch === '\ufb02' ? 'fl' : ch === '\u00a0' ? ' ' : ch === '\uf8ff' ? undefined : ch;
}

/** `drawn`: the glyph is in use (it draws something; the space does not). `outlines`: false when only the widths the PDF lists are known. */
interface Sfnt { glyphs: number; advance: (g: number) => number; drawn: (g: number) => boolean; outlines: boolean; hasCmap: boolean }
/** The few tables of a TrueType file that say how many glyphs it has, how wide each is and whether it draws anything. */
function readSfnt(b: Uint8Array): Sfnt | undefined {
  try {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const tables = new Map<string, number>();
    for (let i = 0, n = dv.getUint16(4); i < n; i++) tables.set(String.fromCharCode(...b.subarray(12 + i * 16, 16 + i * 16)), dv.getUint32(12 + i * 16 + 8));
    const head = tables.get('head'), maxp = tables.get('maxp'), hhea = tables.get('hhea'), hmtx = tables.get('hmtx'), loca = tables.get('loca');
    if (head === undefined || maxp === undefined || hhea === undefined || hmtx === undefined || loca === undefined) return undefined;
    const glyphs = dv.getUint16(maxp + 4), long = dv.getInt16(head + 50) === 1, metrics = dv.getUint16(hhea + 34);
    const at = (g: number) => (long ? dv.getUint32(loca + g * 4) : dv.getUint16(loca + g * 2) * 2);
    return {
      glyphs, hasCmap: tables.has('cmap'), outlines: true,
      advance: (g) => dv.getUint16(hmtx + Math.min(g, metrics - 1) * 4),
      drawn: (g) => at(g) !== at(g + 1),
    };
  } catch { return undefined; }
}

/**
 * How far a font keeps the standard order of glyphs: 258 (all of it), 98 (the ASCII part), 0 (it does
 * not), or 1: too few of its glyphs are in use to prove the order, and nothing they show is against it.
 * The order shows without knowing a single character: glyph 3 is the space (nothing drawn, some width),
 * the digits are equally wide, and the letters and marks that are narrow in every text face (i, l,
 * period, comma) are narrower than m, W and the digits. Only glyphs that draw something are compared:
 * a font cut down to what a document uses keeps the numbers of its glyphs and empties the unused ones.
 * Symbol fonts, and fonts whose glyphs were renumbered, fail this; so does a font with too few glyphs
 * left to tell (it is then learned from the page). A font file of another kind (CFF) is judged by the
 * widths the PDF lists for its codes: the same order, the same proof, except that of the empty space.
 */
function standardOrder(f: Sfnt): number {
  try {
    if (f.glyphs < 98 || f.advance(3) <= 0 || (f.outlines && f.drawn(3))) return 0;
    const g = (ch: string) => ch.charCodeAt(0) - 29, has = (ch: string) => f.drawn(g(ch)), a = (ch: string) => f.advance(g(ch));
    const digits = [...'0123456789'].filter(has);
    if (digits.length < 2 || digits.some((d) => a(d) !== a(digits[0]))) return 0;
    const digit = a(digits[0]);
    const pairs = ([['i', 'm'], ['l', 'm'], ['i', 'W'], ['l', 'w'], ['.', '0'], [',', '0'], ['I', 'M'], ['t', 'n'], ['r', 'o'], ['j', 'h']] as const).filter(([x, y]) => has(x) && (y === '0' || has(y)));
    const narrower = pairs.filter(([x, y]) => a(x) < (y === '0' ? digit : a(y))).length;
    const mono = pairs.every(([x, y]) => a(x) === (y === '0' ? digit : a(y)));
    if (!(narrower === pairs.length || mono)) return 0;
    if (pairs.length < 4) return 1;
    // the rest of the order: its no-break space is glyph 172, as wide as the space and as empty
    return f.glyphs >= 258 && f.advance(172) === f.advance(3) && (f.outlines ? !f.drawn(172) : f.drawn(172)) ? 258 : 98;
  } catch { return 0; }
}

/**
 * How many characters the cmap table names; 0 when it cannot be true. A few bytes can claim the range 0 to 4 billion, and
 * the font library would write all of them out.
 */
function cmapSize(b: Uint8Array): number {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength), kind = dv.getUint32(0);
  if (kind !== 0x00010000 && kind !== 0x74727565 /* true */ && kind !== 0x4f54544f /* OTTO */) return 0; // no packed font, no collection
  let cmap = 0;
  for (let i = 0, n = dv.getUint16(4); i < n; i++) if (dv.getUint32(12 + i * 16) === 0x636d6170) cmap = dv.getUint32(12 + i * 16 + 8);
  if (!cmap) return 0;
  const subs = dv.getUint16(cmap + 2);
  if (subs > 64) return 0;
  let all = 0;
  for (let s = 0; s < subs; s++) {
    const at = cmap + dv.getUint32(cmap + 4 + s * 8 + 4), format = dv.getUint16(at);
    let count = 0;
    if (format === 4) {
      const segs = dv.getUint16(at + 6) >> 1;
      for (let i = 0; i < segs && count <= 0x20000; i++) count += Math.max(0, dv.getUint16(at + 14 + i * 2) - dv.getUint16(at + 16 + segs * 2 + i * 2) + 1);
    } else if (format === 12 || format === 13) {
      const groups = dv.getUint32(at + 12);
      if (groups > 0x20000) return 0;
      for (let i = 0; i < groups && count <= 0x20000; i++) count += Math.max(0, dv.getUint32(at + 16 + i * 12 + 4) - dv.getUint32(at + 16 + i * 12) + 1);
    } else if (format === 10) count = dv.getUint32(at + 16);
    if (count > 0x20000) return 0;
    all = Math.max(all, count, 256);
  }
  return all;
}

/** Glyph number to character from the font's own cmap table (private-use codes say nothing and are left out). */
function cmapOf(bytes: Uint8Array, budget: Budget): Map<number, string> | undefined {
  try {
    const size = cmapSize(bytes);
    if (!size || !budget.spend(size * 2 + 5000)) return undefined;
    const fk: any = (fontkit as any).create(bytes);
    const out = new Map<number, string>();
    for (const cp of [...(fk.characterSet as number[])].sort((a, b) => a - b)) {
      if (cp < 0x20 || (cp >= 0xe000 && cp <= 0xf8ff) || cp >= 0xf0000) continue;
      const g = fk.glyphForCodePoint(cp)?.id;
      if (g && !out.has(g)) out.set(g, cp === 0xa0 ? ' ' : String.fromCodePoint(cp));
    }
    return out.size ? out : undefined;
  } catch { return undefined; }
}

const pdfText = (v: unknown) => (v instanceof PDFString || v instanceof PDFHexString ? v.decodeText() : '');

/**
 * Composite fonts whose text cannot be right: Identity encoding, no ToUnicode map, and no character
 * collection a reader knows (Adobe-Japan1 and its like). Their codes are glyph numbers.
 */
function compositeFonts(doc: PDFDocument, budget = new Budget()): FontInfo[] {
  const fonts: FontInfo[] = [], unproven = new Set<FontInfo>(), cmaps = new Map<Uint8Array, Map<number, string> | undefined>();
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    try {
      if (!(obj instanceof PDFDict) || obj.get(PDFName.of('Type')) !== PDFName.of('Font') || obj.get(PDFName.of('Subtype')) !== PDFName.of('Type0') || obj.get(PDFName.of('ToUnicode'))) continue;
      const enc = obj.lookup(PDFName.of('Encoding'));
      if (enc !== PDFName.of('Identity-H') && enc !== PDFName.of('Identity-V')) continue;
      const kids = obj.lookup(PDFName.of('DescendantFonts')), cid = kids instanceof PDFArray ? kids.lookup(0) : undefined;
      if (!(cid instanceof PDFDict)) continue;
      const info = cid.lookup(PDFName.of('CIDSystemInfo'));
      if (info instanceof PDFDict && pdfText(info.lookup(PDFName.of('Registry'))) === 'Adobe' && /^(GB1|CNS1|Japan1|Korea1|KR)$/.test(pdfText(info.lookup(PDFName.of('Ordering'))))) continue;
      const truetype = cid.get(PDFName.of('Subtype')) === PDFName.of('CIDFontType2');
      // a table from code to glyph: the codes mean something else than glyph numbers, perhaps characters
      const toGid = cid.lookup(PDFName.of('CIDToGIDMap'));
      if (truetype && toGid !== undefined && toGid !== PDFName.of('Identity')) continue;
      const widths = new Map<number, number>();
      const w = cid.lookup(PDFName.of('W'));
      if (w instanceof PDFArray) for (let i = 0; i < w.size();) {
        if (!budget.spend(1)) return []; // made to keep a reader busy
        const first = w.lookup(i), next = w.lookup(i + 1);
        if (!(first instanceof PDFNumber)) break;
        if (next instanceof PDFArray) { if (!budget.spend(next.size())) return []; for (let k = 0; k < next.size(); k++) { const v = next.lookup(k); if (v instanceof PDFNumber) widths.set(first.asNumber() + k, v.asNumber()); } i += 2; }
        else { const v = w.lookup(i + 2); if (next instanceof PDFNumber && v instanceof PDFNumber) { const from = Math.max(0, first.asNumber()), to = Math.min(next.asNumber(), 0xffff); if (!budget.spend(Math.max(0, to - from))) return []; for (let c = from; c <= to; c++) widths.set(c, v.asNumber()); } i += 3; }
      }
      let own: Map<number, string> | undefined, guess: Map<number, string> | undefined, glyphs = 0, maybe = false;
      const fd = cid.lookup(PDFName.of('FontDescriptor')), file = truetype && fd instanceof PDFDict ? fd.lookup(PDFName.of('FontFile2')) : undefined;
      const bytes = file instanceof PDFRawStream ? budget.unpack(file, FONT_FILE) : undefined;
      const sfnt = bytes ? readSfnt(bytes) : undefined;
      if (sfnt) glyphs = sfnt.glyphs;
      if (bytes && sfnt?.hasCmap) {
        if (!cmaps.has(bytes)) cmaps.set(bytes, budget.spend(bytes.length / 50) ? cmapOf(bytes, budget) : undefined);
        const read = cmaps.get(bytes);
        if (read) { if (!budget.spend(read.size)) return []; own = new Map(read); }
      }
      if (!own) {
        // no TrueType file to look into: the widths the PDF lists for the codes
        const shape: Sfnt | undefined = sfnt ?? (widths.size ? { glyphs: 0x10000 /* not known: the file is not read */, hasCmap: false, outlines: false, advance: (g) => widths.get(g) ?? 0, drawn: (g) => widths.has(g) } : undefined);
        const upTo = shape ? standardOrder(shape) : 0;
        if (upTo === 1) maybe = true;
        else if (upTo) {
          own = new Map();
          // glyph 172: a space of its own in the standard order; in the fonts of Windows it is \u00c0, as wide as A
          const windows = upTo < 258 && !(shape!.advance(172) === shape!.advance(3) && shape!.advance(3) !== shape!.advance(36));
          const end = windows && /Arial|Times|Courier/i.test(String(obj.get(PDFName.of('BaseFont')))) ? 172 + WINDOWS.length : 258;
          for (let g = 3; g < end; g++) { const ch = standardGlyph(g, windows); if (!ch) continue; if (g < upTo) own.set(g, ch); else (guess ??= new Map()).set(g, ch); }
        }
      }
      if (!budget.spend(Math.min(glyphs, 4096) + (own?.size ?? 0))) return [];
      // the codes the font defines: those it gives a width, or every glyph of its file when it names none
      const codes = new Set<number>(widths.size ? widths.keys() : Array.from({ length: Math.min(glyphs, 4096) }, (_, g) => g));
      for (const c of own?.keys() ?? []) codes.add(c);
      for (const c of guess?.keys() ?? []) codes.add(c);
      const list = [...codes].filter((c) => c > 0 && c <= 0xffff).sort((a, b) => a - b);
      if (list.length) { fonts.push({ ref, dict: obj, codes: list, spacers: new Set(), widths, shapes: new Map(), wide: true, own, guess }); if (maybe) unproven.add(fonts[fonts.length - 1]); }
    } catch { /* a font that cannot be read is left alone */ }
  }
  // A font with only a few glyphs in use cannot prove its order by itself. Where other fonts of the document
  // have proved theirs, the same producer wrote it the same way: the standard order is its first guess
  // (what OCR reads on the page still goes before it).
  if (fonts.some((f) => f.own)) for (const f of unproven) {
    f.guess = new Map();
    const mac = MAC_TIMES.test(String(f.dict.get(PDFName.of('BaseFont'))));
    for (let g = 3; g < 258; g++) { const ch = standardGlyph(g, !mac); if (ch) f.guess.set(g, ch); }
  }
  // the marks and Greek letters of the Mac's Times: OCR takes them for Latin letters
  for (const f of fonts) if ((f.own || f.guess) && !(f.own && f.own.size && [...f.own.keys()].some((g) => g > 257)) && MAC_TIMES.test(String(f.dict.get(PDFName.of('BaseFont'))))) {
    f.own ??= new Map();
    for (const [g, ch] of MAC_TIMES_MORE) f.own.set(g, ch);
  }
  return fonts;
}

/** Codes of these fonts look like EBCDIC: EBCDIC space and many EBCDIC letter codes, few ASCII ones. */
function looksEbcdic(fonts: FontInfo[]): boolean {
  const all = new Set(fonts.flatMap((f) => f.codes));
  const ebc = [...all].filter(isEbcdicLetter).length, ascii = [...all].filter(isAsciiLetter).length;
  return all.has(0x40) && ebc >= 8 && ebc >= ascii;
}

/** Characters that real text rarely has: controls, private use, replacement, Latin-1 symbols. */
const ODD = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u00a1-\u00bf\u00d7\u00f7\ue000-\uf8ff\ufffd]/gu;

/** Share of odd characters in the extracted text of the first pages (0 when there is little text). */
async function oddShare(engine: Engine, bytes: Uint8Array, pages = 3): Promise<number> {
  let odd = 0, all = 0;
  const n = Math.min(pages, await engine.pageCount(bytes));
  for (let p = 1; p <= n; p++) {
    const t = (await engine.pageText(bytes, p)).text.replace(/\s+/g, '');
    all += t.length;
    odd += t.match(ODD)?.length ?? 0;
  }
  return all >= 40 ? odd / all : 0;
}

/**
 * Cheap check: does this PDF have fonts whose text comes out as garbage? Looks only at fonts and
 * the extracted text, no OCR.
 */
export async function hasBrokenText(engine: Engine, bytes: Uint8Array, parsed?: PDFDocument): Promise<boolean> {
  try {
    const doc = parsed ?? await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, parseSpeed: 5000 });
    const budget = new Budget(), composite = compositeFonts(doc, budget);
    if (composite.some((f) => f.own || f.guess)) return true; // glyph numbers read as characters, and the font says which
    const fonts = suspectFonts(doc, budget);
    if (!fonts.length && !composite.length) return false;
    return looksEbcdic(fonts) || (await oddShare(engine, bytes)) > 0.03;
  } catch { return false; }
}

function toUnicodeCMap(map: Map<number, string>, wide = false): string {
  const entries = [...map].sort((a, b) => a[0] - b[0]);
  const hex = (s: string) => [...s].map((ch) => { const c = ch.codePointAt(0)!; return c > 0xffff ? [0xd800 + ((c - 0x10000) >> 10), 0xdc00 + ((c - 0x10000) & 0x3ff)].map((u) => u.toString(16).padStart(4, '0')).join('') : c.toString(16).padStart(4, '0'); }).join('');
  let body = '';
  for (let i = 0; i < entries.length; i += 100) {
    const part = entries.slice(i, i + 100);
    body += `${part.length} beginbfchar\n${part.map(([c, u]) => `<${c.toString(16).padStart(wide ? 4 : 2, '0')}> <${hex(u)}>`).join('\n')}\nendbfchar\n`;
  }
  return `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n${wide ? '<0000> <ffff>' : '<00> <ff>'}\nendcodespacerange\n${body}endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n`;
}

const OCR_DPI = 200;
/*
 * A private character for every code that is to be learned: the private-use area first, then
 * private-use plane 15, so that many fonts and two-byte codes all get a mark of their own.
 */
const BMP_MARKS = 0x1900, MARKS = BMP_MARKS + 0xfffe;
const markOf = (i: number) => String.fromCodePoint(i < BMP_MARKS ? 0xe000 + i : 0xf0000 + i - BMP_MARKS);
const idOf = (ch: string) => { const c = ch.codePointAt(0)!; return c >= 0xe000 && c < 0xe000 + BMP_MARKS ? c - 0xe000 : c >= 0xf0000 && c < 0xf0000 + MARKS - BMP_MARKS ? c - 0xf0000 + BMP_MARKS : -1; };

/*
 * The learning engine. The question is one decipherment problem: which character is each glyph
 * drawing? The evidence is what OCR reads on the page, place by place. The engine:
 *   1. groups glyphs by their drawing (FontInfo.shapes), so every font that draws a letter the same
 *      way shares what is learned about it;
 *   2. lines up every OCR reading (each word, and each whole line) with the glyphs that sit there,
 *      by edit distance, using what it already knows; a glyph it does not know yet may stand for
 *      any one character;
 *   3. lets every alignment vote, takes the clear winner per drawing, and repeats from 2 until
 *      nothing changes. A drawing that OCR passes over nearly every time is the space.
 * There are no special cases: the first round learns from readings whose length matches (the only
 * alignment open while nothing is known), later rounds from everything that lines up closely.
 */

/** A glyph on a page and its centre (PDF points, origin top-left): the number of its mark, or minus the character when that is known. */
interface Glyph { id: number; x: number; y: number }
/** What OCR read in one place (a word or a whole line), the glyphs there left to right, how sure OCR was. */
interface Observation { ids: number[]; text: string[]; weight: number }

const fold = (s: string) => s.toLocaleLowerCase('tr');
/** A letter without its marks: g for ğ, I for İ, a for á (ı stays ı: it is a letter of its own). */
const bare = (t: string) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const marked = (t: string) => t.normalize('NFD').length > t.length;

/**
 * The clear winner of some votes, or undefined. Votes count together for case variants (OCR mixes
 * case) and for a letter with and without its marks: OCR drops a dot or a breve far more often than
 * it invents one, so the marked letter wins when it has a fair share (a quarter) of the votes.
 */
function winner(v: Map<string, number>): string | undefined {
  const sorted = [...v].sort((a, b) => b[1] - a[1]);
  if (!sorted.length) return undefined;
  const sum = sorted.reduce((s, [, n]) => s + n, 0);
  const family = sorted.filter(([t]) => bare(t) === bare(sorted[0][0]));
  const share = family.reduce((s, [, n]) => s + n, 0);
  if (share < sum * 0.6) return undefined;
  const best = family.find(([t]) => marked(t) && v.get(t)! >= share * 0.25);
  return (best ?? sorted[0])[0];
}

/** Cost of an unknown glyph standing for a character: below one edit, above a sure match. */
const GUESS = 0.4;

/**
 * Line a reading up with its glyphs. Returns, per glyph, the character it lines up with, or null when
 * OCR read nothing there; undefined when the alignment is not to be trusted (too many edits, or too
 * little known to place the glyphs of a reading whose length differs).
 */
function align(ids: number[], text: string[], known: (id: number) => string | undefined): (string | null)[] | undefined {
  const n = ids.length, m = text.length;
  const k = ids.map(known);
  const knownCount = k.filter((x) => x !== undefined).length;
  if (n !== m && knownCount < n - knownCount) return undefined;
  const sub = (i: number, j: number) => (k[i] === undefined ? GUESS : fold(k[i]!) === fold(text[j]) ? 0 : 1);
  const d: number[][] = Array.from({ length: n + 1 }, (_, i) => Array.from({ length: m + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++) d[i][j] = Math.min(d[i - 1][j - 1] + sub(i - 1, j - 1), d[i - 1][j] + 1, d[i][j - 1] + 1);
  const out: (string | null)[] = new Array(n).fill(null);
  let edits = 0;
  for (let i = n, j = m; i > 0 || j > 0;) {
    if (i > 0 && j > 0 && Math.abs(d[i][j] - (d[i - 1][j - 1] + sub(i - 1, j - 1))) < 1e-9) {
      if (sub(i - 1, j - 1) === 1) edits++;
      out[i - 1] = text[j - 1]; i--; j--;
    } else if (i > 0 && Math.abs(d[i][j] - (d[i - 1][j] + 1)) < 1e-9) { out[i - 1] = null; edits++; i--; }
    else { edits++; j--; }
  }
  // the glyphs nobody knows are free to take any character; what must agree is the rest
  return edits - Math.abs(n - m) <= Math.max(1, Math.floor(n / 5)) && Math.abs(n - m) <= Math.max(2, Math.ceil(n * 0.15)) ? out : undefined;
}

/** Steps 2 and 3 above: what each drawing (pool key) stands for. */
function solve(observations: Observation[], keyOf: (id: number) => string): Map<string, string> {
  let map = new Map<string, string>();
  for (let round = 0; round < 10; round++) {
    const votes = new Map<string, Map<string, number>>(), placed = new Map<string, number>(), skipped = new Map<string, number>();
    for (const o of observations) {
      const a = align(o.ids, o.text, (id) => (id < 0 ? String.fromCodePoint(-id) : map.get(keyOf(id))));
      if (!a) continue;
      a.forEach((ch, i) => {
        if (o.ids[i] < 0) return; // a character that is known already
        const key = keyOf(o.ids[i]);
        placed.set(key, (placed.get(key) ?? 0) + 1);
        if (ch === null) { skipped.set(key, (skipped.get(key) ?? 0) + 1); return; }
        const v = votes.get(key) ?? new Map<string, number>();
        v.set(ch, (v.get(ch) ?? 0) + o.weight);
        votes.set(key, v);
      });
    }
    const next = new Map<string, string>();
    for (const [key, v] of votes) { const w = winner(v); if (w) next.set(key, w); }
    // a drawing OCR reads as nothing nearly every time it is placed: the gap between words
    for (const [key, n] of placed) if (n >= 5 && (skipped.get(key) ?? 0) >= n * 0.8) next.set(key, ' ');
    const same = next.size === map.size && [...next].every(([key, ch]) => map.get(key) === ch);
    map = next;
    if (same) break;
  }
  return map;
}

/**
 * Learn what each code is: mark every code with its own private character, OCR pages, and solve.
 * Reads the first maxPages pages with text; then, while some drawing is still unknown, the page that
 * shows the most unknown glyphs, up to maxPages more. Returns the character learned per font and code.
 */
async function learn(engine: Engine, doc: PDFDocument, fonts: FontInfo[], lang: string, maxPages: number): Promise<{ learned: Map<string, string>; pages: number }> {
  /** which font and code each mark stands for */
  const marks: { fi: number; code: number }[] = [];
  const keyOf = (id: number) => fonts[marks[id].fi].shapes.get(marks[id].code) ?? `#${id}`;
  fonts.forEach((f, fi) => {
    const map = new Map<number, string>(f.own);
    for (const c of f.codes) if (!map.has(c) && marks.length < MARKS) { map.set(c, markOf(marks.length)); marks.push({ fi, code: c }); }
    f.dict.set(PDFName.of('ToUnicode'), doc.context.register(doc.context.flateStream(toUnicodeCMap(map, f.wide))));
  });
  const marked = await doc.save({ useObjectStreams: false , objectsPerTick: 5000});
  const isMark = (ch: string) => { const id = idOf(ch); return id >= 0 && id < marks.length; };

  // every marked glyph on every page, placed in proportion to the font's own glyph widths (cheap: no OCR)
  const total = await engine.pageCount(marked);
  const glyphsOf = new Map<number, Glyph[]>();
  for (let p = 1; p <= total; p++) {
    const glyphs: Glyph[] = [];
    for (const it of (await engine.pageText(marked, p)).items) {
      const chars = [...it.str];
      if (!chars.some(isMark)) continue;
      const w = chars.map((ch) => {
        if (!isMark(ch)) return 0;
        const m = marks[idOf(ch)];
        return fonts[m.fi].widths.get(m.code) ?? 0;
      });
      const known = w.filter((x) => x > 0), avg = known.length ? known.reduce((a, b) => a + b, 0) / known.length : 1;
      const ws = w.map((x) => x || avg), sum = ws.reduce((a, b) => a + b, 0);
      // just above the baseline: inside the OCR box of the word whatever the font's (sometimes odd) size
      const base = ((it as { baseline?: number }).baseline ?? it.y + it.height) - 1;
      let before = 0;
      chars.forEach((ch, i) => {
        const at = it.x + (it.width * (before + ws[i] / 2)) / sum;
        before += ws[i];
        // a character already known stands in the readings too, so that they line up
        if (!isMark(ch)) { if (ch.trim()) glyphs.push({ id: -ch.codePointAt(0)!, x: at, y: base }); return; }
        const id = idOf(ch);
        if (fonts[marks[id].fi].spacers.has(marks[id].code)) return; // draws nothing: no part of any reading
        glyphs.push({ id, x: at, y: base });
      });
    }
    if (glyphs.some((g) => g.id >= 0)) glyphsOf.set(p, glyphs);
  }

  const observations: Observation[] = [];
  const read = new Set<number>();
  const readPage = async (p: number) => {
    read.add(p);
    const glyphs = glyphsOf.get(p)!;
    const img = await engine.renderPage(marked, p, { dpi: OCR_DPI, format: 'png' } as any);
    // a failed recognition is an error: an empty result would read as "nothing to fix"
    const words = (await readWords(engine, img.data, lang).catch((e) => { throw new PdfToolError(`The characters could not be read off the page: text recognition failed (${e?.message ?? e})`, { why: 'the recognition data could not be loaded (no network on first use, or OCR turned off)' }); })).filter((w) => w.confidence >= 25 && w.text.trim());
    // the picture is as large as the engine made it: long pages are rendered below the dpi asked for
    const s = 1 / img.scale;
    const inBox = (x0: number, x1: number, y0: number, y1: number) => glyphs.filter((g) => g.x >= x0 && g.x <= x1 && g.y >= y0 && g.y <= y1).sort((a, b) => a.x - b.x).map((g) => g.id);
    // words
    for (const w of words) {
      const ids = inBox(w.bbox.x0 * s, w.bbox.x1 * s, w.bbox.y0 * s, w.bbox.y1 * s);
      if (ids.length) observations.push({ ids, text: [...w.text.replace(/\s+/g, '')], weight: w.confidence / 100 });
    }
    // lines: word boxes and estimated glyph positions can disagree by a letter at a word's edge; a line does not
    const byY = [...words].sort((a, b) => a.bbox.y0 + a.bbox.y1 - (b.bbox.y0 + b.bbox.y1));
    const lines: (typeof words)[] = [];
    for (const w of byY) {
      const last = lines[lines.length - 1], first = last?.[0];
      if (first && Math.abs((w.bbox.y0 + w.bbox.y1) / 2 - (first.bbox.y0 + first.bbox.y1) / 2) < (first.bbox.y1 - first.bbox.y0) / 2) last.push(w);
      else lines.push([w]);
    }
    for (const line of lines) {
      if (line.length < 2) continue; // a one-word line is already a word
      line.sort((a, b) => a.bbox.x0 - b.bbox.x0);
      const y0 = Math.min(...line.map((w) => w.bbox.y0)) * s, y1 = Math.max(...line.map((w) => w.bbox.y1)) * s;
      const pad = (y1 - y0) * 0.8;
      const ids = inBox(line[0].bbox.x0 * s - pad, line[line.length - 1].bbox.x1 * s + pad, y0, y1);
      if (ids.length) observations.push({ ids, text: [...line.map((w) => w.text).join('').replace(/\s+/g, '')], weight: Math.min(...line.map((w) => w.confidence)) / 100 });
    }
  };

  const withText = [...glyphsOf.keys()];
  for (const p of withText.slice(0, maxPages)) await readPage(p);
  let map = solve(observations, keyOf);
  // more pages, chosen for what is still unknown
  for (let extra = 0; extra < maxPages; extra++) {
    let best = 0, most = 0;
    for (const p of withText) {
      if (read.has(p)) continue;
      const n = glyphsOf.get(p)!.filter((g) => g.id >= 0 && !map.has(keyOf(g.id))).length;
      if (n > most) { most = n; best = p; }
    }
    if (most < 3) break;
    await readPage(best);
    map = solve(observations, keyOf);
  }

  const learned = new Map<string, string>();
  marks.forEach((m, id) => { const ch = map.get(keyOf(id)); if (ch) learned.set(`${m.fi}:${m.code}`, ch); });
  return { learned, pages: read.size };
}

export interface TextEncodingFix {
  bytes: Uint8Array;
  /** fonts that got a ToUnicode map */
  fonts: number;
  /** codes read off the pages with OCR */
  learned: number;
  /** codes taken from a known layout (EBCDIC) because no word voted on them */
  guessed: number;
  /** codes the font file itself settled: its cmap table, or the standard order of its glyphs */
  known: number;
  /** codes left as they were */
  unknown: number;
  /** the layout used as first guess, if any */
  layout?: 'EBCDIC' | 'standard glyph order';
  pagesRead: number;
}

/**
 * Give fonts whose text comes out as garbage a ToUnicode map, so copy, search and text extraction
 * read real text. Returns undefined when nothing looks broken (or nothing could be learned).
 */
/**
 * Mathematical Pi and fonts like it name their glyphs by number (H11003 is the times sign). A producer that
 * does not know the names leaves these codes out of the ToUnicode map it writes, and \u00d7, \u00b1 or \u03b1 are lost
 * as control characters.
 */
const PI_NAMES: Record<string, string> = {
  H11001: '+', H11002: '\u2212', H11003: '\u00d7', H11004: '\u00f7', H11005: '=', H11006: '\u00b1', H11007: '\u2213', H11009: '\u221e', H11021: '<', H11022: '>', H11032: '\u2032', H11033: '\u2033', H11034: '\u00b0', H11083: '\u2300',
  H11349: '\u2264', H11350: '\u2265', H11408: '/', H11621: '\u25b1', H11624: '\u221f', H17033: '\u25cf', H17034: '\u25cb', H33361: '\u2245', H5129: '\u2113', H9004: '\u0394', H9018: '\u03a3', H9268: '\u03c3', H9270: '\u03c4', H9271: '\u03c5', H9278: '\u03d5', H9280: '\u03f5', H9275: '\u03c9',
  ...Object.fromEntries([...'\u03b1\u03b2\u03b3\u03b4\u03b5\u03b6\u03b7\u03b8\u03b9\u03ba\u03bb\u03bc\u03bd\u03be\u03bf\u03c0\u03c1'].map((c, i) => [`H${9251 + i}`, c])),
};

/** Fonts of equation editors (MathMagic) keep brackets and signs at the places of letters, under the letters' names. */
const EQUATION_SIGNS: [RegExp, Record<string, string>][] = [
  [/MMVariableA$/, { ...signs('^`_ac', '('), ...signs('hijkm', ')'), ...signs('"&\'(', '{'), ...signs(',012', '}') }],
  [/MMVariableB$/, { ...signs('67:;<', '['), ...signs('@ADEF', ']') }],
  [/MMBinary$/, { '#': '\u00d7', "'": '\u00f7', '!': '\u00b1' }],
  [/MMRelation$/, { '#': '\u2264' }], [/MMExtra$/, { '2': '>' }], [/MMEtc$/, { f: '\u2026' }],
  [/MMCenturyOldGreek(Italic)?$/, { a: '\u03b1', i: '\u03b8', z: '\u03d5', R: '\u03a3', '~': '\u03c9' }],
];
function signs(from: string, to: string): Record<string, string> { return Object.fromEntries([...from].map((c) => [c, to])); }

/** The characters a ToUnicode map gives one-byte codes. */
function mapOf(cmap: string): Map<number, string> {
  const out = new Map<number, string>(), text = (h: string) => { let s = ''; for (let i = 0; i + 4 <= h.length; i += 4) s += String.fromCharCode(parseInt(h.slice(i, i + 4), 16)); return s; };
  // (cut up at the words themselves: a pattern that looks for the end from every beginning takes for ever on a file of beginnings)
  const parts = (word: string) => cmap.split(`begin${word}`).slice(1).map((s) => { const e = s.indexOf(`end${word}`); return e < 0 ? '' : s.slice(0, e); });
  for (const b of parts('bfchar')) for (const m of b.matchAll(/<([0-9A-Fa-f]{2})>\s*<([0-9A-Fa-f]{1,128})>/g)) out.set(parseInt(m[1], 16), text(m[2]));
  for (const b of parts('bfrange')) for (const m of b.matchAll(/<([0-9A-Fa-f]{2})>\s*<([0-9A-Fa-f]{2})>\s*(?:<([0-9A-Fa-f]{1,128})>|\[([^\][]*)\])/g)) {
    const from = parseInt(m[1], 16), to = parseInt(m[2], 16), list = m[4] ? [...m[4].matchAll(/<([0-9A-Fa-f]+)>/g)].map((x) => text(x[1])) : undefined;
    for (let c = from; c <= to; c++) { const t = list ? list[c - from] : text(m[3]); if (t) out.set(c, list ? t : t.slice(0, -1) + String.fromCharCode(t.charCodeAt(t.length - 1) + c - from)); }
  }
  return out;
}

/** Give the glyphs of Pi fonts their characters; returns how many fonts and codes. */
function namePiGlyphs(doc: PDFDocument, budget = new Budget()): { fonts: number; codes: number } {
  let fonts = 0, codes = 0;
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    try {
      if (!(obj instanceof PDFDict) || obj.get(PDFName.of('Type')) !== PDFName.of('Font')) continue;
      const base = obj.get(PDFName.of('BaseFont')), own = base instanceof PDFName ? EQUATION_SIGNS.find(([n]) => n.test(base.decodeText()))?.[1] : undefined;
      if (own) {
        const map = obj.lookup(PDFName.of('ToUnicode'));
        if (!(map instanceof PDFRawStream) || obj.get(PDFName.of('Subtype')) === PDFName.of('Type0')) continue;
        const raw = budget.unpack(map, CMAP);
        if (!raw || !budget.spend(raw.length / 4)) continue;
        const had = mapOf(new TextDecoder('latin1').decode(raw));
        let n = 0;
        for (const [c, t] of had) if (own[t] && t === String.fromCharCode(c)) { had.set(c, own[t]); n++; }
        if (!n) continue;
        obj.set(PDFName.of('ToUnicode'), doc.context.register(doc.context.flateStream(toUnicodeCMap(had, false))));
        fonts++; codes += n;
        continue;
      }
      const enc = obj.lookup(PDFName.of('Encoding')), diffs = enc instanceof PDFDict ? enc.lookup(PDFName.of('Differences')) : undefined;
      if (!(diffs instanceof PDFArray)) continue;
      if (!budget.spend(diffs.size())) break;
      const mine = new Map<number, string>();
      let code = 0;
      for (let i = 0; i < diffs.size(); i++) { const v = diffs.get(i); if (v instanceof PDFNumber) code = v.asNumber(); else if (v instanceof PDFName) { const name = v.decodeText(), ch = Object.hasOwn(PI_NAMES, name) ? PI_NAMES[name] : undefined; if (ch) mine.set(code, ch); code++; } }
      if (!mine.size) continue;
      const tu = obj.lookup(PDFName.of('ToUnicode')), raw = tu instanceof PDFRawStream ? budget.unpack(tu, CMAP) : undefined;
      if (tu instanceof PDFRawStream && (!raw || !budget.spend(raw.length / 4))) continue;
      const had = raw ? mapOf(new TextDecoder('latin1').decode(raw)) : new Map<number, string>();
      const add = [...mine].filter(([c]) => !had.has(c) || had.get(c)! < ' ');
      // without a map at all, the other codes must keep the meaning their names give them
      if (!add.length || (!(tu instanceof PDFRawStream) && mine.size < diffs.size() - 2)) continue;
      for (const [c, ch] of add) had.set(c, ch);
      obj.set(PDFName.of('ToUnicode'), doc.context.register(doc.context.flateStream(toUnicodeCMap(had, false))));
      fonts++; codes += add.length;
    } catch { /* a font that cannot be read is left alone */ }
  }
  return { fonts, codes };
}

export async function fixTextEncoding(engine: Engine, bytes: Uint8Array, o: { lang?: string; maxPages?: number; force?: boolean; ocr?: boolean } = {}): Promise<TextEncodingFix | undefined> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, parseSpeed: 5000 });
  const all = compositeFonts(doc);
  // Composite fonts whose file says what their codes are never read right, and are put right whatever the
  // rest looks like. The others (simple fonts without a map, whose encoding usually names the characters,
  // and composite ones that say nothing) are touched only when the text of the document comes out wrong;
  // that is judged once the first kind no longer blurs it (the second pass below).
  const composite = all.filter((f) => f.own || f.guess), simple = [...all.filter((f) => !f.own && !f.guess), ...suspectFonts(doc)];
  const pi = namePiGlyphs(doc);
  const onlyPi = async (): Promise<TextEncodingFix | undefined> => (pi.fonts ? { bytes: await doc.save({ useObjectStreams: true, objectsPerTick: 5000 }), fonts: pi.fonts, learned: 0, guessed: 0, known: pi.codes, unknown: 0, layout: undefined, pagesRead: 0 } : undefined);
  if (!composite.length && !simple.length) return onlyPi();
  const ebcdic = looksEbcdic(simple.filter((f) => !f.wide));
  const withSimple = simple.length > 0 && (!!o.force || ebcdic || (!composite.length && (await oddShare(engine, bytes)) > 0.03));
  if (!composite.length && !withSimple) return onlyPi();
  const fonts = [...composite, ...(withSimple ? simple : [])];
  const toLearn = fonts.some((f) => f.codes.some((c) => !f.own?.has(c) && !f.spacers.has(c)));
  const { learned: read, pages } = engine.ocr && o.ocr !== false && toLearn
    ? await learn(engine, doc, fonts, o.lang ?? 'tur+eng', o.maxPages ?? 4)
    : { learned: new Map<string, string>(), pages: 0 };
  let learned = 0, guessed = 0, unknown = 0, known = pi.codes, touched = pi.fonts, order = false;
  fonts.forEach((f, fi) => {
    const map = new Map<number, string>();
    for (const c of f.codes) {
      const mine = f.own?.get(c), ch = read.get(`${fi}:${c}`);
      if (f.spacers.has(c)) { map.set(c, ' '); continue; } // a space only where it really parts words (dropFakeSpaces)
      if (mine) { map.set(c, mine); known++; }
      else if (ch) { map.set(c, ch); learned++; }
      else if (f.guess?.has(c)) { map.set(c, f.guess.get(c)!); guessed++; order = true; }
      else if (ebcdic && !f.wide && EBCDIC[c]) { map.set(c, EBCDIC[c]); guessed++; }
      else unknown++;
    }
    if (map.size) { f.dict.set(PDFName.of('ToUnicode'), doc.context.register(doc.context.flateStream(toUnicodeCMap(map, f.wide)))); touched++; }
    else f.dict.delete(PDFName.of('ToUnicode'));
  });
  if (!touched) return undefined;
  const out = await doc.save({ useObjectStreams: true , objectsPerTick: 5000});
  const fix: TextEncodingFix = { bytes: out, fonts: touched, learned, guessed, known, unknown, layout: ebcdic ? 'EBCDIC' : order ? 'standard glyph order' : undefined, pagesRead: pages };
  // second pass: with the composite fonts readable, do the simple ones still give garbage?
  if (composite.length && !withSimple && simple.length && (await oddShare(engine, out)) > 0.03) {
    const more = await fixTextEncoding(engine, out, o);
    if (more) return { bytes: more.bytes, fonts: fix.fonts + more.fonts, learned: learned + more.learned, guessed: guessed + more.guessed, known: known + more.known, unknown: unknown + more.unknown, layout: more.layout ?? fix.layout, pagesRead: pages + more.pagesRead };
  }
  return fix;
}
