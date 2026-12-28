/*
 * Text recognition on a page in another alphabet than the one asked for: what the engine makes of Arabic when it
 * is asked for Turkish must not get into the page, and Arabic read as Arabic is to be found and copied as such.
 */
import { PDFDocument } from '@cantoo/pdf-lib';
import type { ToolContext } from '@ustapdf/core';
import { BlankFont } from '../../core/src/ops/blankfont.js';
import { resolveFont } from '../../core/src/fonts.js';
import { ocrLanguage } from '../../core/src/ops/ocrlayout.js';

type Call = (name: string, args: any) => Promise<{ text: string; data?: unknown }>;

export async function otherAlphabets(ctx: ToolContext, call: Call, check: (ok: boolean, what: string) => void): Promise<void> {
  const { createCanvas } = await import('@napi-rs/canvas');
  const W = 1240, H = 800, cv = createCanvas(W, H), g = cv.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, W, H); g.fillStyle = '#22228f';
  const rows = [100, 220, 340], cols = [900, 740, 580, 420];
  for (const y of rows) for (const x of cols) for (let k = 0; k < 4; k++) g.fillRect(x + k * 30, y, 18, 40);
  const scan = await PDFDocument.create(), pic = await scan.embedPng(await cv.encode('png'));
  scan.addPage([595.2, 384]).drawImage(pic, { x: 0, y: 0, width: 595.2, height: 384 });
  await ctx.files!.write('baska-alfabe.pdf', await scan.save());
  const saved = ctx.engine!.ocr;
  // (the picture is read at 300 dpi: twice the size it was drawn in)
  const reads = (texts: [string, number][]) => async () => rows.flatMap((y, r) => cols.map((x, c) => ({ text: texts[(r * 4 + c) % texts.length][0], confidence: texts[(r * 4 + c) % texts.length][1], bbox: { x0: x * 2, y0: y * 2, x1: (x + 108) * 2, y1: (y + 40) * 2 } })));
  for (const mode of ['editable', 'searchable']) {
    await call('open_pdf', { path: 'baska-alfabe.pdf', name: `alfabe-${mode}.pdf` });
    const was = ctx.ws.get(undefined).bytes;
    ctx.engine!.ocr = reads([['w', 91], ['(Joa', 30], ['BY', 84], ['2584', 43], ['ale', 40], ['La', 55], ['J)', 73], ['Jia', 65]]);
    const g1 = await call('ocr', { mode });
    check((g1.data as any).pages[0].unread === true && ctx.ws.get(undefined).bytes === was && /another alphabet/.test(g1.text), `ocr ${mode}: a page in another alphabet is left as it is, no letters are guessed into it`);
  }
  const ar = ['كان', 'يا', 'ما', 'كان', 'في', 'قديم', 'الزمان', 'رجل', 'فقير', 'صغيرة', 'قرب', 'النهر'];
  ctx.engine!.ocr = reads(ar.map((x) => [x, 93]));
  const g2 = await call('ocr', { mode: 'editable', lang: 'ara' });
  const arText = (await call('get_text', {})).text;
  check((g2.data as any).pages[0].asImage === 12 && arText.includes(ar.slice(0, 4).join(' ')) && arText.includes(ar.slice(8).join(' ')), 'ocr: Arabic is found and copied in its own letters and order, and its picture stays');
  check(/Found|match/i.test((await call('search_text', { query: 'الزمان' })).text) && ((await call('search_text', { query: 'الزمان' })).data as any)?.count !== 0, 'ocr: an Arabic word is found by a search');
  ctx.engine!.ocr = reads([['Bütün', 96], ['insanlar', 95], ['eşit', 96], ['doğar', 94]]);
  const g3 = await call('ocr', { mode: 'editable', force: true });
  check((g3.data as any).pages[0].words === 12 && !(g3.data as any).pages[0].asImage, 'ocr: a page in the languages asked for becomes text as before');
  ctx.engine!.ocr = saved;

  // the language becomes part of a web address and of a file name
  const refused = ['../../x', 'tur/../../eng', 'https://a.example/x', 'tur+..', 'eng?x=1', 'C:\\x', '', 'a'.repeat(5000), 'tur+eng+ara+rus+ell+heb+deu'].filter((l) => { try { ocrLanguage(l); return false; } catch { return true; } });
  check(refused.length === 9 && ocrLanguage('TUR+chi_sim') === 'tur+chi_sim', `ocr: a language that is no language code is refused before anything is fetched (${refused.length} of 9)`);

  // more characters than one font has room for: all of them can still be read
  const long = await PDFDocument.create(), page = long.addPage([600, 800]);
  const blank = new BlankFont(long, await resolveFont(long as any, ctx.fonts, { family: 'Noto Sans' }, 'ğ'));
  let first = '', last = '';
  for (let r = 0; r < 800; r++) { const t = String.fromCodePoint(...[...Array(100)].map((_, k) => 0x20000 + r * 100 + k)); if (!r) first = t; last = t; blank.draw(page, [{ text: t, at: 0, width: 300 + r / 8 }], { x: 20, y: 790 - r * 0.9, size: 10, turn: 0 }); }
  blank.finish();
  const read = (await ctx.engine!.pageText(await long.save(), 1)).text;
  check(read.includes(first.slice(0, 20)) && read.includes(last.slice(0, 20)) && !read.includes('\0'), 'ocr: a long document with many characters keeps all of its hidden text');
}
