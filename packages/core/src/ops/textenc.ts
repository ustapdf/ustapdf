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

/** One OCR word and the marked glyphs inside it (left to right). */
interface Observation { ids: number[]; text: string[]; confidence: number }

/** The winning character of some votes: a clear majority (case variants count together, OCR mixes case). */
function winner(v: Map<string, number> | undefined): string | undefined {
  if (!v?.size) return undefined;
  const sorted = [...v].sort((a, b) => b[1] - a[1]);
  const sum = sorted.reduce((s, [, n]) => s + n, 0);
  const same = sorted.filter(([t]) => t.toLocaleLowerCase('tr') === sorted[0][0].toLocaleLowerCase('tr')).reduce((s, [, n]) => s + n, 0);
  return same >= sum * 0.6 ? sorted[0][0] : undefined;
}

/**
 * Line an OCR word up with glyphs some of which are already known (edit distance; an unknown glyph
 * matches any one character). Returns the character each unknown glyph lined up with.
 */
function align(ids: number[], text: string[], known: (id: number) => string | undefined): Map<number, string> {
  const n = ids.length, m = text.length;
  const cost = (i: number, j: number) => { const k = known(ids[i]); return k === undefined ? 0 : k.toLocaleLowerCase('tr') === text[j].toLocaleLowerCase('tr') ? 0 : 1; };
  const d = Array.from({ length: n + 1 }, (_, i) => Array.from({ length: m + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++) d[i][j] = Math.min(d[i - 1][j - 1] + cost(i - 1, j - 1), d[i - 1][j] + 1, d[i][j - 1] + 1);
  const out = new Map<number, string>();
  // trust only close alignments: at most one edit per four glyphs
  if (d[n][m] > Math.max(1, Math.floor(n / 4))) return out;
  for (let i = n, j = m; i > 0 && j > 0;) {
    if (d[i][j] === d[i - 1][j - 1] + cost(i - 1, j - 1)) { if (known(ids[i - 1]) === undefined) out.set(ids[i - 1], text[j - 1]); i--; j--; }
    else if (d[i][j] === d[i - 1][j] + 1) i--;
    else j--;
  }
  return out;
}

/**
 * Learn what each code is: mark every code with its own private character, OCR the pages, and pair
 * each OCR word with the marked glyphs inside it. Votes are pooled per glyph drawing (see FontInfo),
 * so a letter learned in one font counts for the same letter in every other font. A second pass lines
 * up the words whose glyph count did not match with what the first pass learned.
 * Returns the character learned per font and code.
 */
async function learn(engine: Engine, doc: PDFDocument, fonts: FontInfo[], lang: string, maxPages: number): Promise<{ learned: Map<number, string>; pages: number }> {
  /** pool key of a marked code: its drawing when known, else the code itself */
  const keyOf = (id: number) => fonts[Math.floor(id / 256)].shapes.get(id % 256) ?? `#${id}`;
  const observations: Observation[] = [], lineObs: Observation[] = [];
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
    const glyphs: { id: number; x: number; y: number }[] = [];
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
        glyphs.push({ id, x: at, y: it.y + it.height / 2 });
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
      if (!text.length || w.confidence < 25) continue;
      const x0 = w.bbox.x0 * k, x1 = w.bbox.x1 * k, y0 = w.bbox.y0 * k, y1 = w.bbox.y1 * k;
      const inside = glyphs.filter((g) => g.x >= x0 && g.x <= x1 && g.y >= y0 && g.y <= y1).sort((a, b) => a.x - b.x);
      for (const g of inside) hit.add(g);
      if (inside.length) observations.push({ ids: inside.map((g) => g.id), text, confidence: w.confidence });
    }
    // whole lines too: OCR words of one line in order, and every glyph on that line in order. Word
    // boxes and estimated glyph positions can disagree by a letter at a word's edge; a line does not.
    const usable = words.filter((w) => w.confidence >= 25 && w.text.trim()).sort((a, b) => (a.bbox.y0 + a.bbox.y1) - (b.bbox.y0 + b.bbox.y1));
    const lines: typeof usable[] = [];
    for (const w of usable) {
      const cy = (w.bbox.y0 + w.bbox.y1) / 2, last = lines[lines.length - 1];
      const ref = last?.[0];
      if (ref && Math.abs(cy - (ref.bbox.y0 + ref.bbox.y1) / 2) < (ref.bbox.y1 - ref.bbox.y0) / 2) last.push(w); else lines.push([w]);
    }
    for (const line of lines) {
      line.sort((a, b) => a.bbox.x0 - b.bbox.x0);
      const y0 = Math.min(...line.map((w) => w.bbox.y0)) * k, y1 = Math.max(...line.map((w) => w.bbox.y1)) * k;
      const x0 = line[0].bbox.x0 * k, x1 = line[line.length - 1].bbox.x1 * k, pad = (y1 - y0) * 0.8;
      const on = glyphs.filter((g) => g.y >= y0 && g.y <= y1 && g.x >= x0 - pad && g.x <= x1 + pad).sort((a, b) => a.x - b.x);
      if (on.length) lineObs.push({ ids: on.map((g) => g.id), text: [...line.map((w) => w.text).join('').replace(/\s+/g, '')], confidence: Math.min(...line.map((w) => w.confidence)) });
    }
    for (const g of glyphs) {
      seen.set(g.id, (seen.get(g.id) ?? 0) + 1);
      if (hit.has(g)) inWord.set(g.id, (inWord.get(g.id) ?? 0) + 1);
    }
  }
  const votes = new Map<string, Map<string, number>>();
  const vote = (id: number, ch: string) => {
    const key = keyOf(id), v = votes.get(key) ?? new Map<string, number>();
    v.set(ch, (v.get(ch) ?? 0) + 1);
    votes.set(key, v);
  };
  // pass 1: words with exactly one character per glyph
  for (const o of observations) if (o.confidence >= 50 && o.ids.length === o.text.length) o.ids.forEach((id, i) => vote(id, o.text[i]));
  const decided = new Map<string, string>();
  for (const [key, v] of votes) { const w = winner(v); if (w) decided.set(key, w); }
  // pass 2: the other words (also less certain reads), lined up with what pass 1 learned; the known
  // letters around a glyph vouch for the read, so only glyphs still unknown get votes
  const late = new Map<string, Map<string, number>>();
  for (const o of [...observations, ...lineObs]) {
    if ((o.confidence >= 50 && o.ids.length === o.text.length && o.ids.length < 30) || Math.abs(o.ids.length - o.text.length) > Math.max(2, o.ids.length * 0.1)) continue;
    for (const [id, ch] of align(o.ids, o.text, (x) => decided.get(keyOf(x)))) {
      const key = keyOf(id), v = late.get(key) ?? new Map<string, number>();
      v.set(ch, (v.get(ch) ?? 0) + 1);
      late.set(key, v);
    }
  }
  for (const [key, v] of late) if (!decided.has(key)) { const w = winner(v); if (w) decided.set(key, w); }
  const learned = new Map<number, string>();
  fonts.forEach((f, fi) => { for (const c of f.codes) { const ch = decided.get(keyOf(fi * 256 + c)); if (ch) learned.set(fi * 256 + c, ch); } });
  // a glyph that is everywhere on the page but never inside a word is the space
  for (const [id, n] of seen) if (n >= 5 && (inWord.get(id) ?? 0) <= n * 0.05 && !learned.has(id)) learned.set(id, ' ');
  return { learned, pages: read };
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
  const out = await doc.save({ useObjectStreams: true });
  return { bytes: out, fonts: touched, learned, guessed, unknown, layout: ebcdic ? 'EBCDIC' : undefined, pagesRead: pages };
}
