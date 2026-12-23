/*
 * Make a failing document small. A problem that shows in a 500-page file is hard to look at; the same
 * problem on one page with three lines is a test.
 *
 *   npm run lab:min -- <file.pdf> --check <what> [--out small.pdf]
 *
 * <what> says when the problem is there:
 *   moved[:md|docx|html]   the conversion puts parts of the text in another place
 *   lost[:md|docx|html]    the conversion loses words
 *   error:<tool>[:<json>]  the tool fails, e.g. error:export_document:{"format":"docx"}
 *   <file.mjs>             your own check: export default async ({ bytes, ctx, callTool }) => true when the problem is there
 *
 * It takes away what the problem does not need, by halves (delta debugging): first pages, then on
 * every page that is left its notes and form fields, then its writing, pictures and drawings, one
 * operator at a time. After every step the check runs again; a step that makes the problem go away
 * is undone. No judgement is involved: the result is the smallest document this procedure reaches
 * on which the check still says yes.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { PDFDocument, PDFName } from '@cantoo/pdf-lib';
import { callTool, contentstream, glyphs, measure, ToolContext } from '@ustapdf/core';
import { createNodeContext, terminateOcr } from '../src/host.js';

type Check = (bytes: Uint8Array) => Promise<boolean>;

/** Keep the smallest part of `items` for which `test` is still true (ddmin). */
export async function ddmin<T>(items: T[], test: (kept: T[]) => Promise<boolean>): Promise<T[]> {
  let cur = items, n = 2;
  while (cur.length >= 2) {
    const size = Math.ceil(cur.length / n);
    const chunks = Array.from({ length: Math.ceil(cur.length / size) }, (_, i) => cur.slice(i * size, (i + 1) * size));
    let reduced = false;
    for (const c of chunks) if (await test(c)) { cur = c; n = 2; reduced = true; break; }
    if (!reduced) for (const c of chunks) {
      const rest = cur.filter((x) => !c.includes(x));
      if (rest.length && await test(rest)) { cur = rest; n = Math.max(n - 1, 2); reduced = true; break; }
    }
    if (reduced) continue;
    if (n >= cur.length) break;
    n = Math.min(cur.length, n * 2);
  }
  return cur;
}

const PAINT = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*']);
const SHOW = new Set(['Tj', 'TJ', "'", '"']);

async function withPages(bytes: Uint8Array, keep: number[]): Promise<Uint8Array> {
  const src = await PDFDocument.load(bytes, { updateMetadata: false }), out = await PDFDocument.create();
  for (const p of await out.copyPages(src, keep)) out.addPage(p);
  return out.save();
}

/** The page's content without the operators in `gone`: writing and pictures are left out, a painted path is ended unpainted. */
async function withoutOps(bytes: Uint8Array, page: number, gone: Set<number>): Promise<Uint8Array> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false });
  const pg = doc.getPage(page);
  const ops = contentstream.parseContent(glyphs.pageContent(doc, pg));
  glyphs.setPageContent(doc, pg, ops.map((o, k) => (!gone.has(k) ? o.raw : PAINT.has(o.op) ? 'n' : '')).filter(Boolean).join('\n'));
  return doc.save();
}

export async function minimize(bytes: Uint8Array, check: Check, log: (s: string) => void = () => {}): Promise<Uint8Array> {
  if (!(await check(bytes))) throw new Error('The check does not say yes on this document: there is nothing to make smaller.');
  const count = (await PDFDocument.load(bytes, { updateMetadata: false })).getPageCount();
  // 1. pages
  const pages = await ddmin(Array.from({ length: count }, (_, i) => i), async (keep) => check(await withPages(bytes, keep)));
  let cur = await withPages(bytes, pages);
  log(`pages: ${count} → ${pages.length} (${pages.map((p) => p + 1).join(', ')})`);
  for (let p = 0; p < pages.length; p++) {
    // 2. notes and form fields of the page
    const doc = await PDFDocument.load(cur, { updateMetadata: false });
    if (doc.getPage(p).node.get(PDFName.of('Annots'))) {
      doc.getPage(p).node.delete(PDFName.of('Annots'));
      const bare = await doc.save();
      if (await check(bare)) { cur = bare; log(`page ${pages[p] + 1}: notes and fields are not needed`); }
    }
    // 3. what is drawn on the page
    const base = cur;
    const d2 = await PDFDocument.load(base, { updateMetadata: false });
    const ops = contentstream.parseContent(glyphs.pageContent(d2, d2.getPage(p)));
    const units = ops.map((o, k) => (SHOW.has(o.op) || o.op === 'Do' || PAINT.has(o.op) ? k : -1)).filter((k) => k >= 0);
    if (units.length < 2) continue;
    const need = await ddmin(units, async (keep) => check(await withoutOps(base, p, new Set(units.filter((k) => !keep.includes(k))))));
    cur = await withoutOps(base, p, new Set(units.filter((k) => !need.includes(k))));
    log(`page ${pages[p] + 1}: ${units.length} drawn piece(s) → ${need.length}`);
  }
  return cur;
}

/** The ready-made checks. */
export function checkOf(ctx: ToolContext, what: string, work: string): Check {
  const open = async (bytes: Uint8Array) => { await fs.writeFile(path.join(work, 'min.pdf'), bytes); return callTool('open_pdf', { path: 'min.pdf' }, ctx); };
  const close = async () => { for (const d of ctx.ws.list()) await callTool('close_document', { doc: d.id }, ctx); };
  const [name, ...rest] = what.split(':');
  if (name === 'moved' || name === 'lost') {
    const format = (rest[0] ?? 'md') as 'md' | 'docx' | 'html';
    return async (bytes) => {
      try {
        if ((await open(bytes)).isError) return false;
        const source = (await callTool('get_text', { maxChars: 400000 }, ctx)).text.replace(/^--- page \d+ ---$/gm, ' ');
        const r = await callTool('export_document', { format, path: `min.${format}`, overwrite: true }, ctx);
        if (r.isError) return false;
        const k = measure.textKept(source, measure.textOfFile(format, new Uint8Array(await fs.readFile(path.join(work, `min.${format}`)))) ?? '');
        return name === 'moved' ? !!k.parts : k.kept < k.words;
      } finally { await close(); }
    };
  }
  if (name === 'error') {
    const tool = rest[0], args = rest.length > 1 ? JSON.parse(rest.slice(1).join(':')) : {};
    return async (bytes) => {
      try {
        const o = await open(bytes);
        if (o.isError) return tool === 'open_pdf';
        return !!(await callTool(tool, { ...args, ...(args.path ? { overwrite: true } : {}) }, ctx)).isError;
      } finally { await close(); }
    };
  }
  return async (bytes) => {
    const mod = await import(pathToFileURL(path.resolve(what)).href);
    try { return !!(await mod.default({ bytes, ctx, callTool: (t: string, a: Record<string, unknown>) => callTool(t, a, ctx), open: () => open(bytes) })); } finally { await close(); }
  };
}

async function main() {
  const argv = process.argv.slice(2);
  const file = argv.find((a) => !a.startsWith('--') && argv[argv.indexOf(a) - 1] !== '--check' && argv[argv.indexOf(a) - 1] !== '--out');
  const what = argv[argv.indexOf('--check') + 1];
  if (!file || !argv.includes('--check') || !what) { console.error('Usage: npm run lab:min -- <file.pdf> --check <moved|lost|error:tool|file.mjs> [--out small.pdf]'); process.exit(2); }
  const outFile = argv.includes('--out') ? argv[argv.indexOf('--out') + 1] : file.replace(/\.pdf$/i, '.min.pdf');
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'ustapdf-min-'));
  process.env.USTAPDF_WORKFLOWS = path.join(work, 'workflows.json');
  const ctx = await createNodeContext({ root: work, origin: 'lab' });
  const bytes = new Uint8Array(await fs.readFile(file));
  let runs = 0;
  const check = checkOf(ctx, what, work);
  try {
    const small = await minimize(bytes, async (b) => { runs++; return check(b); }, (s) => console.error(s));
    await fs.writeFile(outFile, small);
    console.log(`${path.basename(file)}: ${bytes.length.toLocaleString('en')} → ${small.length.toLocaleString('en')} bytes after ${runs} checks → ${outFile}`);
  } catch (e: any) { console.error(e.message); process.exitCode = 1; }
  await terminateOcr?.();
  await fs.rm(work, { recursive: true, force: true });
  process.exit();
}
if (process.argv[1] && /minimize\.(ts|js)$/.test(process.argv[1])) void main();
