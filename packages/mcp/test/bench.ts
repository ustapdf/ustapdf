/*
 * How long the everyday operations take as documents grow: 10, 100, 1,000 and 5,000 pages.
 *   npm run bench                 all four sizes (a few minutes)
 *   npm run bench -- 10 100       only these sizes
 * Prints a Markdown table (seconds). Every operation goes through callTool, the entry point the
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

async function main() {
  await fs.mkdir(out, { recursive: true });
  process.env.USTAPDF_WORKFLOWS = path.join(out, 'workflows.json');
  const rows: [string, (n: number) => Record<string, unknown>, string][] = [
    ['Open', (n) => ({ path: `in-${n}.pdf` }), 'open_pdf'],
    ['Read the text of one page', (n) => ({ pages: String(Math.ceil(n / 2)) }), 'get_text'],
    ['Search every page', () => ({ query: 'needle-in-the-middle' }), 'search_text'],
    ['Show one page (picture)', (n) => ({ page: Math.ceil(n / 2), dpi: 110 }), 'render_page'],
    ['Change a word on one page', () => ({ find: 'Section 1:', replace: 'Chapter 1:', pages: '1' }), 'replace_text'],
    ['Number every page', () => ({}), 'add_page_numbers'],
    ['Rotate every page', () => ({ pages: 'all', angle: 90 }), 'rotate_pages'],
    ['Delete one page', () => ({ pages: '2' }), 'delete_pages'],
    ['Undo', () => ({}), 'undo'],
    ['Save', (n) => ({ path: `out-${n}.pdf` }), 'save_pdf'],
  ];
  // warm up: the first call loads the PDF libraries, which is not what is measured here
  await fs.writeFile(path.join(out, 'warm.pdf'), await sample(2));
  const warm: ToolContext = await createNodeContext({ root: out, origin: 'bench' });
  for (const [tool, args] of [['open_pdf', { path: 'warm.pdf' }], ['search_text', { query: 'page' }], ['render_page', { page: 1 }], ['add_page_numbers', {}]] as const) await callTool(tool, args, warm);
  const table: Record<string, string[]> = {};
  const head: string[] = [], sizeRow: string[] = [];
  for (const n of sizes) {
    const bytes = await sample(n);
    await fs.writeFile(path.join(out, `in-${n}.pdf`), bytes);
    head.push(`${n.toLocaleString('en')} pages`);
    sizeRow.push(`${(bytes.length / 1e6).toFixed(1)} MB`);
    // a fresh context per size: nothing is cached from the smaller documents
    const ctx: ToolContext = await createNodeContext({ root: out, origin: 'bench' });
    for (const [label, args, tool] of rows) {
      const t0 = performance.now();
      const r = await callTool(tool, args(n), ctx);
      const s = (performance.now() - t0) / 1000;
      (table[label] ??= []).push(r.isError ? `failed: ${r.text.split('\n')[0].slice(0, 60)}` : s < 0.1 ? s.toFixed(3) : s < 10 ? s.toFixed(2) : s.toFixed(0));
      console.error(`${n} pages · ${label}: ${r.isError ? 'FAILED ' + r.text.split('\n')[0] : s.toFixed(3) + ' s'}`);
    }
    await callTool('close_document', {}, ctx);
  }
  const mem = Math.round(process.memoryUsage().rss / 1e6);
  console.log(`UstaPDF ${BUILD.version} (${BUILD.commit ?? ''}), Node ${process.version}, ${os.cpus()[0]?.model.trim()}, ${Math.round(os.totalmem() / 1e9)} GB RAM. Seconds; memory at the end ${mem} MB.\n`);
  console.log(`| Operation | ${head.join(' | ')} |\n|---|${head.map(() => '---:').join('|')}|`);
  console.log(`| File size | ${sizeRow.join(' | ')} |`);
  for (const [label] of rows) console.log(`| ${label} | ${table[label].join(' | ')} |`);
  await terminateOcr?.();
  await fs.rm(out, { recursive: true, force: true });
}
main().catch((e) => { console.error(e); process.exit(1); });
