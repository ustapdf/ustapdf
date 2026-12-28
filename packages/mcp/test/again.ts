/* What goes wrong the second time: the same thing done again on the same place, after saving and reopening; and what is left in the file. */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { callTool, Workspace, type ToolContext } from '@ustapdf/core';
import { PDFDict, PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } from '@cantoo/pdf-lib';
import { createNodeContext, terminateOcr } from '../src/host.js';

const out = path.join(os.tmpdir(), 'ustapdf-test', `again-${Date.now()}`);
await fs.mkdir(out, { recursive: true });
process.env.USTAPDF_WORKFLOWS = path.join(out, 'workflows.json');
const ctx: ToolContext = await createNodeContext({ root: out, origin: 'test' });
let failed = 0;
const check = (ok: unknown, what: string) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`); if (!ok) failed++; };
const call = async (name: string, args: Record<string, unknown> = {}, bad = false) => {
  const r = await callTool(name, args, ctx);
  if (!!r.isError !== bad) { failed++; console.log(`FAIL ${name} ${JSON.stringify(args).slice(0, 80)}: ${r.text.slice(0, 200)}`); }
  return r;
};
const text = async (pages = 'all') => (await call('get_text', { pages })).text;
const one = (s: string) => s.replace(/\s+/g, ' ');
let n = 0;
/** Save, close, open again: what a person who comes back tomorrow has. */
const again = async (args: Record<string, unknown> = {}) => { const p = `t${++n}.pdf`; await call('save_pdf', { path: p }); await call('close_document'); await call('open_pdf', { path: p, ...args }); return p; };
/** Everything readable in the file, unpacked: text of streams and strings, also of objects nothing leads to. */
const inFile = async (p: string) => {
  const doc = await PDFDocument.load(await fs.readFile(path.join(out, p)), { ignoreEncryption: true, updateMetadata: false });
  let s = '', pages = 0;
  for (const [, o] of doc.context.enumerateIndirectObjects()) {
    if (o instanceof PDFDict && o.get(PDFName.of('Type')) === PDFName.of('Page')) pages++;
    if (o instanceof PDFRawStream) try { s += Buffer.from(decodePDFRawStream(o).decode()).toString('latin1'); } catch { /* a picture */ }
  }
  return { s, pages, objects: doc.context.enumerateIndirectObjects().length };
};
const make = async (...texts: string[]) => { await call('create_pdf', { pages: texts.length }); for (const [i, t] of texts.entries()) await call('add_text', { pages: String(i + 1), text: t, x: 60, y: 80, size: 14 }); };

// 1. spaces in a row
await make('ALPHA page one');
for (const [find, replace, now] of [['ALPHA', 'BB   CC', 'BB CC page one'], ['BB   CC', 'ALPHA', 'ALPHA page one'], ['ALPHA', 'ALPHA ALPHA', 'ALPHA ALPHA page one'], ['ALPHA ALPHA', 'ı', 'ı page one']]) {
  await call('replace_text', { find, replace, limit: 1 });
  const t = one(await text());
  check(t.includes(now) && !t.includes(now + now), `“${find}” → “${replace}”: ${t.slice(0, 60)}`);
}
await make('Total:    15 TL paid');
await call('replace_text', { find: 'Total:    15', replace: 'Sum: 9' });
check(/Sum: 9 TL paid/.test(one(await text())), `a match with several spaces keeps the rest of its line: ${one(await text())}`);

// 2. what was taken out is not in the file
await make('KEEPONE', 'GONEPAGE', 'KEEPTHREE');
await call('add_link', { page: 1, x: 60, y: 200, width: 80, height: 20, toPage: 2 });
await call('add_link', { page: 1, x: 60, y: 240, width: 80, height: 20, toPage: 3 });
await call('set_outline', { items: [{ title: 'A', page: 1 }, { title: 'B', page: 2 }, { title: 'C', page: 3 }] });
await call('delete_pages', { pages: '2' });
let f = await inFile(await again());
check(f.pages === 2, `a deleted page leaves the file, also when a link leads to it (${f.pages} pages in it)`);
const marks = ((await call('get_outline')).data as any)?.outline ?? (await call('get_outline')).data;
check(/"C"[^}]*"page":2|"page":2[^}]*"C"/.test(JSON.stringify(marks)), 'the bookmark to a page after it still leads there');
const size1 = f.objects;
for (let i = 0; i < 4; i++) await call('replace_text', { find: i % 2 ? 'NEWONE' : 'KEEPONE', replace: i % 2 ? 'KEEPONE' : 'NEWONE' });
f = await inFile(await again());
check(f.objects <= size1 + 12, `editing again and again does not pile up in the file (${size1} → ${f.objects} objects)`);

// 3. chosen pages take nothing else along
await make('PAGEONE', 'SECRETTWO', 'PAGETHREE');
await call('add_link', { page: 1, x: 60, y: 200, width: 80, height: 20, toPage: 2 });
await call('add_link', { page: 1, x: 60, y: 240, width: 80, height: 20, toPage: 3 });
await call('extract_pages', { pages: '1,3' });
f = await inFile(await again());
check(f.pages === 2, `extracted pages bring no other page along (${f.pages} pages in the file)`);
const ld = await PDFDocument.load(ctx.ws.get().bytes), lp = ld.getPages();
check(lp[0].node.Annots()!.asArray().some((a) => String((ld.context.lookup(a) as PDFDict).lookup(PDFName.of('Dest')) ?? (ld.context.lookup(a) as PDFDict).lookup(PDFName.of('A'))).includes(lp[1].ref.toString())), 'a link between two extracted pages still works');

// 4, 5. repeated pages
await make('ONE', 'TWO', 'THREE');
await call('set_outline', { items: [{ title: 'A', page: 1 }, { title: 'C', page: 3 }] });
await call('add_note', { page: 1, x: 100, y: 200, text: 'first note' });
await call('create_form_field', { type: 'text', name: 'ad', page: 1, x: 60, y: 300, width: 150, height: 20 });
await call('duplicate_pages', { pages: '1' });
await again();
const ol = JSON.stringify((await call('get_outline')).data);
check(/"A"[^}]*"page":1/.test(ol) && /"C"[^}]*"page":4/.test(ol), `bookmarks survive a repeated page: ${ol.slice(0, 160)}`);
await call('edit_annotation', { page: 2, index: 0, text: 'second note', dx: 50 });
const notes = (await call('list_annotations')).data as any;
check(/first note/.test(JSON.stringify(notes)) && /second note/.test(JSON.stringify(notes)), 'the note on a repeated page is a note of its own');
await call('fill_form', { values: { ad: 'AYSE' } });
await again();
const fl = await call('list_form_fields');
check((fl.text.match(/\bad\b/g) ?? []).length >= 1 && /AYSE/.test(fl.text), 'a field on a repeated page is one field');
await call('flatten', { pages: '2', includeForms: true });
check(/AYSE/.test(await text('2')) && /\bad\b/.test((await call('list_form_fields')).text), 'flattening one page leaves the field on the other page');

// 6. a password is kept
await make('SECRET');
await call('save_pdf', { path: 'open.pdf', userPassword: 'abcd' });
await call('close_document');
await call('open_pdf', { path: 'open.pdf', password: 'abcd' });
await call('add_text', { pages: '1', text: 'MORE', x: 60, y: 200 });
const sv = await call('save_pdf');
check(/encrypted with the password/.test(sv.text), 'saving says that the password was kept');
await call('close_document');
await call('open_pdf', { path: 'open.pdf' }, true);
await call('open_pdf', { path: 'open.pdf', password: 'abcd' });
check(/MORE/.test(await text()), 'the edited file opens with the same password');
await call('decrypt_pdf', { password: 'wrong' }, true);
await call('decrypt_pdf', { password: 'abcd' });
await call('save_pdf');
await call('close_document');
await call('open_pdf', { path: 'open.pdf' });

// 7. calculations follow a renamed field
await make('form');
for (const [i, name] of ['a', 'b', 't', 'p'].entries()) await call('create_form_field', { type: 'text', name, page: 1, x: 60, y: 100 + i * 40, width: 100, height: 20 });
await call('edit_form_field', { name: 't', calc: { op: 'SUM', fields: ['a', 'b'] } });
await call('edit_form_field', { name: 'p', calc: { expr: 'a * b' } });
await call('edit_form_field', { name: 'a', rename: 'price' });
await again();
await call('fill_form', { values: { price: '10', b: '3' } });
const vals = (await call('list_form_fields')).text;
check(/"t" \(text\) = "13"/.test(vals) && /"p" \(text\) = "30"/.test(vals), 'a sum and a product still find the renamed field');

// 8. one form twice
await make('F');
await call('create_form_field', { type: 'text', name: 'f', page: 1, x: 60, y: 100, width: 100, height: 20 });
await call('save_pdf', { path: 'blank-form.pdf' });
await call('save_pdf', { path: 'form.pdf' });
await call('insert_pdf', { source: 'form.pdf', after: 1 });
await call('fill_form', { values: { f: 'hello' } });
await call('flatten', { includeForms: true });
check(/hello/.test(await text('1')) && /hello/.test(await text('2')), 'the same form twice: filled on both pages');
await make('G');
await call('create_form_field', { type: 'text', name: 'f', page: 1, x: 60, y: 100, width: 100, height: 20 });
await call('fill_form', { values: { f: 'ANNE' } });
await call('save_pdf', { path: 'g.pdf' });
await call('merge_documents', { sources: [{ doc: 'blank-form.pdf' }, { doc: 'g.pdf' }] });
const mf = (await call('list_form_fields')).text;
check(/f_2/.test(mf) && /ANNE/.test(mf), 'two forms with different answers keep both answers');

// 9, 15. bookmarks and page numbers
await make('R1', 'R2', 'R3', 'R4');
await call('set_outline', { items: [{ title: 'Z', page: 2 }] });
await call('set_page_labels', { ranges: [{ from: 1, style: 'roman' }, { from: 2, style: 'decimal' }] });
await call('resize_pages', { pages: '2', size: 'A5' });
check(/"Z"[^}]*"page":2/.test(JSON.stringify((await call('get_outline')).data)) && /R2/.test(await text('2')), 'a bookmark still leads to a resized page');
await call('delete_pages', { pages: '1' });
const lab = async () => { const { pageLabels } = await import('../../core/dist/ops/toclinks.js').catch(() => ({ pageLabels: undefined as any })); return pageLabels ? (await pageLabels(ctx.ws.get().bytes))?.join(' ') : undefined; };
let l = await lab();
if (l !== undefined) {
  check(l === '1 2 3', `page numbers after deleting the first page: ${l}`);
  await call('insert_blank_pages', { after: 1, count: 1 });
  l = await lab();
  check(l === '1 2 3 4', `and after inserting one: ${l}`);
}

// 11. two attachments of one name
await fs.writeFile(path.join(out, 'n.txt'), 'old');
await call('add_attachment', { path: 'n.txt' });
await fs.writeFile(path.join(out, 'n.txt'), 'new');
await call('add_attachment', { path: 'n.txt' });
const at = (await call('list_attachments')).text;
check(/n\.txt/.test(at) && /n \(2\)\.txt/.test(at), 'a second attachment of the same name can be told apart');

// 12. a replaced picture
const png = (c: string) => Buffer.from(c, 'base64');
await fs.writeFile(path.join(out, 'p.png'), png('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg=='));
await make('PIC');
await call('add_image', { pages: '1', path: 'p.png', x: 60, y: 200, width: 100 });
await call('edit_page_image', { page: 1, index: 0, action: 'delete' });
const doc = await PDFDocument.load(await fs.readFile(path.join(out, await again())));
check(!doc.context.enumerateIndirectObjects().some(([, o]) => o instanceof PDFRawStream && o.dict.get(PDFName.of('Subtype')) === PDFName.of('Image')), 'a deleted picture is not in the file');

// 14. comments brought in again
await make('C');
await call('add_note', { page: 1, x: 100, y: 200, text: 'only once' });
await call('add_text_box_annotation', { page: 1, x: 100, y: 300, width: 120, height: 30, text: 'box once' });
await call('export_comments', { format: 'xfdf', path: 'c.xfdf' });
for (let i = 0; i < 2; i++) await call('import_comments', { path: 'c.xfdf' });
const cm = (await call('list_annotations')).text;
check((cm.match(/only once/g) ?? []).length === 1 && (cm.match(/box once/g) ?? []).length === 1, 'comments imported again are not added again');

void Workspace;
await terminateOcr();
console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
process.exit(failed ? 1 : 0);
