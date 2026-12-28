/* Link a printed table of contents: find its "Title ..... 12" lines, work out which PDF page each printed page
 * number is, and add a link annotation on each line. Works for any document whose contents pages are plain text. */
import { buildLines } from './structure.js';
import { PDFArray, PDFDict, PDFName, PDFNumber, PDFString, PDFHexString } from '@cantoo/pdf-lib';
import type { Engine, PageText, TextItem } from '../engine.js';
import { pageFrame, parsePages, PdfToolError, round, uniqueSorted } from '../util.js';
import { load, save, loadToRead } from './common.js';

export interface TocEntry {
  /** page (1-based) of the contents line */
  page: number;
  /** line area, top-left coordinates */
  rect: { x: number; y: number; width: number; height: number };
  title: string;
  /** page number as printed ("12", "xiv") */
  printed: string;
  /** PDF page it leads to (1-based), when found */
  target?: number;
  /** how the target was found: page label, offset, or offset corrected by finding the title nearby */
  how?: 'label' | 'offset' | 'nearby';
  /** the title was found on the target page (true), was looked for and not found there (false), or is too short to look for (undefined) */
  verified?: boolean;
  /** already a link there: left as it is */
  linked?: boolean;
}

export interface TocLinkResult {
  bytes?: Uint8Array;
  tocPages: number[];
  entries: TocEntry[];
  linked: number;
  /** PDF page = printed number + offset, for arabic and roman numbers (when found) */
  offset?: number;
  /** lowest and highest offset met while following the contents (they differ when the book dropped pages) */
  offsetRange?: [number, number];
  romanOffset?: number;
}

export interface TocLinkOptions {
  /** contents pages; default: found automatically among the first pages */
  pages?: string;
  /** PDF page = printed + offset; default: found from page labels or by locating the titles */
  offset?: number;
  /** only report what would be linked */
  dryRun?: boolean;
}

/* ------------------------------------------------------------------ text helpers */

const ROMAN = /^[ivxlcdm]{1,8}$/i;

export function romanToInt(s: string): number | undefined {
  if (!ROMAN.test(s)) return undefined;
  const v: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };
  let n = 0;
  const t = s.toLowerCase();
  for (let i = 0; i < t.length; i++) {
    const a = v[t[i]], b = v[t[i + 1]] ?? 0;
    n += a < b ? -a : a;
  }
  return intToRoman(n) === t ? n : undefined; // reject non-canonical strings such as "iiii" or words like "mix"
}

function intToRoman(n: number): string {
  const t: [number, string][] = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
  let s = '';
  for (const [v, r] of t) while (n >= v) { s += r; n -= v; }
  return s;
}

/** Lower-case letters and digits only, so line breaks, hyphens, dot leaders and spacing do not matter. */
export function fold(s: string): string {
  return s.toLocaleLowerCase('tr').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/ı/g, 'i').replace(/[^\p{L}\p{N}]+/gu, '');
}

interface Row { items: TextItem[]; x: number; y: number; right: number; bottom: number; text: string }

/** A page's text as visual rows: the lines every other reader of structure uses (grouped by baseline, columns in reading order). */
function rows(pt: PageText): Row[] {
  return buildLines(pt).map((l) => ({ items: l.items, x: l.x0, y: l.y, right: l.x1, bottom: l.y + l.height, text: l.items.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim() }));
}

/** A contents line: some title, then (after spaces or dot leaders) a page number at the end. */
const ENTRY = /^(.*?\p{L}.*?)[\s.·…_\-–]*?\s*\b(\d{1,4}|[ivxlcdm]{1,8})$/iu;

function parseRow(r: Row): { title: string; printed: string } | undefined {
  const m = ENTRY.exec(r.text);
  if (!m) return undefined;
  const title = m[1].replace(/[\s.·…_]+$/u, '').trim();
  const printed = m[2];
  if (!/\d/.test(printed) && romanToInt(printed) === undefined) return undefined;
  // the number must stand apart from the title at the right end of the line
  const last = r.items[r.items.length - 1];
  if (!last.str.trim().endsWith(printed)) return undefined;
  if (fold(title).length < 2) return undefined;
  return { title, printed };
}

/* ------------------------------------------------------------------ page labels */

/** The /PageLabels number tree as one label per page ("xiv", "12", "A-3"). */
export async function pageLabels(bytes: Uint8Array): Promise<string[] | undefined> {
  const doc = await loadToRead(bytes);
  const root = doc.catalog.lookupMaybe(PDFName.of('PageLabels'), PDFDict);
  if (!root) return undefined;
  const ranges: { start: number; dict: PDFDict }[] = [];
  const seen = new Set<PDFDict>();
  const walk = (node: PDFDict, depth = 0) => {
    if (depth > 32 || seen.has(node)) return;
    seen.add(node);
    const nums = node.lookupMaybe(PDFName.of('Nums'), PDFArray);
    if (nums) for (let i = 0; i + 1 < nums.size(); i += 2) {
      const k = nums.lookup(i), d = nums.lookup(i + 1);
      if (k instanceof PDFNumber && d instanceof PDFDict) ranges.push({ start: k.asNumber(), dict: d });
    }
    const kids = node.lookupMaybe(PDFName.of('Kids'), PDFArray);
    if (kids) for (let i = 0; i < kids.size(); i++) { const k = kids.lookup(i); if (k instanceof PDFDict) walk(k, depth + 1); }
  };
  walk(root);
  if (!ranges.length) return undefined;
  ranges.sort((a, b) => a.start - b.start);
  const n = doc.getPageCount();
  const out: string[] = [];
  for (let p = 0; p < n; p++) {
    const r = [...ranges].reverse().find((x) => x.start <= p);
    if (!r) { out.push(String(p + 1)); continue; }
    const style = r.dict.lookupMaybe(PDFName.of('S'), PDFName)?.decodeText();
    const prefixObj = r.dict.lookup(PDFName.of('P'));
    const prefix = prefixObj instanceof PDFString || prefixObj instanceof PDFHexString ? prefixObj.decodeText() : '';
    const st = r.dict.lookupMaybe(PDFName.of('St'), PDFNumber)?.asNumber() ?? 1;
    const v = st + p - r.start;
    const num = style === 'D' ? String(v) : style === 'r' ? intToRoman(v) : style === 'R' ? intToRoman(v).toUpperCase()
      : style === 'a' || style === 'A' ? String.fromCharCode(97 + ((v - 1) % 26)).repeat(Math.floor((v - 1) / 26) + 1) : '';
    out.push(prefix + (style === 'A' ? num.toUpperCase() : num));
  }
  return out;
}

/* ------------------------------------------------------------------ main */

export async function linkTableOfContents(engine: Engine | undefined, bytes: Uint8Array, o: TocLinkOptions = {}): Promise<TocLinkResult> {
  if (!engine) throw new PdfToolError('Linking a table of contents needs the rendering engine, which is not available here', { next: 'use the UstaPDF MCP server or the editor, which include it' });
  const count = await engine.pageCount(bytes);
  const texts = new Map<number, PageText>();
  const text = async (p: number) => {
    let t = texts.get(p);
    if (!t) { t = await engine.pageText(bytes, p); texts.set(p, t); }
    return t;
  };
  const folded = new Map<number, string>();
  const foldedText = async (p: number) => {
    let f = folded.get(p);
    if (f === undefined) { f = fold((await text(p)).text); folded.set(p, f); }
    return f;
  };

  // 1. contents pages: given, or the first run of pages where most lines end in a page number
  const parsedRows = async (p: number) => rows(await text(p)).map((r) => ({ r, e: parseRow(r) }));
  let tocPages: number[];
  if (o.pages) tocPages = uniqueSorted(parsePages(o.pages, count)).map((i) => i + 1);
  else {
    tocPages = [];
    const limit = Math.min(count, Math.max(40, Math.ceil(count * 0.1)));
    for (let p = 1; p <= limit; p++) {
      const pr = await parsedRows(p);
      const nums = pr.flatMap((x) => (x.e && /^\d+$/.test(x.e.printed) ? [Number(x.e.printed)] : []));
      const hits = pr.filter((x) => x.e).length;
      // page numbers of a contents page rise (an invoice, a table of figures or an index does not read like that)
      let rising = 0;
      for (let k = 1; k < nums.length; k++) if (nums[k] >= nums[k - 1]) rising++;
      const ordered = nums.length < 2 || rising >= (nums.length - 1) * 0.7;
      // the last page of the contents may hold only a line or two
      const isToc = ordered && hits >= pr.length * 0.3 && (hits >= 4 || (tocPages.length > 0 && hits >= 1));
      if (isToc) tocPages.push(p);
      else if (tocPages.length) break; // the contents ended
    }
    if (!tocPages.length) throw new PdfToolError('No table of contents found in the first pages', { next: 'pass pages (e.g. "3-8") if the contents are elsewhere' });
  }

  // 2. its entries
  const entries: TocEntry[] = [];
  for (const p of tocPages) {
    const pr = await parsedRows(p);
    // page numbers are aligned on the right: a line whose "number" ends elsewhere ("… Cytochrome c") is a wrapped title
    const ends = pr.filter((x) => x.e).map((x) => x.r.right);
    const tol = (x: { r: Row }) => Math.max(3, (x.r.bottom - x.r.y) * 0.6);
    const aligned = (x: { r: Row }) => ends.filter((r) => Math.abs(r - x.r.right) <= tol(x)).length >= 3;
    const anyAligned = pr.some((x) => x.e && aligned(x));
    pr.forEach((x, i) => {
      const { r, e } = x;
      if (!e || (anyAligned && !aligned(x))) return;
      // a title wrapped over two lines: the line above is part of it when it has no page number and this line is
      // indented further (an author line under a chapter title is not)
      const prev = pr[i - 1];
      const wrapped = prev && (!prev.e || (anyAligned && !aligned(prev))) && r.y - prev.r.bottom < (r.bottom - r.y) * 0.8 && r.x > prev.r.x + 2;
      const top = wrapped ? prev.r : r;
      const left = Math.min(r.x, top.x);
      entries.push({
        page: p,
        rect: { x: round(left), y: round(top.y), width: round(Math.max(r.right, top.right) - left), height: round(r.bottom - top.y) },
        title: wrapped ? `${prev.r.text} ${e.title}` : e.title,
        printed: e.printed,
      });
    });
  }
  if (!entries.length) throw new PdfToolError(`No contents lines (title … page number) found on page(s) ${tocPages.join(', ')}`);

  // 3. printed number → PDF page: page labels, the given offset, or an offset found by locating titles
  const value = (e: TocEntry) => (/^\d+$/.test(e.printed) ? Number(e.printed) : romanToInt(e.printed));
  const isRoman = (e: TocEntry) => !/^\d+$/.test(e.printed);
  const labels = o.offset === undefined ? await pageLabels(bytes) : undefined;
  const hasTitle = async (p: number, title: string) => {
    if (p < 1 || p > count) return false;
    const f = fold(title).slice(0, 40);
    return f.length >= 4 && (await foldedText(p)).includes(f);
  };
  const findOffset = async (group: TocEntry[]): Promise<number | undefined> => {
    // the first titles of the contents vote for every offset at which they appear (a title may also appear in running
    // heads or other text, but only the true offset collects votes from most of them)
    const sample = group.filter((e) => fold(e.title).length >= (group.length < 10 ? 5 : 10)).slice(0, 12);
    const votes = new Map<number, number>();
    const maxOff = Math.min(count, 300);
    for (const e of sample) {
      const v = value(e)!;
      for (let off = -5; off <= maxOff; off++) {
        const p = v + off;
        if (p < 1 || p > count || tocPages.includes(p)) continue;
        if (await hasTitle(p, e.title)) votes.set(off, (votes.get(off) ?? 0) + 1);
      }
    }
    const best = [...votes].sort((a, b) => b[1] - a[1] || Math.abs(a[0]) - Math.abs(b[0]))[0];
    return best && best[1] >= Math.max(Math.min(2, sample.length), Math.ceil(sample.length * 0.3)) ? best[0] : undefined;
  };
  /** Follow the contents in order: each title is looked for near where the current offset puts it, and where it is
   *  found the offset follows (e-books often drop blank pages, so the offset drifts through the book). */
  const track = async (group: TocEntry[], start: number, search: boolean) => {
    let cur = start, last = 0, prev = -Infinity;
    const seen: number[] = [];
    for (const e of group) {
      const v = value(e)!;
      // numbering starts again (a list of figures after the contents): search from the start again
      if (v < prev) { cur = start; last = 0; }
      prev = v;
      const expected = v + cur;
      let hit: number | undefined;
      if (search && fold(e.title).length >= 5) {
        for (let d = 0; d <= 10 && hit === undefined; d++) {
          for (const p of d ? [expected - d, expected + d] : [expected]) {
            if (p >= Math.max(1, last) && p <= count && !tocPages.includes(p) && (await hasTitle(p, e.title))) { hit = p; break; }
          }
        }
      }
      const target = hit ?? expected;
      if (target < 1 || target > count) continue;
      e.target = target;
      e.how = hit !== undefined && hit !== v + start ? 'nearby' : 'offset';
      // found where it points, or only placed there by its page number: the two must not look the same
      e.verified = fold(e.title).length < 5 ? undefined : hit !== undefined ? true : search ? false : await hasTitle(target, e.title);
      if (hit !== undefined) cur = hit - v;
      seen.push(cur);
      last = Math.max(last, target);
    }
    return seen;
  };
  const arabic = entries.filter((e) => !isRoman(e));
  const roman = entries.filter(isRoman);
  let offset = o.offset, romanOffset: number | undefined;
  let offsetRange: [number, number] | undefined;
  let useLabels = false;
  if (labels) {
    for (const e of entries) {
      const i = labels.findIndex((l) => l.toLowerCase() === e.printed.toLowerCase());
      if (i >= 0) { e.target = i + 1; e.how = 'label'; }
    }
    // labels are trusted only when the titles are found where they point (some files label pages 1…n regardless)
    const sample = entries.filter((e) => e.target && fold(e.title).length >= 5).slice(0, 12);
    let ok = 0;
    for (const e of sample) if (await hasTitle(e.target!, e.title)) ok++;
    useLabels = sample.length > 0 && ok >= Math.max(1, Math.ceil(sample.length * 0.3));
    if (!useLabels) for (const e of entries) { e.target = undefined; e.how = undefined; }
    else for (const e of entries) if (e.target) e.verified = fold(e.title).length < 5 ? undefined : await hasTitle(e.target, e.title);
  }
  if (!useLabels) {
    // a given offset is for the arabic numbers; roman front matter keeps its own, found automatically
    if (o.offset === undefined) offset = arabic.length ? await findOffset(arabic) : undefined;
    romanOffset = roman.length ? await findOffset(roman) : undefined;
    if (offset !== undefined) {
      const seen = await track(arabic, offset, o.offset === undefined);
      if (seen.length) offsetRange = [Math.min(...seen), Math.max(...seen)];
    }
    if (romanOffset !== undefined) await track(roman, romanOffset, true);
  }

  // 4. links, except where the line already has one
  const doc = await load(bytes);
  let linked = 0;
  for (const p of tocPages) {
    const page = doc.getPage(p - 1);
    const f = pageFrame(page);
    const existing: number[][] = [];
    const arr = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (arr) for (let k = 0; k < arr.size(); k++) {
      const d = arr.lookup(k);
      if (d instanceof PDFDict && d.lookupMaybe(PDFName.of('Subtype'), PDFName)?.decodeText() === 'Link') {
        const r = d.lookupMaybe(PDFName.of('Rect'), PDFArray);
        if (r) existing.push(r.asArray().map((x) => (x as PDFNumber).asNumber()));
      }
    }
    for (const e of entries.filter((x) => x.page === p && x.target)) {
      const user = f.rectToUser(e.rect.x, e.rect.y, e.rect.width, e.rect.height);
      const [x1, y1, x2, y2] = user;
      const cy = (y1 + y2) / 2;
      if (existing.some((r) => cy >= Math.min(r[1], r[3]) && cy <= Math.max(r[1], r[3]) && Math.min(x2, Math.max(r[0], r[2])) > Math.max(x1, Math.min(r[0], r[2])))) { e.linked = true; continue; }
      if (o.dryRun) continue;
      const ref = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: user, Border: [0, 0, 0], F: 4, Dest: [doc.getPage(e.target! - 1).ref, 'Fit'] }));
      page.node.addAnnot(ref);
      linked++;
    }
  }
  return { bytes: o.dryRun || !linked ? undefined : await save(doc), tocPages, entries, linked, offset: labels ? undefined : offset, offsetRange, romanOffset: labels ? undefined : romanOffset };
}
