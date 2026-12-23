/*
 * The lab's judge: runs UstaPDF on a document and compares what comes out with what was written
 * down when the document was made. Every figure is counted, none is estimated; a score is the
 * lowest of its parts, so one wrong aspect cannot hide behind the others.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { callTool, measure, scan, ToolContext } from '@ustapdf/core';
import type { LabDoc, Rect } from './gen.js';

export interface Score { score: number; parts: Record<string, number>; detail: string }

const tokens = (s: string) => s.normalize('NFC').match(/[\p{L}\p{N}]+/gu) ?? [];
const round = (n: number) => Math.round(n * 1000) / 1000;
const f1 = (hit: number, found: number, wanted: number) => (!found && !wanted ? 1 : hit ? (2 * hit) / (found + wanted) : 0);
const finish = (parts: Record<string, number>, detail: string): Score => {
  for (const k of Object.keys(parts)) parts[k] = round(parts[k]);
  return { score: Math.min(...Object.values(parts)), parts, detail };
};
/** How many of `want` are in `have`, each occurrence once. */
function recall(want: string[], have: string[]): number {
  if (!want.length) return 1;
  const left = new Map<string, number>();
  for (const w of have) left.set(w, (left.get(w) ?? 0) + 1);
  let n = 0;
  for (const w of want) { const k = left.get(w); if (k) { n++; left.set(w, k - 1); } }
  return n / want.length;
}
async function must(ctx: ToolContext, tool: string, args: Record<string, unknown>) {
  const r = await callTool(tool, args, ctx);
  if (r.isError) throw new Error(`${tool}: ${r.text.split('\n')[0]}`);
  return r;
}
async function pageTexts(ctx: ToolContext): Promise<string[]> {
  const r = await must(ctx, 'get_text', { maxChars: 400000 });
  return r.text.split(/^--- page \d+ ---$/m).slice(1);
}

async function scanned(ctx: ToolContext, doc: LabDoc, open: { data?: unknown }): Promise<Score> {
  const found: number[] = (open.data as any)?.scanned?.pages ?? [];
  const want = new Set(doc.truth.scanned!);
  const hit = found.filter((p) => want.has(p)).length;
  const missed = [...want].filter((p) => !found.includes(p)), extra = found.filter((p) => !want.has(p));
  return finish({ pages: f1(hit, found.length, want.size) }, missed.length || extra.length ? `missed ${missed.join(',') || '-'}; wrongly named ${extra.join(',') || '-'}` : '');
}

async function order(ctx: ToolContext, doc: LabDoc, dir: string): Promise<Score> {
  const blocks = doc.truth.blocks!;
  const source = blocks.map((b) => b.text).join(' ');
  const parts: Record<string, number> = {};
  const notes: string[] = [];
  const read = async (format: 'md' | 'docx' | 'html') => {
    const r = await must(ctx, 'export_document', { format, path: `${doc.id}.${format}`, overwrite: true });
    return measure.textOfFile(format, new Uint8Array(await fs.readFile((r.data as any).path ?? path.join(dir, `${doc.id}.${format}`))));
  };
  for (const format of ['md', 'docx', 'html'] as const) {
    const text = await read(format);
    if (text === undefined) { parts[format] = 0; notes.push(`${format} could not be read back`); continue; }
    const k = measure.textKept(source, text);
    parts[format] = Math.min(k.share, 1 - (k.moved ?? 0));
    if (k.share < 1) notes.push(`${format}: ${k.kept}/${k.words} words`);
    if (k.parts) notes.push(`${format}: ${k.parts} part(s) moved (${Math.round((k.moved ?? 0) * 100)}%)`);
    if (format !== 'md') continue;
    // paragraphs in one piece, and headings as headings
    const flat = ` ${tokens(text).join(' ')} `;
    const paras = blocks.filter((b) => b.type === 'p');
    const whole = paras.filter((b) => flat.includes(` ${tokens(b.text).join(' ')} `)).length;
    parts.paragraphs = paras.length ? whole / paras.length : 1;
    if (whole < paras.length) notes.push(`${paras.length - whole} paragraph(s) broken up`);
    const heads = [...text.matchAll(/^(#{1,6})\s+(.+)$/gm)].map((m) => tokens(m[2]).join(' '));
    const want = blocks.filter((b) => b.type !== 'p').map((b) => tokens(b.text).join(' '));
    const hit = want.filter((h) => heads.includes(h)).length;
    parts.headings = f1(hit, heads.length, want.length);
    if (hit < want.length || heads.length > want.length) notes.push(`headings: ${hit} of ${want.length} found, ${heads.length - hit} wrong`);
  }
  return finish(parts, notes.join('; '));
}

async function table(ctx: ToolContext, doc: LabDoc): Promise<Score> {
  const r = await must(ctx, 'extract_tables', {});
  const found: { page: number; rows: string[][] }[] = (r.data as any).tables ?? [];
  const want = doc.truth.tables!;
  const same = (a: string[], b: string[]) => a.length === b.length && a.every((c, i) => c.trim() === b[i].trim());
  let rows = 0;
  const notes: string[] = [];
  for (const t of want) {
    let best = 0, shape = '';
    for (const f of found.filter((x) => x.page === t.page)) {
      const n = t.rows.filter((row) => f.rows.some((fr) => same(row, fr))).length / t.rows.length;
      if (n >= best) { best = n; shape = `${f.rows.length}×${Math.max(...f.rows.map((x) => x.length))}`; }
    }
    rows += best;
    if (best < 1) notes.push(`${Math.round(best * t.rows.length)} of ${t.rows.length} rows right${shape ? ` (read as ${shape}, written ${t.rows.length}×${t.rows[0].length})` : ' (no table found)'}`);
  }
  if (found.length > want.length) notes.push(`${found.length - want.length} table(s) too many`);
  // a page without a table: any table found there is wrong
  if (!want.length) return finish({ tables: found.length ? 0 : 1 }, found.length ? `${found.length} table(s) where there is none: ${found[0].rows.slice(0, 2).map((x) => x.join(' | ')).join(' // ').slice(0, 100)}` : '');
  return finish({ rows: rows / want.length, tables: found.length <= want.length ? 1 : want.length / found.length }, notes.join('; '));
}

async function text(ctx: ToolContext, doc: LabDoc): Promise<Score> {
  const pages = await pageTexts(ctx);
  const per = doc.truth.words!.map((w, i) => recall(w.flatMap(tokens), tokens(pages[i] ?? '')));
  const words = per.reduce((a, b) => a + b, 0) / per.length;
  const s = await must(ctx, 'search_text', { query: doc.truth.phrase!.text, caseSensitive: true });
  const count = (s.data as any).count as number;
  return finish({ words, search: count === doc.truth.phrase!.count ? 1 : 0 }, [words < 1 ? `${Math.round(words * 100)}% of the words read` : '', count !== doc.truth.phrase!.count ? `phrase found ${count} time(s), written ${doc.truth.phrase!.count}` : ''].filter(Boolean).join('; '));
}

/** Pixels that differ between two pictures of a page, inside and outside an area (points from the top-left). */
function changed(a: { width: number; height: number; data: Uint8ClampedArray; scale: number }, b: typeof a, area?: Rect): { inside: number; outside: number } {
  if (a.width !== b.width || a.height !== b.height) return { inside: 0, outside: a.width * a.height };
  const s = a.scale, pad = 3;
  const x0 = area ? (area.x - pad) * s : 0, x1 = area ? (area.x + area.width + pad) * s : 0, y0 = area ? (area.y - pad) * s : 0, y1 = area ? (area.y + area.height + pad) * s : 0;
  let inside = 0, outside = 0;
  for (let y = 0; y < a.height; y++) for (let x = 0; x < a.width; x++) {
    const i = (y * a.width + x) * 4;
    if (Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) + Math.abs(a.data[i + 2] - b.data[i + 2]) < 60) continue;
    if (area && x >= x0 && x <= x1 && y >= y0 && y <= y1) inside++; else outside++;
  }
  return { inside, outside };
}

async function edit(ctx: ToolContext, doc: LabDoc): Promise<Score> {
  const e = doc.truth.edit!, engine = ctx.engine!;
  const before = ctx.ws.get().bytes, n = ctx.ws.get().pageCount;
  await must(ctx, e.tool, e.args);
  const after = ctx.ws.get().bytes;
  let inside = 0, outside = 0;
  for (let p = 1; p <= n; p++) {
    const d = changed(await engine.renderPixels!(before, p, { dpi: 72 }), await engine.renderPixels!(after, p, { dpi: 72 }), p === e.page || e.everyPage ? e.area : undefined);
    inside += d.inside; outside += d.outside;
  }
  const parts: Record<string, number> = { changed: inside > 0 ? 1 : 0, elsewhere: outside === 0 ? 1 : 0 };
  const notes = [inside ? '' : 'nothing changed where the edit was asked', outside ? `${outside} pixel(s) changed outside the edited place` : ''];
  if (e.gone) {
    const left = ((await must(ctx, 'search_text', { query: e.gone })).data as any).count as number;
    parts.removed = left ? 0 : 1;
    if (left) notes.push(`"${e.gone}" is still found`);
  }
  return finish(parts, notes.filter(Boolean).join('; '));
}

async function rotated(ctx: ToolContext, doc: LabDoc): Promise<Score> {
  const pages = await pageTexts(ctx);
  const words = recall(doc.truth.words![0].flatMap(tokens), tokens(pages[0] ?? ''));
  const s = await must(ctx, 'search_text', { query: doc.truth.phrase!.text, caseSensitive: true });
  const hits = (s.data as any).hits as { page: number; rects: Rect[] }[];
  // the place a match is reported at must have the writing in it
  let where = 0;
  if (hits.length === 1) {
    const ink = await Promise.all(hits[0].rects.map(async (r) => scan.inkRatio(await ctx.engine!.renderPixels!(ctx.ws.get().bytes, hits[0].page, { dpi: 144, region: r }))));
    where = ink.length && ink.every((x) => x > 0.03) ? 1 : 0;
  }
  return finish({ words, search: hits.length === 1 ? 1 : 0, where }, [words < 1 ? `${Math.round(words * 100)}% of the words read` : '', hits.length !== 1 ? `phrase found ${hits.length} time(s)` : where ? '' : 'the reported place has no writing in it'].filter(Boolean).join('; '));
}

async function form(ctx: ToolContext, doc: LabDoc): Promise<Score> {
  const r = await must(ctx, 'detect_form_fields', { dryRun: true });
  const found: (Rect & { page: number; type: string })[] = (r.data as any).fields ?? [];
  const want = doc.truth.boxes!;
  const iou = (a: Rect, b: Rect) => {
    const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x), h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    return w <= 0 || h <= 0 ? 0 : (w * h) / (a.width * a.height + b.width * b.height - w * h);
  };
  const used = new Set<number>();
  let hit = 0;
  for (const b of want) {
    const k = found.findIndex((f, i) => !used.has(i) && f.page === b.page && (f.type === 'checkbox') === (b.type === 'check') && iou(f, b.rect) >= 0.5);
    if (k >= 0) { used.add(k); hit++; }
  }
  return finish({ boxes: f1(hit, found.length, want.length) }, hit < want.length || found.length > hit ? `${hit} of ${want.length} boxes found, ${found.length - hit} wrong` : '');
}

async function ocr(ctx: ToolContext, doc: LabDoc): Promise<Score> {
  await must(ctx, 'ocr', process.env.LAB_OCR_LANG ? { lang: process.env.LAB_OCR_LANG } : {});
  const pages = await pageTexts(ctx);
  const words = recall(doc.truth.words![0].flatMap(tokens), tokens(pages[0] ?? ''));
  return finish({ words }, words < 1 ? `${Math.round(words * 100)}% of the words recognised` : '');
}

/** Editable OCR: the words are drawn in the family the page is set in, bold where it is bold and italic where it leans. */
async function face(ctx: ToolContext, doc: LabDoc): Promise<Score> {
  const r = await must(ctx, 'ocr', { mode: 'editable', ...(process.env.LAB_OCR_LANG ? { lang: process.env.LAB_OCR_LANG } : {}) });
  const f = (r.data as any)?.pages?.[0]?.face as { family: string; bold: number; italic: number; lines: number } | undefined;
  const want = doc.truth.face!;
  if (!f) return finish({ family: 0, weight: 0, slant: 0 }, 'no face reported');
  const share = (n: number, yes: boolean) => (f.lines ? (yes ? n : f.lines - n) / f.lines : 0);
  const parts = { family: f.family === want.family ? 1 : 0, weight: share(f.bold, want.bold), slant: share(f.italic, want.italic) };
  const notes = [parts.family ? '' : `drawn in ${f.family}, set in ${want.family}`, parts.weight === 1 ? '' : `${f.bold} of ${f.lines} lines bold`, parts.slant === 1 ? '' : `${f.italic} of ${f.lines} lines italic`].filter(Boolean);
  // and it is still the same text
  const pages = await pageTexts(ctx);
  const words = recall(want ? doc.truth.words![0].flatMap(tokens) : [], tokens(pages[0] ?? ''));
  return finish({ ...parts, words: words >= 0.97 ? 1 : words }, [...notes, words >= 0.97 ? '' : `${Math.round(words * 100)}% of the words`].filter(Boolean).join('; '));
}

/** Run one document through UstaPDF and compare. An error in a tool is a score of 0, with the error as the detail. */
export async function scoreDoc(ctx: ToolContext, doc: LabDoc, dir: string): Promise<Score> {
  await fs.writeFile(path.join(dir, `${doc.id}.pdf`), doc.bytes);
  let opened = false;
  try {
    const open = await must(ctx, 'open_pdf', { path: `${doc.id}.pdf` });
    opened = true;
    switch (doc.kind) {
      case 'scan': return await scanned(ctx, doc, open);
      case 'order': return await order(ctx, doc, dir);
      case 'table': return await table(ctx, doc);
      case 'text': return await text(ctx, doc);
      case 'edit': return await edit(ctx, doc);
      case 'rotated': return await rotated(ctx, doc);
      case 'form': return await form(ctx, doc);
      case 'ocr': return await ocr(ctx, doc);
      case 'face': return await face(ctx, doc);
    }
  } catch (e: any) {
    return { score: 0, parts: { error: 0 }, detail: `error: ${e?.message ?? e}` };
  } finally {
    if (opened) await callTool('close_document', {}, ctx);
  }
}
