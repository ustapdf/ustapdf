/* Tests for the roadmap tools (#13–#22). Called from run.ts with its call/check helpers. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { PDFDocument, PDFName, PDFString, PDFHexString, degrees, rgb } from '@cantoo/pdf-lib';
import type { ToolContext, ToolResult } from '@ustapdf/core';

type Call = (name: string, args?: Record<string, unknown>, expectError?: boolean) => Promise<ToolResult>;
type Check = (cond: boolean, msg: string) => void;

export async function roadmapTests(call: Call, check: Check, ctx: ToolContext, out: string) {
  // ---------------------------------------------------------------- #19 show_javascript
  {
    const d = await PDFDocument.create();
    const p = d.addPage([300, 300]);
    p.drawText('Betikli belge', { x: 20, y: 250, size: 14 });
    const c = d.context;
    const js = (src: string) => c.obj({ Type: 'Action', S: 'JavaScript', JS: PDFHexString.fromText(src) });
    const named = c.obj({ Names: [PDFString.of('baslat'), c.register(js('app.alert("Merhaba");'))] });
    d.catalog.set(PDFName.of('Names'), c.obj({ JavaScript: c.register(named) }));
    d.catalog.set(PDFName.of('OpenAction'), c.register(js('this.print();')));
    p.node.set(PDFName.of('AA'), c.obj({ O: c.register(js('console.println("sayfa");')) }));
    const link = c.obj({ Type: 'Annot', Subtype: 'Link', Rect: [10, 10, 100, 40], A: c.obj({ S: 'Launch', F: PDFString.of('calc.exe') }) });
    p.node.set(PDFName.of('Annots'), c.obj([c.register(link)]));
    await fs.writeFile(path.join(out, 'betikli.pdf'), await d.save());
    await call('open_pdf', { path: 'betikli.pdf' });
    const r = await call('show_javascript');
    const found = (r.data as any)?.scripts ?? [];
    check(found.length === 4, `show_javascript finds named, open, page and launch actions (${found.length})`);
    check(/named script 'baslat'/.test(r.text) && /app\.alert\("Merhaba"\)/.test(r.text), 'named script listed with its source');
    check(/when the document opens/.test(r.text) && /when the page opens/.test(r.text) && /Launch — page 1, Link — when clicked\n\s+calc\.exe/.test(r.text), 'triggers and locations are named');
    await call('sanitize', { javascript: true });
    check(/no JavaScript/.test((await call('show_javascript')).text), 'nothing left after sanitize');
    await call('close_document');
  }

  // ---------------------------------------------------------------- #13 remove_blank_pages
  {
    const d = await PDFDocument.create();
    d.addPage([300, 400]).drawText('Birinci sayfa', { x: 20, y: 350, size: 14 });
    d.addPage([300, 400]); // empty
    const scan = d.addPage([300, 400]); // scanned look: grey paper and a speck of dust
    scan.drawRectangle({ x: 0, y: 0, width: 300, height: 400, color: rgb(0.93, 0.92, 0.9) });
    scan.drawCircle({ x: 150, y: 200, size: 0.6, color: rgb(0.3, 0.3, 0.3) });
    d.addPage([300, 400]).drawRectangle({ x: 40, y: 80, width: 200, height: 150, borderColor: rgb(0, 0, 0), borderWidth: 2 }); // a drawing, no text
    d.addPage([300, 400]).drawText('Son', { x: 20, y: 350, size: 14 });
    await fs.writeFile(path.join(out, 'bosluklu.pdf'), await d.save());
    await call('open_pdf', { path: 'bosluklu.pdf' });
    const dry = await call('remove_blank_pages', { dryRun: true });
    check(((dry.data as any)?.blank ?? []).map((b: any) => b.page).join() === '2,3' && ctx.ws.get().pageCount === 5, `dry run lists the empty and the grey scanned page only (${((dry.data as any)?.blank ?? []).map((b: any) => b.page)})`);
    await call('remove_blank_pages');
    check(ctx.ws.get().pageCount === 3, 'blank pages removed, drawing kept');
    check(/No blank pages/.test((await call('remove_blank_pages')).text), 'second run finds none');
    await call('close_document');
  }

  // ---------------------------------------------------------------- #15 booklet, #16 overlay_pdf
  {
    const d = await PDFDocument.create();
    for (let i = 1; i <= 6; i++) d.addPage([300, 420]).drawText(`Sayfa ${i}`, { x: 100, y: 200, size: 20 });
    d.getPage(4).setRotation(degrees(90)); // a rotated page must still come out upright
    await fs.writeFile(path.join(out, 'kitap.pdf'), await d.save());
    await call('open_pdf', { path: 'kitap.pdf' });
    const b = await call('booklet');
    check(/2 sheet\(s\)/.test(b.text) && /2 blank page/.test(b.text) && ctx.ws.get().pageCount === 4, 'booklet: 6 pages → 2 sheets (4 sides), 2 blanks');
    const where = async (q: string) => { const h = ((await call('search_text', { query: q })).data as any).hits[0]; return h ? { page: h.page, x: h.rects[0].x } : undefined; };
    const s1 = await where('Sayfa 1'), s2 = await where('Sayfa 2'), s3 = await where('Sayfa 3'), s6 = await where('Sayfa 6'), s4 = await where('Sayfa 4');
    const half = (ctx.ws.get().bytes && 300); // sheet is 600 wide: left half < 300
    check(s1?.page === 1 && s1.x > half && s2?.page === 2 && s2.x < half, 'sheet 1: page 1 on the front right, page 2 on the back left');
    check(s6?.page === 3 && s6.x < half && s3?.page === 3 && s3.x > half && s4?.page === 4 && s4.x < half, 'sheet 2: 6 | 3 on the front, 4 | 5 on the back');
    // page 5 is rotated 90°: shown with vertical text in a viewer, and so on its sheet
    const r5 = ((await call('search_text', { query: 'Sayfa 5' })).data as any).hits[0]?.rects[0];
    check(!!r5 && r5.height > r5.width * 2, `rotated page 5 keeps its displayed orientation on the sheet (${r5 && `${r5.width}x${r5.height}`})`);
    await call('close_document'); await call('close_document');

    // letterhead under every page, a stamp over page 2 only through page-by-page
    const head = await PDFDocument.create();
    const hp = head.addPage([300, 420]);
    hp.drawRectangle({ x: 0, y: 380, width: 300, height: 40, color: rgb(0.1, 0.3, 0.7) });
    hp.drawText('ANTET', { x: 20, y: 392, size: 16, color: rgb(1, 1, 1) });
    await fs.writeFile(path.join(out, 'antet.pdf'), await head.save());
    const body = await PDFDocument.create();
    for (let i = 1; i <= 3; i++) { const p = body.addPage([300, 420]); p.drawRectangle({ x: 0, y: 0, width: 300, height: 420, color: rgb(1, 1, 1), opacity: 0 }); p.drawText(`Metin ${i}`, { x: 20, y: 200, size: 14 }); }
    body.getPage(2).setRotation(degrees(90));
    await fs.writeFile(path.join(out, 'govde.pdf'), await body.save());
    await call('open_pdf', { path: 'govde.pdf' });
    const ov = await call('overlay_pdf', { source: 'antet.pdf', position: 'under' });
    check(/Under page\(s\) 1, 2, 3/.test(ov.text), 'letterhead underlaid on all pages');
    const hit = ((await call('search_text', { query: 'ANTET' })).data as any);
    check(hit.count === 3, 'letterhead text on every page');
    // on the rotated page the letterhead must still be at the visual top
    const h3 = hit.hits.find((h: any) => h.page === 3);
    check(!!h3 && h3.rects[0].y < 80, `letterhead is at the top of the rotated page too (y=${h3?.rects[0].y})`);
    // underlay: the page's own drawing comes after (above) the letterhead in the content
    const px = await ctx.engine!.renderPixels!(ctx.ws.get().bytes, 1, { dpi: 72 });
    const at = (x: number, y: number) => { const i = (y * px.width + x) * 4; return [px.data[i], px.data[i + 1], px.data[i + 2]]; };
    const blue = at(200, 10);
    check(blue[2] > 150 && blue[0] < 80, `letterhead colour visible (${blue})`);
    check(/ANTET/.test((await call('get_text', { pages: '1' })).text), 'underlay keeps text extractable');
    const bad = await call('overlay_pdf', { source: 'antet.pdf', sourcePage: 3 }, true);
    check(/1 page/.test(bad.text), 'missing sourcePage is explained');
    await call('close_document');
  }

  // ---------------------------------------------------------------- #22 more image formats
  {
    const fx = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'fixtures');
    for (const f of await fs.readdir(fx)) await fs.copyFile(path.join(fx, f), path.join(out, f));
    await call('images_to_pdf', { paths: ['faks-g4.tif'], name: 'faks.pdf' });
    const fd = ctx.ws.get();
    check(fd.pageCount === 2, 'multi-page TIFF → one page per TIFF page');
    check(fd.bytes.byteLength < 6000, `CCITT G4 scan kept as it is (${fd.bytes.byteLength} bytes for 2 pages)`);
    const info = await call('get_info');
    check(/288 ?x ?396|288×396|288 × 396/.test(info.text), `200 dpi scan → real paper size 288x396 pt (${/\d+(\.\d+)? ?[x×] ?\d+(\.\d+)?/.exec(info.text)?.[0]})`);
    const fpx = await ctx.engine!.renderPixels!(fd.bytes, 2, { dpi: 72 });
    const dark = (x: number, y: number) => { const i = (y * fpx.width + x) * 4; return fpx.data[i] < 160; };
    // bar at 50–150 px, first ruled line at 400 px (200 dpi → 144 pt), in the second strip
    check(dark(100, 30) && !dark(100, 100) && dark(100, 144), 'fax page 2 draws (black bar, white gap, ruled line) across both strips');
    const colour = async (file: string) => {
      const r = await call('images_to_pdf', { paths: [file], name: `${file}.pdf` });
      const px = await ctx.engine!.renderPixels!(ctx.ws.get().bytes, 1, { dpi: 72 });
      const at = (x: number, y: number) => { const i = (y * px.width + x) * 4; return [px.data[i], px.data[i + 1], px.data[i + 2]]; };
      const tl = at(Math.round(px.width * 0.25), Math.round(px.height * 0.25)), br = at(Math.round(px.width * 0.75), Math.round(px.height * 0.75));
      const ok = tl[0] > 150 && tl[2] < 90 && br[2] > 150 && br[0] < 90;
      check(!r.isError && ok, `${file}: colours right (${tl} / ${br})`);
    };
    for (const f of ['renk-lzw.tif', 'renk-packbits.tif', 'renk-jpeg.tif', 'renk-8bit.bmp', 'renk-24bit.bmp', 'renk.webp', 'renk.gif']) await colour(f);
    check((await call('images_to_pdf', { paths: ['bosluklu.pdf'] }, true)).isError === true, 'a non-image is refused');
    // export: multi-page TIFF and WEBP, and back again
    await call('select_document', { doc: 'faks.pdf' });
    const ex = await call('export_images', { format: 'tiff', dpi: 100 });
    check(/faks\.tif/.test(ex.text) && ((ex.data as any)?.files?.length === 1), 'TIFF export writes one multi-page file');
    await call('images_to_pdf', { paths: ['faks.tif'], name: 'geri.pdf' });
    check(ctx.ws.get().pageCount === 2, 'exported TIFF reads back with both pages');
    const gi = await call('get_info');
    check(/288 ?x ?396|288×396|288 × 396/.test(gi.text), 'exported TIFF keeps its resolution (same paper size)');
    await call('select_document', { doc: 'faks.pdf' });
    const wp = await call('export_images', { format: 'webp', pages: '1', dpi: 60 });
    const wbytes = await fs.readFile(path.join(out, 'faks-p001.webp'));
    check(!wp.isError && wbytes.subarray(8, 12).toString() === 'WEBP', 'WEBP export');
    for (let i = 0; i < 11; i++) await callClose();
    async function callClose() { if (ctx.ws.list().length) await call('close_document'); }
  }

  // ---------------------------------------------------------------- #21 suggest_file_name
  {
    await call('text_to_pdf', { text: '# KİRA SÖZLEŞMESİ\n\nDüzenleme tarihi: 19.12.2026\n\nKiraya veren ile kiracı arasında, kira bedeli her ay fatura karşılığı ödenir. Önceki sözleşme 01.01.2020 tarihlidir.', name: 'scan_0001.pdf' });
    const s1 = await call('suggest_file_name');
    check((s1.data as any).suggestions[0]?.name === '2026-12-19 Kira Sözleşmesi.pdf', `type and labelled date (${(s1.data as any).suggestions[0]?.name})`);
    const s2 = await call('suggest_file_name', { ascii: true, lang: 'en', apply: true });
    check(ctx.ws.get().name === '2026-12-19 Lease Agreement.pdf' && /Renamed/.test(s2.text), `apply renames, English names (${ctx.ws.get().name})`);
    await call('text_to_pdf', { text: '# Proje Yol Haritası: Çeyrek Hedefleri\n\nAnkara, 5 Mart 2027\n\nBu belge ekibin önümüzdeki dönem planını özetler.', name: 'belge1.pdf' });
    const s3 = await call('suggest_file_name', { ascii: true });
    check((s3.data as any).suggestions[0]?.name === '2027-03-05 Proje Yol Haritasi Ceyrek Hedefleri.pdf', `heading and written date, unsafe ':' removed, ascii (${(s3.data as any).suggestions[0]?.name})`);
    await call('close_document'); await call('close_document');
  }

  // ---------------------------------------------------------------- #14 auto_rotate
  {
    await call('create_pdf', { pages: 1, name: 'bos-dondur.pdf' });
    const blank = await call('auto_rotate', { dryRun: true });
    check(/upright/.test(blank.text), 'auto_rotate leaves a blank page alone (no OCR needed)');
    await call('close_document');
    if (process.env.USTAPDF_TEST_OCR) {
      const para = 'Bu sayfa taranmış bir belgeyi temsil eder. Satırlar okunabilir olmalıdır ki karakter tanıma doğru yönü bulabilsin. Türkçe ve İngilizce sözcükler birlikte kullanılır.';
      await call('text_to_pdf', { text: [1, 2, 3].map((n) => `# Sayfa ${n}\n\n${para}\n\n${para}\n\n${para}`).join('\n\n\f'), name: 'egik.pdf', fontSize: 14 });
      await call('compress_as_images', { dpi: 150 });
      await call('rotate_pages', { pages: '2', angle: 90 });
      await call('rotate_pages', { pages: '3', angle: 180 });
      const t0 = Date.now();
      const ar = await call('auto_rotate', { dryRun: true });
      const res = ((ar.data as any)?.pages ?? []).map((p: any) => `${p.page}:${p.rotate}${p.sure ? '' : '?'}`).join(' ');
      check(res === '1:0 2:270 3:180', `orientation found: ${res} in ${Date.now() - t0} ms (${JSON.stringify(((ar.data as any)?.pages ?? []).map((p: any) => p.scores))})`);
      await call('auto_rotate');
      const again = ((await call('auto_rotate', { dryRun: true })).data as any).pages.map((p: any) => p.rotate).join();
      check(again === '0,0,0', 'all pages upright afterwards');
      await call('close_document');
    }
  }

  // ---------------------------------------------------------------- #17 adjust_colors
  {
    const d = await PDFDocument.create();
    const p = d.addPage([200, 200]);
    p.drawRectangle({ x: 0, y: 100, width: 100, height: 100, color: rgb(0.9, 0.1, 0.1) }); // red, top left
    p.drawRectangle({ x: 100, y: 0, width: 100, height: 100, color: rgb(0.1, 0.2, 0.9) }); // blue, bottom right
    p.drawText('Renk', { x: 110, y: 150, size: 20, color: rgb(0, 0.5, 0) });
    await fs.writeFile(path.join(out, 'renkli.pdf'), await d.save());
    await call('open_pdf', { path: 'renkli.pdf' });
    const px = async () => {
      const r = await ctx.engine!.renderPixels!(ctx.ws.get().bytes, 1, { dpi: 72 });
      return (x: number, y: number) => { const i = (y * r.width + x) * 4; return [r.data[i], r.data[i + 1], r.data[i + 2]]; };
    };
    const grey = (c: number[]) => Math.max(...c) - Math.min(...c) < 8;
    await call('adjust_colors', { grayscale: true });
    let at = await px();
    check(grey(at(50, 50)) && grey(at(150, 150)) && at(50, 50)[0] < 160 && at(150, 150)[0] < 120 && at(150, 20)[0] > 245, `grayscale keeps brightness, drops colour (${at(50, 50)} / ${at(150, 150)} / paper ${at(150, 20)})`);
    check(/Renk/.test((await call('get_text')).text), 'vector method keeps the text');
    await call('undo');
    await call('adjust_colors', { invert: true });
    at = await px();
    check(at(150, 20)[0] < 10 && at(50, 50)[1] > 200 && at(50, 50)[0] < 60, `invert: paper black, red becomes cyan (${at(150, 20)} / ${at(50, 50)})`);
    await call('undo');
    await call('adjust_colors', { brightness: -0.5 });
    at = await px();
    check(Math.abs(at(150, 20)[0] - 128) < 6, `darker by half: white paper → mid grey (${at(150, 20)})`);
    await call('undo');
    const c = await call('adjust_colors', { contrast: 0.5 });
    at = await px();
    check(/now images/.test(c.text) && at(50, 50)[0] > 240 && at(50, 50)[1] < 10, `contrast goes raster and stretches colours (${at(50, 50)})`);
    check((await call('adjust_colors', { contrast: 0.3, method: 'vector' }, true)).isError === true, 'contrast with method vector is refused');
    await call('close_document');
  }

  // ---------------------------------------------------------------- #18 repair
  {
    const mk = async (objectStreams: boolean) => {
      const d = await PDFDocument.create();
      for (let i = 1; i <= 3; i++) d.addPage([300, 300]).drawText(`Onarim sayfa ${i}`, { x: 20, y: 200, size: 16 });
      return Buffer.from(await d.save({ useObjectStreams: objectStreams }));
    };
    const plain = await mk(false);
    const txt = plain.toString('latin1');
    const write = (name: string, b: Buffer) => fs.writeFile(path.join(out, name), b);
    // 1) xref and trailer cut away
    await write('kesik-xref.pdf', Buffer.from(txt.slice(0, txt.lastIndexOf('xref')), 'latin1'));
    // 2) page tree damaged
    await write('agac.pdf', Buffer.from(txt.replace('/Kids [', '/Kidz ['), 'latin1'));
    // 3) object streams, the cross-reference stream at the end cut off
    const packed = await mk(true);
    await write('paket-kesik.pdf', packed.subarray(0, packed.toString('latin1').lastIndexOf('/Type /XRef') - 30));
    // 4) truncated at 70 %
    await write('yarim.pdf', plain.subarray(0, Math.floor(plain.length * 0.7)));
    // 5) not a PDF
    await write('degil.pdf', Buffer.from('hello world'));
    for (const [file, pagesWanted] of [['kesik-xref.pdf', 3], ['agac.pdf', 3], ['paket-kesik.pdf', 3]] as const) {
      const r = await call('repair', { path: file });
      const t = (await call('get_text')).text;
      check(ctx.ws.get().pageCount === pagesWanted && /Onarim sayfa 1/.test(t) && /Onarim sayfa 3/.test(t), `${file}: ${ctx.ws.get().pageCount} page(s) with their text — ${r.text.split('\n')[1]}`);
      await call('close_document');
    }
    const half = await call('repair', { path: 'yarim.pdf' });
    check(!half.isError && ctx.ws.get().pageCount >= 1 && /Cut off|Lost|Rebuilt/.test(half.text), `truncated file: ${ctx.ws.get().pageCount} page(s) rescued; ${half.text.split('\n').slice(1, 3).join(' / ')}`);
    await call('close_document');
    check((await call('repair', { path: 'degil.pdf' }, true)).isError === true, 'a non-PDF is refused');
    const err = await callTool2('open_pdf', { path: 'kesik-xref.pdf' });
    check(!err.isError || /repair/.test(err.text), 'open_pdf failure points at repair');
    if (!err.isError) await call('close_document');
  }
  // ---------------------------------------------------------------- #20 split_scanned_photos
  {
    const grad = async (w: number, h: number) => {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; data[i] = 40 + (x / w) * 180; data[i + 1] = 30 + (y / h) * 120; data[i + 2] = 150; data[i + 3] = 255; }
      return ctx.engine!.encodePixels!({ width: w, height: h, data }, 'image/png');
    };
    const d = await PDFDocument.create();
    const p = d.addPage([600, 800]);
    p.drawRectangle({ x: 0, y: 0, width: 600, height: 800, color: rgb(0.96, 0.96, 0.95) }); // scanner lid
    const a = await d.embedPng(await grad(200, 140)), b = await d.embedPng(await grad(220, 150));
    p.drawImage(a, { x: 40, y: 600, width: 200, height: 140 });
    p.drawImage(b, { x: 260, y: 150, width: 220, height: 150, rotate: degrees(8) });
    await fs.writeFile(path.join(out, 'fotolar.pdf'), await d.save());
    await call('open_pdf', { path: 'fotolar.pdf' });
    const r = await call('split_scanned_photos', { dpi: 144 });
    const ph = ((r.data as any)?.photos ?? []) as any[];
    check(ph.length === 2 && ctx.ws.get().pageCount === 2, `two photos found (${ph.length})`);
    const ratio = (q: any) => q.width / q.height;
    check(Math.abs(ratio(ph[0]) - 200 / 140) < 0.08 && Math.abs(ph[0].angle) < 1, `photo 1: straight, right shape (${ph[0]?.width}x${ph[0]?.height}, ${ph[0]?.angle}°)`);
    check(Math.abs(ratio(ph[1]) - 220 / 150) < 0.08 && Math.abs(Math.abs(ph[1].angle) - 8) <= 1, `photo 2: tilt found and removed (${ph[1]?.width}x${ph[1]?.height}, ${ph[1]?.angle}°)`);
    // straightened: the corners of the cut-out are photo, not scanner background
    const px = await ctx.engine!.renderPixels!(ctx.ws.get().bytes, 2, { dpi: 72 });
    const c = (x: number, y: number) => { const i = (y * px.width + x) * 4; return [px.data[i], px.data[i + 1], px.data[i + 2]]; };
    const notBg = (v: number[]) => Math.abs(v[0] - 245) + Math.abs(v[1] - 245) + Math.abs(v[2] - 242) > 90;
    const corners = [c(2, 2), c(px.width - 3, 2), c(2, px.height - 3), c(px.width - 3, px.height - 3)];
    check(corners.every(notBg), `no background left in the corners (${corners.map((v) => v.join('/')).join(' ')})`);
    const img = await call('split_scanned_photos', { doc: 'fotolar.pdf', output: 'images', dpi: 100 });
    check(((img.data as any)?.files ?? []).length === 2, 'images output writes one JPEG per photo');
    await call('close_document'); await call('close_document');
  }
  async function callTool2(name: string, args: Record<string, unknown>) { const { callTool } = await import('@ustapdf/core'); return callTool(name, args, ctx); }
}
