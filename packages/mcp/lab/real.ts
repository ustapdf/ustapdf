/*
 * Real documents. Two sources:
 *
 * realDocs: PDFs of your own, in a folder that never leaves the computer. Nobody wrote down their
 * right answers, so they are held to what must be true of any document: it opens, saving it changes
 * no page, converting it keeps its words and their order, an edit changes only its place. A file
 * `<name>.truth.json` next to a PDF ({ "scanned": [2, 7] }) adds a written answer.
 *
 * docLayNet: pages of DocLayNet (IBM, CDLA-Permissive-1.0), where people marked titles, section
 * headings and tables. UstaPDF's headings and tables are compared with those marks.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { callTool, measure, ToolContext } from '@ustapdf/core';

const tokens = (s: string) => s.normalize('NFC').match(/[\p{L}\p{N}]+/gu) ?? [];
const pct = (a: number, b: number) => (b ? `${(Math.floor((a / b) * 1000) / 10).toFixed(1)}%` : '–');
const spreadPages = (n: number, max: number) => (n <= max ? Array.from({ length: n }, (_, i) => i + 1) : [...new Set(Array.from({ length: max }, (_, i) => 1 + Math.round((i * (n - 1)) / (max - 1))))]);

function differ(a: { width: number; height: number; data: Uint8ClampedArray; scale: number }, b: typeof a, below?: number): number {
  if (a.width !== b.width || a.height !== b.height) return a.width * a.height;
  let n = 0;
  const rows = below === undefined ? a.height : Math.floor(below * a.scale);
  for (let y = 0; y < rows; y++) for (let x = 0; x < a.width; x++) {
    const i = (y * a.width + x) * 4;
    if (Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) + Math.abs(a.data[i + 2] - b.data[i + 2]) >= 60) n++;
  }
  return n;
}

export async function realDocs(ctx: ToolContext, dir: string, out: string): Promise<string> {
  const files = (await fs.readdir(dir)).filter((f) => /\.pdf$/i.test(f)).sort();
  const work = path.join(out, 'work');
  const rows: string[] = [], problems: string[] = [];
  let n = 0;
  for (const f of files) {
    n++;
    const cell: string[] = [];
    const bad = (what: string) => problems.push(`- \`${f}\`: ${what}`);
    await fs.copyFile(path.join(dir, f), path.join(work, 'in.pdf'));
    const open = await callTool('open_pdf', { path: 'in.pdf' }, ctx);
    if (open.isError) { rows.push(`| ${f} | – | does not open | | | | |`); bad(`does not open: ${open.text.split('\n')[0]}`); continue; }
    try {
      const data = open.data as any, pages: number = data.info.pageCount;
      const scanned: number[] = data.scanned?.pages ?? [];
      const restricted = !!data.restricted;
      let truth: { scanned?: number[] } | undefined;
      try { truth = JSON.parse(await fs.readFile(path.join(dir, f.replace(/\.pdf$/i, '.truth.json')), 'utf8')); } catch { /* none */ }
      cell.push(String(pages), truth?.scanned ? (truth.scanned.join() === scanned.join() ? `${scanned.length} ✓` : `${scanned.length} ✗`) : String(scanned.length));
      if (truth?.scanned && truth.scanned.join() !== scanned.join()) bad(`scanned pages: found ${scanned.join(',') || 'none'}, written ${truth.scanned.join(',') || 'none'}`);
      if (restricted) { rows.push(`| ${f} | ${cell.join(' | ')} | restricted by its author: not changed | | | |`); continue; }
      const engine = ctx.engine!, before = ctx.ws.get().bytes;
      const look = spreadPages(pages, 12);
      // saving changes no page
      const saved = await callTool('save_pdf', { path: 'saved.pdf', overwrite: true }, ctx);
      let diff = 0;
      if (saved.isError) { cell.push('error'); bad(`save: ${saved.text.split('\n')[0]}`); } else {
        const again = new Uint8Array(await fs.readFile(path.join(work, 'saved.pdf')));
        for (const p of look) diff += differ(await engine.renderPixels!(before, p, { dpi: 60 }), await engine.renderPixels!(again, p, { dpi: 60 }));
        cell.push(diff ? `✗ ${diff} px` : '✓');
        if (diff) bad(`saving changed ${diff} pixel(s) on the ${look.length} page(s) looked at`);
      }
      // converting keeps the words and their order
      const source = (await callTool('get_text', { maxChars: 400000 }, ctx)).text.replace(/^--- page \d+ ---$/gm, ' ').replace(/\[no text layer[^\]]*\]/g, ' ');
      const conv: string[] = [];
      if (tokens(source).length < 20) conv.push('no text');
      else for (const format of ['md', 'docx', 'html'] as const) {
        const r = await callTool('export_document', { format, path: `conv.${format}`, overwrite: true }, ctx);
        const text = r.isError ? undefined : measure.textOfFile(format, new Uint8Array(await fs.readFile(path.join(work, `conv.${format}`))));
        if (text === undefined) { conv.push(`${format} ✗`); bad(`${format}: ${r.isError ? r.text.split('\n')[0] : 'could not be read back'}`); continue; }
        const k = measure.textKept(source, text);
        conv.push(`${format} ${Math.floor(k.share * 100)}%${k.parts ? ` (${k.parts} moved)` : ''}`);
        if (k.share < 0.97) bad(`${format}: ${k.kept} of ${k.words} words kept`);
        if (k.parts) bad(`${format}: ${k.parts} part(s), ${Math.round((k.moved ?? 0) * 100)}% of the text, in another order than the PDF stores it (columns or side notes; look whether the order reads right)`);
      }
      cell.push(conv.join(', '));
      // page numbers change only the foot of the page
      const num = await callTool('add_page_numbers', {}, ctx);
      if (num.isError) { cell.push('error'); bad(`page numbers: ${num.text.split('\n')[0]}`); } else {
        const after = ctx.ws.get().bytes;
        let stray = 0;
        for (const p of look) {
          const a = await engine.renderPixels!(before, p, { dpi: 60 }), b = await engine.renderPixels!(after, p, { dpi: 60 });
          stray += differ(a, b, a.pageHeight - 70);
        }
        cell.push(stray ? `✗ ${stray} px` : '✓');
        if (stray) bad(`page numbers changed ${stray} pixel(s) above the foot of the page`);
      }
      rows.push(`| ${f} | ${cell.join(' | ')} |`);
    } catch (e: any) {
      rows.push(`| ${f} | error | | | | |`); bad(`error: ${e?.message ?? e}`);
    } finally {
      for (const d of ctx.ws.list()) await callTool('close_document', { doc: d.id }, ctx);
    }
  }
  return [`${n} document(s) from ${dir}\n`, '| Document | Pages | Scanned pages | Saved unchanged | Converted (words kept) | Page numbers only at the foot |', '|---|---:|---:|---|---|---|', ...rows,
    '', problems.length ? `### To look at (${problems.length})\n\n${problems.join('\n')}` : 'Nothing to look at.'].join('\n');
}

interface Ann { id_box: number; box: number[]; text: string; category: string }

export async function docLayNet(ctx: ToolContext, dir: string, limit: number, detailFile?: string): Promise<string> {
  const root = (await fs.readdir(dir)).includes('small_dataset') ? path.join(dir, 'small_dataset') : dir;
  const pages: { pdf: string; ann: string }[] = [];
  for (const split of ['test', 'val', 'train']) {
    const p = path.join(root, split, 'pdfs');
    let names: string[] = [];
    try { names = (await fs.readdir(p)).filter((f) => f.endsWith('.pdf')).sort(); } catch { continue; }
    for (const f of names) pages.push({ pdf: path.join(p, f), ann: path.join(root, split, 'annotations', f.replace(/\.pdf$/, '.json')) });
  }
  const todo = limit > 0 ? pages.slice(0, limit) : pages;
  const work = (ctx.files as any).root as string;
  const c = { pages: 0, errors: 0, headWant: 0, headHit: 0, headFound: 0, headRight: 0, tabPages: 0, tabPagesHit: 0, tabFoundPages: 0, tabFoundRight: 0, words: 0, wordsKept: 0, scanned: 0 };
  const byType: Record<string, { want: number; hit: number }> = {};
  const errors: string[] = [];
  const detail: unknown[] = [];
  for (const [i, pg] of todo.entries()) {
    if (i % 50 === 0) console.error(`${i} of ${todo.length}`);
    let ann: { metadata: any; form: Ann[] };
    try { ann = JSON.parse(await fs.readFile(pg.ann, 'utf8')); } catch { continue; }
    await fs.copyFile(pg.pdf, path.join(work, 'page.pdf'));
    const open = await callTool('open_pdf', { path: 'page.pdf' }, ctx);
    if (open.isError) { c.errors++; errors.push(`${path.basename(pg.pdf)}: ${open.text.split('\n')[0]}`); continue; }
    try {
      c.pages++;
      if ((open.data as any).scanned?.pages?.length) c.scanned++;
      // the marked blocks: the lines of a block share its id
      const blocks = new Map<number, { category: string; text: string }>();
      for (const a of ann.form) { const b = blocks.get(a.id_box); if (b) b.text += ` ${a.text}`; else blocks.set(a.id_box, { category: a.category, text: a.text }); }
      const heads = [...blocks.values()].filter((b) => b.category === 'Title' || b.category === 'Section-header').map((b) => tokens(b.text).join(' ')).filter(Boolean);
      const hasTable = [...blocks.values()].some((b) => b.category === 'Table');
      const md = await callTool('export_document', { format: 'md', path: 'page.md', overwrite: true }, ctx);
      if (md.isError) { c.errors++; errors.push(`${path.basename(pg.pdf)}: ${md.text.split('\n')[0]}`); continue; }
      const text = await fs.readFile(path.join(work, 'page.md'), 'utf8');
      const mine = [...text.matchAll(/^(#{1,6})\s+(.+)$/gm)].map((m) => tokens(m[2]).join(' ')).filter(Boolean);
      const cat = ann.metadata.doc_category as string;
      byType[cat] ??= { want: 0, hit: 0 };
      // a heading counts as found when UstaPDF made a heading of the same words (or of a line of it)
      const match = (a: string, b: string) => a === b || (a.length > 8 && b.includes(a)) || (b.length > 8 && a.includes(b));
      for (const h of heads) { c.headWant++; byType[cat].want++; if (mine.some((m) => match(m, h))) { c.headHit++; byType[cat].hit++; } }
      for (const m of mine) { c.headFound++; if (heads.some((h) => match(m, h))) c.headRight++; }
      const tables = ((await callTool('extract_tables', {}, ctx)).data as any)?.tables ?? [];
      if (hasTable) { c.tabPages++; if (tables.length) c.tabPagesHit++; }
      if (tables.length) { c.tabFoundPages++; if (hasTable) c.tabFoundRight++; }
      // what was taken for something it is not, by what people marked it as: where the work is
      const kindOf = (words: string[]) => {
        const n: Record<string, number> = {};
        for (const a of ann.form) { const t = new Set(tokens(a.text)); const hit = words.filter((w) => t.has(w)).length; if (hit) n[a.category] = (n[a.category] ?? 0) + hit; }
        return Object.entries(n).sort((x, y) => y[1] - x[1])[0]?.[0] ?? 'nothing marked';
      };
      const d = { pdf: path.basename(pg.pdf), kind: cat, falseTables: [] as { as: string; rows: string[][] }[], wrongHeadings: [] as { as: string; text: string }[], missedHeadings: [] as string[] };
      if (!hasTable) for (const t of tables) d.falseTables.push({ as: kindOf(tokens((t.rows as string[][]).flat().join(' '))), rows: (t.rows as string[][]).slice(0, 4).map((r) => r.map((x) => String(x).slice(0, 40))) });
      for (const m of mine) if (!heads.some((h) => match(m, h))) d.wrongHeadings.push({ as: kindOf(m.split(' ')), text: m.slice(0, 80) });
      for (const h of heads) if (!mine.some((m) => match(m, h))) d.missedHeadings.push(h.slice(0, 80));
      if (d.falseTables.length || d.wrongHeadings.length || d.missedHeadings.length) detail.push(d);
      // every marked line of text should be in the Markdown
      const source = ann.form.filter((a) => a.category !== 'Picture').map((a) => a.text).join(' ');
      const k = measure.textKept(source, text);
      c.words += k.words; c.wordsKept += k.kept;
    } catch (e: any) {
      c.errors++; errors.push(`${path.basename(pg.pdf)}: ${e?.message ?? e}`);
    } finally {
      for (const d of ctx.ws.list()) await callTool('close_document', { doc: d.id }, ctx);
    }
  }
  const tally = (list: string[]) => { const n: Record<string, number> = {}; for (const x of list) n[x] = (n[x] ?? 0) + 1; return Object.entries(n).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', '); };
  const D = detail as { falseTables: { as: string }[]; wrongHeadings: { as: string }[] }[];
  if (detailFile) await fs.writeFile(detailFile, JSON.stringify(detail, null, 1));
  const causes = ['', '### What was taken for something else', '', `- Tables where none is marked, by what the words are marked as: ${tally(D.flatMap((x) => x.falseTables.map((t) => t.as)))}`, `- Headings that are not marked as headings, by what they are marked as: ${tally(D.flatMap((x) => x.wrongHeadings.map((t) => t.as)))}`];
  return [`DocLayNet: ${c.pages} page(s) read, ${c.errors} error(s)\n`,
    '| Measure | Result | Counted |', '|---|---:|---|',
    `| Marked headings that UstaPDF made headings | ${pct(c.headHit, c.headWant)} | ${c.headHit} of ${c.headWant} |`,
    `| UstaPDF's headings that are marked as headings | ${pct(c.headRight, c.headFound)} | ${c.headRight} of ${c.headFound} |`,
    `| Pages with a marked table where a table was found | ${pct(c.tabPagesHit, c.tabPages)} | ${c.tabPagesHit} of ${c.tabPages} |`,
    `| Pages where a table was found that have a marked table | ${pct(c.tabFoundRight, c.tabFoundPages)} | ${c.tabFoundRight} of ${c.tabFoundPages} |`,
    `| Marked words that are in the Markdown | ${pct(c.wordsKept, c.words)} | ${c.wordsKept} of ${c.words} |`,
    `| Pages named as scanned | ${c.scanned} | of ${c.pages} |`,
    '', '### Headings by kind of document', '', '| Kind | Found | Counted |', '|---|---:|---|',
    ...Object.entries(byType).sort().map(([k, v]) => `| ${k} | ${pct(v.hit, v.want)} | ${v.hit} of ${v.want} |`),
    ...causes,
    ...(errors.length ? ['', `### Errors (${errors.length})`, '', ...errors.slice(0, 30).map((e) => `- ${e}`)] : [])].join('\n');
}
