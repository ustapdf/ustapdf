/*
 * A font for text that is not seen: the words recognised on a scan, in a script the bundled fonts do not have
 * (Arabic, Hebrew, Chinese …). Written with a bundled font, every letter would be its "no such letter" glyph and
 * the text would search and copy as nothing. Here each letter is an empty glyph that knows its character.
 */
import { PDFDocument, PDFFont, PDFName, PDFOperator, PDFOperatorNames as Ops, PDFHexString, PDFNumber, PDFPage, PDFRef } from '@cantoo/pdf-lib';

export const RTL = /[\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/u;
const MARK = /\p{Mn}/u; // stands on a letter and takes no room of its own
/** where a font is full: what is left is room for the line being written */
const ROOM = 60000;
const hex4 = (n: number) => n.toString(16).toUpperCase().padStart(4, '0');

/** Can this embedded font draw every letter of the text? */
export function canDraw(font: PDFFont, text: string): boolean {
  const fk = (font as any).embedder?.font;
  return !fk?.hasGlyphForCodePoint || [...text].every((ch) => fk.hasGlyphForCodePoint(ch.codePointAt(0)!));
}

/** The letters as they stand from left to right: a right-to-left word begins at its right end, its numbers do not turn. */
export function leftToRight(text: string): string[] {
  const ch = [...text.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')];
  if (!RTL.test(text)) return ch;
  const out: string[] = [];
  for (let i = ch.length - 1; i >= 0; i--) {
    let j = i;
    while (j >= 0 && /\p{Nd}/u.test(ch[j])) j--;
    if (j < i) { out.push(...ch.slice(j + 1, i + 1)); i = j + 1; } else out.push(ch[i]);
  }
  return out;
}

export class BlankFont {
  /**
   * "width character" → code: every glyph is empty, so a width is all that tells two of a character apart. A font has
   * room for 65535 codes; a long document in a script with many characters goes on in another one.
   */
  private sets: { codes: Map<string, number>; ref: PDFRef; names: WeakMap<PDFPage, PDFName> }[] = [];
  /** `base`: an embedded font to take the empty glyph (its space) from */
  constructor(private doc: PDFDocument, private base: PDFFont) {}

  /**
   * Write words nobody sees, from left to right on one baseline that starts at (x, y) in the page's own coordinates.
   * `at` is where each word begins on it. The line is one string with its spaces, and every glyph has the width it
   * needs: readers that see a jump between two words take them for two lines and turn each round by itself.
   */
  draw(page: PDFPage, words: { text: string; at: number; width: number }[], o: { x: number; y: number; size: number; turn: number }): void {
    if (!this.sets.length || this.sets[this.sets.length - 1].codes.size > ROOM) this.sets.push({ codes: new Map(), ref: this.doc.context.nextRef(), names: new WeakMap() });
    const { codes, ref, names } = this.sets[this.sets.length - 1];
    const glyphs: string[] = [];
    let pen = 0;
    const put = (ch: string, to: number) => {
      const width = Math.min(9999, Math.max(0, Math.round((to - pen) / o.size * 1000))), key = `${width} ${ch}`;
      let c = codes.get(key);
      if (!c) codes.set(key, (c = codes.size + 1));
      glyphs.push(hex4(c));
      pen += (width * o.size) / 1000;
    };
    for (const w of words) {
      const letters = leftToRight(w.text);
      if (!letters.length) continue;
      if (glyphs.length) put(' ', w.at);
      // a vowel sign at the very start of a line would be read as the end of the line before
      if (!glyphs.length) while (letters.length > 1 && MARK.test(letters[0])) letters.shift();
      const from = pen, end = w.at + w.width;
      const wide = letters.filter((ch) => !MARK.test(ch)).length || letters.length;
      let k = 0;
      for (const ch of letters) { if (wide === letters.length || !MARK.test(ch)) k++; put(ch, from + ((end - from) * k) / wide); }
    }
    if (!glyphs.length) return;
    let name = names.get(page);
    if (!name) names.set(page, (name = page.node.newFontDictionary('Unseen', ref)));
    const n = (v: number) => PDFNumber.of(Math.round(v * 1e4) / 1e4), a = (o.turn * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
    page.pushOperators(
      PDFOperator.of(Ops.PushGraphicsState), PDFOperator.of(Ops.BeginText),
      PDFOperator.of(Ops.SetTextRenderingMode, [n(3)]),
      PDFOperator.of(Ops.SetFontAndSize, [name, n(o.size)]),
      PDFOperator.of(Ops.SetTextMatrix, [n(c), n(s), n(-s), n(c), n(o.x), n(o.y)]),
      PDFOperator.of(Ops.ShowText, [PDFHexString.of(glyphs.join(''))]),
      PDFOperator.of(Ops.EndText), PDFOperator.of(Ops.PopGraphicsState),
    );
  }

  /** Put the fonts into the document, once all their letters are known. */
  finish(): void {
    for (const s of this.sets) if (s.codes.size) this.write(s.codes, s.ref);
  }

  private write(codes: Map<string, number>, ref: PDFRef): void {
    const { context } = this.doc, fk = (this.base as any).embedder.font;
    const subset = fk.createSubset();
    const blank: number = subset.includeGlyph(fk.glyphForCodePoint(32));
    const file = context.register(context.flateStream(subset.encode() as Uint8Array));
    const map = new Uint8Array((codes.size + 1) * 2);
    for (let i = 0; i <= codes.size; i++) { map[i * 2] = blank >> 8; map[i * 2 + 1] = blank & 255; }
    const known = [...codes].map(([key, c]) => { const at = key.indexOf(' '); return { c, width: +key.slice(0, at), ch: key.slice(at + 1) }; });
    const pairs = known.map(({ ch, c }) => `<${hex4(c)}> <${[...Array(ch.length)].map((_, i) => hex4(ch.charCodeAt(i))).join('')}>`);
    const blocks: string[] = [];
    for (let i = 0; i < pairs.length; i += 100) { const p = pairs.slice(i, i + 100); blocks.push(`${p.length} beginbfchar\n${p.join('\n')}\nendbfchar`); }
    const cmap = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${blocks.join('\n')}\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend`;
    const BaseFont = 'UNSEEN+Unseen';
    const descriptor = context.register(context.obj({ Type: 'FontDescriptor', FontName: BaseFont, Flags: 4, FontBBox: [0, -200, 1000, 800], ItalicAngle: 0, Ascent: 800, Descent: -200, CapHeight: 700, StemV: 80, FontFile2: file }));
    const cid = context.register(context.obj({
      Type: 'Font', Subtype: 'CIDFontType2', BaseFont, CIDSystemInfo: { Registry: PDFHexString.of('41646F6265'), Ordering: PDFHexString.of('4964656E74697479'), Supplement: 0 },
      FontDescriptor: descriptor, DW: 500, W: [1, known.map((k) => k.width)], CIDToGIDMap: context.register(context.flateStream(map)),
    }));
    context.assign(ref, context.obj({ Type: 'Font', Subtype: 'Type0', BaseFont, Encoding: 'Identity-H', DescendantFonts: [cid], ToUnicode: context.register(context.flateStream(cmap)) }));
  }
}
