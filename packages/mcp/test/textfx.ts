/*
 * Fixture: a page whose font stores its text in IBM EBCDIC codes, like mainframe bank statements.
 * A Type3 font with code-only glyph names ("/Cc1") and no ToUnicode map; each glyph draws the real
 * letter with Courier (glyph advance = its width), so the page reads right while copied text is garbage. Code 0x01 is a
 * 10-unit blank "spacer" the generator puts between letters.
 */
import { PDFDocument, PDFName, PDFString, StandardFonts, rgb, degrees } from '@cantoo/pdf-lib';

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
function standardOrderFont(windows = false): { bytes: Uint8Array; widths: number[] } {
  const N = 258, narrow = new Set([...'iljtrfI.,;:!\'|'].map((c) => c.charCodeAt(0) - 29));
  const widths = Array.from({ length: N }, (_, g) => (g < 3 ? 0 : g === 3 || (g === 172 && !windows) ? 278 : narrow.has(g) ? 250 : g === 80 || g === 58 || g === 48 ? 889 : 556));
  const empty = (g: number) => g <= 3 || (g === 172 && !windows);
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

/** `windows`: the order the fonts of Windows keep (no no-break space at glyph 172), and a symbol font whose glyphs have numbers for names. */
export async function glyphNumbersDoc(windows = false): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const ctx = doc.context;
  const { bytes, widths } = standardOrderFont(windows);
  const file = ctx.register(ctx.flateStream(bytes, { Length1: bytes.length }));
  const fd = ctx.register(ctx.obj({ Type: 'FontDescriptor', FontName: 'AAAAAA+Boxes', Flags: 32, FontBBox: [0, -200, 900, 800], ItalicAngle: 0, Ascent: 800, Descent: -200, CapHeight: 700, StemV: 80, FontFile2: file }));
  const cid = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'CIDFontType2', BaseFont: 'AAAAAA+Boxes', CIDSystemInfo: ctx.obj({ Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Identity'), Supplement: 0 }), FontDescriptor: fd, CIDToGIDMap: 'Identity', DW: 556, W: [3, widths.slice(3)] }));
  const font = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: 'AAAAAA+Boxes', Encoding: 'Identity-H', DescendantFonts: [cid] }));
  const page = doc.addPage([595, 842]);
  const pi = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'MathematicalPi-One', FirstChar: 1, LastChar: 2, Widths: [600, 600], Encoding: ctx.obj({ Type: 'Encoding', Differences: [1, PDFName.of('H11003'), PDFName.of('H9251')] }) }));
  page.node.set(PDFName.of('Resources'), ctx.obj({ Font: ctx.obj({ F1: font, F2: pi }) }));
  // "fi" and "fl" are single glyphs (192, 193), as typesetters write them
  const hex = (s: string) => [...s].map((ch) => (ch === '\ufb01' ? (windows ? 191 : 192) : ch === '\ufb02' ? (windows ? 192 : 193) : ch.charCodeAt(0) - 29).toString(16).padStart(4, '0')).join('');
  const lines = ['Natural logarithms 2011', 'speci\ufb01ed ri\ufb02e powder', 'Density 0.102 lb/in'];
  let ops = '';
  lines.forEach((l, i) => (ops += `BT /F1 14 Tf 50 ${760 - i * 30} Td <${hex(l)}> Tj ET\n`));
  // glyphs 237 and 238 are the minus and the multiplication sign there
  if (windows) ops += `BT /F1 14 Tf 50 640 Td <${hex('Offset 5')}000300ee0003${hex('3')}000300ed0003${hex('2')}> Tj ET BT /F2 14 Tf 50 600 Td <0102> Tj ET\n`;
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

/**
 * Tables whose cells are drawn. Page 1: borders drawn cell by cell, no line between the body rows, a merged
 * heading, a wrapped entry and an entry longer than its cell. Page 2: vertical rules without joints, two
 * figures under one heading, a fraction beside a whole number. Page 3: a table set sideways. Page 4: a
 * drawing made of lines with letters on it, and a frame around a paragraph.
 */
export async function ruledTablesDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const add = () => {
    const page = doc.addPage([595, 842]);
    const put = (s: string, x: number, y: number, size = 9) => page.drawText(s, { x, y, size, font });
    const line = (x1: number, y1: number, x2: number, y2: number) => page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: 0.5 });
    return { page, put, line };
  };
  {
    const { put, line } = add(), xs = [60, 160, 230, 300, 420], ys = [760, 744, 728, 702, 686, 670];
    put('Table 1. Bolt sizes', 60, 768);
    line(60, 760, 420, 760); line(160, 744, 300, 744); line(60, 728, 420, 728); line(60, 670, 420, 670);
    for (const [r, y] of ys.slice(0, -1).entries()) for (const x of xs) if (!(r === 0 && x === 230)) line(x, y, x, ys[r + 1]);
    put('Name', 64, 740); put('Diameter', 200, 748); put('Min.', 164, 732); put('Max.', 234, 732); put('Use', 304, 740);
    [['M6 bolt', '5.82', '6.00', 'for thin sheet'], ['M8 bolt', '7.78', '8.00', 'for brackets'], ['M10 bolt with long shoulder', '', '10.00', 'for frames']]
      .forEach((r, i) => { const y = [718, 690, 674][i]; r.forEach((c, k) => c && put(c, xs[k] + 4, y)); });
    put('and light covers', 304, 707);
  }
  {
    const symbol = await doc.embedFont(StandardFonts.Symbol); // Helvetica has no fraction slash
    const { page, put, line } = add(), xs = [60, 140, 240, 320];
    line(60, 760, 320, 760); line(60, 744, 320, 744); line(60, 680, 320, 680);
    for (const x of xs) line(x, 760, x, 680);
    put('Size', 64, 748); put('Limits', 176, 748); put('Weight', 244, 748);
    for (let i = 0; i < 4; i++) {
      const y = 732 - i * 15;
      put('1', 64, y); put('3', 69.2, y + 3, 5); page.drawText('\u2044', { x: 72, y, size: 9, font: symbol }); put(['4', '8', '5', '7'][i], 73.6, y - 1, 5);
      put(`${10 + i}.25`, 146, y); put(`${11 + i}.75`, 200, y); put(`${3 + i}.5`, 244, y);
    }
  }
  {
    const { page, line } = add(), rows = [['Teeth', 'Pitch', 'Bore'], ['12', '3.18', '8'], ['16', '4.24', '10'], ['20', '5.31', '12']];
    const put = (s: string, x: number, y: number) => page.drawText(s, { x, y, size: 9, font, rotate: degrees(90) });
    for (let r = 0; r <= 4; r++) line(100 + r * 16, 100, 100 + r * 16, 340);
    for (let c = 0; c <= 3; c++) line(100, 100 + c * 80, 164, 100 + c * 80);
    rows.forEach((r, i) => r.forEach((c, k) => put(c, 111 + i * 16, 104 + k * 80)));
  }
  {
    const { put, line } = add();
    line(100, 700, 300, 700); line(100, 600, 300, 600); line(100, 700, 100, 600); line(300, 700, 300, 600);
    line(140, 700, 140, 640); line(140, 640, 220, 640); line(220, 640, 220, 600); line(180, 700, 180, 670); line(180, 670, 300, 670);
    put('A', 118, 650); put('B', 200, 650); put('C', 240, 682);
    line(60, 500, 420, 500); line(60, 440, 420, 440); line(60, 500, 60, 440); line(420, 500, 420, 440);
    put('A frame around a paragraph says nothing about columns, so its', 66, 484); put('words are read as text and not as the cells of a table.', 66, 470);
  }
  return doc.save();
}

/**
 * A ruled price list that goes on over four pages under the same heads and a name of two lines, printed twice
 * over itself; its sizes, limits and prices stand in one box each, with no line between the rows. Then an
 * equation beside another, which is no table.
 */
/** A ruled table of formulas (a fraction, a power, a root) and one whose pairs of lines stand beside rows at other heights. */
export async function formulaTableDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]), font = await doc.embedFont(StandardFonts.Helvetica);
  const put = (s: string, x: number, y: number, size = 9) => page.drawText(s, { x, y, size, font });
  const line = (x1: number, y1: number, x2: number, y2: number, thickness = 0.5) => page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness });
  const box = (xs: number[], ys: number[]) => { for (const y of ys) line(xs[0], y, xs[xs.length - 1], y); for (const x of xs) line(x, ys[0], x, ys[ys.length - 1]); };
  box([60, 160, 300, 440], [780, 760, 720, 680]);
  put('Section', 64, 767); put('Area', 164, 767); put('Radius', 304, 767);
  put('Ring', 64, 737); put('A =', 164, 737); put('D', 184, 744); put('2', 190.8, 748, 5); put('+ d', 196, 744); line(183, 740.5, 211, 740.5); put('4', 194, 731);
  put('k =', 304, 737); put('16', 335, 737); page.drawSvgPath('M 324 -738 L 327 -733 L 331 -748 L 348 -748', { x: 0, y: 0, borderWidth: 0.5, borderColor: rgb(0, 0, 0) });
  put('Bar', 64, 697); put('A = 12', 164, 697); put('k = 3', 304, 697);
  // feeds over speeds, one pair for the three grades beside it
  const xs = [60, 160, 220, 270, 320, 370, 420];
  line(60, 640, 420, 640); line(60, 620, 420, 620); line(60, 560, 420, 560); line(60, 500, 420, 500);
  for (const x of xs) line(x, 640, x, 500);
  ['Grade', 'Hardness', 'Cut 1', 'Cut 2', 'Cut 3', 'Cut 4'].forEach((s, i) => put(s, xs[i] + 4, 627));
  for (let b = 0; b < 2; b++) {
    for (let i = 0; i < 3; i++) { put(`Class ${b * 3 + i + 1}0`, 64, 606 - b * 60 - i * 18); put(`${120 + (b * 3 + i) * 10}`, 164, 606 - b * 60 - i * 18); }
    for (let c = 0; c < 4; c++) { put(`${11 + c + b * 4}`, xs[c + 2] + 4, 595 - b * 60); put(`${210 + c * 10 + b * 100}`, xs[c + 2] + 4, 583 - b * 60); }
  }
  return doc.save();
}

export async function priceTablesDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let p = 0; p < 4; p++) {
    const page = doc.addPage([595, 842]);
    const line = (x1: number, y1: number, x2: number, y2: number) => page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: 0.5 });
    const put = (s: string, x: number, y: number) => page.drawText(s, { x, y, size: 9, font });
    const mid = (s: string, y: number, off = 0) => put(s, 220 - font.widthOfTextAtSize(s, 9) / 2 + off, y);
    mid('Table 5. (Continued) Socket screws of steel', 812); mid('Table 5. (Continued) Socket screws of steel', 812, 0.3);
    mid('with their limits and prices', 801);
    const xs = [60, 160, 260, 380], top = 796;
    line(60, top, 380, top); line(60, top - 16, 380, top - 16); line(60, top - 86, 380, top - 86);
    for (const x of xs) line(x, top, x, top - 86);
    put('Size and pitch', 64, top - 11); put('Limits', 194, top - 11); put('Price', 264, top - 11);
    for (let i = 0; i < 5; i++) {
      const y = top - 28 - i * 13;
      put(`M${p * 5 + i + 2} x 0.${i + 4}5`, 64, y); put(`${i + 5}.98`, 170, y); put(`${i + 5}.75`, 220, y);
      put(p === 0 && i === 2 ? '$55,00' : `$${i + 41},500`, 264, y);
    }
  }
  const page = doc.addPage([595, 842]);
  const put = (s: string, x: number, y: number) => page.drawText(s, { x, y, size: 9, font });
  put('P =', 60, 700); put('63,000 T', 90, 706); put('(4)', 180, 700); put('n =', 260, 700); put('120 f', 290, 706); put('(5)', 380, 700);
  put('N d', 98, 694); put('p', 300, 694);
  return doc.save();
}

/** Two ruled tables: over the first stands a letter of a drawing, over the second a footnote; and a sign of an equation font. */
export async function notNamesDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]), font = await doc.embedFont(StandardFonts.Helvetica);
  const put = (s: string, x: number, y: number) => page.drawText(s, { x, y, size: 9, font });
  const line = (x1: number, y1: number, x2: number, y2: number) => page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: 0.5 });
  [[760, 'E'], [560, 'a Taps over this size are made to order']].forEach(([top, over], n) => {
    const y = top as number;
    put(over as string, n ? 100 : 180, y + 5);
    for (let i = 0; i < 5; i++) line(100, y - i * 16, 340, y - i * 16);
    for (const x of [100, 180, 260, 340]) line(x, y, x, y - 64);
    for (let r = 0; r < 4; r++) for (let c = 0; c < 3; c++) put(r ? `${(r * 7 + c * 3) / 2}` : ['Size', 'Width', 'Depth'][c], 104 + c * 80, y - 11 - r * 16);
  });
  // a Type1 font of an equation editor: code 0x23 draws the times sign, its map calls it "#"
  const map = doc.context.register(doc.context.flateStream('/CIDInit /ProcSet findresource begin 12 dict begin begincmap 1 begincodespacerange <00> <ff> endcodespacerange 1 beginbfchar <23> <0023> endbfchar endcmap end end'));
  const mm = doc.context.register(doc.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'ABCDEF+MMBinary', FirstChar: 35, LastChar: 35, Widths: [600], ToUnicode: map }));
  page.node.setFontDictionary(PDFName.of('MM'), mm);
  const content = doc.context.register(doc.context.flateStream('BT /MM 12 Tf 100 300 Td (#) Tj ET'));
  page.node.addContentStream(content);
  return doc.save();
}

/**
 * One line of text whose old words cannot be changed as ordinary page text: letters drawn by small procedures
 * (Type3, one show operator per letter, as browsers print), a line inside a form XObject, and a line on which an
 * earlier edit covered a word and wrote a wider one over it without moving the rest.
 */
export async function hardToEditDoc(kind: 'type3' | 'form' | 'covered'): Promise<Uint8Array> {
  const d = await PDFDocument.create(), page = d.addPage([595, 842]), ctx = d.context, N = (s: string) => PDFName.of(s);
  const text = 'Okul 1-B Listesi', codes = [...new Set(text)], w = 1000;
  const proc = ctx.register(ctx.stream(`${w} 0 100 0 900 1400 d1 100 0 800 1400 re f`)), space = ctx.register(ctx.stream(`${w} 0 0 0 0 0 d1`));
  const cmap = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapType 2 def 1 begincodespacerange <00> <FF> endcodespacerange ${codes.length} beginbfchar ${codes.map((c, i) => `<${(i + 1).toString(16).padStart(2, '0')}> <${c.charCodeAt(0).toString(16).padStart(4, '0')}>`).join(' ')} endbfchar endcmap end end`;
  const type3 = ctx.register(ctx.obj({
    Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, w, 1500], FontMatrix: [1 / 2048, 0, 0, 1 / 2048, 0, 0], FirstChar: 1, LastChar: codes.length, Widths: codes.map(() => w),
    CharProcs: Object.fromEntries(codes.map((c, i) => [`g${i + 1}`, c === ' ' ? space : proc])), Encoding: { Type: 'Encoding', Differences: [1, ...codes.map((_, i) => N(`g${i + 1}`))] }, Resources: {}, ToUnicode: ctx.register(ctx.stream(cmap)),
  } as any));
  const helv = (await d.embedFont('Helvetica')).ref, bold = (await d.embedFont('Helvetica-Bold')).ref;
  const letters = `BT 1 0 0 1 60 740 Tm /T1 20 Tf ${[...text].map((c) => `<${(codes.indexOf(c) + 1).toString(16).padStart(2, '0')}> Tj ${(w / 2048) * 20} 0 Td`).join(' ')} ET`;
  if (kind === 'form') {
    const form = ctx.register(ctx.stream('q 0.1 0.2 0.6 rg BT /F1 20 Tf 10 40 Td (Okul 1-B Listesi) Tj ET Q', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 400, 100], Matrix: [1, 0, 0, 1, 50, 700], Resources: { Font: { F1: helv } } }));
    // the page has a font of the same name already
    page.node.set(N('Resources'), ctx.obj({ Font: { F1: bold }, XObject: { X1: form } }));
    page.node.set(N('Contents'), ctx.register(ctx.stream('q /X1 Do Q BT /F1 12 Tf 60 600 Td (Alt yazi) Tj ET')));
  } else {
    page.node.set(N('Resources'), ctx.obj({ Font: { T1: type3, F1: bold } }));
    // letters are 9.77 wide: "1-B" starts at 60 + 5 * 9.77
    const cover = kind === 'covered' ? 'q 1 1 1 rg 108.5 734 29.4 24 re f Q BT 0 g /F1 20 Tf 108.8 740 Td (1-FFF) Tj ET' : '';
    page.node.set(N('Contents'), ctx.register(ctx.stream(`${letters} ${cover}`)));
  }
  return d.save({ useObjectStreams: false });
}

/** A page with everything a Word file has to carry over: coloured type, a drawing, a list to be filled in under two rows of coloured headings, bold lines that are no headings. */
export async function looksDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const [plain, bold, serif] = [await doc.embedFont(StandardFonts.Helvetica), await doc.embedFont(StandardFonts.HelveticaBold), await doc.embedFont(StandardFonts.TimesRoman)];
  doc.setTitle('Looks <&> "test"');
  const p = doc.addPage([842, 595]);
  p.drawText('Class checklist', { x: 60, y: 540, size: 20, font: bold, color: rgb(0, 0.5, 0.4) });
  p.drawText('Mark every item with <w:t> & "quotes" as seen.', { x: 60, y: 520, size: 10, font: serif, color: rgb(0.8, 0, 0) });
  const xs = [60, 100, 260, 340, 420, 500, 580], top = 500, h = 20;
  const fills = [rgb(0.1, 0.2, 0.3), rgb(0, 0.4, 0.8), rgb(0.7, 0.1, 0.2)];
  p.drawRectangle({ x: 60, y: top - 2 * h, width: 200, height: 2 * h, color: fills[0] });
  p.drawRectangle({ x: 260, y: top - h, width: 160, height: h, color: fills[1] });
  p.drawRectangle({ x: 420, y: top - h, width: 160, height: h, color: fills[2] });
  const line = (x1: number, y1: number, x2: number, y2: number) => p.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: 0.75, color: rgb(0.4, 0.45, 0.5) });
  const rows = 14;
  for (let r = 0; r <= rows; r++) line(r === 1 ? 260 : 60, top - r * h, 580, top - r * h);
  xs.forEach((x, k) => line(x, top - (k === 3 || k === 5 ? h : 0), x, top - rows * h));
  const w = (t: string, x: number, r: number, f = plain, c = rgb(0, 0, 0)) => p.drawText(t, { x, y: top - r * h - 13, size: 9, font: f, color: c });
  const white = rgb(1, 1, 1);
  w('No', 70, 0.5, bold, white); w('Name', 105, 0.5, bold, white); w('Reading', 322, 0, bold, white); w('Writing', 484, 0, bold, white);
  ['1.1', '1.2', '2.1', '2.2'].forEach((t, k) => w(t, 294 + k * 80, 1, bold));
  for (let r = 2; r < rows; r++) w(String(r - 1), 76, r);
  p.drawEllipse({ x: 700, y: 400, xScale: 60, yScale: 40, color: rgb(1, 0.6, 0) });
  ['Teacher: ____________', 'Principal: ____________', 'Date and place of the meeting', 'Signature of the parent'].forEach((t, k) => p.drawText(t, { x: 60, y: 180 - k * 24, size: 10, font: bold }));
  return doc.save();
}

/** More small files that kept a program busy: a page of endless nesting, bookmarks in a circle, a script of 200 MB of blanks, matches crowded over each other. */
export async function stallDoc(kind: 'endless' | 'ring' | 'script' | 'matches'): Promise<Uint8Array> {
  const doc = await PDFDocument.create(), font = await doc.embedFont(StandardFonts.Helvetica), ctx = doc.context, N = (s: string) => PDFName.of(s);
  const pages = ['First page', 'Second page', 'Third page'].map((t) => { const p = doc.addPage([595, 842]); p.drawText(t, { x: 50, y: 800, size: 12, font }); return p; });
  if (kind === 'endless') pages[1].node.addContentStream(ctx.register(ctx.flateStream('q '.repeat(600_000))));
  if (kind === 'ring') {
    const item = ctx.nextRef();
    ctx.assign(item, ctx.obj({ Title: PDFString.of('Round'), First: item, Next: item, Parent: item }));
    doc.catalog.set(N('Outlines'), ctx.register(ctx.obj({ First: item, Last: item })));
  }
  if (kind === 'script') doc.catalog.set(N('OpenAction'), ctx.obj({ S: 'JavaScript', JS: ctx.register(ctx.flateStream(new Uint8Array(200_000_000).fill(32))) }));
  if (kind === 'matches') { pages[0].node.setFontDictionary(N('F1'), font.ref); pages[0].node.addContentStream(ctx.register(ctx.flateStream(Array.from({ length: 3000 }, (_, i) => `BT /F1 8 Tf ${10 + (i % 2) * 300} ${(780 - i * 0.05).toFixed(2)} Td (Ayse Yilmaz) Tj ET`).join(' ')))); }
  return doc.save();
}

/** A form that draws itself again and again (200 times at every level), and a page full of rules, letters and small drawings: small files made to keep a program busy. */
export async function busyDoc(kind: 'forms' | 'page' | 'lettering' | 'signs'): Promise<Uint8Array> {
  const doc = await PDFDocument.create(), page = doc.addPage([595, 842]), font = await doc.embedFont(StandardFonts.Helvetica), ctx = doc.context;
  if (kind === 'forms') {
    const res = ctx.obj({ Font: { F1: font.ref } }), xo = ctx.obj({}) as any;
    (res as any).set(PDFName.of('XObject'), xo);
    const ref = ctx.register(ctx.stream(`BT /F1 9 Tf 10 10 Td (inner) Tj ET ${'/X Do '.repeat(200)}`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 595, 842], Resources: res }));
    xo.set(PDFName.of('X'), ref);
    page.node.setXObject(PDFName.of('X'), ref);
    page.drawText('Plain line of text', { x: 60, y: 700, size: 12, font });
    page.node.addContentStream(ctx.register(ctx.stream('q /X Do Q')));
    return doc.save();
  }
  if (kind === 'lettering') {
    // a drawing, and on each of eight pages thousands of large words over each other that its frame cuts off
    const put = (n: number) => Array.from({ length: n }, (_, i) => `BT /F1 40 Tf ${(i * 7) % 300} ${(i * 13) % 760} Td (Wide words ${i}) Tj ET`).join(' ');
    const body = ctx.register(ctx.flateStream(`1 w 50 50 400 300 re S 0 0 1 1 re W n ${put(4500)}`));
    for (let k = 0; k < 8; k++) { const p = k ? doc.addPage([595, 842]) : page; p.node.setFontDictionary(PDFName.of('F1'), font.ref); p.node.addContentStream(body); }
    return doc.save();
  }
  if (kind === 'signs') {
    // indices, marks and letters of formulas crowded between the lines of a text
    const tex = (name: string) => ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: name, FirstChar: 0, LastChar: 255, Widths: Array.from({ length: 256 }, () => 500), Encoding: { Type: 'Encoding', BaseEncoding: 'WinAnsiEncoding', Differences: [1, PDFName.of('macron')] } }));
    page.node.setFontDictionary(PDFName.of('F1'), font.ref); page.node.setFontDictionary(PDFName.of('I'), tex('CMMI10')); page.node.setFontDictionary(PDFName.of('R'), tex('CMR10'));
    const ops: string[] = [];
    for (let k = 0; k < 130; k++) {
      const y = 820 - k * 6;
      ops.push(`BT /F1 10 Tf 20 ${y} Td (the energy) Tj ET`);
      for (let i = 0; i < 28; i++) ops.push(`BT /I 10 Tf ${80 + i * 17} ${y} Td (x) Tj ET BT /I 6 Tf ${85 + i * 17} ${y + 3} Td (n) Tj ET ${i % 3 ? '' : `BT /R 10 Tf ${80 + i * 17} ${y} Td <01> Tj ET`}`);
    }
    page.node.addContentStream(ctx.register(ctx.flateStream(ops.join(' '))));
    return doc.save();
  }
  let c = `BT /${page.node.newFontDictionary('Q', font.ref).asString().slice(1)} 8 Tf `;
  for (let i = 0; i < 12000; i++) c += `1 0 0 1 ${20 + (i % 110) * 5} ${20 + Math.floor(i / 110) * 7} Tm (a${i % 10}) Tj `;
  c += 'ET 0.4 w ';
  for (let i = 0; i < 6000; i++) c += `${20 + (i % 60) * 9} ${19 + Math.floor(i / 60) * 7.9} m ${26 + (i % 60) * 9} ${19 + Math.floor(i / 60) * 7.9} l S `;
  for (let i = 0; i < 3000; i++) c += `${15 + (i % 55) * 10} ${15 + Math.floor(i / 55) * 14} 2 2 re f `;
  page.node.addContentStream(ctx.register(ctx.stream(c)));
  return doc.save();
}

/**
 * A page as scientific articles have it: running text with powers and indices, formulas on lines of their own
 * (one of them with a sign nobody knows), and a chart with numbers at its axes.
 */
export async function formulasDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create(), p = doc.addPage([595, 842]), ctx = doc.context;
  // fonts by the names TeX gives them; the letters are where the standard encoding has them
  const font = (name: string, more: Record<number, string> = {}) => ctx.register(ctx.obj({
    Type: 'Font', Subtype: 'Type1', BaseFont: name, FirstChar: 0, LastChar: 255, Widths: Array.from({ length: 256 }, () => 500),
    Encoding: { Type: 'Encoding', BaseEncoding: 'WinAnsiEncoding', Differences: Object.entries(more).flatMap(([k, v]) => [Number(k), PDFName.of(v)]) },
  }));
  const names: Record<string, PDFRef> = { R: font('CMR10'), I: font('CMMI10'), S: font('CMSY10', { 1: 'minus' }), X: font('CMEX10'), T: await doc.embedFont(StandardFonts.TimesRoman).then((f) => f.ref) };
  for (const [k, ref] of Object.entries(names)) p.node.setFontDictionary(PDFName.of(k), ref);
  const ops: string[] = [];
  const put = (f: string, size: number, x: number, y: number, s: string) => ops.push(`BT /${f} ${size} Tf ${x} ${y} Td <${[...s].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('')}> Tj ET`);
  const said = 'The energy of the particles was measured in every run and is given here for all of them';
  for (let k = 0; k < 4; k++) put('T', 11, 72, 780 - k * 16, said);
  // 10 with a power, in the middle of a line
  put('T', 11, 72, 716, 'The number of counts was close to 10'); put('T', 7, 239, 720.5, '16'); put('T', 11, 249, 716, 'in all of the runs that were made in the spring');
  // E = mc^2 (1)
  put('I', 10, 250, 680, 'E'); put('R', 10, 258, 680, '='); put('I', 10, 266, 680, 'mc'); put('R', 7, 276, 684.5, '2'); put('R', 10, 439, 680, '(1)');
  for (let k = 0; k < 3; k++) put('T', 11, 72, 650 - k * 16, said);
  // x = (a + b) / 2
  put('I', 10, 250, 580, 'x'); put('R', 10, 258, 580, '='); put('I', 10, 270, 587, 'a'); put('R', 10, 277, 587, '+'); put('I', 10, 284, 587, 'b'); put('R', 10, 277, 573, '2'); ops.push('0.4 w 269 582.5 m 290 582.5 l S');
  for (let k = 0; k < 3; k++) put('T', 11, 72, 548 - k * 16, said);
  // two signs over each other: no formula anyone could be sure of
  put('I', 10, 250, 484, 'y'); put('R', 10, 258, 484, '='); put('I', 10, 268, 484, 'a'); put('I', 10, 269, 486, 'q'); put('R', 10, 276, 484, '+'); put('R', 10, 284, 484, '1');
  for (let k = 0; k < 3; k++) put('T', 11, 72, 452 - k * 16, said);
  // the chart: a frame, a curve, numbers
  ops.push('0.8 w 200 200 200 160 re S 1 0 0 RG 1.2 w 200 210 m 260 350 330 220 400 350 c S 0 0 1 RG 200 350 m 250 230 340 330 400 210 c S 0 G');
  for (let k = 0; k <= 4; k++) { put('T', 9, 197 + k * 50, 188, String(k)); put('T', 9, 180, 197 + k * 38, `1.${k}`); }
  put('T', 9, 280, 172, 'time');
  put('T', 10, 150, 150, 'Figure 1. The energy of the particles against the time of the run.');
  for (let k = 0; k < 3; k++) put('T', 11, 72, 120 - k * 16, said);
  p.node.addContentStream(ctx.register(ctx.flateStream(ops.join('\n'))));
  return doc.save();
}

/** Text set with wide spacing; a fraction and a letter with a bar stand within a sentence of it. */
export async function inlineFormulaDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create(), p = doc.addPage([595, 842]), ctx = doc.context, times = await doc.embedFont(StandardFonts.TimesRoman);
  const font = (name: string, more: Record<number, string> = {}) => ctx.register(ctx.obj({
    Type: 'Font', Subtype: 'Type1', BaseFont: name, FirstChar: 0, LastChar: 255, Widths: Array.from({ length: 256 }, () => 500),
    Encoding: { Type: 'Encoding', BaseEncoding: 'WinAnsiEncoding', Differences: Object.entries(more).flatMap(([k, v]) => [Number(k), PDFName.of(v)]) },
  }));
  const names: Record<string, PDFRef> = { R: font('CMR10', { 1: 'macron' }), I: font('CMMI10'), T: times.ref };
  for (const [k, ref] of Object.entries(names)) p.node.setFontDictionary(PDFName.of(k), ref);
  const ops: string[] = [];
  const put = (f: string, size: number, x: number, y: number, s: string) => ops.push(`BT /${f} ${size} Tf ${x} ${y} Td <${[...s].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('')}> Tj ET`);
  // lines set far apart, all of one width
  const said = ['The energy of the particles was measured in every run and is', 'given here for all of them, together with the temperature that', 'was kept in the room while the runs were made and the time of', 'the day at which each of them began and was over in the end so', 'that the reader can see what was done and when it was done by', 'those who took part in the work that is described in this text'];
  const wide = Math.max(...said.map((s) => times.widthOfTextAtSize(s, 12))) + 4, line = (y: number, s: string) => ops.push(`BT /T 12 Tf ${((wide - times.widthOfTextAtSize(s, 12)) / (s.split(' ').length - 1)).toFixed(4)} Tw 72 ${y} Td (${s}) Tj ET 0 Tw`);
  said.forEach((s, k) => line(760 - k * 25, s));
  line(610, 'which was written in the spring of the year after the last run');
  // … the ratio a/b of the runs …, … the mean x with a bar …
  ops.push('0 Tw');
  put('T', 12, 72, 585, 'The ratio'); put('I', 8, 124, 590, 'a'); put('I', 8, 124, 579, 'b'); ops.push('0.4 w 123 588 m 129 588 l S'); put('T', 12, 134, 585, 'was the same in all runs, the mean'); put('I', 12, 312, 585, 'x'); put('R', 12, 312.3, 588, '\u0001'); put('T', 12, 323, 585, 'was not.');
  said.forEach((s, k) => line(520 - k * 25, s));
  p.node.addContentStream(ctx.register(ctx.flateStream(ops.join('\n'))));
  return doc.save();
}

/**
 * A page as TeX sets it: a slanted word in CMTI10, a "maps to" arrow made of two signs, a barred letter whose bar's
 * neighbour on the next line reaches up to it, and a drawing that brings a date its frame cuts off.
 */
export async function texFacesDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create(), p = doc.addPage([595, 842]), ctx = doc.context, times = await doc.embedFont(StandardFonts.TimesRoman);
  const font = (name: string, more: Record<number, string> = {}, width: Record<number, number> = {}) => ctx.register(ctx.obj({
    Type: 'Font', Subtype: 'Type1', BaseFont: name, FirstChar: 0, LastChar: 255, Widths: Array.from({ length: 256 }, (_, k) => width[k] ?? 500),
    Encoding: { Type: 'Encoding', BaseEncoding: 'WinAnsiEncoding', Differences: Object.entries(more).flatMap(([k, v]) => [Number(k), PDFName.of(v)]) },
  }));
  const names: Record<string, PDFRef> = { R: font('CMR10', { 1: 'macron' }), I: font('CMMI10', { 15: 'g15' }), K: font('CMTI10'), S: font('CMSY10', { 33: 'arrowright', 55: 'seven' }, { 33: 1000, 55: 0 }), T: times.ref };
  for (const [k, ref] of Object.entries(names)) p.node.setFontDictionary(PDFName.of(k), ref);
  const ops: string[] = [];
  const put = (f: string, size: number, x: number, y: number, s: string) => ops.push(`BT /${f} ${size} Tf ${x} ${y} Td <${[...s].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('')}> Tj ET`);
  ['The energy of the particles was measured in every run and is', 'given here for all of them, together with the temperature that'].forEach((t, k) => put('T', 12, 72, 760 - k * 13, t));
  put('T', 12, 72, 734, 'was kept in the room, and we call it'); put('K', 12, 262, 734, 'slanted'); put('T', 12, 310, 734, 'from here on.');
  put('T', 12, 72, 721, 'The rule'); put('I', 12, 120, 721, 'u'); put('S', 12, 130, 721, '7!'); put('I', 12, 146, 721, 'u'); put('R', 12, 146, 721, '\u0001'); put('T', 12, 156, 721, 'was used in all runs that were made.');
  put('T', 12, 72, 708, 'The same'); put('I', 12, 147, 708, 'v'); put('R', 12, 147, 711, '\u0001'); put('T', 12, 158, 708, 'was not, as it was written in the spring.');
  // a sign the file gives no name for: only its code tells
  put('T', 12, 72, 695, 'It holds for small'); put('I', 12, 172, 695, '\u000f'); put('T', 12, 184, 695, 'and for no other value.');
  // the drawing: a frame, a curve and a word; the date below lies outside the frame
  ops.push('q 100 400 300 200 re W n 1 w 110 410 280 180 re S 110 410 m 200 500 300 420 390 590 c S');
  put('T', 12, 200, 540, 'liquid'); put('T', 4, 250, 385, 'Wednesday, January 6');
  ops.push('Q');
  put('T', 12, 72, 360, 'The figure above shows how the energy grows with the temperature.');
  p.node.addContentStream(ctx.register(ctx.flateStream(ops.join('\n'))));
  return doc.save();
}

/** Two columns of text, a formula as wide as the page between them, and two columns again. */
export async function wideFormulaDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create(), p = doc.addPage([595, 842]), ctx = doc.context, times = await doc.embedFont(StandardFonts.TimesRoman);
  for (const [k, name] of [['R', 'CMR10'], ['I', 'CMMI10']]) p.node.setFontDictionary(PDFName.of(k), ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: name, FirstChar: 0, LastChar: 255, Widths: Array.from({ length: 256 }, () => 500), Encoding: 'WinAnsiEncoding' })));
  p.node.setFontDictionary(PDFName.of('T'), times.ref);
  const ops: string[] = [], put = (f: string, size: number, x: number, y: number, s: string) => ops.push(`BT /${f} ${size} Tf ${x} ${y} Td (${s.replace(/[()]/g, '\\\\$&')}) Tj ET`);
  const text = (x: number, y: number, name: string) => { for (let k = 0; k < 12; k++) put('T', 10, x, y - k * 12, `${name} ${k} the energy of all particles was seen in every`); };
  text(60, 780, 'upper left'); text(310, 780, 'upper right');
  [...'y=a+b+c+d+e+g+h+k+m+n+p+q+r+s+t+u'].forEach((c, k) => put(/[a-z]/.test(c) ? 'I' : 'R', 10, 130 + k * 10, 610, c));
  put('I', 10, 460, 617, 'v'); put('I', 10, 460, 603, 'w'); ops.push('0.4 w 458 612.5 m 468 612.5 l S'); put('R', 10, 520, 610, '(7)');
  text(60, 570, 'lower left'); text(310, 570, 'lower right');
  p.node.addContentStream(ctx.register(ctx.flateStream(ops.join('\n'))));
  return doc.save();
}

/** A form as offices print them: a table with a smaller table standing in one of its cells. */
export async function nestedTableDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create(), f = await doc.embedFont(StandardFonts.Helvetica), p = doc.addPage([595, 842]);
  const grid = (xs: number[], ys: number[], w = 0.8) => {
    for (const x of xs) p.drawLine({ start: { x, y: ys[0] }, end: { x, y: ys[ys.length - 1] }, thickness: w });
    for (const y of ys) p.drawLine({ start: { x: xs[0], y }, end: { x: xs[xs.length - 1], y }, thickness: w });
  };
  const w = (s: string, x: number, y: number) => p.drawText(s, { x, y, size: 10, font: f });
  w('Application for the summer course', 60, 790);
  grid([60, 200, 535], [770, 740, 600, 570]);
  w('Name', 66, 750); w('Ada Lovelace', 206, 750); w('Courses taken', 66, 720); w('Fill in one row for each course.', 206, 725); w('Signature', 66, 580);
  grid([220, 320, 420, 515], [710, 690, 670, 650, 630]);
  [['Course', 'Year', 'Grade'], ['Algebra', '1831', '95'], ['Logic', '1833', '88'], ['Physics', '1834', '91']].forEach((r, i) => r.forEach((t, k) => w(t, 226 + k * 100, 696 - i * 20)));
  w('Only signed forms are accepted.', 60, 540);
  return doc.save();
}

/** Two columns that stand only 10 points apart, the second paragraph of each beginning set in. */
export async function closeColumnsDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create(), f = await doc.embedFont(StandardFonts.TimesRoman), p = doc.addPage([595, 842]);
  ['left', 'right'].forEach((side, c) => {
    const x = 72 + c * 239, width = 229;
    for (let k = 0; k < 16; k++) {
      const words = `${side} ${k} the energy of all particles was seen${k === 7 ? ' twice.' : ' in every run'}`.split(' '), begin = k === 8 ? 12 : 0;
      const free = width - begin - words.reduce((n, t) => n + f.widthOfTextAtSize(t, 10), 0);
      let at = x + begin;
      for (const t of words) { p.drawText(t, { x: at, y: 780 - k * 12, size: 10, font: f }); at += f.widthOfTextAtSize(t, 10) + free / (words.length - 1); }
    }
  });
  return doc.save();
}
