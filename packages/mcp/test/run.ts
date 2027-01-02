/* End-to-end test of every tool through the same entry point the MCP server and the AI agent use. */
import { otherAlphabets } from './alphabets.js';
import { view3dChecks } from './view3d.ts';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { binary, callTool, faceStyle, measure, office, pades, scan, seal, structure, toolMap, tools, ToolContext } from '@ustapdf/core';
import forge from 'node-forge';
import * as officefx from './officefx.js';
import { roadmapTests } from './roadmap.js';
import { secureTests } from './secure.js';
import { hostileTests } from './hostile.js';
import { cleanSecTests } from './cleansec.js';
import { sigSecTests } from './sigsec.js';
import { acrobatForm, flatForm, layeredDoc } from './formfx.js';
import { busyDoc, stallDoc, closeColumnsDoc, ebcdicDoc, formulasDoc, formulaTableDoc, glyphNumbersDoc, hardToEditDoc, inlineFormulaDoc, looksDoc, manyTablesDoc, nestedTableDoc, notNamesDoc, priceTablesDoc, ruledTablesDoc, texFacesDoc, wideFormulaDoc, spanningHeaderDoc } from './textfx.js';
import { createNodeContext, terminateOcr } from '../src/host.js';

// every run gets a fresh folder: save_pdf refuses to overwrite files left by an earlier run
const out = path.join(process.env.USTAPDF_TEST_OUT ?? path.join(os.tmpdir(), 'ustapdf-test'), `run-${Date.now()}`);
let failures = 0;
let ctx: ToolContext;
const used = new Set<string>();

async function call(name: string, args: Record<string, unknown> = {}, expectError = false) {
  used.add(name);
  const t0 = Date.now();
  const r = await callTool(name, args, ctx);
  const ok = expectError ? r.isError : !r.isError;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} (${Date.now() - t0} ms) ${r.text.split('\n')[0].slice(0, 110)}`);
  if (!ok) console.log('      ' + r.text.replace(/\n/g, '\n      '));
  return r;
}
function check(cond: boolean, msg: string) {
  console.log(`${cond ? 'PASS' : 'FAIL'} check: ${msg}`);
  if (!cond) failures++;
}

async function main() {
  await fs.mkdir(out, { recursive: true });
  // never touch the user's real workflows file
  process.env.USTAPDF_WORKFLOWS = path.join(out, 'workflows.json');
  ctx = await createNodeContext({ root: out, origin: 'test' });

  // tiny PNG (red/white 2x2) for image tools
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');
  await fs.writeFile(path.join(out, 'logo.png'), png);

  await call('text_to_pdf', {
    name: 'rapor.pdf', title: 'Test Raporu',
    text: `# Çeyrek Raporu\n\nBu belge **UstaPDF** ile oluşturuldu. Şirket: Işık Yazılım A.Ş., İzmir.\n\n## İletişim\n\n- E-posta: ayse.yilmaz@example.com\n- Telefon: 0532 123 45 67\n- IBAN: TR33 0006 1005 1978 6457 8413 26\n- TCKN: 10000000146\n\n> Gizli bilgi içerir.\n\n---\n\n1. Birinci madde\n2. İkinci madde\n\n<<<pagebreak>>>\n# Ek Bölüm\n\nİkinci sayfa metni. Sözleşme bedeli 15.000 TL'dir.\n\n<<<pagebreak>>>\n# Üçüncü\n\nSon sayfa.`,
  });
  await call('get_info');
  const txt = await call('get_text');
  check(/Işık Yazılım/.test(txt.text) && /Sözleşme/.test(txt.text), 'Turkish text round-trips through text extraction');
  const lay = await call('get_text_layout', { page: 1 });
  check(((lay.data as any)?.items?.length ?? 0) > 5, 'text layout has items');
  const s = await call('search_text', { query: 'izmir' });
  check(((s.data as any)?.count ?? 0) === 1, 'case-insensitive Turkish search finds İzmir');
  const sens = await call('find_sensitive_data');
  const kinds = new Set(((sens.data as any)?.hits ?? []).map((h: any) => h.kind));
  check(['email', 'phone', 'iban', 'tckn'].every((k) => kinds.has(k)), `sensitive kinds found: ${[...kinds].join(',')}`);

  await call('add_text', { pages: '1', text: 'Merhaba Dünya — ğüşöçİı', x: 300, y: 60, size: 14, color: 'blue', background: '#fff3c4', rotate: 0 });
  await call('add_text', { pages: 'all', text: 'GİZLİ', anchor: 'top-right', size: 10, color: 'red', font: { bold: true } });
  await call('add_image', { pages: '1', path: 'logo.png', anchor: 'top-left', width: 40, margin: 20 });
  await call('add_shapes', { pages: '1', shapes: [
    { type: 'rectangle', x: 50, y: 700, width: 120, height: 50, stroke: 'green', radius: 8 },
    { type: 'ellipse', x: 200, y: 700, width: 80, height: 50, fill: '#ffcccc', stroke: 'red' },
    { type: 'arrow', x1: 300, y1: 760, x2: 400, y2: 710, stroke: 'blue', strokeWidth: 2 },
    { type: 'ink', strokes: [[[420, 720], [440, 700], [460, 740], [480, 705]]], stroke: 'purple' },
  ] });
  await call('add_watermark', { text: 'TASLAK', opacity: 0.12 });
  await call('add_page_numbers', { format: 'Sayfa {page} / {total}' });
  await call('add_header_footer', { header: { left: '{title}', right: '{date}' }, footer: { left: '{bates}' }, batesPrefix: 'UST-' });
  await call('add_stamp', { pages: '1', preset: 'onaylandi', subtext: '17.12.2026' });
  await call('highlight_text', { query: 'Sözleşme bedeli', note: 'Kontrol et' });
  await call('highlight_text', { query: 'Birinci madde', kind: 'Underline', color: 'red' });
  await call('add_note', { page: 1, x: 500, y: 300, text: 'Bu bölümü gözden geçir', author: 'Ayşe' });
  await call('add_text_box_annotation', { page: 2, x: 60, y: 300, width: 200, height: 40, text: 'Düzenlenebilir kutu', border: 'red' });
  const hit = (await call('search_text', { query: 'Ek Bölüm' })).data as any;
  await call('add_link', { page: 1, x: 56, y: 56, width: 200, height: 30, toPage: 2 });
  if (hit?.hits?.[0]) await call('add_link', { page: hit.hits[0].page, ...hit.hits[0].rects[0], url: 'https://example.com' });
  const ann = await call('list_annotations');
  check(((ann.data as any)?.annotations?.length ?? 0) >= 5, 'annotations listed');

  await call('create_form_field', { type: 'text', name: 'Ad Soyad', page: 3, x: 60, y: 200, width: 220, height: 24 });
  await call('create_form_field', { type: 'checkbox', name: 'Onay', page: 3, x: 60, y: 240, width: 16, height: 16 });
  await call('create_form_field', { type: 'dropdown', name: 'Şehir', page: 3, x: 60, y: 270, width: 160, height: 22, options: ['İstanbul', 'Ankara', 'İzmir'] });
  await call('create_form_field', { type: 'radio', name: 'Cinsiyet', page: 3, x: 300, y: 200, width: 16, height: 40, options: ['K', 'E'] });
  const ff = await call('list_form_fields');
  check(((ff.data as any)?.fields?.length ?? 0) === 4, 'four form fields');
  const fill = await call('fill_form', { values: { 'Ad Soyad': 'Ayşe Yılmaz', Onay: true, 'Şehir': 'İzmir', Cinsiyet: 'K', Yok: 'x' } });
  check(/Problems/.test(fill.text), 'unknown field reported, not fatal');
  const ff2 = await call('list_form_fields');
  check((ff2.data as any).fields.find((f: any) => f.name === 'Ad Soyad')?.value === 'Ayşe Yılmaz', 'field value stored');

  await call('set_metadata', { title: 'Çeyrek Raporu', author: 'Ayşe Yılmaz', keywords: ['rapor', 'test'], language: 'tr-TR' });
  await call('set_outline', { items: [{ title: 'Çeyrek Raporu', page: 1, children: [{ title: 'İletişim', page: 1 }] }, { title: 'Ek Bölüm', page: 2 }, { title: 'Üçüncü', page: 3 }] });
  const ol = await call('get_outline');
  check(/İletişim \(p1\)/.test(ol.text) && /Üçüncü \(p3\)/.test(ol.text), 'outline round-trip');
  await call('add_attachment', { path: 'logo.png', description: 'Logo' });
  const at = await call('list_attachments');
  check(/logo\.png/.test(at.text), 'attachment listed');
  await call('extract_attachment', { name: 'logo.png', path: 'logo-copy.png' });

  const r1 = await call('render_page', { page: 1, grid: true, highlight: 'Rapor' });
  if (r1.images?.[0]) await fs.writeFile(path.join(out, 'page1.png'), r1.images[0].data);
  const rz = await call('render_page', { page: 1, region: { x: 0, y: 0, width: 300, height: 200 } });
  check((rz.data as any)?.widthPx > 500, 'region render zooms in');
  await call('save_pdf', { path: 'rapor-annotated.pdf' });

  // pages
  await call('duplicate_pages', { pages: '1' });
  await call('rotate_pages', { pages: '2', angle: 90 });
  await call('add_text', { pages: '2', text: 'Döndürülmüş sayfada yatay metin', x: 72, y: 72, size: 16, color: 'red' });
  const r2 = await call('render_page', { page: 2, dpi: 60 });
  if (r2.images?.[0]) await fs.writeFile(path.join(out, 'page2-rotated.png'), r2.images[0].data);
  const rotHit = (await call('search_text', { query: 'Döndürülmüş', pages: '2' })).data as any;
  const rr = rotHit?.hits?.[0]?.rects?.[0];
  check(rr && Math.abs(rr.x - 72) < 3 && rr.y > 70 && rr.y < 95, `text on rotated page lands at visual (72,72): got ${JSON.stringify(rr)}`);
  await call('move_pages', { pages: '1', to: 4 });
  await call('reorder_pages', { order: '4,1-3' });
  await call('insert_blank_pages', { after: 0, count: 1 });
  await call('delete_pages', { pages: '1' });
  await call('crop_pages', { pages: '3', top: 20, bottom: 20, left: 20, right: 20 });
  await call('get_info');
  const undo = await call('undo', { steps: 2 });
  check(/Undid/.test(undo.text), 'undo 2 steps');
  await call('redo');
  await call('get_history');
  await call('reverse_pages');
  await call('resize_pages', { pages: '1', size: 'A5' });
  await call('n_up', { perSheet: 4 });
  await call('select_document', { doc: 'rapor.pdf' });
  await call('extract_pages', { pages: '1-2' });
  await call('select_document', { doc: 'rapor.pdf' });
  await call('split_document', { mode: 'single' });
  await call('merge_documents', { sources: [{ doc: 'rapor-01.pdf' }, { doc: 'rapor-annotated.pdf', pages: '2-3' }], name: 'birlesik.pdf' });
  await call('insert_pdf', { source: 'rapor-annotated.pdf', sourcePages: '1', after: 0 });
  await call('list_documents');
  await call('compare_documents', { a: 'rapor-annotated.pdf', b: 'birlesik.pdf' });

  // security
  await call('select_document', { doc: 'rapor-annotated.pdf' });
  await call('open_pdf', { path: 'rapor-annotated.pdf', name: 'guvenlik.pdf' });
  const verBefore = ctx.ws.get().version;
  const prev = await call('redact', { sensitive: ['email', 'iban', 'tckn', 'phone'], query: 'Işık Yazılım', preview: true });
  check((prev.data as any)?.preview && (prev.images?.length ?? 0) > 0 && /Işık Yazılım/.test(prev.text) && ctx.ws.get().version === verBefore, 'redact preview lists matches and changes nothing');
  check(/IRREVERSIBLE once saved/.test(toolMap.get('redact')!.description), 'irreversible tools say so');
  const red = await call('redact', { sensitive: ['email', 'iban', 'tckn', 'phone'], query: 'Işık Yazılım' });
  check(/Redacted pages/.test(red.text), 'redaction applied');
  const after = await call('search_text', { query: 'example.com' });
  check(((after.data as any)?.count ?? 1) === 0, 'redacted e-mail is gone from the text layer');
  // the old page content must be gone from the file, not just unhooked: nothing left for optimize to drop
  const leftover = await call('optimize');
  check(Number(/\((-?\d+)% smaller\)/.exec(leftover.text)?.[1] ?? 100) <= 1, 'redaction leaves no unreferenced objects (old text, fonts) in the file');
  const r3 = await call('render_page', { page: 1, dpi: 60 });
  if (r3.images?.[0]) await fs.writeFile(path.join(out, 'redacted.png'), r3.images[0].data);
  await call('sanitize', { comments: true });
  await call('optimize');
  const enc = await call('encrypt_pdf', { userPassword: 'gizli123', permissions: { copying: false } });
  const encId = (enc.data as any)?.id;
  await call('save_pdf', { doc: encId, path: 'korumali.pdf' });
  await call('open_pdf', { path: 'korumali.pdf' }, true);
  await call('open_pdf', { path: 'korumali.pdf', password: 'yanlis' }, true);
  await call('open_pdf', { path: 'korumali.pdf', password: 'gizli123', name: 'acilan.pdf' });
  await call('decrypt_pdf', { path: 'korumali.pdf', password: 'gizli123' });

  // restricted: opens without a password, stays protected, the owner password unlocks it
  await call('select_document', { doc: 'acilan.pdf' });
  const own = await call('encrypt_pdf', { ownerPassword: 'sahip', permissions: { copying: false } });
  await call('save_pdf', { doc: (own.data as any)?.id, path: 'kisitli.pdf' });
  const lim = await call('open_pdf', { path: 'kisitli.pdf', name: 'kisitli-acik.pdf' });
  const limId = (lim.data as any)?.id;
  check((lim.data as any)?.restricted?.copying === false && /Restricted/.test(lim.text), 'a restricted PDF opens without a password and says so');
  await call('render_page', { doc: limId, page: 1, dpi: 40 });
  await call('search_text', { doc: limId, query: 'a' });
  await call('get_info', { doc: limId });
  await call('list_annotations', { doc: limId });
  for (const [n, a] of [['rotate_pages', { angle: 90 }], ['get_text', {}], ['compress_as_images', {}], ['optimize', {}], ['repair', {}], ['encrypt_pdf', { ownerPassword: 'x' }], ['run_pipeline', { steps: [{ tool: 'compress_as_images' }] }], ['merge_documents', { sources: [{ doc: limId }, { doc: 'acilan.pdf' }] }]] as [string, any][]) {
    const r = await call(n, { ...(n === 'merge_documents' ? {} : { doc: limId }), ...a }, true);
    check(/restricted/i.test(r.text), `${n} is refused on a restricted PDF`);
  }
  await call('compare_documents', { a: 'kisitli.pdf', b: 'acilan.pdf' }, true);
  await call('save_pdf', { doc: limId, path: 'kisitli-kopya.pdf' });
  check(Buffer.compare(await fs.readFile(path.join(out, 'kisitli.pdf')), await fs.readFile(path.join(out, 'kisitli-kopya.pdf'))) === 0, 'saving a restricted PDF keeps its protection');
  await call('decrypt_pdf', { doc: limId, password: '' }, true);
  await call('decrypt_pdf', { doc: limId, password: 'yanlis' }, true);
  await call('decrypt_pdf', { doc: limId, password: 'sahip' });
  await call('rotate_pages', { doc: limId, angle: 90 });

  // restricted, and its author allows filling in the form and comments: these work without the owner password and the
  // file stays protected exactly as it was, in every kind of encryption; what the author does not allow stays closed
  {
    const { PDFDocument } = await import('@cantoo/pdf-lib');
    for (const algorithm of ['RC4-40', 'RC4-128', 'AES-128', 'AES-256']) {
      const d = await PDFDocument.create();
      for (let i = 0; i < 2; i++) d.addPage([300, 300]).drawText(`Merhaba dunya ${i + 1}`, { x: 20, y: 250, size: 12 });
      d.setTitle('Deneme Başlığı');
      const f = d.getForm().createTextField('ad');
      f.setText('eski');
      f.addToPage(d.getPage(0), { x: 20, y: 20, width: 150, height: 20 });
      d.encrypt({ userPassword: '', ownerPassword: 'sahip', algorithm, allowWeakCryptography: true, permissions: { modifying: false, annotating: true, fillingForms: true, copying: false, documentAssembly: false } } as any);
      await fs.writeFile(path.join(out, `izinli-${algorithm}.pdf`), await seal.saveEncrypted(d));
      const o = await call('open_pdf', { path: `izinli-${algorithm}.pdf` });
      const id = (o.data as any)?.id, was = JSON.stringify((o.data as any)?.restricted);
      check((o.data as any)?.restricted?.fillingForms === true && /form may be filled in/.test(o.text), `${algorithm}: the restricted PDF says what its author allows`);
      check((o.data as any)?.info?.metadata?.title === 'Deneme Başlığı', `${algorithm}: the title of an encrypted PDF reads as it was written (strings are encrypted)`);
      await call('fill_form', { doc: id, values: { ad: 'Ayşe Öztürk' } });
      await call('add_note', { doc: id, page: 1, x: 60, y: 60, text: 'deneme notu' });
      for (const [n, a] of [['add_text', { page: 1, x: 50, y: 50, text: 'x' }], ['rotate_pages', { angle: 90 }], ['get_text', {}], ['ocr', {}]] as [string, any][]) {
        const r = await call(n, { doc: id, ...a }, true);
        check(/restricted/i.test(r.text), `${algorithm}: ${n} stays closed`);
      }
      await call('save_pdf', { doc: id, path: `izinli-${algorithm}-dolu.pdf` });
      await call('close_document', { doc: id });
      const b = await call('open_pdf', { path: `izinli-${algorithm}-dolu.pdf` });
      const bid = (b.data as any)?.id;
      check(JSON.stringify((b.data as any)?.restricted) === was, `${algorithm}: the filled-in PDF is restricted exactly as before`);
      check((b.data as any)?.info?.metadata?.title === 'Deneme Başlığı', `${algorithm}: its title is kept`);
      const fields = await call('list_form_fields', { doc: bid });
      check(JSON.stringify(fields.data).includes('Ayşe Öztürk'), `${algorithm}: the field holds what was filled in`);
      const hit = await call('search_text', { doc: bid, query: 'Merhaba' });
      check(((hit.data as any)?.matches?.length ?? (hit.data as any)?.total ?? 0) > 0 || /2 match|found/i.test(hit.text), `${algorithm}: its pages still read`);
      check(JSON.stringify((await call('list_annotations', { doc: bid })).data).includes('deneme notu'), `${algorithm}: the note is in it`);
      await call('decrypt_pdf', { doc: bid, password: 'yanlis' }, true);
      await call('decrypt_pdf', { doc: bid, password: 'sahip' });
      await call('add_text', { doc: bid, page: 1, x: 50, y: 50, text: 'x' });
      await call('close_document', { doc: bid });
    }
    // every tool that is opened by a permission leaves the protection as it is
    const d = await PDFDocument.create();
    for (let i = 0; i < 3; i++) d.addPage([300, 300]).drawText(`Merhaba dunya ${i + 1}`, { x: 20, y: 250, size: 12 });
    d.encrypt({ userPassword: '', ownerPassword: 'sahip', permissions: { modifying: true, annotating: true, fillingForms: true, copying: false, documentAssembly: true } } as any);
    await fs.writeFile(path.join(out, 'izinli-hepsi.pdf'), await seal.saveEncrypted(d));
    await fs.writeFile(path.join(out, 'ek.txt'), 'ek dosya');
    const o = await call('open_pdf', { path: 'izinli-hepsi.pdf' });
    const id = (o.data as any)?.id, was = JSON.stringify((o.data as any)?.restricted);
    const steps: [string, any][] = [
      ['highlight_text', { query: 'Merhaba' }], ['add_text_box_annotation', { page: 1, x: 30, y: 100, width: 100, height: 30, text: 'kutu' }],
      ['rotate_pages', { pages: '2', angle: 90 }], ['move_pages', { pages: '3', to: 1 }], ['reorder_pages', { order: '2,1,3' }], ['reverse_pages', {}], ['insert_blank_pages', { after: 1 }], ['duplicate_pages', { pages: '1' }], ['delete_pages', { pages: '2' }], ['set_outline', { items: [{ title: 'Bölüm', page: 1 }] }],
      ['create_form_field', { type: 'text', name: 'soyad', page: 1, x: 20, y: 150, width: 100, height: 20 }], ['fill_form', { values: { soyad: 'Öz' } }],
      ['add_text', { page: 1, x: 50, y: 50, text: 'EKLENEN' }], ['add_image', { page: 1, path: 'page1.png', x: 10, y: 10, width: 30 }], ['add_shapes', { page: 1, shapes: [{ type: 'rectangle', x: 5, y: 5, width: 20, height: 20 }] }], ['add_stamp', { text: 'ONAY' }], ['add_watermark', { text: 'TASLAK' }],
      ['add_header_footer', { header: { center: 'Üst' } }], ['add_page_numbers', {}], ['add_qr_code', { page: 1, text: 'https://example.com', x: 200, y: 200, size: 50 }], ['add_link', { page: 1, x: 10, y: 10, width: 50, height: 10, url: 'https://example.com' }],
      ['remove_annotations', {}], ['crop_pages', { top: 5 }], ['resize_pages', { size: 'A4' }], ['set_metadata', { title: 'Yeni başlık' }], ['add_attachment', { path: 'ek.txt' }], ['remove_attachments', {}],
    ];
    let kept = true;
    for (const [n, a] of steps) {
      await call(n, { doc: id, ...a });
      kept &&= JSON.stringify((ctx.ws.summary(ctx.ws.get(id)) as any).restricted) === was;
    }
    check(kept, `${steps.length} tools that the author's permissions open leave the protection as it is`);
    await call('undo', { doc: id });
    check(JSON.stringify((ctx.ws.summary(ctx.ws.get(id)) as any).restricted) === was, 'undo on a restricted PDF keeps it restricted');
    await call('close_document', { doc: id });
  }

  // convert
  await call('select_document', { doc: 'rapor.pdf' });
  await call('compress_as_images', { pages: '1', dpi: 80 });
  await call('export_images', { pages: '1-2', dpi: 50, outputDir: 'img' });
  await call('export_text', { path: 'rapor.md' });
  await call('images_to_pdf', { paths: ['page1.png', 'redacted.png'], size: 'A4' });
  await call('create_pdf', { pages: 2, size: 'Letter-landscape', name: 'bos.pdf' });
  await call('flatten', { includeForms: true, doc: 'rapor-annotated.pdf' });
  await call('remove_annotations', { doc: 'rapor-annotated.pdf' });
  await call('remove_attachments', { doc: 'rapor-annotated.pdf' });
  await call('whiteout', { doc: 'rapor-annotated.pdf', page: 1, rects: [{ x: 50, y: 50, width: 100, height: 20 }] });
  await call('rename_document', { doc: 'bos.pdf', name: 'bos-sayfa' });

  // 3D: binary STL cube (12 triangles, 20 mm)
  const tris: number[][][] = [];
  const v = (x: number, y: number, z: number) => [x * 20, y * 20, z * 20];
  const quad = (a: number[], b: number[], c: number[], d: number[]) => { tris.push([a, b, c], [a, c, d]); };
  quad(v(0,0,0), v(1,0,0), v(1,1,0), v(0,1,0)); quad(v(0,0,1), v(1,0,1), v(1,1,1), v(0,1,1));
  quad(v(0,0,0), v(1,0,0), v(1,0,1), v(0,0,1)); quad(v(0,1,0), v(1,1,0), v(1,1,1), v(0,1,1));
  quad(v(0,0,0), v(0,1,0), v(0,1,1), v(0,0,1)); quad(v(1,0,0), v(1,1,0), v(1,1,1), v(1,0,1));
  const stl = Buffer.alloc(84 + tris.length * 50);
  stl.writeUInt32LE(tris.length, 80);
  tris.forEach((t, i) => t.forEach((p, j) => p.forEach((c, k) => stl.writeFloatLE(c, 84 + i * 50 + 12 + j * 12 + k * 4))));
  await fs.writeFile(path.join(out, 'kup.stl'), stl);
  await call('create_pdf', { name: '3d.pdf' });
  const m = await call('add_3d_model', { page: 1, path: 'kup.stl', description: 'Test küpü' });
  check(/12 triangles/.test(m.text) && /20 × 20 × 20/.test(m.text), '3D model analysed (12 triangles, 20mm cube)');
  check(/native|PDF 3D|U3D/i.test(m.text), '3D model written as a native PDF 3D (U3D) annotation');
  const lm = await call('list_3d_models');
  check(/kup\.stl \(STL, ustapdf/.test(lm.text) && /PDF 3D/.test(lm.text), '3D model listed as UstaPDF model, readable by Acrobat');
  await call('extract_3d_model', { page: 1, path: 'kup.u3d', stream: true });
  const u3dBytes = await fs.readFile(path.join(out, 'kup.u3d'));
  check(u3dBytes.subarray(0, 4).toString('latin1') === 'U3D\0', 'U3D stream extracted');
  await call('extract_3d_model', { page: 1, path: 'kup-out.stl' });
  check((await fs.readFile(path.join(out, 'kup-out.stl'))).equals(stl), 'extracted model is byte-identical');
  const att = await call('list_attachments');
  check(/kup\.stl/.test(att.text), 'model also visible as a document attachment');
  const r3d = await call('render_page', { page: 1, dpi: 50 });
  if (r3d.images?.[0]) await fs.writeFile(path.join(out, '3d-poster.png'), r3d.images[0].data);
  await call('save_pdf', { path: '3d.pdf' });
  await view3dChecks(u3dBytes, await fs.readFile(path.join(out, '3d.pdf')), check);

  // pipeline: success and atomic rollback
  await call('select_document', { doc: 'bos-sayfa.pdf' });
  const p1 = await call('run_pipeline', { steps: [{ tool: 'rotate_pages', args: { angle: 90 } }, { tool: 'add_page_numbers', args: {} }, { tool: 'add_watermark', args: { text: 'KOPYA' } }] });
  check(/Pipeline finished/.test(p1.text), 'pipeline ok');
  const hBefore = ctx.ws.get('bos-sayfa.pdf').history.length;
  await call('run_pipeline', { steps: [{ tool: 'add_text', args: { text: 'x' } }, { tool: 'delete_pages', args: { pages: '99' } }] }, true);
  check(ctx.ws.get('bos-sayfa.pdf').history.length === hBefore, 'failed pipeline rolled back');

  // saved workflows: save with a parameter, list, run (one undo step), reject bad steps, delete
  await call('list_workflows');
  const sw = await call('save_workflow', {
    name: 'Taslak hazırla', description: 'numara + filigran',
    params: [{ name: 'etiket', default: 'TASLAK' }, { name: 'boyut', default: 40 }],
    steps: [{ tool: 'add_page_numbers', args: { doc: 'ignored' } }, { tool: 'add_watermark', args: { text: '{{etiket}} — İç', size: '{{boyut}}' } }],
  });
  check(!sw.isError && !JSON.stringify((sw.data as any)?.steps).includes('ignored'), 'workflow saved without the doc argument');
  await call('save_workflow', { name: 'taslak HAZIRLA', steps: [{ tool: 'add_page_numbers' }] }, true);
  await call('save_workflow', { name: 'Bozuk', steps: [{ tool: 'rotate_pages', args: { angle: 'yan' } }] }, true);
  await call('save_workflow', { name: 'Bozuk', steps: [{ tool: 'add_watermark', args: { text: '{{tanimsiz}}' } }] }, true);
  await call('save_workflow', { name: 'Döngü', steps: [{ tool: 'run_workflow', args: { name: 'Taslak hazırla' } }] }, true);
  const file = JSON.parse(await fs.readFile(process.env.USTAPDF_WORKFLOWS!, 'utf8'));
  check(file.version === 1 && file.workflows.length === 1, 'workflows file written with one workflow');
  const lw = await call('list_workflows');
  check(/Taslak hazırla/.test(lw.text) && /etiket="TASLAK"/.test(lw.text), 'list shows the workflow and its parameters');
  const h0 = ctx.ws.get('bos-sayfa.pdf').history.length;
  const rw = await call('run_workflow', { name: 'TASLAK hazırla', params: { etiket: 'KOPYA' } });
  check(/workflow "Taslak hazırla" finished/.test(rw.text), 'workflow ran (name matched case-insensitively)');
  check(ctx.ws.get('bos-sayfa.pdf').history.length === h0 + 1, 'workflow is a single undo step');
  check(((await call('search_text', { query: 'KOPYA — İç' })).data as any)?.count >= 1, 'parameter filled into the watermark text');
  await call('run_workflow', { name: 'Taslak hazırla', params: { bilinmeyen: 1 } }, true);
  await call('run_workflow', { name: 'Yok böyle' }, true);
  await call('save_workflow', { name: 'Hatalı adım', steps: [{ tool: 'add_text', args: { text: 'x' } }, { tool: 'delete_pages', args: { pages: '{{p}}' } }], params: [{ name: 'p', default: '99' }] });
  const h1 = ctx.ws.get('bos-sayfa.pdf').history.length;
  await call('run_workflow', { name: 'Hatalı adım' }, true);
  check(ctx.ws.get('bos-sayfa.pdf').history.length === h1, 'failed workflow rolled back');
  await call('delete_workflow', { name: 'Hatalı adım' });
  await call('delete_workflow', { name: 'Hatalı adım' }, true);
  check(JSON.parse(await fs.readFile(process.env.USTAPDF_WORKFLOWS!, 'utf8')).workflows.length === 1, 'deleted from the file');

  // batch: a folder of PDFs (+ one non-PDF) through a saved workflow, then again (no overwrite), ZIP and plain steps
  const inDir = path.join(out, 'toplu');
  await fs.mkdir(inDir, { recursive: true });
  const openCount = ctx.ws.list().length;
  for (const n of ['a.pdf', 'b.pdf', 'c.PDF']) await fs.writeFile(path.join(inDir, n), ctx.ws.get('bos-sayfa.pdf').bytes);
  await fs.writeFile(path.join(inDir, 'not.pdf'), 'hello');
  await fs.writeFile(path.join(inDir, 'skip.txt'), 'x');
  const b1 = await call('batch_process', { folder: 'toplu', workflow: 'Taslak hazırla', params: { etiket: 'TOPLU' }, naming: '{name}-{n}.pdf' });
  check((b1.data as any)?.processed === 3 && (b1.data as any)?.failed === 1, 'batch: 3 PDFs processed, the non-PDF reported');
  const outs = (await fs.readdir(path.join(inDir, 'ustapdf-out'))).sort();
  check(outs.length === 3 && outs.includes('a-1.pdf'), `batch outputs named by pattern (${outs.join(', ')})`);
  check(ctx.ws.list().length === openCount, 'batch does not touch the open documents');
  await call('open_pdf', { path: 'toplu/ustapdf-out/a-1.pdf' });
  check(((await call('search_text', { query: 'TOPLU' })).data as any)?.count >= 1, 'batch output carries the workflow change');
  await call('close_document');
  const b2 = await call('batch_process', { folder: 'toplu', workflow: 'Taslak hazırla', naming: '{name}-{n}.pdf' }, true);
  check((b2.data as any)?.processed === 0 && /already exists/.test(b2.text), 'batch refuses to overwrite without overwrite=true');
  const b3 = await call('batch_process', { paths: ['toplu/a.pdf', 'toplu/b.pdf', 'toplu/a.pdf'], steps: [{ tool: 'rotate_pages', args: { angle: 90 } }], zip: 'toplu.zip' });
  check((b3.data as any)?.processed === 2 && (await fs.stat(path.join(out, 'toplu.zip'))).size > 500, 'batch with steps into one ZIP (duplicate path ignored)');
  await call('batch_process', { folder: 'toplu', workflow: 'Yok' }, true);
  await call('batch_process', { folder: 'toplu', pattern: '*.docx', steps: [{ tool: 'rotate_pages', args: { angle: 90 } }] }, true);

  // ---------------------------------------------------------------- tables, Office, export
  const html = `<html><head><title>Fiyat Listesi</title></head><body><h1>Fiyat Listesi</h1><p>Bu tablo <b>2026</b> fiyatlarını gösterir. Çok güzel ürünler.</p>
<table border="1"><tr><th>Ürün</th><th>Adet</th><th>Fiyat</th></tr><tr><td>Kalem</td><td>10</td><td>12,50</td></tr><tr><td>Defter</td><td>4</td><td>45,00</td></tr><tr><td>Silgi</td><td>25</td><td>3,75</td></tr></table>
<ul><li>Birinci madde</li><li>İkinci madde</li></ul><h2>Not</h2><p>Teslimat İstanbul içidir.</p></body></html>`;
  await call('convert_to_pdf', { html, name: 'fiyat.html', engine: 'builtin' });
  const tb = await call('extract_tables', { path: 'tablolar.xlsx' });
  const t0 = (tb.data as any)?.tables?.[0];
  check(t0?.rows?.length === 4 && t0.rows[0].includes('Ürün') && t0.rows[2].includes('Defter'), `table detected (${t0?.rows?.length}x${t0?.columns})`);
  const md = await call('export_document', { format: 'md' });
  check(/# Fiyat Listesi/.test(md.text) && /\| Ürün \| Adet \| Fiyat \|/.test(md.text) && /İstanbul/.test(md.text), 'markdown export has heading, table and text');
  await call('export_document', { format: 'docx', path: 'fiyat.docx' });
  await call('export_document', { format: 'xlsx', path: 'fiyat.xlsx' });
  await call('export_document', { format: 'html', path: 'fiyat.html' });
  const noExt = await call('export_document', { format: 'docx', path: 'uzantisiz' });
  check(/uzantisiz\.docx$/.test((noExt.data as any)?.path ?? ''), 'a path typed without an extension gets the format\'s (uzantisiz → uzantisiz.docx)');
  // round trip: the generated Word / Excel files convert back to PDF
  const back = await call('convert_to_pdf', { path: 'fiyat.docx', engine: 'builtin' });
  check(!back.isError, 'docx → PDF (built-in)');
  const bt = await call('get_text');
  check(/Defter/.test(bt.text) && /Teslimat İstanbul/.test(bt.text), 'docx round-trip keeps text');
  await call('convert_to_pdf', { path: 'fiyat.xlsx', engine: 'builtin' });
  check(/Kalem/.test((await call('get_text')).text), 'xlsx → PDF keeps cells');
  await fs.writeFile(path.join(out, 'liste.csv'), 'Ad;Şehir;Tutar\nAyşe;İzmir;1.250,00\nMehmet;Ankara;980,50\n');
  await call('convert_to_pdf', { path: 'liste.csv' , engine: 'builtin' });
  const { binary } = await import('@ustapdf/core');
  const slide = (title: string, body: string) => `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="457200" y="274638"/><a:ext cx="8229600" cy="1143000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr anchor="ctr"/><a:p><a:pPr algn="ctr"/><a:r><a:rPr sz="4000" b="1"/><a:t>${title}</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:nvSpPr><p:cNvPr id="3" name="B"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="457200" y="1600200"/><a:ext cx="8229600" cy="4525963"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p><a:pPr><a:buChar char="•"/></a:pPr><a:r><a:rPr sz="2400"/><a:t>${body}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
  const rels = (items: string[]) => `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.join('')}</Relationships>`;
  const pptx = binary.zip({
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/><Override PartName="/ppt/slides/slide2.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>',
    '_rels/.rels': rels(['<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>']),
    'ppt/presentation.xml': '<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>',
    'ppt/_rels/presentation.xml.rels': rels(['<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>', '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/>']),
    'ppt/slides/slide1.xml': slide('Sunum Başlığı', 'Güçlü yönler'), 'ppt/slides/slide2.xml': slide('İkinci Slayt', 'Sonuç ve öneriler'),
  });
  await fs.writeFile(path.join(out, 'sunum.pptx'), pptx);
  const pp = await call('convert_to_pdf', { path: 'sunum.pptx', engine: 'builtin' });
  check(/2 pages/.test(pp.text) && /İkinci Slayt/.test((await call('get_text')).text), 'pptx → PDF: 2 slides with text');
  if (await ctx.office?.available()) {
    const lo = await call('convert_to_pdf', { path: 'fiyat.docx', engine: 'libreoffice' });
    check(/LibreOffice/.test(lo.text), 'docx → PDF via LibreOffice');
  } else console.log('SKIP LibreOffice conversion (not installed)');
  // charts, headers / footers, footnotes in the built-in converter
  await fs.writeFile(path.join(out, 'grafik.docx'), officefx.docx(binary.zip));
  await fs.writeFile(path.join(out, 'grafik.xlsx'), officefx.xlsx(binary.zip));
  await fs.writeFile(path.join(out, 'grafik.pptx'), officefx.pptx(binary.zip));
  const gd = await call('convert_to_pdf', { path: 'grafik.docx', engine: 'builtin' });
  const gdt = (await call('get_text')).text;
  check(/3 pages/.test(gd.text) && /İLK SAYFA BAŞLIĞI/.test(gdt) && /UstaPDF Test Belgesi/.test(gdt) && /Sayfa 2 \/ 3/.test(gdt), 'docx → PDF: first-page header, default header, PAGE / NUMPAGES footer');
  check(/Birinci dipnot/.test((await call('get_text', { pages: '1' })).text) && /Son not/.test((await call('get_text', { pages: '3' })).text), 'docx → PDF: footnote on its page, endnote at the end');
  check(/Satışlar/.test(gdt) && /Nisan/.test(gdt) && /2026/.test(gdt), 'docx → PDF: chart drawn (title, categories, legend)');
  const rg = await call('render_page', { page: 1, dpi: 60 });
  if (rg.images?.[0]) await fs.writeFile(path.join(out, 'docx-chart.png'), rg.images[0].data);
  await call('convert_to_pdf', { path: 'grafik.xlsx', engine: 'builtin' });
  const gxt = (await call('get_text')).text;
  check(/Gelir \/ Gider/.test(gxt) && /Gizli/.test(gxt) && /Sayfa 1 \/ 1/.test(gxt), 'xlsx → PDF: chart and &-coded header / footer');
  await call('convert_to_pdf', { path: 'grafik.pptx', engine: 'builtin' });
  check(/Pazar Payı 2026/.test((await call('get_text')).text) && /45%/.test((await call('get_text')).text), 'pptx → PDF: pie chart with percentages');

  // ---------------------------------------------------------------- text replacement & visual compare
  await call('text_to_pdf', { name: 'duzenle.pdf', text: `# Sözleşme\n\nTaraflar: Işık Yazılım A.Ş. ve Müşteri.\n\nBu metin düzenleme testi içindir.\n\n<<<pagebreak>>>\n# Bedel\n\nSözleşme bedeli 15.000 TL'dir.` });
  await call('save_pdf', { path: 'duzenle-once.pdf' });
  await call('open_pdf', { path: 'duzenle-once.pdf', name: 'once.pdf' });
  await call('select_document', { doc: 'duzenle.pdf' });
  const rep = await call('replace_text', { find: 'Işık Yazılım', replace: 'Usta Bilişim' });
  check(/Replaced 1/.test(rep.text), 'replace_text replaced one occurrence');
  const t1 = (await call('get_text', { pages: '1' })).text;
  check(/Taraflar: Usta Bilişim A\.Ş\. ve Müşteri\./.test(t1) && !/Işık/.test(t1), 'replace_text removes the old glyphs and keeps the reading order');
  check(/moved to follow/.test(rep.text), 'replace_text reflows the rest of the line');
  await call('replace_text', { find: '15.000 TL', replace: '17.500 TL', secure: true });
  const t2 = (await call('get_text', { pages: '2' })).text;
  check(/17\.500 TL/.test(t2) && !/15\.000/.test(t2), 'secure replacement removed the old amount');
  const rpl = await call('render_page', { page: 1, dpi: 80, region: { x: 40, y: 40, width: 400, height: 140 } });
  if (rpl.images?.[0]) await fs.writeFile(path.join(out, 'replaced.png'), rpl.images[0].data);
  await call('replace_text', { find: 'yokboyle-bir-metin', replace: 'x' }, true);
  const cv = await call('compare_visual', { a: 'once.pdf', b: 'duzenle.pdf' });
  check(/differ/.test(cv.text) && (cv.images?.length ?? 0) > 0, 'visual compare finds the changes');
  if (cv.images?.[0]) await fs.writeFile(path.join(out, 'visual-diff.png'), cv.images[0].data);
  const same = await call('compare_visual', { a: 'once.pdf', b: 'once.pdf' });
  check(/identical/.test(same.text), 'identical files compare equal');

  // ---------------------------------------------------------------- fonts: serif / mono Turkish, always embed (#5, #6)
  {
    const { PDFDocument, PDFName, PDFDict } = await import('@cantoo/pdf-lib');
    // BaseFont names of every font object (they may sit in compressed object streams)
    const fontNames = async (b: Uint8Array) => {
      const d = await PDFDocument.load(b);
      const out: string[] = [];
      for (const [, o] of d.context.enumerateIndirectObjects()) if (o instanceof PDFDict && o.get(PDFName.of('Type')) === PDFName.of('Font')) out.push(String(o.get(PDFName.of('BaseFont'))));
      return out.join(' ');
    };
    await call('create_pdf', { name: 'fontlar.pdf' });
    await call('add_text', { text: 'Çağrı Işık şöyle', x: 72, y: 72, font: { family: 'Times' } });
    await call('add_text', { text: 'kod: ğüşİ', x: 72, y: 100, font: { family: 'Courier', bold: true } });
    await call('add_text', { text: 'Plain Latin', x: 72, y: 130, font: { family: 'Helvetica', embed: true } });
    await call('add_text', { text: 'Standard', x: 72, y: 160 });
    const fb = await fontNames(ctx.ws.get().bytes);
    check(/NotoSerif/.test(fb) && /NotoSansMono/.test(fb), `Turkish text in Times / Courier uses Noto Serif / Noto Sans Mono (${fb})`);
    check(/\/Helvetica\b/.test(fb) && /NotoSans-Regular/.test(fb), 'embed=true embeds even plain Latin; the default keeps the standard font');
    await call('text_to_pdf', { text: 'Times metni: tarih ve imza', name: 'serif-belge.pdf', family: 'Times' });
    await call('replace_text', { find: 'tarih', replace: 'doğum tarihi' });
    const sb = await fontNames(ctx.ws.get().bytes);
    check(/NotoSerif/.test(sb), `replacing text in a serif document with Turkish letters stays serif (${sb})`);
    const before = (await fontNames(ctx.ws.get().bytes)).split(' ').length;
    await call('replace_text', { find: 'imza', replace: 'paraf', embedFont: true });
    check((await fontNames(ctx.ws.get().bytes)).split(' ').length >= before, 'embedFont accepted');
    await call('close_document'); await call('close_document');
  }

  // ---------------------------------------------------------------- errors say why and what next (#38)
  {
    const nf = await call('replace_text', { find: 'hiç-olmayan-metin', replace: 'x' }, true);
    check(/\nWhy: .*scan/.test(nf.text) && /\nNext: .*search_text/.test(nf.text) && (nf.data as any)?.error?.next, 'not-found error explains why and the next step');
    const typo = await callTool('rotate_page', {}, ctx);
    check(typo.isError && /did you mean rotate_pages\?/.test(typo.text), 'unknown tool suggests the closest name');
    const bad = await callTool('rotate_pages', { angle: 'yan' }, ctx);
    check(bad.isError && /Next: fix the listed arguments/.test(bad.text), 'invalid arguments say what to do');
  }

  // ---------------------------------------------------------------- e-mail and EPUB → PDF (#32)
  {
    const pdfAtt = Buffer.from((await callTool('text_to_pdf', { text: 'Ek dosya sayfası' }, ctx)).data ? (ctx.ws.get().bytes) : new Uint8Array());
    await call('close_document');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==', 'base64');
    const eml = [
      'From: =?utf-8?B?QXnFn2UgWcSxbG1heg==?= <ayse@example.com>', 'To: Ali <ali@example.com>', 'Subject: =?iso-8859-9?Q?Teklif_g=FCncellemesi?=',
      'Date: Tue, 1 Dec 2026 10:00:00 +0300', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="b1"', '',
      '--b1', 'Content-Type: multipart/related; boundary="b2"', '',
      '--b2', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', '',
      '<html><body><p>Merhaba, g=C3=BCncel teklif ekte.</p><img src=3D"cid:logo1"></body></html>', '',
      '--b2', 'Content-Type: image/png', 'Content-ID: <logo1>', 'Content-Transfer-Encoding: base64', '', png.toString('base64'), '--b2--', '',
      '--b1', 'Content-Type: application/pdf; name="teklif.pdf"', 'Content-Disposition: attachment; filename="teklif.pdf"', 'Content-Transfer-Encoding: base64', '',
      pdfAtt.toString('base64').replace(/(.{76})/g, '$1\r\n'), '--b1--', '',
    ].join('\r\n');
    const e1 = await callTool('convert_to_pdf', { base64: Buffer.from(eml).toString('base64'), name: 'teklif.eml' }, ctx);
    check(!e1.isError && /Embedded attachments: teklif\.pdf/.test(e1.text), `.eml converts with its attachment embedded${e1.isError ? `: ${e1.text}` : ''}`);
    const t1 = (await callTool('get_text', {}, ctx)).text;
    check(/Teklif güncellemesi/.test(t1) && /Ayşe Yılmaz/.test(t1) && /güncel teklif ekte/.test(t1), '.eml header and body (encoded words, quoted-printable, charsets)');
    check(/teklif\.pdf/.test((await callTool('list_attachments', {}, ctx)).text), '.eml attachment is a PDF attachment');
    await call('close_document');
    const e2 = await callTool('convert_to_pdf', { base64: Buffer.from(eml).toString('base64'), name: 'teklif.eml', attachments: 'append' }, ctx);
    check(!e2.isError && ctx.ws.get().pageCount === 2 && /Ek dosya sayfası/.test((await callTool('get_text', { pages: '2' }, ctx)).text), 'attachments=append adds the PDF attachment as pages');
    await call('close_document');

    // Outlook .msg, built as a real compound file
    const CFB = (await import('cfb')).default ?? (await import('cfb'));
    const cfb = CFB.utils.cfb_new();
    const u16 = (s: string) => Buffer.from(s + '\0', 'utf16le');
    const add = (p: string, b: Buffer) => CFB.utils.cfb_add(cfb, p, b);
    add('/__substg1.0_0037001F', u16('Toplantı notları'));
    add('/__substg1.0_0C1A001F', u16('Çağrı Öztürk'));
    add('/__substg1.0_5D01001F', u16('cagri@example.com'));
    add('/__substg1.0_0E04001F', u16('Ekip'));
    add('/__substg1.0_1000001F', u16('Yarın saat 10:00 şantiyede.\r\n\r\nİyi çalışmalar.'));
    const props = Buffer.alloc(32 + 16);
    props.writeUInt32LE(0x00390040, 32);
    props.writeBigUInt64LE(BigInt(Date.UTC(2026, 11, 2, 9, 30)) * 10000n + 116444736000000000n, 40);
    add('/__properties_version1.0', props);
    add('/__attach_version1.0_#00000000/__substg1.0_3707001F', u16('kroki.png'));
    add('/__attach_version1.0_#00000000/__substg1.0_370E001F', u16('image/png'));
    add('/__attach_version1.0_#00000000/__substg1.0_37010102', png);
    const msg = Buffer.from(CFB.write(cfb, { type: 'buffer' }) as Uint8Array);
    const m1 = await callTool('convert_to_pdf', { base64: msg.toString('base64'), name: 'notlar.msg' }, ctx);
    const t2 = m1.isError ? m1.text : (await callTool('get_text', {}, ctx)).text;
    check(!m1.isError && /Toplantı notları/.test(t2) && /Çağrı Öztürk/.test(t2) && /şantiyede/.test(t2) && /2026/.test(t2), `.msg header, body and date${m1.isError ? `: ${m1.text}` : ''}`);
    check(/kroki\.png/.test(m1.text), '.msg attachment');
    await call('close_document');

    // EPUB
    const { zipSync, strToU8 } = await import('fflate');
    const epub = zipSync({
      mimetype: strToU8('application/epub+zip'),
      'META-INF/container.xml': strToU8('<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
      'OEBPS/content.opf': strToU8('<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Küçük Kitap</dc:title><dc:creator>Yazar</dc:creator></metadata><manifest><item id="c1" href="text/c1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="text/c2.xhtml" media-type="application/xhtml+xml"/><item id="i" href="img/r.png" media-type="image/png"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>'),
      'OEBPS/text/c1.xhtml': strToU8('<html xmlns="http://www.w3.org/1999/xhtml"><body><h2>Birinci Bölüm</h2><p>Ilık bir sabah.</p><img src="../img/r.png" width="40"/></body></html>'),
      'OEBPS/text/c2.xhtml': strToU8('<html xmlns="http://www.w3.org/1999/xhtml"><body><h2>İkinci Bölüm</h2><p>Son.</p></body></html>'),
      'OEBPS/img/r.png': new Uint8Array(png),
    });
    const b1 = await callTool('convert_to_pdf', { base64: Buffer.from(epub).toString('base64'), name: 'kitap.epub' }, ctx);
    const d = b1.isError ? undefined : ctx.ws.get();
    const p3 = d ? (await callTool('get_text', { pages: String(d.pageCount) }, ctx)).text : '';
    check(!!d && d.pageCount >= 3 && /İkinci Bölüm/.test(p3) && /Birinci Bölüm/.test((await callTool('get_text', {}, ctx)).text), `EPUB chapters in order, each on a new page${b1.isError ? `: ${b1.text}` : ''}`);
    await call('close_document');
  }

  // ---------------------------------------------------------------- smart card / system store signing (#9)
  if (process.platform === 'win32') {
    const { windowsCertStore } = await import('../src/certstore.js');
    const made = await callTool('create_certificate', { name: 'Kart Testi', password: 'pin1', path: path.join(out, 'kart.p12') }, ctx);
    check(!made.isError, 'test certificate for the store path');
    const store0 = ctx.certStore;
    ctx.certStore = windowsCertStore({ pfx: { path: path.join(out, 'kart.p12'), password: 'pin1' } });
    const ls = await call('list_signing_certificates');
    check(/Kart Testi/.test(ls.text), 'store certificates are listed');
    await call('text_to_pdf', { text: 'Akıllı kart ile imza', name: 'kart.pdf' });
    const sg = await callTool('sign_pdf', { storeCertificate: 'kart testi', reason: 'Onay' }, ctx);
    check(!sg.isError && /Signed by/.test(sg.text), `signs through the Windows key API (PowerShell / .NET)${sg.isError ? `: ${sg.text}` : ''}`);
    const vf = await callTool('verify_signatures', {}, ctx);
    check(/1 intact/.test(vf.text) && /Kart Testi/.test(vf.text), 'the store signature verifies');
    const qr = await call('check_quantum_readiness');
    check(/RSA 2048 · ⚠ not resistant/.test(qr.text) && /No published attack.*\n.*after 2028/.test(qr.text), `quantum readiness of a signed document: ${qr.text}`);
    check((await callTool('sign_pdf', { storeCertificate: 'yok böyle' }, ctx)).isError, 'an unknown store certificate is refused with the list');
    // the real store can be read (nothing is opened, no PIN)
    const real = await windowsCertStore().list().then((l) => Array.isArray(l), () => false);
    check(real, 'the Windows certificate store can be listed');
    ctx.certStore = store0;
    await call('close_document');
  } else {
    const ls = await call('list_signing_certificates');
    check(/No system certificate store/.test(ls.text), 'no store outside Windows: the tool says how to sign instead');
    await call('create_pdf', { pages: 1, name: 'q.pdf' });
    check(/relies on cryptography/.test((await call('check_quantum_readiness')).text), 'quantum readiness of a plain document');
    await call('close_document');
  }

  // ---------------------------------------------------------------- a card through its PKCS#11 library (#9)
  // A software token (SoftHSM) stands in for the card; OpenSC's pkcs11-tool does the work, as with a real one.
  {
    const { execFileSync } = await import('node:child_process');
    const { existsSync, mkdirSync, writeFileSync } = await import('node:fs');
    const sh = (c: string, a: string[]) => execFileSync(c, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const has = (c: string, a: string[]) => { try { sh(c, a); return true; } catch (e: any) { return e?.code !== 'ENOENT'; } };
    const mod = ['/usr/lib/softhsm/libsofthsm2.so', '/usr/lib/x86_64-linux-gnu/softhsm/libsofthsm2.so', '/usr/local/lib/softhsm/libsofthsm2.so', '/opt/homebrew/lib/softhsm/libsofthsm2.so'].find((f) => existsSync(f));
    const ready = process.platform !== 'win32' && !!mod && has('softhsm2-util', ['--version']) && has('pkcs11-tool', ['--help']) && has('openssl', ['version']);
    if (!ready) {
      // where the tools are asked for (CI on Linux), their absence is a failure, not a silent skip
      check(!process.env.USTAPDF_REQUIRE_PKCS11_TEST, 'SoftHSM, OpenSC and OpenSSL are there for the PKCS#11 test');
      console.log('SKIP PKCS#11 signing: needs softhsm2, opensc and openssl (Linux or macOS)');
    } else {
      const { pkcs11CertStore } = await import('../src/pkcs11.js');
      const d = path.join(out, 'p11');
      mkdirSync(path.join(d, 'tokens'), { recursive: true });
      writeFileSync(path.join(d, 'softhsm2.conf'), `directories.tokendir = ${d}/tokens\nobjectstore.backend = file\nlog.level = ERROR\n`);
      const conf0 = process.env.SOFTHSM2_CONF, pin0 = process.env.USTAPDF_PKCS11_PIN;
      process.env.SOFTHSM2_CONF = path.join(d, 'softhsm2.conf');
      sh('softhsm2-util', ['--init-token', '--free', '--label', 'ustapdf', '--pin', '1234', '--so-pin', '5678']);
      // an authority, and a person's certificate issued by it; the key goes into the token
      sh('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${d}/ca.key`, '-out', `${d}/ca.pem`, '-subj', '/CN=Deneme Kok/O=UstaPDF Test', '-days', '30', '-addext', 'basicConstraints=critical,CA:TRUE']);
      sh('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${d}/k.key`, '-out', `${d}/k.csr`, '-subj', '/CN=Kart PKCS11 Testi/C=TR']);
      writeFileSync(`${d}/ext.cnf`, 'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,nonRepudiation\n');
      sh('openssl', ['x509', '-req', '-in', `${d}/k.csr`, '-CA', `${d}/ca.pem`, '-CAkey', `${d}/ca.key`, '-CAcreateserial', '-out', `${d}/k.pem`, '-days', '30', '-extfile', `${d}/ext.cnf`]);
      sh('openssl', ['pkcs8', '-topk8', '-nocrypt', '-in', `${d}/k.key`, '-out', `${d}/k8.pem`]);
      sh('softhsm2-util', ['--import', `${d}/k8.pem`, '--token', 'ustapdf', '--label', 'imza', '--id', '01', '--pin', '1234']);
      for (const [f, id, label] of [['k', '01', 'imza'], ['ca', '02', 'kok']]) {
        sh('openssl', ['x509', '-in', `${d}/${f}.pem`, '-outform', 'DER', '-out', `${d}/${f}.der`]);
        sh('pkcs11-tool', ['--module', mod!, '--login', '--pin', '1234', '--write-object', `${d}/${f}.der`, '--type', 'cert', '--id', id, '--label', label]);
      }
      const store0 = ctx.certStore;
      const store = pkcs11CertStore({ module: mod! });
      ctx.certStore = store;
      process.env.USTAPDF_PKCS11_PIN = '1234';
      const ls = await call('list_signing_certificates');
      check(/Kart PKCS11 Testi/.test(ls.text) && (ls.data as any).certificates.length === 1 && (ls.data as any).certificates[0].id === '01', 'PKCS#11: the person\'s certificate on the token is listed, the authority\'s is not');
      check((await store.chain('01')).length === 1, 'PKCS#11: the issuer certificate on the token is the chain');
      await call('text_to_pdf', { text: 'PKCS#11 ile imza', name: 'p11.pdf' });
      const sg = await callTool('sign_pdf', { storeCertificate: 'pkcs11 testi', reason: 'Onay' }, ctx);
      check(!sg.isError && /Signed by/.test(sg.text), `PKCS#11: signs on the token through pkcs11-tool${sg.isError ? `: ${sg.text}` : ''}`);
      const vf = await callTool('verify_signatures', {}, ctx);
      check(/1 intact/.test(vf.text) && /Kart PKCS11 Testi/.test(vf.text) && /Deneme Kok/.test(vf.text), 'PKCS#11: the signature verifies and carries the chain');
      // a key on a curve, as cards carry them now
      sh('openssl', ['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-384', '-out', `${d}/e8.pem`]);
      sh('openssl', ['req', '-new', '-key', `${d}/e8.pem`, '-out', `${d}/e.csr`, '-subj', '/CN=Kart EC384/C=TR']);
      sh('openssl', ['x509', '-req', '-in', `${d}/e.csr`, '-CA', `${d}/ca.pem`, '-CAkey', `${d}/ca.key`, '-CAcreateserial', '-out', `${d}/e.pem`, '-days', '30', '-extfile', `${d}/ext.cnf`]);
      sh('openssl', ['x509', '-in', `${d}/e.pem`, '-outform', 'DER', '-out', `${d}/e.der`]);
      sh('softhsm2-util', ['--import', `${d}/e8.pem`, '--token', 'ustapdf', '--label', 'egri', '--id', '03', '--pin', '1234']);
      sh('pkcs11-tool', ['--module', mod!, '--login', '--pin', '1234', '--write-object', `${d}/e.der`, '--type', 'cert', '--id', '03', '--label', 'egri']);
      await call('text_to_pdf', { text: 'PKCS#11 ile EC384 imza', name: 'p11ec.pdf' });
      const se = await callTool('sign_pdf', { storeCertificate: 'Kart EC384' }, ctx);
      const ve = await callTool('verify_signatures', {}, ctx);
      check(!se.isError && /1 intact/.test(ve.text) && /ECDSA P-384/.test(ve.text), `PKCS#11: signs with a P-384 key${se.isError ? `: ${se.text}` : ''}`);
      await call('close_document');
      process.env.USTAPDF_PKCS11_PIN = '9999';
      const bad = await callTool('sign_pdf', { storeCertificate: '01' }, ctx);
      check(bad.isError && /refused the PIN/.test(bad.text) && /not tried again/.test(bad.text), 'PKCS#11: a wrong PIN is refused in words and not tried again');
      delete process.env.USTAPDF_PKCS11_PIN;
      const none = await callTool('sign_pdf', { storeCertificate: '01' }, ctx);
      check(none.isError && /USTAPDF_PKCS11_PIN/.test(none.text), 'PKCS#11: without a PIN the tool says where to give it');
      check(await pkcs11CertStore({ module: mod!, tool: '/nonexistent/pkcs11-tool' }).list().then(() => false, (e) => /install OpenSC/.test(e.message)), 'PKCS#11: a missing pkcs11-tool is named');
      check(await pkcs11CertStore({ module: '/nonexistent/lib.so' }).list().then(() => false, (e) => /could not be loaded|pkcs11-tool:/.test(e.message)), 'PKCS#11: a wrong module path is named');
      ctx.certStore = store0;
      if (conf0 === undefined) delete process.env.SOFTHSM2_CONF; else process.env.SOFTHSM2_CONF = conf0;
      if (pin0 !== undefined) process.env.USTAPDF_PKCS11_PIN = pin0;
      await call('close_document');
    }
  }

  // ---------------------------------------------------------------- trust chain (#10)
  {
    const pki = forge.pki;
    const mk = (cn: string, issuer: { cert?: forge.pki.Certificate; key?: forge.pki.rsa.PrivateKey }, ca: boolean, serial: string, extra: any[] = []) => {
      const keys = pki.rsa.generateKeyPair(2048);
      const c = pki.createCertificate();
      c.publicKey = keys.publicKey;
      c.serialNumber = serial;
      c.validity.notBefore = new Date(Date.now() - 86400e3);
      c.validity.notAfter = new Date(Date.now() + 365 * 86400e3);
      c.setSubject([{ name: 'commonName', value: forge.util.encodeUtf8(cn) }, { name: 'countryName', value: 'TR' }]);
      c.setIssuer((issuer.cert ?? c).subject.attributes);
      c.setExtensions([{ name: 'basicConstraints', cA: ca }, { name: 'keyUsage', keyCertSign: ca, cRLSign: ca, digitalSignature: true, nonRepudiation: !ca }, { name: 'subjectKeyIdentifier' }, ...extra]);
      c.sign((issuer.key ?? keys.privateKey) as forge.pki.rsa.PrivateKey, forge.md.sha256.create());
      return { cert: c, key: keys.privateKey };
    };
    const root = mk('Test Kök SM', {}, true, '01');
    const inter = mk('Test Ara SM', root, true, '02');
    const qcStatements = { id: '1.3.6.1.5.5.7.1.3', value: forge.asn1.toDer(forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OID, false, forge.asn1.oidToDer('0.4.0.1862.1.1').getBytes())]),
      forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, [forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OID, false, forge.asn1.oidToDer('0.4.0.1862.1.4').getBytes())]),
    ])).getBytes() };
    const leaf = mk('Ayşe İmzacı', inter, false, '0a1b', [{ name: 'cRLDistributionPoints', altNames: [{ type: 6, value: 'http://crl.test/ara.crl' }] }, qcStatements]);
    const p12 = forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(leaf.key, [leaf.cert, inter.cert], 'pw', { algorithm: '3des' })).getBytes();
    await fs.writeFile(path.join(out, 'kok.pem'), pki.certificateToPem(root.cert));
    await call('text_to_pdf', { text: 'Güven zinciri testi', name: 'zincir.pdf' });
    await call('sign_pdf', { certificateBase64: Buffer.from(p12, 'binary').toString('base64'), password: 'pw' });
    const v0 = await callTool('verify_signatures', {}, ctx);
    check(/No trust list configured/.test(v0.text) && /chain: Ayşe İmzacı .* → Test Ara SM/.test(v0.text), 'without a trust list the chain is built but not anchored');
    const v1 = await callTool('verify_signatures', { trustedRoots: [path.join(out, 'kok.pem')] }, ctx);
    const c1 = (v1.data as any).signatures[0].chain;
    check(c1?.trusted && c1.root === 'Test Kök SM' && c1.chain.length === 3, `chain to the trusted root${c1 ? '' : `: ${v1.text}`}`);
    check(/qualified \(key on a secure device\)/.test(v1.text), 'qualified certificate markers (QC statements)');
    check(/revocation not checked/.test(v1.text), 'says when there is no revocation data');
    // a CRL from the intermediate that revokes the signer, served to add_ltv
    const A = forge.asn1, U = A.Class.UNIVERSAL, T = A.Type;
    const time = (d: Date) => A.create(U, T.UTCTIME, false, A.dateToUtcTime(d));
    const tbs = A.create(U, T.SEQUENCE, true, [
      A.create(U, T.INTEGER, false, A.integerToDer(1).getBytes()),
      A.create(U, T.SEQUENCE, true, [A.create(U, T.OID, false, A.oidToDer('1.2.840.113549.1.1.11').getBytes()), A.create(U, T.NULL, false, '')]),
      pki.distinguishedNameToAsn1(inter.cert.subject), time(new Date(Date.now() - 3600e3)), time(new Date(Date.now() + 86400e3)),
      A.create(U, T.SEQUENCE, true, [A.create(U, T.SEQUENCE, true, [A.create(U, T.INTEGER, false, forge.util.hexToBytes('0a1b')), time(new Date(Date.now() - 7200e3))])]),
    ]);
    const md = forge.md.sha256.create(); md.update(A.toDer(tbs).getBytes());
    const crl = A.toDer(A.create(U, T.SEQUENCE, true, [tbs, A.create(U, T.SEQUENCE, true, [A.create(U, T.OID, false, A.oidToDer('1.2.840.113549.1.1.11').getBytes()), A.create(U, T.NULL, false, '')]),
      A.create(U, T.BITSTRING, false, '\x00' + (inter.key as forge.pki.rsa.PrivateKey).sign(md))])).getBytes();
    const http0 = ctx.http;
    ctx.http = async (url: string) => { if (url === 'http://crl.test/ara.crl') return new Uint8Array(Buffer.from(crl, 'binary')); throw new Error(`offline test: ${url}`); };
    await call('add_ltv');
    ctx.http = http0;
    const v2 = await callTool('verify_signatures', { trustedRoots: [path.join(out, 'kok.pem')] }, ctx);
    const c2 = (v2.data as any).signatures[0].chain;
    check(c2 && !c2.trusted && c2.chain[0].revocation === 'revoked' && /revoked/.test(v2.text), `a revoked signer certificate (CRL in the DSS) is not trusted${c2 ? '' : `: ${v2.text}`}`);
    await call('close_document');
  }

  // ---------------------------------------------------------------- PowerPoint and PDF/X (#33)
  {
    await call('text_to_pdf', { text: 'Sunum Başlığı\nİkinci satır metni' , name: 'sunum.pdf' });
    await call('add_shapes', { pages: '1', shapes: [{ type: 'rectangle', x: 40, y: 400, width: 300, height: 60, fill: '#1E3A8A' }] });
    await call('add_text', { page: 1, x: 50, y: 420, text: 'Beyaz yazı', size: 20, color: '#FFFFFF' });
    const ex = await callTool('export_document', { format: 'pptx', path: path.join(out, 'sunum.pptx'), overwrite: true }, ctx);
    check(!ex.isError && /1 slide\(s\), [1-9]\d* editable text box/.test(ex.text), `PDF → PowerPoint with editable text boxes${ex.isError ? `: ${ex.text}` : ''}`);
    const zip = binary.unzip(new Uint8Array(await fs.readFile(path.join(out, 'sunum.pptx'))));
    const slide = new TextDecoder().decode(zip.get('ppt/slides/slide1.xml'));
    check(zip.has('[Content_Types].xml') && zip.has('ppt/media/page1.jpeg') && /Sunum Başlığı/.test(slide) && /<a:t>Beyaz yazı<\/a:t>/.test(slide), 'slide has the page picture and the text');
    check(/srgbClr val="F[0-9A-F]F[0-9A-F]F[0-9A-F]"[^]*Beyaz yazı/.test(slide.slice(slide.indexOf('Beyaz') - 400)), 'white text keeps its colour');
    const back = await callTool('convert_to_pdf', { path: path.join(out, 'sunum.pptx'), engine: 'builtin' }, ctx);
    check(!back.isError && /Beyaz\s+yazı/.test((await callTool('get_text', {}, ctx)).text), 'the PowerPoint file opens again (round trip)');
    await call('close_document');

    const x4 = await call('convert_to_pdfx', { bleedMm: 3 });
    check(!x4.isError && /PDF\/X-4/.test(x4.text), `PDF/X-4${x4.isError ? `: ${x4.text}` : ''}`);
    const { PDFDocument, PDFName, PDFArray, PDFDict } = await import('@cantoo/pdf-lib');
    const xd = await PDFDocument.load(ctx.ws.get().bytes, { updateMetadata: false });
    const oi = (xd.catalog.lookup(PDFName.of('OutputIntents')) as any).lookup(0) as any;
    const pg = xd.getPage(0).node;
    const trim = (pg.lookup(PDFName.of('TrimBox')) as any).asArray().map((n: any) => n.asNumber());
    const bleed = (pg.lookup(PDFName.of('BleedBox')) as any).asArray().map((n: any) => n.asNumber());
    check(String(oi.get(PDFName.of('S'))) === '/GTS_PDFX' && /PDF\/X-4/.test(String((xd as any).getInfoDict().get(PDFName.of('GTS_PDFXVersion')))), 'output intent and version');
    check(Math.abs(trim[0] - bleed[0] - 3 / 25.4 * 72) < 0.01, 'trim and bleed boxes');
    check(/pdfxid:GTS_PDFXVersion>PDF\/X-4/.test(new TextDecoder().decode((xd.catalog.lookup(PDFName.of('Metadata')) as any).getContents())), 'XMP declares PDF/X-4');
    const x1 = await callTool('convert_to_pdfx', { level: 'x1a' }, ctx);
    check(x1.isError && /CMYK output profile/.test(x1.text), 'X-1a without a CMYK profile is refused');
    const cmyk = new Uint8Array(132); cmyk.set(new TextEncoder().encode('CMYK'), 16); cmyk.set(new TextEncoder().encode('acsp'), 36);
    const x1b = await callTool('convert_to_pdfx', { level: 'x1a', iccProfileBase64: Buffer.from(cmyk).toString('base64') }, ctx);
    check(x1b.isError && /RGB colour use/.test(x1b.text) && !!(x1b.data as any)?.error?.next, 'X-1a refuses RGB content and says what to do');
    void PDFArray; void PDFDict;
    await call('close_document');
  }

  // ---------------------------------------------------------------- what the AI may read (#12)
  {
    await call('text_to_pdf', { text: Array.from({ length: 5 }, (_, i) => `Sayfa ${i + 1} gizli bilgi`).join('\f'), name: 'kapsam.pdf' });
    const n = ctx.ws.get().pageCount;
    if (n < 3) await call('insert_blank_pages', { after: 1, count: 3 });
    ctx.readScope = { pages: '1-2', images: false, maxPages: 2 };
    const gt = await callTool('get_text', {}, ctx);
    check(!gt.isError && !/p(age)?\s*3\b/i.test(gt.text.replace(/Sayfa [12]/g, '')), 'get_text without pages reads only the allowed pages');
    check((await callTool('render_page', { page: 1 }, ctx)).isError, 'page images can be turned off');
    check((await callTool('get_text_layout', { page: 3 }, ctx)).isError, 'a page outside the scope is refused');
    ctx.readScope = { maxPages: 1 };
    const big = await callTool('get_text', { pages: '1-2' }, ctx);
    check(big.isError && /at most 1/.test(big.text), 'too many pages in one call is refused');
    ctx.readScope = undefined;
    await call('close_document');
  }

  // ---------------------------------------------------------------- backup on overwrite (#3)
  await call('text_to_pdf', { text: 'ilk hali', name: 'yedek.pdf' });
  await call('save_pdf', { path: 'yedek.pdf', overwrite: true });
  await call('add_text', { text: 'ikinci', x: 50, y: 50 });
  const sv1 = await call('save_pdf');
  check(/yedek\.bak\.pdf/.test(sv1.text) && (await fs.stat(path.join(out, 'yedek.bak.pdf'))).size > 0, 'overwriting keeps <name>.bak.pdf');
  const firstBackup = await fs.readFile(path.join(out, 'yedek.bak.pdf'));
  await call('add_text', { text: 'üçüncü', x: 50, y: 80 });
  const sv2 = await call('save_pdf');
  check(!(sv2.data as any).backup && Buffer.compare(firstBackup, await fs.readFile(path.join(out, 'yedek.bak.pdf'))) === 0, 'the backup keeps the version before the first overwrite');
  await call('close_document');

  // ---------------------------------------------------------------- signatures
  await call('create_certificate', { name: 'Ayşe Yılmaz', email: 'ayse@example.com', organization: 'Test A.Ş.', country: 'TR', password: 'imza1234', path: 'ayse.p12' });
  await call('select_document', { doc: 'duzenle.pdf' });
  await call('sign_pdf', { certificatePath: 'ayse.p12', password: 'imza1234', reason: 'Onaylıyorum', location: 'İzmir', page: 1, x: 360, y: 720, width: 190, height: 60, imagePath: 'logo.png' });
  const v1 = await call('verify_signatures');
  check(/1 intact/.test(v1.text) && /Ayşe Yılmaz/.test(v1.text), 'signature verifies');
  const sig2 = await call('sign_pdf', { certificatePath: 'ayse.p12', password: 'imza1234', reason: 'İkinci onay' });
  check(!sig2.signaturesInvalidated, 'a second signature does not warn (incremental)');
  const v2 = await call('verify_signatures');
  check(/2 signature\(s\): 2 intact/.test(v2.text), 'second (incremental) signature keeps the first valid');
  await call('save_pdf', { path: 'imzali.pdf' });
  await call('sign_pdf', { certificatePath: 'ayse.p12', password: 'yanlis' }, true);
  const rs = await call('render_page', { page: 1, dpi: 60 });
  if (rs.images?.[0]) await fs.writeFile(path.join(out, 'signed.png'), rs.images[0].data);
  // time-stamps and long-term validation against a local mock time-stamp authority (no network)
  const tsa = mockTsa();
  ctx.http = tsa.http;
  await call('open_pdf', { path: 'duzenle-once.pdf', name: 'zaman.pdf' });
  const st = await call('sign_pdf', { certificatePath: 'ayse.p12', password: 'imza1234', reason: 'Zaman damgalı', timestamp: true, tsaUrl: 'http://tsa.invalid/' });
  check(/Time-stamped/.test(st.text), 'signature time-stamp from the TSA');
  const lt = await call('add_ltv', { timestamp: true, tsaUrl: 'http://tsa.invalid/' });
  check(/Validation data/.test(lt.text) && /certificate/.test(lt.text), 'LTV data embedded (DSS)');
  const ts2 = await call('timestamp_pdf', { tsaUrl: 'http://tsa.invalid/' });
  check(!lt.signaturesInvalidated && !ts2.signaturesInvalidated && !lt.warnings, 'time stamp and LTV keep signatures, no warning');
  const vt = await call('verify_signatures');
  check(/1 signature\(s\): 1 intact/.test(vt.text) && /2 document time-stamp\(s\), valid/.test(vt.text), 'signature + 2 document time-stamps all intact');
  check(tsa.calls() === 3, 'only the TSA was contacted (3 requests)');
  // the user's own time-stamp server with a login (#4)
  const seen: string[] = [];
  ctx.http = (u, b, ct) => { seen.push(u); return tsa.http(u, b, ct); };
  ctx.tsa = { url: 'http://kendi-tsa.invalid/ts', username: 'kurum', password: 'gizli şifre' };
  await call('timestamp_pdf');
  await call('timestamp_pdf', { tsaUrl: 'http://baska.invalid/', tsaUsername: 'a', tsaPassword: 'b' });
  await call('timestamp_pdf', { tsaUrl: 'http://baska.invalid/' });
  check(seen[0] === 'http://kurum:gizli%20%C5%9Fifre@kendi-tsa.invalid/ts' && seen[1] === 'http://a:b@baska.invalid/' && seen[2] === 'http://baska.invalid/', 'configured TSA and its login are used; another server never gets that login');
  const sc = pades.splitCredentials(seen[0]);
  check(sc.url === 'http://kendi-tsa.invalid/ts' && sc.auth === `Basic ${Buffer.from('kurum:gizli şifre').toString('base64')}`, 'URL credentials become a basic Authorization header');
  ctx.tsa = undefined;
  ctx.http = undefined;
  await call('select_document', { doc: 'duzenle.pdf' });
  const reopened = await call('open_pdf', { path: 'imzali.pdf', name: 'imzali-kopya.pdf' });
  check((reopened.data as any).signatures === 2 && /Digitally signed \(2 signatures\)/.test(reopened.text), 'open_pdf reports signatures');
  await call('close_document');
  await call('select_document', { doc: 'duzenle.pdf' });
  const broke = await call('add_text', { text: 'sonradan eklendi', x: 50, y: 50 });
  check(broke.signaturesInvalidated === 2 && /no longer valid/.test(broke.text), 'an edit that breaks signatures warns');
  const again = await call('add_text', { text: 'bir daha', x: 50, y: 70 });
  check(!again.signaturesInvalidated, 'only the first breaking edit warns');
  await call('undo');
  const v3 = await call('verify_signatures');
  check(/not valid|broken|changed after/i.test(v3.text), 'editing after signing is detected');

  // ---------------------------------------------------------------- native hashing, truncated files, undo memory
  {
    const blob = new Uint8Array(3 * 1024 * 1024 + 17).map((_, i) => (i * 2654435761) >>> 24);
    const parts = [blob.subarray(0, 1000), blob.subarray(5000)];
    const oids = [pades.OID.sha1, pades.OID.sha256, pades.OID.sha384, pades.OID.sha512];
    const native = await Promise.all(oids.map((o) => pades.digestBytes(o, parts)));
    const nativeStr = oids.map((o) => pades.digest(o, pades.latin1(blob.subarray(0, 4096))));
    pades.setNativeHashing(false);
    const forgeHash = await Promise.all(oids.map((o) => pades.digestBytes(o, parts)));
    const forgeStr = oids.map((o) => pades.digest(o, pades.latin1(blob.subarray(0, 4096))));
    check(native.every((h, i) => h === forgeHash[i] && h.length >= 20) && nativeStr.every((h, i) => h === forgeStr[i]), 'native hashing gives the same digests as node-forge (SHA-1/256/384/512)');
    // the same SignedData, byte for byte, from a native digest and from forge over the content
    const cert = forge.pki.createCertificate();
    const keys = forge.pki.rsa.generateKeyPair({ bits: 1024 });
    cert.publicKey = keys.publicKey; cert.serialNumber = '01';
    cert.validity.notBefore = new Date(Date.now() - 86400e3); cert.validity.notAfter = new Date(Date.now() + 86400e3);
    cert.setSubject([{ name: 'commonName', value: 'Hash' }]); cert.setIssuer([{ name: 'commonName', value: 'Hash' }]);
    cert.sign(keys.privateKey, forge.md.sha256.create());
    const sdForge = pades.buildSignedData({ key: keys.privateKey, cert, content: pades.latin1(blob.subarray(0, 1000)) + pades.latin1(blob.subarray(5000)), pades: true });
    pades.setNativeHashing(true);
    const sdNative = pades.buildSignedData({ key: keys.privateKey, cert, contentDigest: await pades.digestBytes(pades.OID.sha256, parts), pades: true });
    check(sdForge.der === sdNative.der, 'signature output is identical with native hashing');
    // signed with node-forge hashing, verified with native hashing, and the other way round
    await call('open_pdf', { path: 'duzenle-once.pdf', name: 'hash-forge.pdf' });
    pades.setNativeHashing(false);
    await call('sign_pdf', { certificatePath: 'ayse.p12', password: 'imza1234' });
    pades.setNativeHashing(true);
    check(/1 intact/.test((await call('verify_signatures')).text), 'a forge-hashed signature verifies with native hashing');
    await call('open_pdf', { path: 'duzenle-once.pdf', name: 'hash-native.pdf' });
    await call('sign_pdf', { certificatePath: 'ayse.p12', password: 'imza1234' });
    pades.setNativeHashing(false);
    const vfn = await call('verify_signatures');
    pades.setNativeHashing(true);
    check(/1 intact/.test(vfn.text), 'a natively hashed signature verifies with node-forge hashing');
    await call('close_document', { doc: 'hash-forge.pdf' });
    await call('close_document', { doc: 'hash-native.pdf' });

    // a file cut at 70 %: pdf-lib opens it with pages missing, so open_pdf must warn (#bench)
    await call('text_to_pdf', { name: 'uzun.pdf', text: Array.from({ length: 50 }, (_, i) => `# Sayfa ${i + 1}\n\n${'Uzun belge metni. '.repeat(80)}`).join('\n\n<<<pagebreak>>>\n') });
    await call('save_pdf', { path: 'uzun.pdf' });
    const whole = await fs.readFile(path.join(out, 'uzun.pdf'));
    const intact = await call('open_pdf', { path: 'uzun.pdf', name: 'uzun-tam.pdf' });
    check(!intact.warnings && !(intact.data as any).damaged, 'an intact file opens without a damage warning');
    await fs.writeFile(path.join(out, 'kesik.pdf'), whole.subarray(0, Math.floor(whole.length * 0.7)));
    const cut = await call('open_pdf', { path: 'kesik.pdf' });
    const cd = cut.data as any;
    check(!cut.isError && /damaged or truncated/.test(cut.text) && /repair with path "kesik\.pdf"/.test(cd.next) && cut.warnings?.length === 1 && !!cd.next && /Next:/.test(cut.text) && (cd.damaged.pdfjsError !== undefined || cd.damaged.pdfjsPages !== cd.pages), `a truncated file opens with a warning and a next step (${cd.pages} pages, pdf.js: ${cd.damaged?.pdfjsError ?? cd.damaged?.pdfjsPages})`);
    const fixed = await call('repair', { path: 'kesik.pdf', name: 'kesik-onarim.pdf' });
    check(!fixed.isError && ((fixed.data as any)?.pages ?? 0) >= 1, 'the suggested repair step works on the truncated file');
    await call('close_document', { doc: 'kesik-onarim.pdf' });
    // a missing %%EOF alone loses nothing: both libraries agree, so no warning
    await fs.writeFile(path.join(out, 'eofsuz.pdf'), whole.subarray(0, whole.lastIndexOf('%%EOF')));
    const noeof = await call('open_pdf', { path: 'eofsuz.pdf' });
    check(!noeof.warnings && (noeof.data as any).pages === 50, 'a file without %%EOF but with all pages opens without a warning');
    for (const n of ['kesik.pdf', 'eofsuz.pdf', 'uzun-tam.pdf']) await call('close_document', { doc: n });

    // undo history is capped by bytes: oldest steps go first, and the result says so
    await call('select_document', { doc: 'uzun.pdf' });
    const doc = ctx.ws.get();
    const savedCap = ctx.ws.maxHistoryBytes;
    ctx.ws.maxHistoryBytes = Math.floor(doc.bytes.byteLength * 2.5);
    let trimmedMsg = '';
    for (let i = 0; i < 5; i++) {
      const r = await call('rotate_pages', { pages: '1', angle: 90 });
      if (/oldest step/.test(r.text)) trimmedMsg = r.text;
    }
    const held = doc.history.reduce((n, h) => n + h.bytes.byteLength, 0);
    check(doc.history.length >= 1 && doc.history.length < 5 && held <= ctx.ws.maxHistoryBytes, `undo history capped by size (${doc.history.length} steps, ${held} bytes)`);
    check(/Undo history of "uzun\.pdf" was shortened/.test(trimmedMsg), 'the result says when undo steps were dropped for size');
    ctx.ws.maxHistoryBytes = 1;
    await call('rotate_pages', { pages: '1', angle: 90 });
    check(doc.history.length === 1, 'the most recent undo step is always kept');
    ctx.ws.maxHistoryBytes = savedCap;
    await call('close_document', { doc: 'uzun.pdf' });
    await call('select_document', { doc: 'duzenle.pdf' });
  }

  // ---------------------------------------------------------------- PDF/A & accessibility
  await call('create_pdf', { name: 'arsiv.pdf' });
  await call('add_text', { text: 'Helvetica text', x: 72, y: 72 });
  await call('add_text', { text: 'Times text', x: 72, y: 100, font: { family: 'Times', bold: true } });
  await call('add_text', { text: 'Courier text', x: 72, y: 130, font: { family: 'Courier' } });
  await call('add_note', { page: 1, x: 300, y: 72, text: 'not' });
  const pre = await call('check_pdfa');
  check(/problem|NOT compliant/.test(pre.text) && /embedded/i.test(pre.text), 'check_pdfa finds non-embedded fonts');
  const conv = await call('convert_to_pdfa', { level: '2b' });
  check(/no remaining problems|✓ COMPLIANT/.test(conv.text) && !/NOT compliant/.test(conv.text), 'converted file passes the PDF/A check');
  const post = await call('check_pdfa');
  check(/✓ (no problems|COMPLIANT)/.test(post.text) && /PDF\/A-2b/i.test(post.text), 'PDF/A-2b claimed and clean');
  check(/Times text/.test((await call('get_text')).text), 'text still extractable after PDF/A');
  const ra = await call('render_page', { page: 1, dpi: 60, region: { x: 50, y: 50, width: 300, height: 100 } });
  if (ra.images?.[0]) await fs.writeFile(path.join(out, 'pdfa.png'), ra.images[0].data);
  await call('save_pdf', { path: 'arsiv-pdfa.pdf' });
  const acc = await call('check_accessibility');
  check(/score/.test(acc.text) && /language/.test(acc.text), 'accessibility check reports missing language');
  await call('improve_accessibility', { lang: 'tr-TR', title: 'Arşiv' });
  const acc2 = await call('check_accessibility');
  check(!/no document language/.test(acc2.text), 'language fixed');
  await call('text_to_pdf', { name: 'etiketsiz.pdf', text: `# Erişilebilirlik\n\nBu belge etiketsiz olarak oluşturuldu.\n\n## Liste\n\n- Birinci madde\n- İkinci madde\n\n| Ad | Puan |\n|---|---|\n| Ayşe | 90 |\n| Mehmet | 85 |` });
  await call('add_image', { path: 'logo.png', page: 1, x: 400, y: 100, width: 60, height: 60 });
  const atg = await call('auto_tag', { lang: 'tr-TR', title: 'Erişilebilirlik testi' });
  check(/Tagged 1 page/.test(atg.text) && /H1/.test(atg.text) && /Table/.test(atg.text) && /Figure/.test(atg.text), 'auto_tag builds headings, lists, tables and figures');
  const lf = await call('set_alt_text');
  check(/#0/.test(lf.text), 'figures listed');
  const sa = await call('set_alt_text', { items: [{ index: 0, alt: 'Kırmızı-beyaz logo' }] });
  check(/Set alternate text for 1/.test(sa.text), 'alternate text set');
  const ua = await call('check_accessibility');
  check(!/not tagged|no structure/i.test(ua.text), 'tagged document passes the structure check');

  // ---------------------------------------------------------------- images & QR
  await call('select_document', { doc: 'rapor-annotated.pdf' });
  const ei = await call('extract_embedded_images', { outputDir: 'gomulu' });
  check(/image\(s\) saved/.test(ei.text) && ((ei.data as any)?.files?.length ?? 0) >= 1, 'embedded images extracted');
  await call('add_qr_code', { text: 'https://example.com/ustapdf', x: 300, y: 470, size: 90 });
  const rq = await call('render_page', { page: 1, dpi: 72 });
  if (rq.images?.[0]) await fs.writeFile(path.join(out, 'qr.png'), rq.images[0].data);

  await call('add_text', { pages: '99', text: 'x' }, true);
  await call('rotate_pages', { angle: 45 }, true);
  await call('nonexistent_tool', {}, true);

  if (process.env.USTAPDF_TEST_OCR) {
    await call('open_pdf', { path: 'korumali.pdf', password: 'gizli123', name: 'ocr.pdf' });
    await call('compress_as_images', { pages: '1', dpi: 150 });
    const o = await call('ocr', { pages: '1' });
    console.log(o.text);
    const s2 = await call('search_text', { query: 'Rapor' });
    check(((s2.data as any)?.count ?? 0) > 0, 'OCR text is searchable');
    await terminateOcr();
  }
  await call('close_document', { doc: 'bos-sayfa.pdf' });

  // ---------------------------------------------------------------- command line (ustapdf)
  const { execFile } = await import('node:child_process');
  const cliPath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '../src/ustapdf.ts');
  const cli = (args: string[]) => new Promise<{ code: number; out: string; err: string }>((resolve) => {
    execFile(process.execPath, ['--import', import.meta.resolve('tsx'), cliPath, ...args], { cwd: out, env: { ...process.env } }, (e, stdout, stderr) => resolve({ code: e ? (e as any).code ?? 1 : 0, out: stdout, err: stderr }));
  });
  await fs.mkdir(path.join(out, 'cli-in'), { recursive: true });
  const c1 = await cli(['text_to_pdf', '--text', 'Komut satırı 2026', '-o', 'cli-in/k1.pdf']);
  check(c1.code === 0 && (await fs.stat(path.join(out, 'cli-in/k1.pdf'))).size > 500, 'cli: a tool that makes a document writes it with -o');
  const c2 = await cli(['tool', 'rotate_pages', 'cli-in/k1.pdf', '--pages', '1', '--angle', '-90', '-o', 'cli-in/k2.pdf']);
  check(c2.code === 0 && /rot 270/.test((await cli(['get_info', 'cli-in/k2.pdf'])).out), 'cli: tool on a file, text and negative number arguments');
  check((await cli(['rotate_pages', 'cli-in/k1.pdf', '--angle', '90'])).code === 1, 'cli: a changed document without -o is an error, nothing written');
  const c3 = await cli(['run', 'Taslak hazırla', 'cli-in/*.pdf', '--param', 'etiket=CLI', '-o', 'cli-out']);
  check(c3.code === 0 && (await fs.readdir(path.join(out, 'cli-out'))).length === 2, 'cli: run a saved workflow on a pattern');
  check((await cli(['run', 'Yok', 'cli-in'])).code === 1, 'cli: unknown workflow exits 1');
  const c4 = await cli(['workflows', 'export']);
  check(c4.code === 0 && JSON.parse(c4.out).workflows.length >= 1, 'cli: workflows export');
  check(/--angle/.test((await cli(['help', 'rotate_pages'])).out) && /batch_process/.test((await cli(['tools'])).out), 'cli: help and tools');

  // a printed table of contents: page numbers right-aligned, printed page n = PDF page n + 1 (a cover page before)
  await call('create_pdf', { pages: 6, name: 'icindekiler.pdf' });
  const chapters = ['Giriş ve Amaç', 'Yöntem ve Malzemeler', 'Bulgular ve Tartışma', 'Sonuç ve Öneriler'];
  for (const [i, c] of chapters.entries()) {
    await call('add_text', { pages: '2', text: `${i + 1}  ${c} .................`, x: 72, y: 120 + i * 30, size: 13 });
    await call('add_text', { pages: '2', text: String(i + 2), x: 480, y: 120 + i * 30, size: 13 });
    await call('add_text', { pages: String(i + 3), text: `${i + 1}  ${c}`, x: 72, y: 90, size: 20 });
  }
  const plan = await call('link_toc', { dryRun: true });
  check(/4 contents line\(s\) on page\(s\) 2; 4 matched \(PDF page = printed \+ 1/.test(plan.text), 'link_toc finds the contents and the page offset');
  await call('link_toc', {});
  const tocLinks = ((await call('list_annotations', { pages: '2' })).data as any).annotations.filter((x: any) => x.type === 'Link');
  check(tocLinks.length === 4, 'link_toc adds a link on each contents line');
  check(/Nothing to link/.test((await call('link_toc', {})).text), 'link_toc leaves lines that already have a link');

  // Acrobat's built-in field options: format, keystroke, range, calculations (no script is run)
  await fs.writeFile(path.join(out, 'acrobat-form.pdf'), await acrobatForm());
  await call('open_pdf', { path: 'acrobat-form.pdf' });
  const rules = await call('list_form_fields');
  check(/"line1".*\[number, 2 decimal\(s\), €; = qty1\*price1\]/.test(rules.text) && /"subtotal".*= SUM\(line1, line2\)/.test(rules.text) && /"note".*custom script/.test(rules.text), 'list_form_fields describes formats and calculations');
  const af = await call('fill_form', { values: { qty1: '3', price1: '1.234,5', qty2: 2, price2: '10.25', discount: '5%', date: '7.3.2026', time: '9:05 pm', phone: '(555) 123 45 67', code: 'TR-2026' } });
  check(/Calculated: line1, line2, subtotal, vat, total/.test(af.text), 'calculations run in the calculation order');
  const fv = Object.fromEntries(((await call('list_form_fields')).data as any).fields.map((f: any) => [f.name, f]));
  check(fv.price1.value === '1234.5' && fv.price1.display === '1.234,50 €', 'number stored plain, shown formatted');
  check(fv.subtotal.value === '3724' && fv.vat.value === '558.6' && fv.total.display === '4.282,60 TL', 'SUM and simplified field notation');
  check(fv.discount.value === '0.05' && fv.date.value === '07.03.2026' && fv.time.value === '21:05' && fv.phone.display === '(555) 123-4567', 'percent, date, time and phone formats');
  check(fv.balance.display === '($4,182.60)', 'negative number in parentheses');
  await call('fill_form', { values: { short: '123456', broken: 'x' } });
  const sv = Object.fromEntries(((await call('list_form_fields')).data as any).fields.map((f: any) => [f.name, f]));
  check(sv.short.value === '123456' && sv.broken.value === 'x', 'too long to format: plain value kept; a malformed action does not stop filling');
  await call('render_page', { page: 1 });
  const bad = await call('fill_form', { values: { qty1: '150', date: '31.02.2026', code: 'T1-20' } }, true);
  check(/must be greater than or equal to 0 and less than or equal to 100/.test(bad.text) && /Invalid date/.test(bad.text) && /AA-9999/.test(bad.text), 'range, date and mask rejected');
  await call('close_document', {});

  // a flat (printed-style) form: find its boxes, check boxes and blanks and make them fields named after their labels
  await fs.writeFile(path.join(out, 'flat-form.pdf'), await flatForm());
  await call('open_pdf', { path: 'flat-form.pdf' });
  const fdPlan = await call('detect_form_fields', { dryRun: true, ocr: false });
  const pf = Object.fromEntries(((fdPlan.data as any).fields as any[]).map((f) => [f.name, f]));
  check(['Ad Soyad', 'Telefon', 'E-posta', 'Urun 1', 'Adet 2', 'Tarih', 'Adres', 'Notlar'].every((n) => pf[n]?.type === 'text'), 'detect_form_fields names cells, columns, "Label:" gaps and dotted blanks after their labels');
  check(pf.Onayliyorum?.type === 'checkbox' && pf['Kabul etmiyorum']?.type === 'checkbox' && pf.Imza?.type === 'signature' && pf.Notlar?.multiline === true, 'check boxes, signature line and a big box with its label inside');
  check(Object.keys(pf).length === 13 && Math.abs(pf['Ad Soyad'].x - 171.4) < 2 && Math.abs(pf['Ad Soyad'].width - 371) < 3, 'one field per box, inside the drawn box');
  await call('detect_form_fields', { ocr: false });
  await call('fill_form', { values: { 'Ad Soyad': 'Ayşe Yılmaz', Onayliyorum: true, 'Adet 1': '3' } });
  const fdv = Object.fromEntries(((await call('list_form_fields')).data as any).fields.map((f: any) => [f.name, f]));
  check(fdv['Ad Soyad'].value === 'Ayşe Yılmaz' && fdv.Onayliyorum.value === true && fdv['Adet 1'].value === '3', 'detected fields can be filled by name');
  check(/No empty boxes/.test((await call('detect_form_fields', { dryRun: true, ocr: false })).text), 'boxes that already have a field are skipped');
  await call('close_document', {});
  // check boxes that are not four plain lines: rounded corners, box characters; letters shaped like them are not boxes
  {
    await call('create_pdf', { pages: 1, name: 'yuvarlak-kutular.pdf' });
    const labels = ['Gündem', 'Davet yazısı', 'Vekâletname', 'Tutanak', 'Hazirun cetveli', 'İç yönerge'];
    await call('add_shapes', { pages: '1', shapes: labels.map((_, i) => ({ type: 'rectangle', x: 89, y: 100 + i * 13.92, width: 8.8, height: 8.8, radius: 2, stroke: 'black', strokeWidth: 1 })) });
    for (const [i, text] of labels.entries()) await call('add_text', { x: 107, y: 98 + i * 13.92, text, size: 10 });
    // (the test font has no □: its text is there unseen, the character is drawn)
    await call('add_text', { x: 70, y: 300, text: '□ Okudum, kabul ediyorum', size: 11, opacity: 0 });
    await call('add_shapes', { pages: '1', shapes: [{ type: 'rectangle', x: 71, y: 304, width: 5, height: 5, stroke: 'black', strokeWidth: 0.6 }] });
    await call('add_text', { x: 70, y: 340, text: 'O D 0 Q C G ODTÜ DOKU', size: 14 });
    const sq = ((await call('detect_form_fields', { dryRun: true, ocr: false })).data as any).fields as any[];
    check(sq.length === 7 && sq.every((f) => f.type === 'checkbox') && labels.every((l) => sq.some((f) => f.name === l)) && sq[6].name === 'Okudum, kabul ediyorum', `rounded check boxes and box characters are found, letters are not: ${sq.map((f) => f.name).join(', ')}`);
    check(labels.every((_, i) => Math.abs(sq[i].x + sq[i].width / 2 - 93.4) < 0.5 && Math.abs(sq[i].y + sq[i].height / 2 - (104.4 + i * 13.92)) < 0.5), 'each field is centred in its printed box');
    await call('close_document', {});
  }

  // redaction covers the whole text it was asked to remove, and nothing beside it. The text is blue, so any
  // blue left where the secret was is a leak, and blue lost beside it is damage.
  {
    const blue = async (r: { x: number; y: number; width: number; height: number }, black = false) => {
      const px = await ctx.engine!.renderPixels!(ctx.ws.get().bytes, 1, { dpi: 150 });
      let n = 0;
      for (let y = Math.max(0, Math.floor(r.y * px.scale)); y < Math.min(px.height, Math.ceil((r.y + r.height) * px.scale)); y++)
        for (let x = Math.max(0, Math.floor(r.x * px.scale)); x < Math.min(px.width, Math.ceil((r.x + r.width) * px.scale)); x++) {
          const i = (y * px.width + x) * 4;
          if (black ? px.data[i] < 50 && px.data[i + 1] < 50 && px.data[i + 2] < 50 : px.data[i + 2] > 140 && px.data[i] < 110 && px.data[i + 1] < 110) n++;
        }
      return n;
    };
    await call('create_pdf', { pages: 1, name: 'karart.pdf' });
    await call('add_text', { text: 'Hesap no: iiii llll 12345678901 son', x: 60, y: 90, size: 12, color: 'blue', font: { family: 'Courier' } });
    await call('add_text', { text: 'WWWW MMMM 12345678901 iiii llll', x: 60, y: 150, size: 14, color: 'blue', font: { family: 'Times', bold: true } });
    await call('add_text', { text: 'gypsy 12345678901 jumpy', x: 60, y: 240, size: 36, color: 'blue' });
    await call('add_text', { text: 'Şifre: gypsy.q@jpg.com ğüş', x: 60, y: 330, size: 24, color: 'blue' });
    const hits = [...((await call('search_text', { query: '12345678901' })).data as any).hits, ...((await call('search_text', { query: 'gypsy.q@jpg.com' })).data as any).hits];
    check(hits.length === 4 && hits.every((h: any) => h.exact), 'search measures every match from the glyphs of the page');
    const bands = hits.map((h: any) => { const r = h.rects[0]; return { secret: { x: r.x, y: r.y - r.height * 0.5, width: r.width, height: r.height * 2 }, left: { x: 0, y: r.y - r.height * 0.5, width: r.x - 3, height: r.height * 2 }, right: { x: r.x + r.width + 3, y: r.y - r.height * 0.5, width: 600, height: r.height * 2 } }; });
    const before = [];
    for (const b of bands) before.push({ secret: await blue(b.secret), left: await blue(b.left), right: await blue(b.right) });
    check(before.every((b) => b.secret > 50 && b.left > 50 && b.right > 20), 'the test page has text where it expects it');
    const rd = await call('redact', { query: '12345678901|gypsy\\.q@jpg\\.com', regex: true });
    let leak = 0, damage = 0;
    for (const [k, b] of bands.entries()) {
      leak += await blue(b.secret);
      // the page is an image afterwards, so the count of blue pixels moves a little; a covered letter moves it a lot
      // the black of the redaction must not reach into the text beside it
      damage += await blue(b.left, true) + await blue(b.right, true);
    }
    check(leak === 0, `redaction leaves nothing of the text visible (Courier, Times, large Helvetica with descenders, Noto Sans): ${leak} pixel(s) left`);
    check(damage === 0, `redaction does not paint over the text beside the match: ${damage} pixel(s)`);
    check((rd.data as any).redacted === 4 && (rd.data as any).wholeRuns === 0, 'redact reports how many areas it removed');
    await call('close_document', {});

    // Redaction takes the text out of the page and leaves the rest of the page as it is. Where anything else
    // lies in the area the page becomes a picture. Either way nothing of the secret is left in the saved file.
    {
      const { PDFDocument, StandardFonts, rgb, degrees, PDFRawStream, decodePDFRawStream, pushGraphicsState, popGraphicsState, setTextRenderingMode, TextRenderingMode } = await import('@cantoo/pdf-lib');
      const { glyphs } = await import('@ustapdf/core');
      const SECRET = 'GIZLI-48213';
      const base = (p: any, f: any) => {
        p.drawText('Sayin yetkili, basvurunuz alinmistir.', { x: 60, y: 760, size: 12, font: f });
        p.drawText(`Dosya numarasi ${SECRET} olarak kaydedildi.`, { x: 60, y: 700, size: 12, font: f });
        p.drawText('Bilgilerinize sunariz.', { x: 60, y: 640, size: 12, font: f });
      };
      type Draw = (d: any, p: any, f: any) => Promise<void> | void;
      const cases: [string, boolean, Draw, number?][] = [
        ['text only', true, (_d, p, f) => base(p, f)],
        ['a page background', true, (_d, p, f) => { p.drawRectangle({ x: 0, y: 0, width: 595, height: 842, color: rgb(1, 1, 0.9) }); base(p, f); }],
        ['a line elsewhere on the page', true, (_d, p, f) => { base(p, f); p.drawLine({ start: { x: 60, y: 600 }, end: { x: 400, y: 600 }, thickness: 0.5 }); }],
        ['invisible text in the area', true, (_d, p, f) => { base(p, f); p.pushOperators(pushGraphicsState(), setTextRenderingMode(TextRenderingMode.Invisible)); p.drawText(`${SECRET} ${SECRET}`, { x: 150, y: 700, size: 12, font: f }); p.pushOperators(popGraphicsState()); }],
        ['text covered in white and written again', true, (_d, p, f) => { base(p, f); p.drawRectangle({ x: 50, y: 690, width: 400, height: 30, color: rgb(1, 1, 1) }); p.drawText(`Dosya numarasi ${SECRET} olarak`, { x: 60, y: 700, size: 12, font: f }); }],
        ['a turned page', true, (_d, p, f) => base(p, f), 90],
        ['a picture under the text', false, async (d, p, f) => { p.drawImage(await d.embedPng(png), { x: 50, y: 690, width: 400, height: 30 }); base(p, f); }],
        ['an underline', false, (_d, p, f) => { base(p, f); p.drawLine({ start: { x: 60, y: 698 }, end: { x: 400, y: 698 }, thickness: 0.5 }); }],
        ['text inside a placed page', false, async (d, p, f) => { const o = await PDFDocument.create(); const of = await o.embedFont(StandardFonts.Helvetica); o.addPage([300, 40]).drawText(`Ek: ${SECRET}`, { x: 5, y: 15, size: 12, font: of }); const [e] = await d.embedPdf(await o.save()); p.drawText('Sayin yetkili', { x: 60, y: 760, size: 12, font: f }); p.drawPage(e, { x: 60, y: 690 }); }],
      ];
      const wrong: string[] = [];
      for (const [name, stays, draw, rot] of cases) {
        const doc = await PDFDocument.create();
        const font = await doc.embedFont(StandardFonts.Helvetica);
        const page = doc.addPage([595, 842]);
        if (rot) page.setRotation(degrees(rot));
        await draw(doc, page, font);
        const nd = await ctx.ws.add(await doc.save(), 'redact-case.pdf', { origin: 'test' });
        const where = (await callTool('search_text', { doc: nd.id, query: SECRET }, ctx)).data as any;
        const r = await callTool('redact', { doc: nd.id, query: SECRET }, ctx);
        const bytes = ctx.ws.get(nd.id).bytes;
        const saved = await PDFDocument.load(bytes);
        // the secret anywhere in the file: as text, as hex, or as the letters a page draws
        let left = Buffer.from(bytes).includes(SECRET) ? ' file' : '';
        for (const [, o] of saved.context.enumerateIndirectObjects()) if (o instanceof PDFRawStream) {
          let t = ''; try { t = Buffer.from(decodePDFRawStream(o).decode()).toString('latin1'); } catch { continue; }
          if (t.includes(SECRET) || t.toLowerCase().includes(Buffer.from(SECRET, 'latin1').toString('hex'))) left += ' stream';
        }
        if (/GIZLI|48213/.test(glyphs.pageGlyphs(saved, saved.getPage(0)).glyphs.map((g) => String.fromCharCode(g.code)).join(''))) left += ' letters';
        const text = (await callTool('get_text', { doc: nd.id }, ctx)).text;
        if (text.includes('48213')) left += ' text';
        const pictures = ((r.data as any)?.pictures ?? []) as { page: number }[];
        // the area is black in the picture of the page
        const rc = where?.matches?.[0]?.rects?.[0] ?? where?.hits?.[0]?.rects?.[0];
        let black = !!rc;
        if (rc) {
          const px = await ctx.engine!.renderPixels!(bytes, 1, { dpi: 72 });
          const i = (Math.round((rc.y + rc.height / 2) * px.scale) * px.width + Math.round((rc.x + rc.width / 2) * px.scale)) * 4;
          black = px.data[i] + px.data[i + 1] + px.data[i + 2] < 60;
        }
        if (r.isError || left || !black || (pictures.length === 0) !== stays || (stays && !/Bilgilerinize sunariz/.test(text))) wrong.push(`${name}:${r.isError ? ' error' : ''}${left}${black ? '' : ' not black'}${(pictures.length === 0) !== stays ? (stays ? ' became a picture' : ' stayed text') : ''}`);
        await callTool('close_document', { doc: nd.id }, ctx);
      }
      check(wrong.length === 0, `redaction removes the secret from the file, keeps the rest of the page as text where only text lies in the area (6 cases) and makes the page a picture where something else does (3 cases)${wrong.length ? `: ${wrong.join('; ')}` : ''}`);
    }

    // more matches than a search shows: redaction takes them all, search says it stopped
    await call('text_to_pdf', { name: 'cok.pdf', text: Array.from({ length: 60 }, () => Array.from({ length: 10 }, () => 'GIZLI').join(' ')).join('\n') });
    const many = await call('search_text', { query: 'GIZLI' });
    check((many.data as any).count === 500 && (many.data as any).truncated === true && /Stopped at 500/.test(many.text), 'search_text says when it stopped before the last match');
    const all = await call('redact', { query: 'GIZLI', preview: true });
    check(((all.data as any).areas as any[]).length === 600, 'redact takes every match, not the first 500');
    await call('close_document', {});

    // personal data: the same text inside a longer hit elsewhere; numbers one under the other; two on one line
    await call('text_to_pdf', { name: 'kisisel.pdf', text: 'mehmetali@firma.com\n\nali@firma.com\n\n0532 123 45 67\n0533 765 43 21\n\nTel: 0534 111 22 33 0535 444 55 66' });
    const fs2 = ((await call('find_sensitive_data', { kinds: ['email', 'phone'] })).data as any).hits.map((h: any) => h.text);
    check(fs2.includes('mehmetali@firma.com') && fs2.includes('ali@firma.com'), 'an address that also occurs inside a longer one elsewhere is still found');
    check(['0532 123 45 67', '0533 765 43 21', '0534 111 22 33', '0535 444 55 66'].every((p) => fs2.includes(p)), `phone numbers under and beside each other are each found: ${fs2.join(' | ')}`);
    await call('close_document', {});

    // secure replacement in rotated text: the old text goes, and the result says the new text was not written there
    await call('create_pdf', { pages: 1, name: 'donuk.pdf' });
    await call('add_text', { text: 'Kod 4471 yatay', x: 60, y: 100, size: 14 });
    await call('add_text', { text: 'Kod 4471 dikey', x: 400, y: 500, size: 14, rotate: 90 });
    const rot = await call('replace_text', { find: '4471', replace: '0000', secure: true });
    check(!rot.isError && (rot.data as any).effects.rotated === 1 && /rotated text: the old text was removed/.test(rot.text), 'secure replacement removes a rotated match too and says the new text is missing there');
    await call('close_document', {});

    // a match over two lines: only its own characters are removed
    await call('text_to_pdf', { name: 'iki-satir.pdf', text: 'Dear customer please contact Jane\nDoe about the invoice today' });
    const two = await call('replace_text', { find: 'Jane Doe', replace: 'Ann Roe' });
    const twoText = (await call('get_text', {})).text;
    check(!two.isError && /Dear customer please contact/.test(twoText) && !/Jane/.test(twoText) && !/\bDoe\b/.test(twoText) && /about the invoice today/.test(twoText), `a match over two lines removes its own words only: ${twoText.replace(/\s+/g, ' ').slice(0, 120)}`);
    await call('close_document', {});
  }

  // what is drawn is measured against the page, not against a fixed darkness
  {
    // pale grey boxes are boxes
    await call('create_pdf', { pages: 1, name: 'soluk-form.pdf' });
    await call('add_text', { text: 'Ad', x: 60, y: 110, size: 11 });
    await call('add_text', { text: 'Soyad', x: 60, y: 160, size: 11 });
    await call('add_shapes', { pages: '1', shapes: [100, 150, 200].map((y) => ({ type: 'rectangle', x: 120, y: y - 12, width: 220, height: 24, stroke: '#bfbfbf', strokeWidth: 0.8 })) });
    const pale = await call('detect_form_fields', { dryRun: true, ocr: false });
    check(((pale.data as any)?.fields?.length ?? 0) >= 3, `boxes with pale grey borders are found: ${pale.text.split('\n')[0]}`);
    // a failed recognition is an error, not "no labels"
    await call('close_document', {});
    await call('create_pdf', { pages: 1, name: 'yazisiz-form.pdf' });
    await call('add_shapes', { pages: '1', shapes: [100, 150].map((y) => ({ type: 'rectangle', x: 120, y: y - 12, width: 220, height: 24, stroke: 'black', strokeWidth: 0.8 })) });
    const realOcr = ctx.engine!.ocr;
    ctx.engine!.ocr = async () => { throw new Error('language data not available'); };
    const failed = await call('detect_form_fields', { dryRun: true, ocr: true }, true);
    ctx.engine!.ocr = realOcr;
    check(!!failed.isError && /text recognition failed/.test(failed.text) && /ocr=false/.test(failed.text), 'a failed text recognition is reported, not hidden');
    await call('close_document', {});
    // a page with only a small signature is not blank; an empty page is
    await call('create_pdf', { pages: 3, name: 'imzali.pdf' });
    await call('add_shapes', { pages: '2', shapes: [{ type: 'line', x1: 380, y1: 700, x2: 440, y2: 690, stroke: '#1a237e', strokeWidth: 1 }] });
    const bl = await call('remove_blank_pages', { dryRun: true });
    check(/\b1\b/.test(bl.text) && /\b3\b/.test(bl.text) && !((bl.data as any)?.blank ?? []).some((b: any) => b.page === 2), `a page with only a small signature stroke is not blank: ${bl.text.split('\n')[0]}`);
    await call('close_document', {});
  }

  // PDF → PowerPoint: a text is either a text box or still in the picture, never in neither
  {
    await call('create_pdf', { pages: 1, name: 'soluk.pdf' });
    await call('add_text', { text: 'Koyu yazi', x: 60, y: 80, size: 20, color: '#000000' });
    await call('add_text', { text: 'Soluk filigran', x: 60, y: 140, size: 20, color: '#f0f0f0' });
    await call('add_text', { text: 'Yari saydam', x: 60, y: 200, size: 20, color: '#0000ff', opacity: 0.3 });
    await call('add_text', { text: 'Egik yazi', x: 300, y: 400, size: 20, color: '#cc0000', rotate: 90 });
    const fx = await call('export_document', { format: 'pptx', path: 'soluk.pptx' });
    const sl = new TextDecoder().decode(binary.unzip(new Uint8Array(await fs.readFile(path.join(out, 'soluk.pptx')))).get('ppt/slides/slide1.xml'));
    const shape = (t: string) => sl.split('<p:sp>').find((x) => x.includes(`<a:t>${t}</a:t>`)) ?? '';
    check(/4 editable text box/.test(fx.text) && /srgbClr val="F0F0F0"/.test(shape('Soluk filigran')), `very pale text is a text box with its own colour: ${fx.text.split('\n')[0]}`);
    check(/<a:alpha val="30000"\/>/.test(shape('Yari saydam')) && /srgbClr val="0000FF"/.test(shape('Yari saydam')), 'half-transparent text keeps its colour and its transparency');
    check(/<a:xfrm rot="16200000">/.test(shape('Egik yazi')) && !/rot=/.test(shape('Koyu yazi')), 'rotated text is a rotated text box');
    // the box of a line stands on its baseline (y = 80 + ascent): bottom = baseline + descent of the font it is mapped to
    const off = /<a:off x="\d+" y="(\d+)"\/><a:ext cx="\d+" cy="(\d+)"/.exec(shape('Koyu yazi'));
    const baseY = (await call('get_text_layout', { page: 1 })).text.match(/y=([\d.]+) w=[\d.]+ h=([\d.]+) size=20\] Koyu/);
    const bottom = off ? (Number(off[1]) + Number(off[2])) / 12700 : 0;
    check(!!off && !!baseY && bottom > Number(baseY[1]) + 14 && bottom < Number(baseY[1]) + 24, `the text box stands on the baseline of the text (bottom ${bottom.toFixed(1)})`);
    await call('close_document', {});
  }

  // Excel: a cell is a number only when a number cell says the same thing
  {
    const rep: { asText?: string[] } = {};
    const sheet = (rows: string[][], r = rep) => new TextDecoder().decode(binary.unzip(structure.toXlsx([{ name: 'T', rows }], r)).get('xl/worksheets/sheet1.xml'));
    const ids = sheet([['Ad', 'Telefon', 'Sicil', 'IBAN no', 'Tutar'], ['Ali', '05321234567', '007', '12345678901234567890', '1.250,50'], ['Veli', '+905321234567', '012', '98765432109876543210', '300']]);
    check(['05321234567', '007', '12345678901234567890', '+905321234567', '012'].every((v) => ids.includes(`<t xml:space="preserve">${v}</t>`)), 'numbers with a leading zero, a plus sign or more than 15 digits stay as written');
    check(/<v>1250.5<\/v>/.test(ids) && /<v>300<\/v>/.test(ids), 'amounts are numbers');
    const tr = sheet([['Kalem', 'Tutar'], ['a', '1,234'], ['b', '12,50'], ['c', '1.250']]);
    check(/<v>1.234<\/v>/.test(tr) && /<v>12.5<\/v>/.test(tr) && /<v>1250<\/v>/.test(tr) && !rep.asText?.length, 'a column that shows its decimal sign settles "1,234" and "1.250"');
    const un = sheet([['Kalem', 'Tutar'], ['a', '1,234'], ['b', '2,500']]);
    check(un.includes('<t xml:space="preserve">1,234</t>') && rep.asText?.length === 2, '"1,234" with nothing to tell the decimal sign stays text, and is reported');
    const fm = new TextDecoder().decode(binary.unzip(structure.toXlsx([{ name: 'T', rows: [['a', 'b'], ['%12', '₺1.250,00']] }])).get('xl/styles.xml'));
    check(fm.includes('formatCode="0%"') && fm.includes('#,##0.00') && fm.includes('₺'), 'percent and currency cells keep their look through a number format');
  }

  // replaced text keeps the colour the old text was painted with (not one guessed from the picture)
  {
    await call('create_pdf', { pages: 1, name: 'rozet.pdf' });
    await call('add_shapes', { pages: '1', shapes: [{ type: 'rectangle', x: 56, y: 96, width: 64, height: 22, fill: '#1E3A8A' }] });
    await call('add_text', { text: 'YENI', x: 62, y: 100, size: 12, color: '#FFFFFF' });
    await call('add_text', { text: 'ince gri yazi', x: 62, y: 300, size: 7, color: '#9E9E9E' });
    const w1 = await call('replace_text', { find: 'YENI', replace: 'ESKI' });
    check(/"ESKI" \S+ 12pt #ffffff/i.test(w1.text), `white text on a small blue badge stays white: ${w1.text.split('\n')[1]}`);
    const w2 = await call('replace_text', { find: 'gri', replace: 'kul' });
    check(/7pt #9e9e9e/i.test(w2.text), `thin grey text keeps its exact colour: ${w2.text.split('\n')[1]}`);
    await call('close_document', {});
  }

  // an edited word is really exchanged, also in letters drawn by procedures and in forms, and a second edit finds the new word only
  for (const kind of ['type3', 'form', 'covered'] as const) {
    await fs.writeFile(path.join(out, `zor-${kind}.pdf`), await hardToEditDoc(kind));
    await call('open_pdf', { path: `zor-${kind}.pdf` });
    const area = { x: 50, y: 70, width: 300, height: 45 }, was = kind === 'covered' ? '1-FFF' : '1-B';
    const one = await call('replace_text', { find: was, replace: '1-F', pages: '1', area }), two = await call('replace_text', { find: '1-F', replace: '1-GG', pages: '1', area });
    const t = (await call('get_text', {})).text;
    check((one.data as any).effects.direct === 1 && (two.data as any).effects.covered === 0 && (kind === 'covered' ? /1-GG/.test(t) && /Okul\s+Listesi/.test(t) : /Okul\s+1-GG\s+Listesi/.test(t)) && !/1-B|1-F/.test(t), `replace_text (${kind}): the old word is gone and the rest of the line follows: ${t.replace(/\s+/g, ' ')}`);
    if (kind === 'covered') { const { glyphs } = await import('@ustapdf/core'), { PDFDocument } = await import('@cantoo/pdf-lib'); const d = await PDFDocument.load(ctx.ws.get().bytes), pg = glyphs.pageGlyphs(d, d.getPage(0)); check(glyphs.coveredGlyphs(d, d.getPage(0), pg).size === 0 && !pg.ops.some((x) => x.op === 'f'), 'replace_text (covered): the old patch is taken away with what it hid, so nothing lies over the line'); }
    if (kind === 'form') check(/Alt yazi/.test(t), 'replace_text (form): the rest of the page keeps its own fonts');
    check((await call('replace_text', { find: '1-B', replace: 'x', pages: '1', area }, true)).isError === true, `replace_text (${kind}): the old word cannot be found again`);
    await call('close_document', {});
  }

  // flatten burns in annotations that carry no drawing of their own; it never deletes one undrawn
  {
    await call('create_pdf', { pages: 1, name: 'duzlestir.pdf' });
    await call('add_text_box_annotation', { page: 1, x: 60, y: 100, width: 220, height: 40, text: 'Şerh: ödeme yapıldı', size: 12, color: '#B71C1C', border: '#000000' });
    await call('add_note', { page: 1, x: 400, y: 100, text: 'kontrol edildi' });
    const fl = await call('flatten', {});
    const after = (await call('get_text', {})).text;
    const inkAt = async (r: { x: number; y: number; width: number; height: number }) => { const p = await ctx.engine!.renderPixels!(ctx.ws.get().bytes, 1, { dpi: 72, region: r, annotations: false }); let n = 0; for (let i = 0; i < p.data.length; i += 4) if (p.data[i] + p.data[i + 1] + p.data[i + 2] < 700) n++; return n; };
    check(/2 annotation\(s\) burned/.test(fl.text) && /Şerh: ödeme yapıldı/.test(after), `a text box without an appearance is drawn into the page: ${fl.text.split('\n').slice(-1)[0]}`);
    check((await inkAt({ x: 400, y: 100, width: 20, height: 20 })) > 100, 'the mark of a sticky note stays on the page');
    check(/No annotations|0 annotation/i.test((await call('list_annotations', {})).text), 'nothing is left to edit after flatten');
    // a kind that cannot be drawn here is left in place and reported
    const { PDFDocument: PD, PDFName: PN } = await import('@cantoo/pdf-lib');
    const cd = await PD.create(); const cp = cd.addPage([300, 300]);
    cp.node.addAnnot(cd.context.register(cd.context.obj({ Type: 'Annot', Subtype: 'Caret', Rect: [50, 50, 70, 70], F: 4 })));
    void PN;
    await fs.writeFile(path.join(out, 'caret.pdf'), await cd.save());
    await call('close_document', {});
    await call('open_pdf', { path: 'caret.pdf' });
    const fc = await call('flatten', {});
    check(/1 annotation\(s\) carry no drawing/.test(fc.text) && /Caret/.test((await call('list_annotations', {})).text), 'an annotation that cannot be drawn is kept and reported, not deleted');
    await call('close_document', {});
  }

  // pages are put on a sheet the way they are shown: only the crop box, turned by their rotation
  {
    await call('create_pdf', { pages: 2, name: 'nup.pdf' });
    await call('add_text', { pages: '1', text: 'UST SOL', x: 30, y: 30, size: 30 });
    await call('add_text', { pages: '1', text: 'KENAR DISI', x: 30, y: 780, size: 30 });
    await call('add_text', { pages: '2', text: 'IKINCI', x: 30, y: 30, size: 30 });
    await call('rotate_pages', { pages: '2', angle: 90 });
    await call('crop_pages', { pages: '1', top: 0, left: 0, right: 0, bottom: 200 });
    await call('save_pdf', { path: 'nup.pdf' });
    const run = (t: string) => /\[x=([\d.]+) y=([\d.]+) w=([\d.]+) h=([\d.]+)[^\]]*\] /.exec(t)?.slice(1).map(Number) ?? [];
    await call('n_up', { perSheet: 2 });
    const nl = (await call('get_text_layout', { page: 1 })).text;
    const ik = run(nl.slice(nl.indexOf('\n', nl.indexOf('UST SOL'))));
    check(!/KENAR DISI/.test(nl) && /UST SOL/.test(nl), 'n_up: what the crop box cuts off is not brought back');
    check(ik.length === 4 && ik[3] > ik[2] && ik[0] > 421, `n_up: a rotated page is drawn the way it is shown (${ik.join(' ')})`);
    await call('close_document', {});
    await call('booklet', {});
    const bl2 = [(await call('get_text_layout', { page: 1 })).text, (await call('get_text_layout', { page: 2 })).text].join('\n');
    check(!/KENAR DISI/.test(bl2) && /UST SOL/.test(bl2), 'booklet: cropped content stays cut off');
    await call('close_document', {});
    await call('close_document', {});
    await call('create_pdf', { pages: 1, name: 'zemin.pdf' });
    await call('overlay_pdf', { source: 'nup.pdf' });
    const ol = (await call('get_text_layout', { page: 1 })).text;
    check(/UST SOL/.test(ol) && !/KENAR DISI/.test(ol), 'overlay: only the visible part of the other page is laid over');
    await call('close_document', {});
  }

  // structure is read from the page: columns in reading order, large titles, merged header cells
  {
    await call('create_pdf', { pages: 1, name: 'sutun.pdf' });
    await call('add_text', { text: 'Yillik Faaliyet', x: 60, y: 50, size: 30 });
    await call('add_text', { text: 'Raporu 2026', x: 60, y: 86, size: 30 });
    const Lc = ['Sol sutunun birinci satiri burada baslar ve', 'ikinci satirla devam eder; metin uzun bir', 'paragraf olarak asagi dogru akar. Ucuncu', 'satir da ayni paragrafin parcasidir ve duzen-', 'leme gibi kelimeler satir sonunda bolunur.', 'Altinci satir sol sutunu bitirir.'];
    const Rc = ['Sag sutun ise tamamen ayri bir konuyu', 'anlatir; okuyucu once sol sutunu bitirip', 'sonra buraya gecer. Bu satirlar soldaki', 'satirlarla ayni hizadadir ama onlarin', 'devami degildir. Sag sutunun besinci satiri.', 'Sag sutunun son satiri.'];
    for (let i = 0; i < 6; i++) { await call('add_text', { text: Lc[i], x: 60, y: 150 + i * 15, size: 10 }); await call('add_text', { text: Rc[i], x: 310, y: 150 + i * 15, size: 10 }); }
    await call('add_text', { text: 'Tam genislikte bir kapanis paragrafi iki sutunun altinda yer alir ve sayfanin tamamina yayilir.', x: 60, y: 270, size: 10 });
    await call('add_text', { text: 'Urun adi ve aciklamasi', x: 60, y: 330, size: 10 });
    await call('add_text', { text: 'Fiyat', x: 260, y: 330, size: 10 });
    for (const [i, r] of [['Kalem', 'Mavi', '12,50'], ['Defter', 'Cizgili', '30,00'], ['Silgi', 'Beyaz', '5,00']].entries()) for (const [c, v] of r.entries()) await call('add_text', { text: v, x: [60, 140, 260][c], y: 346 + i * 16, size: 10 });
    const mdx = (await call('export_document', { format: 'md' })).text;
    check(/^# Yillik Faaliyet Raporu 2026$/m.test(mdx), 'a title three times the body size, set over two lines, is one heading');
    check(mdx.indexOf('Altinci satir sol sutunu bitirir') > 0 && mdx.indexOf('Altinci satir sol sutunu bitirir') < mdx.indexOf('Sag sutun ise') && !/\| Sol sutunun/.test(mdx), 'two columns are read one after the other, not across (and are not a table)');
    check(/ve duzenleme gibi kelimeler/.test(mdx), 'a word broken at a line end is joined');
    check(/\| Kalem \| Mavi \| 12,50 \|/.test(mdx) && /\| Urun adi ve aciklamasi \|\s*\| Fiyat \|/.test(mdx), 'a header cell across two columns does not merge them');
    await call('close_document', {});
    const voc = structure.vocabulary(['iletisim icin e-posta adresi', 'duzenleme yapildi']);
    check(structure.joinLines(['bize e-', 'posta gonderin'], voc) === 'bize e-posta gonderin' && structure.joinLines(['bir duzen-', 'leme'], voc) === 'bir duzenleme', 'a hyphen at a line end is kept when the document writes the word with it');
    // a title far larger than the text is still text of its own size; a run that claims a size its letters cannot have is not
    const big = structure.buildLines({ page: 1, width: 595, height: 842, text: '', items: [
      { str: 'BASLIK', x: 60, y: 40, width: 150, height: 40, fontSize: 40, baseline: 72 },
      { str: 'Kullanilabilir bakiye', x: 60, y: 100, width: 95, height: 80, fontSize: 80, baseline: 164 },
      { str: 'duz yazi satiri burada', x: 60, y: 200, width: 100, height: 10, fontSize: 10, baseline: 208 }] });
    check(big[0].fontSize === 40 && big.find((l) => /Kullanilabilir/.test(l.text))!.fontSize < 12, `sizes: a real title keeps its size, an impossible one is taken from its letters (${big.map((l) => l.fontSize.toFixed(1)).join(', ')})`);
  }

  // contents links say which targets were confirmed
  {
    await call('create_pdf', { pages: 5, name: 'icindekiler2.pdf' });
    for (const [i, c] of ['Giris ve Amac', 'Yontem ve Malzeme', 'Bulgular ve Tartisma', 'Sonuc ve Oneriler'].entries()) {
      await call('add_text', { pages: '1', text: `${c} .................`, x: 72, y: 120 + i * 30, size: 13 });
      await call('add_text', { pages: '1', text: String(i + 2), x: 480, y: 120 + i * 30, size: 13 });
      // the last chapter's title is nowhere in the document
      await call('add_text', { pages: String(i + 2), text: i === 3 ? 'Baska bir bolum' : c, x: 72, y: 90, size: 20 });
    }
    const tp = await call('link_toc', { dryRun: true });
    check(/3 of 4 target\(s\) confirmed/.test(tp.text) && /1 could not be confirmed/.test(tp.text) && /Sonuc ve Oneriler.*title not found there/.test(tp.text), `link_toc tells confirmed targets from those placed by page number only: ${tp.text.split('\n')[1]}`);
    await call('close_document', {});
  }

  // the conversion report measures what it says
  {
    const k1 = measure.textKept('Bu bir düzen- leme metnidir ve uzun', 'Bu bir düzenleme metnidir ve uzun');
    check(k1.kept === k1.words && k1.share === 1, 'a word broken at a line end in the PDF is not counted as lost');
    const src = Array.from({ length: 40 }, (_, i) => `soz${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`);
    const across = [...src];
    // two columns read across: the first and the second half taken in turns
    const shuffled = src.slice(0, 20).flatMap((w, i) => [w, src[i + 20]]);
    const ko = measure.textKept(src.join(' '), shuffled.join(' '));
    check(ko.share === 1 && ko.order < 0.2 && measure.textKept(src.join(' '), across.join(' ')).order === 1, `word order is measured: all words there, ${Math.round(ko.order * 100)}% of the order`);
    // two paragraphs swapped: every word is there and nearly all neighbours too, but half of the text stands elsewhere
    const para = (n: number) => Array.from({ length: 30 }, (_, i) => `par${n}soz${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`);
    const p1 = para(1), p2 = para(2), p3 = para(3);
    const sw = measure.textKept([...p1, ...p2, ...p3].join(' '), [...p2, ...p1, ...p3].join(' '));
    const same = measure.textKept([...p1, ...p2, ...p3].join(' '), [...p1, ...p2, ...p3].join(' '));
    check(sw.share === 1 && sw.order > 0.95 && sw.parts === 1 && Math.abs((sw.moved ?? 0) - 1 / 3) < 0.05 && same.parts === 0 && same.moved === 0, `swapped paragraphs are measured: ${sw.parts} part, ${Math.round((sw.moved ?? 0) * 100)}% of the text moved (neighbours ${Math.round(sw.order * 100)}%)`);
    check(measure.textKept('bir iki uc', 'uc iki bir').moved === undefined, 'too little text to tell what moved: no figure is given');
    check(office.shownNumber(0.12, '0%') === '12%' && office.shownNumber(1250.5, '#,##0.00') === '1,250.50' && office.shownNumber(1250, '"₺"#,##0.00') === '₺1,250.00' && office.shownNumber(12.5, '0.0') === '12.5', 'spreadsheet numbers read the way they are shown');
    const xb = structure.toXlsx([{ name: 'T', rows: [['Kalem', 'Oran', 'Tutar'], ['a', '%12', '1.250,50'], ['b', '%8', '300,00']] }]);
    const kx = measure.textKept('Kalem Oran Tutar a %12 1.250,50 b %8 300,00', measure.textOfFile('xlsx', xb)!);
    check(kx.kept === kx.words, `percent and money cells count as kept in an Excel file (${kx.kept}/${kx.words})`);
  }

  // a scan (pages that are only a picture) is noticed when it opens; an empty page is not a scan
  await call('images_to_pdf', { paths: ['page1.png'], size: 'A4', name: 'tarama.pdf' });
  await call('save_pdf', { path: 'tarama.pdf' });
  await call('close_document', {});
  const so = await call('open_pdf', { path: 'tarama.pdf' });
  check((so.data as any).scanned?.pages?.join() === '1' && /Looks scanned/.test(so.text) && /ocr/.test(so.text), 'open_pdf notices a scanned document and names ocr');
  const sx = await call('export_document', { format: 'docx', path: 'tarama.docx' });
  check((sx.data as any).quality.measured.words === 0 && (sx.data as any).quality.text === 'not kept' && /has no text/.test(sx.text), 'exporting a scan says there was no text to carry over');
  await call('close_document', {});
  // page by page: a long text converts whole; with a scanned page in it, that page is the one to check
  await call('text_to_pdf', { text: Array.from({ length: 90 }, (_, i) => `Satır ${i + 1}: sözleşmenin ${i + 1}. maddesi teslim, ödeme ve garanti koşullarını düzenler.`).join('\n'), name: 'uzun.pdf' });
  const lgx = await call('export_document', { format: 'docx', path: 'uzun.docx' });
  const lqx = (lgx.data as any).quality;
  check(lqx.pages.length >= 2 && lqx.pages.every((p: any) => p.words > 0 && p.kept === p.words) && new RegExp(`all ${lqx.pages.length} pages came through whole`).test(lgx.text), `a conversion reports page by page that every page came through whole (${lqx.pages.length} pages)`);
  check(lqx.pages.reduce((n: number, p: any) => n + p.words, 0) === lqx.measured.words && lqx.pages.reduce((n: number, p: any) => n + p.kept, 0) === lqx.measured.kept, 'the pages add up to the whole count');
  check(lqx.found.paragraphs + lqx.found.listItems + lqx.found.headings > 0 && lqx.found.tables === 0, 'the report counts what was written (headings, paragraphs, list items, tables)');
  await call('insert_pdf', { source: 'tarama.pdf', after: 1 });
  const lmx = await call('export_document', { format: 'docx', path: 'uzun-tarama.docx' });
  const mqx = (lmx.data as any).quality;
  check(mqx.pages[1].words === 0 && mqx.pages.filter((p: any) => p.words === 0).length === 1 && /Pages to check \(1 of \d+\): p2 \(no text: a scan\? run ocr\)/.test(lmx.text), 'a scanned page among text pages is named as the page to check');
  await call('close_document', {});
  await call('create_pdf', { pages: 2, name: 'bos-sayfa.pdf' });
  await call('save_pdf', { path: 'bos-sayfa.pdf' });
  await call('close_document', {});
  const bo = await call('open_pdf', { path: 'bos-sayfa.pdf' });
  check(!(bo.data as any).scanned, 'empty pages are not taken for a scan');
  await call('close_document', {});
  await call('text_to_pdf', { name: 'metin.pdf', text: 'Teslim tarihi 12.03.2026 olarak belirlendi.\n\nToplam tutar 1.250 TL.' });
  await call('save_pdf', { path: 'metin.pdf' });
  await call('close_document', {});
  const ro = await call('open_pdf', { path: 'metin.pdf' });
  check(!(ro.data as any).scanned, 'a document with text is not taken for a scan');
  // a few scanned pages among many with text: found page by page, and only those are read
  await call('merge_documents', { sources: [...Array.from({ length: 5 }, () => ({ doc: 'metin.pdf' })), { doc: 'tarama.pdf' }, ...Array.from({ length: 13 }, () => ({ doc: 'metin.pdf' })), { doc: 'tarama.pdf' }], name: 'karma.pdf' });
  await call('save_pdf', { path: 'karma.pdf' });
  await call('close_document', {});
  const mo = await call('open_pdf', { path: 'karma.pdf' });
  const ms = (mo.data as any).scanned;
  check(ms?.pages?.join() === '6,20' && ms.checked === 20 && /Partly scanned: 2 of 20 page\(s\)/.test(mo.text) && /ocr pages="6,20"/.test(mo.text), '2 scanned pages among 20 are found and named');
  await call('close_document', {});
  // a long document: every page is read, so one scanned page among a thousand is found
  {
    const { PDFDocument, StandardFonts } = await import('@cantoo/pdf-lib');
    const long = await PDFDocument.create();
    const f = await long.embedFont(StandardFonts.Helvetica);
    for (let i = 1; i <= 1000; i++) long.addPage([595, 842]).drawText(`Page ${i} of the long report`, { x: 60, y: 760, size: 12, font: f });
    const [pic] = await long.copyPages(await PDFDocument.load(await fs.readFile(path.join(out, 'tarama.pdf'))), [0]);
    long.removePage(1); long.insertPage(1, pic);
    await fs.writeFile(path.join(out, 'uzun.pdf'), await long.save());
    const lo = await call('open_pdf', { path: 'uzun.pdf' });
    const ls = (lo.data as any).scanned;
    check(ls?.pages?.join() === '2' && ls.checked === 1000 && /ocr pages="2"/.test(lo.text), `one scanned page among 1,000 is found (${ls?.pages}, ${ls?.checked} pages read)`);
    await call('close_document', {});
    // scans near the start, the middle and the end, and twenty spread between them
    const want = [...new Set([2, 499, 999, ...Array.from({ length: 20 }, (_, i) => 30 + i * 47)])].sort((x, y) => x - y);
    const src = await PDFDocument.load(await fs.readFile(path.join(out, 'tarama.pdf')));
    for (const n of want.filter((x) => x !== 2)) { const [pg] = await long.copyPages(src, [0]); long.removePage(n - 1); long.insertPage(n - 1, pg); }
    await fs.writeFile(path.join(out, 'uzun-karma.pdf'), await long.save());
    const ko = await call('open_pdf', { path: 'uzun-karma.pdf' });
    check((ko.data as any).scanned?.pages?.join() === want.join(), `${want.length} scanned pages spread over 1,000 are all found`);
    // a host that shows the document first reads a part at opening and the rest afterwards
    const bytes = ctx.ws.get().bytes;
    const head = await scan.scannedPages(ctx.engine, bytes, 1000, { to: 300 }), tail = await scan.scannedPages(ctx.engine, bytes, 1000, { from: 301 });
    check([...(head?.pages ?? []), ...(tail?.pages ?? [])].join() === want.join() && head?.checked === 300 && tail?.checked === 700, 'read in two parts, the result is the same');
    await call('close_document', {});
  }
  await call('select_document', { doc: 'metin.pdf' });

  // replace_text preview: says how the text would change and changes nothing
  const v0 = (await call('get_text', {})).text;
  const pv = await call('replace_text', { find: '12.03.2026', replace: '15.04.2026', preview: true });
  const pe = (pv.data as any).effects;
  check((pv.data as any).preview === true && /nothing changed/.test(pv.text) && /How: 1 match is changed in the text itself/.test(pv.text) && /Font size: unchanged/.test(pv.text) && (pv.images?.length ?? 0) === 1, 'replace_text preview reports the method, the font size and a picture of the line');
  check(pe.direct === 1 && pe.overflows === 0 && (await call('get_text', {})).text === v0, 'the preview leaves the document as it was');
  const pl = await call('replace_text', { find: '1.250 TL', replace: '1.250 TL (bin iki yüz elli Türk lirası, KDV dahil, peşin ödenecektir, ayrıca nakliye ve sigorta bedeli alıcıya aittir)', preview: true });
  check(((pl.data as any).effects.overflows > 0 && /do(es)? not fit/.test(pl.text)) || (pl.data as any).effects.squeezed > 0, 'a replacement too long for its line is flagged before it is applied');
  const pr = await call('replace_text', { find: '12.03.2026', replace: '15.04.2026' });
  check((pr.data as any).effects.direct === 1 && /15\.04\.2026/.test((await call('get_text', {})).text), 'the applied replacement carries the same report');

  // conversions say what they keep
  const qd = await call('export_document', { format: 'docx', path: 'metin.docx' });
  check((qd.data as any).quality.looks === 'partly' && (qd.data as any).quality.text === 'kept' && !/pictures/.test(qd.text.split('Not carried over')[1] ?? ''), 'Word export says the look is close, not the same');
  const qm = (qd.data as any).quality.measured;
  check(qm.words > 5 && qm.kept === qm.words && /text 100% kept \(measured: \d+ of \d+ words/.test(qd.text), 'Word export counts the words that reached the file');
  const qi = await call('export_document', { format: 'pptx', slides: 'image', path: 'metin-resim.pptx' });
  check((qi.data as any).quality.measured.kept === 0 && (qi.data as any).quality.text === 'not kept', 'picture slides are measured as carrying no text');
  const qp = await call('export_document', { format: 'pptx', path: 'metin.pptx' });
  check((qp.data as any).quality.looks === 'kept' && (qp.data as any).quality.editing === 'partly', 'PowerPoint export says it looks the same and is partly editable');
  await call('close_document', {});
  const qc = await call('convert_to_pdf', { path: 'metin.docx', engine: 'builtin' });
  check((qc.data as any).quality.engine === 'built-in converter' && (qc.data as any).quality.looks === 'partly' && /Result: looks partly/.test(qc.text), 'Office to PDF names the converter and what it keeps');
  check((qc.data as any).quality.measured?.share === 1, 'Office to PDF finds every word of the source in the PDF');
  await call('close_document', {});

  // Word keeps the look of the page: type, colours, drawings, merged and coloured cells; bold lines are not all headings
  {
  await fs.writeFile(path.join(out, 'gorunum.pdf'), await looksDoc());
  await call('open_pdf', { path: 'gorunum.pdf' });
  const lt = ((await call('extract_tables', {})).data as any).tables;
  check(lt.length === 1 && lt[0].rows.length === 14 && lt[0].rows[0].length === 6 && lt[0].rows[0][2] === 'Reading' && lt[0].rows[1][5] === '2.2' && !('bands' in lt[0]), 'a table to be filled in, with two rows of headings, is one table');
  const lk = await call('export_document', { format: 'docx', path: 'gorunum.docx' });
  const lkq = (lk.data as any).quality;
  check(lkq.measured.kept === lkq.measured.words && lkq.found.tables === 1 && lkq.found.headings === 1 && (lk.data as any).pictures === 1, `Word: every word, one table, one drawing and one heading (${JSON.stringify(lkq.found)}, ${lkq.measured.kept}/${lkq.measured.words})`);
  const lz = binary.unzip(new Uint8Array(await fs.readFile(path.join(out, 'gorunum.docx'))));
  const lx = new TextDecoder().decode(lz.get('word/document.xml')!);
  check(/w:orient="landscape"/.test(lx) && /w:gridSpan w:val="2"/.test(lx) && (lx.match(/w:vMerge w:val="restart"/g) ?? []).length === 2 && (lx.match(/<w:tblHeader\/>/g) ?? []).length === 2, 'Word: page size, merged cells and both rows of headings');
  check(/w:fill="0066CC"/.test(lx) && /w:fill="B[23]1A33"/.test(lx) && /w:color w:val="CC0000"/.test(lx) && /Times New Roman/.test(lx), 'Word: colours of cells and text, and the typeface');
  check(lx.includes('&lt;w:t&gt; &amp; &quot;quotes&quot;') && [...lz.keys()].some((k) => /^word\/media\/image1\.(png|jpeg)$/.test(k)), 'Word: markup in the text stays text; the drawing is a picture');
  check(![...lz].some(([k, v]) => /\.rels$/.test(k) && /TargetMode|https?:\/\/(?!schemas\.)/.test(new TextDecoder().decode(v))) && ![...lz.keys()].some((k) => /vba|embeddings|activeX/i.test(k)), 'Word: the file links to nothing outside and holds no program');
  await call('close_document', {});
  }

  // Word: lines end where they do on the page, either by the letters' spacing or by a written line end
  {
    await call('text_to_pdf', { name: 'satirlar.pdf', text: Array.from({ length: 6 }, (_, i) => `Paragraf ${i + 1}: ${'Bu belgedeki satırlar Word içinde de sayfadaki yerinde bitmeli, yoksa sayfalar kayar ve içindekiler tutmaz. '.repeat(4)}`).join('\n\n') });
    const xmlOf = async (name: string) => new TextDecoder().decode(binary.unzip(new Uint8Array(await fs.readFile(path.join(out, name)))).get('word/document.xml')!);
    const fl = await call('export_document', { format: 'docx', path: 'akis.docx' }), ex = await call('export_document', { format: 'docx', lines: 'exact', path: 'birebir.docx' });
    const fx = await xmlOf('akis.docx'), bx = await xmlOf('birebir.docx'), breaks = (x: string) => (x.match(/<w:br\/>/g) ?? []).length;
    check(breaks(bx) >= 12 && breaks(fx) < breaks(bx) / 3 && (fl.data as any).quality.editing === 'kept' && (ex.data as any).quality.editing === 'partly', `Word: every line end written when the exact look is asked for (${breaks(bx)}), easy to edit otherwise (${breaks(fx)})`);
    await call('close_document', {});
  }

  // Word: formulas are equations, one that is not sure a picture; a chart keeps its numbers; a power is no line of its own
  {
    await fs.writeFile(path.join(out, 'formuller.pdf'), await formulasDoc());
    await call('open_pdf', { path: 'formuller.pdf' });
    const fw = (await call('export_document', { format: 'docx', path: 'formuller.docx' })).data as any, fe = (await call('export_document', { format: 'docx', lines: 'exact', path: 'formuller-birebir.docx' })).data as any;
    const fz = new TextDecoder().decode(binary.unzip(new Uint8Array(await fs.readFile(path.join(out, 'formuller.docx')))).get('word/document.xml')!);
    check(fw.equations === 2 && fw.formulaPictures === 1 && fw.pictures === 1 && fw.quality.found.tables === 0 && fw.warnings.length === 2, `Word: two equations, one formula and one chart as pictures, no table (${JSON.stringify([fw.equations, fw.formulaPictures, fw.pictures, fw.quality.found, fw.warnings])})`);
    check(/<m:sSup>.*<m:t[^>]*>2<\/m:t>/.test(fz) && /#\(1\)<\/m:t>/.test(fz) && /<m:f>.*<m:num>.*<m:t[^>]*>a<\/m:t>.*<m:den>.*<m:t[^>]*>2<\/m:t>/.test(fz), 'Word: the power, the fraction and the number of the formula');
    check(/descr="[^"]*time[^"]*"/.test(fz) && !/<w:t[^>]*>[^<]*1\.3/.test(fz) && /vertAlign w:val="superscript"\/><\/w:rPr><w:t[^>]*>16/.test(fz), 'Word: the lettering of a chart stays in its picture, a power in its line');
    check(fe.equations === 0 && fe.formulaPictures === 3, 'Word: every formula a picture when the exact look is asked for');
    await call('close_document', {});
    await call('convert_to_pdf', { path: 'formuller.docx', engine: 'builtin' });
    const fb = (await call('get_text', {})).text;
    check(/E\s*=\s*mc\^2/.test(fb) && /\(a\s*\+\s*b\)\/2/.test(fb), 'docx \u2192 PDF: equations are written on one line, not lost');
    await call('close_document', {});
  }

  // Word: a table in a cell stays in its cell and is written once; columns that stand close are read one after the other
  {
    const parts = async (name: string, make: () => Promise<Uint8Array>) => {
      await fs.writeFile(path.join(out, `${name}.pdf`), await make());
      await call('open_pdf', { path: `${name}.pdf` });
      const q = ((await call('export_document', { format: 'docx', path: `${name}.docx` })).data as any).quality;
      await call('close_document', {});
      return { q, x: new TextDecoder().decode(binary.unzip(new Uint8Array(await fs.readFile(path.join(out, `${name}.docx`)))).get('word/document.xml')!) };
    };
    const n = await parts('ic-ice', nestedTableDoc);
    check((n.x.match(/<w:tbl>/g) ?? []).length === 2 && /<w:tc>(?:(?!<\/w:tc>)[\s\S])*<w:tbl>/.test(n.x) && (n.x.match(/Algebra/g) ?? []).length === 1 && !/<\/w:tbl><\/w:tc>/.test(n.x), 'Word: a table within a table, once, with a paragraph after it');
    const c = await parts('yakin-sutun', closeColumnsDoc);
    check(c.x.indexOf('left 15') < c.x.indexOf('right 0') && (c.x.match(/<w:jc w:val="both"\/>/g) ?? []).length === 4 && !/w:val="right"/.test(c.x) && c.q.measured.order > 0.95, 'Word: close columns one after the other, two justified paragraphs in each');
  }

  // Word: a formula within a sentence stays in it, as an equation; lines set far apart are still one paragraph
  {
    await fs.writeFile(path.join(out, 'cumle-ici.pdf'), await inlineFormulaDoc());
    await call('open_pdf', { path: 'cumle-ici.pdf' });
    const d = (await call('export_document', { format: 'docx', path: 'cumle-ici.docx' })).data as any;
    await call('close_document', {});
    const x = new TextDecoder().decode(binary.unzip(new Uint8Array(await fs.readFile(path.join(out, 'cumle-ici.docx')))).get('word/document.xml')!);
    const ps = [...x.matchAll(/<w:p>(?:(?!<\/w:p>)[\s\S])*<\/w:p>/g)].map((m) => m[0]), at = ps.find((p) => p.includes('The ratio')) ?? '';
    check(d.equations === 2 && d.formulaPictures === 0 && (at.match(/<m:oMath>/g) ?? []).length === 2 && /<m:f>/.test(at) && /The ratio.*<m:oMath>.*was the same.*<m:oMath>.*was not/.test(at) && !/[\ue900-\uebff]/.test(x), `Word: a fraction and a barred letter in their sentence (${JSON.stringify([d.equations, d.formulaPictures, ps.length])})`);
    check(ps.filter((p) => /<w:t[ >]/.test(p)).length === 2 && ps.some((p) => p.includes('The energy') && p.includes('last run')), 'Word: widely spaced lines are paragraphs, not one paragraph each');
  }

  // Word: a page as TeX sets it
  {
    const says = (n: string) => { const f = faceStyle(n); return (f.bold ? 'b' : '') + (f.italic ? 'i' : ''); };
    check(['ABCDEF+CMTI10', 'CMBXTI10', 'CMSY10', 'NimbusRomNo9L-ReguItal', 'NimbusRomNo9L-Medi', 'SFTI1000', 'Arial,BoldItalic', 'Digital', 'Medium', 'Ubuntu-UltraLight'].map(says).join('|') === 'i|bi||i|b|i|bi|||', 'the style of a face is read from its name, also from TeX names');
    await fs.writeFile(path.join(out, 'tex.pdf'), await texFacesDoc());
    await call('open_pdf', { path: 'tex.pdf' });
    const d = (await call('export_document', { format: 'docx', path: 'tex.docx' })).data as any;
    await call('close_document', {});
    const x = new TextDecoder().decode(binary.unzip(new Uint8Array(await fs.readFile(path.join(out, 'tex.docx')))).get('word/document.xml')!);
    const run = [...x.matchAll(/<w:r>(?:(?!<\/w:r>)[\s\S])*<\/w:r>/g)].map((m) => m[0]);
    check(run.some((r) => r.includes('slanted') && /<w:i\/>/.test(r)) && !run.some((r) => r.includes('from here') && /<w:i\/>/.test(r)), 'Word: a word in a TeX italic face stays slanted, the words after it upright');
    check(d.equations === 2 && d.formulaPictures === 0 && x.includes('\u21a6'), `Word: "maps to" and barred letters in neighbouring lines are equations (${JSON.stringify([d.equations, d.formulaPictures])})`);
    check(!x.includes('Wednesday') && x.includes('The figure above'), 'Word: what the frame of a drawing cuts off is not written');
    check(/\u03f5/.test(x) && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(x), 'Word: a sign that came as a bare code of a TeX font is written as that sign');
    await fs.writeFile(path.join(out, 'genis-formul.pdf'), await wideFormulaDoc());
    await call('open_pdf', { path: 'genis-formul.pdf' });
    await call('export_document', { format: 'docx', path: 'genis-formul.docx' });
    await call('close_document', {});
    const y = new TextDecoder().decode(binary.unzip(new Uint8Array(await fs.readFile(path.join(out, 'genis-formul.docx')))).get('word/document.xml')!);
    const at = ['upper left 11', 'upper right 0', '<m:oMathPara', 'lower left 0', 'lower right 0'].map((t) => y.indexOf(t));
    check(at.every((v, k) => v > (at[k - 1] ?? -1)) && (y.match(/w:num="2"/g) ?? []).length === 2, `Word: a formula across both columns stands between two parts in columns (${at.join()})`);
  }

  // small files made to keep the program busy: forms that call themselves, a page crowded with everything
  for (const kind of ['forms', 'page', 'lettering', 'signs'] as const) {
    await fs.writeFile(path.join(out, `mesgul-${kind}.pdf`), await busyDoc(kind));
    await call('open_pdf', { path: `mesgul-${kind}.pdf` });
    const t0 = Date.now();
    if (kind === 'forms') await call('replace_text', { find: 'Plain line', replace: 'Changed line', pages: '1', area: { x: 50, y: 120, width: 300, height: 40 } });
    else await call('export_document', { format: 'docx', path: `mesgul-${kind}.docx` });
    check(Date.now() - t0 < 60000, `a file made to keep the program busy (${kind}) ends in time (${Date.now() - t0} ms)`);
    await call('close_document', {});
  }

  // the same by other means: a page that never ends, bookmarks in a circle, a script that unpacks to hundreds of megabytes, a page crowded with matches
  {
    const t0 = Date.now(), name = async (kind: Parameters<typeof stallDoc>[0]) => { await fs.writeFile(path.join(out, `dur-${kind}.pdf`), await stallDoc(kind)); return call('open_pdf', { path: `dur-${kind}.pdf` }); };
    const endless = await name('endless');
    check((endless.data as any).slowPages?.join() === '2' && /Takes unusually long to read: page 2/.test(endless.text) && Date.now() - t0 < 40000, `a file with a page that never ends opens, and says so (${Date.now() - t0} ms)`);
    check(/Third page/.test((await call('get_text', { pages: '3' })).text), 'its other pages are read');
    await call('close_document', {});
    const ring = await name('ring');
    check((ring.data as any).info?.outlineCount !== undefined || /Opened/.test(ring.text), 'a file whose bookmarks run in a circle opens');
    await call('close_document', {});
    await name('script');
    const shown = await call('show_javascript', {});
    check(/bytes in all/.test(JSON.stringify(shown.data)) && JSON.stringify(shown.data).length < 3e6, 'of a giant script the beginning is shown');
    await call('sanitize', {});
    check(!((await call('show_javascript', {})).data as any)?.scripts?.length, 'and it is removed');
    await call('close_document', {});
    await name('matches');
    const t1 = Date.now(), many = await call('redact', { queries: ['Ayse'], preview: true });
    check(/3000 area/.test(many.text) && Date.now() - t1 < 30000, `thousands of matches over each other are placed in time (${Date.now() - t1} ms)`);
    await call('close_document', {});
  }

  // text stored in IBM EBCDIC codes (mainframe statements): copies as garbage until fixed
  await fs.writeFile(path.join(out, 'ebcdic.pdf'), await ebcdicDoc());
  const eo = await call('open_pdf', { path: 'ebcdic.pdf' });
  check((eo.data as any).brokenText === true && /fix_text_encoding/.test(eo.text), 'open_pdf notices text that copies as garbage');
  check(!/TALIMAT/.test((await call('get_text', {})).text), 'before the fix the text is garbage');
  const ef = await call('fix_text_encoding', { ocr: false });
  const et = (await call('get_text', {})).text;
  check((ef.data as any).fixed === true && /TALIMAT BOSLUK 5990/.test(et) && /HESAP OZETI DETAYLARI/.test(et), 'fix_text_encoding gives the fonts a character map: real text, no spaces from the blank spacer glyphs');
  check(/Nothing to fix/.test((await call('fix_text_encoding', { ocr: false })).text), 'a fixed document is left alone');
  await call('close_document', {});

  // a composite font that writes glyph numbers, its file without a cmap table: the order of its glyphs says what they are
  await fs.writeFile(path.join(out, 'glifwin.pdf'), await glyphNumbersDoc(true));
  await call('open_pdf', { path: 'glifwin.pdf' });
  await call('fix_text_encoding', {});
  const winText = (await call('get_text', {})).text;
  check(/Offset 5 × 3 − 2/.test(winText) && /×\s*α/.test(winText), `fonts of Windows keep their own order of glyphs, and glyphs named by number get their characters: ${winText.slice(0, 200)}`);
  await call('close_document', {});
  await fs.writeFile(path.join(out, 'glifno.pdf'), await glyphNumbersDoc());
  const go = await call('open_pdf', { path: 'glifno.pdf' });
  check((go.data as any).brokenText === true, 'open_pdf notices a font that writes glyph numbers');
  check(/1DWXUDO/.test((await call('get_text', {})).text), 'before the fix "Natural" reads as its glyph numbers');
  const gf = await call('fix_text_encoding', { ocr: false });
  const gt = (await call('get_text', {})).text;
  check((gf.data as any).fixed === true && (gf.data as any).known > 90 && (gf.data as any).learned === 0, 'the character map comes from the font file, without OCR');
  check(/Natural logarithms 2011/.test(gt) && /specified rifle powder/.test(gt) && /Density 0\.102 lb\/in/.test(gt), 'letters, digits, signs and ligatures read right');
  await call('save_pdf', { path: 'glifno-duzeltildi.pdf' });
  await call('close_document', {});
  check(!(await call('open_pdf', { path: 'glifno-duzeltildi.pdf' })).data?.brokenText, 'the fixed file opens without the warning');
  await call('close_document', {});

  // a heading over two columns (in two rows) does not make them one column
  await fs.writeFile(path.join(out, 'baslik.pdf'), await spanningHeaderDoc());
  await call('open_pdf', { path: 'baslik.pdf' });
  const spanT = ((await call('extract_tables', {})).data as any).tables as { rows: string[][]; columns: number }[];
  check(spanT.length === 1 && spanT[0].columns === 4 && spanT[0].rows.some((r) => r.join('|') === '2011|995|1190|82.5') && spanT[0].rows.some((r) => r.includes('solidus') && r.includes('liquidus')), 'columns under a spanning heading stay apart');
  await call('close_document', {});

  // tables whose cells are drawn are read from their lines
  await fs.writeFile(path.join(out, 'cizgili.pdf'), await ruledTablesDoc());
  await call('open_pdf', { path: 'cizgili.pdf' });
  const drawn = ((await call('extract_tables', {})).data as any).tables as { page: number; rows: string[][] }[];
  const drawnRows = (p: number) => drawn.filter((t) => t.page === p).flatMap((t) => t.rows.map((r) => r.join('|')));
  if (drawn.length !== 3) console.log(JSON.stringify(drawn));
  check(drawnRows(1).includes('M6 bolt|5.82|6.00|for thin sheet and light covers') && drawnRows(1).includes('M8 bolt|7.78|8.00|for brackets'), 'rows without a line between them part where the borders of their cells end');
  check(drawnRows(1).some((r) => r.startsWith('M10 bolt with long shoulder|') && r.endsWith('|10.00|for frames')), 'an entry longer than its cell stays in one cell');
  check(drawnRows(1)[0] === 'Name|Diameter||Use' && drawnRows(1)[1] === '|Min.|Max.|', 'a merged heading stands over its columns');
  check(drawnRows(2).includes('1 3⁄4|10.25|11.75|3.5') && drawnRows(2).length === 5, 'rows and figures that no line parts are parted by their text, and 1 3⁄4 is no 13⁄4');
  check(drawnRows(3).join(' ') === 'Teeth|Pitch|Bore 12|3.18|8 16|4.24|10 20|5.31|12', 'a table set sideways is read in its own direction');
  check(!drawnRows(4).length, 'a drawing and a framed paragraph are no tables');
  await call('close_document', {});

  // a table that goes on over several pages, its workbook with prices
  await fs.writeFile(path.join(out, 'fiyatlar.pdf'), await priceTablesDoc());
  await call('open_pdf', { path: 'fiyatlar.pdf' });
  const priced = ((await call('extract_tables', { path: 'fiyatlar.xlsx' })).data as any).tables as { page: number; rows: string[][]; title?: string; merges?: number[][] }[];
  check(priced.length === 4 && priced.every((t) => t.rows[0].join('|') === 'Size and pitch|Limits||Price'), `repeated column heads stay, an equation is no table: ${JSON.stringify(priced.map((t) => [t.page, t.rows[0]]))}`);
  check(priced[1]?.title === 'Table 5. (Continued) Socket screws of steel with their limits and prices', `a name of two lines, printed twice, is read once: ${priced[1]?.title}`);
  check(priced[0]?.rows[1]?.join('|') === 'M2 x 0.45|5.98|5.75|$41,500' && priced[0]?.rows.length === 6, `labels part into rows with the figures beside them: ${priced[0]?.rows[1]}`);
  const px = binary.unzip(new Uint8Array(await fs.readFile(path.join(out, 'fiyatlar.xlsx')))), pxText = (n: string) => new TextDecoder().decode(px.get(n));
  check(!/="[^"]*</.test(pxText('xl/styles.xml')) && pxText('xl/styles.xml').includes('&quot;$&quot;#,##0'), 'a dollar format does not break the styles of the workbook');
  check(pxText('xl/worksheets/sheet1.xml').includes('<v>41500</v>') && pxText('xl/worksheets/sheet1.xml').includes('<mergeCell ref="B1:C1"/>'), 'one slip of the pen (55,00) does not turn 41,500 into 41.5; a heading over two columns is a merged cell');
  await call('close_document', {});

  // built-up formulas are read on one line; a pair of lines stays with the rows it was set for
  await fs.writeFile(path.join(out, 'formul.pdf'), await formulaTableDoc());
  await call('open_pdf', { path: 'formul.pdf' });
  const fx = ((await call('extract_tables', {})).data as any).tables as { rows: string[][]; merges?: number[][] }[];
  check(fx[0]?.rows[1]?.join('|') === 'Ring|A = (D² + d)/4|k = √16', `a fraction, a power and a root: ${fx[0]?.rows[1]?.join('|')}`);
  check(fx[1]?.rows.length === 7 && fx[1].rows[1].join('|') === 'Class 10|120|11\n210|12\n220|13\n230|14\n240' && fx[1].rows[2].join('|') === 'Class 20|130||||' && !!fx[1].merges?.some((m) => m.join() === '1,2,3,2'), `a pair beside three rows stays one cell over them: ${JSON.stringify(fx[1])}`);
  await call('close_document', {});

  // what stands over a table is not always its name; the signs of an equation font are read as what they show
  await fs.writeFile(path.join(out, 'adsiz.pdf'), await notNamesDoc());
  await call('open_pdf', { path: 'adsiz.pdf' });
  const nn = ((await call('extract_tables', {})).data as any).tables as { title?: string; rows: string[][] }[];
  check(nn.length === 2 && nn.every((t) => !t.title && t.rows.length === 4), `a letter of a drawing and a footnote are no names: ${JSON.stringify(nn.map((t) => t.title ?? null))}`);
  await call('fix_text_encoding', { ocr: false });
  check(((await call('get_text', {})).text).includes('\u00d7'), 'the times sign of an equation font reads as \u00d7, not as #');
  await call('close_document', {});

  // a workbook of many tables begins with a list of them
  await fs.writeFile(path.join(out, 'cok-tablo.pdf'), await manyTablesDoc());
  await call('open_pdf', { path: 'cok-tablo.pdf' });
  await call('extract_tables', { path: 'cok-tablo.xlsx' });
  const listS = office.xlsxSheets(new Uint8Array(await fs.readFile(path.join(out, 'cok-tablo.xlsx'))));
  check(listS.length === 12 && listS[0].name === 'Tables' && listS[0].rows[3]?.[0] === 'p3 table 3' && /Table 3\. Sizes of series 3/.test(listS[0].rows[3]?.[2] ?? ''), 'the first sheet lists every table with its page and name');
  check(new TextDecoder().decode(binary.unzip(new Uint8Array(await fs.readFile(path.join(out, 'cok-tablo.xlsx')))).get('xl/worksheets/sheet1.xml')).includes(`location="'p3 table 3'!A1"`), 'each line of the list leads to its sheet');
  await call('close_document', {});

  // drawings, stamps, replies and status as real annotations; comments out and in as XFDF
  {
    await call('create_pdf', { pages: 2, name: 'yorumlar.pdf' });
    await call('add_shape_annotation', { page: 1, author: 'Zeynep', shapes: [
      { type: 'rectangle', x: 60, y: 60, width: 120, height: 60, stroke: '#1565c0', strokeWidth: 2, text: 'Bu kutuya bakın' },
      { type: 'ellipse', x: 220, y: 60, width: 100, height: 60, fill: '#fff59d' },
      { type: 'arrow', x1: 60, y1: 180, x2: 200, y2: 220 },
      { type: 'cloud', x: 60, y: 260, width: 160, height: 80, stroke: '#c62828' },
      { type: 'polygon', points: [[300, 260], [380, 260], [340, 330]] },
      { type: 'ink', strokes: [[[60, 400], [80, 420], [100, 400], [120, 420]]] },
      { type: 'caret', x: 300, y: 400, width: 12, height: 12 },
    ] });
    const l1 = ((await call('list_annotations', {})).data as any).annotations as any[];
    check(l1.map((x) => x.type).join(',') === 'Square,Circle,Line,Polygon,Polygon,Ink,Caret' && l1[0].author === 'Zeynep' && l1[0].color === '#1565c0' && l1[0].contents === 'Bu kutuya bakın' && Math.abs(l1[0].rect.x - 59) <= 1.5 && /^ustapdf-/.test(l1[0].id),
      `drawings are annotations of their own kind, with author, colour and text: ${l1.map((x) => x.type).join(',')}`);
    const before = (await call('render_page', { page: 1, dpi: 50 })).images?.[0]?.data?.length ?? 0;
    await call('edit_annotation', { page: 1, index: 0, dx: 200, dy: 300, width: 60, color: 'green', text: 'Taşındı' });
    const l2 = ((await call('list_annotations', {})).data as any).annotations as any[];
    check(Math.abs(l2[0].rect.x - 259) <= 1.5 && Math.abs(l2[0].rect.y - 359) <= 1.5 && Math.abs(l2[0].rect.width - 60) <= 0.5 && Math.abs(l2[0].rect.height - 62) <= 1 && l2[0].color === '#2e7d32' && l2[0].contents === 'Taşındı',
      `edit_annotation moves, resizes, recolours and rewords: ${JSON.stringify(l2[0].rect)} ${l2[0].color}`);
    const after = (await call('render_page', { page: 1, dpi: 50 })).images?.[0]?.data?.length ?? 0;
    check(before > 0 && after > 0 && before !== after, 'the page looks different after the move');
    await call('edit_annotation', { page: 1, index: 99 }, true);
    await call('reply_to_annotation', { page: 1, index: 0, text: 'Katılıyorum', state: 'Accepted', author: 'Mehmet' });
    const l3 = ((await call('list_annotations', {})).data as any).annotations as any[];
    const reply = l3.find((x) => x.replyTo === 0 && !x.state), status = l3.find((x) => x.replyTo === 0 && x.state);
    check(reply?.contents === 'Katılıyorum' && reply.author === 'Mehmet' && status?.state === 'Accepted', 'a reply and a status hang on their comment');
    await call('add_stamp_annotation', { page: 2, x: 100, y: 100, preset: 'onaylandi', subtext: 'Mehmet · 24.12.2026' });
    await call('add_stamp_annotation', { page: 2, x: 100, y: 300, width: 80, path: 'logo.png', note: 'Şirket kaşesi' });
    await call('add_stamp_annotation', { page: 2, x: 10, y: 10 }, true);
    const l4 = ((await call('list_annotations', { pages: '2' })).data as any).annotations as any[];
    check(l4.length === 2 && l4.every((x) => x.type === 'Stamp') && Math.abs(l4[1].rect.width - 80) < 0.5 && Math.abs(l4[1].rect.height - 80) < 0.5 && l4[0].rect.width > 100, `stamps are annotations: ${l4.map((x) => `${x.rect.width}x${x.rect.height}`).join(' ')}`);
    const sum = await call('export_comments', { format: 'md', path: 'yorumlar-ozet.md' });
    const md = await fs.readFile(path.join(out, 'yorumlar-ozet.md'), 'utf8');
    check(/## Page 1/.test(md) && /\*\*Square\*\* Zeynep.*\(Accepted, Mehmet\): Taşındı/.test(md) && /    - Mehmet.*: Katılıyorum/.test(md) && /## Page 2/.test(md), `the summary lists comments with status and replies: ${sum.text}`);
    await call('export_comments', { format: 'csv', path: 'yorumlar.csv' });
    check(/"1","Square","Zeynep",".*","Accepted","Taşındı",""/.test(await fs.readFile(path.join(out, 'yorumlar.csv'), 'utf8')), 'the CSV has a row per comment');
    const x = await call('export_comments', { path: 'yorumlar.xfdf' });
    const xfdf = await fs.readFile(path.join(out, 'yorumlar.xfdf'), 'utf8');
    check(/<square page="0"/.test(xfdf) && /<ink /.test(xfdf) && /<gesture>/.test(xfdf) && /inreplyto="ustapdf-/.test(xfdf) && /state="Accepted"/.test(xfdf) && /<contents>Taşındı<\/contents>/.test(xfdf), `XFDF carries shapes, replies and status: ${x.text}`);
    check(/skipped/.test((await call('import_comments', { path: 'yorumlar.xfdf' })).text) && ((await call('list_annotations', {})).data as any).annotations.length === l3.length + 2, 'importing into the same document adds nothing twice');
    await call('remove_annotations', { pages: '1', indices: [0] });
    const l5 = ((await call('list_annotations', { pages: '1' })).data as any).annotations as any[];
    check(l5.length === l1.length - 1 && !l5.some((a) => a.replyTo !== undefined), 'removing a comment removes its replies and status');
    await call('close_document', {});
    await call('create_pdf', { pages: 2, name: 'yorumlar-bos.pdf' });
    const imp = await call('import_comments', { path: 'yorumlar.xfdf' });
    const l6 = ((await call('list_annotations', {})).data as any).annotations as any[];
    const sq = l6.find((a) => a.type === 'Square'), rp = l6.find((a) => a.replyTo !== undefined && !a.state);
    check(l6.length === l3.length + 2 && sq?.contents === 'Taşındı' && sq.color === '#2e7d32' && Math.abs(sq.rect.x - 259) <= 1.5 && rp?.contents === 'Katılıyorum' && l6[rp.replyTo]?.type === 'Square', `XFDF comes back into an empty copy: ${imp.text.split('\n')[0]}`);
    const fl = await call('flatten', {});
    const l7 = ((await call('list_annotations', {})).data as any).annotations as any[];
    check(l7.length === 2 && l7.every((a) => a.type === 'Stamp'), `drawn comments flatten into the page; stamps that came without their picture are left, not deleted: ${l7.map((a) => a.type).join(',')}`);
    await call('import_comments', { base64: Buffer.from('<x/>').toString('base64') }, true);
    await call('close_document', {});
  }

  // changing a form after it was made: place, name, rules, removal, tab order, data out and in
  {
    await call('create_pdf', { pages: 2, name: 'form-duzen.pdf' });
    await call('create_form_field', { type: 'text', name: 'fiyat', page: 1, x: 60, y: 300, width: 100, height: 22 });
    await call('create_form_field', { type: 'text', name: 'adet', page: 1, x: 60, y: 100, width: 100, height: 22 });
    await call('create_form_field', { type: 'text', name: 'toplam', page: 1, x: 300, y: 100, width: 120, height: 22 });
    await call('create_form_field', { type: 'checkbox', name: 'onay', page: 1, x: 60, y: 200, width: 14, height: 14 });
    await call('create_form_field', { type: 'dropdown', name: 'şehir', page: 1, x: 300, y: 200, width: 120, height: 22, options: ['İzmir', 'Ankara'] });
    await call('create_form_field', { type: 'date', name: 'tarih', page: 1, x: 60, y: 400, width: 120, height: 22, tooltip: 'Sözleşme tarihi' });
    await call('create_form_field', { type: 'button', name: 'temizle', page: 1, x: 300, y: 400, width: 90, height: 24, caption: 'Temizle', action: 'reset' });
    await call('create_form_field', { type: 'digital_signature', name: 'imza', page: 1, x: 300, y: 500, width: 180, height: 60 });
    await call('create_form_field', { type: 'button', name: 'ac', page: 1, x: 60, y: 500, width: 90, height: 24, action: 'url' }, true);
    const f0 = ((await call('list_form_fields', {})).data as any).fields as any[];
    const by = (l: any[], n: string) => l.find((x) => x.name === n);
    check(by(f0, 'tarih')?.type === 'text' && /date/i.test(by(f0, 'tarih').rules ?? '') && by(f0, 'temizle')?.type === 'button' && by(f0, 'imza')?.type === 'signature', `new kinds of field: a date ${by(f0, 'tarih')?.rules}, a button, a real signature field`);
    check(/tarih/.test((await call('fill_form', { values: { tarih: '32.13.2026' } }, true)).text) && by(((await call('list_form_fields', {})).data as any).fields, 'tarih').value === '', 'a date field refuses what is not a date');
    await call('fill_form', { values: { tarih: '24.12.2026' } });
    await call('edit_form_field', { name: 'fiyat', format: { kind: 'number', decimals: 2, separator: '1.234,56', currency: ' ₺' }, range: { min: 0, max: 100000 }, x: 60, y: 60, width: 140, tooltip: 'Birim fiyat', required: true });
    await call('edit_form_field', { name: 'toplam', calc: { expr: 'fiyat * adet' }, format: { kind: 'number', decimals: 2, separator: '1.234,56', currency: ' ₺' }, readOnly: true });
    await call('edit_form_field', { name: 'toplam', calc: { op: 'SUM', fields: ['yok'] } }, true);
    await call('edit_form_field', { name: 'onay', format: { kind: 'number' } }, true);
    const fill = await call('fill_form', { values: { fiyat: '1250,5', adet: '3' } });
    const f1 = ((await call('list_form_fields', {})).data as any).fields as any[];
    check(by(f1, 'fiyat').display === '1.250,50 ₺' && by(f1, 'fiyat').required && Math.abs(by(f1, 'fiyat').widgets[0].y - 60) < 1 && Math.abs(by(f1, 'fiyat').widgets[0].width - 140) < 1 && by(f1, 'toplam').value === '3751.5' && by(f1, 'toplam').display === '3.751,50 ₺' && by(f1, 'toplam').calculated && by(f1, 'toplam').readOnly,
      `a field takes a format, a range and a calculation, and moves: ${by(f1, 'fiyat').display} × 3 = ${by(f1, 'toplam').display} (${fill.text.split('\n')[0]})`);
    check(/fiyat/.test((await call('fill_form', { values: { fiyat: '200000' } }, true)).text) && by(((await call('list_form_fields', {})).data as any).fields, 'fiyat').value !== '200000', 'the range refuses a number that is too large');
    await call('edit_form_field', { name: 'adet', rename: 'miktar' });
    await call('edit_form_field', { name: 'fiyat', rename: 'miktar' }, true);
    await call('edit_form_field', { name: 'şehir', options: ['İzmir', 'Bursa', 'Muğla'], page: 2, x: 50, y: 50 });
    await call('edit_form_field', { name: 'toplam', calc: { expr: 'fiyat * miktar' } });
    const f2 = ((await call('list_form_fields', {})).data as any).fields as any[];
    check(!by(f2, 'adet') && by(f2, 'miktar')?.value === '3' && by(f2, 'şehir').options.join() === 'İzmir,Bursa,Muğla' && by(f2, 'şehir').widgets[0].page === 2 && by(f2, 'toplam').value === '3751.5', 'a field is renamed, its options replaced, and it moves to another page');
    await call('set_tab_order', { order: 'rows' });
    await call('set_tab_order', { order: 'names', names: ['toplam', 'fiyat'], pages: '1' });
    await call('set_tab_order', { order: 'names' }, true);
    for (const format of ['fdf', 'xfdf', 'csv', 'json']) await call('export_form_data', { format, path: `veri.${format}` });
    const fdf = await fs.readFile(path.join(out, 'veri.fdf'), 'latin1'), xfdf = await fs.readFile(path.join(out, 'veri.xfdf'), 'utf8');
    check(/^%FDF-1\.2/.test(fdf) && /\/T \(fiyat\) \/V \(1250\.5\)/.test(fdf) && /\/T <FEFF015F/.test(fdf) && /<field name="miktar"><value>3<\/value>/.test(xfdf) && /"onay"/.test(await fs.readFile(path.join(out, 'veri.csv'), 'utf8')), 'form data goes out as FDF, XFDF, CSV and JSON');
    await call('remove_form_fields', { names: ['temizle', 'yok'] });
    await call('remove_form_fields', { names: ['yok'] }, true);
    for (const format of ['fdf', 'xfdf', 'csv', 'json']) {
      await call('fill_form', { values: { fiyat: '1', miktar: '1', onay: false, tarih: '01.01.2026' } });
      await fs.writeFile(path.join(out, `gelen.${format}`), (await fs.readFile(path.join(out, `veri.${format}`))).toString('latin1').replace('1250.5', '2000').replace('Off', 'Yes').replace('"onay": false', '"onay": true'), 'latin1');
      const imp = await call('import_form_data', { path: `gelen.${format}` });
      const l = ((await call('list_form_fields', {})).data as any).fields as any[];
      check(by(l, 'fiyat').value === '2000' && by(l, 'miktar').value === '3' && by(l, 'onay').value === true && by(l, 'tarih').value === '24.12.2026' && by(l, 'toplam').value === '6000', `${format.toUpperCase()} data comes back into the form and the total follows: ${imp.text.split('\n')[0].slice(0, 90)}`);
    }
    await call('import_form_data', { base64: Buffer.from('{"bilinmeyen": "x"}').toString('base64') }, true);
    await call('save_pdf', { path: 'form-duzen-out.pdf' });
    await call('close_document', {});
    await call('open_pdf', { path: 'form-duzen-out.pdf' });
    const f3 = ((await call('list_form_fields', {})).data as any).fields as any[];
    check(f3.length === 7 && !by(f3, 'temizle') && by(f3, 'toplam').display === '6.000,00 ₺' && by(f3, 'imza')?.type === 'signature', `the changed form survives saving and opening: ${f3.map((x) => x.name).join(', ')}`);
    await call('close_document', {});
  }

  // the document as a whole: page labels, opening view, fonts, cutting at bookmarks and by size, marks that come off again
  {
    await call('images_to_pdf', { paths: Array(6).fill('page1.png'), size: 'A4', name: 'kitap.pdf' });
    const n = ((await call('get_info', {})).data as any).pageCount as number;
    check(n >= 6, `a book of ${n} pages`);
    const lab = await call('set_page_labels', { ranges: [{ from: 1, style: 'roman' }, { from: 3, style: 'decimal' }, { from: n, style: 'LETTERS', prefix: 'Ek-' }] });
    const labels = (lab.data as any).labels as string[];
    check(labels[0] === 'i' && labels[1] === 'ii' && labels[2] === '1' && labels[n - 1] === 'Ek-A', `page labels: ${labels.join(', ')}`);
    await call('set_page_labels', { ranges: [{ from: 99 }] }, true);
    check(!((await call('set_page_labels', { ranges: [] })).data as any).labels, 'an empty list removes the labels');
    check(/No opening view/.test((await call('set_open_view', {})).text), 'no opening view at first');
    const ov = await call('set_open_view', { panel: 'bookmarks', layout: 'twoCoverContinuous', page: 2, zoom: 'width', showTitle: true });
    check(JSON.stringify((ov.data as any).view) === JSON.stringify({ panel: 'bookmarks', layout: 'twoCoverContinuous', page: 2, zoom: 'width', showTitle: true }), `open view: ${ov.text.split('\n')[0]}`);
    const ov2 = await call('set_open_view', { zoom: 150, showTitle: false });
    check((ov2.data as any).view.zoom === 150 && (ov2.data as any).view.page === 2 && !(ov2.data as any).view.showTitle && (ov2.data as any).view.panel === 'bookmarks', 'only what is given changes');
    check(Object.keys(((await call('set_open_view', { reset: true })).data as any).view).length === 0, 'reset clears the opening view');
    await call('set_outline', { items: [{ title: 'Giriş: “ilk” bölüm', page: 2 }, { title: 'Orta/kısım', page: 4, children: [{ title: 'Alt', page: 5 }] }] });
    const sp = await call('split_document', { mode: 'bookmarks' });
    const parts = (sp.data as any).parts as string[];
    check(parts.length === 3 && /\(pages 1-1\)/.test(parts[0]) && /Giriş “ilk” bölüm\.pdf \(pages 2-3\)/.test(parts[1]) && new RegExp(`Orta kısım\\.pdf \\(pages 4-${n}\\)`).test(parts[2]), `split at bookmarks: ${parts.join(' | ')}`);
    check((((await call('split_document', { mode: 'bookmarks', level: 2 })).data as any).parts as string[]).length === 4, 'a deeper level cuts at sub-bookmarks too');
    const whole = ctx.ws.get().bytes.length;
    const ss = await call('split_document', { mode: 'size', maxMb: (whole * 0.6) / 1048576, outputDir: 'boyut' });
    const files = await fs.readdir(path.join(out, 'boyut'));
    const sizes = await Promise.all(files.map(async (f) => (await fs.stat(path.join(out, 'boyut', f))).size));
    check(files.length >= 2 && sizes.every((x) => x <= whole * 0.6) && !(ss.data as any).over, `split by size: ${files.length} parts of ${sizes.map((x) => Math.round(x / 1024)).join(', ')} KB, limit ${Math.round(whole * 0.6 / 1024)} KB`);
    check(/alone are larger/.test((await call('split_document', { mode: 'size', maxMb: 0.0005 })).text), 'a page larger than the limit is a part of its own and is named');
    await call('split_document', { mode: 'size' }, true);
    const plain = (await call('get_text', { pages: '1' })).text;
    await call('add_watermark', { text: 'GİZLİ' });
    await call('add_header_footer', { header: { left: 'Üst bilgi' }, footer: { center: 'Sayfa {page} / {total}' } });
    await call('add_page_numbers', { position: 'top-right', format: 'No {page}' });
    const marked = (await call('get_text', { pages: '1' })).text;
    check(/GİZLİ/.test(marked) && /Üst bilgi/.test(marked) && /Sayfa 1 \//.test(marked) && /No 1/.test(marked), 'watermark, header, footer and page numbers are on the page');
    const fonts = ((await call('list_fonts', {})).data as any).fonts as any[];
    check(fonts.length === 2 && fonts.every((f) => f.pages.length === n) && fonts.some((f) => /Noto/i.test(f.name) && f.embedded) && fonts.some((f) => f.name === 'Helvetica' && !f.embedded), `fonts: ${fonts.map((f) => `${f.name} ${f.type}${f.subset ? ' subset' : ''}`).join('; ')}`);
    await call('add_header_footer', { footer: { center: 'Yeni alt bilgi {page}' }, replace: true });
    const again = (await call('get_text', { pages: '1' })).text;
    check(/Yeni alt bilgi 1/.test(again) && !/Sayfa 1 \//.test(again) && /Üst bilgi/.test(again), 'replace=true changes the footer and leaves the header');
    const rm = await call('remove_page_marks', { kinds: ['watermark'] });
    check((rm.data as any).removed.watermark === n && !/GİZLİ/.test((await call('get_text', { pages: '1' })).text) && /Üst bilgi/.test((await call('get_text', { pages: '1' })).text), `the watermark comes off alone: ${rm.text.split('\n')[0]}`);
    await call('remove_page_marks', {});
    const clean = (await call('get_text', { pages: '1' })).text;
    check(!/Üst bilgi|Yeni alt bilgi|No 1/.test(clean) && clean.replace(/\s+/g, ' ').trim() === plain.replace(/\s+/g, ' ').trim(), 'headers and footers come off and the page text is what it was');
    check(/nothing changed/.test((await call('remove_page_marks', {})).text), 'nothing left to remove is said, not done');
    await call('set_metadata', { title: 'Gizli başlık', author: 'Biri' });
    await call('add_note', { page: 1, x: 100, y: 100, text: 'iç not' });
    const dry = await call('sanitize', { dryRun: true });
    check(/metadata:Title/.test(dry.text) && /would stay/.test(dry.text) && ((await call('get_info', {})).data as any).metadata.title === 'Gizli başlık', `sanitize reports first and changes nothing: ${dry.text.split('\n').slice(1).join(' / ').slice(0, 160)}`);
    await call('close_document', {});
  }

  // the pictures already on a page: list, move, turn, replace, delete
  {
    await call('create_pdf', { pages: 2, name: 'resimli.pdf' });
    await call('add_text', { page: 1, x: 60, y: 60, text: 'Resimli sayfa' });
    await call('add_image', { pages: '1', path: 'page1.png', x: 100, y: 200, width: 200 });
    await call('add_image', { pages: '1', path: 'redacted.png', x: 350, y: 500, width: 100 });
    const l0 = ((await call('list_page_images', {})).data as any).images as any[];
    check(l0.length === 2 && Math.abs(l0[0].x - 100) < 0.5 && Math.abs(l0[0].y - 200) < 0.5 && Math.abs(l0[0].width - 200) < 0.5 && l0[0].angle === 0 && l0[0].ppi > 0 && l0[1].index === 1, `pictures on the page: ${l0.map((i) => `#${i.index} ${i.x},${i.y} ${i.width}×${i.height} ${i.ppi}ppi`).join(' | ')}`);
    const mv = ((await call('edit_page_image', { page: 1, index: 0, action: 'move', x: 40, y: 300, width: 100 })).data as any).image;
    check(Math.abs(mv.x - 40) < 0.5 && Math.abs(mv.y - 300) < 0.5 && Math.abs(mv.width - 100) < 0.5 && Math.abs(mv.height - l0[0].height / 2) < 0.5, `a picture moves and shrinks: ${mv.x},${mv.y} ${mv.width}×${mv.height}`);
    const rt = ((await call('edit_page_image', { page: 1, index: 0, action: 'rotate', angle: 90 })).data as any).image;
    check(rt.angle === 90 && Math.abs(rt.width - mv.height) < 0.5 && Math.abs(rt.height - mv.width) < 0.5 && Math.abs(rt.x + rt.width / 2 - (mv.x + mv.width / 2)) < 0.5, `a picture turns about its centre: ${rt.width}×${rt.height}, ${rt.angle}°`);
    const rp = ((await call('edit_page_image', { page: 1, index: 1, action: 'replace', path: 'page1.png' })).data as any).image;
    check(rp.pixelWidth === l0[0].pixelWidth && rp.x >= l0[1].x - 0.5 && rp.x + rp.width <= l0[1].x + l0[1].width + 0.5 && rp.y >= l0[1].y - 0.5 && rp.y + rp.height <= l0[1].y + l0[1].height + 0.5, `a picture is replaced inside the old one's box: ${JSON.stringify(rp)} in ${JSON.stringify(l0[1])} first ${l0[0].pixelWidth}`);
    await call('edit_page_image', { page: 1, index: 0, action: 'delete' });
    const l1 = ((await call('list_page_images', {})).data as any).images as any[];
    check(l1.length === 1 && l1[0].pixelWidth === l0[0].pixelWidth && /Resimli sayfa/.test((await call('get_text', { pages: '1' })).text), 'a picture is deleted and the text of the page stays');
    await call('edit_page_image', { page: 1, index: 5, action: 'delete' }, true);
    await call('edit_page_image', { page: 2, index: 0, action: 'rotate' }, true);
    await call('edit_page_image', { page: 1, index: 0, action: 'replace' }, true);
    await call('rotate_pages', { pages: '1', angle: 90 });
    const lr = ((await call('list_page_images', {})).data as any).images as any[];
    const mr = ((await call('edit_page_image', { page: 1, index: 0, action: 'move', x: 10, y: 20 })).data as any).image;
    check(Math.abs(mr.x - 10) < 0.5 && Math.abs(mr.y - 20) < 0.5 && Math.abs(mr.width - lr[0].width) < 0.5, `on a turned page the picture goes where it is told: ${mr.x},${mr.y}`);
    await call('save_pdf', { path: 'resimli-out.pdf' });
    await call('close_document', {});
  }

  // smaller files by smaller pictures: sampled down to what the page needs, text and layout untouched
  {
    await call('open_pdf', { path: 'resimli-out.pdf' });
    const big = await call('render_page', { page: 1, dpi: 300 });
    await fs.writeFile(path.join(out, 'buyuk.png'), (big as any).images[0].data);
    await call('close_document', {});
    await call('create_pdf', { pages: 2, name: 'agir.pdf' });
    await call('add_text', { page: 1, x: 40, y: 30, text: 'Ağır belge: başlık yazısı' });
    await call('add_image', { pages: '1', path: 'buyuk.png', x: 60, y: 80, width: 400 });
    await call('add_image', { pages: '2', path: 'buyuk.png', x: 60, y: 80, width: 200 });
    const before = ((await call('list_page_images', {})).data as any).images as any[];
    const size0 = ctx.ws.get().bytes.length;
    const dry = await call('reduce_images', { maxPpi: 100, dryRun: true });
    check((dry.data as any).changed.length === 2 && (dry.data as any).changed[0].pages.join() === '1' && ctx.ws.get().bytes.length === size0 && /nothing changed/.test(dry.text), `reduce pictures, dry run: ${dry.text.split('\n').slice(0, 2).join(' / ')}`);
    const red = await call('reduce_images', { maxPpi: 100 });
    const after = ((await call('list_page_images', {})).data as any).images as any[];
    const size1 = ctx.ws.get().bytes.length;
    // each picture keeps 100 pixels per inch at the size it is shown
    check(size1 < size0 * 0.7 && after.length === 2 && Math.abs(after[0].ppi - 100) <= 2 && Math.abs(after[1].ppi - 100) <= 2 && Math.abs(after[0].width - before[0].width) < 0.5 && Math.abs(after[1].x - before[1].x) < 0.5 && after[0].pixelWidth < before[0].pixelWidth / 2 && /Ağır belge/.test((await call('get_text', { pages: '1' })).text),
      `pictures sampled down, the page as it was: ${Math.round(size0 / 1024)} KB → ${Math.round(size1 / 1024)} KB, ${before[0].pixelWidth} → ${after[0].pixelWidth} px (${red.text.split('\n')[1]})`);
    check(/nothing changed/.test((await call('reduce_images', { maxPpi: 100 })).text), 'a second pass finds nothing left to reduce');
    await call('undo', {});
    check(ctx.ws.get().bytes.length === size0, 'reducing pictures can be undone');
    await call('close_document', {});
  }

  // layers shown and hidden; crooked scans straightened; text searched across the files of a folder
  {
    await fs.writeFile(path.join(out, 'katmanli.pdf'), await layeredDoc());
    await call('open_pdf', { path: 'katmanli.pdf' });
    const l0 = ((await call('list_layers', {})).data as any).layers as any[];
    check(l0.length === 2 && l0[0].name === 'Ölçüler' && l0[0].visible && l0[1].name === 'Notlar' && !l0[1].visible, `layers: ${l0.map((l) => `${l.name} ${l.visible ? 'on' : 'off'}`).join(', ')}`);
    const blue = async () => { const px = await ctx.engine!.renderPixels!(ctx.ws.get().bytes, 1, { dpi: 72 }); const i = (Math.round(px.height * 0.65) * px.width + Math.round(px.width * 0.7)) * 4; return px.data[i + 2] > 200 && px.data[i] < 60; };
    const red = async () => { const px = await ctx.engine!.renderPixels!(ctx.ws.get().bytes, 1, { dpi: 72 }); const i = (Math.round(px.height * 0.65) * px.width + Math.round(px.width * 0.23)) * 4; return px.data[i] > 200 && px.data[i + 2] < 60; };
    check(await red() && !(await blue()), 'a hidden layer is not drawn');
    const l1 = ((await call('set_layers', { show: ['Notlar'], hide: ['Ölçüler'] })).data as any).layers as any[];
    check(!l1[0].visible && l1[1].visible && !(await red()) && (await blue()), 'layers are shown and hidden, and the page is drawn that way');
    check((((await call('set_layers', { showAll: true })).data as any).layers as any[]).every((l) => l.visible) && (await red()) && (await blue()), 'showAll turns every layer on');
    await call('set_layers', { hide: ['yok'] }, true);
    await call('set_layers', {}, true);
    await call('close_document', {});

    await call('images_to_pdf', { paths: ['page1.png'], size: 'A4', name: 'egri.pdf' });
    check(/No page needs/.test((await call('deskew', { dryRun: true })).text), 'a straight scan needs no straightening');
    await call('edit_page_image', { page: 1, index: 0, action: 'rotate', angle: 3 });
    const dk = await call('deskew', { dryRun: true });
    const lean = (dk.data as any).pages[0];
    check(lean.turned && Math.abs(lean.angle - 3) < 0.4, `a scan turned by 3° is found leaning ${lean.angle}°`);
    await call('deskew', {});
    const again = ((await call('deskew', { dryRun: true })).data as any).pages[0];
    check(!again.turned && Math.abs(again.angle) < 0.3, `after straightening it leans ${again.angle}°`);
    await call('save_pdf', { path: 'ara/egri-duz.pdf' });
    await call('close_document', {});
    await call('text_to_pdf', { text: 'Bu belgede kira sözleşmesi geçmiyor.', name: 'bos.pdf' });
    await call('add_text', { page: 1, x: 60, y: 300, text: 'Depozito bedeli 5000 TL' });
    await call('save_pdf', { path: 'ara/depozito.pdf' });
    await call('close_document', {});
    await call('text_to_pdf', { text: 'Depozito iade edilir. Depozito faiz getirmez.', name: 'iki.pdf' });
    await call('save_pdf', { path: 'ara/iade.pdf' });
    await call('close_document', {});
    const sf = await call('search_folder', { folder: 'ara', query: 'depozito' });
    const files = (sf.data as any).files as any[];
    check((sf.data as any).searched === 3 && files.length === 2 && /iade\.pdf$/.test(files[0].file) && files[0].count === 2 && files[1].count === 1 && /5000/.test(files[1].hits[0].context), `search in a folder: ${sf.text.split('\n')[0]}`);
    check(/was not found/.test((await call('search_folder', { folder: 'ara', query: 'bulunmayan sözcük' })).text), 'a word that is nowhere is said so');
    await call('search_folder', { folder: 'ara', query: 'x', pattern: '*.docx' }, true);
  }

  // ---------------------------------------------------------------- text format: bold, italic, size, colour, alignment
  await call('text_to_pdf', { name: 'bicim.pdf', text: 'Başlık satırı burada\n\nİkinci paragraf.' });
  const fm1 = await call('replace_text', { find: 'Başlık satırı burada', replace: 'Başlık satırı burada', font: 'Times', bold: true, italic: true, size: 16, color: '#cc0000' });
  const fmm = (fm1.data as any)?.matches?.[0];
  check(fmm && /bold/i.test(fmm.font) && /italic|oblique/i.test(fmm.font) && fmm.size === 16 && fmm.color === '#cc0000', `replace_text writes the same words again bold, italic, larger and red: ${JSON.stringify(fmm && { font: fmm.font, size: fmm.size, color: fmm.color })}`);
  check(/Başlık satırı burada/.test((await call('get_text')).text), 'the re-formatted line still reads the same');
  const plainAgain = (await call('replace_text', { find: 'Başlık satırı burada', replace: 'Başlık', bold: false, italic: false })).data as any;
  check(plainAgain?.matches?.[0] && !/bold|italic|oblique/i.test(plainAgain.matches[0].font), `bold=false and italic=false write it plain: ${plainAgain?.matches?.[0]?.font}`);
  const fmBefore = ((await call('search_text', { query: 'İkinci paragraf.' })).data as any)?.hits?.[0]?.rects?.[0];
  await call('replace_text', { find: 'İkinci paragraf.', replace: 'Kısa', align: 'right' });
  const fmAfter = ((await call('search_text', { query: 'Kısa' })).data as any)?.hits?.[0]?.rects?.[0];
  check(fmBefore && fmAfter && Math.abs(fmAfter.x + fmAfter.width - (fmBefore.x + fmBefore.width)) < 2.5 && fmAfter.x > fmBefore.x + 10, `align=right ends the new text where the old one ended: ${fmBefore && Math.round(fmBefore.x + fmBefore.width)} → ${fmAfter && Math.round(fmAfter.x + fmAfter.width)}`);
  await call('undo');
  await call('replace_text', { find: 'İkinci paragraf.', replace: 'Kısa', align: 'center' });
  const fmMid = ((await call('search_text', { query: 'Kısa' })).data as any)?.hits?.[0]?.rects?.[0];
  check(fmBefore && fmMid && Math.abs(fmMid.x + fmMid.width / 2 - (fmBefore.x + fmBefore.width / 2)) < 2.5, 'align=center keeps the middle of the old text');
  await call('close_document', { doc: 'bicim.pdf' });

  // ---------------------------------------------------------------- tags and reading order
  await call('text_to_pdf', { name: 'etiket.pdf', text: '# Ana başlık\n\nBirinci paragraf burada.\n\nİkinci paragraf burada.\n\n- madde bir\n- madde iki' });
  await call('list_tags', {}, true);
  await call('auto_tag', { lang: 'tr-TR' });
  const tg0 = ((await call('list_tags')).data as any).tags as any[];
  const tgH = tg0.find((t) => t.type === 'H1'), tgP = tg0.filter((t) => t.type === 'P');
  check(tgH && /Ana başlık/.test(tgH.text ?? '') && tgP.length >= 2 && /Birinci paragraf/.test(tgP[0].text ?? '') && tgP[0].page === 1 && tg0.some((t) => t.type === 'L' && t.children >= 2), `list_tags reads the tags with their words: ${tg0.slice(0, 6).map((t) => `${t.id} ${t.type}`).join(', ')}`);
  const tgE = await call('edit_tag', { id: tgP[0].id, type: 'H2', alt: 'Giriş', lang: 'tr-TR' });
  const tg1 = ((await call('list_tags')).data as any).tags as any[];
  const tgC = tg1.find((t) => t.id === tgP[0].id);
  check(/P → H2/.test(tgE.text) && tgC?.type === 'H2' && tgC.alt === 'Giriş' && tgC.lang === 'tr-TR' && /Birinci paragraf/.test(tgC.text ?? ''), 'edit_tag changes the type and sets alternate text and language');
  await call('edit_tag', { id: tgP[1].id, move: 'up' });
  const tg2 = ((await call('list_tags')).data as any).tags as any[];
  check(/İkinci paragraf/.test(tg2.find((t) => t.id === tgP[0].id)?.text ?? '') && /Birinci paragraf/.test(tg2.find((t) => t.id === tgP[1].id)?.text ?? ''), 'edit_tag move=up changes the reading order');
  const tgL = tg2.find((t) => t.type === 'L');
  const tgN = tg2.length;
  await call('edit_tag', { id: tgL.id, unwrap: true });
  const tg3 = ((await call('list_tags')).data as any).tags as any[];
  check(tg3.length === tgN - 1 && !tg3.some((t) => t.type === 'L') && tg3.filter((t) => t.type === 'LI').length >= 2 && tg3.some((t) => /madde bir/.test(t.text ?? '')), 'edit_tag unwrap takes the tag away and keeps what was inside it');
  const tgLeaf = tg3.find((t) => /madde iki/.test(t.text ?? ''));
  await call('edit_tag', { id: tgLeaf.id, unwrap: true });
  const tg4 = ((await call('list_tags')).data as any).tags as any[];
  check(tg4.length === tg3.length - 1 && tg4.some((t) => /madde iki/.test(t.text ?? '')), 'unwrapping a tag that holds page content hands the content to the tag around it');
  check(/madde iki/.test((await call('get_text')).text) && !(await call('check_accessibility')).isError, 'the document still reads and checks after the tag changes');
  check(((await call('list_tags', { pages: '1', text: false })).data as any).tags.every((t: any) => t.text === undefined), 'list_tags without words');
  await call('edit_tag', { id: '99.99', type: 'P' }, true);
  await call('edit_tag', { id: tg4[0].id }, true);
  await call('close_document', { doc: 'etiket.pdf' });

  await secureTests(call, check, ctx, out);
  await hostileTests(check, ctx.engine!);
  await cleanSecTests(call, check, ctx, out);
  await sigSecTests(call, check, ctx, out);
  await roadmapTests(call, check, ctx, out);

  await otherAlphabets(ctx, call, check);

  const untested = tools.map((t) => t.name).filter((n) => !used.has(n) && n !== 'ocr');
  check(untested.length === 0, `all tools exercised${untested.length ? ` (missing: ${untested.join(', ')})` : ''}`);
  console.log(`\n${failures ? `${failures} FAILURE(S)` : 'ALL PASSED'} — ${tools.length} tools — output in ${out}`);
  process.exit(failures ? 1 : 0);
}

/** Local RFC 3161 time-stamp authority: answers time-stamp queries with a token signed by a throwaway key. */
function mockTsa() {
  const keys = forge.pki.rsa.generateKeyPair({ bits: 2048 });
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey; cert.serialNumber = '0a1b2c';
  cert.validity.notBefore = new Date(Date.now() - 86400e3); cert.validity.notAfter = new Date(Date.now() + 365 * 86400e3);
  const attrs = [{ name: 'commonName', value: 'Mock TSA' }];
  cert.setSubject(attrs); cert.setIssuer(attrs);
  cert.setExtensions([{ name: 'extKeyUsage', timeStamping: true, critical: true }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  let calls = 0;
  const http = async (url: string, body: Uint8Array, type: string) => {
    if (type !== 'application/timestamp-query') throw new Error(`mock: no network for ${url}`);
    calls++;
    const req = pades.fromDer(pades.latin1(body));
    const k = req.value as forge.asn1.Asn1[];
    const nonce = k.find((x, i) => i > 1 && x.type === forge.asn1.Type.INTEGER);
    const tst = pades.seq(pades.int(1), pades.oid('1.2.3.4.1'), k[1], pades.int(calls), forge.asn1.create(0, forge.asn1.Type.GENERALIZEDTIME, false, forge.asn1.dateToGeneralizedTime(new Date())), ...(nonce ? [nonce] : []));
    const tok = pades.buildSignedData({ key: keys.privateKey, cert, eContent: { type: pades.OID.tstInfo, der: pades.der(tst) } } as any);
    return pades.fromLatin1(pades.der(pades.seq(pades.seq(pades.int(0)), pades.fromDer(tok.der))));
  };
  return { http, calls: () => calls };
}

main().catch((e) => { console.error(e); process.exit(1); });
