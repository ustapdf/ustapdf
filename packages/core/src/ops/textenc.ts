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
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRef } from '@cantoo/pdf-lib';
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
interface FontInfo { ref: PDFRef; dict: PDFDict; codes: number[]; spacers: Set<number>; widths: Map<number, number> }

/** Simple fonts without a ToUnicode map, with the codes they define. */
function suspectFonts(doc: PDFDocument): FontInfo[] {
  const fonts: FontInfo[] = [];
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFDict) || obj.get(PDFName.of('Type')) !== PDFName.of('Font') || obj.get(PDFName.of('ToUnicode'))) continue;
    const sub = obj.get(PDFName.of('Subtype'));
    if (sub !== PDFName.of('Type3') && sub !== PDFName.of('Type1') && sub !== PDFName.of('TrueType') && sub !== PDFName.of('MMType1')) continue;
    const codes = new Set<number>();
    const enc = obj.lookup(PDFName.of('Encoding')); // a dictionary, or just the name of a standard encoding
    const diffs = enc instanceof PDFDict ? enc.lookup(PDFName.of('Differences')) : undefined;
    if (diffs instanceof PDFArray) {
      let code = 0;
      for (let i = 0; i < diffs.size(); i++) {
        const v = diffs.get(i);
        if (v instanceof PDFNumber) code = v.asNumber();
        else if (v instanceof PDFName) codes.add(code++);
      }
    }
    const fc = obj.lookup(PDFName.of('FirstChar')), first = fc instanceof PDFNumber ? fc.asNumber() : 0;
    const wa = obj.lookup(PDFName.of('Widths')), widths = wa instanceof PDFArray ? wa : undefined;
    const width = new Map<number, number>();
    if (widths) for (let i = 0; i < widths.size(); i++) { const wv = widths.lookup(i), w = wv instanceof PDFNumber ? wv.asNumber() : 0; if (w) { codes.add(first + i); width.set(first + i, w); } }
    const list = [...codes].filter((c) => c >= 0 && c < 256).sort((a, b) => a - b);
    const ws = [...width.values()].sort((a, b) => a - b), median = ws[ws.length >> 1] ?? 0;
    const spacers = new Set(list.filter((c) => median > 0 && width.has(c) && width.get(c)! < median * 0.15));
    if (list.length) fonts.push({ ref, dict: obj, codes: list, spacers, widths: width });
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
    const fonts = suspectFonts(await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false }));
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

/**
 * Learn what each code is: mark every code with its own private character, OCR the pages, and pair
 * each OCR word with the marked glyphs inside it. Returns votes per font and code.
 */
async function learn(engine: Engine, doc: PDFDocument, fonts: FontInfo[], lang: string, maxPages: number): Promise<{ votes: Map<number, Map<string, number>>; pages: number }> {
  const votes = new Map<number, Map<string, number>>();
  /** per code: how often it occurs on the pages read, and how often inside an OCR word */
  const seen = new Map<number, number>(), inWord = new Map<number, number>();
  fonts.forEach((f, fi) => {
    const map = new Map<number, string>();
    for (const c of f.codes) map.set(c, String.fromCharCode(PUA + fi * 256 + c));
    f.dict.set(PDFName.of('ToUnicode'), doc.context.register(doc.context.flateStream(toUnicodeCMap(map))));
  });
  const marked = await doc.save({ useObjectStreams: false });
  const isMark = (ch: string) => { const c = ch.charCodeAt(0); return c >= PUA && c < PUA + fonts.length * 256; };
  const total = await engine.pageCount(marked);
  let read = 0;
  for (let p = 1; p <= total && read < maxPages; p++) {
    // every marked glyph with its centre (glyphs of a run share its width evenly)
    const glyphs: { ch: string; x: number; y: number }[] = [];
    for (const it of (await engine.pageText(marked, p)).items) {
      const chars = [...it.str];
      // where each glyph sits in the run: in proportion to the font's own glyph widths
      const w = chars.map((ch) => {
        if (!isMark(ch)) return 0;
        const id = ch.charCodeAt(0) - PUA, f = fonts[Math.floor(id / 256)];
        return f.widths.get(id % 256) ?? 0;
      });
      const known = w.filter((x) => x > 0), avg = known.length ? known.reduce((a, b) => a + b, 0) / known.length : 1;
      const ws = w.map((x) => x || avg), sum = ws.reduce((a, b) => a + b, 0);
      let before = 0;
      chars.forEach((ch, i) => {
        const at = it.x + (it.width * (before + ws[i] / 2)) / sum;
        before += ws[i];
        if (!isMark(ch)) return;
        const id = ch.charCodeAt(0) - PUA;
        if (fonts[Math.floor(id / 256)].spacers.has(id % 256)) return; // no ink, not a letter of the word
        glyphs.push({ ch, x: at, y: it.y + it.height / 2 });
      });
    }
    if (!glyphs.length) continue;
    read++;
    const img = await engine.renderPage(marked, p, { dpi: OCR_DPI, format: 'png' } as any);
    const words = await engine.ocr!(img.data, lang).catch(() => []);
    const k = 72 / OCR_DPI;
    const hit = new Set<object>();
    for (const w of words) {
      const text = [...w.text.replace(/\s+/g, '')];
      if (!text.length || w.confidence < 50) continue;
      const x0 = w.bbox.x0 * k, x1 = w.bbox.x1 * k, y0 = w.bbox.y0 * k, y1 = w.bbox.y1 * k;
      const inside = glyphs.filter((g) => g.x >= x0 && g.x <= x1 && g.y >= y0 && g.y <= y1).sort((a, b) => a.x - b.x);
      for (const g of inside) hit.add(g);
      if (inside.length !== text.length) continue; // a glyph more or less: the pairing would slip
      inside.forEach((g, i) => {
        const id = g.ch.charCodeAt(0) - PUA;
        const v = votes.get(id) ?? new Map<string, number>();
        v.set(text[i], (v.get(text[i]) ?? 0) + 1);
        votes.set(id, v);
      });
    }
    for (const g of glyphs) {
      const id = g.ch.charCodeAt(0) - PUA;
      seen.set(id, (seen.get(id) ?? 0) + 1);
      if (hit.has(g)) inWord.set(id, (inWord.get(id) ?? 0) + 1);
    }
  }
  // a glyph that is everywhere on the page but never inside a word is the space
  for (const [id, n] of seen) if (n >= 5 && (inWord.get(id) ?? 0) <= n * 0.05 && !votes.has(id)) votes.set(id, new Map([[' ', n]]));
  return { votes, pages: read };
}

export interface TextEncodingFix {
  bytes: Uint8Array;
  /** fonts that got a ToUnicode map */
  fonts: number;
  /** codes read off the page with OCR */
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
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const fonts = suspectFonts(doc);
  if (!fonts.length) return undefined;
  const ebcdic = looksEbcdic(fonts);
  if (!o.force && !ebcdic && (await oddShare(engine, bytes)) <= 0.03) return undefined;
  const { votes, pages } = engine.ocr && o.ocr !== false
    ? await learn(engine, doc, fonts, o.lang ?? 'tur+eng', o.maxPages ?? 4)
    : { votes: new Map<number, Map<string, number>>(), pages: 0 };
  let learned = 0, guessed = 0, unknown = 0, touched = 0;
  fonts.forEach((f, fi) => {
    const map = new Map<number, string>();
    for (const c of f.codes) {
      const v = votes.get(fi * 256 + c);
      let ch: string | undefined;
      if (v) {
        const sorted = [...v].sort((a, b) => b[1] - a[1]);
        const sum = sorted.reduce((s, [, n]) => s + n, 0);
        // a clear majority; OCR mixes up case now and then, so case variants count together
        const same = sorted.filter(([t]) => t.toLocaleLowerCase('tr') === sorted[0][0].toLocaleLowerCase('tr')).reduce((s, [, n]) => s + n, 0);
        if (same >= sum * 0.6) ch = sorted[0][0];
      }
      if (f.spacers.has(c)) { map.set(c, ' '); continue; } // a space only where it really parts words (dropFakeSpaces)
      if (ch) { map.set(c, ch); learned++; }
      else if (ebcdic && EBCDIC[c]) { map.set(c, EBCDIC[c]); guessed++; }
      else unknown++;
    }
    if (map.size) { f.dict.set(PDFName.of('ToUnicode'), doc.context.register(doc.context.flateStream(toUnicodeCMap(map)))); touched++; }
    else f.dict.delete(PDFName.of('ToUnicode'));
  });
  if (!touched) return undefined;
  const out = await doc.save({ useObjectStreams: true });
  return { bytes: out, fonts: touched, learned, guessed, unknown, layout: ebcdic ? 'EBCDIC' : undefined, pagesRead: pages };
}
