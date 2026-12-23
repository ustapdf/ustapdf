/*
 * The lab's document maker: PDFs whose right answer is known, because it is written down while the
 * document is drawn. Everything comes from a seed, so a document can be made again from its id.
 *
 * Each kind asks one question of UstaPDF (score.ts answers it):
 *   scan     which pages are only a picture?
 *   order    is the text read in the order it was written (columns, headings)?
 *   table    do the tables come out with their rows and cells?
 *   text     is every word read, Turkish letters and several fonts included?
 *   edit     does an edit change only the place it was asked to change?
 *   rotated  is text on turned pages read, and found where it is?
 *   form     are the boxes of a printed form found?
 *   ocr      are the words of a scanned page recognised?
 */
import { PDFDocument, PDFFont, PDFPage, StandardFonts, degrees, rgb } from '@cantoo/pdf-lib';
import fontkit from '@cantoo/fontkit';
import type { ToolContext } from '@ustapdf/core';

export type Kind = 'scan' | 'order' | 'table' | 'text' | 'edit' | 'rotated' | 'form' | 'ocr' | 'face';
export interface Rect { x: number; y: number; width: number; height: number }
export interface Block { type: 'h1' | 'h2' | 'p'; text: string; page: number }
export interface EditOp { tool: string; args: Record<string, unknown>; /** page (1-based) and the area the edit may change, in points from the top-left */ page: number; area: Rect; /** every page may change in this area (page numbers) */ everyPage?: boolean; /** text that must be gone afterwards */ gone?: string }
export interface Truth {
  /** scan: pages (1-based) that are only a picture */
  scanned?: number[];
  /** order: the blocks in reading order */
  blocks?: Block[];
  /** face: the type a scanned page is set in */
  face?: { family: 'sans' | 'serif' | 'mono'; bold: boolean; italic: boolean };
  /** table: the rows of each table */
  tables?: { page: number; rows: string[][] }[];
  /** text, rotated, ocr: the words of each page; a phrase and how often it occurs */
  words?: string[][];
  phrase?: { text: string; count: number };
  /** edit */
  edit?: EditOp;
  /** form: the boxes to fill */
  boxes?: { page: number; rect: Rect; type: 'text' | 'check' }[];
}
export interface LabDoc { id: string; kind: Kind; note: string; bytes: Uint8Array; truth: Truth; /** left out of the quick run (slow) */ slow?: boolean; /** a limit that is known and written down: it fails until it is solved */ known?: string }

/* ------------------------------------------------------------------ chance, from a seed */

export class Rng {
  private s: number;
  constructor(seed: number) { this.s = seed >>> 0; }
  next(): number { // mulberry32
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(a: number, b: number): number { return a + Math.floor(this.next() * (b - a + 1)); }
  pick<T>(a: readonly T[]): T { return a[Math.floor(this.next() * a.length)]; }
  chance(p: number): boolean { return this.next() < p; }
}

const EN = 'report quarter revenue invoice customer delivery contract amount total payment order stock region branch market survey budget profit margin supplier product service quality audit policy training project schedule meeting result target growth export import factory office manager engineer design model system network storage energy water climate forest river mountain village harbour bridge railway station library museum garden kitchen window letter number silver copper marble cotton paper pencil travel ticket journey season winter summer autumn spring morning evening doctor teacher student farmer sailor painter writer singer history science language picture music story answer question reason method example detail figure measure weight length colour shadow corner centre border middle'.split(' ');
const TR = 'rapor çeyrek gelir fatura müşteri teslimat sözleşme tutar toplam ödeme sipariş stok bölge şube pazar anket bütçe kâr tedarikçi ürün hizmet kalite denetim eğitim proje toplantı sonuç hedef büyüme ihracat ithalat fabrika büro yönetici mühendis tasarım sistem ağ depolama enerji su iklim orman ırmak dağ köy liman köprü demiryolu istasyon kütüphane müze bahçe mutfak pencere mektup sayı gümüş bakır mermer pamuk kâğıt kalem yolculuk bilet mevsim kış yaz güz ilkbahar sabah akşam doktor öğretmen öğrenci çiftçi denizci ressam yazar şarkıcı tarih bilim dil resim müzik öykü yanıt soru neden yöntem örnek ayrıntı ölçü ağırlık uzunluk renk gölge köşe merkez sınır İstanbul Iğdır Şanlıurfa Çanakkale Öğle Üsküdar ağaç çiçek güneş yıldız ışık'.split(' ');

/** Words nobody else on the page uses: a paragraph is found again by them. */
function tag(r: Rng, n = 5): string {
  const c = 'bcdfghjklmnprstvz', v = 'aeiou';
  let s = '';
  for (let i = 0; i < n; i++) s += (i % 2 ? r.pick([...v]) : r.pick([...c]));
  return s;
}
/** Capital first letter, by the rules of the language the words are in (Turkish i → İ; English i → I). */
const capOf = (s: string, words: readonly string[]) => (words === TR ? s[0].toLocaleUpperCase('tr') : s[0].toUpperCase()) + s.slice(1);
function sentence(r: Rng, words: readonly string[], n: number): string {
  const w = Array.from({ length: n }, (_, i) => (i % 4 === 2 ? tag(r, r.int(5, 7)) : r.pick(words)));
  w[0] = capOf(w[0], words);
  return `${w.join(' ')}.`;
}

/* ------------------------------------------------------------------ drawing */

export interface Fonts { body: PDFFont; bold: PDFFont; name: string; turkish: boolean }
type FontSet = 'helvetica' | 'times' | 'courier' | 'noto-sans' | 'noto-serif' | 'noto-mono';
export const FONT_SETS: FontSet[] = ['helvetica', 'times', 'courier', 'noto-sans', 'noto-serif', 'noto-mono'];

async function fontsOf(doc: PDFDocument, ctx: ToolContext, set: FontSet): Promise<Fonts> {
  if (set === 'helvetica') return { body: await doc.embedFont(StandardFonts.Helvetica), bold: await doc.embedFont(StandardFonts.HelveticaBold), name: set, turkish: false };
  if (set === 'times') return { body: await doc.embedFont(StandardFonts.TimesRoman), bold: await doc.embedFont(StandardFonts.TimesRomanBold), name: set, turkish: false };
  if (set === 'courier') return { body: await doc.embedFont(StandardFonts.Courier), bold: await doc.embedFont(StandardFonts.CourierBold), name: set, turkish: false };
  doc.registerFontkit(fontkit as any);
  const style = set === 'noto-serif' ? 'serif' : set === 'noto-mono' ? 'mono' : undefined;
  return {
    body: await doc.embedFont(await ctx.fonts.unicode('regular', style as any), { subset: true }),
    bold: await doc.embedFont(await ctx.fonts.unicode('bold', style as any), { subset: true }),
    name: set, turkish: true,
  };
}
const vocab = (f: Fonts) => (f.turkish ? TR : EN);

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const out: string[] = [];
  let line = '';
  for (const w of text.split(' ')) {
    const t = line ? `${line} ${w}` : w;
    if (line && font.widthOfTextAtSize(t, size) > width) { out.push(line); line = w; } else line = t;
  }
  if (line) out.push(line);
  return out;
}

const W = 595, H = 842, M = 56;
/** pdf-lib draws from the bottom-left; the lab speaks in points from the top-left, as UstaPDF does. */
const draw = (page: PDFPage, text: string, x: number, top: number, size: number, font: PDFFont, color = rgb(0.1, 0.1, 0.1)) => page.drawText(text, { x, y: H - top - size, size, font, color });

/* ------------------------------------------------------------------ kinds */

/** A page of running text; gives back its words and the line each word is on. */
function textPage(doc: PDFDocument, f: Fonts, r: Rng, o: { size?: number; lines?: number; color?: [number, number, number] } = {}) {
  const page = doc.addPage([W, H]);
  const size = o.size ?? 10.5, lead = size * 1.45;
  const words: string[] = [], lines: { top: number; size: number; text: string }[] = [];
  let top = M;
  const n = o.lines ?? r.int(18, 30);
  for (let i = 0; i < n && top < H - M - lead; i++) {
    const text = wrap(sentence(r, vocab(f), r.int(8, 13)), f.body, size, W - 2 * M)[0];
    draw(page, text, M, top, size, f.body, o.color ? rgb(...o.color) : undefined);
    lines.push({ top, size, text });
    words.push(...text.split(' '));
    top += lead;
  }
  return { page, words, lines };
}

/** The picture of a page, as a scanner gives it. */
async function pictureOf(ctx: ToolContext, r: Rng, o: { pale?: boolean; few?: boolean; dpi?: number; set?: FontSet } = {}): Promise<{ png: Uint8Array; words: string[] }> {
  const doc = await PDFDocument.create();
  const f = await fontsOf(doc, ctx, o.set ?? 'helvetica');
  const p = textPage(doc, f, r, { size: 12, lines: o.few ? 1 : undefined, color: o.pale ? [0.72, 0.72, 0.72] : undefined });
  const img = await ctx.engine!.renderPage(await doc.save(), 1, { dpi: o.dpi ?? 80 });
  return { png: img.data, words: p.words };
}

async function scanDoc(ctx: ToolContext, r: Rng, id: string, o: { pages: number; scanned: number[]; pale?: boolean; few?: boolean; blank?: number[]; stamped?: boolean; /** pages that are a picture with a title written across it: not scans */ titled?: number[]; note: string }): Promise<LabDoc> {
  const doc = await PDFDocument.create();
  const f = await fontsOf(doc, ctx, 'helvetica');
  const pics = await Promise.all(Array.from({ length: Math.min(4, Math.max(1, o.scanned.length)) }, () => pictureOf(ctx, r, o)));
  const imgs = await Promise.all(pics.map((p) => doc.embedPng(p.png)));
  const scanned = new Set(o.scanned), blank = new Set(o.blank ?? []), titled = new Set(o.titled ?? []);
  for (let p = 1; p <= o.pages; p++) {
    if (blank.has(p)) { doc.addPage([W, H]); continue; }
    if (titled.has(p)) { // a cover: the picture fills the page, the title is real text in the middle of it
      const page = doc.addPage([W, H]);
      page.drawImage(imgs[p % imgs.length], { x: 0, y: 0, width: W, height: H });
      draw(page, sentence(r, EN, 4).slice(0, -1), M, H / 2, 22, f.bold);
      continue;
    }
    if (!scanned.has(p)) { // a long document: a few lines are enough to make a page a text page
      const page = doc.addPage([W, H]);
      for (let l = 0; l < 4; l++) draw(page, sentence(r, EN, 9), M, M + l * 16, 10.5, f.body);
      continue;
    }
    const page = doc.addPage([W, H]);
    page.drawImage(imgs[p % imgs.length], { x: 0, y: 0, width: W, height: H });
    if (o.stamped) draw(page, `Page ${p} of ${o.pages}`, W / 2 - 30, H - 34, 9, f.body);
  }
  return { id, kind: 'scan', note: o.note, bytes: await doc.save(), truth: { scanned: [...scanned].sort((a, b) => a - b) }, slow: o.pages > 300 };
}

async function orderDoc(ctx: ToolContext, r: Rng, id: string, o: { columns: number; set: FontSet; pages: number; headings: boolean; side?: boolean; /** headings in the text's own type, told by their number: "3.2 Title" */ numbered?: boolean; /** a bold running head and a foot on every page: not headings, and not part of the text */ running?: boolean; /** two notes in small type under a short rule at the foot of every page: read after the page's text, as text */ footnotes?: boolean }): Promise<LabDoc> {
  const doc = await PDFDocument.create();
  const f = await fontsOf(doc, ctx, o.set);
  const blocks: Block[] = [];
  const gap = 22;
  const running = o.running ? sentence(r, vocab(f), 3).slice(0, -1) : ''; // (drawn from the seed only where it is used: the other documents stay what they were)
  let section = 0;
  const foot = o.footnotes ? H - M - 64 : H - M;
  for (let pn = 1; pn <= o.pages; pn++) {
    const page = doc.addPage([W, H]);
    let top0 = M;
    if (o.running) { draw(page, running, M, 26, 9, f.bold); draw(page, `${running} ${pn}`, M, H - 30, 9, f.body); }
    if (pn === 1 && o.headings) {
      const title = `${sentence(r, vocab(f), 4).slice(0, -1)}`;
      draw(page, title, M, top0, 20, f.bold);
      blocks.push({ type: 'h1', text: title, page: pn });
      top0 += 40;
    }
    for (let c = 0; c < o.columns; c++) {
      // side: a narrow first column in larger type with its own line spacing, as a side note or a pulled quotation is set
      const note = !!o.side && c === 0;
      const size = note ? 13 : 10, lead = note ? 19 : 13.5;
      const cw = o.side ? (note ? 150 : W - 2 * M - gap - 150) : (W - 2 * M - gap * (o.columns - 1)) / o.columns;
      const x = o.side ? (note ? M : M + 150 + gap) : M + c * (cw + gap);
      let top = top0;
      for (;;) {
        if (o.headings && r.chance(0.3)) {
          const h = o.numbered ? `${1 + (section >> 2)}.${1 + (section & 3)} ${sentence(r, vocab(f), 3).slice(0, -1)}` : sentence(r, vocab(f), 3).slice(0, -1);
          if (top + 24 + 3 * lead > foot || f.bold.widthOfTextAtSize(h, 13) > cw * (o.numbered ? 0.8 : 1)) break;
          section++;
          if (o.numbered) draw(page, h, x, top + 8, size, f.body); else draw(page, h, x, top + 4, 13, f.bold);
          blocks.push({ type: 'h2', text: h, page: pn });
          top += 26;
        }
        const text = Array.from({ length: note ? 1 : r.int(2, 4) }, () => sentence(r, vocab(f), r.int(7, 12))).join(' ');
        const lines = wrap(text, f.body, size, cw);
        if (top + lines.length * lead > foot) break;
        lines.forEach((l, i) => draw(page, l, x, top + i * lead, size, f.body));
        blocks.push({ type: 'p', text, page: pn });
        top += lines.length * lead + 9;
      }
    }
    if (o.footnotes) {
      page.drawLine({ start: { x: M, y: M + 58 }, end: { x: M + 120, y: M + 58 }, thickness: 0.5, color: rgb(0.2, 0.2, 0.2) });
      let top = H - M - 52;
      for (let n = 1; n <= 2; n++) {
        const text = `${n} ${sentence(r, vocab(f), r.int(8, 14))}`;
        const lines = wrap(text, f.body, 8, W - 2 * M);
        lines.forEach((l, i) => draw(page, l, M, top + i * 10.5, 8, f.body));
        blocks.push({ type: 'p', text, page: pn });
        top += lines.length * 10.5 + 3;
      }
    }
  }
  return { id, kind: 'order', note: `${o.side ? 'side note beside the text' : `${o.columns} column(s)`}, ${o.pages} page(s), ${o.set}${o.headings ? `, ${o.numbered ? 'numbered ' : ''}headings` : ''}${o.running ? ', running head and foot' : ''}${o.footnotes ? ', footnotes' : ''}`, bytes: await doc.save(), truth: { blocks } };
}

/** Pieces of text that line up and are no table: a formula with its indices, a list with its markers set apart. */
async function notTableDoc(ctx: ToolContext, r: Rng, id: string, o: { what: 'formula' | 'bullets' | 'numbers'; set: FontSet }): Promise<LabDoc> {
  const doc = await PDFDocument.create();
  const f = await fontsOf(doc, ctx, o.set);
  const page = doc.addPage([W, H]);
  let top = M;
  const para = () => { for (const l of wrap(Array.from({ length: 3 }, () => sentence(r, vocab(f), 10)).join(' '), f.body, 10, W - 2 * M)) { draw(page, l, M, top, 10, f.body); top += 13.5; } top += 12; };
  para();
  for (let n = 0; n < 4; n++) {
    if (o.what === 'formula') {
      // letters with an index below and an exponent above, spread along the line, and the formula's number at the right
      let x = M + 60;
      for (let k = 0; k < 5; k++) {
        const v = r.pick(['x', 'y', 'k', 'n', 'a', 'E', 'T']);
        draw(page, v, x, top + 8, 11, f.body);
        draw(page, String(r.int(1, 9)), x + 8, top + 2, 7, f.body);
        draw(page, r.pick(['i', 'j', 'n', '0']), x + 8, top + 14, 7, f.body);
        if (k < 4) draw(page, r.pick(['+', '-', '=']), x + 30, top + 8, 11, f.body);
        x += 62;
      }
      draw(page, `(${n + 1})`, W - M - 20, top + 8, 10, f.body);
      top += 34;
    } else {
      const mark = o.what === 'bullets' ? '-' : `[${String(n + 11).padStart(4, '0')}]`;
      const lines = wrap(Array.from({ length: 2 }, () => sentence(r, vocab(f), 9)).join(' '), f.body, 10, W - 2 * M - 46);
      draw(page, mark, M, top, 10, f.body);
      lines.forEach((l, i) => draw(page, l, M + 46, top + i * 13.5, 10, f.body));
      top += lines.length * 13.5 + 5;
    }
    if (o.what === 'formula') para();
  }
  return { id, kind: 'table', note: `no table: ${o.what === 'formula' ? 'formulas with indices' : o.what === 'bullets' ? 'a list with its marks set apart' : 'paragraphs numbered in brackets'}, ${o.set}`, bytes: await doc.save(), truth: { tables: [] } };
}

const money = (r: Rng) => { const n = r.int(100, 9999999) / 100; return n.toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); };
async function tableDoc(ctx: ToolContext, r: Rng, id: string, o: { ruled: boolean; span: boolean; set: FontSet; cols: number; rows: number; twoWords: boolean; /** two-word cells of the first column are set on two lines, and their rows are taller */ wrapped?: boolean }): Promise<LabDoc> {
  const doc = await PDFDocument.create();
  const f = await fontsOf(doc, ctx, o.set);
  const page = doc.addPage([W, H]);
  const size = 9.5, rowH = 20;
  let top = M;
  for (const l of wrap(sentence(r, vocab(f), 16), f.body, 10.5, W - 2 * M)) { draw(page, l, M, top, 10.5, f.body); top += 15; }
  top += 18;
  const cw = (W - 2 * M) / o.cols;
  const kinds = Array.from({ length: o.cols }, (_, c) => (c === 0 ? 'word' : r.pick(['money', 'int', 'word', 'date'] as const)));
  const cap = (s: string) => capOf(s, vocab(f));
  const header = kinds.map(() => cap(r.pick(vocab(f))));
  const body = Array.from({ length: o.rows }, () => kinds.map((k) => (k === 'money' ? money(r)
    : k === 'int' ? String(r.int(1, 9999))
      : k === 'date' ? `${String(r.int(1, 28)).padStart(2, '0')}.${String(r.int(1, 12)).padStart(2, '0')}.20${r.int(19, 26)}`
        : o.twoWords && r.chance(0.4) ? `${cap(r.pick(vocab(f)))} ${tag(r)}` : cap(tag(r, 6)))));
  const rows = [header, ...body];
  const x0 = M;
  if (o.span) { // a cell over the columns after the first, as "2025" over its quarters
    const s = `${cap(r.pick(vocab(f)))} ${r.int(2019, 2026)}`;
    draw(page, s, x0 + cw + ((o.cols - 1) * cw - f.bold.widthOfTextAtSize(s, size)) / 2, top + 5, size, f.bold);
    if (o.ruled) page.drawRectangle({ x: x0 + cw, y: H - top - rowH, width: cw * (o.cols - 1), height: rowH, borderColor: rgb(0.3, 0.3, 0.3), borderWidth: 0.6 });
    top += rowH;
  }
  rows.forEach((row, ri) => {
    const two = !!o.wrapped && ri > 0 && row[0].includes(' ');
    const h = two ? rowH + 11 : rowH;
    row.forEach((cell, c) => {
      const font = ri === 0 ? f.bold : f.body, right = ri > 0 && (kinds[c] === 'money' || kinds[c] === 'int');
      const x = right ? x0 + (c + 1) * cw - 6 - font.widthOfTextAtSize(cell, size) : x0 + c * cw + 6;
      if (two && c === 0) cell.split(' ').forEach((w, n) => draw(page, w, x, top + 5 + n * 11, size, font));
      else draw(page, cell, x, top + 5, size, font);
      if (o.ruled) page.drawRectangle({ x: x0 + c * cw, y: H - top - h, width: cw, height: h, borderColor: rgb(0.3, 0.3, 0.3), borderWidth: 0.6 });
    });
    top += h;
  });
  top += 22;
  for (const l of wrap(sentence(r, vocab(f), 18), f.body, 10.5, W - 2 * M)) { draw(page, l, M, top, 10.5, f.body); top += 15; }
  return { id, kind: 'table', note: `${o.rows}×${o.cols}, ${o.ruled ? 'ruled' : 'no rules'}${o.span ? ', spanning header' : ''}${o.twoWords ? ', two-word cells' : ''}${o.wrapped ? ' on two lines' : ''}, ${o.set}`, bytes: await doc.save(), truth: { tables: [{ page: 1, rows }] } };
}

async function textDoc(ctx: ToolContext, r: Rng, id: string, o: { set: FontSet; size: number }): Promise<LabDoc> {
  const doc = await PDFDocument.create();
  const f = await fontsOf(doc, ctx, o.set);
  const words: string[][] = [];
  const phrase = `${tag(r, 6)} ${r.pick(vocab(f))} ${tag(r, 6)}`;
  let count = 0;
  for (let p = 0; p < 2; p++) {
    const t = textPage(doc, f, r, { size: o.size });
    const w = [...t.words];
    for (const top of [H - M - 30, H - M - 12].slice(0, p + 1)) { draw(t.page, phrase, M, top, o.size, f.body); w.push(...phrase.split(' ')); count++; }
    words.push(w);
  }
  return { id, kind: 'text', note: `${o.set}, ${o.size} pt`, bytes: await doc.save(), truth: { words, phrase: { text: phrase, count } } };
}

async function editDoc(ctx: ToolContext, r: Rng, id: string, op: 'replace' | 'add_text' | 'numbers' | 'redact' | 'highlight' | 'whiteout', set: FontSet): Promise<LabDoc> {
  const doc = await PDFDocument.create();
  const f = await fontsOf(doc, ctx, set);
  const a = textPage(doc, f, r, { lines: 24 });
  textPage(doc, f, r, { lines: 24 });
  const line = a.lines[r.int(3, a.lines.length - 4)];
  const word = line.text.split(' ')[2]; // the third word of a sentence is a made-up one: it occurs once
  const band: Rect = { x: 0, y: line.top - 3, width: W, height: line.size * 1.45 + 4 };
  const box: Rect = { x: 300, y: 600, width: 180, height: 60 };
  let edit: EditOp;
  if (op === 'replace') edit = { tool: 'replace_text', args: { find: word, replace: [...word].reverse().join('') }, page: 1, area: band };
  else if (op === 'highlight') edit = { tool: 'highlight_text', args: { query: word }, page: 1, area: band };
  else if (op === 'redact') edit = { tool: 'redact', args: { query: word, metadata: false }, page: 1, area: band, gone: word };
  else if (op === 'whiteout') { // over writing: on empty paper a white box changes nothing
    const over: Rect = { x: 120, y: a.lines[6].top - 2, width: 200, height: 40 };
    edit = { tool: 'whiteout', args: { page: 1, rects: [over] }, page: 1, area: over };
  }
  else if (op === 'add_text') edit = { tool: 'add_text', args: { pages: '1', text: 'Onay: 12.03.2026', x: box.x + 10, y: box.y + 20, size: 12 }, page: 1, area: box };
  else edit = { tool: 'add_page_numbers', args: {}, page: 1, area: { x: 0, y: H - 60, width: W, height: 60 }, everyPage: true };
  return { id, kind: 'edit', note: `${edit.tool}, ${set}`, bytes: await doc.save(), truth: { edit } };
}

async function rotatedDoc(ctx: ToolContext, r: Rng, id: string, o: { angle: 90 | 180 | 270; how: 'page' | 'text'; set: FontSet }): Promise<LabDoc> {
  const doc = await PDFDocument.create();
  const f = await fontsOf(doc, ctx, o.set);
  const phrase = `${tag(r, 6)} ${tag(r, 7)}`;
  let words: string[];
  if (o.how === 'page') {
    const t = textPage(doc, f, r, { lines: 16 });
    draw(t.page, phrase, M, H - M - 20, 10.5, f.body);
    t.page.setRotation(degrees(o.angle));
    words = [...t.words, ...phrase.split(' ')];
  } else { // upright page, the text itself is turned (a label along the edge of a drawing)
    const page = doc.addPage([W, H]);
    words = [];
    const turned = Array.from({ length: 6 }, () => sentence(r, vocab(f), 6)).concat(phrase);
    turned.forEach((s, i) => {
      const at = o.angle === 90 ? { x: M + 20 + i * 22, y: M } : o.angle === 270 ? { x: W - M - 20 - i * 22, y: H - M } : { x: W - M, y: H - M - i * 22 };
      page.drawText(s, { ...at, size: 10.5, font: f.body, rotate: degrees(o.angle), color: rgb(0.1, 0.1, 0.1) });
      words.push(...s.split(' '));
    });
  }
  return { id, kind: 'rotated', note: `${o.how} turned ${o.angle}°, ${o.set}`, bytes: await doc.save(), truth: { words: [words], phrase: { text: phrase, count: 1 } } };
}

async function formDoc(ctx: ToolContext, r: Rng, id: string, o: { set: FontSet; pale: boolean; fields: number; checks: number }): Promise<LabDoc> {
  const doc = await PDFDocument.create();
  const f = await fontsOf(doc, ctx, o.set);
  const page = doc.addPage([W, H]);
  const boxes: Truth['boxes'] = [];
  const edge = o.pale ? rgb(0.7, 0.7, 0.7) : rgb(0.15, 0.15, 0.15);
  const cap = (s: string) => capOf(s, vocab(f));
  draw(page, `${cap(r.pick(vocab(f)))} ${cap(r.pick(vocab(f)))}`, M, M, 16, f.bold);
  let top = M + 50;
  for (let i = 0; i < o.fields; i++) {
    draw(page, `${cap(r.pick(vocab(f)))} ${tag(r)}`, M, top + 6, 10.5, f.body);
    const rect = { x: 230, y: top, width: r.int(180, 300), height: 22 };
    page.drawRectangle({ x: rect.x, y: H - rect.y - rect.height, width: rect.width, height: rect.height, borderColor: edge, borderWidth: 0.8 });
    boxes.push({ page: 1, rect, type: 'text' });
    top += 38;
  }
  top += 10;
  for (let i = 0; i < o.checks; i++) {
    const rect = { x: M, y: top, width: 12, height: 12 };
    page.drawRectangle({ x: rect.x, y: H - rect.y - rect.height, width: rect.width, height: rect.height, borderColor: edge, borderWidth: 0.8 });
    draw(page, `${cap(r.pick(vocab(f)))} ${tag(r)}`, M + 20, top + 1, 10.5, f.body);
    boxes.push({ page: 1, rect, type: 'check' });
    top += 26;
  }
  return { id, kind: 'form', note: `${o.fields} boxes, ${o.checks} check boxes${o.pale ? ', pale borders' : ''}, ${o.set}`, bytes: await doc.save(), truth: { boxes } };
}

async function ocrDoc(ctx: ToolContext, r: Rng, id: string, set: FontSet): Promise<LabDoc> {
  const pic = await pictureOf(ctx, r, { dpi: 150, set });
  const doc = await PDFDocument.create();
  doc.addPage([W, H]).drawImage(await doc.embedPng(pic.png), { x: 0, y: 0, width: W, height: H });
  // English words read with the default languages (Turkish and English together): the recogniser takes a "q" for a
  // "g" in a word or two ("guarter"), as Turkish has no q. With lang "eng" every word is right; that is the engine's.
  const known = set === 'helvetica' || set === 'times' ? 'with Turkish among the languages, the recogniser reads "qu" as "gu" in a few English words; lang "eng" reads them right' : undefined;
  return { id, kind: 'ocr', note: `scanned at 150 dpi, ${set}`, bytes: await doc.save(), truth: { words: [pic.words] }, slow: true, known };
}

/** A scanned page set in one face: editable OCR is to draw its words in the bundled face that is nearest. */
async function faceDoc(ctx: ToolContext, r: Rng, id: string, o: { face: 'helvetica' | 'times' | 'courier' | 'noto-sans' | 'noto-serif' | 'noto-mono'; variant: 'regular' | 'bold' | 'italic'; size: number }): Promise<LabDoc> {
  const STD = {
    helvetica: [StandardFonts.Helvetica, StandardFonts.HelveticaBold, StandardFonts.HelveticaOblique], times: [StandardFonts.TimesRoman, StandardFonts.TimesRomanBold, StandardFonts.TimesRomanItalic], courier: [StandardFonts.Courier, StandardFonts.CourierBold, StandardFonts.CourierOblique],
  } as const;
  const vi = ['regular', 'bold', 'italic'].indexOf(o.variant);
  const src = await PDFDocument.create();
  src.registerFontkit(fontkit as any);
  const font = o.face in STD ? await src.embedFont(STD[o.face as keyof typeof STD][vi]) : await src.embedFont(await ctx.fonts.unicode(o.variant, o.face === 'noto-serif' ? 'serif' : o.face === 'noto-mono' ? 'mono' : 'sans'), { subset: true });
  const page = src.addPage([W, H]);
  const words: string[] = [];
  for (let top = M; top < H - M - 200; top += o.size * 1.5) {
    const text = wrap(sentence(r, EN, r.int(9, 14)), font, o.size, W - 2 * M)[0];
    draw(page, text, M, top, o.size, font);
    words.push(...text.split(' '));
  }
  const png = (await ctx.engine!.renderPage(await src.save(), 1, { dpi: 150 })).data;
  const doc = await PDFDocument.create();
  doc.addPage([W, H]).drawImage(await doc.embedPng(png), { x: 0, y: 0, width: W, height: H });
  const family = /times|serif/.test(o.face) ? 'serif' : /courier|mono/.test(o.face) ? 'mono' : 'sans';
  return { id, kind: 'face', note: `scanned at 150 dpi, ${o.face} ${o.variant}, ${o.size} pt`, bytes: await doc.save(), truth: { words: [words], face: { family, bold: o.variant === 'bold', italic: o.variant === 'italic' } }, slow: true };
}

/* ------------------------------------------------------------------ the library */

/** What to make: every entry is one document. The id says what it is and is its seed. */
export function plan(): { id: string; kind: Kind; slow?: boolean; make: (ctx: ToolContext, r: Rng) => Promise<LabDoc> }[] {
  const out: ReturnType<typeof plan> = [];
  const add = (kind: Kind, id: string, make: (ctx: ToolContext, r: Rng, id: string) => Promise<LabDoc>, slow?: boolean) => out.push({ id: `${kind}-${id}`, kind, slow, make: (ctx, r) => make(ctx, r, `${kind}-${id}`) });
  const spread = (n: number, from: number, step: number) => Array.from({ length: n }, (_, i) => from + i * step);

  // scan: where the scanned pages are, how long the document is, what the scan looks like
  for (const pages of [40, 400, 1000]) {
    for (const [name, at] of [['start', 2], ['middle', Math.floor(pages / 2) - 1], ['end', pages - 1]] as const) add('scan', `one-${name}-${pages}`, (c, r, id) => scanDoc(c, r, id, { pages, scanned: [at], note: `1 scanned page (${at}) of ${pages}` }), pages > 300);
  }
  add('scan', 'twenty-1000', (c, r, id) => scanDoc(c, r, id, { pages: 1000, scanned: spread(20, 30, 47), note: '20 scanned pages spread over 1,000' }), true);
  add('scan', 'twenty-400', (c, r, id) => scanDoc(c, r, id, { pages: 400, scanned: spread(20, 7, 19), note: '20 scanned pages spread over 400' }), true);
  add('scan', 'all-6', (c, r, id) => scanDoc(c, r, id, { pages: 6, scanned: [1, 2, 3, 4, 5, 6], note: 'every page scanned' }));
  add('scan', 'all-60', (c, r, id) => scanDoc(c, r, id, { pages: 60, scanned: spread(60, 1, 1), note: 'every one of 60 pages scanned' }));
  add('scan', 'half-30', (c, r, id) => scanDoc(c, r, id, { pages: 30, scanned: spread(15, 2, 2), note: 'every second page scanned' }));
  add('scan', 'none-50', (c, r, id) => scanDoc(c, r, id, { pages: 50, scanned: [], note: 'no scanned page' }));
  add('scan', 'none-blank-20', (c, r, id) => scanDoc(c, r, id, { pages: 20, scanned: [], blank: [5, 12], note: 'no scanned page, two empty pages' }));
  add('scan', 'covers-20', (c, r, id) => scanDoc(c, r, id, { pages: 20, scanned: [7, 8], titled: [1, 11], stamped: true, note: '2 scans with a page number, 2 picture pages with a title' }));
  add('scan', 'blank-among-24', (c, r, id) => scanDoc(c, r, id, { pages: 24, scanned: [3, 9, 20], blank: [4, 10], note: '3 scanned and 2 empty pages' }));
  for (const pages of [12, 80]) {
    add('scan', `pale-${pages}`, (c, r, id) => scanDoc(c, r, id, { pages, scanned: spread(3, 4, Math.floor(pages / 4)), pale: true, note: `pale scans (light grey writing), ${pages} pages` }));
    add('scan', `fewwords-${pages}`, (c, r, id) => scanDoc(c, r, id, { pages, scanned: spread(3, 3, Math.floor(pages / 4)), few: true, note: `scans with one line of writing, ${pages} pages` }));
    add('scan', `stamped-${pages}`, (c, r, id) => scanDoc(c, r, id, { pages, scanned: spread(3, 2, Math.floor(pages / 4)), stamped: true, note: `scans with a page number added as text, ${pages} pages` }));
  }

  // order: columns × fonts × pages, with and without headings
  for (const columns of [1, 2, 3]) for (const set of FONT_SETS.filter((s) => s !== 'courier' && s !== 'noto-mono')) for (const headings of [false, true]) for (const pages of [1, 2]) {
    add('order', `${columns}col-${set}-${headings ? 'h' : 'p'}-${pages}`, (c, r, id) => orderDoc(c, r, id, { columns, set, pages, headings }), pages === 2 && set !== 'noto-sans');
  }
  // headings in the text's own type, known by their numbers; a running head and foot that are not headings
  for (const columns of [1, 2]) for (const set of ['helvetica', 'times', 'noto-sans', 'noto-serif'] as FontSet[]) {
    add('order', `numbered-${columns}col-${set}`, (c, r, id) => orderDoc(c, r, id, { columns, set, pages: 1, headings: true, numbered: true }));
    add('order', `running-${columns}col-${set}`, (c, r, id) => orderDoc(c, r, id, { columns, set, pages: 2, headings: true, running: true }));
    // (the same again from other seeds: other words, other places for the headings)
    for (const n of [2, 3]) {
      add('order', `numbered${n}-${columns}col-${set}`, (c, r, id) => orderDoc(c, r, id, { columns, set, pages: 1, headings: true, numbered: true }));
      add('order', `running${n}-${columns}col-${set}`, (c, r, id) => orderDoc(c, r, id, { columns, set, pages: 2, headings: n === 2, running: true }));
    }
    for (const headings of [false, true]) for (const n of [1, 2]) add('order', `footnotes${n}-${columns}col-${set}-${headings ? 'h' : 'p'}`, (c, r, id) => orderDoc(c, r, id, { columns, set, pages: n, headings, footnotes: true, numbered: headings && n === 2 }));
  }
  // a side note or pulled quotation beside the text: read first, never woven into the lines beside it
  for (const set of ['helvetica', 'times', 'noto-sans', 'noto-serif'] as FontSet[]) for (const headings of [false, true]) {
    add('order', `side-${set}-${headings ? 'h' : 'p'}`, (c, r, id) => orderDoc(c, r, id, { columns: 2, set, pages: 1, headings, side: true }));
    for (const n of [2, 3]) add('order', `side${n}-${set}-${headings ? 'h' : 'p'}`, (c, r, id) => orderDoc(c, r, id, { columns: 2, set, pages: 1, headings, side: true }));
  }

  // cells of two lines in the first column: the rows are not evenly spaced, and it is still one table
  for (const ruled of [true, false]) for (const set of ['helvetica', 'times', 'noto-sans', 'noto-serif'] as FontSet[]) for (const [cols, rows] of [[3, 12], [5, 16]]) {
    add('table', `wrapped-${ruled ? 'ruled' : 'plain'}-${set}-${cols}x${rows}`, (c, r, id) => tableDoc(c, r, id, { ruled, span: false, set, cols, rows, twoWords: true, wrapped: true }));
  }
  // what lines up and is no table
  for (const what of ['formula', 'bullets', 'numbers'] as const) for (const set of ['helvetica', 'times', 'noto-sans', 'noto-serif'] as FontSet[]) {
    add('table', `none-${what}-${set}`, (c, r, id) => notTableDoc(c, r, id, { what, set }));
    for (const n of [2, 3]) add('table', `none${n}-${what}-${set}`, (c, r, id) => notTableDoc(c, r, id, { what, set }));
  }
  // table: rules, spanning header, two-word cells, sizes
  let t = 0;
  for (const ruled of [true, false]) for (const span of [false, true]) for (const twoWords of [false, true]) for (const set of ['helvetica', 'noto-sans', 'times'] as const) for (const [cols, rows] of [[3, 5], [5, 9]] as const) {
    add('table', `${ruled ? 'ruled' : 'open'}${span ? '-span' : ''}${twoWords ? '-2w' : ''}-${set}-${cols}x${rows}`, (c, r, id) => tableDoc(c, r, id, { ruled, span, twoWords, set, cols, rows }), t++ % 3 !== 0);
  }

  // text: every font at four sizes
  for (const set of FONT_SETS) for (const size of [7, 9, 11, 14]) add('text', `${set}-${size}`, (c, r, id) => textDoc(c, r, id, { set, size }), size === 9 || size === 14);

  // edit: every kind of edit on every font
  for (const op of ['replace', 'add_text', 'numbers', 'redact', 'highlight', 'whiteout'] as const) for (const set of FONT_SETS) add('edit', `${op}-${set}`, (c, r, id) => editDoc(c, r, id, op, set), set === 'courier' || set === 'noto-mono' || set === 'times');

  // rotated
  for (const how of ['page', 'text'] as const) for (const angle of [90, 180, 270] as const) for (const set of ['helvetica', 'noto-sans'] as const) add('rotated', `${how}-${angle}-${set}`, (c, r, id) => rotatedDoc(c, r, id, { angle, how, set }), set === 'noto-sans' && how === 'text');

  // form
  for (const pale of [false, true]) for (const set of ['helvetica', 'noto-sans', 'times'] as const) for (const [fields, checks] of [[4, 0], [8, 3]] as const) add('form', `${pale ? 'pale' : 'dark'}-${set}-${fields}-${checks}`, (c, r, id) => formDoc(c, r, id, { set, pale, fields, checks }), set === 'times');

  // ocr: slow, so only in the full run
  for (const set of ['helvetica', 'times', 'noto-sans', 'noto-serif'] as const) for (const n of [1, 2]) add('ocr', `${set}-${n}`, (c, r, id) => ocrDoc(c, r, id, set), true);
  // face: the family, weight and slant of scanned type (the monospaced Noto has no italic of its own)
  for (const face of ['helvetica', 'times', 'courier', 'noto-sans', 'noto-serif', 'noto-mono'] as const) for (const variant of ['regular', 'bold', 'italic'] as const) {
    if (face === 'noto-mono' && variant === 'italic') continue;
    add('face', `${face}-${variant}`, (c, r, id) => faceDoc(c, r, id, { face, variant, size: 9 + (seedOf(id) % 3) * 1.5 }), true);
  }
  return out;
}

/** The seed of a document is its id, so the same id always gives the same document. */
export function seedOf(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) { h ^= id.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
