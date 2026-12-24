/* Tests for what sanitize and redact must leave nothing of: scripts wherever they hang, and the hidden data beside the pages. Called from run.ts. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, PDFStream, PDFString, StandardFonts, decodePDFRawStream } from '@cantoo/pdf-lib';
import type { ToolContext, ToolResult } from '@ustapdf/core';

type Call = (name: string, args?: Record<string, unknown>, expectError?: boolean) => Promise<ToolResult>;
type Check = (cond: boolean, msg: string) => void;

const N = (k: string) => PDFName.of(k);

/** Everything a file holds, as text: every object as it is written, and every stream decoded. */
async function dump(bytes: Uint8Array): Promise<string> {
  const d = await PDFDocument.load(bytes, { updateMetadata: false });
  const parts: string[] = [Buffer.from(bytes).toString('latin1')];
  for (const [, o] of d.context.enumerateIndirectObjects()) {
    if (o instanceof PDFStream) {
      parts.push(o.dict.toString());
      if (o instanceof PDFRawStream) { try { parts.push(Buffer.from(decodePDFRawStream(o).decode()).toString('latin1')); } catch { /* an image */ } }
    } else parts.push(o.toString());
  }
  return parts.join('\n');
}

export async function cleanSecTests(call: Call, check: Check, ctx: ToolContext, out: string) {
  // ---------------------------------------------------------------- sanitize: scripts wherever show_javascript finds them, and hidden data
  {
    const d = await PDFDocument.create();
    const font = await d.embedFont(StandardFonts.Helvetica);
    const p1 = d.addPage([400, 400]);
    const p2 = d.addPage([400, 400]);
    p1.drawText('Temiz sayfa metni', { x: 20, y: 360, size: 14, font });
    p2.drawText('Ikinci sayfa', { x: 20, y: 360, size: 14, font });
    const c = d.context;
    const js = (src: string) => c.obj({ Type: 'Action', S: 'JavaScript', JS: PDFString.of(src) });
    const uri = (extra: Record<string, unknown> = {}) => c.obj({ Type: 'Action', S: 'URI', URI: PDFString.of('https://example.com/'), ...extra } as any);
    const goTo = (page: PDFRef) => c.obj({ Type: 'Action', S: 'GoTo', D: [page, 'Fit'] });

    // a field with a value under a parent field that carries the script; calculation order; XFA
    const form = d.getForm();
    const tf = form.createTextField('musteri.ad');
    tf.setText('Ayse');
    tf.addToPage(p1, { x: 20, y: 300, width: 150, height: 20, font });
    const parent = tf.acroField.dict.lookup(N('Parent'), PDFDict);
    parent.set(N('AA'), c.obj({ C: c.register(js('PARENTCALC_1();')) }));
    form.acroForm.dict.set(N('CO'), c.obj([tf.acroField.ref]));
    form.acroForm.dict.set(N('XFA'), c.register(c.stream('<xdp:xdp><script>XFASECRET_1()</script></xdp:xdp>')));

    // links whose first action is harmless and whose /Next is not: one action, an array, nested
    const link1 = c.obj({ Type: 'Annot', Subtype: 'Link', Rect: [20, 250, 120, 270], A: uri({ Next: c.register(js('NEXTSINGLE_1();')) }) });
    const link2 = c.obj({ Type: 'Annot', Subtype: 'Link', Rect: [20, 220, 120, 240], A: uri({ Next: [goTo(p2.ref), c.register(js('NEXTARRAY_1();')), uri({ Next: js('NEXTNESTED_1();') })] }) });
    const link3 = c.obj({ Type: 'Annot', Subtype: 'Link', Rect: [20, 190, 120, 210], Dest: [p2.ref, 'Fit'] });
    // a 3D model whose stream starts a script
    const onInst = c.register(c.stream('ONINSTANTIATE_1();'));
    const model = c.register(c.stream('U3D', { Type: '3D', Subtype: 'U3D', OnInstantiate: onInst, Metadata: c.register(c.stream('<x:xmpmeta>MODELXMP_1</x:xmpmeta>', { Type: 'Metadata', Subtype: 'XML' })) }));
    const three = c.obj({ Type: 'Annot', Subtype: '3D', Rect: [200, 200, 300, 300], '3DD': model });
    const annots = p1.node.Annots()!;
    for (const a of [link1, link2, link3, three]) annots.push(c.register(a));

    // bookmarks: one runs a script (click and /AA), one only goes to page 2
    const rootRef = c.nextRef(), b1 = c.nextRef(), b2 = c.nextRef();
    c.assign(b1, c.obj({ Title: PDFString.of('Betik'), Parent: rootRef, Next: b2, A: js('OUTLINEJS_1();'), AA: { O: js('OUTLINEAA_1();') } }));
    c.assign(b2, c.obj({ Title: PDFString.of('Git'), Parent: rootRef, Prev: b1, A: goTo(p2.ref) }));
    c.assign(rootRef, c.obj({ Type: 'Outlines', First: b1, Last: b2, Count: 2 }));
    d.catalog.set(N('Outlines'), rootRef);

    // hidden data: a made-up Info entry, XMP on a page, private program data, a thumbnail
    ((d as any).getInfoDict() as PDFDict).set(N('SirketIci'), PDFString.of('INFOSECRET_1'));
    p1.node.set(N('Metadata'), c.register(c.stream('<x:xmpmeta>PAGEXMP_1</x:xmpmeta>', { Type: 'Metadata', Subtype: 'XML' })));
    const piece = (mark: string) => c.obj({ Uygulama: { LastModified: PDFString.of('D:20240101000000Z'), Private: { Not: PDFString.of(mark) } } });
    d.catalog.set(N('PieceInfo'), piece('PIECECATALOG_1'));
    p1.node.set(N('PieceInfo'), c.register(piece('PIECEPAGE_1')));
    p1.node.set(N('Thumb'), c.register(c.stream(new Uint8Array([200]), { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, ColorSpace: 'DeviceGray', BitsPerComponent: 8, Iz: PDFString.of('THUMBMARK_1') })));
    await fs.writeFile(path.join(out, 'kirli.pdf'), await d.save({ useObjectStreams: false }));

    const marks = ['PARENTCALC_1', 'XFASECRET_1', 'NEXTSINGLE_1', 'NEXTARRAY_1', 'NEXTNESTED_1', 'ONINSTANTIATE_1', 'MODELXMP_1', 'OUTLINEJS_1', 'OUTLINEAA_1', 'INFOSECRET_1', 'PAGEXMP_1', 'PIECECATALOG_1', 'PIECEPAGE_1', 'THUMBMARK_1'];
    const keys = /\/(AA|CO|XFA|OnInstantiate|PieceInfo|Thumb|Metadata|JS|JavaScript|SirketIci)(?![A-Za-z])/g;
    const before = await dump(await fs.readFile(path.join(out, 'kirli.pdf')));
    check(marks.every((m) => before.includes(m)), 'the test document carries every script and hidden item');

    await call('open_pdf', { path: 'kirli.pdf' });
    const shown = await call('show_javascript');
    const scripts = ((shown.data as any)?.scripts ?? []) as { location: string; trigger: string; source: string }[];
    const has = (src: string, loc: RegExp) => scripts.some((s) => s.source.includes(src) && loc.test(s.location));
    check(has('PARENTCALC_1', /field 'musteri'/), 'show_javascript: script on a parent field');
    check(has('NEXTSINGLE_1', /page 1, Link/) && has('NEXTARRAY_1', /page 1, Link/) && has('NEXTNESTED_1', /page 1, Link/), 'show_javascript: scripts behind /Next of a harmless action (one, array, nested)');
    check(has('OUTLINEJS_1', /bookmark 'Betik'/) && has('OUTLINEAA_1', /bookmark 'Betik'/), 'show_javascript: scripts on a bookmark');
    check(has('ONINSTANTIATE_1', /page 1, 3D/), 'show_javascript: start-up script of a 3D model');
    check(scripts.length === 7, `show_javascript lists each script once (${scripts.length})`);

    const dry = await call('sanitize', { dryRun: true, metadata: false });
    const stay = ((dry.data as any)?.wouldStay ?? []) as string[];
    check(['pieceInfo', 'thumbnails', 'objectMetadata', 'metadata:SirketIci'].every((k) => stay.includes(k)) && !stay.some((k) => /action|Actions|xfa|calculationOrder|3dScript/.test(k)), `dry run names the hidden data that metadata=false would keep (${stay.join(', ')})`);

    const san = await call('sanitize');
    // (no 'xfa' in the list: the PDF library drops /XFA whenever it opens a file, so it is gone before sanitize looks; the checks below prove it is not in the result)
    check(['fieldActions', 'calculationOrder', 'action:JavaScript', 'bookmarkActions', '3dScript', 'metadata:SirketIci', 'objectMetadata', 'pieceInfo', 'thumbnails'].every((k) => san.text.includes(k)), `sanitize says what it removed: ${san.text.split('\n').pop()?.slice(0, 400)}`);
    const after = await call('show_javascript');
    check(/no JavaScript/.test(after.text) && ((after.data as any)?.scripts ?? []).length === 0, 'show_javascript finds nothing after sanitize');
    await call('save_pdf', { path: 'kirli-temiz.pdf' });
    const savedBytes = await fs.readFile(path.join(out, 'kirli-temiz.pdf'));
    const text = await dump(savedBytes);
    const left = marks.filter((m) => text.includes(m));
    check(!left.length, `no script text or hidden data is left in the saved file (${left.join(', ') || 'none'})`);
    const leftKeys = [...new Set(text.match(keys) ?? [])];
    check(!leftKeys.length, `none of the keys is left in the saved file (${leftKeys.join(', ') || 'none'})`);

    // what must stay: the page text, the field and its value, the bookmarks, plain navigation, the links
    const s = await PDFDocument.load(savedBytes, { updateMetadata: false });
    check(/Temiz sayfa metni/.test((await call('get_text', { pages: '1' })).text), 'the page text is still there');
    check(s.getForm().getTextField('musteri.ad').getText() === 'Ayse', 'the form field keeps its value');
    const ol = ((await call('get_outline')).data as any)?.outline ?? (await call('get_outline')).data;
    const flat = JSON.stringify(ol);
    check(/"title":"Betik"/.test(flat) && /"title":"Git","page":2/.test(flat), `both bookmarks stay and the plain one still goes to page 2 (${flat.slice(0, 120)})`);
    const look = (o: unknown) => (o instanceof PDFRef ? s.context.lookup(o) : o);
    const first = s.catalog.lookup(N('Outlines'), PDFDict).lookup(N('First'), PDFDict);
    const second = first.lookup(N('Next'), PDFDict);
    check(!first.has(N('A')) && second.lookup(N('A'), PDFDict).get(N('S')) === N('GoTo'), 'the script bookmark lost its action, the GoTo bookmark kept it');
    const links = s.getPage(0).node.Annots()!.asArray().map(look).filter((a): a is PDFDict => a instanceof PDFDict && a.get(N('Subtype')) === N('Link'));
    const a1 = links[0]?.lookupMaybe(N('A'), PDFDict), a2 = links[1]?.lookupMaybe(N('A'), PDFDict);
    const next2 = a2?.lookupMaybe(N('Next'), PDFArray)?.asArray().map(look) as PDFDict[] | undefined;
    check(links.length === 3 && a1?.get(N('S')) === N('URI') && !a1.has(N('Next')), 'a link keeps its harmless action and loses the script behind it');
    check(a2?.get(N('S')) === N('URI') && next2?.length === 2 && next2[0].get(N('S')) === N('GoTo') && next2[1].get(N('S')) === N('URI') && !next2[1].has(N('Next')), 'in an array of next actions only the scripts go');
    check(links[2].has(N('Dest')), 'a link to a page is untouched');
    check(s.getPage(0).node.Annots()!.asArray().map(look).some((a) => a instanceof PDFDict && a.get(N('Subtype')) === N('3D')), 'the 3D model itself stays');
    await call('close_document');
  }

  // ---------------------------------------------------------------- redact: a page's thumbnail and private data go with what is removed
  {
    const d = await PDFDocument.create();
    const font = await d.embedFont(StandardFonts.Helvetica);
    const c = d.context;
    ['Birinci GIZLIKELIME satir', 'Ikinci GIZLIKELIME satir', 'Dokunulmayan sayfa'].forEach((t, i) => {
      const p = d.addPage([400, 300]);
      p.drawText(t, { x: 30, y: 200, size: 16, font });
      p.node.set(N('Thumb'), c.register(c.stream(new Uint8Array([90]), { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, ColorSpace: 'DeviceGray', BitsPerComponent: 8, Iz: PDFString.of(`ESKIKUCUK_${i + 1}`) })));
      p.node.set(N('PieceInfo'), c.register(c.obj({ Uygulama: { Private: { Not: PDFString.of(`ESKIOZEL_${i + 1}`) } } })));
    });
    await fs.writeFile(path.join(out, 'kucuk-resimli.pdf'), await d.save());
    await call('open_pdf', { path: 'kucuk-resimli.pdf' });
    const state = async () => {
      const bytes = ctx.ws.get().bytes;
      const s = await PDFDocument.load(bytes, { updateMetadata: false });
      const all = await dump(bytes);
      return s.getPages().map((p, i) => `${p.node.has(N('Thumb')) ? 'T' : '-'}${p.node.has(N('PieceInfo')) ? 'P' : '-'}${all.includes(`ESKIKUCUK_${i + 1}`) ? 't' : '-'}${all.includes(`ESKIOZEL_${i + 1}`) ? 'p' : '-'}`).join(' ');
    };
    check(await state() === 'TPtp TPtp TPtp', 'every page starts with a thumbnail and private data');
    const r1 = await call('redact', { query: 'GIZLIKELIME', pages: '1' });
    check(((r1.data as any)?.pictures ?? []).length === 0, 'page 1 is redacted by taking the text out');
    const s1 = await state();
    check(s1 === '---- TPtp TPtp', `text redaction drops the page's thumbnail and private data, and only that page's (${s1})`);
    const r2 = await call('redact', { query: 'GIZLIKELIME', pages: '2', picture: true });
    check(((r2.data as any)?.pictures ?? []).some((x: any) => x.page === 2), 'page 2 is redacted as a picture');
    const s2 = await state();
    check(s2 === '---- ---- TPtp', `picture redaction drops them too; the untouched page keeps its own (${s2})`);
    check(!/GIZLIKELIME/.test((await call('get_text')).text) && /Dokunulmayan/.test((await call('get_text')).text), 'the word is gone, the other page is as it was');
    await call('close_document');
  }
}
