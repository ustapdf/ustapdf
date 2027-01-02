import { allowsEverything, findRestrictions, restrictionsOf, type Restrictions } from './restrict.js';
import { restrictedError } from './ops/common.js';
import { withPermission } from './ops/seal.js';
import { z } from 'zod';
import { describeUnknown, editDistance, unknownArgs } from './argcheck.js';
import { zipSync } from 'fflate';
import { type Engine, quickLook, type Rect } from './engine.js';
import type { FontProvider } from './fonts.js';
import { Workspace, DocEntry } from './workspace.js';
import { PdfToolError, countSignatures, fromBase64, isIncrementalOf, isPdf, parsePages, tailProblems, toBase64 } from './util.js';
import { checkWorkflowName, placeholdersOf, resolveParams, substitute, type Workflow, type WorkflowStore } from './workflows.js';
import * as pages from './ops/pages.js';
import * as content from './ops/content.js';
import * as annots from './ops/annotations.js';
import * as markup from './ops/markup.js';
import * as formedit from './ops/formedit.js';
import * as docview from './ops/docview.js';
import * as pageimages from './ops/pageimages.js';
import * as reduceimages from './ops/reduceimages.js';
import * as extras from './ops/extras.js';
import * as tags from './ops/tags.js';
import * as forms from './ops/forms.js';
import * as document from './ops/document.js';
import * as convert from './ops/convert.js';
import * as eng from './ops/engineOps.js';
import { DEFAULT_KINDS, findKinds, KINDS, nameFinder, textFinder, type Range } from './ops/finders.js';
import { clearElsewhere, findElsewhere, nothingUnseen, unseenPages, type ElsewhereResult, type Unseen } from './ops/elsewhere.js';
import * as m3d from './ops/model3d.js';
import * as structure from './ops/structure.js';
import * as office from './ops/office.js';
import * as mail from './ops/mail.js';
import * as pptx from './ops/pptx.js';
import * as docx from './ops/docx.js';
import * as pdfx from './ops/pdfx.js';
import * as trust from './ops/trust.js';
import * as textedit from './ops/textedit.js';
import * as sign from './ops/sign.js';
import * as quantum from './ops/quantum.js';
import * as pdfa from './ops/pdfa.js';
import * as images from './ops/images.js';
import * as validation from './ops/validate.js';
import * as autotag from './ops/autotag.js';
import * as scripts from './ops/scripts.js';
import * as scan from './ops/scan.js';
import * as measure from './ops/measure.js';
import * as toc from './ops/toclinks.js';
import * as formdetect from './ops/formdetect.js';
import * as codec from './ops/imagecodec.js';
import * as naming from './ops/naming.js';
import * as colors from './ops/colors.js';
import * as repairOps from './ops/repair.js';
import * as textenc from './ops/textenc.js';

/* ================================================================== types */

/** File access supplied by the host (Node file system, or the browser's uploaded/downloaded files). */
export interface FileHost {
  read(path: string): Promise<Uint8Array>;
  /** returns the resolved path actually written */
  write(path: string, bytes: Uint8Array): Promise<string>;
  /** resolve a path relative to the working folder */
  resolve?(path: string): string;
  list?(dir: string, pattern?: RegExp): Promise<string[]>;
  basename(path: string): string;
}

export interface ToolContext {
  ws: Workspace;
  fonts: FontProvider;
  engine?: Engine;
  files?: FileHost;
  /** the user's name for the comments they add, when a call gives none (default: "UstaPDF") */
  author?: string;
  /** tag passed with workspace events, so a view can ignore its own changes */
  origin?: string;
  /** optional external Office converter (LibreOffice) supplied by the host */
  office?: OfficeConverter;
  /** optional formal validator (veraPDF) supplied by the host */
  validator?: validation.PdfValidator;
  /** HTTP access for time-stamp servers and certificate revocation data (default: fetch) */
  http?: (url: string, body?: Uint8Array, contentType?: string) => Promise<Uint8Array>;
  /** saved workflows (a JSON file on the desktop, localStorage in the browser) */
  workflows?: WorkflowStore;
  /** the user's own time-stamp server (and login), used when a call gives none */
  tsa?: { url?: string; username?: string; password?: string };
  /** pages open_pdf reads to find scans (default: all). A host that sets it finishes with scan.scannedPages({ from }) */
  scanAtOpen?: number;
  /**
   * What an AI may read through this context (#12): only these pages, no page images, at most
   * this many pages per call. Applies to the tools that return document content.
   */
  readScope?: ReadScope;
  /**
   * Signing certificates of the operating system (Windows certificate store, smart cards such as
   * AKİS included): the private key never leaves it; the OS / card driver asks for the PIN.
   */
  certStore?: CertStore;
  /** trusted root certificates (PEM or DER) for verify_signatures, e.g. Kamu SM roots */
  trustRoots?: () => Promise<(Uint8Array | string)[]>;
  /** keep <name>.bak.pdf when save_pdf replaces a file (default true) */
  backups?: boolean;
  /**
   * Which tools this caller may run (an API key's allow-list, a host's tool set). Checked for every call
   * and for every step of a pipeline or workflow.
   */
  allow?: (tool: string) => boolean;
  /** Calls may not name a time-stamp server of their own (tsaUrl): only the host's configured one, or the default. */
  ownTsaOnly?: boolean;
}

/** Free public RFC 3161 time-stamp service used when no TSA URL is given. */
export const DEFAULT_TSA = 'http://timestamp.digicert.com';
/** Time-stamp server for a call: the given URL (and credentials), else the host's configured one, else DEFAULT_TSA. */
function tsaOf(ctx: ToolContext, a: { tsaUrl?: string; tsaUsername?: string; tsaPassword?: string }) {
  if (ctx.ownTsaOnly && a.tsaUrl && a.tsaUrl !== ctx.tsa?.url && a.tsaUrl !== DEFAULT_TSA) {
    throw new PdfToolError('This host does not let a call choose the time-stamp server', { next: 'leave tsaUrl out: the server the user configured is used' });
  }
  const url = a.tsaUrl || ctx.tsa?.url || DEFAULT_TSA;
  const sameAsConfigured = !!ctx.tsa?.url && url === ctx.tsa.url;
  const username = a.tsaUsername ?? (sameAsConfigured ? ctx.tsa?.username : undefined);
  const password = a.tsaPassword ?? (sameAsConfigured ? ctx.tsa?.password : undefined);
  return { url, ...(username ? { username, password } : {}) };
}
const replaceArg = z.boolean().optional().describe('Must be true to replace an existing file');
const tsaArgs = {
  tsaUrl: z.string().optional().describe(`RFC 3161 time-stamp server (default: the one configured by the user, else ${DEFAULT_TSA})`),
  tsaUsername: z.string().optional().describe('For time-stamp servers that need a login (HTTP basic auth); usually configured by the user instead'),
  tsaPassword: z.string().optional(),
};

export interface OfficeConverter {
  available(): Promise<boolean>;
  /** convert a document (docx, xlsx, pptx, odt, doc, rtf, html…) to PDF bytes */
  convert(bytes: Uint8Array, name: string): Promise<Uint8Array>;
}

export interface ToolImage { data: Uint8Array; mimeType: string }

export interface ToolResult {
  /** short human/AI-readable outcome */
  text: string;
  /** structured data for the editor, the REST API and pipelines. An AI gets the text only: all it needs must be there */
  data?: unknown;
  images?: ToolImage[];
  isError?: boolean;
  /** things the user should know even though the call succeeded */
  warnings?: string[];
  /** digital signatures that this call made invalid (the document was rewritten) */
  signaturesInvalidated?: number;
}

export interface ToolAnnotations { readOnly?: boolean; destructive?: boolean; idempotent?: boolean; openWorld?: boolean }

export type ToolCategory = 'document' | 'inspect' | 'pages' | 'content' | 'annotate' | 'forms' | 'security' | 'convert' | 'automation' | 'model3d';

export interface ToolDef<S extends z.ZodObject<any> = z.ZodObject<any>> {
  name: string;
  title: string;
  category: ToolCategory;
  description: string;
  input: S;
  annotations?: ToolAnnotations;
  /** needs a FileHost (paths) to be useful */
  needsFiles?: boolean;
  /** needs the pdf.js engine */
  needsEngine?: boolean;
  /**
   * For forms (editor): parameters that only matter for some values of another, e.g.
   * `{ slides: { format: ['pptx'] } }` shows "slides" only when format is pptx.
   */
  when?: Record<string, Record<string, unknown[]>>;
  /** For forms: a parameter that names an OUTPUT file (offered with a save dialog and a default name). */
  output?: { param: string; ext?: string; extFrom?: string };
  run(args: z.infer<S>, ctx: ToolContext): Promise<ToolResult>;
}

function tool<S extends z.ZodObject<any>>(def: ToolDef<S>): ToolDef<S> {
  return def;
}

/* ================================================================== shared schema pieces */

const COORDS = 'Coordinates are PDF points (1/72 in) on the page as displayed: origin at the TOP-LEFT, y grows downward (same as render_page images; A4 is 595x842). Use render_page with grid=true, get_text_layout or search_text to find positions.';

const doc = z.string().optional().describe('Document id or name (default: the active one)');
const pagesSel = (d = 'all') => z.string().optional().describe(`e.g. "1-3,7", "5-", "odd", "last", "all" (default ${d})`);
const pageNum = z.number().int().min(1).describe('1-based page number');
const rect = z.object({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() });
const color = z.string().optional().describe('Colour: "#rrggbb", "rgb(r,g,b)" or a name (red, blue, yellow, gray...)');
const anchor = z.enum(['top-left', 'top-center', 'top-right', 'center-left', 'center', 'center-right', 'bottom-left', 'bottom-center', 'bottom-right']);
const pageSize = z.union([z.string(), z.tuple([z.number(), z.number()])]).describe('"A4", "A4-landscape", "Letter", "A3", "A5", "Legal" ... or [width, height] in points');
const font = z.object({
  family: z.string().optional().describe('"Helvetica" (default), "Times", "Courier", "Noto Sans", "Noto Serif", or a .ttf/.otf path. Non-Latin-1 text (e.g. Turkish ğ ş ı) automatically uses an embedded Noto font of the same kind (sans, serif for Times, mono for Courier).'),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  embed: z.boolean().optional().describe('Always embed the font (no standard-14 font even for plain Latin text): exact look on every machine, needed for PDF/A'),
});
const fileOrData = (what: string) => ({
  path: z.string().optional().describe(`${what} file path`),
  base64: z.string().optional().describe(`${what} as base64 (alternative to path)`),
});

/* ================================================================== helpers */

function describeDoc(ctx: ToolContext, d: DocEntry): string {
  const s = ctx.ws.summary(d);
  return `"${s.name}" [${s.id}] · ${s.pages} page${s.pages === 1 ? '' : 's'} · ${s.sizeKB} KB${s.unsaved ? ' · unsaved changes' : ''}`;
}

async function change(ctx: ToolContext, ref: string | undefined, label: string, fn: (b: Uint8Array) => Promise<Uint8Array>, extra?: string): Promise<ToolResult> {
  const was = ctx.ws.get(ref).bytes;
  const d = await ctx.ws.mutate(ref, label, fn, ctx.origin);
  if (d.bytes === was) return { text: `✓ ${label} — nothing to do, the document is unchanged\n${describeDoc(ctx, d)}`, data: ctx.ws.summary(d) };
  return { text: `✓ ${label}${extra ? ` — ${extra}` : ''}\n${describeDoc(ctx, d)} (undo available)`, data: ctx.ws.summary(d) };
}

const boxes = (rs: { x: number; y: number; width: number; height: number }[]) => rs.map((r) => `[${r.x},${r.y},${r.width}x${r.height}]`).join('');
const cutShort = (v: string, n = 80) => { const one = v.replace(/\s+/g, ' ').trim(); return one.length > n ? `${one.slice(0, n)}…` : one; };

const full = z.boolean().optional().describe('Everything in full length (default: a long answer is shortened)');
/** A list for an answer. One that would be long is shortened: first the texts in it, then its end, and it says so. */
function shortList<T>(list: T[], line: (x: T, cut: (s: string) => string) => string, all?: boolean, room = 8000): string {
  const whole = list.map((x) => line(x, (s) => s)).join('\n');
  if (all || whole.length <= room) return whole;
  const out: string[] = [];
  let used = 0;
  for (const x of list) { const l = line(x, (s) => cutShort(s, 100)); if (used + l.length > room) break; out.push(l); used += l.length + 1; }
  return `${out.join('\n')}\n… ${out.length < list.length ? `${list.length - out.length} more, and ` : ''}long texts are shortened (full=true gives everything)`;
}

/** Pages that a search through the text misses: "nothing found" there says nothing. */
async function unseen(ctx: ToolContext, bytes: Uint8Array, pages?: string): Promise<Unseen> {
  const e = needEngine(ctx);
  try { return await unseenPages(bytes, pages, async (p) => !(await e.pageText(bytes, p)).text.trim()); } catch { return nothingUnseen(); }
}
/** pictures: also name the pictures on pages with text; "where" gives their places, to redact them. */
function unseenNote(u: Unseen, done = 'searched', pictures?: 'short' | 'where'): string {
  return (u.scans.length ? `\n⚠ Page(s) ${cutShort(scan.pageRanges(u.scans))} have no readable text (a scan or picture): NOT ${done}. Run ocr on them first, then try again.` : '')
    + (u.cropped.length ? `\n⚠ Page(s) ${cutShort(scan.pageRanges(u.cropped))} are cropped, with text outside the visible part: it is still in the file and was NOT ${done} (crop_pages remove=true takes it out).` : '')
    + (pictures && u.pictures.length ? `\n⚠ Picture(s) on page(s) ${cutShort(scan.pageRanges([...new Set(u.pictures.map((p) => p.page))]))}: writing inside them (a copied identity card, a stamp) was NOT ${done}.${pictures === 'where' ? ` Look with render_page and redact what must go with areas: ${u.pictures.slice(0, 12).map((p) => `p${p.page} ${boxes([p])}`).join(', ')}${u.pictures.length > 12 ? ` and ${u.pictures.length - 12} more` : ''}` : ' Look with render_page.'}` : '');
}

const beside = async (bytes: Uint8Array, find: (t: string) => Range[], pages?: string) => {
  const files = await document.listAttachments(bytes).catch(() => []);
  return findElsewhere(bytes, find, pages, files.map((x) => x.name));
};
function elsewhereNote(e: ElsewhereResult, head: string): string {
  const line = (x: ElsewhereResult['found'][number]) => `  ${x.where}${x.page ? ` p${x.page}` : ''}: ${cutShort(x.text)}`;
  return (e.found.length ? `\n${head}:\n${e.found.slice(0, 30).map(line).join('\n')}${e.found.length > 30 ? `\n  … ${e.found.length - 30} more` : ''}` : '')
    + (e.attachments ? `\n⚠ ${e.attachments} attached file(s) stay and are not searched${e.files.length ? ` (the name of ${e.files.slice(0, 5).map((n) => `"${n}"`).join(', ')} matches)` : ''}: remove_attachments or sanitize takes them out.` : '');
}

/** The bookmarks of a document as they are for some of its pages, put at a new place. */
function bookmarksFor(items: document.OutlineItem[], idx: number[], offset: number): document.OutlineItem[] {
  return items.flatMap((it) => {
    const children = bookmarksFor(it.children ?? [], idx, offset);
    const at = it.page === null ? -1 : idx.indexOf(it.page - 1);
    if (at < 0 && it.page !== null) return children; // its page is not taken: what hangs below it moves up
    return it.page === null && !children.length ? [] : [{ title: it.title, page: at < 0 ? null : offset + at + 1, ...(children.length ? { children } : {}) }];
  });
}
/** Joined or extracted pages are a new document: bring along the bookmarks (and attached files) that belong to them. */
async function carryAlong(out: Uint8Array, srcs: { name: string; bytes: Uint8Array; pages?: string }[], files: boolean): Promise<{ bytes: Uint8Array; note: string }> {
  let offset = 0, attached = 0, left = 0;
  const marks: document.OutlineItem[] = [];
  const add: { name: string; bytes: Uint8Array; description?: string }[] = [];
  for (const s of srcs) {
    const idx = parsePages(s.pages, (await document.getInfo(s.bytes)).pageCount);
    marks.push(...bookmarksFor(await document.getOutline(s.bytes), idx, offset));
    offset += idx.length;
    for (const a of await document.listAttachments(s.bytes)) { if (files) add.push({ ...a, bytes: await document.getAttachment(s.bytes, a.name) }); else left++; }
  }
  if (marks.length) out = await document.setOutline(out, marks);
  for (const a of add) { out = await document.addAttachment(out, a.bytes, a.name, { description: a.description }); attached++; }
  const notes = [marks.length && 'bookmarks kept', attached && `${attached} attached file(s) kept`, left && `${left} attached file(s) of the original not taken along`].filter(Boolean);
  return { bytes: out, note: notes.length ? `\n${notes.join(' · ')}` : '' };
}

function needFiles(ctx: ToolContext): FileHost {
  if (!ctx.files) throw new PdfToolError('File access is not available in this environment');
  return ctx.files;
}

async function readInput(ctx: ToolContext, a: { path?: string; base64?: string }, what: string): Promise<Uint8Array> {
  if (a.base64) return fromBase64(a.base64);
  if (a.path) return needFiles(ctx).read(a.path);
  throw new PdfToolError(`Give the ${what} as path or base64`);
}

/** A PDF given as an open document reference, or as a path to a file on disk. */
async function pdfSource(ctx: ToolContext, ref: string): Promise<{ bytes: Uint8Array; name: string }> {
  try {
    const d = ctx.ws.get(ref);
    return { bytes: d.bytes, name: d.name };
  } catch (e) {
    if (ctx.files && /\.pdf$/i.test(ref)) {
      const bytes = await ctx.files.read(ref);
      return { bytes, name: ctx.files.basename(ref) };
    }
    throw e;
  }
}


/** A file name the user typed without an extension gets the one its format needs ("Report" → "Report.docx"). */
function withExtension(path: string, ext: string): string {
  return /\.[a-z0-9]{1,8}$/i.test(path.replace(/^.*[\\/]/, '')) ? path : `${path}.${ext}`;
}

/** A file name taken from inside a document (an attachment, a 3D model): the name only, never a folder, a drive or "~". */
function embeddedName(name: string, fallback: string): string {
  const last = String(name ?? '').replace(/^.*[\\/]/, '').replace(/^[~.\s]+/, '');
  return naming.safeFileName(last) || fallback;
}

function baseName(name: string) {
  return name.replace(/\.pdf$/i, '');
}

function needEngine(ctx: ToolContext): Engine {
  if (!ctx.engine) throw new PdfToolError('Rendering engine not available', { next: 'use the UstaPDF MCP server or the editor, which include it' });
  return ctx.engine;
}

function clip(s: string, max: number) {
  return s.length > max ? `${s.slice(0, max)}\n… [truncated ${s.length - max} characters — request fewer pages or raise maxChars]` : s;
}

/**
 * Truncated or broken files: pdf-lib reads them front to back and may open them with pages
 * silently missing (a file cut at 70 % opened with 37 of 50 pages), while pdf.js refuses them.
 * A cheap look at the end of the file decides whether to cross-check the page count with pdf.js.
 */
async function checkDamage(ctx: ToolContext, bytes: Uint8Array, pages: number, path?: string): Promise<{ warning: string; next: string; problems: string[]; pdfjsPages?: number; pdfjsError?: string } | undefined> {
  const problems = tailProblems(bytes);
  if (!problems.length) return undefined;
  const next = tools.some((t) => t.name === 'repair')
    ? `run repair${path ? ` with path ${JSON.stringify(path)}` : ' on this document'} to rebuild it and see what was cut off or lost; check the page count before saving over the original`
    : 'get a complete copy of the file (it may still be downloading or copying), or open it in another PDF viewer and re-save or print it to a new PDF, then open that copy; check the page count before saving over the original';
  let pdfjsPages: number | undefined, pdfjsError: string | undefined;
  if (ctx.engine) {
    try { pdfjsPages = await ctx.engine.pageCount(bytes); } catch (e: any) { pdfjsError = String(e?.message ?? e); }
    if (pdfjsPages === pages) return undefined; // both libraries agree: the damage did not lose pages (wrong startxref, missing %%EOF)
  }
  const what = problems.join('; ');
  const warning = pdfjsError !== undefined
    ? `This PDF looks damaged or truncated (${what}). It opened with ${pages} page${pages === 1 ? '' : 's'}, but the reader engine cannot read it at all (${pdfjsError}): pages may be missing, and text, search, render_page and redact will fail. Saving it would keep only these ${pages} pages.`
    : pdfjsPages !== undefined
      ? `This PDF looks damaged or truncated (${what}). It opened with ${pages} page${pages === 1 ? '' : 's'}, but the reader engine finds ${pdfjsPages}: pages may be missing or misread. Saving it could lose pages.`
      : `This PDF looks damaged or truncated (${what}). It opened with ${pages} page${pages === 1 ? '' : 's'}, but pages may be missing; saving it could lose them.`;
  return { warning, next, problems, pdfjsPages, pdfjsError };
}

/** How replace_text would change (or changed) its matches, in plain words. */
function replaceEffectsText(e: textedit.ReplaceEffects, secure: boolean): string {
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  const how = [
    secure ? 'the affected pages become pictures with the new text on top (the old text is removed for good)' : '',
    e.direct ? `${n(e.direct, 'match is', 'matches are')} changed in the text itself (the old text is removed)` : '',
    e.scanned ? `${n(e.scanned, 'match is', 'matches are')} on a scanned page: the picture is covered and the new text drawn on top` : '',
    e.covered ? `${n(e.covered, 'match is', 'matches are')} covered with the background colour and written again on top (the old text stays in the file underneath${secure ? '' : '; secure=true removes it'})` : '',
  ].filter(Boolean).join('; ');
  return [
    `How: ${how || 'nothing to change'}.`,
    `Font size: ${e.shrunk ? `${n(e.shrunk, 'replacement is', 'replacements are')} written smaller to fit` : 'unchanged'}.`,
    `Layout: ${e.reflowLines ? `the rest of ${n(e.reflowLines, 'line moves', 'lines move')} to follow the new text${e.squeezed ? ` (${e.squeezed} condensed slightly to stay inside the column)` : ''}; other lines stay where they are` : 'nothing else on the page moves'}.`,
    e.overflows ? `⚠ ${n(e.overflows, 'replacement does', 'replacements do')} not fit the line and would run past the column edge: use a shorter text, or fit=shrink to write it smaller.` : '',
  ].filter(Boolean).join('\n');
}

/** What a conversion keeps: how it looks, its text and tables, and how well the result can be edited. */
export type Kept = 'kept' | 'partly' | 'not kept' | 'unknown';
export interface ConversionQuality {
  /** what did the conversion */
  engine: string;
  /** text: measured when `measured` is there. looks and editing follow from the kind of conversion; they are not measured */
  looks: Kept; text: Kept; editing: Kept;
  /** what is not carried over: images, layout, outsideTables, vectors, fonts, text, noText */
  lost: string[];
  /** counted in the file that was written: the source's words found there, and tables */
  /** page by page (a PDF converted to another format): the words of each page and how many of them are in the result */
  pages?: measure.PageKept[];
  /** what the conversion made of the pages: counted in what was written */
  found?: { headings: number; paragraphs: number; listItems: number; tables: number };
  measured?: { words: number; kept: number; share: number; /** share of neighbouring words that stayed neighbours (reading order) */ order?: number; /** share of the text standing in another place than in the source, and in how many parts (absent: cannot be told) */ moved?: number; parts?: number; tablesFound?: number; tablesWritten?: number };
}
/** Cells that may be numbers but were written as text, because the decimal sign cannot be told. */
const unsureNumbers = (v: string[]) => `${v.length} cell(s) such as "${v[0]}" are kept as text: nothing in the table shows whether the comma or the point is the decimal sign, and a guess would change the value.`;

/** The pages to look at, in words: "Pages to check: p3 (62% of its words), p7 (no text: a scan?)". */
function pagesText(q: ConversionQuality): string {
  const v = pagesToCheck(q);
  if (!q.pages || q.pages.length < 2) return '';
  if (!v.length) return ` Page by page: all ${q.pages.length} pages came through whole.`;
  return ` Pages to check (${v.length} of ${q.pages.length}): ${v.slice(0, 12).map((p) => `p${p.page} (${p.words ? `${Math.floor((p.kept / p.words) * 100)}% of its words` : 'no text: a scan? run ocr'})`).join(', ')}${v.length > 12 ? ', …' : ''}.`;
}
function qualityText(q: ConversionQuality): string {
  const names: Record<string, string> = { noText: 'the PDF has no text to carry over (a scan? run ocr first)', images: 'pictures', layout: 'the exact layout (positions, columns, page breaks)', outsideTables: 'everything outside the tables', vectors: 'drawings and text inside forms stay part of the page picture', fonts: 'fonts missing on the viewing computer are replaced', text: 'the text (each slide is only a picture)', lineBreaks: 'line and page ends (they can fall elsewhere: every program sets text a little differently)', officeLayout: 'details of the Office layout (see the notes)' };
  const m = q.measured;
  const text = m ? `text ${Math.floor(m.share * 100)}% kept (measured: ${m.kept} of ${m.words} words found in the result${m.tablesFound !== undefined ? `; ${m.tablesWritten ?? '?'} of ${m.tablesFound} table(s) written` : ''})${m.words > 20 && m.order !== undefined && m.order < 0.8 ? ` ⚠ order: only ${Math.floor(m.order * 100)}% of neighbouring words are still next to each other (the text was regrouped, e.g. tables or columns read differently)` : ''}${m.parts ? ` · order: ${m.parts} part(s), ${Math.max(1, Math.round((m.moved ?? 0) * 100))}% of the text, stand in another order than the PDF stores its text in. Columns and side notes are often stored in another order than they are read, so this need not be a mistake: check the order` : ''}`
    : q.text === 'unknown' ? 'text and tables: not known (the written file could not be read back to count)' : `text and tables ${q.text} (not measured)`;
  return `Result: looks ${q.looks} · ${text} · editing ${q.editing}.${m ? ' Looks and editing follow from the kind of conversion; they are not measured.' : ''}${q.lost.length ? ` Not carried over: ${q.lost.map((k) => names[k] ?? k).join('; ')}.` : ''}` + pagesText(q);
}
/** Put a measurement into the report: the text grade then comes from what was counted. */
function withMeasure(q: ConversionQuality, from: string | { page: number; text: string }[] | undefined, result: string | undefined, tables?: { found: number; written?: number }): ConversionQuality {
  const source = typeof from === 'string' || from === undefined ? from : from.map((p) => p.text).join('\n');
  if (Array.isArray(from) && result !== undefined) q.pages = measure.keptByPage(from, result);
  // nothing to compare with: the grade is then not known, and must not stay at what this kind of conversion usually gives
  if (source === undefined || result === undefined) { q.text = 'unknown'; return q; }
  const k = measure.textKept(source, result);
  q.measured = { ...k, share: Math.round(k.share * 1000) / 1000, order: Math.round(k.order * 1000) / 1000, ...(k.moved !== undefined ? { moved: Math.round(k.moved * 1000) / 1000, parts: k.parts } : {}), ...(tables ? { tablesFound: tables.found, tablesWritten: tables.written } : {}) };
  if (!k.words) { q.text = 'not kept'; if (!q.lost.includes('noText')) q.lost.unshift('noText'); }
  else q.text = k.share >= 0.97 ? 'kept' : k.share >= 0.5 ? 'partly' : 'not kept';
  return q;
}
const pdfText = async (ctx: ToolContext, bytes: Uint8Array, pages?: string) => (await eng.extractText(ctx.engine, bytes, pages)).map((p) => p.text).join('\n');
const pdfPages = (ctx: ToolContext, bytes: Uint8Array, pages?: string) => eng.extractText(ctx.engine, bytes, pages);
/** Pages of the source that did not come through whole: fewer than nine in ten of their words, or no text at all on a page of a document that has text. */
export function pagesToCheck(q: ConversionQuality): measure.PageKept[] {
  const pages = q.pages ?? [];
  const anyText = pages.some((p) => p.words > 0);
  return pages.filter((p) => (p.words === 0 ? anyText : p.words >= 5 && p.kept / p.words < 0.9));
}

/* ================================================================== tools */

export const tools: ToolDef[] = [
  /* -------------------------------------------------------------- document lifecycle */
  tool({
    name: 'open_pdf', title: 'Open PDF', category: 'document',
    description: 'Open a PDF so other tools can work on it. It becomes the active document. Encrypted files need their password (the in-memory copy is then decrypted). Restricted files (viewing allowed, changes guarded by an owner password) open without one and stay protected: what their author allows (filling in the form, comments, turning pages, changing content) works and keeps the protection; decrypt_pdf with the owner password unlocks the rest.',
    input: z.object({ ...fileOrData('PDF'), name: z.string().optional().describe('Display name'), password: z.string().optional() }),
    annotations: { readOnly: true },
    async run(a, ctx) {
      let bytes = await readInput(ctx, a, 'PDF');
      if (!isPdf(bytes)) throw new PdfToolError('That file is not a PDF');
      // one pdf-lib parse gives the encryption flag, the page count and the info
      let probe = await document.inspect(bytes);
      let restricted: Restrictions | undefined, protection: { password: string } | undefined;
      if (probe.encrypted) {
        const limits = await findRestrictions(bytes);
        if (!a.password && !limits) throw new PdfToolError('This PDF is password protected: call open_pdf again with password');
        if (a.password || allowsEverything(limits!)) {
          bytes = await document.decrypt(bytes, a.password ?? '');
          probe = await document.inspect(bytes);
          if (probe.encrypted) throw new PdfToolError('Could not decrypt this PDF');
          // nobody opens it without the password: it is saved with it again (an owner password given for a restricted file unlocks it)
          if (a.password && !limits) protection = { password: a.password };
        } else restricted = limits!;
      }
      const info = probe.encrypted ? await document.getInfo(bytes) : probe.info;
      const damage = await checkDamage(ctx, bytes, info.pageCount, a.path);
      // text that copies as garbage (fonts without a character map): a quick look, no OCR. The file is parsed
      // already; a big one that is not (it was decrypted here) is not parsed a second time for this
      const parsed = probe.encrypted ? undefined : probe.parsed;
      const look = ctx.engine && quickLook(ctx.engine, 10_000); // a page made to take for ever does not hold up the opening
      const brokenText = !restricted && !!ctx.engine && (!!parsed || bytes.length < 30e6) && !countSignatures(bytes) && await textenc.hasBrokenText(look!, bytes, parsed);
      // pages without text but with something drawn on them: a scan
      // every page is read (a sample would miss a scan between two pages read); a host that finishes later reads the first ones here
      const scanned = brokenText ? undefined : await scan.scannedPages(look, bytes, info.pageCount, { to: ctx.scanAtOpen });
      const name = a.name ?? (a.path ? ctx.files!.basename(a.path) : 'document.pdf');
      const d = await ctx.ws.add(bytes, name, { path: a.path && ctx.files?.resolve ? ctx.files.resolve(a.path) : a.path, origin: ctx.origin, pageCount: info.pageCount, dirty: false, protection }); // opening is not a change
      const sigs = countSignatures(d.bytes);
      const r: ToolResult = { text: `Opened ${describeDoc(ctx, d)}${info.metadata.title ? `\nTitle: ${info.metadata.title}` : ''}${info.hasForm ? `\nHas a form with ${info.fieldCount} fields` : ''}${sigs ? `\nDigitally signed (${sigs} signature${sigs === 1 ? '' : 's'}): any edit except timestamp_pdf / add_ltv invalidates the signatures. verify_signatures checks them.` : ''}`, data: { ...ctx.ws.summary(d), info, signatures: sigs } };
      if (protection) r.text += '\n🔑 Opened with its password; saving writes it with the same password again (decrypt_pdf removes the password).';
      if (restricted) {
        const may = allowedInWords(restricted).filter((w) => !/printed/.test(w));
        r.text += `\n🔒 Restricted by its author: it can be viewed, searched and saved as it is${may.length ? `; ${may.join(', ')}, and it stays protected` : ''}${restricted.copying ? '' : '; its text may not be copied'}. Anything else needs the owner password (decrypt_pdf).`;
      }
      if (look?.gaveUp.length) r.data = { ...(r.data as object), slowPages: [...look.gaveUp] };
      if (look?.gaveUp.length) r.text += `\n⚠ Takes unusually long to read: page ${scan.pageRanges([...look.gaveUp].sort((x, y) => x - y))}${look.gaveUp.length >= 5 ? ' and perhaps more' : ''}, with an enormous number of drawing commands. Work on such a page is given up after a minute; the other pages can be used.`;
      if (brokenText) {
        r.text += '\n⚠ Its text copies, searches and extracts as garbage: some fonts do not say which character each code is (e.g. IBM EBCDIC statements, or fonts that write glyph numbers). Next: fix_text_encoding gives them a character map, from the font files where they settle it and otherwise read off the page with OCR; run it before get_text, extract_tables or export_document.';
        r.data = { ...(r.data as object), brokenText: true };
      }
      if (scanned) {
        const all = scanned.checked === scanned.total, n = scanned.pages.length;
        const list = scan.pageRanges(scanned.pages);
        if (n) r.text += `\n⚠ ${n === scanned.total ? 'Looks scanned' : 'Partly scanned'}: ${n} of ${all ? `${scanned.total} page(s)` : `the first ${scanned.checked} pages (of ${scanned.total}; the others were not read yet)`} have no text, only a picture${n < scanned.checked && list.length <= 80 ? ` (${n === 1 ? 'page' : 'pages'} ${list})` : ''}, so search, copy and text tools find nothing there. Next: ocr${all && n < scanned.total && list.length <= 80 ? ` pages="${list}"` : ''} makes ${n === scanned.total ? 'it' : 'them'} searchable and leaves the pages looking the same (mode="editable" turns the words into real text); pages that already have text are left alone.`;
        if (scanned.unseen) r.text += `\n${n ? 'Of these' : '⚠ Not checked'}: ${scanned.unseen} page(s) without text were not looked at${n ? ', so empty pages may be among them' : '; the ones looked at were empty, these may be empty or scans'}.`;
        if (scanned.unread?.length) r.text += `\n⚠ The text of ${scanned.unread.length} page(s) could not be read (${scan.pageRanges(scanned.unread).slice(0, 80)}): whether they are scans is not known.`;
        r.data = { ...(r.data as object), scanned };
      }
      if (damage) {
        r.text += `\n⚠ ${damage.warning}\nNext: ${damage.next}`;
        r.warnings = [damage.warning];
        r.data = { ...(r.data as object), damaged: { problems: damage.problems, pdfjsPages: damage.pdfjsPages, pdfjsError: damage.pdfjsError }, next: damage.next };
      }
      return r;
    },
  }),
  tool({
    name: 'create_pdf', title: 'Create blank PDF', category: 'document',
    description: 'Create a new document with blank pages.',
    input: z.object({ pages: z.number().int().min(1).max(500).optional(), size: pageSize.optional(), name: z.string().optional() }),
    async run(a, ctx) {
      const d = await ctx.ws.add(await convert.createBlank(a.pages ?? 1, a.size ?? 'A4'), a.name ?? 'new.pdf', { origin: ctx.origin });
      return { text: `Created ${describeDoc(ctx, d)}`, data: ctx.ws.summary(d) };
    },
  }),
  tool({
    name: 'text_to_pdf', title: 'Create PDF from text / Markdown', category: 'convert',
    description: 'Typeset text or light Markdown (# headings, - lists, 1. lists, > quotes, | tables |, --- rules, "<<<pagebreak>>>") into a new, nicely formatted PDF. Full Unicode. Great for writing reports, letters, summaries.',
    input: z.object({ text: z.string(), name: z.string().optional(), title: z.string().optional(), size: pageSize.optional(), fontSize: z.number().min(5).max(40).optional(), margin: z.number().optional(), family: z.string().optional() }),
    async run(a, ctx) {
      const bytes = await convert.textToPdf(ctx.fonts, a.text, { size: a.size, fontSize: a.fontSize, margin: a.margin, title: a.title, family: a.family });
      const d = await ctx.ws.add(bytes, a.name ?? (a.title ? `${a.title}.pdf` : 'text.pdf'), { origin: ctx.origin });
      return { text: `Created ${describeDoc(ctx, d)}`, data: ctx.ws.summary(d) };
    },
  }),
  tool({
    name: 'images_to_pdf', title: 'Images to PDF', category: 'convert', needsFiles: true,
    description: 'Build a PDF from images, one per page (scans, photos): PNG, JPEG, TIFF (every page; fax/CCITT and JPEG TIFFs are kept as they are, no quality loss), BMP, WEBP, GIF (first frame). "fit" uses the file\'s own resolution when it has one, so a 300 dpi scan becomes its real paper size.',
    input: z.object({ paths: z.array(z.string()).min(1), size: z.union([z.literal('fit'), pageSize]).optional().describe('"fit" = page matches image (default), or a paper size'), margin: z.number().optional(), name: z.string().optional() }),
    async run(a, ctx) {
      const f = needFiles(ctx);
      const imgs = await Promise.all(a.paths.map((p) => f.read(p)));
      const decode = ctx.engine?.decodeImage?.bind(ctx.engine);
      const d = await ctx.ws.add(await convert.imagesToPdf(imgs, { size: a.size as any, margin: a.margin }, decode), a.name ?? 'images.pdf', { origin: ctx.origin });
      return { text: `Created ${describeDoc(ctx, d)} from ${imgs.length} image file(s)`, data: ctx.ws.summary(d) };
    },
  }),
  tool({
    name: 'list_documents', title: 'List open documents', category: 'document',
    description: 'List documents open in this session, with ids, page counts, unsaved state and undo availability.',
    input: z.object({}),
    annotations: { readOnly: true, idempotent: true },
    async run(_a, ctx) {
      const list = ctx.ws.list().map((d) => ctx.ws.summary(d));
      return { text: list.length ? list.map((s) => `${s.active ? '▶' : ' '} [${s.id}] ${s.name} · ${s.pages}p${s.unsaved ? ' · unsaved' : ''}${s.path ? ` · ${s.path}` : ''}`).join('\n') : 'No documents open.', data: { documents: list } };
    },
  }),
  tool({
    name: 'select_document', title: 'Switch active document', category: 'document',
    description: 'Make another open document the active one (the default target of other tools).',
    input: z.object({ doc: z.string() }),
    async run(a, ctx) {
      const d = ctx.ws.activate(a.doc, ctx.origin);
      return { text: `Active: ${describeDoc(ctx, d)}`, data: ctx.ws.summary(d) };
    },
  }),
  tool({
    name: 'save_pdf', title: 'Save PDF', category: 'document', needsFiles: true,
    description: 'Write a document to disk. Without path it overwrites the file it was opened from. The first time an existing file is replaced in a session, its previous content is kept next to it as "<name>.bak.pdf" (not after redact, sanitize or remove_attachments, unless backup=true: that copy would still hold what was removed). backup=false skips it always. Optionally password-protect the written file (AES-256) without changing the open copy.',
    input: z.object({ doc, path: z.string().optional(), overwrite: z.boolean().optional().describe('Must be true to replace an existing different file'), backup: z.boolean().optional().describe('Keep the replaced file as <name>.bak.pdf (default true, once per file per session)'), userPassword: z.string().optional(), ownerPassword: z.string().optional() }),
    annotations: { destructive: true },
    async run(a, ctx) {
      const f = needFiles(ctx);
      const d = ctx.ws.get(a.doc);
      const target = a.path ?? d.path;
      if (!target) throw new PdfToolError('This document has no file yet: give a path');
      const kept = a.userPassword || a.ownerPassword ? undefined : await document.savedBytes(d);
      let out = kept?.bytes ?? d.bytes;
      if (a.userPassword || a.ownerPassword) out = await document.encrypt(out, { userPassword: a.userPassword, ownerPassword: a.ownerPassword });
      const resolved = f.resolve ? f.resolve(target) : target;
      if (a.path && resolved !== d.path && !a.overwrite) {
        let exists = false;
        try { await f.read(a.path); exists = true; } catch { /* does not exist */ }
        if (exists) throw new PdfToolError(`"${a.path}" already exists. Pass overwrite=true to replace it.`);
      }
      // keep what is being replaced, once per file per session (#3)
      let backup: string | undefined;
      const cleaned = contentRemoved.has(d);
      let noBackup = false;
      if (a.backup ?? (cleaned ? false : ctx.backups ?? true)) {
        const key = resolved;
        if (!backedUp.has(key)) {
          let old: Uint8Array | undefined;
          try { old = await f.read(target); } catch { /* new file */ }
          if (old && !sameBytes(old, out)) {
            backup = await f.write(backupName(target), old);
            backedUp.add(key);
          }
        }
      } else if (cleaned && a.backup === undefined && (ctx.backups ?? true) && !backedUp.has(resolved)) {
        try { await f.read(target); noBackup = true; } catch { /* new file: nothing to keep */ }
      }
      const written = await f.write(target, out);
      ctx.ws.markSaved(d, a.userPassword || a.ownerPassword ? d.path : written, ctx.origin);
      return { text: `Saved ${d.name} → ${written} (${Math.round(out.byteLength / 1024)} KB)${a.userPassword || a.ownerPassword ? ' [encrypted]' : kept?.password === 'kept' ? ' [encrypted with the password it was opened with; decrypt_pdf first to save it without]' : kept?.password === 'lost' ? ' ⚠ WITHOUT the password the file had: it is signed, or was opened by another program. Give userPassword to protect it.' : ''}${backup ? `\nPrevious version kept as ${backup}${cleaned ? ' — ⚠ it still holds the content that was removed from this document' : ''}` : ''}${noBackup ? '\nNo backup copy of the replaced file was kept: content was removed from this document for good, and the old file would still hold it (backup=true keeps one anyway).' : ''}`, data: { path: written, bytes: out.byteLength, backup } };
    },
  }),
  tool({
    name: 'close_document', title: 'Close document', category: 'document',
    description: 'Close an open document (unsaved changes are discarded).',
    input: z.object({ doc }),
    async run(a, ctx) {
      const d = ctx.ws.close(a.doc, ctx.origin);
      return { text: `Closed ${d.name}${d.dirty ? ' (had unsaved changes)' : ''}` };
    },
  }),
  tool({
    name: 'rename_document', title: 'Rename document', category: 'document',
    description: 'Change the display name of an open document (used as default file name when saving/exporting).',
    input: z.object({ doc, name: z.string() }),
    async run(a, ctx) {
      const d = ctx.ws.rename(a.doc, a.name);
      return { text: `Renamed → ${describeDoc(ctx, d)}` };
    },
  }),
  tool({
    name: 'suggest_file_name', title: 'Suggest file name', category: 'document',
    description: 'Suggest a file name from the document itself: document type and date found on page 1 (invoice, lease agreement, bank statement… in Turkish or English), the metadata title or the largest heading, e.g. "2026-12-19 Kira Sözleşmesi.pdf". Turkish letters are kept unless ascii=true. apply=true renames the open document to the first suggestion (save_pdf then uses it).',
    input: z.object({ doc, lang: z.enum(['tr', 'en']).optional().describe('Language of the type names (default tr)'), ascii: z.boolean().optional(), apply: z.boolean().optional() }),
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const list = await naming.suggestFileName(ctx.engine, d.bytes, { lang: a.lang, ascii: a.ascii });
      if (!list.length) return { text: `No name found in ${d.name}: no document type, date, title or heading on page 1 (scanned? run ocr first).`, data: { suggestions: [] } };
      const lines = list.map((s, i) => `${i + 1}. ${s.name} — from ${s.source}`).join('\n');
      if (a.apply) {
        const r = ctx.ws.rename(d.id, list[0].name);
        return { text: `Renamed → ${describeDoc(ctx, r)}\n${lines}`, data: { suggestions: list, applied: list[0].name } };
      }
      return { text: `Suggested names for ${d.name}:\n${lines}\nUse apply=true or rename_document to take one.`, data: { suggestions: list } };
    },
  }),
  tool({
    name: 'undo', title: 'Undo', category: 'document',
    description: 'Undo the last change(s) to a document.',
    input: z.object({ doc, steps: z.number().int().min(1).max(40).optional() }),
    async run(a, ctx) {
      const r = ctx.ws.undo(a.doc, a.steps ?? 1, ctx.origin);
      return { text: `Undid: ${r.undone.join(', ')}\n${describeDoc(ctx, r.doc)}` };
    },
  }),
  tool({
    name: 'redo', title: 'Redo', category: 'document',
    description: 'Redo change(s) previously undone.',
    input: z.object({ doc, steps: z.number().int().min(1).max(40).optional() }),
    async run(a, ctx) {
      const r = ctx.ws.redo(a.doc, a.steps ?? 1, ctx.origin);
      return { text: `Redid: ${r.redone.join(', ')}\n${describeDoc(ctx, r.doc)}` };
    },
  }),
  tool({
    name: 'get_history', title: 'Edit history', category: 'document',
    description: 'Show the list of changes that can be undone / redone.',
    input: z.object({ doc }),
    annotations: { readOnly: true },
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const hist = d.history.map((h, i) => ({ step: i + 1, label: h.label, at: new Date(h.at).toISOString() }));
      return { text: hist.length ? hist.map((h) => `${h.step}. ${h.label}`).join('\n') + (d.future.length ? `\n(redo: ${d.future.map((f) => f.label).reverse().join(', ')})` : '') : 'No changes yet.', data: { history: hist, redo: d.future.map((f) => f.label).reverse() } };
    },
  }),

  /* -------------------------------------------------------------- inspection */
  tool({
    name: 'get_info', title: 'Document info', category: 'inspect',
    description: 'Page count, page sizes and rotation, metadata, form/annotation/bookmark/attachment counts.',
    input: z.object({ doc }),
    annotations: { readOnly: true, idempotent: true },
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const info = await document.getInfo(d.bytes);
      const sizes = new Map<string, number[]>();
      for (const p of info.pages) {
        const k = `${p.sizeName ?? `${p.width}x${p.height}pt`}${p.rotation ? ` rot ${p.rotation}` : ''}`;
        sizes.set(k, [...(sizes.get(k) ?? []), p.page]);
      }
      const m = Object.entries(info.metadata).filter(([, v]) => v).map(([k, v]) => `  ${k}: ${v}`).join('\n');
      return {
        text: `${describeDoc(ctx, d)}\nPDF ${info.pdfVersion ?? '?'} · pages: ${[...sizes].map(([k, v]) => `${k} (${v.length})`).join(', ')}\nForm fields: ${info.fieldCount} · annotations: ${info.annotationCount} · bookmarks: ${info.outlineCount} · attachments: ${info.attachmentCount}${m ? `\nMetadata:\n${m}` : ''}`,
        data: info,
      };
    },
  }),
  tool({
    name: 'search_folder', title: 'Search in a folder', category: 'inspect', needsEngine: true, needsFiles: true,
    description: 'Search the PDF files of a folder for text: which files hold it, on which pages, with a few words around each match. Files are only read, not opened as documents; open_pdf the one you need. Protected files that cannot be read are listed. Scanned files without a text layer have nothing to find (ocr first).',
    input: z.object({
      folder: z.string().describe('The folder to search'), query: z.string(), pattern: z.string().optional().describe('File name pattern, default *.pdf'),
      regex: z.boolean().optional(), caseSensitive: z.boolean().optional(), wholeWord: z.boolean().optional(),
      perFile: z.number().int().min(1).max(200).optional().describe('Matches listed per file (default 5)'), maxFiles: z.number().int().min(1).max(5000).optional().describe('Default 500'),
    }),
    annotations: { readOnly: true },
    async run(a, ctx) {
      const f = needFiles(ctx);
      if (!f.list) throw new PdfToolError('Listing folders is not available here', { next: 'use the UstaPDF MCP server or the desktop editor' });
      const all = await f.list(a.folder, globRegex(a.pattern || '*.pdf'));
      const paths = all.slice(0, a.maxFiles ?? 500);
      if (!paths.length) throw new PdfToolError(`No files matching ${a.pattern || '*.pdf'} in ${a.folder}`);
      const per = a.perFile ?? 5;
      const found: { file: string; count: number; hits: { page: number; context: string }[] }[] = [];
      const failed: { file: string; error: string }[] = [];
      for (const p of paths) {
        try {
          const hits = await eng.searchText(ctx.engine, await f.read(p), a.query, { regex: a.regex, caseSensitive: a.caseSensitive, wholeWord: a.wholeWord, limit: 500 });
          if (hits.length) found.push({ file: p, count: hits.length, hits: hits.slice(0, per).map((h) => ({ page: h.page, context: h.context })) });
        } catch (e: any) { failed.push({ file: p, error: String(e?.message ?? e).split('\n')[0].slice(0, 120) }); }
      }
      found.sort((x, y) => y.count - x.count);
      const total = found.reduce((n, x) => n + x.count, 0);
      return {
        text: [
          found.length ? `"${a.query}": ${total} match(es) in ${found.length} of ${paths.length} file(s)${all.length > paths.length ? ` (${all.length - paths.length} more files not searched)` : ''}:` : `"${a.query}" was not found in ${paths.length} file(s).`,
          ...found.slice(0, 40).map((x) => `${x.file} (${x.count})\n${x.hits.map((h) => `  p${h.page}: … ${h.context} …`).join('\n')}`),
          found.length > 40 ? `… and ${found.length - 40} more files` : '',
          failed.length ? `Could not be read: ${failed.slice(0, 10).map((x) => `${f.basename(x.file)} (${x.error})`).join('; ')}${failed.length > 10 ? '…' : ''}` : '',
        ].filter(Boolean).join('\n'),
        data: { searched: paths.length, files: found, failed },
      };
    },
  }),
  tool({
    name: 'list_layers', title: 'Layers', category: 'inspect',
    description: 'List the layers (optional content groups) of the document, as drawings from CAD programs and maps have them, and whether each is shown when the document opens.',
    input: z.object({ doc }),
    annotations: { readOnly: true, idempotent: true },
    async run(a, ctx) {
      const layers = await extras.listLayers(ctx.ws.get(a.doc).bytes);
      return { text: layers.length ? `${layers.length} layer(s):\n${layers.map((l) => `${l.visible ? '☑' : '☐'} ${l.name}${l.locked ? ' (locked)' : ''}`).join('\n')}` : 'This document has no layers.', data: { layers } };
    },
  }),
  tool({
    name: 'set_layers', title: 'Show / hide layers', category: 'document',
    description: 'Show or hide layers by name (from list_layers). The choice is stored in the document: it opens that way in every reader, and render_page, printing and export follow it. showAll=true turns every layer on first. Hiding a layer does not remove its content from the file.',
    input: z.object({ doc, show: z.array(z.string()).optional(), hide: z.array(z.string()).optional(), showAll: z.boolean().optional() }),
    async run(a, ctx) {
      if (!a.show?.length && !a.hide?.length && !a.showAll) throw new PdfToolError('Give show, hide or showAll');
      let layers: extras.Layer[] = [];
      const r = await change(ctx, a.doc, 'layers', async (b) => { const x = await extras.setLayers(b, a); layers = x.layers; return x.bytes; });
      const hidden = layers.filter((l) => !l.visible).map((l) => l.name);
      r.text = r.text.replace('layers', hidden.length ? `layers: hidden ${hidden.join(', ')}` : 'layers: all shown');
      r.data = { ...(r.data as object), layers };
      return r;
    },
  }),
  tool({
    name: 'list_fonts', title: 'Fonts used', category: 'inspect',
    description: 'List the fonts the pages use: name, kind (Type1, TrueType, Type0, Type3), whether the font file is embedded (a font that is not embedded looks different on a computer that lacks it) and whether only the used letters are (subset), and the pages each is on.',
    input: z.object({ doc, pages: pagesSel() }),
    annotations: { readOnly: true, idempotent: true },
    async run(a, ctx) {
      const fonts = await docview.listFonts(ctx.ws.get(a.doc).bytes, a.pages);
      const range = (p: number[]) => { const s = [...p].sort((x, y) => x - y), out: string[] = []; for (let i = 0; i < s.length; i++) { let j = i; while (s[j + 1] === s[j] + 1) j++; out.push(j > i ? `${s[i]}-${s[j]}` : String(s[i])); i = j; } return out.join(','); };
      const missing = fonts.filter((f) => !f.embedded);
      return {
        text: fonts.length ? `${fonts.length} font(s)${missing.length ? `, ${missing.length} not embedded` : ', all embedded'}:\n${fonts.map((f) => `${f.name} · ${f.type}${f.encoding ? ` · ${f.encoding}` : ''} · ${f.embedded ? (f.subset ? 'embedded subset' : 'embedded') : 'NOT embedded'} · p${range(f.pages)}`).join('\n')}` : 'No fonts: the pages have no text (scans or drawings only).',
        data: { fonts },
      };
    },
  }),
  tool({
    name: 'set_page_labels', title: 'Page labels', category: 'document',
    description: 'Number the pages the way the document itself counts them, as readers show in their page box: e.g. roman numerals for the front matter, then 1, 2, 3 from the first chapter, or a prefix such as "A-". Each range starts at a page and runs to the next range. An empty list removes the labels. This does not print numbers on the pages (add_page_numbers does).',
    input: z.object({ doc, ranges: z.array(z.object({
      from: z.number().int().min(1).describe('The page (1-based) the range starts at'),
      style: z.enum(['decimal', 'roman', 'ROMAN', 'letters', 'LETTERS', 'none']).optional().describe('decimal 1 2 3 (default), roman i ii iii, ROMAN I II III, letters a b c, LETTERS A B C, none (prefix only)'),
      prefix: z.string().optional(), start: z.number().int().min(1).optional().describe('The number the first page of the range gets (default 1)'),
    })) }),
    async run(a, ctx) {
      const r = await change(ctx, a.doc, a.ranges.length ? `page labels in ${a.ranges.length} range(s)` : 'page labels removed', (b) => docview.setPageLabels(b, a.ranges));
      const labels = await toc.pageLabels(ctx.ws.get(a.doc).bytes);
      if (labels) { r.text += `\nLabels: ${labels.slice(0, 12).join(', ')}${labels.length > 12 ? `, … ${labels[labels.length - 1]}` : ''}`; r.data = { ...(r.data as object), labels }; }
      return r;
    },
  }),
  tool({
    name: 'set_open_view', title: 'How the document opens', category: 'document',
    description: 'Say how readers should show the document when it is opened: the side panel (none, bookmarks, thumbnails, attachments, layers, or fullscreen), the page layout (single, continuous, two, twoContinuous, twoCover, twoCoverContinuous), the page shown first, the zoom (fit, width, actual or a percentage), and window options (show the title instead of the file name, fit or centre the window, hide the toolbar or menu bar). Only what is given changes; reset=true clears the earlier settings first. With no arguments it reports the current settings.',
    input: z.object({
      doc, panel: z.enum(docview.OPEN_PANELS as [string, ...string[]]).optional(), layout: z.enum(docview.OPEN_LAYOUTS as [string, ...string[]]).optional(),
      page: pageNum.optional(), zoom: z.union([z.enum(['fit', 'width', 'actual']), z.number().min(8).max(6400)]).optional().describe('fit = whole page, width = page width, actual = 100 %, or a percentage'),
      showTitle: z.boolean().optional(), fitWindow: z.boolean().optional(), centerWindow: z.boolean().optional(), hideToolbar: z.boolean().optional(), hideMenubar: z.boolean().optional(),
      reset: z.boolean().optional().describe('Clear the settings the document has before applying these'),
    }),
    async run(a, ctx) {
      const { doc: ref, ...o } = a;
      if (!Object.values(o).some((v) => v !== undefined)) {
        const view = await docview.getOpenView(ctx.ws.get(ref).bytes);
        return { text: Object.keys(view).length ? `Opens with: ${docview.describeOpenView(view)}` : 'No opening view is set: each reader uses its own defaults.', data: { view } };
      }
      let view: docview.OpenView = {};
      const r = await change(ctx, ref, 'open view', async (b) => { const x = await docview.setOpenView(b, o as docview.OpenView & { reset?: boolean }); view = x.view; return x.bytes; });
      r.text = r.text.replace('open view', Object.keys(view).length ? `opens with: ${docview.describeOpenView(view)}` : 'opening view cleared');
      r.data = { ...(r.data as object), view };
      return r;
    },
  }),
  tool({
    name: 'get_text', title: 'Extract text', category: 'inspect', needsEngine: true,
    description: 'Extract the text of pages (reading order). Use for reading, summarising, translating, Q&A. Scanned pages have no text — run ocr first.',
    input: z.object({ doc, pages: pagesSel(), maxChars: z.number().int().min(500).max(400000).optional().describe('Default 60000') }),
    annotations: { readOnly: true, idempotent: true },
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const res = await eng.extractText(ctx.engine, d.bytes, a.pages);
      const none = res.some((p) => !p.text) ? await unseen(ctx, d.bytes, a.pages) : nothingUnseen();
      const why = (p: number) => (none.scans.includes(p) ? '[no text layer: image-only page, try ocr]' : none.cropped.includes(p) ? '[no text in the visible part; the page is cropped and has text outside it, still in the file]' : '[empty page]');
      const joined = res.map((p) => `--- page ${p.page} ---\n${p.text || why(p.page)}`).join('\n\n');
      return { text: clip(joined, a.maxChars ?? 60000), data: { pages: res.map((p) => ({ page: p.page, chars: p.text.length })) } };
    },
  }),
  tool({
    name: 'get_text_layout', title: 'Text with positions', category: 'inspect', needsEngine: true,
    description: `Text runs of one page with their bounding boxes. ${COORDS}`,
    input: z.object({ doc, page: pageNum, maxItems: z.number().int().optional().describe('Default 600') }),
    annotations: { readOnly: true, idempotent: true },
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const pt = await needEngine(ctx).pageText(d.bytes, a.page);
      const items = pt.items.filter((i) => i.str.trim()).slice(0, a.maxItems ?? 600);
      return {
        text: `Page ${a.page} (${Math.round(pt.width)}x${Math.round(pt.height)} pt), ${items.length} runs:\n` + items.map((i) => `[x=${i.x} y=${i.y} w=${i.width} h=${i.height} size=${i.fontSize}] ${i.str}`).join('\n'),
        data: { width: pt.width, height: pt.height, items },
      };
    },
  }),
  tool({
    name: 'search_text', title: 'Search text', category: 'inspect', needsEngine: true,
    description: `Find text (plain or regex, case-insensitive by default, Turkish-i tolerant). Returns page, context and rects you can pass to highlight/redact/link tools. ${COORDS}`,
    input: z.object({ doc, query: z.string(), regex: z.boolean().optional(), caseSensitive: z.boolean().optional(), wholeWord: z.boolean().optional(), pages: pagesSel(), limit: z.number().int().min(1).max(2000).optional().describe('Stop after this many matches') }),
    annotations: { readOnly: true, idempotent: true },
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const limit = a.limit ?? 500;
      const hits = await eng.searchText(ctx.engine, d.bytes, a.query, { ...a, limit });
      const byPage = new Map<number, number>();
      hits.forEach((h) => byPage.set(h.page, (byPage.get(h.page) ?? 0) + 1));
      const skipped = await unseen(ctx, d.bytes, a.pages);
      return {
        text: (hits.length
          ? `${hits.length} match(es) on page(s) ${[...byPage].map(([p, n]) => `${p}(${n})`).join(', ')}:\n` + hits.slice(0, 60).map((h, i) => `${i + 1}. p${h.page} "${h.text}" … ${h.context} … @${h.rects.map((r) => `[${r.x},${r.y},${r.width}x${r.height}]`).join('')}`).join('\n') + (hits.length > 60 ? `\n… ${hits.length - 60} more (give pages to see them)` : '') + (hits.truncated ? `\n⚠ Stopped at ${limit} matches: there are more. Raise limit or narrow pages to see them.` : '')
          : 'No matches.') + unseenNote(skipped, 'searched', hits.length ? undefined : 'short'),
        data: { count: hits.length, truncated: !!hits.truncated, unseen: skipped, hits: hits.map(({ runs, baselines, start, end, ...h }) => h) },
      };
    },
  }),
  tool({
    name: 'render_page', title: 'Look at a page', category: 'inspect', needsEngine: true,
    description: 'Render a page to an image so you can SEE it (layout, scans, signatures, charts, where to place things). grid=true overlays a coordinate grid labelled in points. highlight shows search hits.',
    input: z.object({
      doc, page: pageNum, dpi: z.number().min(30).max(300).optional().describe('Default 100'),
      grid: z.union([z.boolean(), z.number().min(10)]).optional().describe('true = grid every 50 pt, or a step in pt'),
      highlight: z.string().optional().describe('Mark occurrences of this text on the image'),
      region: rect.optional().describe('Crop to this area (points) to zoom in; combine with higher dpi'),
    }),
    annotations: { readOnly: true, idempotent: true },
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const e = needEngine(ctx);
      const marks = a.highlight ? (await eng.searchText(e, d.bytes, a.highlight, { pages: String(a.page) })).flatMap((h) => h.rects) : undefined;
      const r = await e.renderPage(d.bytes, a.page, { dpi: a.dpi ?? (a.region ? 200 : 100), grid: a.grid, marks, region: a.region, format: 'png' });
      const where = r.region ? ` Region x=${Math.round(r.region.x)} y=${Math.round(r.region.y)} ${Math.round(r.region.width)}x${Math.round(r.region.height)} pt (image px / ${r.scale.toFixed(3)} + region origin = page pt).` : '';
      return {
        text: `Page ${a.page}/${d.pageCount} of ${d.name}: ${Math.round(r.pageWidth)}x${Math.round(r.pageHeight)} pt rendered at ${r.widthPx}x${r.heightPx}px (1 pt = ${r.scale.toFixed(3)} px).${marks ? ` ${marks.length} highlight(s).` : ''}${where}`,
        images: [{ data: r.data, mimeType: r.mimeType }],
        data: { page: a.page, widthPt: r.pageWidth, heightPt: r.pageHeight, widthPx: r.widthPx, heightPx: r.heightPx, pxPerPt: r.scale, region: r.region },
      };
    },
  }),
  tool({
    name: 'find_sensitive_data', title: 'Find personal data', category: 'security', needsEngine: true,
    description: 'Find personal data: e-mail, phone, T.C. Kimlik No and tax number (checksum), IBAN, payment cards, passport and identity card numbers, and names, addresses and birth dates where a label announces them ("Adı Soyadı: …"). Also in comments, form fields and bookmarks. Names inside running text are NOT found: read the page with get_text and give them to redact as names.',
    input: z.object({ doc, kinds: z.array(z.enum(KINDS)).optional().describe('Default: all but plate, ipAddress, date'), pages: pagesSel() }),
    annotations: { readOnly: true },
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc), kinds = a.kinds ?? DEFAULT_KINDS;
      const hits = await eng.findSensitive(ctx.engine, d.bytes, kinds, a.pages);
      const skipped = await unseen(ctx, d.bytes, a.pages);
      const other = await beside(d.bytes, (t) => findKinds(t, kinds), a.pages);
      const text = (hits.length ? `${hits.length} item(s):\n` + hits.slice(0, 200).map((h) => `p${h.page} ${h.kind}: ${cutShort(h.text)} @${boxes(h.rects)}`).join('\n') + (hits.length > 200 ? `\n… ${hits.length - 200} more (give pages to see them; redact sensitive=[…] takes them all)` : '') : 'No personal data of these kinds in the text of the pages.')
        + elsewhereNote(other, 'Also beside the text (redact clears these too)') + unseenNote(skipped, 'searched', 'where')
        + (kinds.includes('name') ? '\nNames and addresses in running text are not in this list: read it with get_text.' : '');
      return { text, data: { hits: hits.map(({ runs, baselines, start, end, ...h }) => h), elsewhere: other.found, files: other.files, unseen: skipped } };
    },
  }),
  tool({
    name: 'compare_documents', title: 'Compare documents', category: 'inspect', needsEngine: true,
    description: 'Text diff between two PDFs (open documents or file paths): added / removed lines with page numbers.',
    input: z.object({ a: z.string().describe('First document (id/name/path)'), b: z.string().describe('Second document (id/name/path)'), full }),
    annotations: { readOnly: true },
    async run(a, ctx) {
      const A = await pdfSource(ctx, a.a), B = await pdfSource(ctx, a.b);
      for (const s of [A, B]) if ((await findRestrictions(s.bytes))?.copying === false) throw restrictedError(`"${s.name}" is restricted: its author does not allow copying its content`);
      const r = await eng.compareText(ctx.engine, A.bytes, B.bytes);
      const blind = await Promise.all([A, B].map(async (s) => ({ name: s.name, note: unseenNote(await unseen(ctx, s.bytes), 'compared') })));
      const notes = blind.filter((x) => x.note).map((x) => `\n${x.name}:${x.note}`).join('') && `${blind.filter((x) => x.note).map((x) => `\n${x.name}:${x.note}`).join('')}\ncompare_visual compares such pages by their picture.`;
      return { text: `${A.name} → ${B.name}: +${r.added} / -${r.removed} lines, ${r.unchanged} unchanged\n` + shortList(r.changes, (c, cut) => `${c.op} [${c.page}] ${cut(c.text)}`, a.full) + notes, data: r };
    },
  }),

  /* -------------------------------------------------------------- pages */
  tool({
    name: 'merge_documents', title: 'Merge PDFs', category: 'pages',
    description: 'Combine documents (open docs or file paths), optionally choosing pages from each, into a NEW document which becomes active.',
    input: z.object({ sources: z.array(z.object({ doc: z.string().describe('id, name or path'), pages: z.string().optional() })).min(1), name: z.string().optional().describe('Name of the new document') }),
    async run(a, ctx) {
      const srcs = await Promise.all(a.sources.map(async (s) => ({ ...(await pdfSource(ctx, s.doc)), pages: s.pages })));
      const x = await carryAlong(await pages.merge(srcs), srcs, true);
      const d = await ctx.ws.add(x.bytes, a.name ?? 'merged.pdf', { origin: ctx.origin });
      return { text: `Merged ${srcs.map((s) => s.name).join(' + ')} → ${describeDoc(ctx, d)}${x.note}`, data: ctx.ws.summary(d) };
    },
  }),
  tool({
    name: 'extract_pages', title: 'Extract pages', category: 'pages',
    description: 'Copy selected pages (in the given order) into a NEW document; the original is unchanged.',
    input: z.object({ doc, pages: z.string(), name: z.string().optional() }),
    async run(a, ctx) {
      const src = ctx.ws.get(a.doc);
      const x = await carryAlong(await pages.extractPages(src.bytes, a.pages), [{ name: src.name, bytes: src.bytes, pages: a.pages }], false);
      const d = await ctx.ws.add(x.bytes, a.name ?? `${baseName(src.name)} p${a.pages.replace(/[^\w-]+/g, '_')}.pdf`, { origin: ctx.origin });
      return { text: `Extracted → ${describeDoc(ctx, d)}${x.note}`, data: ctx.ws.summary(d) };
    },
  }),
  tool({
    name: 'split_document', title: 'Split PDF', category: 'pages',
    description: 'Split into several NEW documents: by ranges ["1-3","4-10"], every N pages, one per page, at the bookmarks (one part per bookmark of the given level, named after it) or by file size (as many pages per part as fit under maxMb). With outputDir (and file access) the parts are also written to disk.',
    input: z.object({ doc, mode: z.enum(['ranges', 'every', 'single', 'bookmarks', 'size']), ranges: z.array(z.string()).optional(), n: z.number().int().min(1).optional().describe('every: pages per part'), level: z.number().int().min(1).max(8).optional().describe('bookmarks: how deep to cut (1 = top level only, the default)'), maxMb: z.number().positive().optional().describe('size: the largest a part may be, in megabytes'), outputDir: z.string().optional().describe('Also write the parts there') }),
    async run(a, ctx) {
      const src = ctx.ws.get(a.doc);
      let titles: (string | undefined)[] = [], over: number[] = [];
      let opts: pages.SplitMode;
      if (a.mode === 'bookmarks') { const cuts = await docview.cutsAtBookmarks(src.bytes, a.level ?? 1); titles = cuts.map((c) => c.title); opts = { mode: 'ranges', ranges: cuts.map((c) => c.pages) }; }
      else if (a.mode === 'size') {
        if (!a.maxMb) throw new PdfToolError('mode "size" needs maxMb');
        const cut = await docview.cutsBySize(src.bytes, a.maxMb * 1024 * 1024);
        over = cut.over; opts = { mode: 'ranges', ranges: cut.cuts.map((c) => c.pages) };
      } else opts = a.mode === 'ranges' ? { mode: 'ranges', ranges: a.ranges ?? [] } : a.mode === 'every' ? { mode: 'every', n: a.n ?? 1 } : { mode: 'single' };
      if (opts.mode === 'ranges' && !opts.ranges.length) throw new PdfToolError('mode "ranges" needs ranges');
      const parts = await pages.split(src.bytes, opts);
      const out: string[] = [];
      const safe = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
      for (const [i, p] of parts.entries()) {
        const name = `${baseName(src.name)}-${String(i + 1).padStart(2, '0')}${titles[i] && safe(titles[i]!) ? ` ${safe(titles[i]!)}` : ''}.pdf`;
        if (a.outputDir) out.push(await needFiles(ctx).write(`${a.outputDir.replace(/[\\/]$/, '')}/${name}`, p.bytes));
        else out.push(`[${(await ctx.ws.add(p.bytes, name, { activate: false, origin: ctx.origin })).id}] ${name} (pages ${p.pages})`);
      }
      return { text: `Split ${src.name} into ${parts.length} part(s):\n${out.join('\n')}${over.length ? `\n⚠ Page(s) ${over.join(', ')} alone are larger than ${a.maxMb} MB: each is a part of its own (optimize can make them smaller).` : ''}`, data: { parts: out, ...(over.length ? { over } : {}) } };
    },
  }),
  tool({
    name: 'delete_pages', title: 'Delete pages', category: 'pages',
    description: 'Remove pages from the document.',
    input: z.object({ doc, pages: z.string() }),
    annotations: { destructive: true },
    run: (a, ctx) => change(ctx, a.doc, `delete pages ${a.pages}`, (b) => pages.deletePages(b, a.pages)),
  }),
  tool({
    name: 'remove_blank_pages', title: 'Remove blank pages', category: 'pages', needsEngine: true,
    description: 'Find and delete blank pages: no text and almost nothing drawn (scans with a grey background or dust count as blank). threshold = share of ink pixels in percent below which a page is blank (default 0.1). dryRun=true only lists them.',
    input: z.object({ doc, pages: pagesSel(), threshold: z.number().min(0).max(10).optional(), dryRun: z.boolean().optional() }),
    annotations: { destructive: true },
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const { blank, checked } = await scan.findBlankPages(ctx.engine, d.bytes, { pages: a.pages, threshold: a.threshold });
      const list = blank.map((b) => b.page).join(', ');
      if (!blank.length) return { text: `No blank pages among ${checked} checked.`, data: { blank: [] } };
      if (a.dryRun) return { text: `Blank pages (${blank.length} of ${checked}): ${list}\nNothing removed (dryRun). Check them with render_page if unsure.`, data: { blank } };
      if (blank.length >= d.pageCount) throw new PdfToolError('Every page looks blank; a PDF needs at least one page', { next: 'lower the threshold or delete pages with delete_pages' });
      const r = await change(ctx, a.doc, `remove ${blank.length} blank page(s)`, (b) => pages.deletePages(b, list.replace(/ /g, '')));
      r.text += `\nRemoved pages ${list} (numbers before removal).`;
      r.data = { ...(r.data as object), blank };
      return r;
    },
  }),
  tool({
    name: 'deskew', title: 'Straighten scanned pages', category: 'pages', needsEngine: true,
    description: 'Turn scanned pages that lie a little crooked straight (deskew): the angle of the text lines is measured on each page and the page content is turned back by it. Pages with their own text are not scans and are left alone (all=true includes them). Pages turned on their side or upside down are for auto_rotate. dryRun=true only reports the angles.',
    input: z.object({ doc, pages: pagesSel(), minAngle: z.number().min(0.05).max(5).optional().describe('Smaller leans are left as they are (default 0.3 degrees)'), maxAngle: z.number().min(1).max(20).optional().describe('Largest lean looked for (default 8 degrees)'), all: z.boolean().optional().describe('Also pages that have their own text'), dryRun: z.boolean().optional() }),
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const found = await extras.deskew(ctx.engine, d.bytes, a);
      const turn = found.pages.filter((p) => p.turned);
      const left = found.pages.filter((p) => !p.turned);
      const why = new Map<string, number[]>();
      for (const p of left) why.set(p.reason ?? '', [...(why.get(p.reason ?? '') ?? []), p.page]);
      const report = [
        turn.length ? `${a.dryRun ? 'Lean' : 'Straightened'}: ${turn.map((p) => `p${p.page} ${p.angle > 0 ? '+' : ''}${p.angle}°`).join(', ')}` : 'No page needs straightening.',
        ...[...why].map(([reason, pages]) => `Left as is (${reason}): p${pages.join(', ')}`),
      ].join('\n');
      if (!turn.length || a.dryRun) return { text: `${report}${a.dryRun && turn.length ? '\nNothing changed (dryRun).' : ''}`, data: { pages: found.pages } };
      const r = await change(ctx, a.doc, `straightened ${turn.length} page(s)`, async () => found.bytes);
      r.text += `\n${report}`;
      r.data = { ...(r.data as object), pages: found.pages };
      return r;
    },
  }),
  tool({
    name: 'auto_rotate', title: 'Auto-rotate pages', category: 'pages', needsEngine: true,
    description: 'Turn sideways or upside-down scanned pages upright. The direction of the text lines narrows each page to two candidates and OCR decides (readable words only come out upright). Pages it is not sure about are left alone and listed. Slow on long documents (OCR, about 2–5 s per page); skipText=true skips pages that already have a real text layer. dryRun=true only reports.',
    input: z.object({ doc, pages: pagesSel(), lang: z.string().optional().describe('OCR languages, default "tur+eng"'), skipText: z.boolean().optional(), dryRun: z.boolean().optional() }),
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const found = await scan.detectOrientation(ctx.engine, d.bytes, { pages: a.pages, lang: a.lang, onlyWithoutText: a.skipText });
      const turn = found.filter((f) => f.sure && f.rotate);
      const unsure = found.filter((f) => !f.sure);
      const report = [
        turn.length ? `Needs turning: ${turn.map((f) => `p${f.page} ${f.rotate}°`).join(', ')}` : 'All checked pages are upright.',
        unsure.length ? `Not sure (left as is, check with render_page): ${unsure.map((f) => `p${f.page}`).join(', ')}` : '',
      ].filter(Boolean).join('\n');
      if (!turn.length || a.dryRun) return { text: `${report}${a.dryRun && turn.length ? '\nNothing changed (dryRun).' : ''}`, data: { pages: found } };
      const r = await change(ctx, a.doc, `auto-rotate ${turn.length} page(s)`, async (b) => {
        for (const ang of [90, 180, 270]) {
          const sel = turn.filter((f) => f.rotate === ang).map((f) => f.page).join(',');
          if (sel) b = await pages.rotatePages(b, sel, ang);
        }
        return b;
      });
      r.text += `\n${report}`;
      r.data = { ...(r.data as object), pages: found };
      return r;
    },
  }),
  tool({
    name: 'rotate_pages', title: 'Rotate pages', category: 'pages',
    description: 'Rotate pages by a multiple of 90° clockwise (negative = counter-clockwise). absolute=true sets the rotation instead of adding.',
    input: z.object({ doc, pages: pagesSel(), angle: z.number().int().describe('90, 180, 270, -90'), absolute: z.boolean().optional() }),
    run: (a, ctx) => change(ctx, a.doc, `rotate ${a.pages ?? 'all'} by ${a.angle}°`, (b) => pages.rotatePages(b, a.pages ?? 'all', a.angle, a.absolute)),
  }),
  tool({
    name: 'reorder_pages', title: 'Reorder pages', category: 'pages',
    description: 'Rebuild the page order from a list of current page numbers, e.g. "3,1,2,4-10". Pages left out are removed, repeated pages are duplicated.',
    input: z.object({ doc, order: z.string() }),
    annotations: { destructive: true },
    run: (a, ctx) => change(ctx, a.doc, `reorder pages → ${a.order}`, (b) => pages.reorderPages(b, a.order)),
  }),
  tool({
    name: 'move_pages', title: 'Move pages', category: 'pages',
    description: 'Move selected pages so they start at position `to` (1-based) in the result.',
    input: z.object({ doc, pages: z.string(), to: z.number().int().min(1).describe('The first moved page gets this number') }),
    run: (a, ctx) => change(ctx, a.doc, `move pages ${a.pages} to ${a.to}`, (b) => pages.movePages(b, a.pages, a.to)),
  }),
  tool({
    name: 'duplicate_pages', title: 'Duplicate pages', category: 'pages',
    description: 'Insert copies of pages right after each original.',
    input: z.object({ doc, pages: z.string(), copies: z.number().int().min(1).max(50).optional() }),
    run: (a, ctx) => change(ctx, a.doc, `duplicate pages ${a.pages}`, (b) => pages.duplicatePages(b, a.pages, a.copies ?? 1)),
  }),
  tool({
    name: 'reverse_pages', title: 'Reverse page order', category: 'pages',
    description: 'Reverse the order of all pages.',
    input: z.object({ doc }),
    run: (a, ctx) => change(ctx, a.doc, 'reverse page order', (b) => pages.reversePages(b)),
  }),
  tool({
    name: 'insert_blank_pages', title: 'Insert blank pages', category: 'pages',
    description: 'Insert blank pages after page `after` (0 = at the start). Size defaults to the neighbouring page.',
    input: z.object({ doc, after: z.number().int().min(0), count: z.number().int().min(1).max(200).optional(), size: pageSize.optional() }),
    run: (a, ctx) => change(ctx, a.doc, `insert ${a.count ?? 1} blank page(s) after ${a.after}`, (b) => pages.insertBlankPages(b, a.after, a.count ?? 1, a.size as any)),
  }),
  tool({
    name: 'insert_pdf', title: 'Insert pages from another PDF', category: 'pages',
    description: 'Insert pages of another document (open doc or path) after page `after` (0 = at the start).',
    input: z.object({ doc, source: z.string().describe('id, name or path'), sourcePages: z.string().optional(), after: z.number().int().min(0) }),
    async run(a, ctx) {
      const src = await pdfSource(ctx, a.source);
      return change(ctx, a.doc, `insert ${src.name}${a.sourcePages ? ` p${a.sourcePages}` : ''} after page ${a.after}`, (b) => pages.insertPdf(b, src.bytes, a.after, a.sourcePages));
    },
  }),
  tool({
    name: 'crop_pages', title: 'Crop pages', category: 'pages',
    description: `Crop pages with margins (points from each visible edge) or to an exact rect. What is cut off is only hidden and can be brought back, unless remove=true. ${COORDS}`,
    input: z.object({ doc, pages: pagesSel(), top: z.number().optional(), right: z.number().optional(), bottom: z.number().optional(), left: z.number().optional(), rect: rect.optional(), remove: z.boolean().optional().describe('Really take out what lies outside, for good (default false: it stays in the file, hidden)') }),
    async run(a, ctx) {
      const to = a.rect ?? { top: a.top, right: a.right, bottom: a.bottom, left: a.left };
      let gone: number[] = [];
      const r = await change(ctx, a.doc, `crop pages ${a.pages ?? 'all'}`, async (b) => {
        const cropped = await pages.cropPages(b, a.pages ?? 'all', to);
        if (!a.remove) return cropped;
        const x = await eng.dropOutside(needEngine(ctx), cropped, a.pages);
        gone = x.pages;
        return x.bytes;
      });
      if (a.remove) r.text += gone.length ? `\nWhat lay outside was taken out of page(s) ${scan.pageRanges(gone)}.` : '\nNothing lay outside.';
      else r.text += '\n⚠ What is cut off is only hidden: it is still in the file and can be brought back. To take it out for good use remove=true.';
      return r;
    },
  }),
  tool({
    name: 'resize_pages', title: 'Change page size', category: 'pages',
    description: 'Change paper size. fit = scale content proportionally (default), stretch = fill, canvas = keep 100% scale and only change paper. Annotations on resized pages are dropped.',
    input: z.object({ doc, pages: pagesSel(), size: pageSize, mode: z.enum(['fit', 'stretch', 'canvas']).optional() }),
    run: (a, ctx) => change(ctx, a.doc, `resize pages ${a.pages ?? 'all'} to ${JSON.stringify(a.size)}`, (b) => pages.resizePages(b, a.pages ?? 'all', a.size as any, a.mode)),
  }),
  tool({
    name: 'n_up', title: 'N-up layout', category: 'pages',
    description: 'Create a NEW document with several pages per sheet (2, 4, 6, 8, 9, 16) — handouts, booklets proofs.',
    input: z.object({ doc, perSheet: z.union([z.literal(2), z.literal(4), z.literal(6), z.literal(8), z.literal(9), z.literal(16)]), size: pageSize.optional(), name: z.string().optional() }),
    async run(a, ctx) {
      const src = ctx.ws.get(a.doc);
      const d = await ctx.ws.add(await pages.nUp(src.bytes, a.perSheet, (a.size as any) ?? (a.perSheet === 2 || a.perSheet === 8 ? 'A4-landscape' : 'A4')), a.name ?? `${baseName(src.name)} ${a.perSheet}-up.pdf`, { origin: ctx.origin });
      return { text: `Created ${describeDoc(ctx, d)}`, data: ctx.ws.summary(d) };
    },
  }),

  tool({
    name: 'booklet', title: 'Booklet (saddle stitch)', category: 'pages',
    description: 'Create a NEW document laid out for booklet printing: two pages per sheet side, ordered so the printed sheets folded in the middle and nested read in order (saddle stitch). Pads with blank pages to a multiple of 4. Print double-sided, flipping on the short edge. size = sheet size (default: two pages side by side, e.g. A4 pages → A3 sheet; give "A4" to shrink onto A4). binding=right for right-to-left documents; sheetsPerSignature splits thick documents into several folded sections.',
    input: z.object({ doc, size: pageSize.optional(), binding: z.enum(['left', 'right']).optional(), sheetsPerSignature: z.number().int().min(1).max(64).optional(), margin: z.number().min(0).max(72).optional(), name: z.string().optional() }),
    async run(a, ctx) {
      const src = ctx.ws.get(a.doc);
      const r = await pages.booklet(src.bytes, { size: a.size as any, binding: a.binding, sheetsPerSignature: a.sheetsPerSignature, margin: a.margin });
      const d = await ctx.ws.add(r.bytes, a.name ?? `${baseName(src.name)} kitapcik.pdf`, { origin: ctx.origin });
      return { text: `Created ${describeDoc(ctx, d)}\n${r.sheets} sheet(s), printed on both sides${r.blanks ? `; ${r.blanks} blank page(s) added at the end` : ''}. Print double-sided, flip on the short edge, fold and nest.`, data: { ...ctx.ws.summary(d), sheets: r.sheets, blanks: r.blanks } };
    },
  }),
  tool({
    name: 'overlay_pdf', title: 'Overlay / underlay PDF', category: 'pages',
    description: 'Put pages of another PDF (open doc or path) over or under pages of this one, e.g. a letterhead or form background. Stays vector. mode: repeat = sourcePage (default 1) on every selected page; first = only on page 1; pages = page by page (its page i on page i). position: over (default) or under. The overlay page is fitted to each page, centred.',
    input: z.object({ doc, source: z.string().describe('id, name or path of the PDF to overlay'), pages: pagesSel(), mode: z.enum(['repeat', 'first', 'pages']).optional(), position: z.enum(['over', 'under']).optional(), sourcePage: z.number().int().min(1).optional(), opacity: z.number().min(0).max(1).optional() }),
    async run(a, ctx) {
      const src = await pdfSource(ctx, a.source);
      let done: number[] = [];
      const r = await change(ctx, a.doc, `${a.position === 'under' ? 'underlay' : 'overlay'} ${src.name}`, async (b) => { const x = await pages.overlayPdf(b, src.bytes, a); done = x.pages; return x.bytes; });
      r.text += `\n${a.position === 'under' ? 'Under' : 'Over'} page(s) ${done.length > 12 ? `${done.slice(0, 12).join(', ')} … (${done.length})` : done.join(', ')}`;
      return r;
    },
  }),

  /* -------------------------------------------------------------- content */
  tool({
    name: 'add_text', title: 'Add text', category: 'content',
    description: `Draw text on pages (permanent page content). Supports multi-line with wrapping (maxWidth), alignment, rotation, background box, underline/strike, any Unicode. Place with x/y (top-left of the text box) or an anchor preset. ${COORDS}`,
    input: z.object({
      doc, pages: pagesSel('1'), text: z.string(), x: z.number().optional(), y: z.number().optional(), anchor: anchor.optional(), margin: z.number().optional(),
      size: z.number().min(1).max(500).optional().describe('Font size in pt (default 12)'), color, font: font.optional(), opacity: z.number().min(0).max(1).optional(),
      maxWidth: z.number().optional(), lineHeight: z.number().optional().describe('Multiple of size (default 1.2)'), align: z.enum(['left', 'center', 'right']).optional(),
      rotate: z.number().optional().describe('Degrees counter-clockwise'), background: z.string().optional(), underline: z.boolean().optional(), strike: z.boolean().optional(),
    }),
    run: (a, ctx) => change(ctx, a.doc, `add text "${a.text.slice(0, 30)}${a.text.length > 30 ? '…' : ''}"`, (b) => content.addText(b, ctx.fonts, { ...a, ...a.font })),
  }),
  tool({
    name: 'add_image', title: 'Add image / signature', category: 'content',
    description: `Place a PNG/JPEG (logo, photo, scanned signature) on pages. Give width or height to keep aspect ratio. ${COORDS}`,
    input: z.object({ doc, pages: pagesSel('1'), ...fileOrData('Image'), x: z.number().optional(), y: z.number().optional(), width: z.number().optional(), height: z.number().optional(), anchor: anchor.optional(), margin: z.number().optional(), opacity: z.number().min(0).max(1).optional(), rotate: z.number().optional().describe('Degrees counter-clockwise') }),
    async run(a, ctx) {
      const image = await readInput(ctx, a, 'image');
      return change(ctx, a.doc, 'add image', (b) => content.addImage(b, { ...a, image }));
    },
  }),
  tool({
    name: 'list_page_images', title: 'Pictures on the page', category: 'inspect',
    description: `List the pictures a page draws, in drawing order: the box each takes on the page, its size in pixels, the resolution at that size (ppi) and how far it is turned. The index is what edit_page_image takes. Pictures inside a nested drawing (a form XObject) are not listed. ${COORDS}`,
    input: z.object({ doc, pages: pagesSel() }),
    annotations: { readOnly: true, idempotent: true },
    async run(a, ctx) {
      const list = await pageimages.listPageImages(ctx.ws.get(a.doc).bytes, a.pages);
      return {
        text: list.length ? `${list.length} picture(s):\n${list.map((i) => `p${i.page} #${i.index} · ${i.pixelWidth}×${i.pixelHeight} px · at ${i.x},${i.y} size ${i.width}×${i.height} pt · ${i.ppi} ppi${i.angle ? ` · turned ${i.angle}°` : ''}`).join('\n')}` : 'The pages draw no pictures of their own.',
        data: { images: list },
      };
    },
  }),
  tool({
    name: 'edit_page_image', title: 'Change a picture on the page', category: 'content',
    description: `Change a picture that is already part of a page (page and index from list_page_images): delete it, replace it with another PNG or JPEG (fitted inside the old one's box; stretch=true fills the box), rotate it clockwise by angle (90, 180, 270 or any), or move it (x, y = new top-left corner of its box; width = new width, the height follows). The rest of the page is untouched. A picture that the page clips to its old box shows only inside that box after a move. ${COORDS}`,
    input: z.object({
      doc, page: pageNum, index: z.number().int().min(0).describe('Which picture of that page, from list_page_images'), action: z.enum(['delete', 'replace', 'rotate', 'move']),
      ...fileOrData('New picture'), stretch: z.boolean().optional(), angle: z.number().optional().describe('rotate: degrees clockwise (default 90)'),
      x: z.number().optional(), y: z.number().optional(), width: z.number().positive().optional(),
    }),
    annotations: { destructive: true },
    async run(a, ctx) {
      const image = a.action === 'replace' ? await readInput(ctx, a, 'new picture') : undefined;
      let at: pageimages.PageImage | undefined;
      const what = { delete: 'deleted', replace: 'replaced', rotate: 'rotated', move: 'moved' }[a.action];
      const r = await change(ctx, a.doc, `${what} picture ${a.index} on page ${a.page}`, async (b) => { const x = await pageimages.editPageImage(b, { ...a, image }); at = x.image; return x.bytes; });
      if (at && a.action !== 'delete') { r.text += `\nNow at ${at.x},${at.y} size ${at.width}×${at.height} pt, ${at.pixelWidth}×${at.pixelHeight} px`; r.data = { ...(r.data as object), image: at }; }
      return r;
    },
  }),
  tool({
    name: 'add_shapes', title: 'Draw shapes', category: 'content',
    description: `Draw rectangles, ellipses, lines, arrows, polylines or freehand ink strokes. ${COORDS}`,
    input: z.object({
      doc, pages: pagesSel('1'),
      shapes: z.array(z.object({
        type: z.enum(['rectangle', 'ellipse', 'line', 'arrow', 'polyline', 'ink']),
        x: z.number().optional(), y: z.number().optional(), width: z.number().optional(), height: z.number().optional(), radius: z.number().optional(),
        x1: z.number().optional(), y1: z.number().optional(), x2: z.number().optional(), y2: z.number().optional(),
        points: z.array(z.tuple([z.number(), z.number()])).optional(), closed: z.boolean().optional(),
        strokes: z.array(z.array(z.tuple([z.number(), z.number()]))).optional(),
        stroke: z.string().optional(), fill: z.string().optional(), strokeWidth: z.number().optional(), opacity: z.number().optional(), dash: z.array(z.number()).optional(),
      })).min(1),
    }),
    run: (a, ctx) => change(ctx, a.doc, `draw ${a.shapes.length} shape(s)`, (b) => content.addShapes(b, a.pages ?? '1', a.shapes as any)),
  }),
  tool({
    name: 'whiteout', title: 'White-out areas', category: 'content',
    description: 'Cover areas with an opaque colour (cosmetic: the text underneath is still in the file — use redact to really remove it).',
    input: z.object({ doc, page: pageNum, rects: z.array(rect).min(1), color }),
    run: (a, ctx) => change(ctx, a.doc, `white-out ${a.rects.length} area(s) on p${a.page}`, (b) => content.whiteout(b, a.page, a.rects, a.color)),
  }),
  tool({
    name: 'add_watermark', title: 'Watermark', category: 'content',
    description: 'Add a text or image watermark (diagonal by default), centred or tiled, semi-transparent. It is marked as a watermark in the file, so remove_page_marks (or replace=true here) takes it off again.',
    input: z.object({ doc, pages: pagesSel(), text: z.string().optional(), ...fileOrData('Watermark image'), size: z.number().optional(), color, opacity: z.number().min(0).max(1).optional(), angle: z.number().optional().describe('Degrees counter-clockwise (text: default 45)'), mode: z.enum(['center', 'tile']).optional(), font: font.optional(), width: z.number().optional(), replace: z.boolean().optional().describe('First take off the ones already there (put by this program since 0.9, or by Acrobat)') }),
    async run(a, ctx) {
      const image = a.path || a.base64 ? await readInput(ctx, a, 'image') : undefined;
      return change(ctx, a.doc, `watermark "${a.text ?? 'image'}"`, async (b) => content.addWatermark(a.replace ? (await docview.removePageMarks(b, { kinds: ['watermark'], pages: a.pages })).bytes : b, ctx.fonts, { ...a, image }));
    },
  }),
  tool({
    name: 'add_header_footer', title: 'Header & footer', category: 'content',
    description: 'Add headers/footers with left/center/right slots. Placeholders: {page} {total} {date} {title} {bates}. E.g. footer.center = "Sayfa {page} / {total}". Bates numbering: {bates} with batesPrefix/batesDigits. To change them later call this again with replace=true; remove_page_marks takes them off.',
    input: z.object({
      doc, pages: pagesSel(),
      header: z.object({ left: z.string().optional(), center: z.string().optional(), right: z.string().optional() }).optional(),
      footer: z.object({ left: z.string().optional(), center: z.string().optional(), right: z.string().optional() }).optional(),
      size: z.number().optional(), color, margin: z.number().optional(), font: font.optional(), startNumber: z.number().int().optional().describe('Number of the first page (default 1)'),
      batesPrefix: z.string().optional(), batesDigits: z.number().int().optional(), date: z.string().optional().describe('Text for {date} (default today)'), title: z.string().optional(), replace: z.boolean().optional().describe('First take off the ones already there (put by this program since 0.9, or by Acrobat)'),
    }),
    run: (a, ctx) => change(ctx, a.doc, 'add header/footer', async (b) => content.addHeaderFooter(a.replace ? (await docview.removePageMarks(b, { kinds: [...(a.header ? ['header' as const] : []), ...(a.footer ? ['footer' as const] : [])], pages: a.pages })).bytes : b, ctx.fonts, a)),
  }),
  tool({
    name: 'add_page_numbers', title: 'Page numbers', category: 'content',
    description: 'Number pages. format placeholders {page} {total}, e.g. "{page}", "Page {page} of {total}", "Sayfa {page}/{total}".',
    input: z.object({ doc, pages: pagesSel(), format: z.string().optional(), position: z.enum(['bottom-center', 'bottom-right', 'bottom-left', 'top-center', 'top-right', 'top-left']).optional(), size: z.number().optional(), color, margin: z.number().optional(), startNumber: z.number().int().optional().describe('Number of the first page (default 1)'), replace: z.boolean().optional().describe('First take off the ones already there (put by this program since 0.9, or by Acrobat)') }),
    run: (a, ctx) => change(ctx, a.doc, 'add page numbers', async (b) => content.addPageNumbers(a.replace ? (await docview.removePageMarks(b, { kinds: [(a.position ?? 'bottom-center').startsWith('top') ? 'header' : 'footer'], pages: a.pages })).bytes : b, ctx.fonts, a)),
  }),
  tool({
    name: 'remove_page_marks', title: 'Remove watermark / header / footer', category: 'content',
    description: 'Take watermarks, headers and footers (page numbers and Bates numbers are headers or footers) off the pages again. Works for those marked as such in the file: the ones this program adds (since 0.9) and the ones Acrobat adds. Marks that are plain page content (from older versions or other programs) are not found: redact or whiteout covers those.',
    input: z.object({ doc, kinds: z.array(z.enum(['watermark', 'header', 'footer'])).optional().describe('Default: all three'), pages: pagesSel() }),
    annotations: { destructive: true },
    async run(a, ctx) {
      const found = await docview.removePageMarks(ctx.ws.get(a.doc).bytes, a);
      const n = Object.entries(found.removed).filter(([, v]) => v).map(([k, v]) => `${v} ${k}(s)`).join(', ');
      if (!found.pages.length) return { text: 'No watermark, header or footer that is marked as such was found: nothing changed.', data: { removed: found.removed, pages: [] } };
      const r = await change(ctx, a.doc, `removed ${n} on ${found.pages.length} page(s)`, async () => found.bytes);
      r.data = { ...(r.data as object), removed: found.removed, pages: found.pages };
      return r;
    },
  }),
  tool({
    name: 'add_stamp', title: 'Stamp', category: 'content',
    description: `Rubber-stamp style label. Presets: ${content.stampPresets.join(', ')}; or custom text (+ subtext such as a date/name).`,
    input: z.object({ doc, pages: pagesSel('1'), preset: z.string().optional(), text: z.string().optional(), subtext: z.string().optional(), color, x: z.number().optional(), y: z.number().optional(), anchor: anchor.optional(), size: z.number().optional(), angle: z.number().optional().describe('Degrees counter-clockwise (default 12)'), opacity: z.number().optional() }),
    run: (a, ctx) => change(ctx, a.doc, `stamp ${a.preset ?? a.text}`, (b) => content.addStamp(b, ctx.fonts, a)),
  }),

  /* -------------------------------------------------------------- annotations */
  tool({
    name: 'highlight_text', title: 'Highlight / underline / strike', category: 'annotate', needsEngine: true,
    description: 'Add real highlight/underline/strike-out/squiggly annotations, either on every match of `query` or on explicit rects of one page. Optional comment note.',
    input: z.object({ doc, query: z.string().optional(), regex: z.boolean().optional(), pages: pagesSel(), page: pageNum.optional(), rects: z.array(rect).optional(), kind: z.enum(['Highlight', 'Underline', 'StrikeOut', 'Squiggly']).optional(), color, opacity: z.number().optional(), note: z.string().optional(), author: z.string().optional() }),
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      let groups: { page: number; rects: annots.Rect[] }[] = [];
      if (a.query) groups = (await eng.searchText(ctx.engine, d.bytes, a.query, { regex: a.regex, pages: a.pages })).map((h) => ({ page: h.page, rects: h.rects }));
      else if (a.page && a.rects?.length) groups = [{ page: a.page, rects: a.rects }];
      else throw new PdfToolError('Give query, or page + rects');
      const skipped = a.query ? unseenNote(await unseen(ctx, d.bytes, a.pages)) : '';
      if (!groups.length) return { text: `No matches for "${a.query}" — nothing highlighted.${skipped}` };
      return change(ctx, a.doc, `${(a.kind ?? 'highlight').toLowerCase()} ${a.query ? `"${a.query}"` : `${a.rects!.length} area(s)`}`, async (b) => {
        for (const g of groups) b = await annots.addTextMarkup(b, { ...g, kind: a.kind, color: a.color, opacity: a.opacity, note: a.note, author: a.author ?? ctx.author });
        return b;
      }, `${groups.length} mark(s)`).then((r) => ({ ...r, text: r.text + skipped }));
    },
  }),
  tool({
    name: 'add_note', title: 'Sticky note', category: 'annotate',
    description: `Add a sticky-note comment at a point. ${COORDS}`,
    input: z.object({ doc, page: pageNum, x: z.number(), y: z.number(), text: z.string(), author: z.string().optional(), color, icon: z.enum(['Comment', 'Note', 'Help', 'Insert', 'Key', 'NewParagraph', 'Paragraph']).optional(), open: z.boolean().optional() }),
    run: (a, ctx) => change(ctx, a.doc, `note on p${a.page}`, (b) => annots.addNote(b, { ...a, author: a.author ?? ctx.author })),
  }),
  tool({
    name: 'add_text_box_annotation', title: 'Text box (editable)', category: 'annotate',
    description: `Add an editable FreeText annotation (typewriter box readers can edit later). For permanent text use add_text. ${COORDS}`,
    input: z.object({ doc, page: pageNum, x: z.number(), y: z.number(), width: z.number(), height: z.number(), text: z.string(), size: z.number().optional(), color, border: z.string().optional(), background: z.string().optional() }),
    run: (a, ctx) => change(ctx, a.doc, `text box on p${a.page}`, (b) => annots.addFreeTextAnnotation(b, { ...a, author: (a as { author?: string }).author ?? ctx.author })),
  }),
  tool({
    name: 'add_shape_annotation', title: 'Draw as a comment', category: 'annotate',
    description: `Draw rectangles, ellipses, lines, arrows, polylines, polygons, clouds, freehand ink or insertion carets as real annotations: unlike add_shapes they stay objects of their own, so they can be moved, resized, recoloured, answered and removed later (edit_annotation, remove_annotations) and are listed as comments. rectangle, ellipse, cloud and caret take x, y, width, height; line and arrow take x1, y1, x2, y2; polyline, polygon (and cloud) take points; ink takes strokes. ${COORDS}`,
    input: z.object({
      doc, page: pageNum,
      shapes: z.array(z.object({
        type: z.enum(['rectangle', 'ellipse', 'line', 'arrow', 'polyline', 'polygon', 'cloud', 'ink', 'caret']),
        x: z.number().optional(), y: z.number().optional(), width: z.number().optional(), height: z.number().optional(),
        x1: z.number().optional(), y1: z.number().optional(), x2: z.number().optional(), y2: z.number().optional(),
        points: z.array(z.tuple([z.number(), z.number()])).optional(),
        strokes: z.array(z.array(z.tuple([z.number(), z.number()]))).optional(),
        stroke: z.string().optional(), fill: z.string().optional(), strokeWidth: z.number().positive().optional(), opacity: z.number().optional(), dash: z.array(z.number()).optional(),
        text: z.string().optional().describe('Comment text carried by the shape'),
      })).min(1),
      author: z.string().optional(),
    }),
    run: (a, ctx) => change(ctx, a.doc, `${a.shapes.length} drawing comment(s) on p${a.page}`, (b) => markup.addShapeAnnotations(b, { ...a, author: a.author ?? ctx.author })),
  }),
  tool({
    name: 'add_stamp_annotation', title: 'Stamp (movable)', category: 'annotate',
    description: `Put a stamp on a page as an annotation: it can be moved, resized and removed later, unlike add_stamp and add_image which become part of the page. Either a picture (PNG or JPEG: a company stamp, a scanned signature) or a rubber-stamp label: a preset (${content.stampPresets.join(', ')}) or your own text, with a subtext such as a name and date. ${COORDS}`,
    input: z.object({
      doc, page: pageNum, x: z.number(), y: z.number(), width: z.number().positive().optional(), height: z.number().positive().optional(),
      ...fileOrData('Picture'), preset: z.string().optional(), text: z.string().optional(), subtext: z.string().optional(), color,
      opacity: z.number().optional(), note: z.string().optional().describe('Comment text carried by the stamp'), author: z.string().optional(),
    }),
    async run(a, ctx) {
      const image = a.path || a.base64 ? await readInput(ctx, a, 'picture') : undefined;
      return change(ctx, a.doc, `stamp ${image ? 'picture' : a.preset ?? a.text ?? ''} on p${a.page}`, (b) => markup.addStampAnnotation(b, ctx.fonts, { ...a, image, author: a.author ?? ctx.author }));
    },
  }),
  tool({
    name: 'edit_annotation', title: 'Move or change a comment', category: 'annotate',
    description: `Change one annotation in place (page and index from list_annotations): move it (x, y or dx, dy), resize it (width, height), reword it (text), recolour it (color, fill), change its line width, opacity or author. Works on notes, markup, drawings, stamps and text boxes, also those made by other programs. ${COORDS}`,
    input: z.object({
      doc, page: pageNum, index: z.number().int().min(0).describe('Index on that page, from list_annotations'),
      x: z.number().optional(), y: z.number().optional(), width: z.number().positive().optional(), height: z.number().positive().optional(),
      dx: z.number().optional().describe('Move right by this many points'), dy: z.number().optional().describe('Move down by this many points'),
      text: z.string().optional(), color, fill: z.string().optional().describe('Fill colour; "none" removes it'), strokeWidth: z.number().positive().optional(), opacity: z.number().optional(), author: z.string().optional(),
    }),
    async run(a, ctx) {
      let type = '';
      const r = await change(ctx, a.doc, `change comment #${a.index} on p${a.page}`, async (b) => { const x = await markup.editAnnotation(b, a); type = x.type; return x.bytes; });
      r.text = r.text.replace('change comment', `changed ${type}`);
      return r;
    },
  }),
  tool({
    name: 'reply_to_annotation', title: 'Reply to a comment / set its status', category: 'annotate',
    description: 'Answer a comment (page and index from list_annotations) and/or set its review status: Accepted, Rejected, Cancelled, Completed, or None to clear it. Replies and status are stored the way Acrobat and other readers exchange them, and list_annotations shows them with replyTo and state.',
    input: z.object({ doc, page: pageNum, index: z.number().int().min(0).describe('Index on that page, from list_annotations'), text: z.string().optional(), state: z.enum(markup.REVIEW_STATES).optional(), author: z.string().optional() }),
    run: (a, ctx) => change(ctx, a.doc, `${a.text?.trim() ? 'reply' : 'status'}${a.text?.trim() && a.state ? ' and status' : ''} on comment #${a.index} of p${a.page}`, (b) => markup.replyToAnnotation(b, { ...a, author: a.author ?? ctx.author })),
  }),
  tool({
    name: 'export_comments', title: 'Export comments', category: 'annotate', needsFiles: true, output: { param: 'path', extFrom: 'format' },
    description: 'Write the comments of the document to a file: xfdf (the exchange format: import it into the same document in Acrobat or with import_comments), or a summary to read or print as md, txt or csv (page, type, author, date, status, text, replies under their comment).',
    input: z.object({ overwrite: replaceArg, doc, format: z.enum(['xfdf', 'md', 'txt', 'csv']).optional().describe('Default: xfdf'), path: z.string().optional(), pages: pagesSel() }),
    annotations: { readOnly: true },
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const format = a.format ?? 'xfdf';
      let body: string, count: number;
      if (format === 'xfdf') ({ xfdf: body, count } = await markup.exportXfdf(d.bytes, { pages: a.pages, fileName: d.name }));
      else {
        const rows = (await annots.listAnnotations(d.bytes, a.pages)).filter((x) => !['Widget', 'Popup', 'Link'].includes(x.type));
        count = rows.filter((x) => x.replyTo === undefined).length;
        body = markup.commentSummary(rows, format === 'txt' ? 'text' : format, d.name);
      }
      if (!count) return { text: 'No comments to export.' };
      const p = await needFiles(ctx).write(a.path ? withExtension(a.path, format) : `${baseName(d.name)}-comments.${format}`, new TextEncoder().encode(body));
      return { text: `Wrote ${count} comment(s) → ${p}`, data: { path: p, count } };
    },
  }),
  tool({
    name: 'import_comments', title: 'Import comments (XFDF)', category: 'annotate',
    description: 'Bring the comments of an XFDF file into the document (from export_comments, Acrobat or another PDF program): notes, markup, drawings, text boxes, replies and status. Comments the document already has are skipped. A stamp comes in as its place and name only: XFDF from this program does not carry its picture.',
    input: z.object({ doc, ...fileOrData('XFDF') }),
    async run(a, ctx) {
      const xfdf = new TextDecoder().decode(await readInput(ctx, a, 'XFDF file'));
      let res = { added: 0, skipped: 0, unknown: {} as Record<string, number> };
      const r = await change(ctx, a.doc, 'import comments', async (b) => { const x = await markup.importXfdf(b, xfdf); res = x; return x.bytes; });
      const other = Object.entries(res.unknown).map(([k, n]) => `${n} ${k}`).join(', ');
      r.text = r.text.replace('import comments', `imported ${res.added} comment(s)${res.skipped ? `, ${res.skipped} skipped (already there or outside the document)` : ''}${other ? `; not brought in: ${other}` : ''}`);
      return r;
    },
  }),
  tool({
    name: 'add_link', title: 'Add link', category: 'annotate',
    description: `Make an area clickable: open a URL or jump to a page. Tip: use search_text to get the rect of a word. ${COORDS}`,
    input: z.object({ doc, page: pageNum, x: z.number(), y: z.number(), width: z.number(), height: z.number(), url: z.string().optional(), toPage: z.number().int().optional() }),
    run: (a, ctx) => change(ctx, a.doc, `link on p${a.page} → ${a.url ?? `page ${a.toPage}`}`, (b) => annots.addLink(b, a)),
  }),
  tool({
    name: 'link_toc', title: 'Link table of contents', category: 'annotate', needsEngine: true,
    description: 'Make a printed table of contents clickable: finds its "Title ..... 12" lines (on the first pages, or the given pages), works out which PDF page each printed page number is (page labels, else by locating the titles; roman numerals too) and adds a link on each line. Lines that already have a link are left as they are. Use dryRun to see the plan; pass offset (PDF page = printed + offset) if the guess is wrong.',
    input: z.object({
      doc,
      pages: z.string().optional().describe('Contents pages, e.g. "3-8". Default: found automatically'),
      offset: z.number().int().optional().describe('PDF page = printed page number + offset. Default: found automatically'),
      dryRun: z.boolean().optional().describe('Only report what would be linked'),
    }),
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const e = needEngine(ctx);
      let r = await toc.linkTableOfContents(e, d.bytes, { ...a, dryRun: true });
      const found = r.entries.filter((x) => x.target).length;
      const missing = r.entries.filter((x) => !x.target);
      const already = r.entries.filter((x) => x.linked).length;
      const map = r.offset !== undefined || r.romanOffset !== undefined
        ? `PDF page = printed${r.offset !== undefined ? ` ${r.offset >= 0 ? '+' : '−'} ${Math.abs(r.offset)}${r.offsetRange && r.offsetRange[0] !== r.offsetRange[1] ? ` at first, drifting between ${r.offsetRange[0]} and ${r.offsetRange[1]} through the book` : ''}` : ' (arabic: not found)'}${r.romanOffset !== undefined ? `; roman numerals ${r.romanOffset >= 0 ? '+' : '−'} ${Math.abs(r.romanOffset)}` : ''}`
        : r.entries.some((x) => x.how === 'label') ? 'by the page labels' : 'page numbers could not be matched to PDF pages';
      const confirmed = r.entries.filter((x) => x.target && x.verified === true).length, unconfirmed = r.entries.filter((x) => x.target && x.verified === false).length;
      const summary = `${r.entries.length} contents line(s) on page(s) ${r.tocPages.join(', ')}; ${found} matched (${map})${already ? `, ${already} already linked` : ''}${missing.length ? `, ${missing.length} not matched` : ''}.`
        + `\n${confirmed} of ${found} target(s) confirmed: the title stands on the page the link leads to.${unconfirmed ? ` ⚠ ${unconfirmed} could not be confirmed (the title was not found on or near that page): these links follow the page number only and may be off.` : ''}`;
      const sample = r.entries.filter((x) => x.target).slice(0, 12).map((x) => `  p${x.page} "${x.title.slice(0, 60)}" ${x.printed} → page ${x.target}${x.how === 'nearby' ? ' (title found nearby)' : ''}${x.verified === false ? ' ⚠ title not found there: by page number only' : ''}`).join('\n');
      const unmatched = missing.slice(0, 6).map((x) => `  p${x.page} "${x.title.slice(0, 60)}" ${x.printed}`).join('\n');
      const details = `${sample ? `\n${sample}` : ''}${unmatched ? `\nNot matched:\n${unmatched}` : ''}`;
      if (a.dryRun || found - already === 0) {
        return { text: `${a.dryRun ? 'Plan (nothing changed): ' : 'Nothing to link: '}${summary}${details}`, data: { tocPages: r.tocPages, entries: r.entries, offset: r.offset, romanOffset: r.romanOffset } };
      }
      const res = await change(ctx, a.doc, 'link table of contents', async (b) => {
        r = await toc.linkTableOfContents(e, b, a);
        return r.bytes ?? b;
      }, `${found - already} link(s) added. ${summary}`);
      res.text += details;
      return res;
    },
  }),
  tool({
    name: 'list_annotations', title: 'List annotations', category: 'annotate',
    description: 'List comments, highlights, drawings, stamps, links etc. with page, index, type, rect, text, author, date and colour; a reply or a review status names the comment it belongs to (replyTo, state).',
    input: z.object({ doc, pages: pagesSel(), full }),
    annotations: { readOnly: true },
    async run(a, ctx) {
      const list = await annots.listAnnotations(ctx.ws.get(a.doc).bytes, a.pages);
      const visible = list.filter((x) => x.type !== 'Widget' && x.type !== 'Popup');
      return { text: visible.length ? shortList(visible, (x, cut) => `p${x.page} #${x.index} ${x.replyTo !== undefined ? (x.state ? `status ${x.state} on #${x.replyTo}` : `reply to #${x.replyTo}`) : x.type}${x.author ? ` by ${x.author}` : ''}${x.contents && !x.state ? `: ${cut(x.contents)}` : ''}${x.url ? ` → ${cut(x.url)}` : ''} @${boxes([x.rect])}`, a.full) : 'No annotations (form widgets excluded).', data: { annotations: list } };
    },
  }),
  tool({
    name: 'remove_annotations', title: 'Remove annotations', category: 'annotate',
    description: 'Delete annotations by page, type (e.g. ["Highlight","Text","Link"]) and/or index from list_annotations. Form fields are kept unless includeWidgets.',
    input: z.object({ doc, pages: pagesSel(), types: z.array(z.string()).optional(), indices: z.array(z.number().int()).optional().describe('The # numbers of list_annotations, counted per page: give pages too'), includeWidgets: z.boolean().optional() }),
    annotations: { destructive: true },
    async run(a, ctx) {
      let removed = 0;
      const r = await change(ctx, a.doc, 'remove annotations', async (b) => { const x = await annots.removeAnnotations(b, a); removed = x.removed; return removed ? x.bytes : b; });
      r.text = r.text.replace('remove annotations', `removed ${removed} annotation(s)`);
      r.data = { ...(r.data as object), removed };
      return r;
    },
  }),
  tool({
    name: 'flatten', title: 'Flatten annotations / form', category: 'annotate',
    description: 'Burn annotations (and with includeForms, form fields) into the page so they can no longer be edited.',
    input: z.object({ doc, pages: pagesSel(), includeForms: z.boolean().optional() }),
    annotations: { destructive: true },
    async run(a, ctx) {
      let res: { flattened: number; left: Record<string, number> } = { flattened: 0, left: {} };
      const r = await change(ctx, a.doc, 'flatten', async (b) => { const x = await annots.flattenAnnotations(b, { pages: a.pages, includeWidgets: a.includeForms, fonts: ctx.fonts }); res = x; return x.flattened || a.includeForms ? x.bytes : b; });
      const left = Object.entries(res.left);
      r.text += `\n${res.flattened} annotation(s) burned into the page.`;
      if (left.length) r.text += `\n⚠ ${left.reduce((n, [, c]) => n + c, 0)} annotation(s) carry no drawing of their own and could not be drawn here (${left.map(([t, c]) => `${c} ${t}`).join(', ')}): they are left as they are, still editable.`;
      r.data = { ...(r.data as object), flattened: res.flattened, left: res.left };
      return r;
    },
  }),

  /* -------------------------------------------------------------- forms */
  tool({
    name: 'list_form_fields', title: 'Form fields', category: 'forms',
    description: 'List fillable form fields: name, type, current value (and how it is shown), options, required, position, and the field\'s built-in rules (number/date/… format, allowed range, calculation such as "= SUM(a, b)"). Calculated fields fill themselves.',
    input: z.object({ doc }),
    annotations: { readOnly: true, idempotent: true },
    async run(a, ctx) {
      const f = await forms.listFields(ctx.ws.get(a.doc).bytes);
      return {
        text: f.length ? f.map((x) => `• "${x.name}" (${x.type}${x.required ? ', required' : ''}${x.readOnly ? ', read-only' : ''}) = ${JSON.stringify(x.value)}${x.display ? ` shown as "${x.display}"` : ''}${x.rules ? ` [${x.rules}]` : ''}${x.options ? ` options: ${x.options.join(' | ')}` : ''}${x.widgets[0] ? ` @p${x.widgets[0].page}${boxes(x.widgets.slice(0, 1))}` : ''}`).join('\n') : 'No form fields.',
        data: { fields: f },
      };
    },
  }),
  tool({
    name: 'fill_form', title: 'Fill form', category: 'forms',
    description: 'Fill form fields by name: {"Ad Soyad": "Ayşe Yılmaz", "Onay": true, "Şehir": "İzmir"}. Use list_form_fields first. The form\'s built-in rules apply as in Acrobat (scripts are not run): values are checked against the field\'s format and range, calculated fields (totals…) update, numbers and dates are shown formatted. Do not fill calculated fields. flatten=true makes the result non-editable.',
    input: z.object({ doc, values: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])), flatten: z.boolean().optional() }),
    async run(a, ctx) {
      let info = { filled: [] as string[], errors: [] as string[], calculated: [] as string[] };
      const r = await change(ctx, a.doc, `fill ${Object.keys(a.values).length} field(s)`, async (b) => {
        const x = await forms.fillFields(b, ctx.fonts, a.values, a.flatten);
        // nothing accepted: an error, and no change to undo
        if (!x.filled.length && x.errors.length && !a.flatten) throw new PdfToolError(`No field filled:\n${x.errors.join('\n')}`, { next: 'check the values against list_form_fields (format, range) and the field names' });
        info = x;
        return x.bytes;
      });
      r.text += `\nFilled: ${info.filled.length}${info.calculated.length ? `\nCalculated: ${info.calculated.join(', ')}` : ''}${info.errors.length ? `\nProblems:\n${info.errors.join('\n')}` : ''}`;
      r.data = { ...(r.data as object), ...info };
      return r;
    },
  }),
  tool({
    name: 'create_form_field', title: 'Create form field', category: 'forms',
    description: `Make the PDF fillable: add a text, checkbox, dropdown, listbox, radio group, date or signature-area field, a button (reset the form, print, open a web address), or an empty digital-signature field that Acrobat and other signing programs sign into. Change one later with edit_form_field. ${COORDS}`,
    input: z.object({ doc, type: z.enum(['text', 'checkbox', 'dropdown', 'listbox', 'radio', 'signature', 'date', 'button', 'digital_signature']), name: z.string(), page: pageNum, x: z.number(), y: z.number(), width: z.number(), height: z.number(), options: z.array(z.string()).optional().describe('dropdown, listbox, radio: the choices'), value: z.union([z.string(), z.boolean()]).optional(), multiline: z.boolean().optional(), required: z.boolean().optional(), fontSize: z.number().optional(), borderColor: z.string().optional(), backgroundColor: z.string().optional(), dateFormat: z.string().optional().describe('date: how it is written, e.g. dd.mm.yyyy (default), yyyy-mm-dd, d mmmm yyyy'), caption: z.string().optional().describe('button: the words on it'), action: z.enum(['reset', 'print', 'url']).optional().describe('button: what a click does'), url: z.string().optional().describe('button with action url: the address to open'), tooltip: z.string().optional().describe('Shown when the pointer rests on the field; read aloud by screen readers') }),
    run: (a, ctx) => change(ctx, a.doc, `create ${a.type} field "${a.name}"`, (b) => forms.createField(b, ctx.fonts, a)),
  }),
  tool({
    name: 'edit_form_field', title: 'Change a form field', category: 'forms',
    description: `Change a field after it was made: move or resize it (x, y, width, height; page to put it on another page), rename it, make it required or read-only, set a tooltip, text size, character limit, several lines, replace the options of a drop-down or list, and set the rules of a text field the way Acrobat stores them: format (number, percent, date, time), range (min, max) and calculation (SUM/PRD/AVG/MIN/MAX of fields, or an expression such as "price * qty"). format kind "none", an empty range or an empty calc removes that rule. ${COORDS}`,
    input: z.object({
      doc, name: z.string().describe('The field, by its full name (list_form_fields)'), rename: z.string().optional().describe('New name (the last part of a dotted name)'),
      page: pageNum.optional(), x: z.number().optional(), y: z.number().optional(), width: z.number().positive().optional(), height: z.number().positive().optional(),
      widget: z.number().int().min(0).optional().describe('Which box of the field to move, when it has several (radio options); default 0'),
      required: z.boolean().optional(), readOnly: z.boolean().optional(), multiline: z.boolean().optional(), maxLength: z.number().int().min(0).optional().describe('Character limit; 0 removes it'),
      options: z.array(z.string()).optional(), tooltip: z.string().optional(), fontSize: z.number().min(0).optional().describe('0 = fit automatically'),
      format: z.object({ kind: z.enum(['none', 'number', 'percent', 'date', 'time']), decimals: z.number().int().min(0).max(10).optional(), separator: z.enum(formedit.SEPARATORS).optional(), currency: z.string().optional(), currencyBefore: z.boolean().optional(), pattern: z.string().optional() }).optional().describe('How a text field shows and checks its value. pattern: date or time format such as dd.mm.yyyy or HH:MM'),
      range: z.object({ min: z.number().optional(), max: z.number().optional() }).optional().describe('Smallest and largest number allowed'),
      calc: z.object({ op: z.enum(['SUM', 'PRD', 'AVG', 'MIN', 'MAX']).optional(), fields: z.array(z.string()).optional(), expr: z.string().optional() }).optional().describe('The value is calculated: op with fields, or expr in simplified field notation ("a + b * 2")'),
    }),
    async run(a, ctx) {
      let res = { name: a.name, type: '' };
      const r = await change(ctx, a.doc, `change field "${a.name}"`, async (b) => { const x = await formedit.editField(b, ctx.fonts, a); res = x; return x.bytes; });
      if (res.name !== a.name) r.text = r.text.replace(`change field "${a.name}"`, `field "${a.name}" is now "${res.name}"`);
      return r;
    },
  }),
  tool({
    name: 'remove_form_fields', title: 'Remove form fields', category: 'forms',
    description: 'Delete form fields by name, with their boxes on the pages. What was typed into them goes with them; to keep the values as page content use flatten with includeForms instead.',
    input: z.object({ doc, names: z.array(z.string()).min(1) }),
    annotations: { destructive: true },
    async run(a, ctx) {
      let res = { removed: [] as string[], missing: [] as string[] };
      const r = await change(ctx, a.doc, 'remove fields', async (b) => { const x = await formedit.removeFields(b, a.names); if (!x.removed.length) throw new PdfToolError(`No such field: ${x.missing.join(', ')}`, { next: 'list_form_fields shows the names' }); res = x; return x.bytes; });
      r.text = r.text.replace('remove fields', `removed ${res.removed.length} field(s)${res.missing.length ? `; not found: ${res.missing.join(', ')}` : ''}`);
      return r;
    },
  }),
  tool({
    name: 'set_tab_order', title: 'Tab order of fields', category: 'forms',
    description: 'Set the order in which the Tab key moves through the form fields of each page: by rows (left to right, top to bottom), by columns, or in the order of the names given (fields not named follow).',
    input: z.object({ doc, pages: pagesSel(), order: z.enum(['rows', 'columns', 'names']), names: z.array(z.string()).optional().describe('Field names, for order names') }),
    async run(a, ctx) {
      let res = { pages: 0, fields: 0 };
      const r = await change(ctx, a.doc, 'tab order', async (b) => { const x = await formedit.setTabOrder(b, a); res = x; return x.bytes; });
      r.text = r.text.replace('tab order', `tab order by ${a.order}: ${res.fields} field(s) on ${res.pages} page(s)`);
      return r;
    },
  }),
  tool({
    name: 'export_form_data', title: 'Export form data', category: 'forms', needsFiles: true, output: { param: 'path', extFrom: 'format' },
    description: 'Write the values of the form fields to a data file: fdf or xfdf (Acrobat reads them back into the form), csv (a row of field names and a row of values, for a spreadsheet) or json.',
    input: z.object({ overwrite: replaceArg, doc, format: z.enum(['fdf', 'xfdf', 'csv', 'json']).optional().describe('Default: xfdf'), path: z.string().optional() }),
    annotations: { readOnly: true },
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const format = a.format ?? 'xfdf';
      const { text, count } = await formedit.exportFormData(d.bytes, format, d.name);
      // FDF is a binary-safe format: its bytes are written one to one
      const bytes = format === 'fdf' ? Uint8Array.from(text, (c) => c.charCodeAt(0) & 0xff) : new TextEncoder().encode(text);
      const p = await needFiles(ctx).write(a.path ? withExtension(a.path, format) : `${baseName(d.name)}-data.${format}`, bytes);
      return { text: `Wrote the values of ${count} field(s) → ${p}`, data: { path: p, count } };
    },
  }),
  tool({
    name: 'import_form_data', title: 'Import form data', category: 'forms',
    description: 'Fill the form from a data file: FDF or XFDF (from Acrobat or export_form_data), JSON ({"field": "value"}) or CSV (a row of field names, then a row of values). The format is recognised from the file. Names that are not fields of this form are reported.',
    input: z.object({ doc, ...fileOrData('Data') }),
    async run(a, ctx) {
      const data = await readInput(ctx, a, 'data file');
      let res = { format: '', filled: [] as string[], errors: [] as string[], unknown: [] as string[] };
      const r = await change(ctx, a.doc, 'import form data', async (b) => { const x = await formedit.importFormData(b, ctx.fonts, data); res = x; return x.bytes; });
      r.text = r.text.replace('import form data', `filled ${res.filled.length} field(s) from ${res.format}${res.errors.length ? `; not accepted: ${res.errors.join('; ')}` : ''}${res.unknown.length ? `; not fields of this form: ${res.unknown.slice(0, 12).join(', ')}${res.unknown.length > 12 ? '…' : ''}` : ''}`);
      return r;
    },
  }),
  tool({
    name: 'detect_form_fields', title: 'Find form fields', category: 'forms', needsEngine: true,
    description: 'Make a flat (printed-style) form fillable, like Acrobat\'s "Prepare Form": finds the empty boxes and table cells, small squares (check boxes), dotted or underlined blanks and "Label:" gaps on the page, and adds a text field, check box or signature area on each, named after its label (the cell on its left, the column heading above, or the text beside it). Areas that already have a field are skipped. Use dryRun to see the plan; then rename or remove fields as needed with create_form_field / list_form_fields.',
    input: z.object({
      doc,
      pages: pagesSel(),
      dryRun: z.boolean().optional().describe('Only report what would be added'),
      ocr: z.boolean().optional().describe('Read labels that are drawn, not text, with OCR. Default: when the page has too little text'),
      lang: z.string().optional().describe('OCR language, default "tur+eng"'),
    }),
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const e = needEngine(ctx);
      const existing = await forms.listFields(d.bytes);
      const taken = existing.flatMap((f) => f.widgets);
      const count = await e.pageCount(d.bytes);
      const pages = a.pages ? parsePages(a.pages, count).map((i) => i + 1) : Array.from({ length: count }, (_, i) => i + 1);
      const found: formdetect.DetectedField[] = [];
      for (const p of pages) found.push(...await formdetect.detectFields(e, d.bytes, p, { ocr: a.ocr, lang: a.lang }, taken.filter((w) => w.page === p)));
      // names must not clash with fields already in the document (or each other across pages)
      const used = new Set(existing.map((f) => f.name));
      for (const f of found) {
        let n = f.name, k = 2;
        while (used.has(n)) n = `${f.name} ${k++}`;
        used.add(n); f.name = n;
      }
      const list = found.map((f) => `  p${f.page} ${f.type} "${f.name}" @${f.x},${f.y} ${f.width}x${f.height}${f.label === 'none' ? ' (no label found)' : ''}`).join('\n');
      const kinds = ['text', 'checkbox', 'signature'].map((t) => [t, found.filter((f) => f.type === t).length] as const).filter(([, n]) => n).map(([t, n]) => `${n} ${t}`).join(', ');
      if (a.dryRun || !found.length) {
        return { text: found.length ? `Plan (nothing changed): ${found.length} field(s) (${kinds}):\n${list}` : 'No empty boxes, check boxes or blanks found.', data: { fields: found } };
      }
      const r = await change(ctx, a.doc, `add ${found.length} form field(s)`, (b) => forms.createFields(b, ctx.fonts, found), `${found.length} field(s) added (${kinds}).`);
      r.text += `\n${list}`;
      r.data = { ...(r.data as object), fields: found };
      return r;
    },
  }),

  /* -------------------------------------------------------------- document properties */
  tool({
    name: 'set_metadata', title: 'Set metadata', category: 'document',
    description: 'Set title, author, subject, keywords, creator, producer, language (e.g. "tr-TR").',
    input: z.object({ doc, title: z.string().optional(), author: z.string().optional(), subject: z.string().optional(), keywords: z.union([z.string(), z.array(z.string())]).optional(), creator: z.string().optional(), producer: z.string().optional(), language: z.string().optional() }),
    run: (a, ctx) => change(ctx, a.doc, 'set metadata', (b) => document.setMetadata(b, a)),
  }),
  tool({
    name: 'get_outline', title: 'Bookmarks', category: 'document',
    description: 'Read the bookmark (outline / table of contents) tree.',
    input: z.object({ doc }),
    annotations: { readOnly: true, idempotent: true },
    async run(a, ctx) {
      const o = await document.getOutline(ctx.ws.get(a.doc).bytes);
      const lines: string[] = [];
      const walk = (items: document.OutlineItem[], depth: number) => items.forEach((i) => { lines.push(`${'  '.repeat(depth)}- ${i.title}${i.page ? ` (p${i.page})` : ''}`); if (i.children) walk(i.children, depth + 1); });
      walk(o, 0);
      return { text: lines.length ? lines.join('\n') : 'No bookmarks.', data: { outline: o } };
    },
  }),
  tool({
    name: 'set_outline', title: 'Set bookmarks', category: 'document',
    description: 'Replace the bookmark tree, e.g. [{"title":"Giriş","page":1},{"title":"Bölüm 1","page":3,"children":[{"title":"1.1","page":4}]}]. Tip: build it from get_text headings.',
    input: z.object({ doc, items: z.array(z.any()).describe('[{title, page, children?}]') }),
    run: (a, ctx) => change(ctx, a.doc, `set ${a.items.length} top-level bookmark(s)`, (b) => document.setOutline(b, a.items as any)),
  }),
  tool({
    name: 'list_attachments', title: 'List attachments', category: 'document',
    description: 'List files embedded in the PDF.',
    input: z.object({ doc }),
    annotations: { readOnly: true },
    async run(a, ctx) {
      const l = await document.listAttachments(ctx.ws.get(a.doc).bytes);
      return { text: l.length ? l.map((x) => `• ${x.name} (${Math.round(x.size / 1024)} KB)${x.description ? ` — ${x.description}` : ''}`).join('\n') : 'No attachments.', data: { attachments: l } };
    },
  }),
  tool({
    name: 'add_attachment', title: 'Attach file', category: 'document', needsFiles: true,
    description: 'Embed any file (spreadsheet, XML e-invoice, image...) inside the PDF.',
    input: z.object({ doc, ...fileOrData('File'), name: z.string().optional(), mimeType: z.string().optional(), description: z.string().optional() }),
    async run(a, ctx) {
      const bytes = await readInput(ctx, a, 'file');
      const name = a.name ?? (a.path ? ctx.files!.basename(a.path) : 'attachment.bin');
      return change(ctx, a.doc, `attach ${name}`, (b) => document.addAttachment(b, bytes, name, a));
    },
  }),
  tool({
    name: 'extract_attachment', title: 'Extract attachment', category: 'document', needsFiles: true, output: { param: 'path' },
    description: 'Save an embedded file to disk.',
    input: z.object({ overwrite: replaceArg, doc, name: z.string(), path: z.string().optional().describe('Default: the attachment name in the working folder') }),
    async run(a, ctx) {
      const bytes = await document.getAttachment(ctx.ws.get(a.doc).bytes, a.name);
      const p = await needFiles(ctx).write(a.path ?? embeddedName(a.name, 'attachment'), bytes);
      return { text: `Wrote ${a.name} → ${p} (${Math.round(bytes.byteLength / 1024)} KB)`, data: { path: p } };
    },
  }),
  tool({
    name: 'remove_attachments', title: 'Remove attachments', category: 'document',
    description: 'Remove embedded files (all, or by name).',
    input: z.object({ doc, names: z.array(z.string()).optional() }),
    annotations: { destructive: true },
    run: (a, ctx) => change(ctx, a.doc, 'remove attachments', (b) => document.removeAttachments(b, a.names)),
  }),

  /* -------------------------------------------------------------- security */
  tool({
    name: 'redact', title: 'Redact (permanently remove)', category: 'security', needsEngine: true,
    description: 'TRUE redaction: blacks out content AND removes it from the file. Say what goes: names (people, found in every spelling: surname first, middle names, without Turkish letters), queries (texts or patterns), sensitive (kinds of personal data) and/or areas, all in one call. The same words are cleared from comments, form fields, bookmarks, links, layer and field names, scripts too, and the title/author/keywords unless metadata=false. Text around it stays text; where a picture or drawing lies in an area the page becomes an image of itself (the result names those pages). Scanned pages need ocr first: the result says which pages, and which pictures on other pages, could not be searched. Read the ⚠ lines, then verify with get_text / render_page.',
    input: z.object({
      doc, names: z.array(z.string()).max(500).optional().describe('People, as "Ayşe Yılmaz"'), queries: z.array(z.string()).max(500).optional().describe('Texts to remove (patterns with regex=true)'),
      query: z.string().optional().describe('One text; same as queries with one entry'), regex: z.boolean().optional(), wholeWord: z.boolean().optional(),
      sensitive: z.array(z.enum(KINDS)).optional(),
      areas: z.array(z.object({ page: z.number().int().min(1), rects: z.array(rect) })).optional(), pages: pagesSel(), dpi: z.number().min(72).max(400).optional(),
      metadata: z.boolean().optional().describe('Clear title, author, subject, keywords and XMP metadata too (default true)'),
      elsewhere: z.boolean().optional().describe('Clear comments, form fields, bookmarks and links with the same words (default true)'),
      picture: z.boolean().optional().describe('Turn every redacted page into an image of itself (default false)'),
      preview: z.boolean().optional().describe('Only show what would go, marked on page images; nothing is changed. Lets the user confirm first.'),
    }),
    annotations: { destructive: true },
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      await eng.checkRedactable(ctx.engine, d.bytes);
      const areas: (eng.RedactArea & { label?: string })[] = [...(a.areas ?? [])];
      // every match, however many: the boxes measured from the page's glyphs, or the whole run when a match cannot be measured
      let wholeRuns = 0;
      const take = (h: eng.SearchHit, label: string) => { if (!h.exact) wholeRuns++; areas.push({ page: h.page, rects: eng.redactRects(h), text: true, label }); };
      const wanted = [
        ...(a.names ?? []).map((n) => ({ what: n, find: nameFinder(n) })),
        ...[...(a.query ? [a.query] : []), ...(a.queries ?? [])].map((q) => ({ what: q, find: textFinder(q, { regex: a.regex, wholeWord: a.wholeWord }) })),
      ];
      const missed: string[] = [];
      const find = (t: string): Range[] => [...wanted.flatMap((w) => w.find(t)), ...(a.sensitive?.length ? findKinds(t, a.sensitive) : [])];
      for (const w of wanted) {
        const hits = await eng.findOnPages(ctx.engine, d.bytes, w.find, { pages: a.pages });
        if (!hits.length) missed.push(w.what);
        for (const h of hits) take(h, h.text);
      }
      if (a.sensitive?.length) for (const h of await eng.findSensitive(ctx.engine, d.bytes, a.sensitive, a.pages)) take(h, `${h.kind}: ${h.text}`);
      const byText = wanted.length > 0 || !!a.sensitive?.length;
      if (!byText && !areas.length) throw new PdfToolError('Nothing to redact was named', { next: 'give names, queries, sensitive and/or areas' });
      const other: ElsewhereResult = byText && a.elsewhere !== false ? await beside(d.bytes, find, a.pages) : { found: [], files: [], attachments: 0 };
      const blind: Unseen = byText ? await unseen(ctx, d.bytes, a.pages) : nothingUnseen();
      const skipped = unseenNote(blind, 'searched', 'where');
      const notFound = missed.length ? `\nNot found in the text of the pages: ${missed.slice(0, 20).map((m) => `"${cutShort(m, 40)}"`).join(', ')}${missed.length > 20 ? ` and ${missed.length - 20} more` : ''}.` : '';
      const warnings = [skipped.trim(), ...(missed.length ? [notFound.trim()] : [])].filter(Boolean);
      if (!areas.length && !other.found.length) return { text: `Nothing matched — no changes made.${notFound}${elsewhereNote(other, '')}${skipped}`, warnings: ['Nothing matched: nothing was redacted', ...warnings], data: { redacted: 0, pages: [], missed, unseen: blind } };
      if (a.preview) {
        const e = needEngine(ctx);
        const byPage = new Map<number, Rect[]>();
        for (const x of areas) byPage.set(x.page, [...(byPage.get(x.page) ?? []), ...x.rects]);
        const pages = [...byPage.keys()].sort((x, y) => x - y);
        const images: ToolImage[] = [];
        for (const p of pages.slice(0, 4)) {
          const r = await e.renderPage(d.bytes, p, { dpi: 80, marks: byPage.get(p), format: 'png' });
          images.push({ data: r.data, mimeType: r.mimeType });
        }
        const named = areas.filter((x) => x.label);
        const list = named.slice(0, 60).map((x) => `  p.${x.page}: ${cutShort(x.label!)}`);
        if (named.length > 60) list.push(`  … ${named.length - 60} more`);
        return {
          text: `Preview only, nothing changed: ${areas.reduce((n, x) => n + x.rects.length, 0)} area(s)${pages.length ? ` on page(s) ${pages.join(', ')}` : ''} would be removed.${list.length ? `\n${list.join('\n')}` : ''}${pages.length > 4 ? `\n(images for the first 4 pages)` : ''}${elsewhereNote(other, 'Also cleared beside the text')}${notFound}${skipped}\nPages where a picture or drawing lies in an area become images; the others keep their text. Run redact again without preview to apply; it can be undone until the file is saved.`,
          images,
          data: { preview: true, pages, areas, elsewhere: other.found, missed, unseen: blind },
        };
      }
      let pagesDone: number[] = [], open = 0, pictures: { page: number; why: string }[] = [];
      const r = await change(ctx, a.doc, `redact ${areas.reduce((n, x) => n + x.rects.length, 0)} area(s)`, async (b) => {
        const clean = other.found.length ? await clearElsewhere(b, find, a.pages) : b;
        if (!areas.length) return clean;
        const x = await eng.redact(ctx.engine, clean, areas, a.dpi, { metadata: a.metadata, picture: a.picture });
        pagesDone = x.pages; open = x.open; pictures = x.pictures;
        return x.bytes;
      });
      if (wholeRuns) r.text += `\n${wholeRuns} match(es) could not be measured inside their line (rotated text, or a font whose characters cannot be read from the page): the whole run of text they are in was removed.`;
      if (open) r.text += `\n⚠ ${open} area(s) still touch other content at their edge (text set very tight, or text over a picture): look at those pages with render_page before saving.`;
      r.data = { ...(r.data as object), redacted: areas.length, wholeRuns, touching: open, pages: pagesDone, pictures };
      const kept = pagesDone.filter((p) => !pictures.some((x) => x.page === p));
      if (pagesDone.length) r.text += `\nRedacted pages: ${pagesDone.join(', ')}.`;
      if (kept.length) r.text += ` On page(s) ${kept.join(', ')} the text in the areas was taken out of the page; everything else on them is unchanged and still text.`;
      if (pictures.length) r.text += `\nPage(s) now image-only (run ocr if they must stay searchable): ${pictures.slice(0, 20).map((x) => `${x.page} (${x.why})`).join('; ')}${pictures.length > 20 ? `; and ${pictures.length - 20} more` : ''}.`;
      if (a.metadata !== false && areas.length) r.text += ' Document metadata cleared.';
      r.text += elsewhereNote(other, 'Cleared beside the text') + notFound + skipped;
      if (byText && a.elsewhere === false) r.text += '\nComments, form fields, bookmarks and links were not looked at (elsewhere=false).';
      else if (byText && a.pages) r.text += '\nOnly the given pages were redacted; bookmarks were not looked at.';
      if (!byText) r.text += ' Comments elsewhere, bookmarks and attachments are not touched.';
      r.data = { ...(r.data as object), elsewhere: other.found, missed, unseen: blind };
      if (warnings.length) r.warnings = [...(r.warnings ?? []), ...warnings];
      return r;
    },
  }),
  tool({
    name: 'encrypt_pdf', title: 'Password-protect', category: 'security',
    description: 'Encrypt the open document with AES-256. userPassword is needed to open; ownerPassword controls permissions (printing, copying, editing...). Takes effect on save.',
    input: z.object({ doc, userPassword: z.string().optional(), ownerPassword: z.string().optional(), permissions: z.object({ printing: z.union([z.boolean(), z.enum(['lowResolution', 'highResolution'])]).optional(), modifying: z.boolean().optional(), copying: z.boolean().optional(), annotating: z.boolean().optional(), fillingForms: z.boolean().optional(), contentAccessibility: z.boolean().optional(), documentAssembly: z.boolean().optional() }).optional() }),
    annotations: { destructive: true },
    async run(a, ctx) {
      // keep the working copy editable; store protection by producing an encrypted save target
      const d = ctx.ws.get(a.doc);
      const enc = await document.encrypt(d.bytes, a);
      const name = `${baseName(d.name)} (protected).pdf`;
      const nd = await ctx.ws.add(enc, name, { activate: false, origin: ctx.origin });
      return { text: `Created encrypted copy ${describeDoc(ctx, nd)}. Save it with save_pdf doc="${nd.id}". (Editing tools cannot open it without the password.)`, data: ctx.ws.summary(nd) };
    },
  }),
  tool({
    name: 'decrypt_pdf', title: 'Remove password', category: 'security',
    description: 'Remove encryption using the password. An open restricted document is unlocked in place with its owner password; a PDF file on disk (path) or base64 opens as an unlocked copy.',
    input: z.object({ doc, ...fileOrData('PDF'), password: z.string(), name: z.string().optional() }),
    async run(a, ctx) {
      if (!a.path && !a.base64) {
        const d = ctx.ws.get(a.doc);
        if (d.protection && !await document.isEncrypted(d.bytes)) {
          if (d.protection.password !== undefined && a.password !== d.protection.password) throw new PdfToolError('Wrong password for this encrypted PDF');
          d.protection = undefined;
          d.dirty = true;
          return { text: `Unlocked ${describeDoc(ctx, d)}. Saving it writes a file without a password.`, data: ctx.ws.summary(d) };
        }
        if (!await document.isEncrypted(d.bytes)) throw new PdfToolError(`"${d.name}" is not protected: nothing to unlock`);
        await ctx.ws.commit(d, await document.decrypt(d.bytes, a.password), 'unlock', ctx.origin, { unlock: true });
        return { text: `Unlocked ${describeDoc(ctx, d)}. Saving it writes a file without protection; save_pdf with ownerPassword protects it again.`, data: ctx.ws.summary(d) };
      }
      const bytes = await document.decrypt(await readInput(ctx, a, 'PDF'), a.password);
      const d = await ctx.ws.add(bytes, a.name ?? (a.path ? `${baseName(ctx.files!.basename(a.path))} (unlocked).pdf` : 'unlocked.pdf'), { origin: ctx.origin });
      return { text: `Unlocked → ${describeDoc(ctx, d)}`, data: ctx.ws.summary(d) };
    },
  }),
  tool({
    name: 'show_javascript', title: 'Show JavaScript', category: 'security',
    description: 'List every script in the document with where and when it runs: named document scripts, open action, document/page/annotation/field actions (keystroke, format, validate, calculate), plus other risky actions (Launch, SubmitForm, ImportData). Read only: nothing is run or changed. Remove them with sanitize.',
    input: z.object({ doc, maxChars: z.number().int().min(0).max(100000).optional().describe('Longest source shown per script (default 2000; 0 = locations only)') }),
    annotations: { readOnly: true, idempotent: true },
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const found = await scripts.findScripts(d.bytes);
      const max = a.maxChars ?? 2000;
      if (!found.length) return { text: `${d.name}: no JavaScript or other risky actions.`, data: { scripts: [] } };
      const body = found.map((f, i) => {
        const src = max === 0 ? '' : f.source.length > max ? `${f.source.slice(0, max)}\n… (${f.source.length - max} more characters)` : f.source;
        return `${i + 1}. ${f.type} — ${f.location} — ${f.trigger}${src ? `\n${src.split('\n').map((l) => `   ${l}`).join('\n')}` : ''}`;
      }).join('\n');
      const js = found.filter((f) => f.type === 'JavaScript').length;
      return { text: `${d.name}: ${js} script(s)${found.length > js ? `, ${found.length - js} other risky action(s)` : ''}\n${body}\nTo remove them: sanitize (javascript: true).`, data: { scripts: found } };
    },
  }),
  tool({
    name: 'sanitize', title: 'Sanitize', category: 'security',
    description: 'Remove hidden data before sharing: metadata & XMP (the document\'s and every object\'s, all Info entries, page thumbnails, private application data), JavaScript and auto-actions (everything show_javascript lists, also in bookmarks, form fields, calculation order, XFA and 3D), embedded files; optionally comments and links. dryRun=true first reports what the document holds and what would go.',
    input: z.object({ doc, metadata: z.boolean().optional(), javascript: z.boolean().optional(), attachments: z.boolean().optional(), comments: z.boolean().optional(), links: z.boolean().optional(), dryRun: z.boolean().optional().describe('Only report what is in the document and what these settings would remove') }),
    annotations: { destructive: true },
    async run(a, ctx) {
      if (a.dryRun) {
        const bytes = ctx.ws.get(a.doc).bytes;
        const tally = (l: string[]) => { const m = new Map<string, number>(); for (const x of l) m.set(x, (m.get(x) ?? 0) + 1); return [...m].map(([k, n]) => (n > 1 ? `${k} ×${n}` : k)); };
        const all = tally((await document.sanitize(bytes, { metadata: true, javascript: true, attachments: true, comments: true, links: true })).removed);
        const would = tally((await document.sanitize(bytes, a)).removed);
        const stay = all.filter((x) => !would.includes(x));
        return { text: all.length ? `Hidden data found (nothing changed):\n  would be removed: ${would.join(', ') || 'nothing'}${stay.length ? `\n  would stay with these settings: ${stay.join(', ')}` : ''}` : 'No hidden data found: no metadata, scripts, actions, attachments, comments or links.', data: { found: all, wouldRemove: would, wouldStay: stay } };
      }
      let removed: string[] = [];
      const r = await change(ctx, a.doc, 'sanitize', async (b) => { const x = await document.sanitize(b, a); removed = x.removed; return x.bytes; });
      r.text += `\nRemoved: ${removed.join(', ') || 'nothing found'}`;
      const left = (await document.getInfo(ctx.ws.get(a.doc).bytes));
      const stay = [!a.comments && left.annotationCount > left.fieldCount && 'comments and links (comments=true / links=true)', left.fieldCount && 'form fields with their values', left.outlineCount && 'bookmarks'].filter(Boolean);
      if (stay.length) r.text += `\n⚠ Still in the document: ${stay.join(', ')}. To remove a name or number everywhere use redact.`;
      r.data = { ...(r.data as object), removed };
      return r;
    },
  }),

  /* -------------------------------------------------------------- optimise / convert */
  tool({
    name: 'adjust_colors', title: 'Grayscale / invert / brightness / contrast', category: 'convert', needsEngine: true,
    description: 'Change how pages look: grayscale (e.g. for black-and-white printing), invert (dark pages, negatives), brightness and contrast (-1…1, e.g. 0.2). method "vector" (default when possible) keeps text selectable and vectors sharp by blending a full-page layer over the page (comments and form fields are not changed; flatten first to include them); method "raster" redraws the pages as images with the change applied to every pixel (needed for contrast; text becomes part of the picture, run ocr afterwards to search it).',
    input: z.object({ doc, pages: pagesSel(), grayscale: z.boolean().optional(), invert: z.boolean().optional(), brightness: z.number().min(-1).max(1).optional(), contrast: z.number().min(-1).max(1).optional(), method: z.enum(['auto', 'vector', 'raster']).optional(), dpi: z.number().min(72).max(400).optional() }),
    async run(a, ctx) {
      const adj = { grayscale: a.grayscale, invert: a.invert, brightness: a.brightness, contrast: a.contrast };
      if (!a.grayscale && !a.invert && !a.brightness && !a.contrast) throw new PdfToolError('Nothing to change', { next: 'set grayscale, invert, brightness or contrast' });
      const raster = a.method === 'raster' || ((a.method ?? 'auto') === 'auto' && !!a.contrast);
      const what = [a.grayscale && 'grayscale', a.invert && 'invert', a.brightness && `brightness ${a.brightness}`, a.contrast && `contrast ${a.contrast}`].filter(Boolean).join(', ');
      let done: number[] = [];
      const r = await change(ctx, a.doc, `${what}${raster ? ' (as images)' : ''}`, async (b) => {
        const x = raster ? await eng.adjustColorsRaster(ctx.engine, b, a.pages, adj, a.dpi ?? 150) : await colors.adjustColorsVector(b, a.pages, adj);
        done = x.pages;
        return x.bytes;
      });
      r.text += `\n${done.length} page(s) changed${raster ? ' — now images: text is no longer selectable (run ocr to restore search)' : '; text and vectors kept'}`;
      return r;
    },
  }),
  tool({
    name: 'split_scanned_photos', title: 'Split scanned photos', category: 'convert', needsEngine: true,
    description: 'Several photos scanned together on one page (on the plain scanner background): find each one, cut it out and straighten it (tilts up to 20°). output "pdf" (default) creates a NEW document with one photo per page; "images" writes JPEG files. minSize = smallest photo as a share of the page (default 0.02); tolerance = how different from the background a pixel must be (default 28; raise it for noisy scans, lower it for pale photos).',
    input: z.object({ doc, pages: pagesSel(), output: z.enum(['pdf', 'images']).optional(), dpi: z.number().min(72).max(600).optional(), minSize: z.number().min(0.001).max(0.9).optional(), tolerance: z.number().min(5).max(120).optional(), outputDir: z.string().optional(), name: z.string().optional() }),
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const e = needEngine(ctx);
      if (!e.encodePixels) throw new PdfToolError('This host cannot encode images');
      const dpi = a.dpi ?? 200;
      const photos = await scan.findPhotos(e, d.bytes, { pages: a.pages, dpi, minSize: a.minSize, tolerance: a.tolerance });
      if (!photos.length) return { text: 'No separate photos found (is the background plain? try a lower tolerance or minSize).', data: { photos: [] } };
      const list = photos.map((p) => `p${p.page} #${p.index}: ${p.width}×${p.height} px, straightened ${p.angle > 0 ? '+' : ''}${p.angle}°`).join('\n');
      const meta = photos.map(({ pixels: _p, ...rest }) => rest);
      if (a.output === 'images') {
        const f = needFiles(ctx);
        const files: string[] = [];
        for (const p of photos) {
          const name = `${baseName(d.name)}-foto-p${p.page}-${p.index}.jpg`;
          files.push(await f.write(a.outputDir ? `${a.outputDir.replace(/[\\/]$/, '')}/${name}` : name, await e.encodePixels(p.pixels, 'image/jpeg')));
        }
        return { text: `${photos.length} photo(s):\n${list}\nWrote:\n${files.join('\n')}`, data: { photos: meta, files } };
      }
      const { PDFDocument } = await import('@cantoo/pdf-lib');
      const out = await PDFDocument.create();
      for (const p of photos) {
        const img = await out.embedJpg(await e.encodePixels(p.pixels, 'image/jpeg'));
        const w = (p.width * 72) / dpi, h = (p.height * 72) / dpi;
        out.addPage([w, h]).drawImage(img, { x: 0, y: 0, width: w, height: h });
      }
      const nd = await ctx.ws.add(await out.save(), a.name ?? `${baseName(d.name)} fotograflar.pdf`, { origin: ctx.origin });
      return { text: `Created ${describeDoc(ctx, nd)} — ${photos.length} photo(s):\n${list}`, data: { ...ctx.ws.summary(nd), photos: meta } };
    },
  }),
  tool({
    name: 'fix_text_encoding', title: 'Fix garbled text', category: 'convert', needsEngine: true,
    description: 'Make text that copies, searches or extracts as garbage read correctly, when the page itself looks right. Some fonts do not say which character each code is (no ToUnicode map, meaningless glyph names, custom code layouts; typical of mainframe bank statements in IBM EBCDIC): copying "TALIMAT" gives "ãÁÓÉÔÁã". Others write glyph numbers in place of characters (composite fonts with Identity encoding and no map): "Natural" copies as "1DWXUDO" and digits vanish. Where the font file settles what each code is (its cmap table, or the standard order of its glyphs) the map is taken from it, with no OCR; otherwise the tool reads the pages with OCR and learns which character every code of those fonts is. It adds the missing character maps; the page looks exactly the same. Works for any code layout and language (lang: tesseract codes, default "tur+eng"). Fonts that already read correctly are left alone unless force.',
    input: z.object({ doc, lang: z.string().optional(), pages: z.number().int().min(1).max(20).optional().describe('Pages read with OCR first (default 3); up to as many more are read where unknown characters remain'), ocr: z.boolean().optional().describe('false: no OCR, only known code tables (EBCDIC); fast but cannot learn custom codes'), force: z.boolean().optional() }),
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const fix = await textenc.fixTextEncoding(ctx.engine!, d.bytes, { lang: a.lang, maxPages: a.pages ?? 3, force: a.force, ocr: a.ocr });
      if (!fix) return { text: 'Nothing to fix: the text of this document already reads correctly (or no font lacks a character map). Use force to check every such font anyway.', data: { fixed: false } };
      const r = await change(ctx, a.doc, 'Fix garbled text', async () => fix.bytes, `${fix.fonts} font(s): ${fix.known ? `${fix.known} character(s) from the fonts' own glyph tables, ` : ''}${fix.learned} character(s) read with OCR${fix.guessed ? `, ${fix.guessed} from the ${fix.layout} table` : ''}${fix.unknown ? `, ${fix.unknown} code(s) not seen on the pages read` : ''}`);
      r.text += '\nCheck with get_text or search_text.';
      r.data = { ...(r.data as object), fixed: true, fonts: fix.fonts, known: fix.known, learned: fix.learned, guessed: fix.guessed, unknown: fix.unknown, layout: fix.layout, pagesRead: fix.pagesRead };
      return r;
    },
  }),
  tool({
    name: 'repair', title: 'Repair damaged PDF', category: 'convert',
    description: 'Rescue a damaged PDF that will not open or shows errors: broken cross-reference table, truncated (half-downloaded) file, missing trailer, lost catalog or page tree. The file is scanned object by object, a new structure is written and the repaired copy is opened as a NEW document; the report says what was rebuilt, cut off or lost. Give path for a file that cannot be opened, or doc for an open one.',
    input: z.object({ path: z.string().optional().describe('File to repair (when it cannot be opened)'), doc, name: z.string().optional() }),
    async run(a, ctx) {
      let src: Uint8Array, srcName: string;
      if (a.path) { src = await needFiles(ctx).read(a.path); srcName = a.path.split(/[\\/]/).pop()!; }
      else { const d = ctx.ws.get(a.doc); src = d.bytes; srcName = d.name; }
      const { bytes, report } = await repairOps.repairPdf(src);
      // pages the viewer still cannot draw
      const broken: number[] = [];
      if (ctx.engine) for (let p = 1; p <= report.pages; p++) await ctx.engine.pageText(bytes, p).catch(() => broken.push(p));
      const d = await ctx.ws.add(bytes, a.name ?? `${baseName(srcName)} (onarildi).pdf`, { origin: ctx.origin });
      const lines = [
        `Repaired → ${describeDoc(ctx, d)}`,
        `${report.objects} object(s) recovered, ${report.pages} page(s). Rebuilt: ${report.rebuilt.join(', ')}.`,
        report.truncated.length ? `Cut off (kept as far as the file goes): object(s) ${report.truncated.slice(0, 20).join(', ')}${report.truncated.length > 20 ? ' …' : ''}` : '',
        report.dropped.length ? `Lost: object(s) ${report.dropped.slice(0, 20).join(', ')}${report.dropped.length > 20 ? ' …' : ''}` : '',
        broken.length ? `Page(s) still not readable: ${broken.join(', ')}` : '',
        ...report.notes,
        'Check the pages with render_page, then save_pdf.',
      ].filter(Boolean);
      return { text: lines.join('\n'), data: { ...ctx.ws.summary(d), report: { ...report, unreadablePages: broken } } };
    },
  }),
  tool({
    name: 'optimize', title: 'Optimize (lossless)', category: 'convert',
    description: 'Shrink the file without quality loss: compressed object streams and removal of unused objects.',
    input: z.object({ doc }),
    async run(a, ctx) {
      const before = ctx.ws.get(a.doc).bytes.byteLength;
      const r = await change(ctx, a.doc, 'optimize', (b) => document.optimize(b));
      const after = ctx.ws.get(a.doc).bytes.byteLength;
      r.text += `\n${Math.round(before / 1024)} KB → ${Math.round(after / 1024)} KB (${Math.round((1 - after / before) * 100)}% smaller)`;
      return r;
    },
  }),
  tool({
    name: 'reduce_images', title: 'Reduce file size (pictures)', category: 'convert', needsEngine: true,
    description: 'Make the file smaller by making its pictures smaller, the way "Reduce file size" works in other editors: every picture that has more pixels than it needs at the size it is shown is sampled down to maxPpi and stored as JPEG; text stays text, drawings stay drawings, the pages look the same at normal zoom. Usual values: 150 ppi for screens and e-mail (default), 96 for the smallest file, 220-300 for printing. Line art, stencils, indexed and CMYK pictures are left as they are. dryRun=true reports the saving without changing anything. For scans that are one picture per page this is the tool to use; compress_as_images is stronger but turns every page into a picture.',
    input: z.object({
      doc, maxPpi: z.number().min(36).max(1200).optional().describe('Pictures shown at more pixels per inch than this are sampled down to it (default 150)'),
      quality: z.number().min(0.2).max(0.95).optional().describe('JPEG quality, default 0.75'),
      recompress: z.boolean().optional().describe('Also store pictures that need no sampling down again as JPEG when that is smaller (default true)'),
      dryRun: z.boolean().optional(),
    }),
    annotations: { destructive: true },
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const kb = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
      const found = await reduceimages.reduceImages(ctx.engine, d.bytes, a);
      const lines = [
        ...found.changed.slice(0, 12).map((c) => `  p${c.pages.slice(0, 4).join(',')}${c.pages.length > 4 ? '…' : ''}: ${c.width}×${c.height} px at ${c.ppi} ppi → ${c.newWidth}×${c.newHeight} px, ${kb(c.before)} → ${kb(c.after)}`),
        found.changed.length > 12 ? `  … and ${found.changed.length - 12} more` : '',
        found.kept ? `Left as they are (already small enough): ${found.kept}` : '',
        found.skipped.length ? `Not touched: ${found.skipped.map((s) => `${s.count} × ${s.reason}`).join(', ')}` : '',
      ].filter(Boolean).join('\n');
      const data = { before: found.before, after: found.after, changed: found.changed, kept: found.kept, skipped: found.skipped };
      if (!found.changed.length) return { text: `No picture would get smaller at ${a.maxPpi ?? 150} ppi: nothing changed.${lines ? `\n${lines}` : ''}`, data };
      if (a.dryRun) return { text: `${found.changed.length} picture(s) would get smaller, about ${kb(found.before)} → ${kb(found.after)} (nothing changed):\n${lines}`, data };
      // a file that did not get smaller is not worth the loss
      if (found.after >= found.before) return { text: `The file would not get smaller (${kb(found.before)} → ${kb(found.after)}): nothing changed.`, data };
      const r = await change(ctx, a.doc, `reduced ${found.changed.length} picture(s) to ${a.maxPpi ?? 150} ppi`, async () => found.bytes);
      r.text += `\n${kb(found.before)} → ${kb(found.after)} (${Math.round((1 - found.after / found.before) * 100)}% smaller)\n${lines}`;
      r.data = { ...(r.data as object), ...data };
      return r;
    },
  }),
  tool({
    name: 'compress_as_images', title: 'Compress (rasterize)', category: 'convert', needsEngine: true,
    description: 'Strong compression for scanned/image-heavy PDFs: re-encode pages as JPEG at the given dpi. Removes text layer and vectors (lossy).',
    input: z.object({ doc, pages: pagesSel(), dpi: z.number().min(50).max(300).optional().describe('Default 150'), quality: z.number().min(0.2).max(0.95).optional().describe('JPEG quality, default 0.75') }),
    annotations: { destructive: true },
    async run(a, ctx) {
      const before = ctx.ws.get(a.doc).bytes.byteLength;
      const r = await change(ctx, a.doc, `rasterize pages ${a.pages ?? 'all'} @${a.dpi ?? 150}dpi`, (b) => eng.rasterize(ctx.engine, b, a.pages, a.dpi, a.quality));
      const after = ctx.ws.get(a.doc).bytes.byteLength;
      r.text += `\n${Math.round(before / 1024)} KB → ${Math.round(after / 1024)} KB`;
      return r;
    },
  }),
  tool({
    name: 'ocr', title: 'OCR (text recognition)', category: 'convert', needsEngine: true,
    description: 'Recognise text on scanned/image pages. mode "searchable" (default) adds an invisible, selectable & searchable text layer and leaves the page looking exactly as scanned (best for official documents, signatures, stamps). mode "editable" replaces each recognised word in the image with real, visible text that can be edited like any other text (the look changes: the bundled font nearest to the scanned letters replaces them — sans-serif, serif or monospaced, bold and italic where the page is — and recognition mistakes become visible; check the result). lang: tesseract codes joined by "+", default "tur+eng"; for another alphabet give its code (ara, rus, ell, heb …): a page that cannot be read in the languages asked for is left as it is and reported. Arabic, Hebrew, Chinese and the like become searchable and keep their picture, also in mode "editable". Pages that already have text are skipped unless force.',
    input: z.object({ doc, pages: pagesSel(), mode: z.enum(['searchable', 'editable']).optional().describe('searchable (default): invisible text layer, page unchanged · editable: words become real visible text'), lang: z.string().optional(), dpi: z.number().min(150).max(400).optional(), force: z.boolean().optional() }),
    annotations: { openWorld: true },
    async run(a, ctx) {
      let report: { page: number; words: number; skipped?: string; asImage?: number; face?: { family: string; bold: number; italic: number; lines: number } }[] = [];
      const r = await change(ctx, a.doc, `OCR${a.mode === 'editable' ? ' → editable text' : ''} (${a.lang ?? 'tur+eng'})`, async (b) => { const x = await eng.ocr(ctx.engine, ctx.fonts, b, a); report = x.pages; return report.every((p) => p.skipped) ? b : x.bytes; });
      r.text += '\n' + report.map((p) => `p${p.page}: ${p.skipped ?? `${p.words} words${p.asImage ? ` (${p.asImage} more left as they are in the image: read with too little confidence, not text, or in an alphabet the bundled fonts do not have; they can still be searched)` : ''}${p.face ? `, drawn in ${p.face.family === 'mono' ? 'a monospaced' : p.face.family === 'serif' ? 'a serif' : 'a sans-serif'} face${p.face.bold || p.face.italic ? ` (${[p.face.bold && `${p.face.bold} bold`, p.face.italic && `${p.face.italic} italic`].filter(Boolean).join(', ')} of ${p.face.lines} lines)` : ''}` : ''}`}`).join('\n');
      r.data = { ...(r.data as object), pages: report };
      return r;
    },
  }),
  tool({
    name: 'export_images', title: 'Export pages as images', category: 'convert', needsFiles: true, needsEngine: true, when: { multipage: { format: ['tiff'] } },
    description: 'Save pages as image files (thumbnails, slides, social posts, archiving): PNG, JPEG, WEBP or TIFF. TIFF writes ONE multi-page file unless multipage=false.',
    input: z.object({ doc, pages: pagesSel(), dpi: z.number().min(30).max(600).optional(), format: z.enum(['png', 'jpeg', 'webp', 'tiff']).optional(), multipage: z.boolean().optional().describe('TIFF only: all pages in one file (default true)'), outputDir: z.string().optional().describe('Default: working folder') }),
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const e = needEngine(ctx);
      const f = needFiles(ctx);
      const { parsePages } = await import('./util.js');
      const fmt = a.format ?? 'png';
      const dpi = a.dpi ?? 150;
      const dir = (name: string) => (a.outputDir ? `${a.outputDir.replace(/[\\/]$/, '')}/${name}` : name);
      const ext = { png: 'png', jpeg: 'jpg', webp: 'webp', tiff: 'tif' }[fmt];
      const out: string[] = [];
      const idx = parsePages(a.pages, d.pageCount);
      if (fmt === 'png' || fmt === 'jpeg') {
        for (const i of idx) {
          const r = await e.renderPage(d.bytes, i + 1, { dpi, format: fmt, maxPixels: 12000 });
          out.push(await f.write(dir(`${baseName(d.name)}-p${String(i + 1).padStart(3, '0')}.${ext}`), r.data));
        }
      } else {
        if (!e.renderPixels || !e.encodePixels) throw new PdfToolError('This host cannot write WEBP/TIFF images');
        const tiffPages: { width: number; height: number; data: Uint8ClampedArray; dpi: number }[] = [];
        for (const i of idx) {
          const px = await e.renderPixels(d.bytes, i + 1, { dpi, maxPixels: 12000 });
          const name = dir(`${baseName(d.name)}-p${String(i + 1).padStart(3, '0')}.${ext}`);
          if (fmt === 'webp') out.push(await f.write(name, await e.encodePixels(px, 'image/webp')));
          else if (a.multipage === false) out.push(await f.write(name, codec.encodeTiff([{ ...px, dpi: dpi * (px.width / (px.pageWidth * dpi / 72)) }])));
          else tiffPages.push({ ...px, dpi: dpi * (px.width / (px.pageWidth * dpi / 72)) });
        }
        if (tiffPages.length) out.push(await f.write(dir(`${baseName(d.name)}.tif`), codec.encodeTiff(tiffPages)));
      }
      return { text: `Wrote ${out.length} image file(s):\n${out.join('\n')}`, data: { files: out } };
    },
  }),
  tool({
    name: 'export_text', title: 'Export text file', category: 'convert', needsFiles: true, needsEngine: true, output: { param: 'path', ext: 'txt' },
    description: 'Write the document text to a .txt or .md file.',
    input: z.object({ overwrite: replaceArg, doc, path: z.string().optional(), pages: pagesSel() }),
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const res = await eng.extractText(ctx.engine, d.bytes, a.pages);
      const md = (a.path ?? '').endsWith('.md');
      const body = res.map((p) => (md ? `## Page ${p.page}\n\n${p.text}` : p.text)).join(md ? '\n\n' : '\n\f\n');
      const p = await needFiles(ctx).write(a.path ? withExtension(a.path, 'txt') : `${baseName(d.name)}.txt`, new TextEncoder().encode(body));
      return { text: `Wrote ${body.length} characters → ${p}`, data: { path: p } };
    },
  }),

  /* -------------------------------------------------------------- 3D */
  tool({
    name: 'add_3d_model', title: 'Embed 3D model', category: 'model3d',
    description: `Embed a 3D model (STL, OBJ, glTF, GLB, PLY or U3D) in an area of a page as a real PDF 3D annotation: the model is converted to U3D so Adobe Acrobat/Reader shows it interactively (rotate, zoom, model tree), and the UstaPDF editor shows it too. The original file is kept inside the PDF unchanged (extract_3d_model). Other readers show a poster rendered from the model. Default area: centred, 60% of the page width. ${COORDS}`,
    input: z.object({
      doc, page: pageNum, ...fileOrData('Model'), name: z.string().optional().describe('File name incl. extension (needed with base64)'),
      x: z.number().optional(), y: z.number().optional(), width: z.number().optional(), height: z.number().optional(),
      posterPath: z.string().optional().describe('PNG/JPEG shown by readers without 3D (default: rendered from the model)'), description: z.string().optional(),
      yaw: z.number().optional().describe('Initial view: degrees around the vertical axis (default 35)'), pitch: z.number().optional().describe('Degrees above the horizon (default 25)'), zoom: z.number().positive().optional(),
      background: z.string().optional().describe('Background colour of the 3D view, #rrggbb'),
      lighting: z.enum(['headlamp', 'cad', 'day', 'night', 'hard', 'primary', 'white', 'blue', 'red', 'cube', 'none', 'artwork']).optional().describe('Acrobat lighting scheme (default headlamp)'),
      mode: z.enum(['native', 'attachment']).optional().describe('native (default) = PDF 3D annotation for Acrobat; attachment = model file attachment shown only by UstaPDF'),
    }),
    async run(a, ctx) {
      const model = await readInput(ctx, a, 'model');
      const name = a.name ?? (a.path ? ctx.files!.basename(a.path) : 'model.glb');
      const stats = m3d.analyzeModel(model, name);
      const d = ctx.ws.get(a.doc);
      const info = await document.getInfo(d.bytes);
      const pg = info.pages[a.page - 1];
      if (!pg) throw new PdfToolError(`Page ${a.page} is out of range`);
      const width = a.width ?? pg.width * 0.6;
      const height = a.height ?? width * 0.75;
      const poster = a.posterPath ? await needFiles(ctx).read(a.posterPath) : undefined;
      let res: Awaited<ReturnType<typeof m3d.add3dModelEx>> | undefined;
      const r = await change(ctx, a.doc, `embed 3D model ${name} on p${a.page}`, async (b) => {
        res = await m3d.add3dModelEx(b, {
          model, name, page: a.page, x: a.x ?? (pg.width - width) / 2, y: a.y ?? (pg.height - height) / 2, width, height, poster, description: a.description,
          camera: { yaw: a.yaw, pitch: a.pitch, zoom: a.zoom }, background: a.background, lighting: a.lighting, mode: a.mode,
        });
        return res.bytes;
      });
      r.text += `\nModel: ${stats.format.toUpperCase()}${stats.triangles ? `, ${stats.triangles.toLocaleString()} triangles` : ''}${stats.bbox ? `, size ${stats.bbox.size.join(' × ')}` : ''}${stats.note ? ` (${stats.note})` : ''}`;
      r.text += res?.mode === 'native' ? '\nStored as a PDF 3D annotation (U3D): interactive in Adobe Acrobat/Reader and in UstaPDF.' : '\nStored as a file attachment: interactive in UstaPDF; other readers show the poster.';
      if (res?.notes.length) r.text += `\nNotes: ${res.notes.join('; ')}`;
      return r;
    },
  }),
  tool({
    name: 'list_3d_models', title: '3D models', category: 'model3d',
    description: 'List 3D models in the document: UstaPDF models, model files attached to pages, and PDF 3D (U3D/PRC) annotations made by other tools, with format, triangle count, bounding box and saved views. acrobat=true means Acrobat/Reader shows the model interactively.',
    input: z.object({ doc, pages: pagesSel() }),
    annotations: { readOnly: true },
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const rows = await m3d.describe3dModels(d.bytes, a.pages);
      return {
        text: rows.length ? rows.map((m) => `p${m.page} #${m.index} ${m.name} (${m.format.toUpperCase()}, ${m.kind}${m.acrobat ? ', PDF 3D' : ''}, ${Math.round(m.size / 1024)} KB)${m.stats?.triangles ? ` ${m.stats.triangles} triangles` : ''}${m.stats?.bbox ? ` size ${m.stats.bbox.size.join('×')}` : ''}${m.views ? ` views: ${m.views.slice(0, 20).map((v) => v.slice(0, 60)).join(', ')}${m.views.length > 20 ? ', …' : ''} (opens with ${m.openView?.slice(0, 60)})` : ''} @[${m.rect.x},${m.rect.y},${m.rect.width}x${m.rect.height}]`).join('\n') : 'No 3D models.',
        data: { models: rows },
      };
    },
  }),
  tool({
    name: 'extract_3d_model', title: 'Extract 3D model', category: 'model3d', needsFiles: true, output: { param: 'path' },
    description: 'Save a 3D model from the PDF to a file: the original file (STL/OBJ/GLB/...) for UstaPDF models, the U3D/PRC stream for PDF 3D made elsewhere. stream=true saves the U3D/PRC stream Acrobat reads.',
    input: z.object({ overwrite: replaceArg, doc, page: pageNum, index: z.number().int().optional().describe('From list_3d_models; default: first model on the page'), path: z.string().optional(), stream: z.boolean().optional().describe('Save the PDF 3D (U3D/PRC) stream instead of the original file') }),
    async run(a, ctx) {
      const m = await m3d.get3dModel(ctx.ws.get(a.doc).bytes, a.page, a.index, { stream: a.stream });
      const p = await needFiles(ctx).write(a.path ?? embeddedName(m.info.name, 'model'), m.bytes);
      return { text: `Wrote ${m.info.name} → ${p} (${Math.round(m.bytes.byteLength / 1024)} KB)`, data: { path: p, ...m.info } };
    },
  }),

  /* -------------------------------------------------------------- structure & export */
  tool({
    name: 'extract_tables', title: 'Extract tables', category: 'inspect', needsEngine: true, output: { param: 'path', ext: 'xlsx' },
    description: 'Detect tables in the text of pages (aligned columns) and return them as rows of cells. Optionally save them as .xlsx (one sheet per table; ten tables or more also get a first sheet that lists them with links), .csv or .md. Works on digital PDFs; for scans run ocr first.',
    input: z.object({ overwrite: replaceArg, doc, pages: pagesSel(), path: z.string().optional().describe('Save to .xlsx / .csv / .md / .json (optional)'), maxRows: z.number().int().min(1).optional().describe('Rows shown per table in the reply (default 40)') }),
    annotations: { readOnly: true },
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const tables = await structure.extractTables(ctx.engine, d.bytes, a.pages);
      let saved = '';
      const xr: { asText?: string[] } = {};
      if (a.path) {
        const ext = a.path.toLowerCase().split('.').pop();
        const out = ext === 'xlsx' ? structure.toXlsx(structure.tableSheets(tables), xr)
          : new TextEncoder().encode(ext === 'csv' ? tables.map((t) => structure.toCsv(t.rows.map((r) => r.map((c) => c.replace(/\n/g, ' '))))).join('\r\n') : ext === 'json' ? JSON.stringify(tables.map(({ lineIndexes, bands, ...t }) => t), null, 1) : tables.map((t) => `<!-- page ${t.page} -->\n${structure.tableMarkdown(t.rows)}`).join('\n\n'));
        saved = `\nSaved → ${await needFiles(ctx).write(a.path, out)}`;
        if (xr.asText?.length) saved += `\n${unsureNumbers(xr.asText)}`;
      }
      const max = a.maxRows ?? 40;
      return {
        text: tables.length ? `${tables.length} table(s):${saved}\n\n` + tables.map((t, i) => `Table ${i + 1} · page ${t.page} · ${t.rows.length}×${t.columns} @[${t.rect.x},${t.rect.y},${t.rect.width}x${t.rect.height}]\n${structure.tableMarkdown(t.rows.slice(0, max))}${t.rows.length > max ? `\n… ${t.rows.length - max} more rows` : ''}`).join('\n\n') : `No tables found.${unseenNote(await unseen(ctx, d.bytes, a.pages), 'read', 'short')}`,
        data: { tables: tables.map(({ lineIndexes, bands, ...t }) => t) },
      };
    },
  }),
  tool({
    name: 'export_document', title: 'Convert PDF to Word / Excel / PowerPoint / Markdown / HTML', category: 'convert', needsEngine: true, when: { lines: { format: ['docx'] }, slides: { format: ['pptx'] }, dpi: { format: ['pptx'] }, maxChars: { format: ['md', 'html'] } }, output: { param: 'path', extFrom: 'format' },
    description: 'Convert the PDF to an editable format, rebuilding headings, paragraphs, lists and tables: docx (Word: with the fonts, colours, pictures, tables and margins of the pages; lines=flow (default) sets the text so that Word ends its lines where the page does and stays easy to edit, lines=exact writes every line end, which looks most like the page but is awkward to add text to; formulas on lines of their own become Word equations when they can be read with certainty, otherwise and with lines=exact pictures; charts and drawings are kept as one picture with their lettering), xlsx (Excel: every table becomes a sheet), md (Markdown), html. Without a path, md/html are returned as text; xlsx, md and html carry no images or layout. pptx (PowerPoint): one slide per page that looks like the page; with slides=editable (default) the text is editable text boxes on top of a picture of the page without its text, with slides=image each slide is only the page picture.',
    input: z.object({ overwrite: replaceArg, doc, format: z.enum(['docx', 'xlsx', 'pptx', 'md', 'html']), path: z.string().optional(), pages: pagesSel(), maxChars: z.number().int().optional().describe('Text returned when no path (default 60000)'), lines: z.enum(['flow', 'exact']).optional().describe('docx: flow (default, easy to edit) or exact (every line ends as on the page)'), slides: z.enum(['editable', 'image']).optional().describe('pptx: editable (default) or image'), dpi: z.number().int().min(72).max(300).optional().describe('pptx: picture resolution (default 150)') }),
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const base = baseName(d.name);
      if (a.path) a.path = withExtension(a.path, a.format);
      if (a.format === 'pptx') {
        const info = await document.getInfo(d.bytes);
        const r = await pptx.pdfToPptx(ctx.engine, d.bytes, { pages: a.pages, mode: a.slides, dpi: a.dpi, title: info.metadata.title ?? base });
        const p = await needFiles(ctx).write(a.path ?? `${base}.pptx`, r.pptx);
        const quality: ConversionQuality = a.slides === 'image'
          ? { engine: 'built-in converter', looks: 'kept', text: 'not kept', editing: 'not kept', lost: ['text'] }
          : { engine: 'built-in converter', looks: 'kept', text: 'kept', editing: 'partly', lost: ['vectors', 'fonts'] };
        withMeasure(quality, await pdfPages(ctx, d.bytes, a.pages), measure.textOfFile('pptx', r.pptx));
        return { text: `Wrote PowerPoint: ${r.slides} slide(s), ${r.textBoxes} editable text box(es) → ${p}\n${qualityText(quality)}${r.notes.length ? `\nNotes: ${r.notes.join('; ')}` : ''}`, data: { path: p, slides: r.slides, textBoxes: r.textBoxes, quality, warnings: r.notes } };
      }
      if (a.format === 'xlsx') {
        const tables = await structure.extractTables(ctx.engine, d.bytes, a.pages);
        const sheets: structure.XlsxSheet[] = tables.length ? structure.tableSheets(tables)
          : [{ name: 'Text', rows: (await eng.extractText(ctx.engine, d.bytes, a.pages)).flatMap((p) => p.text.split('\n').map((l) => [l])) }];
        const xr: { asText?: string[] } = {};
        const xlsx = structure.toXlsx(sheets, xr);
        const p = await needFiles(ctx).write(a.path ?? `${base}.xlsx`, xlsx);
        const quality: ConversionQuality = { engine: 'built-in converter', looks: 'not kept', text: tables.length ? 'kept' : 'partly', editing: 'kept', lost: tables.length ? ['outsideTables', 'images'] : ['layout', 'images'] };
        withMeasure(quality, tables.length ? await pdfText(ctx, d.bytes, a.pages) : await pdfPages(ctx, d.bytes, a.pages), measure.textOfFile('xlsx', xlsx), tables.length ? { found: tables.length, written: office.xlsxSheets(xlsx).length - (sheets.length - tables.length) } : undefined);
        return { text: `Wrote ${sheets.length} sheet(s)${sheets.length > tables.length && tables.length ? ' (the first lists the tables)' : ''} → ${p}${tables.length ? '' : ' (no tables found: text lines were exported)'}\n${qualityText(quality)}${xr.asText?.length ? `\n${unsureNumbers(xr.asText)}` : ''}`, data: { path: p, sheets: sheets.length, quality, numbersAsText: xr.asText?.length ?? 0 } };
      }
      if (a.format === 'docx') {
        const info = await document.getInfo(d.bytes);
        const r = await docx.pdfToDocx(ctx.engine, d.bytes, { pages: a.pages, title: info.metadata.title ?? base, fixed: a.lines === 'exact' });
        const quality: ConversionQuality = { engine: 'built-in converter', looks: 'partly', text: 'kept', editing: a.lines === 'exact' ? 'partly' : 'kept', lost: a.lines === 'exact' ? ['fonts', 'lineEnds'] : ['fonts', 'lineBreaks'], found: { headings: r.found.headings, paragraphs: r.found.paragraphs, listItems: r.found.listItems, tables: r.found.tables } };
        withMeasure(quality, await pdfPages(ctx, d.bytes, a.pages), measure.textOfFile('docx', r.docx), { found: r.found.tables, written: measure.tablesIn('docx', r.docx) });
        const p = await needFiles(ctx).write(a.path ?? `${base}.docx`, r.docx);
        return { text: `Wrote Word document (${r.found.headings} headings, ${r.found.paragraphs + r.found.listItems} paragraphs, ${r.found.tables} tables, ${r.found.pictures} pictures${r.found.equations ? `, ${r.found.equations} equations` : ''}) → ${p}\n${qualityText(quality)}${r.notes.length ? `\nNotes: ${r.notes.join('; ')}` : ''}`, data: { path: p, pictures: r.found.pictures, equations: r.found.equations, formulaPictures: r.found.drawnFormulas, quality, warnings: r.notes } };
      }
      const blocks = await structure.documentStructure(ctx.engine, d.bytes, a.pages);
      // rebuilt from the text: it reads and edits like a document, but does not look like the page
      const quality: ConversionQuality = { engine: 'built-in converter', looks: 'not kept', text: 'kept', editing: 'kept', lost: ['images', 'layout'] };
      const found = blocks.filter((b) => b.type === 'table').length;
      const source = await pdfPages(ctx, d.bytes, a.pages);
      quality.found = { headings: blocks.filter((b) => b.type === 'heading').length, paragraphs: blocks.filter((b) => b.type === 'paragraph' && !b.list).length, listItems: blocks.filter((b) => b.type === 'paragraph' && b.list).length, tables: found };
      const measured = (bytes: Uint8Array) => withMeasure(quality, source, measure.textOfFile(a.format, bytes), { found, written: measure.tablesIn(a.format, bytes) });
      const stats = `${blocks.filter((b) => b.type === 'heading').length} headings, ${blocks.filter((b) => b.type === 'paragraph').length} paragraphs, ${blocks.filter((b) => b.type === 'table').length} tables`;
      const textOut = a.format === 'md' ? structure.toMarkdown(blocks) : structure.toHtml(blocks, base);
      if (a.path || (!a.maxChars && textOut.length > 60000 && ctx.files)) {
        const out = new TextEncoder().encode(textOut);
        const p = await needFiles(ctx).write(a.path ?? `${base}.${a.format}`, out);
        measured(out);
        return { text: `Wrote ${a.format.toUpperCase()} (${stats}) → ${p}\n${qualityText(quality)}`, data: { path: p, quality } };
      }
      return { text: clip(textOut, a.maxChars ?? 60000), data: { format: a.format, chars: textOut.length } };
    },
  }),
  tool({
    name: 'convert_to_pdf', title: 'Office / HTML to PDF', category: 'convert',
    description: 'Convert Word (.docx), Excel (.xlsx, .csv), PowerPoint (.pptx), HTML, Markdown, text, e-mail (.eml, Outlook .msg) or EPUB to a NEW PDF. E-mails get a header block (from, to, date, subject) and their attachments embedded as PDF attachments (attachments=append adds PDF and image attachments as pages instead). When LibreOffice is installed it is used for exact layout and also handles .doc/.xls/.ppt/.odt/.rtf; otherwise the built-in converter (text, styles, lists, tables, images; no charts) is used. HTML can also be given inline.',
    input: z.object({ ...fileOrData('Source'), html: z.string().optional().describe('Inline HTML instead of a file'), name: z.string().optional().describe('Source file name incl. extension (needed with base64)'), engine: z.enum(['auto', 'builtin', 'libreoffice']).optional().describe('Default auto'), attachments: z.enum(['embed', 'append', 'none']).optional().describe('E-mail attachments: embed (default) as PDF attachments; append PDF/image attachments as pages (others are embedded); none') }),
    async run(a, ctx) {
      let bytes: Uint8Array, name: string;
      if (a.html !== undefined) { bytes = new TextEncoder().encode(a.html); name = a.name ?? 'page.html'; }
      else { bytes = await readInput(ctx, a, 'source file'); name = a.name ?? (a.path ? ctx.files!.basename(a.path) : 'document'); }
      const outName = `${name.replace(/\.[^.]+$/, '')}.pdf`;
      const ext = name.toLowerCase().split('.').pop();
      const isMsg = ext === 'msg' || (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0 && ext !== 'doc' && ext !== 'xls' && ext !== 'ppt');
      if (ext === 'eml' || isMsg || ext === 'epub') {
        // e-mail and EPUB: always the built-in converter (LibreOffice does not read them)
        const title = name.replace(/\.[^.]+$/, '');
        let pdf: Uint8Array, notes: string[], extra = '';
        if (ext === 'epub') {
          const e = mail.epubToHtml(bytes);
          ({ pdf, warnings: notes } = await office.htmlToPdf(e.html, ctx.fonts, { title: e.title, images: e.images }));
        } else {
          const m = isMsg ? mail.parseMsg(bytes) : mail.parseEml(bytes);
          const r = mail.mailToHtml(m);
          ({ pdf, warnings: notes } = await office.htmlToPdf(r.html, ctx.fonts, { title: m.subject || title }));
          const mode = a.attachments ?? 'embed';
          const appended: string[] = [], embedded: string[] = [];
          for (const att of mode === 'none' ? [] : r.attachments) {
            const attPdf = /pdf/i.test(att.mime) || /\.pdf$/i.test(att.name) || isPdf(att.data);
            const isImg = /^image\/(png|jpe?g)$/i.test(att.mime) || /\.(png|jpe?g)$/i.test(att.name);
            if (mode === 'append' && (attPdf || isImg)) {
              try {
                const more = attPdf ? att.data : await convert.imagesToPdf([att.data], { size: 'fit' });
                pdf = await pages.merge([{ bytes: pdf }, { bytes: more }]);
                appended.push(att.name);
                continue;
              } catch (e: any) { notes.push(`${att.name} could not be appended (${e?.message ?? e}); embedded instead`); }
            }
            pdf = await document.addAttachment(pdf, att.data, att.name, { mimeType: att.mime });
            embedded.push(att.name);
          }
          if (appended.length) extra += `\nAppended as pages: ${appended.join(', ')}`;
          if (embedded.length) extra += `\nEmbedded attachments: ${embedded.join(', ')}`;
        }
        const d = await ctx.ws.add(pdf, outName, { origin: ctx.origin });
        return { text: `Converted ${name} with the built-in converter → ${describeDoc(ctx, d)}${extra}${notes.length ? `\nNotes: ${[...new Set(notes)].join('; ')}` : ''}`, data: { ...ctx.ws.summary(d), via: 'built-in converter', warnings: notes } };
      }
      const kind = office.officeKind(name, bytes);
      const warnings: string[] = [];
      let pdf: Uint8Array | undefined;
      let via = 'built-in converter';
      if (a.engine !== 'builtin' && ctx.office && (a.engine === 'libreoffice' || await ctx.office.available())) {
        try { pdf = await ctx.office.convert(bytes, name); via = 'LibreOffice'; } catch (e: any) {
          if (a.engine === 'libreoffice' || !kind) throw new PdfToolError(`LibreOffice conversion failed: ${e?.message ?? e}`);
          warnings.push(`LibreOffice failed (${e?.message ?? e}); used the built-in converter`);
        }
      } else if (a.engine === 'libreoffice') throw new PdfToolError('LibreOffice is not available here', { next: 'leave engine out to use the built-in converter (docx, xlsx, pptx, html, md, txt), or install LibreOffice (USTAPDF_SOFFICE points to it)' });
      if (!pdf) {
        if (!kind) throw new PdfToolError(`Unsupported file type "${name}" for the built-in converter (supported: docx, xlsx, csv, pptx, html, md, txt; others need LibreOffice)`);
        const title = name.replace(/\.[^.]+$/, '');
        const dec = () => new TextDecoder().decode(bytes);
        const r = kind === 'docx' ? await office.docxToPdf(bytes, ctx.fonts, title)
          : kind === 'xlsx' ? await office.sheetsToPdf(office.xlsxSheets(bytes), ctx.fonts, title)
          : kind === 'csv' ? await office.sheetsToPdf([{ name: '', rows: office.parseCsv(dec()) }], ctx.fonts, title)
          : kind === 'pptx' ? await office.pptxToPdf(bytes, ctx.fonts, title)
          : kind === 'html' ? await office.htmlToPdf(dec(), ctx.fonts, { title })
          : { pdf: await convert.textToPdf(ctx.fonts, dec(), { title }), warnings: [] };
        pdf = r.pdf;
        warnings.push(...r.warnings);
      }
      const d = await ctx.ws.add(pdf, a.name ? outName : outName, { origin: ctx.origin });
      const notes = [...new Set(warnings)];
      // LibreOffice lays the pages out as Office does; the built-in converter rebuilds them and says what it left out
      const quality: ConversionQuality = via === 'LibreOffice'
        ? { engine: via, looks: 'kept', text: 'kept', editing: 'kept', lost: [] }
        : { engine: via, looks: kind === 'html' || kind === 'csv' || !kind ? 'kept' : 'partly', text: 'kept', editing: 'kept', lost: kind === 'docx' || kind === 'xlsx' || kind === 'pptx' ? ['officeLayout'] : [] };
      // the source's words, looked for in the PDF that came out (kinds the built-in reader knows; others stay unmeasured)
      withMeasure(quality, measure.textOfFile(kind, bytes), kind && ctx.engine ? await pdfText(ctx, pdf).catch(() => undefined) : undefined);
      const hint = via === 'LibreOffice' || !quality.lost.length ? '' : ctx.office ? ' LibreOffice was not found: with it the pages come out as Office lays them out.' : '';
      return { text: `Converted ${name} with the ${via} → ${describeDoc(ctx, d)}\n${qualityText(quality)}${hint}${notes.length ? `\nNotes: ${notes.join('; ')}` : ''}`, data: { ...ctx.ws.summary(d), via, warnings: notes, quality } };
    },
  }),

  /* -------------------------------------------------------------- text editing & visual compare */
  tool({
    name: 'replace_text', title: 'Replace text (edit in place)', category: 'content', needsEngine: true,
    description: 'Change existing text in the page: every match of find is covered with its own background colour and the replacement is drawn at the same baseline in a matching font (Helvetica/Times/Courier/Noto family, bold/italic), size and colour, and the rest of the line moves to follow it (condensed slightly if it would leave its column). secure=true really removes the old text (the affected pages become images with the new text on top). Fix typos, update dates/amounts/names. preview=true reports how each match would be changed without changing anything. Regex replacement supports $1 groups.',
    input: z.object({ doc, find: z.string(), replace: z.string(), pages: pagesSel(), regex: z.boolean().optional(), caseSensitive: z.boolean().optional(), wholeWord: z.boolean().optional(), limit: z.number().int().min(1).max(500).optional().describe('Change only the first matches'), preview: z.boolean().optional().describe('Only show what would change and how (text changed directly or covered and rewritten, font size, what moves, what does not fit), with pictures of the changed lines; the document is not changed. Use it to let the user confirm first.'), font: z.string().optional().describe('Override the detected family'), bold: z.boolean().optional().describe('Write the new text bold (true) or not (false), whatever the old text was'), italic: z.boolean().optional().describe('Write the new text italic (true) or not (false), whatever the old text was'), align: z.enum(['left', 'center', 'right']).optional().describe('Where the new text sits in the place of the old text: left (default; the rest of the line follows), center or right (the rest of the line stays where it is)'), embedFont: z.boolean().optional().describe('Always embed the font, even when the new text is plain Latin (by default the standard Helvetica/Times/Courier are used then, which viewers substitute)'), size: z.number().optional(), color, fit: z.enum(['reflow', 'shrink', 'overflow']).optional().describe('reflow (default): the rest of the line moves to follow the new text; shrink: squeeze the new text into the old width; overflow: keep the size'), secure: z.boolean().optional(), area: rect.optional().describe('Only replace matches on this area of the page (e.g. one line from get_text_layout); the nearest first') }),
    async run(a, ctx) {
      const fonts = a.embedFont ? { ...ctx.fonts, alwaysEmbed: true } : ctx.fonts;
      const line = (m: { page: number; text: string; font: string; size: number; color: string }) => `p${m.page} "${m.text}" ${m.font} ${m.size}pt ${m.color}`;
      if (a.preview) {
        const d = ctx.ws.get(a.doc);
        const res = await textedit.replaceText(ctx.engine, fonts, d.bytes, a);
        // the changed lines as they would look, with some of the page around them
        const images: { data: Uint8Array; mimeType: string }[] = [];
        for (const m of res.matches.slice(0, 3)) {
          try {
            const img = await needEngine(ctx).renderPage(res.bytes, m.page, { dpi: 144, region: { x: Math.max(0, m.rect.x - 120), y: Math.max(0, m.rect.y - 16), width: m.rect.width + 240, height: m.rect.height + 32 } });
            images.push({ data: img.data, mimeType: img.mimeType });
          } catch { /* the report is enough */ }
        }
        return {
          text: `Preview (nothing changed): ${res.replaced} occurrence(s) would be replaced\n${res.matches.slice(0, 20).map(line).join('\n')}\n${replaceEffectsText(res.effects, !!a.secure)}\nRun again without preview to apply; undo takes it back.`,
          images, data: { preview: true, matches: res.matches, effects: res.effects },
        };
      }
      let res: Awaited<ReturnType<typeof textedit.replaceText>> | undefined;
      const r = await change(ctx, a.doc, `replace "${a.find}" → "${a.replace}"`, async (b) => { res = await textedit.replaceText(ctx.engine, fonts, b, a); return res.bytes; });
      r.text = `✓ Replaced ${res!.replaced} occurrence(s)\n` + res!.matches.slice(0, 20).map(line).join('\n') + `\n${res!.note}\n` + r.text.split('\n').slice(1).join('\n');
      return { ...r, data: { ...(r.data as object), matches: res!.matches, effects: res!.effects } };
    },
  }),
  tool({
    name: 'compare_visual', title: 'Compare visually', category: 'inspect', needsEngine: true,
    description: 'Pixel comparison of two PDFs (open documents or paths), page by page: percentage changed and the changed regions (points). overlay=true returns diff images (red = only in A / darker in A, green = added in B) for up to 4 changed pages. Complements compare_documents (text diff).',
    input: z.object({ a: z.string().describe('First document (id/name/path)'), b: z.string().describe('Second document (id/name/path)'), pages: pagesSel(), dpi: z.number().min(30).max(200).optional().describe('Default 72'), threshold: z.number().min(0).max(1).optional().describe('Colour difference ignored below this (0-1, default 0.1)'), overlay: z.boolean().optional().describe('Default true') }),
    annotations: { readOnly: true },
    async run(a, ctx) {
      const A = await pdfSource(ctx, a.a), B = await pdfSource(ctx, a.b);
      const r = await textedit.compareVisual(ctx.engine, A.bytes, B.bytes, { pages: a.pages, dpi: a.dpi, threshold: a.threshold, overlay: a.overlay !== false });
      const changed = r.pages.filter((p) => p.changedPercent > 0 || p.onlyIn || p.sizeDiffers);
      return {
        text: r.identical ? `${A.name} and ${B.name} look identical (${r.pages.length} page(s) compared).`
          : `${changed.length} of ${r.pages.length} page(s) differ:\n` + changed.map((p) => `p${p.page}: ${p.onlyIn ? `only in ${p.onlyIn.toUpperCase()}` : `${p.changedPercent}% changed${p.sizeDiffers ? ', page size differs' : ''}, ${p.regions.length} region(s) ${p.regions.slice(0, 6).map((g) => `[${g.x},${g.y},${g.width}x${g.height}]`).join(' ')}`}`).join('\n'),
        images: r.overlays.slice(0, 4).map((o) => ({ data: o.png, mimeType: 'image/png' })),
        data: { identical: r.identical, pages: r.pages },
      };
    },
  }),

  /* -------------------------------------------------------------- digital signatures */
  tool({
    name: 'create_certificate', title: 'Create signing certificate', category: 'security', needsFiles: true,
    description: 'Create a self-signed RSA-2048 signing certificate and save it as a password-protected .p12 file, for sign_pdf. Self-signed certificates prove a document was not changed, but readers show the signer as "unknown" unless they trust the certificate; for legally recognised signatures use a certificate from a trusted provider (e.g. e-imza).',
    input: z.object({ name: z.string().describe('Signer name (certificate common name)'), email: z.string().optional(), organization: z.string().optional(), country: z.string().optional().describe('2-letter code, e.g. TR'), years: z.number().min(1).max(30).optional(), password: z.string().min(4).describe('Password protecting the .p12 file'), path: z.string().optional().describe('Default: <name>.p12') }),
    async run(a, ctx) {
      const c = sign.createCertificate(a);
      const f = needFiles(ctx);
      const p = await f.write(a.path ?? `${a.name.replace(/[^\p{L}\p{N}]+/gu, '-')}.p12`, c.p12);
      return { text: `Created certificate for ${c.info.subject}, valid until ${c.info.validTo.slice(0, 10)} → ${p}\nKeep the file and password safe; use them with sign_pdf.`, data: { path: p, ...c.info } };
    },
  }),
  tool({
    name: 'sign_pdf', title: 'Digitally sign (certificate)', category: 'security',
    description: `Apply a cryptographic digital signature (PAdES / CMS, SHA-256, readable by Acrobat) with a .p12/.pfx certificate. timestamp=true adds a trusted RFC 3161 time-stamp from a time-stamp authority (proves when it was signed; only a hash is sent to the TSA); ltv=true then embeds certificate chains and revocation data (OCSP/CRL) so the signature stays verifiable after the certificate expires. Optional visible signature box with name, date, reason and a hand-written signature image. Do this LAST: any later edit invalidates the signature (a further sign_pdf, add_ltv or timestamp_pdf is fine — they are added as incremental updates). For a picture of a signature only, use add_image instead. ${COORDS}`,
    input: z.object({
      doc, certificatePath: z.string().optional().describe('.p12 / .pfx file'), certificateBase64: z.string().optional(), password: z.string().optional().describe('Certificate password (.p12/.pfx)'),
      storeCertificate: z.string().optional().describe('Sign with a certificate from the system store / smart card instead (e-imza): its id or part of its name, from list_signing_certificates. The PIN is asked by the system, never by UstaPDF.'),
      reason: z.string().optional(), location: z.string().optional(), contact: z.string().optional(), name: z.string().optional().describe('Signer name shown (default: from certificate)'),
      page: z.number().int().min(1).optional().describe('Page of the visible signature'), x: z.number().optional(), y: z.number().optional(), width: z.number().positive().optional(), height: z.number().positive().optional(),
      imagePath: z.string().optional().describe('PNG/JPEG of a hand-written signature for the box'), text: z.string().optional().describe('Extra line in the box'), fieldName: z.string().optional(),
      timestamp: z.boolean().optional().describe('Add a signature time-stamp from a time-stamp authority (network)'),
      ...tsaArgs,
      ltv: z.boolean().optional().describe('Also embed long-term validation data (certificate chain, OCSP/CRL; network)'),
      format: z.enum(['pades', 'pkcs7']).optional().describe('pades (default, ETSI.CAdES.detached) or pkcs7 (adbe.pkcs7.detached, for very old readers)'),
    }),
    async run(a, ctx) {
      let external: sign.ExternalSigner | undefined;
      if (a.storeCertificate) {
        if (!ctx.certStore) throw new PdfToolError('This host has no access to a system certificate store', { why: 'smart-card / store signing is available in the desktop app and the MCP server on Windows, and in the MCP server on any system through the card\'s PKCS#11 library', next: 'set USTAPDF_PKCS11_MODULE to the card\'s PKCS#11 library (needs OpenSC\'s pkcs11-tool), sign on Windows, or export the certificate as .p12/.pfx when the card allows it' });
        const store = ctx.certStore;
        const list = await store.list();
        const want = a.storeCertificate.toLowerCase();
        const hits = list.filter((c) => c.id.toLowerCase() === want || c.subject.toLowerCase().includes(want));
        if (hits.length !== 1) throw new PdfToolError(hits.length ? `"${a.storeCertificate}" matches ${hits.length} certificates` : `No signing certificate matches "${a.storeCertificate}"`, { next: `use list_signing_certificates and give the id${list.length ? `; available: ${list.map((c) => `${c.subject} [${c.id.slice(0, 8)}]`).join(', ')}` : ' (none found: is the card inserted and its driver installed?)'}` });
        const c = hits[0];
        external = { certificate: c.certificate, chain: await store.chain(c.id).catch(() => []), signHash: (d) => store.signHash(c.id, d) };
      }
      const p12 = external ? undefined : await readInput(ctx, { path: a.certificatePath, base64: a.certificateBase64 }, 'certificate');
      const image = a.imagePath ? await needFiles(ctx).read(a.imagePath) : undefined;
      const visible = a.x !== undefined && a.y !== undefined;
      let res: Awaited<ReturnType<typeof sign.signPdf>> | undefined;
      let ltv: Awaited<ReturnType<typeof sign.addLtv>> | undefined;
      const r = await change(ctx, a.doc, 'digital signature', async (b) => {
        res = await sign.signPdf(b, ctx.fonts, {
          p12, password: a.password, external, reason: a.reason, location: a.location, contact: a.contact, name: a.name, fieldName: a.fieldName, page: a.page,
          rect: visible ? { x: a.x!, y: a.y!, width: a.width ?? 180, height: a.height ?? 55 } : undefined, image, text: a.text,
          format: a.format, timestamp: a.timestamp || a.tsaUrl ? tsaOf(ctx, a) : undefined, http: ctx.http,
        });
        if (!a.ltv) return res.bytes;
        ltv = await sign.addLtv(res.bytes, { http: ctx.http });
        return ltv.bytes;
      });
      const res2 = res!;
      r.text = `✓ Signed by ${res2.signer.subject} (field ${res2.field}, ${res2.format}, ${res2.visible ? 'visible' : 'invisible'}${res2.incremental ? ', added as incremental update' : ''})`
        + (res2.timestamp ? `\n✓ Time-stamped ${res2.timestamp.time} by ${res2.timestamp.tsa ?? 'the TSA'}` : '')
        + (ltv ? `\n✓ Long-term validation data: ${ltv.certs} certificate(s), ${ltv.ocsps} OCSP response(s), ${ltv.crls} CRL(s)${ltv.notes.length ? `\n  ${ltv.notes.join('\n  ')}` : ''}` : '')
        + (res2.signer.selfSigned ? '\nNote: self-signed certificate — readers will show the signer as not trusted.' : '')
        + '\nSave the document now; editing it afterwards breaks the signature.\n' + r.text.split('\n').slice(1).join('\n');
      return { ...r, data: { ...(r.data as object), field: res2.field, signer: res2.signer, format: res2.format, timestamp: res2.timestamp, ltv: ltv && { certs: ltv.certs, ocsps: ltv.ocsps, crls: ltv.crls, notes: ltv.notes } } };
    },
  }),
  tool({
    name: 'list_signing_certificates', title: 'Signing certificates (smart card / system)', category: 'security',
    description: 'List the certificates with a private key in the operating system\'s certificate store, including smart cards and USB tokens (e-imza, e.g. AKİS) whose driver puts them there. Give one to sign_pdf as storeCertificate. The private key stays on the card; the PIN is asked by the system when signing.',
    input: z.object({}),
    annotations: { readOnly: true },
    async run(_a, ctx) {
      if (!ctx.certStore) return { text: 'No system certificate store here: store and smart-card signing works in the desktop app and the MCP server on Windows; on Linux and macOS the MCP server reaches a card through its PKCS#11 library (set USTAPDF_PKCS11_MODULE; needs OpenSC\'s pkcs11-tool). Otherwise sign with a .p12/.pfx file.', data: { certificates: [] } };
      const list = await ctx.certStore.list();
      const now = Date.now();
      return {
        text: list.length ? `${ctx.certStore.name}: ${list.length} certificate(s)\n${list.map((c) => `• ${c.subject} — issuer ${c.issuer} — valid until ${c.notAfter.slice(0, 10)}${Date.parse(c.notAfter) < now ? ' (EXPIRED)' : ''}${c.smartCard ? ' — smart card' : ''} [id ${c.id}]`).join('\n')}` : `${ctx.certStore.name}: no certificates with a private key (insert the card; its driver must be installed)`,
        data: { store: ctx.certStore.name, certificates: list.map(({ certificate: _c, ...rest }) => rest) },
      };
    },
  }),
  tool({
    name: 'verify_signatures', title: 'Verify signatures', category: 'security',
    description: 'Check every digital signature and document time-stamp: signer and certificate, signing time, RFC 3161 time-stamps, whether the signed bytes are intact, whether the document was changed after signing (later signatures, validation data and time-stamps are allowed), and whether long-term validation data (DSS) is embedded. The certificate chain is built to the trust list (the host\'s trusted roots, e.g. Kamu SM, plus trustedRoots), with each certificate\'s validity and its revocation status from the OCSP/CRL data embedded in the document (no network): as of the signing time when a time-stamp from a trusted authority proves that time, otherwise as of now. An issuer must be a certificate authority; weak digests (SHA-1, MD5) and a later signature that shows on a page are reported; a change hidden behind the cross-reference tables counts as a change. Qualified-certificate markers (ETSI QC statements) are reported.',
    input: z.object({ doc, trustedRoots: z.array(z.string()).optional().describe('Extra trusted root certificate files (.pem/.crt/.cer) for this check') }),
    annotations: { readOnly: true },
    async run(a, ctx) {
      const src = a.doc ? await pdfSource(ctx, a.doc) : { bytes: ctx.ws.get().bytes, name: ctx.ws.get().name };
      const files: (Uint8Array | string)[] = [...(ctx.trustRoots ? await ctx.trustRoots() : [])];
      for (const p of a.trustedRoots ?? []) files.push(await needFiles(ctx).read(p));
      const { certs: roots, skipped: unread } = trust.parseCertificates(files);
      const r = await sign.verifySignatures(src.bytes, { roots });
      return {
        text: `${r.summary}${unread ? ` ${unread} trusted root file(s) could not be read as certificates and were not used.` : ''}\n` + r.signatures.map((s) => `• ${s.field}${s.kind === 'timestamp' ? ' [document time-stamp]' : ''}${s.page ? ` (p${s.page})` : ''}: ${s.intact ? '✓ intact' : s.uncheckable ? '? could not be checked (not shown to be broken)' : '✗ NOT valid'}${(s as any).removed ? ' · ⚠ REMOVED from the document by a later change' : ''} · ${s.kind === 'timestamp' ? 'TSA' : 'signer'} ${s.signer ?? '?'}${s.certificate ? ` [${s.certificate.key}]` : ''}${s.signedAt ? ` · ${s.signedAt}` : ''}${s.reason ? ` · "${s.reason}"` : ''} · ${s.coversWholeDocument ? 'covers the whole document' : s.laterChangesAreValidationData ? 'only signatures / validation data added later' : 'document changed after signing'}${s.kind === 'signature' && s.timestamp ? ` · time-stamp ${s.timestamp.valid ? '✓' : '✗'} ${s.timestamp.time} (${s.timestamp.tsa ?? 'TSA'})` : ''}${s.ltv ? ' · LTV' : ''}\n  ${s.trust}${s.chain?.chain.length ? `\n  chain: ${s.chain.chain.map((l) => `${l.subject}${l.validAtSigning ? '' : ' (not valid at the time checked)'} [${l.revocation}${l.source && l.source !== 'trust anchor' ? `, ${l.source}` : ''}]`).join(' → ')}` : ''}${s.problems.length ? `\n  problems: ${s.problems.join('; ')}` : ''}`).join('\n'),
        data: r,
      };
    },
  }),

  tool({
    name: 'check_quantum_readiness', title: 'Quantum readiness', category: 'security',
    description: 'List what protects the document (signatures, their certificate authorities, time-stamps, encryption), the algorithm of each, and whether it would withstand a quantum computer: RSA and elliptic curves would not, AES with a password would. Methods that are too weak already today (RC4, short RSA keys) are named too, with what to do. It does not say whether a signature is valid: use verify_signatures for that.',
    input: z.object({ doc }),
    annotations: { readOnly: true },
    async run(a, ctx) {
      let src: { bytes: Uint8Array }, d;
      try { src = d = ctx.ws.get(a.doc); } catch (e) { if (!a.doc) throw e; src = await pdfSource(ctx, a.doc); }
      const r = await quantum.quantumReport(src.bytes, { openedWithPassword: !!d?.protection?.password });
      const mark = { resistant: '✓ resistant', 'not resistant': '⚠ not resistant', outdated: '✗ too weak today', unknown: '? unknown' };
      return { text: [r.summary, ...r.items.map((i) => `• ${i.what}${i.name ? ` "${i.name}"` : ''}: ${i.method} · ${mark[i.standing]}`), ...r.advice].join('\n'), data: r };
    },
  }),

  tool({
    name: 'add_ltv', title: 'Long-term validation (LTV)', category: 'security',
    description: 'Make the existing signatures verifiable long-term (PAdES B-LT): download each signer\'s and time-stamp authority\'s certificate chain and revocation data (OCSP responses / CRLs) and embed them in the document security store (DSS) as an incremental update, so the signatures stay valid. timestamp=true then adds a document time-stamp (PAdES B-LTA). Needs network access; existing signatures stay intact.',
    input: z.object({ doc, timestamp: z.boolean().optional().describe('Add a document time-stamp afterwards (B-LTA)'), ...tsaArgs }),
    annotations: { openWorld: true },
    async run(a, ctx) {
      let res: Awaited<ReturnType<typeof sign.addLtv>> | undefined;
      const r = await change(ctx, a.doc, 'long-term validation data', async (b) => { res = await sign.addLtv(b, { http: ctx.http, timestamp: a.timestamp || a.tsaUrl ? tsaOf(ctx, a) : undefined }); return res.bytes; });
      const x = res!;
      r.text = `✓ Validation data for ${x.signatures} signature(s)/time-stamp(s): ${x.certs} certificate(s), ${x.ocsps} OCSP response(s), ${x.crls} CRL(s)${x.timestamp ? `\n✓ Document time-stamp ${x.timestamp.time} (${x.timestamp.tsa ?? 'TSA'})` : ''}${x.notes.length ? `\nNotes:\n  ${x.notes.join('\n  ')}` : ''}\n` + r.text.split('\n').slice(1).join('\n');
      return { ...r, data: { ...(r.data as object), certs: x.certs, ocsps: x.ocsps, crls: x.crls, notes: x.notes, timestamp: x.timestamp } };
    },
  }),
  tool({
    name: 'timestamp_pdf', title: 'Document time-stamp', category: 'security',
    description: 'Add a document time-stamp (RFC 3161, ETSI.RFC3161) from a time-stamp authority: proves the document existed in exactly this form at that time — no certificate needed. Only a hash of the document is sent to the TSA. Added as an incremental update, so existing signatures stay valid.',
    input: z.object({ doc, ...tsaArgs }),
    annotations: { openWorld: true },
    async run(a, ctx) {
      let res: Awaited<ReturnType<typeof sign.timestampPdf>> | undefined;
      const r = await change(ctx, a.doc, 'document time-stamp', async (b) => { res = await sign.timestampPdf(b, { tsa: tsaOf(ctx, a), http: ctx.http }); return res.bytes; });
      r.text = `✓ Time-stamped ${res!.time} by ${res!.tsa ?? 'the TSA'} (field ${res!.field})\n` + r.text.split('\n').slice(1).join('\n');
      return { ...r, data: { ...(r.data as object), field: res!.field, time: res!.time, tsa: res!.tsa } };
    },
  }),

  /* -------------------------------------------------------------- archiving & accessibility */
  tool({
    name: 'convert_to_pdfx', title: 'Convert to PDF/X (print)', category: 'convert',
    description: 'Prepare the document for professional printing as PDF/X: embeds missing fonts, sets trim and bleed boxes, adds the output intent (the printing condition with its ICC profile), the PDF/X version in Info and XMP, and removes JavaScript. level x4 (default) keeps colours and transparency as they are. level x1a requires the content to be CMYK/grey without transparency already (it is checked, not converted) and a CMYK profile. Pass the print shop\'s ICC profile (e.g. FOGRA39 / FOGRA51); without one sRGB is used. There is no free PDF/X validator: preflight before printing.',
    input: z.object({ doc, level: z.enum(['x4', 'x1a']).optional(), iccProfile: z.string().optional().describe('Path of the .icc output profile'), iccProfileBase64: z.string().optional().describe('The .icc profile as base64 (alternative to iccProfile)'), outputCondition: z.string().optional().describe('Output condition identifier, e.g. "FOGRA39" (default: the profile description)'), bleedMm: z.number().min(0).max(20).optional().describe('Bleed around the trim box in mm (default 0)') }),
    async run(a, ctx) {
      const icc = a.iccProfileBase64 ? fromBase64(a.iccProfileBase64) : a.iccProfile ? await needFiles(ctx).read(a.iccProfile) : undefined;
      let res: Awaited<ReturnType<typeof pdfx.convertToPdfx>> | undefined;
      const r = await change(ctx, a.doc, `convert to PDF/X-${a.level === 'x1a' ? '1a' : '4'}`, async (b) => { res = await pdfx.convertToPdfx(ctx.fonts, b, { level: a.level, iccProfile: icc, outputCondition: a.outputCondition, bleed: (a.bleedMm ?? 0) / 25.4 * 72 }); return res.bytes; });
      r.text = `✓ ${res!.level}${res!.fixes.length ? `\nFixes:\n- ${res!.fixes.join('\n- ')}` : ''}${res!.warnings.length ? `\nWarnings:\n- ${res!.warnings.join('\n- ')}` : ''}\n` + r.text.split('\n').slice(1).join('\n');
      return { ...r, data: { ...(r.data as object), level: res!.level, fixes: res!.fixes, warnings: res!.warnings } };
    },
  }),
  tool({
    name: 'convert_to_pdfa', title: 'Convert to PDF/A (archive)', category: 'convert',
    description: 'Make the document PDF/A for long-term archiving (e-Devlet / KEP / e-Arşiv style requirements): embeds substitutes for non-embedded fonts, removes JavaScript and forbidden actions/multimedia, fixes annotation flags and form appearances, adds sRGB output intent, XMP metadata and file ID. Level 2b by default; 3b keeps any attachments. Pages using fonts that cannot be embedded are rasterised. The result is validated with veraPDF (the reference PDF/A validator) when the host has it.',
    input: z.object({ doc, level: z.enum(['2b', '2u', '3b', '3u']).optional(), rasterizeUnfixable: z.boolean().optional().describe('Default true'), validate: z.boolean().optional().describe('Validate the result with veraPDF (default true)') }),
    async run(a, ctx) {
      let res: Awaited<ReturnType<typeof pdfa.convertToPdfa>> | undefined;
      const r = await change(ctx, a.doc, `convert to PDF/A-${a.level ?? '2b'}`, async (b) => { res = await pdfa.convertToPdfa(ctx.engine, ctx.fonts, b, { level: a.level, rasterizeUnfixable: a.rasterizeUnfixable }); return res.bytes; });
      const bytes = ctx.ws.get(a.doc).bytes;
      const formal = a.validate === false ? undefined : await runValidator(ctx, bytes, (a.level ?? '2b') as validation.ValidationProfile);
      const check = await pdfa.checkPdfa(bytes, a.level ?? '2b');
      const verdict = formal?.report
        ? `Validation: ${validation.formatReport(formal.report, 15)}`
        : `Check: ${check.compliant ? 'no remaining problems found' : `${check.findings.filter((f) => f.severity === 'error').length} problem(s) remain: ${check.findings.map((f) => f.message).join('; ')}`}${formal?.error ? ` (quick check; veraPDF: ${formal.error})` : ''}`;
      r.text = `✓ ${res!.level}${res!.fixes.length ? `\nFixes:\n- ${res!.fixes.join('\n- ')}` : ''}${res!.warnings.length ? `\nWarnings:\n- ${res!.warnings.join('\n- ')}` : ''}\n${verdict}\n` + r.text.split('\n').slice(1).join('\n');
      return { ...r, data: { ...(r.data as object), fixes: res!.fixes, warnings: res!.warnings, check, validation: formal?.report } };
    },
  }),
  tool({
    name: 'check_pdfa', title: 'Check PDF/A', category: 'inspect',
    description: 'Validate the document against PDF/A (1a…4e) with veraPDF, the reference validator of the PDF Association: reports every failed rule with its ISO clause. Falls back to a quick built-in pre-flight (fonts, output intent, metadata, actions, annotations, encryption, transparency) where veraPDF is not available, e.g. in the browser without the MCP server.',
    input: z.object({
      doc,
      level: z.enum(['auto', '1a', '1b', '2a', '2b', '2u', '3a', '3b', '3u', '4', '4f', '4e']).optional().describe('Default: the level the document claims (auto), else 2b'),
      validator: z.enum(['auto', 'verapdf', 'quick']).optional().describe('auto (default): veraPDF when available, else the quick check'),
    }),
    annotations: { readOnly: true },
    async run(a, ctx) {
      const bytes = ctx.ws.get(a.doc).bytes;
      let note = '';
      if (a.validator !== 'quick') {
        const quickClaim = (await pdfa.checkPdfa(bytes)).claimed;
        const level = a.level && a.level !== 'auto' ? a.level : quickClaim ? 'auto' : '2b';
        const formal = await runValidator(ctx, bytes, level as validation.ValidationProfile);
        if (formal.report) return { text: validation.formatReport(formal.report) + (quickClaim ? '' : '\n(the document does not claim PDF/A: validated as PDF/A-2b)'), data: formal.report };
        if (a.validator === 'verapdf') throw new PdfToolError(`veraPDF is not available: ${formal.error}`);
        note = `\nveraPDF not available (${formal.error}): quick built-in check used.`;
      }
      const lv = a.level === 'auto' ? undefined : a.level;
      const r = await pdfa.checkPdfa(bytes, lv && ['1b', '2b', '2u', '3b', '3u'].includes(lv) ? (lv as '2b') : undefined);
      return { text: `${r.target}: ${r.compliant ? '✓ no problems found' : `${r.findings.filter((f) => f.severity === 'error').length} problem(s)`}${r.claimed ? ` (claims ${r.claimed})` : ' (no PDF/A claim)'}\n` + r.findings.map((f) => `${f.severity === 'error' ? '✗' : '!'} [${f.rule}] ${f.message}${f.count ? ` (${f.count})` : ''}`).join('\n') + `\n${r.note}${note}`, data: r };
    },
  }),
  tool({
    name: 'check_accessibility', title: 'Accessibility check', category: 'inspect',
    description: 'Check accessibility (PDF/UA / WCAG machine-checkable items): tags, language, title, alt text of figures, form field descriptions, tab order, bookmarks, embedded fonts, scanned pages without text.',
    input: z.object({ doc, standard: z.enum(['ua1', 'ua2', 'none']).optional().describe('Also validate against PDF/UA-1 (default) or PDF/UA-2 with veraPDF when available; none = only the quick check') }),
    annotations: { readOnly: true },
    async run(a, ctx) {
      const bytes = ctx.ws.get(a.doc).bytes;
      const r = await pdfa.checkAccessibility(ctx.engine, bytes);
      const formal = a.standard === 'none' ? undefined : await runValidator(ctx, bytes, a.standard ?? 'ua1');
      const ua = formal?.report ? `\n\n${validation.formatReport(formal.report, 20)}` : formal?.error ? `\n(PDF/UA validation with veraPDF not available: ${formal.error})` : '';
      return { text: `Accessibility score ${r.score}/100\n` + r.findings.map((f) => `${f.severity === 'error' ? '✗' : '!'} ${f.message}${f.count ? ` (${f.count})` : ''}`).join('\n') + (r.passed.length ? `\nPassed: ${r.passed.join('; ')}` : '') + `\n${r.note}${ua}`, data: { ...r, pdfua: formal?.report } };
    },
  }),
  tool({
    name: 'auto_tag', title: 'Auto-tag (accessibility)', category: 'document', needsEngine: true,
    description: 'Tag an untagged PDF automatically so screen readers can follow it (PDF/UA groundwork): detects headings, paragraphs, lists, tables (header row as TH), figures, links and form fields, wraps every piece of page content in a structure element or marks it as an artifact (page numbers, decorations), builds the structure tree in reading order, and sets language, title display and tab order. By default also embeds missing fonts and declares PDF/UA-1. Figures get placeholder alternate text: look at them (render_page) and describe them with set_alt_text. Check the result with check_accessibility (standard ua1). Pages look exactly the same afterwards.',
    input: z.object({ doc, lang: z.string().optional().describe('Document language, e.g. tr-TR (default: guessed from the text)'), title: z.string().optional(), force: z.boolean().optional().describe('Replace existing tags'), pdfua: z.boolean().optional().describe('Embed missing fonts and declare PDF/UA-1 (default true)') }),
    async run(a, ctx) {
      let res: autotag.TagResult | undefined;
      const r = await change(ctx, a.doc, 'auto-tag', async (b) => { res = await autotag.autoTag(ctx.engine, ctx.fonts, b, { lang: a.lang, title: a.title, force: a.force, pdfua: a.pdfua }); return res.bytes; });
      const x = res!;
      const order = ['Document', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'L', 'LI', 'Lbl', 'LBody', 'Table', 'THead', 'TBody', 'TR', 'TH', 'TD', 'Figure', 'Link', 'Form', 'Annot'];
      const rank = (k: string) => (order.indexOf(k) < 0 ? 99 : order.indexOf(k));
      const summary = Object.entries(x.elements).sort((p, q) => rank(p[0]) - rank(q[0])).map(([k, v]) => `${k} ${v}`).join(', ');
      r.text = `✓ Tagged ${x.pages} page(s): ${summary}${x.figures.length ? `\nFigures needing a description: ${x.figures.map((f) => `#${f.index} p${f.page}${f.rect ? ` @${boxes([f.rect])}` : ''}`).join(', ')}` : ''}${x.notes.length ? `\nNotes:\n  ${x.notes.join('\n  ')}` : ''}\n` + r.text.split('\n').slice(1).join('\n');
      return { ...r, data: { ...(r.data as object), elements: x.elements, figures: x.figures, notes: x.notes } };
    },
  }),
  tool({
    name: 'list_tags', title: 'List tags (reading order)', category: 'inspect',
    description: 'The structure tree of a tagged PDF in reading order: every tag with its id, type (H1, P, L, Table, Figure…), page, the words it holds and its alternate text. This is what a screen reader follows. Use it to check the reading order and the heading levels, then edit_tag to correct them. An untagged document needs auto_tag first.',
    input: z.object({ doc, pages: pagesSel(), text: z.boolean().optional().describe('Include the words each tag holds (default true)') }),
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const list = await tags.listTags(d.bytes, { text: a.text, pages: a.pages ? parsePages(a.pages, d.pageCount).map((i) => i + 1) : undefined });
      const line = (t: tags.TagInfo) => `${'  '.repeat(Math.min(t.depth, 12))}${t.id} ${t.type}${t.role ? ` (${t.role})` : ''}${t.page ? ` p${t.page}` : ''}${t.text ? ` "${t.text.length > 70 ? `${t.text.slice(0, 70)}…` : t.text}"` : ''}${t.alt ? ` alt="${t.alt}"` : ''}`;
      return { text: list.length ? `${list.length} tag(s)\n${list.slice(0, 400).map(line).join('\n')}${list.length > 400 ? `\n… ${list.length - 400} more (give pages to see fewer)` : ''}` : 'The structure tree is empty.', data: { tags: list, total: list.length } };
    },
  }),
  tool({
    name: 'edit_tag', title: 'Change a tag', category: 'document',
    description: 'Change one tag of a tagged PDF by its id from list_tags: give it another type (a paragraph that is really a heading: P → H2), set what a screen reader says for it (alt, actualText), its title or language, move it among the tags beside it to correct the reading order, or take the tag away while keeping its content in the tag around it (unwrap). The page itself does not change; ids change after a move or unwrap, so list_tags again.',
    input: z.object({ doc, id: z.string().regex(/^\d+(\.\d+)*$/).describe('The tag, as list_tags names it (e.g. 0.3.1)'), type: z.enum(tags.TAG_TYPES).optional().describe('Its new type'), alt: z.string().optional().describe('What a screen reader says in its place (empty removes it)'), actualText: z.string().optional().describe('The exact text it stands for (empty removes it)'), title: z.string().optional(), lang: z.string().optional().describe('Language of this part, e.g. en-GB'), move: z.enum(['up', 'down', 'first', 'last']).optional().describe('Its new place among the tags beside it (reading order)'), unwrap: z.boolean().optional().describe('Take the tag away; what is inside it stays, in the tag around it') }),
    async run(a, ctx) {
      let res: Awaited<ReturnType<typeof tags.editTag>> | undefined;
      const r = await change(ctx, a.doc, `tag ${a.id}`, async (b) => { res = await tags.editTag(b, a.id, a); return res.bytes; });
      r.text = `✓ Tag ${a.id}: ${res!.done.join(', ')}\n` + r.text.split('\n').slice(1).join('\n');
      return r;
    },
  }),
  tool({
    name: 'set_alt_text', title: 'Alternate text for figures', category: 'document',
    description: 'List the figures of a tagged PDF with their alternate text (no items), or set the alternate text read by screen readers for figures by index. Describe what the image shows and why it matters in one or two sentences; decorative images should be artifacts instead.',
    input: z.object({ doc, items: z.array(z.object({ index: z.number().int().min(0), alt: z.string().min(1) })).optional() }),
    async run(a, ctx) {
      if (!a.items?.length) {
        const figs = await autotag.listFigures(ctx.ws.get(a.doc).bytes);
        return { text: figs.length ? figs.map((f) => `#${f.index}${f.page ? ` p${f.page}` : ''}: ${f.alt ? `"${f.alt}"` : '(no alternate text)'}`).join('\n') : 'The document has no figures in its structure tree.', data: { figures: figs } };
      }
      let res: Awaited<ReturnType<typeof autotag.setAltText>> | undefined;
      const r = await change(ctx, a.doc, 'alternate text', async (b) => { res = await autotag.setAltText(b, a.items!); return res.bytes; });
      r.text = `✓ Set alternate text for ${res!.set} of ${res!.figures} figure(s)\n` + r.text.split('\n').slice(1).join('\n');
      return r;
    },
  }),
  tool({
    name: 'improve_accessibility', title: 'Improve accessibility', category: 'document',
    description: 'Fix the automatically fixable accessibility items: document language, title shown in the window, structure tab order, form field descriptions (from field names). For untagged documents run auto_tag.',
    input: z.object({ doc, lang: z.string().optional().describe('BCP-47 language, e.g. "tr-TR" (default when missing), "en-US"'), title: z.string().optional() }),
    async run(a, ctx) {
      let fixes: string[] = [];
      const r = await change(ctx, a.doc, 'improve accessibility', async (b) => { const x = await pdfa.improveAccessibility(b, a); fixes = x.fixes; return x.bytes; });
      r.text = `✓ ${fixes.join('\n- ')}\n` + r.text.split('\n').slice(1).join('\n');
      return r;
    },
  }),

  /* -------------------------------------------------------------- images & QR */
  tool({
    name: 'extract_embedded_images', title: 'Extract embedded images', category: 'convert', needsFiles: true,
    description: 'Save the original images embedded in the PDF (photos, logos, scans) at their native resolution: JPEGs as .jpg unchanged, others as .png (with transparency). To capture a whole page use export_images instead.',
    input: z.object({ doc, pages: pagesSel(), outputDir: z.string().optional().describe('Default: working folder'), minSize: z.number().int().min(1).optional().describe('Skip images smaller than this many pixels per side (default 16)'), limit: z.number().int().min(1).max(2000).optional() }),
    async run(a, ctx) {
      const d = ctx.ws.get(a.doc);
      const r = await images.extractEmbeddedImages(d.bytes, { pages: a.pages, minSize: a.minSize, limit: a.limit });
      const f = needFiles(ctx);
      const out: string[] = [];
      for (const im of r.images) {
        const name = `${baseName(d.name)}-${im.name}.${im.ext}`.replace(/[^\p{L}\p{N}._-]+/gu, '_');
        out.push(`${await f.write(a.outputDir ? `${a.outputDir.replace(/[\\/]$/, '')}/${name}` : name, im.bytes)} (${im.width}x${im.height} ${im.colorSpace})`);
      }
      return { text: `${r.images.length} image(s) saved${out.length ? `:\n${out.join('\n')}` : ''}${r.skipped.length ? `\nSkipped ${r.skipped.length}: ${r.skipped.slice(0, 10).map((s) => `${s.name} (${s.reason})`).join('; ')}` : ''}`, data: { files: out, skipped: r.skipped, images: r.images.map(({ bytes, ...m }) => m) } };
    },
  }),
  tool({
    name: 'add_qr_code', title: 'Add QR code', category: 'content',
    description: `Draw a vector QR code (URL, text, contact, payment info…) on pages. Default: 72 pt square near the bottom-right corner. ${COORDS}`,
    input: z.object({ doc, text: z.string().describe('Content to encode, e.g. a URL'), pages: pagesSel('1'), x: z.number().optional(), y: z.number().optional(), size: z.number().min(20).max(800).optional(), color, background: z.string().optional().describe('Colour or "none" (default white)'), level: z.enum(['L', 'M', 'Q', 'H']).optional().describe('Error correction (default M)') }),
    async run(a, ctx) {
      let info = { modules: 0, version: 0 };
      const r = await change(ctx, a.doc, 'QR code', async (b) => { const x = await images.addQrCode(b, a); info = x; return x.bytes; }, `version ${'{v}'}`);
      r.text = r.text.replace('{v}', `${info.version} (${info.modules}×${info.modules})`);
      return r;
    },
  }),
];

/* ================================================================== pipeline (batch) */

/** Tools a pipeline or saved workflow may not call (they run steps themselves or manage workflows). */
const NOT_A_STEP = new Set(['run_pipeline', 'run_workflow', 'save_workflow', 'delete_workflow', 'list_workflows', 'batch_process']);

/** Run steps on one document as one transaction and one undo step. */
async function runSteps(ctx: ToolContext, docRef: string | undefined, steps: { tool: string; args?: Record<string, unknown> }[], label?: string): Promise<ToolResult> {
  const d = ctx.ws.get(docRef);
  const snapshot = { bytes: d.bytes, history: [...d.history], future: [...d.future] };
  const log: string[] = [];
  const images: ToolImage[] = [];
  const results: unknown[] = []; // each step's data, in order
  const warnings: string[] = [];
  for (const [i, step] of steps.entries()) {
    const t = toolMap.get(step.tool);
    try {
      if (!t || NOT_A_STEP.has(t.name)) throw new PdfToolError(`Unknown tool "${step.tool}"`);
      const given = onePage(t, step.args);
      refuseUnknown(t, given);
      const args = t.input.parse({ ...(t.input.shape.doc ? { doc: d.id } : {}), ...(given ?? {}) });
      const g = gate(t.name, args, ctx);
      if (g.error) throw g.error;
      const r = await runTool(t, g.args, ctx);
      if (r.isError) throw new PdfToolError(r.text);
      if (ctx.readScope?.images === false && r.images?.length && (CONTENT_TOOLS[t.name] || IMAGE_TOOLS.has(t.name))) delete r.images;
      log.push(`${i + 1}. ${step.tool}: ${r.text.split('\n')[0]}${(r.text.match(/^⚠.*$/gm) ?? []).map((w) => `\n   ${w}`).join('')}`);
      warnings.push(...(r.warnings ?? []).map((w) => `${step.tool}: ${w}`));
      if (r.images) images.push(...r.images);
      results.push(r.data);
    } catch (e: any) {
      if (d.bytes !== snapshot.bytes || d.history.length !== snapshot.history.length) await ctx.ws.restore(d, snapshot, ctx.origin);
      const msg = e instanceof z.ZodError ? e.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('; ')  : e?.message ? `${e.message}${e.next ? `. ${e.next}` : ''}` : String(e);
      return { isError: true, text: `Step ${i + 1} (${step.tool}) failed: ${msg}\nAll ${i} previous step(s) were rolled back.\n${log.join('\n')}` };
    }
  }
  // collapse the steps into a single undo step
  const added = d.history.length - snapshot.history.length;
  if (added >= 1) {
    const first = d.history[snapshot.history.length];
    d.history.splice(snapshot.history.length, added, { ...first, label: label ?? `pipeline (${steps.length} steps)` });
  }
  return { text: `✓ ${label ? `${label} finished` : 'Pipeline finished'} (${steps.length} steps)\n${log.join('\n')}\n${describeDoc(ctx, d)}`, images: images.length ? images : undefined, ...(warnings.length ? { warnings } : {}), data: { results } };
}

const pipeline = tool({
  name: 'run_pipeline', title: 'Run several steps atomically', category: 'automation',
  description: 'Run a sequence of tool calls on one document as ONE transaction: if any step fails, everything is rolled back. Example steps: [{"tool":"rotate_pages","args":{"pages":"2","angle":90}},{"tool":"add_page_numbers","args":{}},{"tool":"add_watermark","args":{"text":"TASLAK"}}]. The doc argument is applied to every step that does not set its own. To reuse a sequence, save it with save_workflow.',
  input: z.object({ doc, steps: z.array(z.object({ tool: z.string(), args: z.record(z.string(), z.any()).optional() })).min(1).max(50) }),
  run: (a, ctx) => runSteps(ctx, a.doc, a.steps),
});
tools.push(pipeline as ToolDef);

/* ================================================================== saved workflows */

function needWorkflows(ctx: ToolContext): WorkflowStore {
  if (!ctx.workflows) throw new PdfToolError('Saved workflows are not available here');
  return ctx.workflows;
}

const stepSchema = z.object({ tool: z.string(), args: z.record(z.string(), z.any()).optional() });
const paramSchema = z.object({
  name: z.string().regex(/^[\p{L}\p{N}_-]+$/u, 'letters, digits, _ or -'),
  description: z.string().optional(), default: z.any().optional(),
  required: z.boolean().optional().describe('Default true when there is no default value'),
});

/** Check every step before saving: known tool, and arguments valid wherever they hold no placeholder. */
function checkSteps(steps: { tool: string; args?: Record<string, unknown> }[], params: { name: string }[]): string[] {
  const problems: string[] = [];
  const declared = new Set(params.map((p) => p.name));
  for (const n of placeholdersOf(steps)) if (!declared.has(n)) problems.push(`{{${n}}} is used but not declared in params`);
  steps.forEach((s, i) => {
    const t = toolMap.get(s.tool);
    if (!t || NOT_A_STEP.has(s.tool)) { problems.push(`step ${i + 1}: unknown tool "${s.tool}"`); return; }
    const given = onePage(t, s.args ?? {});
    const extra = unknownArgs(t.input, given);
    if (extra.length) { const u = describeUnknown(s.tool, extra); problems.push(`step ${i + 1}: ${u.message}. ${u.next}`); return; }
    if (placeholdersOf([s]).size) return; // checked when it runs, with the values filled in
    const r = t.input.safeParse({ ...(t.input.shape.doc ? { doc: 'x' } : {}), ...given });
    if (!r.success) problems.push(`step ${i + 1} (${s.tool}): ${r.error.issues.map((x) => `${x.path.join('.') || '(args)'}: ${x.message}`).join('; ')}`);
  });
  return problems;
}

const describeWorkflow = (w: Workflow) =>
  `• ${w.name}${w.description ? ` — ${w.description}` : ''}\n  ${w.steps.map((s) => s.tool).join(' → ')}${w.params?.length ? `\n  params: ${w.params.map((p) => `${p.name}${p.default !== undefined ? `=${JSON.stringify(p.default)}` : p.required === false ? '?' : ' (required)'}`).join(', ')}` : ''}`;

tools.push(
  tool({
    name: 'save_workflow', title: 'Save workflow', category: 'automation',
    description: 'Save a named, reusable workflow: the same steps run_pipeline takes, run later on any document with run_workflow (in the editor too). Step arguments may contain {{param}} placeholders declared in params, e.g. {"tool":"add_watermark","args":{"text":"{{label}}"}} with params [{"name":"label","default":"TASLAK"}]. Leave out doc in steps. Saving under an existing name needs overwrite=true.',
    input: z.object({
      name: z.string().describe('e.g. "Sözleşme hazırla"'), description: z.string().optional(),
      steps: z.array(stepSchema).min(1).max(50), params: z.array(paramSchema).optional(), overwrite: z.boolean().optional(),
    }),
    async run(a, ctx) {
      const store = needWorkflows(ctx);
      const name = checkWorkflowName(a.name);
      const steps = a.steps.map((s) => { const { doc: _doc, ...args } = s.args ?? {}; return { tool: s.tool, ...(Object.keys(args).length ? { args } : {}) }; });
      const params = a.params ?? [];
      const dup = params.map((p) => p.name).find((n, i, arr) => arr.indexOf(n) !== i);
      if (dup) throw new PdfToolError(`Parameter "${dup}" is declared twice`);
      const problems = checkSteps(steps, params);
      if (problems.length) return { isError: true, text: `Not saved:\n${problems.join('\n')}` };
      const old = await store.get(name);
      if (old && !a.overwrite) throw new PdfToolError(`A workflow named "${old.name}" already exists. Pass overwrite=true to replace it.`);
      const now = new Date().toISOString();
      const w: Workflow = { name, ...(a.description ? { description: a.description } : {}), ...(params.length ? { params } : {}), steps, createdAt: old?.createdAt ?? now, updatedAt: now };
      await store.put(w);
      return { text: `✓ ${old ? 'Updated' : 'Saved'} workflow\n${describeWorkflow(w)}`, data: w };
    },
  }) as ToolDef,
  tool({
    name: 'list_workflows', title: 'Saved workflows', category: 'automation',
    description: 'List the saved workflows with their steps and parameters.',
    input: z.object({}),
    annotations: { readOnly: true, idempotent: true },
    async run(_a, ctx) {
      const list = await needWorkflows(ctx).list();
      return { text: list.length ? `${list.length} workflow(s):\n${list.map(describeWorkflow).join('\n')}` : 'No saved workflows yet (create one with save_workflow).', data: { workflows: list } };
    },
  }) as ToolDef,
  tool({
    name: 'run_workflow', title: 'Run workflow', category: 'automation',
    description: 'Run a saved workflow on a document as ONE transaction (rolled back entirely if a step fails) and one undo step. params fills its {{placeholders}}; declared defaults apply otherwise.',
    input: z.object({ doc, name: z.string(), params: z.record(z.string(), z.any()).optional() }),
    async run(a, ctx) {
      const w = await needWorkflows(ctx).get(a.name);
      if (!w) {
        const names = (await needWorkflows(ctx).list()).map((x) => x.name);
        throw new PdfToolError(`No workflow named "${a.name}". Saved: ${names.join(', ') || 'none'}`);
      }
      const values = resolveParams(w, a.params);
      return runSteps(ctx, a.doc, substitute(w.steps, values), `workflow "${w.name}"`);
    },
  }) as ToolDef,
  tool({
    name: 'delete_workflow', title: 'Delete workflow', category: 'automation',
    description: 'Delete a saved workflow.',
    input: z.object({ name: z.string() }),
    annotations: { destructive: true },
    async run(a, ctx) {
      if (!(await needWorkflows(ctx).remove(a.name))) throw new PdfToolError(`No workflow named "${a.name}"`);
      return { text: `✓ Deleted workflow "${a.name}"` };
    },
  }) as ToolDef,
);

/* ================================================================== batch processing */

export interface BatchItem { name: string; bytes: Uint8Array; source?: string }
export interface BatchResult {
  source: string;
  ok: boolean;
  /** output file name (from the naming pattern) */
  name?: string;
  bytes?: Uint8Array;
  error?: string;
  /** what the steps warned about for this file */
  warnings?: string[];
  /** where the output was written, if it was */
  output?: string;
  pages?: number;
}
export interface BatchOptions {
  steps: { tool: string; args?: Record<string, unknown> }[];
  /** undo / log label, e.g. 'workflow "X"' */
  label?: string;
  /** output name: {name} (input name without .pdf), {n} (1, 2, …), {date} (YYYY-MM-DD), {workflow}. Default {name}.pdf */
  naming?: string;
  workflow?: string;
  stopOnError?: boolean;
  onProgress?: (done: number, total: number, current: string) => void;
}

/** Store files in one ZIP (no recompression: PDFs are compressed already). */
export function zipFiles(files: Record<string, Uint8Array>): Uint8Array {
  return zipSync(files, { level: 0 });
}

/** Output file name for item i (1-based) from a naming pattern. */
export function batchName(pattern: string | undefined, input: string, i: number, workflow?: string): string {
  const base = input.replace(/^.*[\\/]/, '').replace(/\.pdf$/i, '');
  const date = new Date().toISOString().slice(0, 10);
  let n = (pattern || '{name}.pdf').replace(/\{name\}/g, base).replace(/\{n\}/g, String(i)).replace(/\{date\}/g, date).replace(/\{workflow\}/g, workflow ?? '');
  n = n.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim();
  if (!/\.pdf$/i.test(n)) n += '.pdf';
  return n;
}

/**
 * Run the same steps on many PDFs, each as its own transaction. Documents are processed in a
 * private workspace, so nothing appears in the user's open documents or the editor.
 */
export async function runBatch(ctx: ToolContext, items: BatchItem[], o: BatchOptions): Promise<BatchResult[]> {
  const bctx: ToolContext = { ...ctx, ws: new Workspace(), origin: 'batch' };
  const out: BatchResult[] = [];
  const used = new Set<string>();
  for (const [i, it] of items.entries()) {
    o.onProgress?.(i, items.length, it.name);
    const source = it.source ?? it.name;
    if (!isPdf(it.bytes)) { out.push({ source, ok: false, error: 'not a PDF' }); continue; }
    let d: DocEntry | undefined;
    try {
      d = await bctx.ws.add(it.bytes, it.name, { origin: 'batch' });
      const r = await runSteps(bctx, d.id, o.steps, o.label);
      if (r.isError) throw new PdfToolError(r.text.split('\n')[0]);
      let name = batchName(o.naming, it.name, i + 1, o.workflow);
      for (let k = 2; used.has(name.toLocaleLowerCase('tr')); k++) name = name.replace(/( \(\d+\))?\.pdf$/i, ` (${k}).pdf`);
      used.add(name.toLocaleLowerCase('tr'));
      const doc = bctx.ws.get(d.id);
      out.push({ source, ok: true, name, bytes: doc.bytes, pages: doc.pageCount, ...(r.warnings?.length ? { warnings: r.warnings } : {}) });
    } catch (e: any) {
      out.push({ source, ok: false, error: e?.message ?? String(e) });
      if (o.stopOnError) break;
    } finally {
      if (d) try { bctx.ws.close(d.id); } catch { /* already gone */ }
    }
  }
  o.onProgress?.(items.length, items.length, '');
  return out;
}

/** "*.pdf" style pattern → RegExp (case-insensitive). */
function globRegex(glob: string): RegExp {
  return new RegExp(`^${glob.split('').map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('')}$`, 'i');
}

/** Steps of a saved workflow (params filled in), or the given steps. */
async function stepsFor(ctx: ToolContext, a: { workflow?: string; steps?: { tool: string; args?: Record<string, unknown> }[]; params?: Record<string, unknown> }) {
  if (a.workflow && a.steps) throw new PdfToolError('Give either workflow or steps, not both');
  if (a.workflow) {
    const w = await needWorkflows(ctx).get(a.workflow);
    if (!w) throw new PdfToolError(`No workflow named "${a.workflow}"`);
    return { steps: substitute(w.steps, resolveParams(w, a.params)), label: `workflow "${w.name}"`, workflow: w.name };
  }
  if (!a.steps?.length) throw new PdfToolError('Give a saved workflow name or steps');
  const bad = a.steps.find((s) => !toolMap.get(s.tool) || NOT_A_STEP.has(s.tool));
  if (bad) throw new PdfToolError(`Unknown tool "${bad.tool}"`);
  return { steps: a.steps, label: undefined, workflow: undefined };
}

tools.push(tool({
  name: 'batch_process', title: 'Process many files', category: 'automation', needsFiles: true,
  description: 'Apply a saved workflow (or a list of steps like run_pipeline) to many PDF files on disk: the files of a folder (pattern, default *.pdf) and/or explicit paths. Each file is processed on its own (a failing file does not stop the others unless stopOnError) and written to outputDir (default: an "ustapdf-out" folder next to the inputs) under the naming pattern, or into one ZIP. The open documents are not touched.',
  input: z.object({
    folder: z.string().optional().describe('Process the files of this folder'),
    pattern: z.string().optional().describe('File name pattern in the folder, default *.pdf'),
    paths: z.array(z.string()).optional().describe('Explicit input files'),
    workflow: z.string().optional().describe('Saved workflow name'),
    params: z.record(z.string(), z.any()).optional().describe('Workflow parameters'),
    steps: z.array(stepSchema).max(50).optional().describe('Steps instead of a saved workflow'),
    outputDir: z.string().optional(),
    naming: z.string().optional().describe('Output name: {name} {n} {date} {workflow}; default {name}.pdf'),
    zip: z.string().optional().describe('Write all outputs into this ZIP file instead of a folder'),
    overwrite: z.boolean().optional().describe('Replace existing output files (default: such files fail)'),
    stopOnError: z.boolean().optional(),
  }),
  async run(a, ctx) {
    const f = needFiles(ctx);
    const { steps, label, workflow } = await stepsFor(ctx, a);
    const inputs: string[] = [...(a.paths ?? [])];
    if (a.folder) {
      if (!f.list) throw new PdfToolError('Listing folders is not available here: give paths');
      inputs.push(...(await f.list(a.folder, globRegex(a.pattern || '*.pdf'))));
    }
    const seen = new Set<string>();
    const unique = inputs.filter((p) => { const k = (f.resolve ? f.resolve(p) : p).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
    if (!unique.length) throw new PdfToolError(a.folder ? `No files matching ${a.pattern || '*.pdf'} in ${a.folder}` : 'Give a folder or paths');
    if (unique.length > 2000) throw new PdfToolError(`${unique.length} files: process at most 2000 at a time`);
    const items: BatchItem[] = [];
    const readErrors: BatchResult[] = [];
    for (const p of unique) {
      try { items.push({ name: f.basename(p), bytes: await f.read(p), source: p }); } catch (e: any) { readErrors.push({ source: p, ok: false, error: e?.message ?? String(e) }); }
    }
    const results = [...readErrors, ...(await runBatch(ctx, items, { steps, label, workflow, naming: a.naming, stopOnError: a.stopOnError }))];
    const okOnes = results.filter((r) => r.ok);
    let where: string;
    if (a.zip) {
      if (okOnes.length) {
        const zipped = zipFiles(Object.fromEntries(okOnes.map((r) => [r.name!, r.bytes!])));
        where = await f.write(a.zip, zipped);
      } else where = '(nothing written)';
    } else {
      const dir = (a.outputDir ?? (a.folder ? `${a.folder.replace(/[\\/]+$/, '')}/ustapdf-out` : 'ustapdf-out')).replace(/[\\/]+$/, '');
      where = f.resolve ? f.resolve(dir) : dir;
      for (const r of okOnes) {
        const target = `${dir}/${r.name}`;
        if (!a.overwrite) {
          let exists = false;
          try { await f.read(target); exists = true; } catch { /* free */ }
          if (exists) { r.ok = false; r.error = `${r.name} already exists in the output folder (overwrite=true replaces it)`; continue; }
        }
        r.output = await f.write(target, r.bytes!);
      }
    }
    const good = results.filter((r) => r.ok), bad = results.filter((r) => !r.ok);
    const short = (p: string) => p.replace(/^.*[\\/]/, '');
    return {
      isError: good.length === 0,
      text: `${good.length ? '✓' : '✗'} ${good.length}/${results.length} file(s) processed${label ? ` with ${label}` : ''} → ${where}`
        + (good.length ? `\n${good.slice(0, 40).map((r) => `  ✓ ${short(r.source)} → ${r.name} (${r.pages} p.)${(r.warnings ?? []).map((w) => `\n      ⚠ ${cutShort(w.replace(/^⚠ /, ''), 200)}`).join('')}`).join('\n')}${good.length > 40 ? `\n  … ${good.length - 40} more` : ''}` : '')
        + (bad.length ? `\n${bad.slice(0, 40).map((r) => `  ✗ ${short(r.source)}: ${r.error}`).join('\n')}${bad.length > 40 ? `\n  … ${bad.length - 40} more` : ''}` : ''),
      data: { processed: good.length, failed: bad.length, output: where, results: results.map(({ bytes, ...r }) => r) },
    };
  },
}) as ToolDef);

/** What cannot be recovered once the result is saved over the original (#39). */
const IRREVERSIBLE: Record<string, string> = {
  redact: 'the removed text and images are destroyed, not hidden',
  sanitize: 'removed scripts, attachments, metadata and hidden data are gone',
  flatten: 'annotations and form fields become fixed page content and can no longer be edited',
  compress_as_images: 'pages become pictures: text, links and form fields are gone',
  encrypt_pdf: 'the file opens only with the password; a lost password cannot be recovered',
  delete_pages: 'the deleted pages are gone',
  remove_annotations: 'the removed comments are gone',
  remove_attachments: 'the removed files are gone',
};
for (const t of tools) {
  const why = IRREVERSIBLE[t.name];
  if (why) t.description += ` IRREVERSIBLE once saved: ${why}. Until save_pdf, undo restores the document; ask the user before saving over the original.`;
}

export const toolMap = new Map<string, ToolDef>(tools.map((t) => [t.name, t]));

/* ================================================================== invocation */

/** Validate arguments and run a tool, turning every failure into a readable error result. */
export interface StoreCertificate { id: string; subject: string; issuer: string; notAfter: string; provider?: string; smartCard: boolean; certificate: Uint8Array }
export interface CertStore {
  /** where the certificates come from, e.g. "Windows certificate store" */
  name: string;
  list(): Promise<StoreCertificate[]>;
  /** issuer chain of a certificate, DER (without the certificate itself) */
  chain(id: string): Promise<Uint8Array[]>;
  /** signature over a digest (RSA: PKCS#1 v1.5, SHA-256; ECDSA: DER or both numbers side by side); may show the PIN dialog */
  signHash(id: string, digest: Uint8Array): Promise<Uint8Array>;
}

export interface ReadScope {
  /** page selection the AI may read, e.g. "1-3" (default all) */
  pages?: string;
  /** page images (render_page, rendered previews) allowed (default true) */
  images?: boolean;
  /** most pages one call may read (default unlimited) */
  maxPages?: number;
}

/** Tools that hand document content to the caller, and the argument naming their pages. */
const CONTENT_TOOLS: Record<string, 'pages' | 'page'> = {
  get_text: 'pages', get_text_layout: 'page', render_page: 'page', search_text: 'pages', extract_tables: 'pages',
  find_sensitive_data: 'pages', export_images: 'pages', list_annotations: 'pages', extract_embedded_images: 'pages', list_tags: 'pages', list_3d_models: 'pages',
};
/** Tools that hand out pictures of pages: off when the user does not allow page images. */
const IMAGE_TOOLS = new Set(['render_page', 'compare_visual', 'export_images', 'extract_embedded_images']);
/** Tools that hand out content of the whole document and take no page choice: off while only some pages may be read. */
const WHOLE_TOOLS = new Set(['compare_documents', 'compare_visual', 'export_document', 'export_text', 'export_comments', 'export_form_data', 'list_form_fields', 'get_outline', 'show_javascript', 'extract_attachment', 'extract_3d_model', 'suggest_file_name']);

/** Tools that hand out the document's text, pictures or files: a restricted PDF must allow copying. */
const COPY_TOOLS = new Set(['get_text', 'get_text_layout', 'find_sensitive_data', 'compare_documents', 'extract_tables', 'export_text', 'export_images', 'export_document', 'extract_attachment', 'extract_3d_model', 'extract_embedded_images', 'suggest_file_name']);
/** Tools that would write an unprotected copy without going through ops/common load(), which refuses restricted files. */
const REWRITE_TOOLS = new Set(['adjust_colors', 'split_scanned_photos', 'fix_text_encoding', 'repair', 'compress_as_images', 'ocr', 'redact', 'remove_blank_pages', 'auto_rotate', 'sign_pdf', 'timestamp_pdf', 'add_ltv', 'convert_to_pdfa', 'convert_to_pdfx']);

/*
 * What the author of a restricted PDF allows (ISO 32000-1, table 22), and the tools that do just that to the
 * open document. Such a tool runs, and the document is written with the protection it has (ops/seal.ts). Tools
 * that are in none of these lists stay closed until the owner password unlocks the document.
 */
const FILL_TOOLS = new Set(['fill_form']); // bit 9, or 6
const COMMENT_TOOLS = new Set(['add_note', 'highlight_text', 'add_text_box_annotation']); // bit 6
const ASSEMBLE_TOOLS = new Set(['rotate_pages', 'delete_pages', 'move_pages', 'reorder_pages', 'reverse_pages', 'insert_blank_pages', 'duplicate_pages', 'set_outline']); // bit 11, or 4
const FIELD_TOOLS = new Set(['create_form_field', 'detect_form_fields']); // bits 4 and 6
const MODIFY_TOOLS = new Set(['add_text', 'add_image', 'add_shapes', 'add_stamp', 'add_watermark', 'add_header_footer', 'add_page_numbers', 'add_qr_code', 'add_link', 'link_toc', 'remove_annotations', 'crop_pages', 'resize_pages', 'set_metadata', 'add_attachment', 'remove_attachments']); // bit 4
const allowedBy = (name: string, r: Restrictions): { ok: boolean; what: string } | undefined =>
  FILL_TOOLS.has(name) ? { ok: r.fillingForms, what: 'filling in its form' }
    : COMMENT_TOOLS.has(name) ? { ok: r.annotating, what: 'adding comments' }
      : ASSEMBLE_TOOLS.has(name) ? { ok: r.documentAssembly, what: 'changing its pages or bookmarks' }
        : FIELD_TOOLS.has(name) ? { ok: r.modifying && r.annotating, what: 'adding form fields' }
          : MODIFY_TOOLS.has(name) ? { ok: r.modifying, what: 'changing its content' } : undefined;

/** What may be done to a restricted document without its owner password, in words. */
export function allowedInWords(r: Restrictions): string[] {
  return [r.fillingForms && 'its form may be filled in', r.annotating && 'comments may be added', r.documentAssembly && 'its pages may be turned, moved and deleted', r.modifying && 'its content may be changed', r.copying && 'its text may be copied', r.printing && 'it may be printed'].filter(Boolean) as string[];
}

/** Run a tool; on a restricted document whose author allows what this tool does, with the document open to it. */
/** What every call and every pipeline step must pass: the caller's allow-list, the read scope, the document's own restrictions. */
function gate(name: string, args: any, ctx: ToolContext): { error?: PdfToolError; args?: any } {
  if (ctx.allow && !ctx.allow(name)) return { error: new PdfToolError(`${name} is not available to this caller`) };
  const scoped = scopeArgs(name, args, ctx);
  if (scoped.error) return scoped;
  const locked = restrictedRefusal(name, scoped.args, ctx);
  return locked ? { error: locked } : { args: scoped.args };
}

/** For a tool that writes one output file: the file host, refusing to replace a file unless the call says overwrite=true. */
function askBeforeReplacing(t: ToolDef, args: any, ctx: ToolContext): ToolContext {
  const f = ctx.files;
  if (!t.output || !f || args?.overwrite) return ctx;
  return {
    ...ctx,
    files: {
      read: (p) => f.read(p),
      resolve: f.resolve ? (p) => f.resolve!(p) : undefined,
      list: f.list ? (d, re) => f.list!(d, re) : undefined,
      basename: (p) => f.basename(p),
      async write(p, bytes) {
        let exists = false;
        try { await f.read(p); exists = true; } catch { /* nothing there */ }
        if (exists) throw new PdfToolError(`"${p}" already exists`, { next: 'give another path, or pass overwrite=true to replace it' });
        return f.write(p, bytes);
      },
    },
  };
}

async function runTool(t: ToolDef, args: any, ctx: ToolContext): Promise<ToolResult> {
  ctx = askBeforeReplacing(t, args, ctx);
  const versions = REMOVES.has(t.name) ? new Map(ctx.ws.list().map((x) => [x.id, x.version])) : undefined;
  const res = await runAllowed(t, args, ctx);
  if (versions && !res.isError) for (const x of ctx.ws.list()) if (versions.has(x.id) && versions.get(x.id) !== x.version) contentRemoved.add(x);
  return res;
}
async function runAllowed(t: ToolDef, args: any, ctx: ToolContext): Promise<ToolResult> {
  if (!allowedBy(t.name, {} as Restrictions)) return t.run(args, ctx);
  let d: DocEntry | undefined;
  try { d = ctx.ws.get(args.doc); } catch { /* the tool says what is wrong */ }
  const r = d && restrictionsOf(d.bytes);
  return r && allowedBy(t.name, r)!.ok ? withPermission(d!.bytes, () => t.run(args, ctx)) : t.run(args, ctx);
}

/*
 * Tools that take content out of a document for good. When such a document is saved over its file, the old
 * file is NOT kept as <name>.bak.pdf by default: that copy would still hold what was just removed, lying next
 * to the cleaned file where it is easily sent along.
 */
const REMOVES = new Set(['redact', 'sanitize', 'remove_attachments']);
const contentRemoved = new WeakSet<DocEntry>();
/** Was content removed for good from this document in this session (redact, sanitize, remove_attachments)? */
export const removedContent = (d: DocEntry): boolean => contentRemoved.has(d);

/** Why a restricted document (restrict.ts) refuses this call, if it does. */
function restrictedRefusal(name: string, args: any, ctx: ToolContext): PdfToolError | undefined {
  const copies = COPY_TOOLS.has(name);
  if (allowedBy(name, {} as Restrictions)) {
    let d: DocEntry | undefined;
    try { d = ctx.ws.get(args.doc); } catch { return undefined; }
    const r = restrictionsOf(d.bytes), a = r && allowedBy(name, r)!;
    return a && !a.ok ? restrictedError(`"${d.name}" is restricted: its author does not allow ${a.what}`) : undefined;
  }
  if (!copies && !REWRITE_TOOLS.has(name)) return undefined;
  if (args.path && name === 'repair') return undefined; // repairs a file on disk, not the open document
  for (const ref of name === 'compare_documents' ? [args.a, args.b] : [args.doc]) {
    let d: DocEntry;
    try { d = ctx.ws.get(ref); } catch { continue; }
    const r = restrictionsOf(d.bytes);
    if (r && !(copies && r.copying)) return restrictedError(copies ? `"${d.name}" is restricted: its author does not allow copying its content` : undefined);
  }
  return undefined;
}

/** Apply ctx.readScope to a content tool call: returns an error, or the (narrowed) arguments. */
function scopeArgs(name: string, args: any, ctx: ToolContext): { error?: PdfToolError; args?: any } {
  const s = ctx.readScope;
  const kind = CONTENT_TOOLS[name];
  if (!s) return { args };
  if (s.images === false && IMAGE_TOOLS.has(name)) {
    return { error: new PdfToolError(`${name} is turned off: the user does not allow page images to be sent`, { next: 'work with get_text / search_text instead' }) };
  }
  if (WHOLE_TOOLS.has(name)) {
    for (const ref of name.startsWith('compare_') ? [args.a, args.b] : [args.doc]) {
      let w: DocEntry;
      try { w = ctx.ws.get(ref); } catch { continue; }
      const some = s.pages ? new Set(parsePages(s.pages, w.pageCount)).size < w.pageCount : false;
      if (some || (s.maxPages && w.pageCount > s.maxPages)) {
        return { error: new PdfToolError(`${name} reads the whole document, and the user allows only ${some ? `pages ${s.pages}` : `${s.maxPages} pages per call`}`, { next: 'work with get_text / search_text on the allowed pages, or ask the user to allow more' }) };
      }
    }
    return { args };
  }
  if (!kind) return { args };
  let d: DocEntry;
  try { d = ctx.ws.get(args.doc); } catch { return { args }; }
  const allowed = s.pages ? new Set(parsePages(s.pages, d.pageCount)) : undefined;
  const requested = kind === 'page' ? [Number(args.page) - 1] : parsePages(args.pages, d.pageCount);
  const inScope = allowed ? requested.filter((p) => allowed.has(p)) : requested;
  if (kind === 'page' && !inScope.length) {
    return { error: new PdfToolError(`Page ${args.page} is outside what the user allows to be read (pages ${s.pages})`, { next: 'ask the user to allow it, or work with the allowed pages' }) };
  }
  if (!inScope.length) return { error: new PdfToolError(`None of the requested pages may be read (allowed: ${s.pages})`, { next: 'ask the user to allow them' }) };
  if (s.maxPages && inScope.length > s.maxPages) {
    return { error: new PdfToolError(`This would read ${inScope.length} pages; the user allows at most ${s.maxPages} per call`, { next: `give pages (at most ${s.maxPages}), or ask the user to read more` }) };
  }
  if (kind === 'pages' && allowed && (inScope.length !== requested.length || args.pages === undefined)) {
    return { args: { ...args, pages: inScope.map((p) => p + 1).join(',') } };
  }
  return { args };
}

/** Files already backed up in this session (only the version before the first overwrite is kept). */
const backedUp = new Set<string>();
/** "a/sozlesme.pdf" → "a/sozlesme.bak.pdf" */
export function backupName(p: string): string {
  return /\.pdf$/i.test(p) ? p.replace(/\.pdf$/i, (m) => `.bak${m}`) : `${p}.bak.pdf`;
}
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Byte arrays whose signatures an earlier edit already invalidated (undo brings the old array back). */
const signaturesBroken = new WeakSet<Uint8Array>();

export async function callTool(name: string, rawArgs: unknown, ctx: ToolContext): Promise<ToolResult> {
  const t = toolMap.get(name);
  if (!t) {
    const near = closestTool(name);
    return errorResult(new PdfToolError(`Unknown tool "${name}"`, { next: near ? `did you mean ${near}?` : 'list_documents, open_pdf, get_text, render_page and save_pdf are the basics; the tool list has the rest' }));
  }
  rawArgs = onePage(t, rawArgs);
  try { refuseUnknown(t, rawArgs); } catch (e) { return errorResult(e as PdfToolError); }
  const parsed0 = t.input.safeParse(rawArgs ?? {});
  const scoped = parsed0.success ? gate(name, parsed0.data, ctx) : ctx.allow && !ctx.allow(name) ? gate(name, {}, ctx) : {};
  if (scoped.error) return errorResult(scoped.error);
  const parsed = parsed0.success ? { success: true as const, data: scoped.args } : parsed0;
  if (!parsed.success) {
    return errorResult(new PdfToolError(`Invalid arguments for ${name}: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`, { next: 'fix the listed arguments as the tool schema describes and call again' }));
  }
  // remember which documents were signed, to warn when an edit invalidates their signatures (#2)
  const before = new Map(ctx.ws.list().map((d) => [d.id, { version: d.version, bytes: d.bytes }]));
  try {
    const r = await runTool(t, parsed.data, ctx);
    if (ctx.readScope?.images === false && r.images?.length && (CONTENT_TOOLS[name] || IMAGE_TOOLS.has(name))) delete r.images;
    if (!r.isError) {
      for (const d of ctx.ws.list()) {
        const b = before.get(d.id);
        if (!b || b.version === d.version) continue;
        // signatures already broken by an earlier edit: no new warning
        if (signaturesBroken.has(b.bytes)) { signaturesBroken.add(d.bytes); continue; }
        const n = countSignatures(b.bytes);
        if (!n || isIncrementalOf(b.bytes, d.bytes)) continue;
        signaturesBroken.add(d.bytes);
        const warning = `⚠ "${d.name}" had ${n} digital signature${n === 1 ? '' : 's'}; this change rewrote the file, so ${n === 1 ? 'it is' : 'they are'} no longer valid. Undo restores ${n === 1 ? 'it' : 'them'}; to keep a valid signature, make edits before signing (timestamp_pdf and add_ltv keep signatures).`;
        r.text = `${r.text}\n${warning}`;
        r.warnings = [...(r.warnings ?? []), warning];
        r.signaturesInvalidated = (r.signaturesInvalidated ?? 0) + n;
      }
      // undo memory limit: say so when this call pushed old undo steps out
      for (const d of ctx.ws.list()) {
        const b = before.get(d.id);
        if (!b || !d.trimmedForSize) continue;
        const mb = Math.round(ctx.ws.maxHistoryBytes / 1048576);
        const warning = `Undo history of "${d.name}" was shortened: the undo steps of all open documents may take ${mb} MB together, so the ${d.trimmedForSize} oldest step${d.trimmedForSize === 1 ? ' was' : 's were'} dropped; ${d.history.length} undo step${d.history.length === 1 ? '' : 's'} remain. Set USTAPDF_UNDO_MB to keep more.`;
        d.trimmedForSize = 0;
        r.text = `${r.text}\n${warning}`;
        r.warnings = [...(r.warnings ?? []), warning];
      }
    }
    return r;
  } catch (e: any) {
    if (e instanceof PdfToolError) return errorResult(e);
    if (e instanceof RangeError && /call stack|Invalid (array|string|typed array) length|allocation failed/i.test(e.message)) return errorResult(new PdfToolError(`${name} could not work with this document: its parts refer to each other in a circle, or are nested or repeated beyond measure`, { why: 'the file is damaged, or was made to keep a program busy', next: 'the document is unchanged; repair writes it anew and may help' }));
    // an unexpected failure: usually a PDF construct the library does not handle
    return errorResult(new PdfToolError(`${name} failed: ${e?.message ?? e}`, { why: 'an unexpected problem, often an unusual or damaged structure in this PDF', next: 'the document is unchanged; try the step on fewer pages, or optimize the document first and retry; if it keeps failing, report it with the file at github.com/ustapdf/ustapdf/issues' }));
  }
}

/** Arguments the tool does not have are an error: dropped in silence, it would do something else than was asked. */
/** "page: 3" to a tool that takes "pages" can only mean that one page. */
function onePage<T>(t: ToolDef, args: T): T {
  const a = args as Record<string, unknown> | undefined;
  if (!a || typeof a !== 'object' || !('page' in a) || 'pages' in a || t.input.shape.page || !t.input.shape.pages || !(typeof a.page === 'number' || typeof a.page === 'string')) return args;
  const { page, ...rest } = a;
  return { ...rest, pages: String(page) } as T;
}

function refuseUnknown(t: ToolDef, args: unknown) {
  const extra = unknownArgs(t.input, args);
  if (!extra.length) return;
  const u = describeUnknown(t.name, extra);
  throw new PdfToolError(u.message, { next: u.next });
}

/** Error result: what failed, why (when known) and the next step, also as data.error. */
function errorResult(e: PdfToolError): ToolResult {
  return {
    isError: true,
    text: `${e.message}${e.why ? `\nWhy: ${e.why}` : ''}${e.next ? `\nNext: ${e.next}` : ''}`,
    data: { error: { message: e.message, why: e.why, next: e.next, ...(e.code ? { code: e.code } : {}) } },
  };
}

/** Nearest tool name to a mistyped one (edit distance ≤ 3, or a shared word). */
function closestTool(name: string): string | undefined {
  let best: string | undefined, bestD = 4;
  for (const t of tools) { const x = editDistance(name.toLowerCase(), t.name); if (x < bestD) { best = t.name; bestD = x; } }
  return best ?? tools.find((t) => name.toLowerCase().split(/[_\s-]+/).some((w) => w.length > 3 && t.name.includes(w)))?.name;
}

/** Tools usable in a given environment. */
export function availableTools(o: { files: boolean; engine: boolean; ocr?: boolean }): ToolDef[] {
  return tools.filter((t) => (o.files || !t.needsFiles) && (o.engine || !t.needsEngine) && (t.name !== 'ocr' || o.ocr !== false));
}

/** The tools most work is done with: what a client gets that cannot take the whole list (`--tools core`). */
export const CORE_TOOLS = [
  'open_pdf', 'save_pdf', 'list_documents', 'close_document', 'undo', 'get_info', 'get_text', 'search_text', 'render_page', 'find_sensitive_data', 'redact',
  'replace_text', 'add_text', 'highlight_text', 'list_form_fields', 'fill_form', 'merge_documents', 'extract_pages', 'delete_pages', 'rotate_pages', 'ocr',
  'convert_to_pdf', 'export_document',
];

/** A schema without the parts that say nothing: they cost an AI as much to read as the rest. */
export function slimSchema(s: unknown): any {
  if (Array.isArray(s)) return s.map(slimSchema);
  if (!s || typeof s !== 'object') return s;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) {
    if (k === '$schema' || (k === 'additionalProperties' && v === false) || ((k === 'maximum' || k === 'minimum') && Math.abs(v as number) === Number.MAX_SAFE_INTEGER)) continue;
    // the names of properties are not keywords
    out[k] = k === 'properties' ? Object.fromEntries(Object.entries(v as object).map(([n, p]) => [n, slimSchema(p)])) : k === 'default' || k === 'enum' || k === 'const' ? v : slimSchema(v);
  }
  return out;
}

/** JSON Schema for a tool's input (for LLM APIs that take raw JSON Schema). */
export function toolJsonSchema(t: ToolDef): Record<string, unknown> {
  const s = z.toJSONSchema(t.input, { target: 'draft-7', unrepresentable: 'any' }) as Record<string, unknown>;
  delete s.$schema;
  return s;
}

export { toBase64 };

/** Run the host's formal validator; never throws (returns the reason instead). */
async function runValidator(ctx: ToolContext, bytes: Uint8Array, profile: validation.ValidationProfile): Promise<{ report?: validation.ValidationReport; error?: string }> {
  if (!ctx.validator) return { error: 'this host has no veraPDF (use the MCP server or the desktop app)' };
  try {
    return { report: await ctx.validator.validate(bytes, profile) };
  } catch (e: any) {
    return { error: e?.message ?? String(e) };
  }
}
