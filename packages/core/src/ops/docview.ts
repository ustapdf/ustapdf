/*
 * The document as a whole: page labels (i, ii, 1, 2, A-1…), how it opens (panel, layout, page,
 * zoom), the fonts it uses, where to cut it (at bookmarks, by file size), and taking watermarks,
 * headers and footers off again.
 */
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFOperator, PDFPage, PDFStream, PDFString } from '@cantoo/pdf-lib';
import { parsePages, PdfToolError, uniqueSorted } from '../util.js';
import { load, save, loadToRead } from './common.js';
import { parseContent } from './contentstream.js';
import { getOutline, type OutlineItem } from './document.js';
import { pageContent, setPageContent } from './glyphs.js';
import { extractPages } from './pages.js';

const N = (k: string) => PDFName.of(k);
const str = (o: unknown): string | undefined => (o instanceof PDFString || o instanceof PDFHexString || o instanceof PDFName ? o.decodeText() : undefined);

/* ------------------------------------------------------------------ page labels */

export const LABEL_STYLES = { decimal: 'D', roman: 'r', ROMAN: 'R', letters: 'a', LETTERS: 'A', none: '' } as const;
export interface LabelRange { from: number; style?: keyof typeof LABEL_STYLES; prefix?: string; start?: number }

/** Number the pages as the document itself does: each range starts at a page and runs to the next range. No ranges: back to 1, 2, 3. */
export async function setPageLabels(bytes: Uint8Array, ranges: LabelRange[]): Promise<Uint8Array> {
  const doc = await load(bytes);
  const count = doc.getPageCount();
  if (!ranges.length) { doc.catalog.delete(N('PageLabels')); return save(doc); }
  const sorted = [...ranges].sort((a, b) => a.from - b.from);
  for (const r of sorted) if (!Number.isInteger(r.from) || r.from < 1 || r.from > count) throw new PdfToolError(`A label range starts at page ${r.from}; the document has pages 1-${count}`);
  if (new Set(sorted.map((r) => r.from)).size !== sorted.length) throw new PdfToolError('Two label ranges start at the same page');
  const nums: unknown[] = [];
  // the first range must start at the first page: pages before it keep plain numbers
  if (sorted[0].from > 1) nums.push(0, doc.context.obj({ S: 'D' }));
  for (const r of sorted) {
    const d: Record<string, unknown> = {};
    const s = LABEL_STYLES[r.style ?? 'decimal'];
    if (s) d.S = s;
    if (r.prefix) d.P = PDFHexString.fromText(r.prefix);
    if (r.start !== undefined && r.start !== 1) d.St = Math.max(1, Math.floor(r.start));
    nums.push(r.from - 1, doc.context.obj(d as any));
  }
  doc.catalog.set(N('PageLabels'), doc.context.obj({ Nums: nums as any }));
  return save(doc);
}

/* ------------------------------------------------------------------ how the document opens */

const PANELS = { none: 'UseNone', bookmarks: 'UseOutlines', thumbnails: 'UseThumbs', attachments: 'UseAttachments', layers: 'UseOC', fullscreen: 'FullScreen' } as const;
const LAYOUTS = { single: 'SinglePage', continuous: 'OneColumn', two: 'TwoPageLeft', twoContinuous: 'TwoColumnLeft', twoCover: 'TwoPageRight', twoCoverContinuous: 'TwoColumnRight' } as const;
export const OPEN_PANELS = Object.keys(PANELS) as (keyof typeof PANELS)[];
export const OPEN_LAYOUTS = Object.keys(LAYOUTS) as (keyof typeof LAYOUTS)[];
export interface OpenView {
  panel?: keyof typeof PANELS; layout?: keyof typeof LAYOUTS;
  /** the page shown first */
  page?: number;
  /** fit (whole page), width, actual (100 %), or a percentage */
  zoom?: 'fit' | 'width' | 'actual' | number;
  showTitle?: boolean; fitWindow?: boolean; centerWindow?: boolean; hideToolbar?: boolean; hideMenubar?: boolean;
}
const PREFS: [keyof OpenView, string][] = [['showTitle', 'DisplayDocTitle'], ['fitWindow', 'FitWindow'], ['centerWindow', 'CenterWindow'], ['hideToolbar', 'HideToolbar'], ['hideMenubar', 'HideMenubar']];

function readOpenView(doc: PDFDocument): OpenView {
  const cat = doc.catalog, out: OpenView = {};
  const find = <T extends Record<string, string>>(map: T, v: string | undefined) => (Object.keys(map) as (keyof T)[]).find((k) => map[k] === v);
  out.panel = find(PANELS, str(cat.lookup(N('PageMode'))));
  out.layout = find(LAYOUTS, str(cat.lookup(N('PageLayout'))));
  const oa = cat.lookup(N('OpenAction'));
  const dest = oa instanceof PDFArray ? oa : oa instanceof PDFDict && str(oa.lookup(N('S'))) === 'GoTo' ? oa.lookup(N('D')) : undefined;
  if (dest instanceof PDFArray && dest.size() >= 2) {
    const target = dest.get(0);
    const idx = target instanceof PDFNumber ? target.asNumber() : doc.getPages().findIndex((p) => p.ref === target);
    if (idx >= 0) out.page = idx + 1;
    const kind = str(dest.get(1));
    if (kind === 'Fit' || kind === 'FitB') out.zoom = 'fit';
    else if (kind === 'FitH' || kind === 'FitBH') out.zoom = 'width';
    else if (kind === 'XYZ') { const z = dest.size() > 4 ? dest.lookup(4) : undefined; const v = z instanceof PDFNumber ? z.asNumber() : 0; if (v > 0) out.zoom = Math.abs(v - 1) < 0.001 ? 'actual' : Math.round(v * 100); }
  }
  const vp = cat.lookup(N('ViewerPreferences'));
  if (vp instanceof PDFDict) for (const [k, key] of PREFS) { const v = vp.lookup(N(key)); if (v !== undefined && String(v) === 'true') (out as any)[k] = true; }
  for (const k of Object.keys(out) as (keyof OpenView)[]) if (out[k] === undefined) delete out[k];
  return out;
}

export async function getOpenView(bytes: Uint8Array): Promise<OpenView> {
  return readOpenView(await loadToRead(bytes));
}

/** Say how readers should open the document. Only what is given changes; reset clears everything first. */
export async function setOpenView(bytes: Uint8Array, o: OpenView & { reset?: boolean }): Promise<{ bytes: Uint8Array; view: OpenView }> {
  const doc = await load(bytes);
  const cat = doc.catalog;
  if (o.reset) {
    cat.delete(N('PageMode')); cat.delete(N('PageLayout'));
    // an opening action that runs a script is not ours to drop here (sanitize does that): only a "go to" is
    const oa = cat.lookup(N('OpenAction'));
    if (oa instanceof PDFArray || (oa instanceof PDFDict && str(oa.lookup(N('S'))) === 'GoTo')) cat.delete(N('OpenAction'));
    const vp = cat.lookup(N('ViewerPreferences'));
    if (vp instanceof PDFDict) { for (const [, key] of PREFS) vp.delete(N(key)); if (!vp.keys().length) cat.delete(N('ViewerPreferences')); }
  }
  if (o.panel) cat.set(N('PageMode'), N(PANELS[o.panel]));
  if (o.layout) cat.set(N('PageLayout'), N(LAYOUTS[o.layout]));
  if (o.page !== undefined || o.zoom !== undefined) {
    const cur = readOpenView(doc);
    const page = o.page ?? cur.page ?? 1, zoom = o.zoom ?? cur.zoom;
    if (!Number.isInteger(page) || page < 1 || page > doc.getPageCount()) throw new PdfToolError(`The document has pages 1-${doc.getPageCount()}`);
    const oa = cat.lookup(N('OpenAction'));
    if (oa instanceof PDFDict && str(oa.lookup(N('S'))) !== 'GoTo') throw new PdfToolError('The document runs an action when it opens (a script or the like); remove it with sanitize first', { next: 'sanitize, then set_open_view again' });
    const ref = doc.getPage(page - 1).ref;
    const dest = zoom === 'fit' ? [ref, N('Fit')] : zoom === 'width' ? [ref, N('FitH'), null] : [ref, N('XYZ'), null, null, zoom === undefined ? null : zoom === 'actual' ? 1 : Math.min(64, Math.max(0.08, Number(zoom) / 100))];
    cat.set(N('OpenAction'), doc.context.obj(dest as any));
  }
  const flags = PREFS.filter(([k]) => o[k] !== undefined);
  if (flags.length) {
    let vp = cat.lookup(N('ViewerPreferences'));
    if (!(vp instanceof PDFDict)) { vp = doc.context.obj({}); cat.set(N('ViewerPreferences'), vp); }
    for (const [k, key] of flags) { if (o[k]) (vp as PDFDict).set(N(key), doc.context.obj(true)); else (vp as PDFDict).delete(N(key)); }
    if (!(vp as PDFDict).keys().length) cat.delete(N('ViewerPreferences'));
  }
  const view = readOpenView(doc);
  return { bytes: await save(doc), view };
}

/** The open view in words, for a report. */
export function describeOpenView(v: OpenView): string {
  const parts = [v.page ? `page ${v.page}` : '', v.zoom !== undefined ? (typeof v.zoom === 'number' ? `${v.zoom} %` : v.zoom === 'fit' ? 'whole page' : v.zoom === 'width' ? 'page width' : '100 %') : '', v.layout ? `layout ${v.layout}` : '',
    v.panel ? (v.panel === 'fullscreen' ? 'full screen' : `panel ${v.panel}`) : '', ...PREFS.filter(([k]) => v[k]).map(([k]) => k)].filter(Boolean);
  return parts.join(', ');
}

/* ------------------------------------------------------------------ fonts */

export interface FontUse { name: string; type: string; embedded: boolean; subset: boolean; encoding?: string; pages: number[] }

/** The fonts the pages use: kind, whether the font file is inside the document, and on which pages. */
export async function listFonts(bytes: Uint8Array, pages?: string): Promise<FontUse[]> {
  const doc = await loadToRead(bytes);
  const found = new Map<PDFDict, FontUse>();
  const note = (d: PDFDict, page: number) => {
    let f = found.get(d);
    if (!f) {
      const base = str(d.lookup(N('BaseFont'))) ?? str(d.lookup(N('Name'))) ?? '(unnamed)';
      let type = str(d.lookup(N('Subtype'))) ?? '?';
      let desc = d.lookup(N('FontDescriptor'));
      if (type === 'Type0') {
        const kids = d.lookup(N('DescendantFonts'));
        const k = kids instanceof PDFArray ? kids.lookup(0) : undefined;
        if (k instanceof PDFDict) { type = `Type0 (${str(k.lookup(N('Subtype'))) === 'CIDFontType2' ? 'TrueType' : 'CFF'})`; desc = k.lookup(N('FontDescriptor')); }
      }
      const embedded = type === 'Type3' || (desc instanceof PDFDict && ['FontFile', 'FontFile2', 'FontFile3'].some((k) => desc.has(N(k))));
      const enc = d.lookup(N('Encoding'));
      f = { name: base.replace(/^[A-Z]{6}\+/, ''), type, embedded, subset: /^[A-Z]{6}\+/.test(base), encoding: enc instanceof PDFName ? enc.decodeText() : enc instanceof PDFDict ? 'custom' : undefined, pages: [] };
      found.set(d, f);
    }
    if (!f.pages.includes(page)) f.pages.push(page);
  };
  const seen = new Map<PDFDict, number>();
  const walk = (res: PDFDict | undefined, page: number, depth: number) => {
    if (!res || depth > 6) return;
    const fonts = res.lookup(N('Font'));
    if (fonts instanceof PDFDict) for (const k of fonts.keys()) { const d = fonts.lookup(k); if (d instanceof PDFDict) note(d, page); }
    const xo = res.lookup(N('XObject'));
    if (xo instanceof PDFDict) for (const k of xo.keys()) {
      const s = xo.lookup(k);
      const d = s instanceof PDFStream ? s.dict : undefined;
      if (!d || str(d.lookup(N('Subtype'))) !== 'Form') continue;
      if (seen.get(d) === page) continue;
      seen.set(d, page);
      const r = d.lookup(N('Resources'));
      walk(r instanceof PDFDict ? r : undefined, page, depth + 1);
    }
  };
  for (const i of uniqueSorted(parsePages(pages, doc.getPageCount()))) {
    const page = doc.getPage(i);
    walk(page.node.Resources(), i + 1, 0);
    // text of form fields and comments is drawn by their appearances
    const annots = page.node.Annots();
    for (let k = 0; annots && k < annots.size(); k++) {
      const a = annots.lookup(k);
      const ap = a instanceof PDFDict ? a.lookup(N('AP')) : undefined;
      const n = ap instanceof PDFDict ? ap.lookup(N('N')) : undefined;
      const r = n instanceof PDFStream ? n.dict.lookup(N('Resources')) : undefined;
      if (r instanceof PDFDict) walk(r, i + 1, 1);
    }
  }
  // the same font put in by several edits is one font to the reader
  const merged = new Map<string, FontUse>();
  for (const f of found.values()) {
    const k = `${f.name}|${f.type}|${f.embedded}|${f.subset}|${f.encoding ?? ''}`, m = merged.get(k);
    if (m) m.pages = [...new Set([...m.pages, ...f.pages])].sort((a, b) => a - b); else merged.set(k, f);
  }
  return [...merged.values()].sort((a, b) => a.name.localeCompare(b.name) || a.type.localeCompare(b.type));
}

/* ------------------------------------------------------------------ where to cut */

export interface Cut { pages: string; title?: string }

/** One part per bookmark of the given depth (1 = top level): from its page to the page before the next one. Pages before the first bookmark are a part of their own. */
export async function cutsAtBookmarks(bytes: Uint8Array, level = 1): Promise<Cut[]> {
  const outline = await getOutline(bytes);
  const count = (await loadToRead(bytes)).getPageCount();
  const marks: { page: number; title: string }[] = [];
  const walk = (items: OutlineItem[], depth: number) => { for (const it of items) { if (it.page && depth <= level) marks.push({ page: it.page, title: it.title }); if (it.children && depth < level) walk(it.children, depth + 1); } };
  walk(outline, 1);
  const starts = marks.filter((m) => m.page >= 1 && m.page <= count).sort((a, b) => a.page - b.page).filter((m, i, all) => i === 0 || m.page !== all[i - 1].page);
  if (!starts.length) throw new PdfToolError('The document has no bookmarks that lead to a page', { next: 'split by ranges, or add bookmarks with set_outline first' });
  const cuts: Cut[] = [];
  if (starts[0].page > 1) cuts.push({ pages: `1-${starts[0].page - 1}` });
  starts.forEach((m, i) => { const end = (starts[i + 1]?.page ?? count + 1) - 1; cuts.push({ pages: end > m.page ? `${m.page}-${end}` : String(m.page), title: m.title }); });
  return cuts;
}

/** Parts that each stay under a file size: as many whole pages as fit. A page larger than the limit is a part of its own (listed in `over`). */
export async function cutsBySize(bytes: Uint8Array, maxBytes: number): Promise<{ cuts: Cut[]; over: number[] }> {
  const count = (await loadToRead(bytes)).getPageCount();
  const size = async (a: number, b: number) => (await extractPages(bytes, a === b ? String(a) : `${a}-${b}`)).length;
  const cuts: Cut[] = [], over: number[] = [];
  let start = 1, guess = Math.max(1, Math.floor(count * (maxBytes / Math.max(1, bytes.length))));
  while (start <= count) {
    // the largest end that fits: widen from a guess, then narrow between a fit and a miss
    let lo = start - 1, hi = count + 1, end = Math.min(count, start + guess - 1);
    while (hi - lo > 1) {
      if (await size(start, end) <= maxBytes) { lo = end; end = Math.min(hi - 1, Math.max(end + 1, start + (end - start + 1) * 2 - 1)); } else { hi = end; end = lo + Math.max(1, Math.floor((hi - lo) / 2)); }
      if (lo === count) break;
    }
    if (lo < start) { over.push(start); lo = start; }
    cuts.push({ pages: lo > start ? `${start}-${lo}` : String(start) });
    guess = lo - start + 1;
    start = lo + 1;
  }
  return { cuts, over };
}

/* ------------------------------------------------------------------ watermarks, headers and footers as removable marks */

export type MarkKind = 'watermark' | 'header' | 'footer';
const SUBTYPE: Record<MarkKind, string> = { watermark: 'Watermark', header: 'Header', footer: 'Footer' };

/** Open a removable mark on the page: what is drawn until endMark() is an artifact of that kind (as Acrobat writes its own). */
export function beginMark(page: PDFPage, kind: MarkKind) {
  page.pushOperators(PDFOperator.of('BDC' as any, [N('Artifact'), `<</Type /Pagination /Subtype /${SUBTYPE[kind]}>>`]));
}
export function endMark(page: PDFPage) {
  page.pushOperators(PDFOperator.of('EMC' as any));
}

/** Take watermarks, headers and footers off the pages: those put there by this program (0.9 and later) or by Acrobat, which mark them as such. */
export async function removePageMarks(bytes: Uint8Array, o: { kinds?: MarkKind[]; pages?: string } = {}): Promise<{ bytes: Uint8Array; removed: Record<MarkKind, number>; pages: number[] }> {
  const doc = await load(bytes);
  const kinds = o.kinds?.length ? o.kinds : (Object.keys(SUBTYPE) as MarkKind[]);
  const removed: Record<MarkKind, number> = { watermark: 0, header: 0, footer: 0 };
  const pagesTouched: number[] = [];
  for (const i of uniqueSorted(parsePages(o.pages, doc.getPageCount()))) {
    const page = doc.getPage(i);
    const props = page.node.Resources()?.lookup(N('Properties'));
    const kindOf = (operands: { kind: string; text: string }[]): MarkKind | undefined => {
      if (operands[0]?.text.replace(/^\//, '') !== 'Artifact' || !operands[1]) return undefined;
      let sub: string | undefined;
      if (operands[1].kind === 'dict') sub = /\/Subtype\s*\/(\w+)/.exec(operands[1].text)?.[1];
      else if (operands[1].kind === 'name' && props instanceof PDFDict) { const d = props.lookup(N(operands[1].text.replace(/^\//, ''))); sub = d instanceof PDFDict ? str(d.lookup(N('Subtype'))) : undefined; }
      return (Object.keys(SUBTYPE) as MarkKind[]).find((k) => SUBTYPE[k] === sub);
    };
    let src: string;
    try { src = pageContent(doc, page); } catch { continue; }
    if (!/\/Artifact\b/.test(src)) continue;
    const out: string[] = [];
    let depth = 0, hit = false;
    for (const op of parseContent(src)) {
      if (depth) { if (op.op === 'BDC' || op.op === 'BMC') depth++; else if (op.op === 'EMC') depth--; continue; }
      if (op.op === 'BDC') { const k = kindOf(op.operands); if (k && kinds.includes(k)) { depth = 1; removed[k]++; hit = true; continue; } }
      out.push(op.raw);
    }
    // an unbalanced mark would take the rest of the page with it: leave such a page alone
    if (!hit || depth) continue;
    setPageContent(doc, page, out.join('\n'));
    pagesTouched.push(i + 1);
  }
  return { bytes: await save(doc), removed, pages: pagesTouched };
}

