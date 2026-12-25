/*
 * Fixture: a page whose font stores its text in IBM EBCDIC codes, like mainframe bank statements.
 * A Type3 font with code-only glyph names ("/Cc1") and no ToUnicode map; each glyph draws the real
 * letter with Courier (glyph advance = its width), so the page reads right while copied text is garbage. Code 0x01 is a
 * 10-unit blank "spacer" the generator puts between letters.
 */
import { PDFDocument, PDFName, PDFString, StandardFonts } from '@cantoo/pdf-lib';

const LETTERS: Record<string, number> = { ' ': 0x40 };
'ABCDEFGHI'.split('').forEach((c, i) => (LETTERS[c] = 0xc1 + i));
'JKLMNOPQR'.split('').forEach((c, i) => (LETTERS[c] = 0xd1 + i));
'STUVWXYZ'.split('').forEach((c, i) => (LETTERS[c] = 0xe2 + i));
'0123456789'.split('').forEach((c, i) => (LETTERS[c] = 0xf0 + i));

export async function ebcdicDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const helv = await doc.embedFont(StandardFonts.Courier);
  const ctx = doc.context;
  const procs: Record<string, any> = {};
  const codes = [0x01, ...Object.values(LETTERS)].sort((a, b) => a - b);
  const width = (c: number) => (c === 0x01 ? 10 : 600);
  const charOf = Object.fromEntries(Object.entries(LETTERS).map(([ch, c]) => [c, ch]));
  for (const c of codes) {
    const ch = charOf[c];
    const body = ch && ch !== ' ' ? `${width(c)} 0 d0 BT /F1 1000 Tf 0 0 Td (${ch}) Tj ET` : `${width(c)} 0 d0`;
    procs[`C${c.toString(16).padStart(2, '0')}`] = ctx.register(ctx.stream(body));
  }
  const diffs: any[] = [];
  for (const c of codes) diffs.push(c, PDFName.of(`C${c.toString(16).padStart(2, '0')}`));
  const first = codes[0], last = codes[codes.length - 1];
  const widths = Array.from({ length: last - first + 1 }, (_, i) => (codes.includes(first + i) ? width(first + i) : 0));
  const font = ctx.register(ctx.obj({
    Type: 'Font', Subtype: 'Type3', FontBBox: [0, -200, 1000, 900], FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
    CharProcs: ctx.obj(procs), Encoding: ctx.obj({ Type: 'Encoding', Differences: diffs }),
    FirstChar: first, LastChar: last, Widths: widths, Resources: ctx.obj({ Font: ctx.obj({ F1: helv.ref }) }),
  }));
  const page = doc.addPage([595, 842]);
  page.node.set(PDFName.of('Resources'), ctx.obj({ Font: ctx.obj({ T3: font }) }));
  const hex = (s: string) => [...s].map((ch) => (ch === '|' ? '01' : LETTERS[ch].toString(16))).join('');
  const lines = ['TA|LI|MAT BOSLUK 5990', 'ICIN SIZE MESAJ', 'HESAP OZETI DETAYLARI', 'TOPLAM BORC 4500'];
  let ops = '';
  lines.forEach((l, i) => (ops += `BT /T3 24 Tf 50 ${760 - i * 40} Td <${hex(l)}> Tj ET\n`));
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(ops)));
  return doc.save();
}

/*
 * Fixture: a composite font that writes glyph numbers (Identity-H, no ToUnicode map) and whose file
 * has no cmap table: "Natural" copies as "1DWXUDO" and digits as control characters. The font is a
 * made-up TrueType of 258 glyphs in the standard order (each a box of the width a text face gives
 * the letter), so the order can be told from its shapes and widths alone.
 */
function standardOrderFont(): { bytes: Uint8Array; widths: number[] } {
  const N = 258, narrow = new Set([...'iljtrfI.,;:!\'|'].map((c) => c.charCodeAt(0) - 29));
  const widths = Array.from({ length: N }, (_, g) => (g < 3 ? 0 : g === 3 || g === 172 ? 278 : narrow.has(g) ? 250 : g === 80 || g === 58 || g === 48 ? 889 : 556));
  const empty = (g: number) => g <= 3 || g === 172;
  const glyph = (w: number) => {
    const b = new DataView(new ArrayBuffer(34));
    [1, 50, 0, w - 50, 700].forEach((v, i) => b.setInt16(i * 2, v));
    b.setUint16(10, 3); b.setUint16(12, 0);
    [1, 1, 1, 1].forEach((f, i) => b.setUint8(14 + i, f));
    [50, w - 100, 0, -(w - 100)].forEach((v, i) => b.setInt16(18 + i * 2, v));
    [0, 0, 700, 0].forEach((v, i) => b.setInt16(26 + i * 2, v));
    return new Uint8Array(b.buffer);
  };
  const glyf: number[] = [], loca = new DataView(new ArrayBuffer((N + 1) * 2));
  for (let g = 0; g < N; g++) { loca.setUint16(g * 2, glyf.length / 2); if (!empty(g)) glyf.push(...glyph(widths[g])); }
  loca.setUint16(N * 2, glyf.length / 2);
  const head = new DataView(new ArrayBuffer(54));
  head.setUint32(0, 0x00010000); head.setUint32(12, 0x5f0f3cf5); head.setUint16(18, 1000); head.setInt16(40, 889); head.setInt16(42, 700); head.setUint16(46, 8); head.setInt16(48, 2);
  const hhea = new DataView(new ArrayBuffer(36));
  hhea.setUint32(0, 0x00010000); hhea.setInt16(4, 800); hhea.setInt16(6, -200); hhea.setUint16(10, 889); hhea.setInt16(18, 1); hhea.setUint16(34, N);
  const maxp = new DataView(new ArrayBuffer(32));
  maxp.setUint32(0, 0x00010000); maxp.setUint16(4, N); maxp.setUint16(6, 4); maxp.setUint16(8, 1); maxp.setUint16(14, 1);
  const hmtx = new DataView(new ArrayBuffer(N * 4));
  widths.forEach((w, g) => hmtx.setUint16(g * 4, w));
  const tables: [string, Uint8Array][] = [['glyf', new Uint8Array(glyf)], ['head', new Uint8Array(head.buffer)], ['hhea', new Uint8Array(hhea.buffer)], ['hmtx', new Uint8Array(hmtx.buffer)], ['loca', new Uint8Array(loca.buffer)], ['maxp', new Uint8Array(maxp.buffer)]];
  const pad = (n: number) => (n + 3) & ~3;
  const size = 12 + tables.length * 16 + tables.reduce((n, [, t]) => n + pad(t.length), 0);
  const out = new Uint8Array(size), dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000); dv.setUint16(4, tables.length); dv.setUint16(6, 64); dv.setUint16(8, 2); dv.setUint16(10, tables.length * 16 - 64);
  let at = 12 + tables.length * 16;
  tables.forEach(([tag, t], i) => {
    [...tag].forEach((c, k) => out[12 + i * 16 + k] = c.charCodeAt(0));
    dv.setUint32(12 + i * 16 + 8, at); dv.setUint32(12 + i * 16 + 12, t.length);
    out.set(t, at); at += pad(t.length);
  });
  return { bytes: out, widths };
}

export async function glyphNumbersDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const { bytes, widths } = standardOrderFont();
  const file = ctx.register(ctx.flateStream(bytes, { Length1: bytes.length }));
  const fd = ctx.register(ctx.obj({ Type: 'FontDescriptor', FontName: 'AAAAAA+Boxes', Flags: 32, FontBBox: [0, -200, 900, 800], ItalicAngle: 0, Ascent: 800, Descent: -200, CapHeight: 700, StemV: 80, FontFile2: file }));
  const cid = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'CIDFontType2', BaseFont: 'AAAAAA+Boxes', CIDSystemInfo: ctx.obj({ Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Identity'), Supplement: 0 }), FontDescriptor: fd, CIDToGIDMap: 'Identity', DW: 556, W: [3, widths.slice(3)] }));
  const font = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: 'AAAAAA+Boxes', Encoding: 'Identity-H', DescendantFonts: [cid] }));
  const page = doc.addPage([595, 842]);
  page.node.set(PDFName.of('Resources'), ctx.obj({ Font: ctx.obj({ F1: font }) }));
  // "fi" and "fl" are single glyphs (192, 193), as typesetters write them
  const hex = (s: string) => [...s].map((ch) => (ch === '\ufb01' ? 192 : ch === '\ufb02' ? 193 : ch.charCodeAt(0) - 29).toString(16).padStart(4, '0')).join('');
  const lines = ['Natural logarithms 2011', 'speci\ufb01ed ri\ufb02e powder', 'Density 0.102 lb/in'];
  let ops = '';
  lines.forEach((l, i) => (ops += `BT /F1 14 Tf 50 ${760 - i * 30} Td <${hex(l)}> Tj ET\n`));
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(ops)));
  return doc.save();
}

/*
 * Fixture: a table whose heading spans two columns in two rows (a title over both, a unit centred between
 * them), and pages of small named tables for the list sheet of a large workbook.
 */
export async function spanningHeaderDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([595, 842]);
  const put = (s: string, x: number, y: number, centre = false) => page.drawText(s, { x: centre ? x - font.widthOfTextAtSize(s, 9) / 2 : x, y, size: 9, font });
  put('Melting Point,', 233, 760, true); put('Conductivity', 320, 760);
  put('F', 233, 748, true); put('k', 320, 748);
  put('Alloy', 60, 736); put('solidus', 200, 736); put('liquidus', 240, 736); put('Btu', 320, 736);
  [['2011', '995', '1190', '82.5'], ['2017', '995', '1185', '99.4'], ['2024', '995', '1180', '109.2'], ['3003', '1190', '1210', '111'], ['5052', '1100', '1200', '80'], ['6061', '1080', '1200', '104']]
    .forEach((r, i) => { put(r[0], 60, 722 - i * 13); put(r[1], 200, 722 - i * 13); put(r[2], 240, 722 - i * 13); put(r[3], 320, 722 - i * 13); });
  return doc.save();
}

export async function manyTablesDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let p = 1; p <= 11; p++) {
    const page = doc.addPage([595, 842]);
    page.drawText(`Table ${p}. Sizes of series ${p}`, { x: 60, y: 780, size: 10, font });
    [['Size', 'Width', 'Depth'], ['A', `${p}0`, '12'], ['B', `${p}5`, '14'], ['C', `${p}8`, '16']]
      .forEach((r, i) => r.forEach((c, k) => page.drawText(c, { x: 60 + k * 120, y: 762 - i * 14, size: 10, font })));
  }
  return doc.save();
}
