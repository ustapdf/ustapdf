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
 */
import { PdfToolError } from '../util.js';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, decodePDFRawStream } from '@cantoo/pdf-lib';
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
interface FontInfo { ref: PDFRef; dict: PDFDict; codes: number[]; spacers: Set<number>; widths: Map<number, number>; shapes: Map<number, string> }

/** FNV-1a of a glyph drawing, with the font matrix (same drawing, other scale = other glyph size). */
function fingerprint(bytes: Uint8Array, matrix: string): string {
  let h = 0x811c9dc5;
  for (const b of bytes) h = Math.imul(h ^ b, 0x01000193);
  return `${matrix}:${bytes.length}:${(h >>> 0).toString(36)}`;
}

/** Simple fonts without a ToUnicode map, with the codes they define. */
function suspectFonts(doc: PDFDocument): FontInfo[] {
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
          const bytes = decodePDFRawStream(st).decode();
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
    if (widths) for (let i = 0; i < widths.size(); i++) { const wv = widths.lookup(i), w = wv instanceof PDFNumber ? wv.asNumber() : 0; if (w) { codes.add(first + i); width.set(first + i, w); } }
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
export async function hasBrokenText(engine: Engine, bytes: Uint8Array): Promise<boolean> {
  try {
    const fonts = suspectFonts(await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, parseSpeed: 5000 }));
    if (!fonts.length) return false;
    return looksEbcdic(fonts) || (await oddShare(engine, bytes)) > 0.03;
  } catch { return false; }
}

function toUnicodeCMap(map: Map<number, string>): string {
  const entries = [...map].sort((a, b) => a[0] - b[0]);
  const hex = (s: string) => [...s].map((ch) => { const c = ch.codePointAt(0)!; return c > 0xffff ? [0xd800 + ((c - 0x10000) >> 10), 0xdc00 + ((c - 0x10000) & 0x3ff)].map((u) => u.toString(16).padStart(4, '0')).join('') : c.toString(16).padStart(4, '0'); }).join('');
  let body = '';
  for (let i = 0; i < entries.length; i += 100) {
    const part = entries.slice(i, i + 100);
    body += `${part.length} beginbfchar\n${part.map(([c, u]) => `<${c.toString(16).padStart(2, '0')}> <${hex(u)}>`).join('\n')}\nendbfchar\n`;
  }
  return `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<00> <ff>\nendcodespacerange\n${body}endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n`;
}

const PUA = 0xe000, OCR_DPI = 200;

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

/** A marked glyph on a page: font index * 256 + code, and its centre (PDF points, origin top-left). */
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
      const a = align(o.ids, o.text, (id) => map.get(keyOf(id)));
      if (!a) continue;
      a.forEach((ch, i) => {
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
async function learn(engine: Engine, doc: PDFDocument, fonts: FontInfo[], lang: string, maxPages: number): Promise<{ learned: Map<number, string>; pages: number }> {
  const keyOf = (id: number) => fonts[Math.floor(id / 256)].shapes.get(id % 256) ?? `#${id}`;
  fonts.forEach((f, fi) => {
    const map = new Map<number, string>();
    for (const c of f.codes) map.set(c, String.fromCharCode(PUA + fi * 256 + c));
    f.dict.set(PDFName.of('ToUnicode'), doc.context.register(doc.context.flateStream(toUnicodeCMap(map))));
  });
  const marked = await doc.save({ useObjectStreams: false , objectsPerTick: 5000});
  const isMark = (ch: string) => { const c = ch.charCodeAt(0); return c >= PUA && c < PUA + fonts.length * 256; };

  // every marked glyph on every page, placed in proportion to the font's own glyph widths (cheap: no OCR)
  const total = await engine.pageCount(marked);
  const glyphsOf = new Map<number, Glyph[]>();
  for (let p = 1; p <= total; p++) {
    const glyphs: Glyph[] = [];
    for (const it of (await engine.pageText(marked, p)).items) {
      const chars = [...it.str];
      const w = chars.map((ch) => {
        if (!isMark(ch)) return 0;
        const id = ch.charCodeAt(0) - PUA;
        return fonts[Math.floor(id / 256)].widths.get(id % 256) ?? 0;
      });
      const known = w.filter((x) => x > 0), avg = known.length ? known.reduce((a, b) => a + b, 0) / known.length : 1;
      const ws = w.map((x) => x || avg), sum = ws.reduce((a, b) => a + b, 0);
      // just above the baseline: inside the OCR box of the word whatever the font's (sometimes odd) size
      const base = ((it as { baseline?: number }).baseline ?? it.y + it.height) - 1;
      let before = 0;
      chars.forEach((ch, i) => {
        const at = it.x + (it.width * (before + ws[i] / 2)) / sum;
        before += ws[i];
        if (!isMark(ch)) return;
        const id = ch.charCodeAt(0) - PUA;
        if (fonts[Math.floor(id / 256)].spacers.has(id % 256)) return; // draws nothing: no part of any reading
        glyphs.push({ id, x: at, y: base });
      });
    }
    if (glyphs.length) glyphsOf.set(p, glyphs);
  }

  const observations: Observation[] = [];
  const read = new Set<number>();
  const readPage = async (p: number) => {
    read.add(p);
    const glyphs = glyphsOf.get(p)!;
    const img = await engine.renderPage(marked, p, { dpi: OCR_DPI, format: 'png' } as any);
    // a failed recognition is an error: an empty result would read as "nothing to fix"
    const words = (await engine.ocr!(img.data, lang).catch((e) => { throw new PdfToolError(`The characters could not be read off the page: text recognition failed (${e?.message ?? e})`, { why: 'the recognition data could not be loaded (no network on first use, or OCR turned off)' }); })).filter((w) => w.confidence >= 25 && w.text.trim());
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
      const n = glyphsOf.get(p)!.filter((g) => !map.has(keyOf(g.id))).length;
      if (n > most) { most = n; best = p; }
    }
    if (most < 3) break;
    await readPage(best);
    map = solve(observations, keyOf);
  }

  const learned = new Map<number, string>();
  fonts.forEach((f, fi) => { for (const c of f.codes) { const ch = map.get(keyOf(fi * 256 + c)); if (ch) learned.set(fi * 256 + c, ch); } });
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
  /** codes left as they were */
  unknown: number;
  /** the layout used as first guess, if any */
  layout?: 'EBCDIC';
  pagesRead: number;
}

/**
 * Give fonts whose text comes out as garbage a ToUnicode map, so copy, search and text extraction
 * read real text. Returns undefined when nothing looks broken (or nothing could be learned).
 */
export async function fixTextEncoding(engine: Engine, bytes: Uint8Array, o: { lang?: string; maxPages?: number; force?: boolean; ocr?: boolean } = {}): Promise<TextEncodingFix | undefined> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, parseSpeed: 5000 });
  const fonts = suspectFonts(doc);
  if (!fonts.length) return undefined;
  const ebcdic = looksEbcdic(fonts);
  if (!o.force && !ebcdic && (await oddShare(engine, bytes)) <= 0.03) return undefined;
  const { learned: read, pages } = engine.ocr && o.ocr !== false
    ? await learn(engine, doc, fonts, o.lang ?? 'tur+eng', o.maxPages ?? 4)
    : { learned: new Map<number, string>(), pages: 0 };
  let learned = 0, guessed = 0, unknown = 0, touched = 0;
  fonts.forEach((f, fi) => {
    const map = new Map<number, string>();
    for (const c of f.codes) {
      const ch = read.get(fi * 256 + c);
      if (f.spacers.has(c)) { map.set(c, ' '); continue; } // a space only where it really parts words (dropFakeSpaces)
      if (ch) { map.set(c, ch); learned++; }
      else if (ebcdic && EBCDIC[c]) { map.set(c, EBCDIC[c]); guessed++; }
      else unknown++;
    }
    if (map.size) { f.dict.set(PDFName.of('ToUnicode'), doc.context.register(doc.context.flateStream(toUnicodeCMap(map)))); touched++; }
    else f.dict.delete(PDFName.of('ToUnicode'));
  });
  if (!touched) return undefined;
  const out = await doc.save({ useObjectStreams: true , objectsPerTick: 5000});
  return { bytes: out, fonts: touched, learned, guessed, unknown, layout: ebcdic ? 'EBCDIC' : undefined, pagesRead: pages };
}
