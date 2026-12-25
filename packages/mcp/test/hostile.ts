/*
 * Files made to keep a reader busy or to use up its memory: small on disk, enormous when taken at their word.
 * Each must be opened and read within seconds; before the limits they blocked the program for minutes or ended it.
 */
import zlib from 'node:zlib';
import { engineOps, structure, textenc, type Engine } from '@ustapdf/core';

type Obj = string | { data: string | Uint8Array };
function pdf(objs: Obj[]): Uint8Array {
  const parts = [Buffer.from('%PDF-1.7\n')], off: number[] = [];
  let len = parts[0].length;
  const push = (b: Buffer) => { parts.push(b); len += b.length; };
  objs.forEach((o, i) => {
    off.push(len);
    if (typeof o === 'string') return push(Buffer.from(`${i + 1} 0 obj\n${o}\nendobj\n`, 'latin1'));
    const z = zlib.deflateSync(typeof o.data === 'string' ? Buffer.from(o.data, 'latin1') : o.data);
    push(Buffer.from(`${i + 1} 0 obj\n<< /Filter /FlateDecode /Length ${z.length} >>\nstream\n`)); push(z); push(Buffer.from('\nendstream\nendobj\n'));
  });
  const x = len;
  push(Buffer.from(`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${off.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`));
  return new Uint8Array(Buffer.concat(parts));
}
/** One page (its font is object 5); further objects begin at number 6. */
const page = (content: string, extra: Obj[] = [], font = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>') => pdf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
  `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> ${extra.length ? '/XObject << /I 6 0 R >>' : ''} >> >>`, { data: content }, font, ...extra]);
const many = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i)).join('\n');
const text = (x: number, y: number, s: string, size = 8) => `BT /F ${size} Tf ${x.toFixed(2)} ${y.toFixed(2)} Td (${s}) Tj ET`;
const box = (rows: number, cols: number) => `${many(rows + 1, (i) => `20 ${20 + (i * 760) / rows} m 580 ${20 + (i * 760) / rows} l S`)}\n${many(cols + 1, (j) => `${20 + (j * 560) / cols} 20 m ${20 + (j * 560) / cols} 780 l S`)}\n`;
/** `n` composite fonts that share one list of widths */
const fonts = (n: number, widths: string, more = ''): Obj[] => [
  ...Array.from({ length: n }, (_, i) => `<< /Type /Font /Subtype /Type0 /BaseFont /A${i} /Encoding /Identity-H /DescendantFonts [${6 + n + i} 0 R] >>`),
  ...Array.from({ length: n }, (_, i) => `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /A${i} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /W ${widths} ${more} >>`)];

/** A TrueType file whose cmap table says it maps the characters 0 to 4 billion. */
function endlessCmap(): Uint8Array {
  const names = ['cmap', 'head', 'hhea', 'hmtx', 'loca', 'maxp'], at = 12 + 16 * names.length, f = Buffer.alloc(at + 60 * names.length);
  f.writeUInt32BE(0x10000, 0); f.writeUInt16BE(names.length, 4);
  names.forEach((n, i) => { f.write(n, 12 + i * 16, 'latin1'); f.writeUInt32BE(at + i * 60, 20 + i * 16); f.writeUInt32BE(60, 24 + i * 16); });
  f.writeUInt16BE(1, at + 2); f.writeUInt16BE(3, at + 4); f.writeUInt16BE(10, at + 6); f.writeUInt32BE(12, at + 8);
  f.writeUInt16BE(12, at + 12); f.writeUInt32BE(28, at + 16); f.writeUInt32BE(1, at + 24); f.writeUInt32BE(0xfffffffe, at + 32); f.writeUInt32BE(1, at + 36);
  return f;
}

export async function hostileTests(check: (cond: boolean, msg: string) => void, engine: Engine) {
  const within = async (what: string, seconds: number, run: () => Promise<unknown>) => {
    const t = Date.now(), failed = await run().then(() => '', (e) => String(e?.message ?? e)), took = (Date.now() - t) / 1000;
    check(!failed && took < seconds, `${what}: ${took.toFixed(1)} s${failed ? `, ${failed}` : ''}`);
  };
  const x = text(10, 10, 'x'), one = '[0 [500]]', file = (n: number) => `/FontDescriptor ${6 + 2 * n} 0 R`, descriptor = (n: number) => `<< /Type /FontDescriptor /FontName /A /FontFile2 ${7 + 2 * n} 0 R >>`;
  // looked at whenever a file is opened
  const opened: [string, Uint8Array][] = [
    ['thousands of fonts, each with 65,536 widths', page(x, fonts(3000, '[0 65535 500]'))],
    ['one font whose widths are listed over and over', page(x, fonts(1, `[${many(60000, () => '0 65535 500')}]`))],
    ['a font that unpacks to 150 MB, used forty times', page(x, [...fonts(40, one, file(40)), descriptor(40), { data: new Uint8Array(150e6) }])],
    ['a font that says it holds four billion characters', page(x, [...fonts(1, one, file(1)), descriptor(1), { data: endlessCmap() }])],
    ['a character map of beginnings without an end', page(x, [{ data: 'beginbfchar '.repeat(150000) }, '<< /Type /Font /Subtype /Type1 /BaseFont /MMBinary /ToUnicode 6 0 R >>'])],
    ['glyph names that are words of the program', page(x, ['<< /Type /Font /Subtype /Type1 /BaseFont /X /Encoding << /Differences [1 /constructor /__proto__ /toString /H11003] >> >>'])],
  ];
  // every font has a tiny file of its own: the memory set aside for each must be as small as the file
  const own = 300, small = page(x, [...Array.from({ length: own }, (_, i) => fonts(1, one, `/FontDescriptor ${8 + i * 4} 0 R`).map((o) => (o as string).replace('[7 0 R]', `[${7 + i * 4} 0 R]`))).flatMap((f, i) => [...f, `<< /Type /FontDescriptor /FontName /A /FontFile2 ${9 + i * 4} 0 R >>`, { data: `file ${i}` }] as Obj[])]);
  const before = process.memoryUsage().arrayBuffers;
  await within('fonts, three hundred with a tiny file each', 10, () => textenc.hasBrokenText(engine, small));
  check(process.memoryUsage().arrayBuffers - before < 200e6, `…and little memory: ${((process.memoryUsage().arrayBuffers - before) / 1e6).toFixed(0)} MB`);
  for (const [what, b] of opened) await within(`fonts, ${what}`, 20, async () => { await textenc.hasBrokenText(engine, b); await textenc.fixTextEncoding(engine, b, { ocr: false }); });
  const drawn: [string, Uint8Array][] = [
    ['ten thousand lines across ten thousand', page(`${many(9990, (i) => `${i * 0.05} 0 m ${i * 0.05} 700 l S`)}\n${many(9990, (i) => `0 ${i * 0.05} m 600 ${i * 0.05} l S`)}\n${x}`)],
    ['one path of 300,000 corners', page(`0 0 m ${many(300000, (i) => `${i % 600} ${i % 2 ? 700 : 5} l`)} S ${x}`)],
    ['one word 40,000 times', page(many(40000, (i) => text(5 + (i % 590), 5 + ((i * 7) % 780), 'aa', 2)))],
    ['15,000 figures in six cells', page(box(3, 2) + many(15000, (i) => text(25 + ((i * 13) % 540), 25 + ((i * 7) % 740), String(i % 10), 1)))],
    ['cells of 80,000 digits', page(box(3, 3) + many(6, (i) => text(25 + (i % 3) * 187, 60 + Math.floor(i / 3) * 253, `${'1'.repeat(80000)}abcd`, 0.004)))],
    ['10,000 strokes in 100 frames', page(`${many(100, (i) => `${20 + i} ${20 + i} ${560 - 2 * i} ${760 - 2 * i} re S`)}\n${many(10000, (i) => `${130 + (i % 100) * 3.3} ${130 + Math.floor(i / 100) * 5} m ${132.5 + (i % 100) * 3.3} ${130 + Math.floor(i / 100) * 5} l S`)}\n${x}`)],
    ['8,000 fractions without a numerator', page(box(3, 3) + many(8000, (i) => text(25 + ((i * 5) % 540), 25 + ((i * 3) % 740), '/1 2', 1)))],
  ];
  for (const [what, b] of drawn) await within(`tables, ${what}`, 40, () => structure.extractTables(engine, b));

  await within('a picture of four billion bits a component', 10, () => engine.pageText(page(`q 100 0 0 100 50 50 cm /I Do Q ${x}`, ['<< /Type /XObject /Subtype /Image /Width 200 /Height 200 /ColorSpace /DeviceGray /BitsPerComponent 4294967295 /Length 4 >>\nstream\nabcd\nendstream']), 1, { rules: true }));

  // a cell whose borders are drawn only in part must not push the text of another out of the table
  const grid = many(6, (i) => many(5, (j) => `${i === 1 && j === 1 ? '' : `${100 + j * 60} ${700 - i * 20} m ${160 + j * 60} ${700 - i * 20} l S`}\n${i === 1 && j === 1 ? '' : `${100 + i * 60} ${700 - j * 20} m ${100 + i * 60} ${680 - j * 20} l S`}`));
  const words = Array.from({ length: 25 }, (_, k) => `w${'abcde'[Math.floor(k / 5)]}${'abcde'[k % 5]}`);
  const open = await structure.extractTables(engine, page(grid + '\n' + words.map((w, k) => text(104 + (k % 5) * 60, 686 - Math.floor(k / 5) * 20, w)).join('\n')));
  const read = open.flatMap((t) => t.rows.flat()).join(' ');
  check(open.length > 0 && words.every((w) => read.includes(w)), `no word of a table with open cells is lost: ${words.filter((w) => !read.includes(w)).join(' ') || 'all there'}`);

  // long texts: a change is found where it is
  const a = Array.from({ length: 5000 }, (_, i) => (i % 3 ? `line ${i}` : 'the same')), b = [...a];
  b[3100] = 'changed'; b.splice(40, 0, 'new'); [b[4001], b[4002]] = [b[4002], b[4001]];
  const d = engineOps.diffLines(a, b), side = (op: string) => d.filter((l) => l.op !== op).map((l) => l.text);
  check(side('+').join() === a.join() && side('-').join() === b.join() && d.filter((l) => l.op !== '=').length <= 6, `long texts are compared line by line: ${d.filter((l) => l.op !== '=').length} lines differ`);

  // text from a document must not run as a formula in the program that opens the .csv
  const csv = structure.toCsv([['=HYPERLINK("http://x")', '@SUM(1)', "+cmd|'/c calc'!A1", '-2+3', '-12.5', '+90 212 555 00 00', '- item', "a;=cmd|'/c calc'!A1;b"]]);
  check(csv === `"'=HYPERLINK(""http://x"")",'@SUM(1),'+cmd|'/c calc'!A1,-2+3,-12.5,+90 212 555 00 00,- item,"a;'=cmd|'/c calc'!A1;b"\r\n`, `CSV: cells that begin like a formula are text: ${csv.trim()}`);
  const wide = new TextDecoder().decode(structure.toXlsx([{ name: 'a', rows: [['x'], ['\ufffe=1+1\uffff']] }]));
  check(!/<f>/.test(wide) && wide.length > 0, 'xlsx: no cell is written as a formula');
}
