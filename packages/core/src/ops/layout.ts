/*
 * A small flow-layout engine: paragraphs with mixed styled runs, lists, tables and images,
 * paginated onto PDF pages (or drawn into a fixed box, for slides).
 * Text uses the embedded Unicode font (Noto Sans), so every language and PDF/A work.
 */
import { PDFDocument, PDFFont, PDFImage, PDFPage, rgb, StandardFonts } from '@cantoo/pdf-lib';
import fontkit from '@cantoo/fontkit';
import type { FontProvider, UnicodeFontKey } from '../fonts.js';
import { detectImage, parseColor } from '../util.js';
import { drawChart, type ChartSpec } from './chart.js';

export interface Run {
  text: string; bold?: boolean; italic?: boolean; underline?: boolean; strike?: boolean; size?: number; color?: string; link?: string; mono?: boolean; sup?: boolean;
  /** a footnote whose reference is this run: drawn at the bottom of the page the reference lands on */
  note?: Block[];
  /** page field, replaced while drawing headers / footers */
  field?: 'PAGE' | 'NUMPAGES';
}
export interface Para { type: 'p'; runs: Run[]; align?: 'left' | 'center' | 'right' | 'justify'; heading?: number; list?: { ordered: boolean; level: number; index: number }; indent?: number; spaceBefore?: number; spaceAfter?: number; size?: number; shade?: string; lineHeight?: number }
export interface Cell { blocks: Block[]; span?: number; header?: boolean; shade?: string }
export interface TableBlock { type: 'table'; rows: { cells: Cell[]; header?: boolean }[]; widths?: number[]; border?: boolean; size?: number }
export interface ImageBlock { type: 'image'; bytes: Uint8Array; width?: number; height?: number; align?: 'left' | 'center' | 'right' }
export interface ChartBlock { type: 'chart'; spec: ChartSpec; width?: number; height?: number; align?: 'left' | 'center' | 'right' }
export type Block = Para | TableBlock | ImageBlock | ChartBlock | { type: 'hr' } | { type: 'pagebreak'; size?: [number, number] };

export interface LayoutOptions {
  fonts: FontProvider;
  pageSize?: [number, number];
  margins?: { top: number; right: number; bottom: number; left: number };
  baseSize?: number;
  title?: string;
  pageNumbers?: boolean;
  /** header / footer blocks for a page (0-based index); runs with a field get the page number / count */
  header?: (pageIndex: number, pageCount: number) => Block[] | undefined;
  footer?: (pageIndex: number, pageCount: number) => Block[] | undefined;
  /** distance of the header's top / the footer's bottom from the page edge (default: half the margin) */
  headerTop?: number;
  footerBottom?: number;
}

const HEADING_SCALE = [2, 1.6, 1.3, 1.15, 1.05, 1];

export class Layout {
  doc!: PDFDocument;
  private fontMap = new Map<string, PDFFont>();
  private mono?: PDFFont;
  private images = new Map<Uint8Array, PDFImage | null>();
  page!: PDFPage;
  y = 0;
  size: [number, number];
  m: { top: number; right: number; bottom: number; left: number };
  base: number;
  warnings: string[] = [];
  /** footnotes waiting for the bottom of the current page, and the height they take */
  private notes: Block[][] = [];
  private notesH = 0;

  constructor(private o: LayoutOptions) {
    this.size = o.pageSize ?? [595.28, 841.89];
    this.m = o.margins ?? { top: 56, right: 56, bottom: 56, left: 56 };
    this.base = o.baseSize ?? 11;
  }

  /** Change options after construction (headers / footers found while parsing). */
  configure(o: Partial<LayoutOptions>) { Object.assign(this.o, o); }

  async init(existing?: PDFDocument) {
    this.doc = existing ?? (await PDFDocument.create());
    this.doc.registerFontkit(fontkit as any);
    if (this.o.title) this.doc.setTitle(this.o.title);
    this.doc.setProducer('UstaPDF');
  }

  async font(r: { bold?: boolean; italic?: boolean; mono?: boolean }): Promise<PDFFont> {
    if (r.mono) {
      // Courier for code when the text allows it; Noto otherwise (checked per run in draw)
      this.mono ??= await this.doc.embedFont(StandardFonts.Courier);
      return this.mono;
    }
    const key: UnicodeFontKey = r.bold && r.italic ? 'boldItalic' : r.bold ? 'bold' : r.italic ? 'italic' : 'regular';
    let f = this.fontMap.get(key);
    if (!f) {
      f = await this.doc.embedFont(await this.o.fonts.unicode(key), { subset: true });
      this.fontMap.set(key, f);
    }
    return f;
  }

  get contentWidth() { return this.size[0] - this.m.left - this.m.right; }

  newPage(size?: [number, number]) {
    if (this.page) this.flushNotes();
    if (size) this.size = size;
    this.page = this.doc.addPage(this.size);
    this.y = this.m.top;
  }

  /** lowest y the body may use on this page (above the footnotes) */
  get bottom() { return this.size[1] - this.m.bottom - this.notesH; }

  ensure(h: number) {
    if (!this.page) this.newPage();
    else if (this.y + h > this.bottom && this.y > this.m.top + 1) this.newPage();
  }

  /* ---------------------------------------------------------------- footnotes */

  private noteBlocks(note: Block[]): Block[] {
    return note.map((b) => (b.type === 'p' ? { ...b, size: b.size ?? this.base * 0.8, spaceBefore: 0, spaceAfter: 1, heading: undefined } : b));
  }

  /** Height the footnotes of these runs would add to the current page. */
  private async notesHeight(runs: Run[]): Promise<number> {
    let h = 0;
    for (const r of runs) if (r.note) h += (await this.measure(this.noteBlocks(r.note), this.contentWidth)) + 2;
    return h ? h + (this.notes.length ? 0 : 10) : 0;
  }

  private async addNotes(runs: Run[]) {
    const h = await this.notesHeight(runs);
    for (const r of runs) if (r.note) this.notes.push(this.noteBlocks(r.note));
    this.notesH += h;
  }

  private flushNotes() {
    if (!this.notes.length || !this.page) { this.notes = []; this.notesH = 0; return; }
    const notes = this.notes, top = this.size[1] - this.m.bottom - this.notesH;
    this.notes = []; this.notesH = 0;
    const page = this.page;
    page.drawLine({ start: { x: this.m.left, y: this.py(top + 4) }, end: { x: this.m.left + Math.min(144, this.contentWidth / 3), y: this.py(top + 4) }, thickness: 0.5, color: rgb(0.4, 0.4, 0.4) });
    this.pending.push((async () => {
      let y = top + 10;
      for (const n of notes) y = (await this.drawAt(page, n, this.m.left, y, this.contentWidth)) + 2;
    })());
  }
  private pending: Promise<void>[] = [];

  /** PDF user-space y of a top-down coordinate */
  py(y: number) { return this.size[1] - y; }

  async image(bytes: Uint8Array): Promise<PDFImage | null> {
    if (this.images.has(bytes)) return this.images.get(bytes)!;
    let img: PDFImage | null = null;
    try {
      const kind = detectImage(bytes);
      img = kind === 'png' ? await this.doc.embedPng(bytes) : await this.doc.embedJpg(bytes);
    } catch {
      this.warnings.push('an image in an unsupported format (e.g. EMF/WMF/GIF/TIFF) was skipped');
    }
    this.images.set(bytes, img);
    return img;
  }

  /* ---------------------------------------------------------------- paragraphs */

  /** Break a paragraph into lines of positioned words. */
  async lines(p: Para, width: number): Promise<{ words: { text: string; font: PDFFont; size: number; run: Run; w: number; space: number }[]; width: number; height: number; ascent: number }[]> {
    const baseSize = p.size ?? (p.heading ? this.base * (HEADING_SCALE[p.heading - 1] ?? 1) : this.base);
    const lhMul = p.lineHeight ?? 1.25;
    type W = { text: string; font: PDFFont; size: number; run: Run; w: number; space: number; br?: boolean };
    const words: W[] = [];
    for (const r of p.runs) {
      const run: Run = p.heading ? { bold: true, ...r } : r;
      let font = await this.font(run);
      const size = (run.size ?? baseSize) * (run.sup ? 0.7 : 1);
      const parts = run.text.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split(/(\n| +)/);
      for (const part of parts) {
        if (!part) continue;
        if (part === '\n') { words.push({ text: '', font, size, run, w: 0, space: 0, br: true }); continue; }
        if (/^ +$/.test(part)) { if (words.length) words[words.length - 1].space += font.widthOfTextAtSize(' ', size) * part.length; continue; }
        if (run.mono) {
          try { font.encodeText(part); } catch { font = await this.font({ ...run, mono: false }); }
        }
        let w: number;
        try { w = font.widthOfTextAtSize(part, size); } catch { w = part.length * size * 0.5; }
        words.push({ text: part, font, size, run, w, space: 0 });
      }
    }
    const out: { words: W[]; width: number; height: number; ascent: number }[] = [];
    let cur: W[] = [];
    let cw = 0;
    const push = () => {
      const maxSize = Math.max(baseSize * (cur.length ? 0 : 1), ...cur.map((w) => w.size));
      out.push({ words: cur, width: cw, height: maxSize * lhMul, ascent: maxSize * 0.95 });
      cur = []; cw = 0;
    };
    for (const w of words) {
      if (w.br) { push(); continue; }
      const prevSpace = cur.length ? cur[cur.length - 1].space : 0;
      if (cur.length && cw + prevSpace + w.w > width) push();
      // a single word wider than the line: split it
      if (!cur.length && w.w > width && w.text.length > 1) {
        let rest = w.text;
        while (rest) {
          let n = rest.length;
          while (n > 1 && w.font.widthOfTextAtSize(rest.slice(0, n), w.size) > width) n--;
          const piece = rest.slice(0, n);
          rest = rest.slice(n);
          cur.push({ ...w, text: piece, w: w.font.widthOfTextAtSize(piece, w.size), space: rest ? 0 : w.space });
          cw = cur[0].w;
          if (rest) push();
        }
        continue;
      }
      cw += (cur.length ? cur[cur.length - 1].space : 0) + w.w;
      cur.push(w);
    }
    if (cur.length || !out.length) push();
    return out;
  }

  async drawLine(page: PDFPage, line: Awaited<ReturnType<Layout['lines']>>[number], x: number, top: number, width: number, align: Para['align'], last: boolean) {
    let cx = x;
    let extra = 0;
    if (align === 'center') cx += (width - line.width) / 2;
    else if (align === 'right') cx += width - line.width;
    else if (align === 'justify' && !last && line.words.length > 1) extra = (width - line.width) / (line.words.length - 1);
    const baseline = this.pageHeight(page) - (top + line.ascent);
    for (let i = 0; i < line.words.length; i++) {
      const w = line.words[i];
      const color = w.run.color ? safeColor(w.run.color) : w.run.link ? rgb(0.07, 0.33, 0.8) : rgb(0, 0, 0);
      const yb = baseline + (w.run.sup ? w.size * 0.45 : 0);
      if (w.text) {
        try { page.drawText(w.text, { x: cx, y: yb, size: w.size, font: w.font, color }); } catch { this.warnings.push(`could not draw "${w.text.slice(0, 20)}"`); }
      }
      const endX = cx + w.w + (i < line.words.length - 1 && (w.run.underline || w.run.strike || w.run.link) && line.words[i + 1].run === w.run ? w.space + extra : 0);
      if (w.run.underline || w.run.link) page.drawLine({ start: { x: cx, y: yb - w.size * 0.12 }, end: { x: endX, y: yb - w.size * 0.12 }, thickness: Math.max(0.5, w.size / 16), color });
      if (w.run.strike) page.drawLine({ start: { x: cx, y: yb + w.size * 0.3 }, end: { x: endX, y: yb + w.size * 0.3 }, thickness: Math.max(0.5, w.size / 16), color });
      cx += w.w + w.space + extra;
    }
  }

  pageHeight(page: PDFPage) { return page.getHeight(); }

  async paragraph(p: Para, x = this.m.left, width = this.contentWidth) {
    const indent = (p.indent ?? 0) + (p.list ? 18 * (p.list.level + 1) : 0);
    const before = p.spaceBefore ?? (p.heading ? this.base * (p.heading <= 2 ? 1.1 : 0.8) : 0);
    const after = p.spaceAfter ?? (p.heading ? this.base * 0.45 : p.list ? this.base * 0.2 : this.base * 0.55);
    const lines = await this.lines(p, width - indent);
    if (!this.page) this.newPage();
    if (this.y > this.m.top + 1) this.y += before;
    // keep headings with the next lines
    this.ensure(lines[0].height * (p.heading ? 3 : 1));
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      const noteRuns = [...new Set(ln.words.filter((w) => w.run.note).map((w) => w.run))];
      this.ensure(ln.height + (noteRuns.length ? await this.notesHeight(noteRuns) : 0));
      if (noteRuns.length) await this.addNotes(noteRuns);
      if (p.shade) this.page.drawRectangle({ x: x - 3, y: this.py(this.y + ln.height), width: width + 6, height: ln.height, color: safeColor(p.shade) });
      if (i === 0 && p.list) {
        const marker = p.list.ordered ? `${p.list.index}.` : ['•', '◦', '▪'][p.list.level % 3];
        const f = await this.font({});
        const ms = ln.words[0]?.size ?? this.base;
        this.page.drawText(marker, { x: x + indent - 14, y: this.py(this.y + ln.ascent), size: ms, font: f });
      }
      await this.drawLine(this.page, ln, x + indent, this.y, width - indent, p.align, i === lines.length - 1);
      this.y += ln.height;
    }
    this.y += after;
  }

  /* ---------------------------------------------------------------- blocks */

  async block(b: Block) {
    if (b.type === 'p') return this.paragraph(b);
    if (b.type === 'pagebreak') return this.newPage(b.size);
    if (b.type === 'hr') {
      this.ensure(12);
      this.y += 5;
      this.page.drawLine({ start: { x: this.m.left, y: this.py(this.y) }, end: { x: this.size[0] - this.m.right, y: this.py(this.y) }, thickness: 0.7, color: rgb(0.7, 0.7, 0.7) });
      this.y += 7;
      return;
    }
    if (b.type === 'image') return this.imageBlock(b);
    if (b.type === 'chart') return this.chartBlock(b);
    return this.table(b);
  }

  async imageBlock(b: ImageBlock, x = this.m.left, width = this.contentWidth) {
    const img = await this.image(b.bytes);
    if (!img) return;
    let w = b.width ?? img.width * 0.75, h = b.height ?? (w / img.width) * img.height;
    if (b.width && !b.height) h = (w / img.width) * img.height;
    const maxH = this.size[1] - this.m.top - this.m.bottom;
    const k = Math.min(1, width / w, maxH / h);
    w *= k; h *= k;
    this.ensure(h);
    const ix = b.align === 'center' ? x + (width - w) / 2 : b.align === 'right' ? x + width - w : x;
    this.page.drawImage(img, { x: ix, y: this.py(this.y + h), width: w, height: h });
    this.y += h + this.base * 0.5;
  }

  chartSize(b: ChartBlock, width: number): [number, number] {
    let w = b.width ?? Math.min(width, 432), h = b.height ?? w * 0.6;
    const k = Math.min(1, width / w, (this.size[1] - this.m.top - this.m.bottom) / h);
    w *= k; h *= k;
    return [w, h];
  }

  async chartBlock(b: ChartBlock, x = this.m.left, width = this.contentWidth) {
    const [w, h] = this.chartSize(b, width);
    this.ensure(h);
    const cx = b.align === 'center' ? x + (width - w) / 2 : b.align === 'right' ? x + width - w : x;
    drawChart(this.page, await this.font({}), b.spec, { x: cx, top: this.y, w, h });
    this.y += h + this.base * 0.5;
  }

  /** Measure blocks laid out in a given width (for table cells). */
  async measure(blocks: Block[], width: number): Promise<number> {
    let h = 0;
    for (const b of blocks) {
      if (b.type === 'p') {
        const ls = await this.lines(b, width - (b.list ? 18 * (b.list.level + 1) : 0));
        h += ls.reduce((n, l) => n + l.height, 0) + (b === blocks[blocks.length - 1] ? 0 : this.base * 0.3);
      } else if (b.type === 'image') {
        const img = await this.image(b.bytes);
        if (img) { const w = Math.min(width, b.width ?? img.width * 0.75); h += (w / img.width) * img.height + 2; }
      } else if (b.type === 'table') {
        h += 14 * b.rows.length;
      } else if (b.type === 'chart') {
        h += this.chartSize(b, width)[1] + 2;
      }
    }
    return h;
  }

  /** Draw blocks at a fixed position without pagination (table cells, slide text boxes). */
  async drawAt(page: PDFPage, blocks: Block[], x: number, top: number, width: number, maxBottom = Infinity, vAlign: 'top' | 'middle' | 'bottom' = 'top', boxHeight = 0) {
    let y = top;
    if (vAlign !== 'top' && boxHeight) {
      const h = await this.measure(blocks, width);
      if (vAlign === 'middle') y += Math.max(0, (boxHeight - h) / 2);
      else y += Math.max(0, boxHeight - h);
    }
    for (const b of blocks) {
      if (b.type === 'p') {
        const indent = b.list ? 18 * (b.list.level + 1) : 0;
        const ls = await this.lines(b, width - indent);
        y += b.spaceBefore ?? 0;
        for (let i = 0; i < ls.length; i++) {
          if (y + ls[i].height > maxBottom + 2) return y;
          const noteRuns = page === this.page ? [...new Set(ls[i].words.filter((w) => w.run.note).map((w) => w.run))] : [];
          if (noteRuns.length) await this.addNotes(noteRuns);
          if (i === 0 && b.list) {
            const marker = b.list.ordered ? `${b.list.index}.` : '•';
            page.drawText(marker, { x: x + indent - 12, y: page.getHeight() - (y + ls[i].ascent), size: ls[i].words[0]?.size ?? this.base, font: await this.font({}) });
          }
          await this.drawLine(page, ls[i], x + indent, y, width - indent, b.align, i === ls.length - 1);
          y += ls[i].height;
        }
        y += b.spaceAfter ?? this.base * 0.3;
      } else if (b.type === 'image') {
        const img = await this.image(b.bytes);
        if (!img) continue;
        const w = Math.min(width, b.width ?? img.width * 0.75);
        const h = b.height ?? (w / img.width) * img.height;
        page.drawImage(img, { x, y: page.getHeight() - (y + h), width: w, height: h });
        y += h + 2;
      } else if (b.type === 'chart') {
        const [w, h] = this.chartSize(b, width);
        drawChart(page, await this.font({}), b.spec, { x, top: y, w, h });
        y += h + 2;
      }
    }
    return y;
  }

  async table(t: TableBlock) {
    const cols = Math.max(...t.rows.map((r) => r.cells.reduce((n, c) => n + (c.span ?? 1), 0)), 1);
    const avail = this.contentWidth;
    let widths: number[];
    if (t.widths?.length === cols && t.widths.every((w) => w > 0)) {
      const sum = t.widths.reduce((a, b) => a + b, 0);
      widths = t.widths.map((w) => (w / sum) * Math.min(avail, sum > avail ? avail : sum));
      if (sum < avail * 0.6) widths = t.widths.map((w) => (w / sum) * avail * 0.6);
    } else {
      // proportional to content length, within limits
      const len = Array.from({ length: cols }, (_, c) => Math.min(60, Math.max(4, ...t.rows.map((r) => {
        const cell = r.cells[c];
        return cell ? cell.blocks.map((b) => (b.type === 'p' ? b.runs.map((x) => x.text).join('').length : 10)).reduce((a, b) => a + b, 0) : 0;
      }))));
      const sum = len.reduce((a, b) => a + b, 0);
      widths = len.map((l) => (l / sum) * avail);
    }
    const pad = 3.5;
    const size = t.size ?? Math.max(7, this.base - (cols > 6 ? 2 : 1));
    const withSize = (bs: Block[], header?: boolean): Block[] => bs.map((b) => (b.type === 'p' ? { ...b, size: b.size ?? size, spaceAfter: 2, spaceBefore: 0, runs: header ? b.runs.map((r) => ({ bold: true, ...r })) : b.runs } : b));
    const headerRows = t.rows.filter((r) => r.header);
    const drawRow = async (row: TableBlock['rows'][number]) => {
      const cells: { x: number; w: number; blocks: Block[]; cell: Cell }[] = [];
      let cx = this.m.left, ci = 0;
      for (const cell of row.cells) {
        const span = Math.min(cell.span ?? 1, cols - ci);
        const w = widths.slice(ci, ci + span).reduce((a, b) => a + b, 0);
        cells.push({ x: cx, w, blocks: withSize(cell.blocks, cell.header || row.header), cell });
        cx += w; ci += span;
      }
      let h = 0;
      for (const c of cells) h = Math.max(h, (await this.measure(c.blocks, c.w - pad * 2)) + pad * 2);
      h = Math.max(h, size * 1.25 + pad * 2);
      const maxH = this.size[1] - this.m.top - this.m.bottom;
      if (this.y + h > this.bottom) {
        this.newPage();
        if (headerRows.length && !row.header) for (const hr of headerRows) await drawRow(hr);
      }
      const hh = Math.min(h, maxH);
      for (const c of cells) {
        const shade = c.cell.shade ?? (c.cell.header || row.header ? '#eef1f5' : undefined);
        this.page.drawRectangle({
          x: c.x, y: this.py(this.y + hh), width: c.w, height: hh,
          color: shade ? safeColor(shade) : undefined,
          borderColor: t.border === false ? undefined : rgb(0.6, 0.6, 0.6), borderWidth: t.border === false ? 0 : 0.5,
        });
        await this.drawAt(this.page, c.blocks, c.x + pad, this.y + pad, c.w - pad * 2, this.y + hh - pad);
      }
      this.y += hh;
    };
    if (!this.page) this.newPage();
    this.y += 2;
    for (const row of t.rows) await drawRow(row);
    this.y += this.base * 0.6;
  }

  async render(blocks: Block[]): Promise<PDFDocument> {
    for (const b of blocks) await this.block(b);
    if (!this.page) this.newPage();
    this.flushNotes();
    await Promise.all(this.pending);
    this.pending = [];
    await this.headersFooters();
    if (this.o.pageNumbers) {
      const f = await this.font({});
      const pages = this.doc.getPages();
      pages.forEach((p, i) => {
        const s = `${i + 1} / ${pages.length}`;
        p.drawText(s, { x: p.getWidth() / 2 - f.widthOfTextAtSize(s, 8) / 2, y: 24, size: 8, font: f, color: rgb(0.45, 0.45, 0.45) });
      });
    }
    return this.doc;
  }

  /** Draw headers / footers on every page, with page fields filled in. */
  private async headersFooters() {
    if (!this.o.header && !this.o.footer) return;
    const pages = this.doc.getPages();
    const fill = (bs: Block[], i: number): Block[] => bs.map((b) => {
      if (b.type === 'p') return { ...b, runs: b.runs.map((r) => (r.field ? { ...r, text: r.field === 'PAGE' ? String(i + 1) : String(pages.length), field: undefined } : { ...r, note: undefined })) };
      if (b.type === 'table') return { ...b, rows: b.rows.map((row) => ({ ...row, cells: row.cells.map((c) => ({ ...c, blocks: fill(c.blocks, i) })) })) };
      return b;
    });
    for (let i = 0; i < pages.length; i++) {
      const p = pages[i];
      const pw = p.getWidth(), ph = p.getHeight();
      const width = pw - this.m.left - this.m.right;
      const hb = this.o.header?.(i, pages.length);
      if (hb?.length) {
        const blocks = fill(hb, i);
        await this.drawFlow(p, blocks, this.m.left, this.o.headerTop ?? Math.max(12, this.m.top / 2), width);
      }
      const fb = this.o.footer?.(i, pages.length);
      if (fb?.length) {
        const blocks = fill(fb, i);
        const h = await this.measure(blocks, width);
        await this.drawFlow(p, blocks, this.m.left, ph - (this.o.footerBottom ?? Math.max(12, this.m.bottom / 2)) - h, width);
      }
    }
  }

  /** drawAt for header/footer content: tables are drawn as simple rows of cells. */
  private async drawFlow(page: PDFPage, blocks: Block[], x: number, top: number, width: number) {
    let y = top;
    for (const b of blocks) {
      if (b.type !== 'table') { y = await this.drawAt(page, [b], x, y, width); continue; }
      for (const row of b.rows) {
        const cols = Math.max(1, row.cells.reduce((n, c) => n + (c.span ?? 1), 0));
        const tot = b.widths?.length === cols ? b.widths.reduce((a, c) => a + c, 0) : 0;
        let cx = x, ci = 0, rowBottom = y;
        for (const c of row.cells) {
          const span = c.span ?? 1;
          const w = tot ? (b.widths!.slice(ci, ci + span).reduce((a, v) => a + v, 0) / tot) * width : (width * span) / cols;
          rowBottom = Math.max(rowBottom, await this.drawAt(page, c.blocks, cx + 2, y, w - 4));
          cx += w; ci += span;
        }
        y = rowBottom;
      }
    }
    return y;
  }
}

export const plain = (text: string, extra: Partial<Para> = {}): Para => ({ type: 'p', runs: [{ text }], ...extra });

/** Colours from documents can be odd ("auto", theme names): never fail on them. */
export function safeColor(c: string) {
  try { return parseColor(c); } catch { return rgb(0, 0, 0); }
}
