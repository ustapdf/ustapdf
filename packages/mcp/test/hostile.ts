/*
 * Files made to keep a reader busy or to use up its memory: small on disk, enormous when taken at their word.
 * Each must be opened and read within seconds; before the limits they blocked the program for minutes or ended it.
 */
import zlib from 'node:zlib';
import { autotag, docx, document as docOps, engineOps, formedit, forms, model3d, pages, pdfa, reduceimages, sign, structure, tags, textenc, type Engine } from '@ustapdf/core';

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

/** One 3D model of 30 MB in three thousand places, with two hundred views of five thousand parts each. */
export async function modelTests(within: (what: string, seconds: number, run: () => unknown) => Promise<void>) {
  const places = 3000, first = 7 + 200;
  const z = zlib.deflateSync(Buffer.concat([Buffer.from('U3D\0'), Buffer.alloc(30e6)]));
  const b = pdf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Annots [${Array.from({ length: places }, (_, i) => `${first + i} 0 R`).join(' ')}] >>`,
    `<< /Type /3D /Subtype /U3D /VA [${Array.from({ length: 200 }, (_, i) => `${7 + i} 0 R`).join(' ')}] /DV 0 /Filter /FlateDecode /Length ${z.length} >>\nstream\n${z.toString('latin1')}\nendstream`,
    `[${many(5000, (i) => `<< /Type /3DNode /N (part ${i}) /V true >>`)}]`, '<< /Type /3DRef /3DD 6 0 R >>',
    ...Array.from({ length: 200 }, (_, i) => `<< /Type /3DView /XN (${'v'.repeat(500)}${i}) /MS /M /C2W [1 0 0 0 1 0 0 0 1 0 0 0] /NA 5 0 R >>`),
    ...Array.from({ length: places }, () => '<< /Type /Annot /Subtype /3D /Rect [50 50 300 300] /3DD 4 0 R >>')]);
  await within('3D, one model in 3,000 places: the list', 15, () => model3d.list3dModels(b));
  await within('…what is known of each', 15, () => model3d.describe3dModels(b));
  await within('…opening one, and its parts in a view', 15, async () => { const g = await model3d.get3dModel(b, 1); for (let i = 0; i < 20000; i++) model3d.partState(g.views[i % 200], `part ${i % 5000}`, ['a', 'b']); });
}

/** A TrueType file whose cmap table says it maps the characters 0 to 4 billion. */
function endlessCmap(): Uint8Array {
  const names = ['cmap', 'head', 'hhea', 'hmtx', 'loca', 'maxp'], at = 12 + 16 * names.length, f = Buffer.alloc(at + 60 * names.length);
  f.writeUInt32BE(0x10000, 0); f.writeUInt16BE(names.length, 4);
  names.forEach((n, i) => { f.write(n, 12 + i * 16, 'latin1'); f.writeUInt32BE(at + i * 60, 20 + i * 16); f.writeUInt32BE(60, 24 + i * 16); });
  f.writeUInt16BE(1, at + 2); f.writeUInt16BE(3, at + 4); f.writeUInt16BE(10, at + 6); f.writeUInt32BE(12, at + 8);
  f.writeUInt16BE(12, at + 12); f.writeUInt32BE(28, at + 16); f.writeUInt32BE(1, at + 24); f.writeUInt32BE(0xfffffffe, at + 32); f.writeUInt32BE(1, at + 36);
  return f;
}

const timed = (check: (cond: boolean, msg: string) => void) => async (what: string, seconds: number, run: () => Promise<unknown>) => {
  const t = Date.now(), failed = await run().then(() => '', (e) => String(e?.message ?? e)), took = (Date.now() - t) / 1000;
  check(!failed && took < seconds, `${what}: ${took.toFixed(1)} s${failed ? `, ${failed}` : ''}`);
};

export async function hostileTests(check: (cond: boolean, msg: string) => void, engine: Engine) {
  const within = timed(check);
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

  await modelTests(within);

  await treeTests(check, engine);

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

/** Trees that hold themselves, pages that move, and the work of the newer parts. */
export async function treeTests(check: (cond: boolean, msg: string) => void, engine: Engine) {
  const within = timed(check), x = text(10, 10, 'x'), one = '[0 [500]]';
  const nothing = async (run: () => Promise<unknown>) => { await run().catch(() => {}); }; // (a refusal is an answer too)
  // pages that move: what hangs on them is followed, and must not lead round in circles
  const book = (catalog: string, leaf: string, extra: Obj[]) => pdf([`<< /Type /Catalog /Pages 2 0 R ${catalog} >>`, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] ${leaf} >>`, ...extra]);
  const again = (b: Uint8Array) => async () => { await pages.merge([{ bytes: b }, { bytes: b }]); await pages.duplicatePages(b, '1', 2); await pages.insertBlankPages(b, 0, 2); };
  const script = (js: string) => book('/AcroForm << /Fields [4 0 R] >>', '/Annots [4 0 R]', [`<< /Type /Annot /Subtype /Widget /FT /Tx /T (total) /Rect [10 10 90 30] /AA << /C << /S /JavaScript /JS (${js}) >> >> >>`]);
  const moved: [string, () => Promise<unknown>][] = [
    ['page numbers whose lists hold each other', again(book('/PageLabels 4 0 R', '', many(40, (i) => `<< /Kids [${5 + (i % 40)} 0 R ${5 + (i % 40)} 0 R 4 0 R] >>`).split('\n')))],
    ['groups of fields that share one list', again(book('/AcroForm << /Fields [5 0 R 6 0 R 7 0 R 8 0 R] >>', '/Annots [4 0 R]', ['<< /Type /Annot /Subtype /Widget /FT /Tx /T (a) /Rect [1 1 9 9] >>', ...many(60, (i) => `<< /T (g${i % 2}) /Kids ${65} 0 R >>`).split('\n'), `[${many(60, (i) => `${5 + i} 0 R`).replace(/\n/g, ' ')} 4 0 R]`]))],
    ['5,000 fields of one name', again(book(`/AcroForm << /Fields [${many(5000, (i) => `${5 + i} 0 R`).replace(/\n/g, ' ')}] >>`, '', [`[${'(choice) '.repeat(20000)}]`, ...many(5000, (i) => `<< /FT /Ch /T (f) /Opt 4 0 R /V (${i % 50}) >>`).split('\n')]))],
    ['a script of calls that never close', () => formedit.editField(script(`total ${'getField\\('.repeat(12000)}`), {} as never, { name: 'total', rename: 'sum' })],
    ['a script of notations that never close', () => formedit.editField(script(`EVCALC total ${'BVCALC '.repeat(16000)}`), {} as never, { name: 'total', rename: 'sum' })],
    ['links in a ring of 30,000', again(book('', '/Annots [4 0 R]', many(30000, (i) => `<< /Type /Annot /Subtype /Link /Rect [0 0 1 1] /Next ${4 + ((i + 1) % 30000)} 0 R /P 3 0 R >>`).split('\n')))],
  ];
  for (const [what, run] of moved) await within(`moving pages, ${what}`, 30, () => nothing(run));

  // trees whose branches hold each other: 40 nodes that each name all of them
  const ring = (n: number, more: string) => many(40, () => `<< ${more} /Kids [${many(40, (k) => `${n + k} 0 R`).replace(/\n/g, ' ')}] >>`).split('\n');
  const rings: [string, Uint8Array][] = [
    ['fields', book('/AcroForm << /Fields [4 0 R 5 0 R] >>', '', ring(4, '/T (g) /FT /Tx'))],
    ['attachments', book('/Names << /EmbeddedFiles 4 0 R /Dests 5 0 R /JavaScript 6 0 R >> /PageLabels 7 0 R /Outlines << /First 44 0 R >>', '', [...ring(4, ''), '<< /Title (a) /Dest (none) /First 45 0 R /Next 45 0 R >>', '<< /Title (b) /Dest (none) /First 44 0 R /Next 44 0 R >>'])],
    ['tags', book('/MarkInfo << /Marked true >> /StructTreeRoot 4 0 R', '', ['<< /Type /StructTreeRoot /K 5 0 R /ParentTree 6 0 R >>', '[5 0 R 5 0 R 5 0 R 46 0 R]', ...ring(6, ''), '<< /S /Figure /K [5 0 R 46 0 R] >>'])],
  ];
  for (const [what, b] of rings) await within(`trees that hold themselves, ${what}`, 30, async () => {
    for (const run of [() => docOps.getInfo(b), () => docOps.getOutline(b), () => docOps.listAttachments(b), () => forms.listFields(b), () => sign.verifySignatures(b), () => autotag.listFigures(b), () => pdfa.convertToPdfa(engine, {} as never, b, { level: '3b' } as never), () => docOps.sanitize(b), () => docOps.addAttachment(b, new Uint8Array(3), 'a.txt'),
      () => pages.merge([{ bytes: b }, { bytes: b }]), () => tags.listTags(b)] as (() => Promise<unknown>)[]) await nothing(run);
  });
  await within('a drawing that draws itself two hundred times', 30, () => reduceimages.reduceImages(engine, book('', '/Contents 4 0 R /Resources << /XObject << /X 5 0 R >> >>', [{ data: '/X Do' }, `<< /Type /XObject /Subtype /Form /BBox [0 0 9 9] /Resources << /XObject << /X 5 0 R >> >> /Length 1200 >>\nstream\n${'/X Do '.repeat(200)}\nendstream`]), {} as never));

  // Word: a page crowded beyond reason, both ways of ending the lines
  for (const lines of ['flow', 'exact'] as const) await within(`Word (${lines}), one paragraph of 60,000 letters and 400 fonts`, 40, () => docx.pdfToDocx(engine, page(many(700, (i) => text(20, 790 - i * 1.1, 'word '.repeat(17), 1)), fonts(400, one)), { fixed: lines === 'exact' }));

  // …and one full of signs, fraction bars and curves, as no formula and no chart is
  const signs = many(3500, (i) => text(20 + (i % 70) * 8, 800 - Math.floor(i / 70) * 15 - (i % 3) * 3, i % 5 ? 'x' : '=', i % 2 ? 9 : 6)), bars = many(3500, (i) => `${20 + (i % 70) * 8} ${797 - Math.floor(i / 70) * 15} m ${27 + (i % 70) * 8} ${797 - Math.floor(i / 70) * 15} l S`), curves = many(1500, (i) => `${20 + (i % 30) * 18} ${20 + Math.floor(i / 30) * 15} m ${60 + (i % 30) * 18} 400 100 ${i % 800} 500 ${(i * 7) % 800} c S`);
  for (const [what, page1] of [['signs and bars', `${signs}\n${bars}`], ['signs and curves', `${signs}\n${curves}`]] as const) await within(`Word, a page of ${what}`, 60, () => docx.pdfToDocx(engine, page(page1), {}));

  // …lines of words with lone brackets and roots between them, each at a height of its own
  await within('Word, a page of words among lone brackets', 60, () => docx.pdfToDocx(engine, page(`${many(2500, (i) => text(20 + (i % 10) * 55, 800 - Math.floor(i / 10) * 3 - (i % 7) * 0.4, 'word on', 9))}\n${many(5000, (i) => text(50 + (i % 20) * 26, 799 - Math.floor(i / 20) * 3 - (i % 11) * 0.25, ['\\(', '[', '{', '|'][i % 4], 9))}`), {}));

  // a kept password goes nowhere but into the file that is saved
  const secret = await docOps.savedBytes({ bytes: page(x), protection: { password: 'gizli-parola' } } as never);
  check(secret.password === 'kept' && !Buffer.from(secret.bytes).includes('gizli-parola') && /\/Encrypt/.test(Buffer.from(secret.bytes).toString('latin1')), 'a kept password is not written in the file it protects');
}
