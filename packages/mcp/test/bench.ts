/*
 * How long the everyday operations take as documents grow: 10, 100, 1,000 and 5,000 pages.
 *   npm run bench                 all four sizes (a few minutes)
 *   npm run bench -- 10 100       only these sizes
 * Four kinds of document: text, scanned, mixed (every tenth page a scan) and text with a picture on
 * every page; the last three up to 1,000 pages (each page is its own picture).
 * Prints a Markdown table per kind (seconds). Every operation goes through callTool, the entry point the
 * MCP server, the editor and the AI assistant share. docs/PERFORMANCE.md keeps a measured run.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';
import { BUILD, callTool, ToolContext } from '@ustapdf/core';
import { createNodeContext, terminateOcr } from '../src/host.js';

const sizes = process.argv.slice(2).map(Number).filter((n) => n > 0);
if (!sizes.length) sizes.push(10, 100, 1000, 5000);
const out = path.join(os.tmpdir(), 'ustapdf-bench', `run-${Date.now()}`);

/** A report-like document: a heading and 34 lines of text on every A4 page. */
async function sample(pages: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica), bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const words = 'report quarter revenue invoice customer delivery contract amount total payment date order stock region branch'.split(' ');
  for (let p = 1; p <= pages; p++) {
    const page = doc.addPage([595, 842]);
    page.drawText(`Section ${p}: quarterly figures`, { x: 56, y: 780, size: 16, font: bold });
    for (let l = 0; l < 34; l++) {
      const line = Array.from({ length: 11 }, (_, i) => words[(p * 7 + l * 3 + i * 5) % words.length]).join(' ');
      page.drawText(`${line} ${p}-${l}`, { x: 56, y: 750 - l * 20, size: 10.5, font });
    }
    page.drawText(p === Math.ceil(pages / 2) ? 'needle-in-the-middle' : `page ${p}`, { x: 56, y: 50, size: 9, font });
  }
  return doc.save();
}

type Kind = 'text' | 'scan' | 'mixed' | 'pictures';
const KINDS: Record<Kind, { title: string; what: string; max: number }> = {
  text: { title: 'Text documents', what: 'a heading and 34 lines on every A4 page', max: Infinity },
  scan: { title: 'Scanned documents', what: 'every page is one picture (JPEG, 100 dpi) and has no text', max: 1000 },
  mixed: { title: 'Mixed documents', what: 'text pages, every tenth page a scan', max: 1000 },
  pictures: { title: 'Documents with many pictures', what: 'text pages with a different half-page picture on each', max: 1000 },
};

/** The pages of `text` as JPEG files (each page its own picture, as a scanner gives them). */
async function pictures(ctx: ToolContext, name: string, pages: number): Promise<Uint8Array[]> {
  await callTool('open_pdf', { path: name }, ctx);
  const r = await callTool('export_images', { format: 'jpeg', dpi: 100, outputDir: `img-${pages}` }, ctx);
  if (r.isError) throw new Error(r.text);
  await callTool('close_document', {}, ctx);
  const dir = path.join(out, `img-${pages}`);
  const files = (await fs.readdir(dir)).sort();
  return Promise.all(files.map((f) => fs.readFile(path.join(dir, f))));
}

/** The other kinds are built from the text document and the pictures of its pages. */
async function variant(kind: Kind, text: Uint8Array, jpgs: Uint8Array[]): Promise<Uint8Array> {
  if (kind === 'text') return text;
  const doc = kind === 'scan' ? await PDFDocument.create() : await PDFDocument.load(text);
  for (let i = 0; i < jpgs.length; i++) {
    if (kind === 'mixed' && i % 10 !== 9) continue;
    const img = await doc.embedJpg(jpgs[i]);
    if (kind === 'pictures') { doc.getPage(i).drawImage(img, { x: 300, y: 120, width: 240, height: 340 }); continue; }
    if (kind === 'mixed') doc.removePage(i);
    (kind === 'mixed' ? doc.insertPage(i, [595, 842]) : doc.addPage([595, 842])).drawImage(img, { x: 0, y: 0, width: 595, height: 842 });
  }
  return doc.save();
}

async function main() {
  await fs.mkdir(out, { recursive: true });
  process.env.USTAPDF_WORKFLOWS = path.join(out, 'workflows.json');
  // a row is left out of the kinds it cannot be asked of (there is no word to change on a scan)
  const rows: [string, (n: number) => Record<string, unknown>, string, Kind[]?][] = [
    ['Open', (n) => ({ path: `in-${n}.pdf` }), 'open_pdf'],
    ['Read the text of one page', (n) => ({ pages: String(Math.ceil(n / 2)) }), 'get_text', ['text', 'mixed', 'pictures']],
    ['Search every page', () => ({ query: 'needle-in-the-middle' }), 'search_text', ['text', 'mixed', 'pictures']],
    ['Show one page (picture)', (n) => ({ page: Math.ceil(n / 2), dpi: 110 }), 'render_page'],
    ['Recognise the text of one scanned page (OCR)', () => ({ pages: '10', lang: 'eng' }), 'ocr', ['scan', 'mixed']],
    ['Change a word on one page', () => ({ find: 'Section 1:', replace: 'Chapter 1:', pages: '1' }), 'replace_text', ['text', 'mixed', 'pictures']],
    ['Number every page', () => ({}), 'add_page_numbers'],
    ['Rotate every page', () => ({ pages: 'all', angle: 90 }), 'rotate_pages'],
    ['Delete one page', () => ({ pages: '2' }), 'delete_pages'],
    ['Undo', () => ({}), 'undo'],
    ['Save', (n) => ({ path: `out-${n}.pdf`, overwrite: true }), 'save_pdf'],
  ];
  // warm up: the first call loads the PDF libraries, which is not what is measured here
  await fs.writeFile(path.join(out, 'warm.pdf'), await sample(2));
  const warm: ToolContext = await createNodeContext({ root: out, origin: 'bench' });
  for (const [tool, args] of [['open_pdf', { path: 'warm.pdf' }], ['search_text', { query: 'page' }], ['render_page', { page: 1 }], ['add_page_numbers', {}]] as const) await callTool(tool, args, warm);
  // the OCR engine too: loading it and its language data is not part of reading a page
  const warmJpg = await pictures(warm, 'warm.pdf', 2);
  await fs.writeFile(path.join(out, 'warm-scan.pdf'), await variant('scan', await sample(2), warmJpg));
  await callTool('open_pdf', { path: 'warm-scan.pdf' }, warm);
  await callTool('ocr', { pages: '1', lang: 'eng' }, warm);
  const tables: string[] = [];
  for (const kind of Object.keys(KINDS) as Kind[]) {
    const table: Record<string, string[]> = {};
    const head: string[] = [], sizeRow: string[] = [];
    for (const n of sizes.filter((s) => s <= KINDS[kind].max)) {
      const text = await sample(n);
      await fs.writeFile(path.join(out, `text-${n}.pdf`), text);
      const bytes = await variant(kind, text, kind === 'text' ? [] : await pictures(warm, `text-${n}.pdf`, n));
      await fs.writeFile(path.join(out, `in-${n}.pdf`), bytes);
      head.push(`${n.toLocaleString('en')} pages`);
      sizeRow.push(`${(bytes.length / 1e6).toFixed(1)} MB`);
      // a fresh context per size: nothing is cached from the smaller documents
      const ctx: ToolContext = await createNodeContext({ root: out, origin: 'bench' });
      for (const [label, args, tool, only] of rows) {
        if (only && !only.includes(kind)) continue;
        const t0 = performance.now();
        const r = await callTool(tool, args(n), ctx);
        const s = (performance.now() - t0) / 1000;
        (table[label] ??= []).push(r.isError ? `failed: ${r.text.split('\n')[0].slice(0, 60)}` : s < 0.1 ? s.toFixed(3) : s < 10 ? s.toFixed(2) : s.toFixed(0));
        console.error(`${kind} · ${n} pages · ${label}: ${r.isError ? 'FAILED ' + r.text.split('\n')[0] : s.toFixed(3) + ' s'}`);
      }
      await callTool('close_document', {}, ctx);
      await fs.rm(path.join(out, `img-${n}`), { recursive: true, force: true });
    }
    if (!head.length) continue;
    tables.push([`### ${KINDS[kind].title}\n\n${KINDS[kind].what[0].toUpperCase()}${KINDS[kind].what.slice(1)}.\n`,
      `| Operation | ${head.join(' | ')} |\n|---|${head.map(() => '---:').join('|')}|`, `| File size | ${sizeRow.join(' | ')} |`,
      ...rows.filter(([label]) => table[label]).map(([label]) => `| ${label} | ${table[label].join(' | ')} |`)].join('\n'));
  }
  const mem = Math.round(process.memoryUsage().rss / 1e6);
  console.log(`UstaPDF ${BUILD.version} (${BUILD.commit ?? ''}), Node ${process.version}, ${os.cpus()[0]?.model.trim()}, ${Math.round(os.totalmem() / 1e9)} GB RAM. Seconds; memory at the end ${mem} MB.\n`);
  console.log(tables.join('\n\n'));
  await terminateOcr?.();
  await fs.rm(out, { recursive: true, force: true });
}
main().catch((e) => { console.error(e); process.exit(1); });
