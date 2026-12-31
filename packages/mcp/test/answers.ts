/* What an AI gets back and what it can rely on: an argument that is not known is refused, the text of an answer says
 * all that matters (nothing is handed over twice), and redaction finds a person however the name is written, also
 * beside the text of the pages, leaves the lines around it alone and says what it could not look at. */
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { callTool, finders, type ToolContext } from '@ustapdf/core';
import { createNodeContext, terminateOcr } from '../src/host.js';

const out = path.join(os.tmpdir(), 'ustapdf-test', `answers-${Date.now()}`);
await fs.mkdir(out, { recursive: true });
process.env.USTAPDF_WORKFLOWS = path.join(out, 'workflows.json');
const ctx: ToolContext = await createNodeContext({ root: out, origin: 'test' });
let failed = 0;
const check = (ok: unknown, what: string) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`); if (!ok) failed++; };
const call = async (name: string, args: Record<string, unknown> = {}, bad = false) => {
  const r = await callTool(name, args, ctx);
  if (!!r.isError !== bad) { failed++; console.log(`FAIL ${name} ${JSON.stringify(args).slice(0, 80)}: ${r.text.slice(0, 300)}`); }
  return r;
};
const text = async (doc?: string) => (await call('get_text', { ...(doc ? { doc } : {}), maxChars: 200000 })).text;
const bare = (s: string) => s.replace(/--- page \d+ ---/g, '').replace(/\s+/g, '');

/* 1. unknown arguments */
await call('create_pdf', { pages: 1, name: 'a.pdf' });
const v0 = ctx.ws.get().version;
for (const [tool, args, says] of [
  ['redact', { text: 'Ayşe' }, /no argument "text"/], ['redact', { name: ['Ayşe Yılmaz'] }, /names/], ['add_text', { sayfa: 1, x: 10, y: 10, text: 'x' }, /sayfa/],
  ['redact', { areas: [{ page: 1, rects: [{ x: 1, y: 1, width: 5, heigth: 5 }] }] }, /heigth/],
  ['run_pipeline', { steps: [{ tool: 'redact', args: { words: ['x'] } }] }, /words/], ['save_workflow', { name: 'w', steps: [{ tool: 'redact', args: { words: ['x'] } }] }, /words/],
] as [string, Record<string, unknown>, RegExp][]) { const r = await call(tool, args, true); check(says.test(r.text), `${tool} refuses ${JSON.stringify(args).slice(0, 60)}: ${r.text.split('\n')[0]}`); }
check(ctx.ws.get().version === v0, 'a refused call changes nothing');
await call('insert_blank_pages', { after: 1, count: 1 });
await call('add_text', { page: 2, x: 60, y: 60, text: 'IKINCI' });
check(/page 2 ---\s+IKINCI/.test(await text()), 'page: 2 is understood by a tool that takes pages');
{ // a batch must not write a file as done when a step was not understood
  await call('save_pdf', { path: 'in/a.pdf' });
  const r = await callTool('batch_process', { paths: ['in/a.pdf'], steps: [{ tool: 'redact', args: { words: ['x'] } }], outputDir: 'out' }, ctx);
  check(/words/.test(r.text) && !/✓ 1\/1/.test(r.text) && !(await fs.readdir(path.join(out, 'out')).catch(() => [])).length, 'batch_process refuses it too and writes no file');
}

/* 2. Turkish letters: every form of a letter against every other, in every way of looking for it. A file may hold a
 * letter as one character or as two (s + cedilla, i + dot). */
const LETTERS = [['ı', 'I', 'i', 'İ', 'i\u0307', 'I\u0307'], ['ç', 'Ç', 'c\u0327', 'C\u0327'], ['ğ', 'Ğ', 'g\u0306', 'G\u0306'], ['ö', 'Ö', 'o\u0308', 'O\u0308'], ['ş', 'Ş', 's\u0327', 'S\u0327'], ['ü', 'Ü', 'u\u0308', 'U\u0308'], ['â', 'Â', 'a\u0302', 'A\u0302'], ['î', 'Î', 'i\u0302', 'I\u0302'], ['û', 'Û', 'u\u0302', 'U\u0302']];
{
  const ways: [string, (q: string) => finders.Finder, boolean][] = [
    ['plain', (q) => finders.textFinder(q), false], ['whole word', (q) => finders.textFinder(q, { wholeWord: true }), false], ['pattern', (q) => finders.textFinder(q, { regex: true }), false],
    ['pattern with a class', (q) => finders.textFinder(q.replace(/^k(.*)r$/u, 'k[$1]r'), { regex: true }), false], ['exact case', (q) => finders.textFinder(q, { caseSensitive: true }), true],
    ['pattern, exact case', (q) => finders.textFinder(q, { caseSensitive: true, regex: true }), true], ['name', (q) => finders.nameFinder(q), false],
  ];
  for (const [way, make, exact] of ways) {
    const wrong: string[] = [];
    let n = 0;
    for (const set of LETTERS) for (const a of set) for (const b of set) {
      const t = `x k${b}r y`, r = make(`k${a}r`)(t), want = !exact || a.normalize('NFC') === b.normalize('NFC');
      n++;
      if (want ? r.length !== 1 || t.slice(r[0].start, r[0].end) !== `k${b}r` : r.length) wrong.push(`${a}→${b}`);
    }
    check(!wrong.length, `Turkish letters, ${way}: all ${n} pairs of forms ${wrong.join(' ')}`);
  }
  // the same on a real page: search, redact, replace
  const forms = LETTERS.flat();
  await call('create_pdf', { pages: 1, name: 'harf.pdf' });
  for (const [i, f] of forms.entries()) await call('add_text', { text: `once${i} K${f}RMA sonra${i}`, x: 60, y: 40 + i * 19, size: 12 });
  for (const set of LETTERS) {
    const bad: string[] = [];
    for (const f of set) { const c = ((await call('search_text', { query: `k${f}rma` })).data as any).count; if (c !== set.length) bad.push(`${f}: ${c}`); }
    check(!bad.length, `on a page ${set[0]} is found in its ${set.length} forms whichever is typed ${bad.join(' ')}`);
  }
  await call('replace_text', { find: 'kirma', replace: 'YENİ', limit: 6 });
  check((await text()).split('YENİ').length === 7, 'replace_text changes ı, I, i and İ alike');
  await call('undo');
  await call('redact', { queries: LETTERS.map((s) => `K${s[1]}RMA`) });
  const left = bare(await text());
  check(!/K.{1,2}RMA/u.test(left) && forms.every((_, i) => left.includes(`once${i}`) && left.includes(`sonra${i}`)), 'redact with one form removes them all and keeps the words beside them');
  await call('close_document');
}

/* 3. names and kinds */
{
  const found = (f: finders.Finder, t: string) => f(t).map((r) => t.slice(r.start, r.end));
  const name = finders.nameFinder('Ayşe Yılmaz');
  for (const t of ['Ayşe Yılmaz', 'AYŞE YILMAZ', 'Ayse Yilmaz', 'Yılmaz, Ayşe', 'YILMAZ Ayşe', 'Ayşe Nur Yılmaz', 'Ayşe\nYılmaz', 'A y ş e   Y ı l m a z', 'Ay-\nşe Yılmaz', 'AYŞE Yılmaz']) check(found(name, `Sayın ${t}, geldi`).join('|') === t, `a name is found as ${JSON.stringify(t)}`);
  check(found(name, "Ayşe Yılmaz'ın").length === 1, 'also with a suffix after an apostrophe');
  for (const t of ['Ayşe ile Mehmet Yılmaz', 'A. Yılmaz', 'Ayşe Yılmazer', 'Fatma Yılmaz']) check(!found(name, t).length, `${JSON.stringify(t)} is not taken for the name`);
  const kinds = (t: string, k: readonly string[] = finders.DEFAULT_KINDS) => finders.findKinds(t, k).map((h) => `${h.kind}=${t.slice(h.start, h.end).replace(/\s+/g, ' ')}`).sort().join('|');
  for (const [t, want] of [
    ['T.C. Kimlik No: 10000000146', 'tckn=10000000146'], ['T.C.: 100 000\n001 46', 'tckn=100 000 001 46'], ['Vergi No: 1234567890', 'taxId=1234567890'], ['Pasaport: U12345678', 'passport=U12345678'], ['Seri No: A12B34567', 'idSerial=A12B34567'],
    ['TR33 0006 1005 1978 6457 8413 26', 'iban=TR33 0006 1005 1978 6457 8413 26'], ['Tel: 0532 123 45 67', 'phone=0532 123 45 67'], ['Tel 0532 123\n45 67 ve', 'phone=0532 123 45 67'], ['Tel 0532\n123 45 67 ve', 'phone=0532 123 45 67'], ['Tel (0532)\n123 45 67', 'phone=(0532) 123 45 67'], ['Tel +90\n532 123 45 67', 'phone=+90 532 123 45 67'], ['4111 1111\n1111 1111', 'creditCard=4111 1111 1111 1111'], ['12 250\n12 300\n12 350\n', ''], ['VKN 123 456 7890', 'taxId=123 456 7890'], ['ayse@example.com', 'email=ayse@example.com'],
    ['Adı Soyadı: Ali KAYA T.C. Kimlik No', 'name=Ali KAYA'], ['Adı / Name\nALİ\nSoyadı / Surname\nKAYA', 'name=ALİ|name=KAYA'], ['Müşteri Adı: Ali Kaya', 'name=Ali Kaya'], ['Ürün Adı: Kalem', ''], ['Adı Soyadı\nBu bölüme ad yazılır.', ''],
    ['Adres: Gül Sok. No:5 D:3\nKadıköy/İstanbul Tel:', 'address=Gül Sok. No:5 D:3 Kadıköy/İstanbul'], ['Doğum Tarihi: 01.02.1990', 'birthDate=01.02.1990'], ['Dog\u0306um Tarihi: 01.02.1990', 'birthDate=01.02.1990'], ['Tarih: 01.02.2024', ''], ['123\n45678901\n234\n567', ''],
  ]) check(kinds(t) === want, `kinds in ${JSON.stringify(t)}: ${kinds(t) || 'none'}`);
  check(kinds('TR33 0006 1005 1978 6457 8413 26', ['phone']) === '', 'the digits of an IBAN are no phone number, also when only phones are asked for');
  check(kinds('12 300 12 350', ['taxId']) === '', 'a row of amounts is no tax number');
  check(kinds('34 ABC 123', ['plate']) === 'plate=34 ABC 123', 'plates are found when asked for');
  const t0 = Date.now();
  finders.findKinds('Adı '.repeat(30000) + '1 2 '.repeat(20000) + 'a.'.repeat(30000) + '9'.repeat(50000), finders.KINDS); finders.nameFinder('Ayşe Yılmaz')('A y ş e '.repeat(20000));
  check(Date.now() - t0 < 15000, `long hostile text does not hang the search (${Date.now() - t0} ms)`);
}

/* 4. the lines above and below what is redacted keep every letter */
const people = ['Ayşe Yılmaz', 'Mehmet Öztürk', 'Gülşen Çağlayan'];
for (const size of [9, 11, 14]) {
  let t = '';
  for (let i = 0; i < 10; i++) t += `Değerli üyemiz ${people[i % 3]} ile yapılan görüşmede doğum günü, bağlılık ödülü ve üyelik koşulları görüşüldü; ğüşıöç harfleri sık geçer. Ayrıca ${people[(i + 1) % 3]} için ayrı bir dosya açıldı ve kayda geçirildi.\n\n`;
  await call('text_to_pdf', { text: t, name: `p${size}.pdf`, fontSize: size });
  let want = bare(await text());
  for (const p of people) want = want.replaceAll(p.replace(' ', ''), '');
  const r = await call('redact', { names: people }), d = r.data as any;
  const now = bare(await text());
  check(now === want && !d.pictures.length && d.redacted >= 20, `${size} pt: ${d.redacted} names gone, every other letter kept (${want.length - now.length} lost), no page became a picture`);
  await call('close_document');
}

/* 5. beside the text of the pages */
{
  await call('text_to_pdf', { text: 'Ayşe Yılmaz geldi. Fatma kaldı.', name: 'n.pdf' });
  await call('add_note', { page: 1, x: 300, y: 600, text: 'Yılmaz, Ayşe aradı' });
  await call('add_note', { page: 1, x: 340, y: 600, text: 'Fatma aradı' });
  await call('add_text_box_annotation', { page: 1, x: 300, y: 300, width: 200, height: 40, text: 'AYŞE YILMAZ kutusu' });
  await call('create_form_field', { type: 'text', name: 'ad', page: 1, x: 60, y: 500, width: 200, height: 20, value: 'Ayşe Yılmaz' });
  await call('create_form_field', { type: 'text', name: 'sehir', page: 1, x: 60, y: 540, width: 200, height: 20, value: 'Ankara' });
  await call('set_outline', { items: [{ title: 'Ayşe Yılmaz dosyası', page: 1, children: [{ title: 'Fatma', page: 1 }] }] });
  await call('add_link', { page: 1, x: 60, y: 700, width: 100, height: 20, url: 'https://example.com/ayse-yilmaz' });
  await call('add_attachment', { name: 'Ayşe Yılmaz.txt', base64: 'eA==' });
  const everything = async () => (await Promise.all(['get_text', 'list_annotations', 'list_form_fields', 'get_outline'].map((n) => call(n)))).map((r) => r.text).join('\n');
  const v = ctx.ws.get().version, p = await call('redact', { names: ['Ayşe Yılmaz'], preview: true });
  check(ctx.ws.get().version === v && ['comment', 'field', 'bookmark', 'link'].every((w) => p.text.includes(`  ${w}`)), 'preview names the comments, fields, bookmarks and links too and changes nothing');
  const r = await call('redact', { names: ['Ayşe Yılmaz'] });
  const left = await everything();
  check(!/ay[sş]e|y[ıi]lmaz/iu.test(left.replace(/YILMAZ|AYŞE/g, 'ayse')), 'the name is nowhere: page, comments, text box, form field, bookmark, link');
  check(left.includes('Fatma kaldı') && left.includes('Fatma aradı') && left.includes('Ankara') && /- Fatma/.test(left), 'what names somebody else stays');
  check(/attached file/.test(r.text) && r.text.includes('Ayşe Yılmaz.txt'), 'the attached file is named as not searched');
  await call('save_pdf', { path: 'n2.pdf' });
  await call('remove_attachments');
  await call('save_pdf', { path: 'n3.pdf' });
  const { PDFDocument, PDFRawStream, decodePDFRawStream } = await import('@cantoo/pdf-lib');
  const doc = await PDFDocument.load(await fs.readFile(path.join(out, 'n3.pdf')), { updateMetadata: false });
  let raw = '';
  for (const [, o] of doc.context.enumerateIndirectObjects()) { if (o instanceof PDFRawStream) { try { raw += Buffer.from(decodePDFRawStream(o).decode()).toString('latin1'); } catch { /* a picture */ } } else raw += String(o); }
  const hex = Buffer.from('Yılmaz', 'utf16le').swap16().toString('hex').toUpperCase();
  check(!raw.toUpperCase().includes(hex) && !/ayse-yilmaz/i.test(raw), 'nothing of it is left in the saved file');
  await call('close_document');

  await call('text_to_pdf', { text: 'Ali Kaya', name: 'only.pdf' });
  await call('add_note', { page: 1, x: 300, y: 600, text: 'Ayşe Yılmaz' });
  const o = await call('redact', { names: ['Ayşe Yılmaz', 'Veli Demir'] });
  check(/comment p1/.test(o.text) && /Not found[^\n]*Veli Demir/.test(o.text) && !(await call('list_annotations')).text.includes('Yılmaz'), 'a name that is only in a comment is removed there; one that is nowhere is reported');
  await call('close_document');
}

/* 6. pages that cannot be searched */
{
  await call('text_to_pdf', { text: 'Ayşe Yılmaz\n\nAdı Soyadı: Ali Kaya', name: 'yazi.pdf' });
  await call('compress_as_images'); // now a scan, as far as a reader can tell
  await call('merge_documents', { sources: [{ doc: 'yazi.pdf' }], name: 'tarama.pdf' });
  await call('insert_blank_pages', { after: 1, count: 1 });
  for (const [n, a] of [['find_sensitive_data', {}], ['search_text', { query: 'Ayşe' }], ['redact', { names: ['Ayşe Yılmaz'] }], ['highlight_text', { query: 'Ayşe' }], ['extract_tables', {}]] as [string, Record<string, unknown>][]) {
    const r = await call(n, a);
    check(/⚠ Page\(s\) 1 have no readable text/.test(r.text) && /ocr/.test(r.text), `${n} says that page 1 is a scan (and page 2 is only empty)`);
  }
  check(((await call('redact', { names: ['x y'] })).warnings ?? []).some((w) => /no readable text/.test(w)), 'as a warning too, so a batch passes it on');
  const seen = await text();
  check(/ocr/.test(seen) && /\[empty page\]/.test(seen), 'get_text tells a scan from an empty page');
}

/* 7. cropping hides, remove=true takes out */
{
  await call('text_to_pdf', { text: 'Ayşe Yılmaz üstte\n\nALTTA kalan', name: 'c.pdf' });
  const at = ((await call('search_text', { query: 'ALTTA' })).data as any).hits[0].rects[0];
  let r = await call('crop_pages', { top: Math.round(at.y - 3) });
  check(/only hidden/.test(r.text), 'crop_pages says that the rest is only hidden');
  r = await call('search_text', { query: 'Ayşe' });
  check(/cropped/.test(r.text), 'search_text says that a cropped page has text outside');
  await call('undo');
  for (const turn of [0, 90]) {
    if (turn) { await call('undo'); await call('rotate_pages', { angle: 90 }); }
    const before = (await call('get_info')).text;
    await call('crop_pages', turn ? { right: Math.round(at.y - 3), remove: true } : { top: Math.round(at.y - 3), remove: true });
    check(bare(await text()).includes('ALTTAkalan') && !(await call('search_text', { query: 'Ayşe' })).text.includes('cropped') && before !== (await call('get_info')).text, `remove=true takes out what lies outside and keeps the rest${turn ? ' (turned page)' : ''}`);
  }
}

/* 8. merging and extracting bring along what belongs to the pages */
{
  for (const k of ['A', 'B']) { await call('create_pdf', { pages: 3, name: `${k}.pdf` }); await call('set_outline', { items: [{ title: `${k}1`, page: 1, children: [{ title: `${k}2`, page: 2 }] }, { title: `${k}3`, page: 3 }] }); await call('add_attachment', { name: 'ek.txt', base64: 'eA==' }); }
  await call('merge_documents', { sources: [{ doc: 'A.pdf' }, { doc: 'B.pdf', pages: '2-3' }] });
  const marks = (await call('get_outline')).text.replace(/\s+/g, ' ');
  check(/A1 \(p1\).*A2 \(p2\).*A3 \(p3\).*B2 \(p4\).*B3 \(p5\)/.test(marks) && !/B1/.test(marks), `bookmarks follow their pages into the merged document: ${marks}`);
  check(((await call('get_info')).data as any).attachmentCount === 2 || /attachments: 2/.test((await call('get_info')).text), 'attached files too, also two of one name');
  const x = await call('extract_pages', { doc: 'A.pdf', pages: '3,1' });
  check(/A1 \(p2\)/.test((await call('get_outline')).text) && /A3 \(p1\)/.test((await call('get_outline')).text) && /not taken along/.test(x.text), 'extract_pages keeps the bookmarks of its pages and says that attached files stay behind');
}

/* 9. writing inside a picture, a name broken in a column, names in places no page shows */
{
  const { PDFDocument, StandardFonts, PDFName, PDFHexString, PDFString, PDFRawStream, decodePDFRawStream } = await import('@cantoo/pdf-lib');
  const N = 'Ayse Yilmaz';
  const make = async (name: string, f: (d: any, p: any, font: any) => unknown) => {
    const d = await PDFDocument.create(), font = await d.embedFont(StandardFonts.Helvetica), p = d.addPage([595, 842]);
    await f(d, p, font);
    await fs.writeFile(path.join(out, `${name}.pdf`), await d.save({ useObjectStreams: false }));
    await call('open_pdf', { path: `${name}.pdf` });
  };
  const raw = async () => {
    const d = await PDFDocument.load(ctx.ws.get().bytes, { updateMetadata: false });
    let s = '';
    for (const [, o] of d.context.enumerateIndirectObjects()) s += o instanceof PDFRawStream ? `${o.dict}${(() => { try { return Buffer.from(decodePDFRawStream(o).decode()).toString('latin1'); } catch { return ''; } })()}` : String(o);
    return s;
  };
  const leaks = async () => { const r = await raw(); return /Yilmaz/i.test(r) || r.toUpperCase().includes(Buffer.from('Yilmaz', 'utf16le').swap16().toString('hex').toUpperCase()) || r.toUpperCase().includes(Buffer.from('Yilmaz').toString('hex').toUpperCase()); };

  await call('text_to_pdf', { text: 'KIMLIK KARTI\n\nAyse Yilmaz', name: 'kart.pdf' });
  const png = (await ctx.engine!.renderPage(ctx.ws.get().bytes, 1, { dpi: 60 })).data;
  const words = 'Kimlik fotokopisi asagidadir. ';
  await make('resimli', async (d, p, f) => { p.drawText(words, { x: 50, y: 780, size: 12, font: f }); p.drawImage(await d.embedPng(png), { x: 50, y: 300, width: 240, height: 340 }); });
  for (const [n, a] of [['redact', { names: [N] }], ['find_sensitive_data', {}]] as [string, Record<string, unknown>][]) { const r = await call(n, a); check(/⚠ Picture\(s\) on page\(s\) 1:.*areas: p1 \[50,202,240x340\]/.test(r.text), `${n} names the picture on a page with text, with its place`); }
  check(/⚠ Picture/.test((await call('search_text', { query: 'Yilmaz' })).text) && !/⚠/.test((await call('search_text', { query: 'fotokopisi' })).text), 'search_text does so only when it found nothing');
  await call('redact', { areas: [{ page: 1, rects: [{ x: 50, y: 202, width: 240, height: 340 }] }] });
  await make('logolu', async (d, p, f) => { p.drawText(words, { x: 50, y: 780, size: 12, font: f }); p.drawImage(await d.embedPng(png), { x: 500, y: 780, width: 40, height: 50 }); });
  check(!/⚠/.test((await call('search_text', { query: 'Yilmaz' })).text), 'a small logo is no reason to warn');
  await make('zemin', async (d, p, f) => { p.drawImage(await d.embedPng(png), { x: 0, y: 0, width: 595, height: 842 }); for (let i = 0; i < 20; i++) p.drawText(words, { x: 50, y: 780 - i * 30, size: 12, font: f }); });
  check(!/⚠/.test((await call('search_text', { query: 'Yilmaz' })).text), 'nor is a ground under the text');
  await make('damgali', async (d, p, f) => { p.drawImage(await d.embedPng(png), { x: 0, y: 0, width: 595, height: 842 }); p.drawText('Sayfa 1 / 1 - Sozlesme eki, imzali nusha, arsiv kopyasi 2024', { x: 50, y: 20, size: 8, font: f }); });
  check(/⚠ Picture/.test((await call('search_text', { query: 'Yilmaz' })).text), 'a scan with a line stamped on it is');

  await make('sutun', (d, p, f) => { const t = (s: string, x: number, y: number) => p.drawText(s, { x, y, size: 11, font: f }); t('Toplantiya gelen Ayse', 50, 700); t('Sag sutunda baska', 320, 700); t('Yilmaz bugun konustu', 50, 686); t('bir yazi devam eder', 320, 686); t('ve sonra gitti.', 50, 672); t('Tel 0532 123', 320, 672); t('45 67 numara', 320, 658); });
  let r = await call('redact', { names: [N], sensitive: ['phone'] });
  let left = await text();
  check(!(await leaks()) && !/0532|45 67/.test(left) && ['Toplantiya gelen', 'Sag sutunda baska', 'bugun konustu', 'bir yazi devam eder', 'numara'].every((w) => left.includes(w)), 'a name and a number broken over a line of their column are found; the other column stays');
  await make('hucre', (d, p, f) => { for (const [s, x] of [['Ayse', 50], ['Yilmaz', 200], ['Ankara', 350]] as const) p.drawText(s, { x, y: 700, size: 11, font: f }); });
  r = await call('redact', { names: [N] });
  check(/redact 2 area/.test(r.text) && !/⚠|could not be measured/.test(r.text) && (await text()).includes('Ankara') && !(await leaks()), `name and surname in two table cells: both go, without a needless warning`);

  await make('gizli', async (d, p, f) => {
    p.drawText('Bos sayfa', { x: 50, y: 700, font: f });
    const c = d.context, k = d.catalog, S = (s: string) => PDFHexString.fromText(s);
    k.set(PDFName.of('PageLabels'), c.obj({ Nums: [0, { P: PDFString.of(`${N}-`) }] }));
    k.set(PDFName.of('OCProperties'), c.obj({ OCGs: [c.register(c.obj({ Type: 'OCG', Name: S(`${N} imza`) }))], D: {} }));
    k.set(PDFName.of('Names'), c.obj({ Dests: { Names: [PDFString.of('Ayse_Yilmaz'), [p.ref, 'Fit'], PDFString.of('B hedefi'), [p.ref, 'Fit']] }, JavaScript: { Names: [PDFString.of('acilis'), { S: 'JavaScript', JS: PDFString.of(`var ad = "${N}";`) }] } }));
    k.set(PDFName.of('OpenAction'), c.obj({ S: 'JavaScript', JS: c.register(c.flateStream(`app.alert("${N}")`)) }));
    k.set(PDFName.of('StructTreeRoot'), c.register(c.obj({ Type: 'StructTreeRoot', K: [{ S: 'Figure', Alt: S(`${N} fotografi`) }] })));
    p.node.set(PDFName.of('Annots'), c.obj([{ Type: 'Annot', Subtype: 'Link', Rect: [50, 600, 100, 620], Dest: PDFString.of('Ayse_Yilmaz') }]));
    const form = d.getForm();
    const t = form.createTextField(N); t.setText('dolu'); t.addToPage(p, { x: 50, y: 500, width: 100, height: 20 });
    const t2 = form.createTextField('Ayse-Yilmaz'); t2.setText('ikinci'); t2.addToPage(p, { x: 50, y: 470, width: 100, height: 20 });
    const s = form.createDropdown('sec'); s.addOptions([N, 'Ali Kaya']); s.addToPage(p, { x: 50, y: 440, width: 100, height: 20 });
    const l = form.createOptionList('liste'); l.addOptions([N, 'Ali Kaya']); l.addToPage(p, { x: 50, y: 380, width: 100, height: 40 });
    form.createButton('dugme').addToPage(N, p, { x: 50, y: 340, width: 100, height: 20 });
  });
  const v = ctx.ws.get().version, look = await call('redact', { names: [N], preview: true });
  for (const w of ['layer', 'page label', 'link target', 'script', 'alternate text', 'field name', 'field option']) check(look.text.includes(`  ${w}: `), `the preview names the ${w}`);
  check(ctx.ws.get().version === v && /script: [^\n]*Yilmaz/.test((await call('find_sensitive_data')).text) === false, 'and changes nothing');
  r = await call('redact', { names: [N] });
  check(!(await leaks()), 'after redact the name is in none of these places, nor in what a list or button shows');
  const doc = await PDFDocument.load(ctx.ws.get().bytes, { updateMetadata: false });
  const fields = doc.getForm().getFields().map((x) => x.getName());
  check(fields.length === 5 && new Set(fields).size === 5 && doc.getForm().getTextField(fields[0]).getText() === 'dolu' && JSON.stringify(doc.getForm().getDropdown('sec').getOptions()).includes('Ali Kaya'), `the form still works: ${fields.join(', ')}`);
  check(((await call('list_annotations')).text.match(/Link/g) ?? []).length === 1 && /B hedefi/.test(await raw()), 'links and the other link targets stay');
  const dest = doc.getPage(0).node.Annots()!.asArray().map((x) => doc.context.lookup(x) as any).find((x) => x.has(PDFName.of('Dest')))?.lookup(PDFName.of('Dest'));
  const tree = String((doc.catalog.lookup(PDFName.of('Names')) as any).lookup(PDFName.of('Dests')));
  check(dest && tree.includes(String(dest)), 'a renamed link target is still reached by its link');
  const again = await call('redact', { names: [N], preview: false });
  check(/Nothing matched/.test(again.text), 'a second run finds nothing more');
}

/* small files made to keep the new searches busy, or to stop them half way */
{
  const zlib = await import('node:zlib');
  const pdf = (objs: (string | { d: string; s: string })[]) => {
    const parts: Buffer[] = [Buffer.from('%PDF-1.7\n')], off: number[] = []; let len = 9;
    objs.forEach((o, i) => {
      const z = typeof o === 'string' ? undefined : zlib.deflateSync(Buffer.from(o.s, 'latin1'));
      const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), z ? Buffer.concat([Buffer.from(`<< ${(o as { d: string }).d} /Filter /FlateDecode /Length ${z.length} >>\nstream\n`), z, Buffer.from('\nendstream')]) : Buffer.from(o as string, 'latin1'), Buffer.from('\nendobj\n')]);
      off.push(len); parts.push(b); len += b.length;
    });
    parts.push(Buffer.from(`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${off.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${len}\n%%EOF`));
    return Buffer.concat(parts);
  };
  const make = (cat: string, more = '', res = '', ...extra: (string | { d: string; s: string })[]) => pdf([`<< /Type /Catalog /Pages 2 0 R ${cat} >>`, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> ${res} >> >>`, { d: '', s: `BT /F 10 Tf 50 700 Td (Ayse Yilmaz burada) Tj ET ${more}` }, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', ...extra]);
  const calls = '/X Do '.repeat(2000);
  const files: [string, Buffer, string, Record<string, unknown>][] = [
    ['forms that call themselves', make('', calls, '/XObject << /X 6 0 R >>', { d: '/Type /XObject /Subtype /Form /BBox [0 0 595 842] /Resources << /XObject << /X 6 0 R >> >>', s: calls }), 'search_text', { query: 'yok' }],
    ['a script that unpacks to 200 MB', make('/OpenAction << /S /JavaScript /JS 6 0 R >>', '', '', { d: '', s: ' '.repeat(200e6) }), 'redact', { names: ['Ayse Yilmaz'] }],
    ['a link target with a name of 300 000 letters', make(`/Names << /Dests << /Names [(Ayse Yilmaz) [3 0 R /Fit] (${'z'.repeat(300000)}) [3 0 R /Fit]] >> >>`), 'redact', { names: ['Ayse Yilmaz'] }],
  ];
  for (const [what, bytes, tool, args] of files) {
    await fs.writeFile(path.join(out, 'tuzak.pdf'), bytes);
    await call('open_pdf', { path: 'tuzak.pdf' });
    const t0 = Date.now(), r = await call(tool, args), ms = Date.now() - t0;
    check(!r.isError && ms < 20000, `${what}: ends in time (${ms} ms)${r.isError ? ` ${r.text.slice(0, 80)}` : ''}`);
    if (what.startsWith('a script')) check(/script: \(too large to be searched\)/.test(r.text), 'a script too large to look through is taken out, and said so');
  }
}

/* a damaged object somewhere in the file may not keep the old content in it, nor may a damaged page pass for a redacted one */
{
  const { PDFDocument, StandardFonts, PDFHexString, PDFRawStream, decodePDFRawStream } = await import('@cantoo/pdf-lib');
  const d = await PDFDocument.create(), f = await d.embedFont(StandardFonts.Helvetica), p = d.addPage([595, 842]);
  p.drawText('Ayse Yilmaz burada', { x: 50, y: 700, size: 12, font: f });
  const o = d.context.register(d.context.obj({ Bozulacak: 1, Name: PDFHexString.fromText('Ayse Yilmaz') }));
  d.catalog.set((await import('@cantoo/pdf-lib')).PDFName.of('Ek'), o);
  const plain = Buffer.from(await d.save({ useObjectStreams: false })).toString('latin1');
  const run = async (s: string, bad = false) => { await fs.writeFile(path.join(out, 'bozuk.pdf'), Buffer.from(s, 'latin1')); const r = await call('open_pdf', { path: 'bozuk.pdf' }); return r.isError ? r : call('redact', { names: ['Ayse Yilmaz'] }, bad); };
  let r = await run(plain.replace('/Bozulacak 1', '/Bozulacak >'));
  let all = '';
  for (const [, v] of (await PDFDocument.load(ctx.ws.get().bytes, { updateMetadata: false, throwOnInvalidObject: false })).context.enumerateIndirectObjects()) all += v instanceof PDFRawStream ? Buffer.from(decodePDFRawStream(v).decode()).toString('latin1') : String(v);
  const file = Buffer.from(ctx.ws.get().bytes).toString('latin1');
  check(!r.isError && !/59696C6D617A|Yilmaz/i.test(all) && !/00590069006C006D/i.test(file + all), `a damaged object in the file: the old content does not stay behind it${r.isError ? ` ${r.text.slice(0, 90)}` : ''}`);
  r = await run(plain.replace('/MediaBox [ 0 0 595 842 ]', '/MediaBox [ 0 0 595 842 ] 5 5'), true);
  check(r.isError && /damaged/.test(r.text), `a damaged page: refused, not called done (${r.text.slice(0, 60)})`);
}

/* 10. long answers are shortened, and say so */
{
  await call('create_pdf', { pages: 1, name: 'yorumlu.pdf' });
  for (let i = 0; i < 60; i++) await call('add_note', { page: 1, x: 40 + i * 8, y: 50, text: `not ${i} ${'uzun '.repeat(60)}` });
  const s = (await call('list_annotations')).text, w = (await call('list_annotations', { full: true })).text;
  check(s.length < 9000 && /full=true/.test(s) && /#0 /.test(s) && w.length > 18000 && !/shortened/.test(w), `60 long comments: ${s.length} characters, with full=true ${w.length}`);
  await call('text_to_pdf', { text: Array.from({ length: 900 }, (_, i) => `Satir ${i} rakam ${i * 7}`).join('\n\n'), name: 'uzun.pdf' });
  const c = (await call('compare_documents', { a: 'uzun.pdf', b: 'yorumlu.pdf' })).text;
  check(c.length < 9000 && /more, and long texts are shortened/.test(c), `a long comparison: ${c.length} characters`);
}

/* 11. what goes over the wire */
const server = async (port: number, args: string[]) => {
  const p = spawn(process.execPath, [path.resolve(import.meta.dirname, '../dist/cli.js'), '--stdio', '--port', String(port), '--root', out, ...args], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const waiting = new Map<number, (m: any) => void>();
  let id = 0;
  createInterface({ input: p.stdout }).on('line', (l) => { try { const m = JSON.parse(l); waiting.get(m.id)?.(m); } catch { /* not a message */ } });
  const send = (method: string, params: unknown = {}) => new Promise<any>((done) => { waiting.set(++id, done); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  await send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  return { list: async () => (await send('tools/list')).result.tools as any[], call: async (name: string, a: unknown = {}) => (await send('tools/call', { name, arguments: a })).result, stop: () => p.kill() };
};
const says = (r: any) => r.content.filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
await Promise.all([
  (async () => {
    const s = await server(7931, []);
    try {
      const list = await s.list();
      check(list.length === 136 && list.every((t) => t.name && t.description && t.inputSchema?.type === 'object' && !t.outputSchema), `${list.length} tools are offered`);
      check(JSON.stringify(list).length < 145000, `the list an AI reads is ${JSON.stringify(list).length} characters`);
      await s.call('text_to_pdf', { text: 'Merhaba dünya, burada bir metin var.', name: 'm.pdf' });
      const r = await s.call('get_text');
      check(says(r).includes('Merhaba dünya') && !('structuredContent' in r), 'get_text hands over the text, and nothing beside it that a program would show instead');
      const bad = await s.call('redact', { text: 'x' });
      check(bad.isError && /no argument "text"/.test(says(bad)), 'an unknown argument comes back as an error over MCP too');
      check((await s.call('render_page', { page: 1 })).content.some((c: any) => c.type === 'image'), 'pictures still arrive');
      check(/editor/i.test(says(await s.call('editor_status'))), 'the editor tools answer');
      check((await s.call('no_such_tool')).isError, 'an unknown tool is an error, not a crash');
    } finally { s.stop(); }
  })(),
  (async () => {
    const s = await server(7932, ['--tools', 'core']);
    try {
      const list = await s.list(), names = list.map((t) => t.name);
      check(JSON.stringify(list).length < 32000 && names.includes('redact') && names.includes('more_tools') && names.includes('run_tool'), `--tools core: ${list.length} tools, ${JSON.stringify(list).length} characters`);
      check(/add_watermark/.test(says(await s.call('more_tools'))), 'more_tools finds the others');
      await s.call('run_tool', { name: 'create_pdf', args: { pages: 1 } });
      const r = await s.call('run_tool', { name: 'add_watermark', args: { text: 'TASLAK' } });
      check(!r.isError && /TASLAK/.test(says(await s.call('get_text'))), 'run_tool runs them');
      check((await s.call('run_tool', { name: 'add_watermark', args: { txt: 'x' } })).isError, 'and refuses what they do not know');
    } finally { s.stop(); }
  })(),
]);

await terminateOcr();
console.log(failed ? `${failed} FAILED` : 'all passed');
await new Promise((r) => setTimeout(r, 300));
await fs.rm(out, { recursive: true, force: true }).catch(() => {});
process.exit(failed ? 1 : 0);
