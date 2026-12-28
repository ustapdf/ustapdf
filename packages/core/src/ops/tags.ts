/*
 * The structure tree of a tagged PDF, as a list a person can read and change: what each tag is,
 * the words it holds, and its place in the reading order.
 */
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRef, PDFString } from '@cantoo/pdf-lib';
import { PdfToolError } from '../util.js';
import { load, loadToRead, save } from './common.js';
import { pageGlyphs } from './glyphs.js';

const N = (s: string) => PDFName.of(s);
const nameOf = (v: unknown) => (v instanceof PDFName ? v.decodeText() : undefined);
const strOf = (v: unknown) => (v instanceof PDFString || v instanceof PDFHexString ? v.decodeText() : undefined);

/** Tags a structure element may be given (PDF 1.7 standard structure types). */
export const TAG_TYPES = ['Document', 'Part', 'Art', 'Sect', 'Div', 'BlockQuote', 'Caption', 'TOC', 'TOCI', 'Index', 'NonStruct', 'Private',
  'H', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'P', 'L', 'LI', 'Lbl', 'LBody', 'Table', 'TR', 'TH', 'TD', 'THead', 'TBody', 'TFoot',
  'Span', 'Quote', 'Note', 'Reference', 'BibEntry', 'Code', 'Link', 'Annot', 'Figure', 'Formula', 'Form'] as const;

export interface TagInfo {
  /** where it is in the tree: the index among its parent's tags at every level, e.g. "0.2.1" */
  id: string;
  depth: number;
  /** the standard type it stands for (through the document's role map) */
  type: string;
  /** its own name in the file, when that is not a standard type */
  role?: string;
  page?: number;
  /** the words it holds itself (not those of the tags inside it) */
  text?: string;
  alt?: string;
  actualText?: string;
  title?: string;
  lang?: string;
  /** tags directly inside it */
  children: number;
}

interface Elem { dict: PDFDict; ref?: PDFRef; parent?: Elem; kids: Elem[]; id: string; depth: number }

function tree(doc: PDFDocument): { root: PDFDict; top: Elem[]; all: Elem[] } {
  const root = doc.catalog.lookupMaybe(N('StructTreeRoot'), PDFDict);
  if (!root) throw new PdfToolError('The document is not tagged', { next: 'run auto_tag first' });
  const all: Elem[] = [];
  const seen = new Set<PDFDict>();
  const kidsOf = (holder: PDFDict, parent: Elem | undefined, depth: number): Elem[] => {
    const k = holder.lookup(N('K'));
    const raw = holder.get(N('K'));
    const list: { ref?: PDFRef; dict: PDFDict }[] = [];
    const add = (o: unknown) => {
      const d = o instanceof PDFRef ? doc.context.lookup(o) : o;
      if (!(d instanceof PDFDict) || seen.has(d)) return;
      const ty = nameOf(d.get(N('Type')));
      if (ty === 'MCR' || ty === 'OBJR' || !d.has(N('S'))) return;
      seen.add(d);
      list.push({ ref: o instanceof PDFRef ? o : undefined, dict: d });
    };
    if (k instanceof PDFArray) for (const x of k.asArray()) add(x); else add(raw);
    return list.map((x, i) => {
      const e: Elem = { dict: x.dict, ref: x.ref, parent, kids: [], id: parent ? `${parent.id}.${i}` : String(i), depth };
      all.push(e);
      if (depth < 200) e.kids = kidsOf(x.dict, e, depth + 1);
      return e;
    });
  };
  const top = kidsOf(root, undefined, 0);
  return { root, top, all };
}

/** The words of every marked-content sequence of a page, by its MCID. */
function pageWords(doc: PDFDocument, pageIndex: number): Map<number, string> {
  const out = new Map<number, string>();
  let pg: ReturnType<typeof pageGlyphs>;
  try { pg = pageGlyphs(doc, doc.getPage(pageIndex)); } catch { return out; }
  const stack: (number | undefined)[] = [];
  let last: { x1: number; baseline: number; size: number } | undefined;
  pg.ops.forEach((op, k) => {
    if (op.op === 'BDC' || op.op === 'BMC') {
      const m = op.op === 'BDC' ? /\/MCID\s+(\d+)/.exec(op.operands[1]?.text ?? '') : null;
      stack.push(m ? Number(m[1]) : undefined);
      return;
    }
    if (op.op === 'EMC') { stack.pop(); return; }
    const show = pg.shows.get(k);
    if (!show) return;
    const id = [...stack].reverse().find((x) => x !== undefined);
    if (id === undefined) return;
    let s = out.get(id) ?? '';
    for (const g of show.glyphs) {
      const ch = show.font.unicode?.(g.code) ?? '';
      if (last && s && !/\s$/.test(s) && !/^\s/.test(ch) && (Math.abs(g.baseline - last.baseline) > last.size * 0.5 || g.x0 - last.x1 > last.size * 0.22)) s += ' ';
      s += ch;
      last = { x1: g.x1, baseline: g.baseline, size: g.size };
    }
    out.set(id, s);
  });
  return out;
}

/** The tags of the document in reading order. `text`: with the words each tag holds (default true). */
export async function listTags(bytes: Uint8Array, o: { text?: boolean; pages?: number[] } = {}): Promise<TagInfo[]> {
  const doc = await loadToRead(bytes);
  const { root, all } = tree(doc);
  const roleMap = root.lookupMaybe(N('RoleMap'), PDFDict);
  const pages = doc.getPages();
  const pageOf = (v: unknown) => (v instanceof PDFRef ? pages.findIndex((p) => p.ref === v) : -1);
  const words = new Map<number, Map<number, string>>();
  const wordsOf = (pi: number) => { let w = words.get(pi); if (!w) words.set(pi, (w = pageWords(doc, pi))); return w; };
  const std = new Set<string>(TAG_TYPES);
  const out: TagInfo[] = [];
  for (const e of all) {
    const s = nameOf(e.dict.get(N('S'))) ?? '?';
    let type = s;
    for (let i = 0; i < 8 && !std.has(type); i++) { const m = nameOf(roleMap?.get(N(type))); if (!m) break; type = m; }
    // its page: its own, else that of the nearest tag around it
    let pi = -1;
    for (let p: Elem | undefined = e; p && pi < 0; p = p.parent) pi = pageOf(p.dict.get(N('Pg')));
    let text: string | undefined;
    let first = -1;
    const k = e.dict.lookup(N('K'));
    const parts: string[] = [];
    for (const x of k instanceof PDFArray ? k.asArray() : [e.dict.get(N('K'))]) {
      const d = x instanceof PDFRef ? doc.context.lookup(x) : x;
      let mcid: number | undefined, on = pi;
      if (d instanceof PDFNumber) mcid = d.asNumber();
      else if (d instanceof PDFDict && nameOf(d.get(N('Type'))) === 'MCR') {
        const m = d.lookup(N('MCID'));
        if (m instanceof PDFNumber) mcid = m.asNumber();
        const own = pageOf(d.get(N('Pg')));
        if (own >= 0) on = own;
      }
      if (mcid === undefined || on < 0) continue;
      if (first < 0) first = on;
      if (o.text !== false) { const w = wordsOf(on).get(mcid); if (w?.trim()) parts.push(w.trim()); }
    }
    if (parts.length) text = parts.join(' ').replace(/\s+/g, ' ').slice(0, 200);
    const page = (first >= 0 ? first : pi) + 1 || undefined;
    out.push({
      id: e.id, depth: e.depth, type, ...(s !== type ? { role: s } : {}), ...(page ? { page } : {}), ...(text ? { text } : {}),
      ...(strOf(e.dict.lookup(N('Alt'))) ? { alt: strOf(e.dict.lookup(N('Alt'))) } : {}), ...(strOf(e.dict.lookup(N('ActualText'))) ? { actualText: strOf(e.dict.lookup(N('ActualText'))) } : {}),
      ...(strOf(e.dict.lookup(N('T'))) ? { title: strOf(e.dict.lookup(N('T'))) } : {}), ...(strOf(e.dict.lookup(N('Lang'))) ? { lang: strOf(e.dict.lookup(N('Lang'))) } : {}),
      children: e.kids.length,
    });
  }
  if (!o.pages?.length) return out;
  // a page filter keeps the tags of those pages and the tags they sit in
  const keep = new Set<string>();
  for (const t of out) if (t.page && o.pages.includes(t.page) && (t.text || !t.children)) { const p = t.id.split('.'); for (let i = 1; i <= p.length; i++) keep.add(p.slice(0, i).join('.')); }
  return out.filter((t) => keep.has(t.id));
}

export interface TagChange {
  /** another type, e.g. P → H2 */
  type?: string;
  /** what a screen reader says in its place; '' removes it */
  alt?: string;
  actualText?: string;
  title?: string;
  lang?: string;
  /** its place among the tags beside it: the reading order */
  move?: 'up' | 'down' | 'first' | 'last';
  /** take the tag away and leave what is inside it to the tag around it */
  unwrap?: boolean;
}

const text = (s: string) => PDFHexString.fromText(s);

export async function editTag(bytes: Uint8Array, id: string, c: TagChange): Promise<{ bytes: Uint8Array; done: string[] }> {
  const doc = await load(bytes);
  const { root, all } = tree(doc);
  const e = all.find((x) => x.id === id);
  if (!e) throw new PdfToolError(`There is no tag ${id}`, { next: 'list_tags shows the tags and their ids' });
  const done: string[] = [];
  if (c.type !== undefined) {
    if (!(TAG_TYPES as readonly string[]).includes(c.type)) throw new PdfToolError(`"${c.type}" is not a standard tag`, { next: `one of: ${TAG_TYPES.join(', ')}` });
    const was = nameOf(e.dict.get(N('S')));
    if (was !== c.type) { e.dict.set(N('S'), N(c.type)); done.push(`${was} → ${c.type}`); }
  }
  for (const [key, entry, label] of [['alt', 'Alt', 'alternate text'], ['actualText', 'ActualText', 'actual text'], ['title', 'T', 'title'], ['lang', 'Lang', 'language']] as const) {
    const v = c[key];
    if (v === undefined) continue;
    if (v) { e.dict.set(N(entry), text(v)); done.push(`${label} set`); } else if (e.dict.has(N(entry))) { e.dict.delete(N(entry)); done.push(`${label} removed`); }
  }
  const holder = e.parent?.dict ?? root;
  // the holder's kids as a list of their own, whatever was there (one object or an array)
  const kidList = (): unknown[] => { const k = holder.lookup(N('K')); return k instanceof PDFArray ? k.asArray().slice() : holder.has(N('K')) ? [holder.get(N('K'))] : []; };
  const isMe = (x: unknown) => (e.ref ? x === e.ref : (x instanceof PDFRef ? doc.context.lookup(x) : x) === e.dict);
  const setKids = (list: unknown[]) => holder.set(N('K'), doc.context.obj(list as any));
  if (c.move) {
    const list = kidList(), at = list.findIndex(isMe);
    // only tags trade places: content of the holder itself stays where it is
    const tagAt = (i: number) => { const d = list[i] instanceof PDFRef ? doc.context.lookup(list[i] as PDFRef) : list[i]; return d instanceof PDFDict && d.has(N('S')) && nameOf(d.get(N('Type'))) !== 'MCR' && nameOf(d.get(N('Type'))) !== 'OBJR'; };
    const tags = list.map((_, i) => i).filter(tagAt), pos = tags.indexOf(at);
    const to = c.move === 'up' ? pos - 1 : c.move === 'down' ? pos + 1 : c.move === 'first' ? 0 : tags.length - 1;
    if (at >= 0 && pos >= 0 && to >= 0 && to < tags.length && to !== pos) {
      const [me] = list.splice(at, 1);
      // the place of the tag it goes before or after, counted again without itself
      const target = tags[to], j = target > at ? target - 1 : target;
      list.splice(to > pos ? j + 1 : j, 0, me);
      setKids(list);
      done.push(`moved ${c.move}`);
    }
  }
  if (c.unwrap) {
    const mine = e.dict.lookup(N('K'));
    const inner: unknown[] = mine instanceof PDFArray ? mine.asArray().slice() : e.dict.has(N('K')) ? [e.dict.get(N('K'))] : [];
    const content = inner.filter((x) => { const d = x instanceof PDFRef ? doc.context.lookup(x) : x; return d instanceof PDFNumber || (d instanceof PDFDict && (nameOf(d.get(N('Type'))) === 'MCR' || nameOf(d.get(N('Type'))) === 'OBJR')); });
    if (content.length && !e.parent) throw new PdfToolError('A top-level tag that holds page content cannot be taken away', { next: 'change its type instead, or unwrap the tags inside it' });
    const parentRef = e.parent?.ref;
    if (content.length && (!parentRef || !e.ref)) throw new PdfToolError('This tag cannot be taken away: the file keeps it or its parent inside another object');
    const pg = e.dict.get(N('Pg'));
    const moved = inner.map((x) => {
      const d = x instanceof PDFRef ? doc.context.lookup(x) : x;
      // a bare content number counts on its tag's page: it takes the page with it
      if (d instanceof PDFNumber) return pg instanceof PDFRef ? doc.context.obj({ Type: 'MCR', Pg: pg, MCID: d.asNumber() }) : d;
      if (d instanceof PDFDict && d.has(N('S')) && nameOf(d.get(N('Type'))) !== 'MCR' && nameOf(d.get(N('Type'))) !== 'OBJR') { if (parentRef) d.set(N('P'), parentRef); else if (!e.parent) { const rr = doc.catalog.get(N('StructTreeRoot')); if (rr instanceof PDFRef) d.set(N('P'), rr); } }
      return x;
    });
    const list = kidList(), at = list.findIndex(isMe);
    if (at < 0) throw new PdfToolError('The tag was not found in its parent');
    list.splice(at, 1, ...moved);
    setKids(list);
    // the page content that pointed at it now points at the tag around it
    if (e.ref && parentRef) {
      const seen = new Set<unknown>();
      const swap = (o: unknown, depth: number) => {
        const d = o instanceof PDFRef ? doc.context.lookup(o) : o;
        if (depth > 60 || seen.has(d)) return;
        if (d instanceof PDFArray || d instanceof PDFDict) seen.add(d);
        if (d instanceof PDFArray) { for (let i = 0; i < d.size(); i++) { const x = d.get(i); if (x === e.ref) d.set(i, parentRef); else if (!(x instanceof PDFRef) || doc.context.lookup(x) instanceof PDFArray) swap(x, depth + 1); } return; }
        if (d instanceof PDFDict) { swap(d.get(N('Nums')), depth + 1); swap(d.get(N('Kids')), depth + 1); }
      };
      const pt = root.lookup(N('ParentTree'));
      if (pt instanceof PDFDict) {
        const walked = new Set<PDFDict>();
        const walk = (node: PDFDict, depth: number) => {
          if (depth > 40 || walked.has(node)) return;
          walked.add(node);
          const nums = node.lookup(N('Nums'));
          if (nums instanceof PDFArray) for (let i = 1; i < nums.size(); i += 2) { const v = nums.get(i); if (v === e.ref) nums.set(i, parentRef); else swap(v, 0); }
          const kids = node.lookup(N('Kids'));
          if (kids instanceof PDFArray) for (const kd of kids.asArray()) { const n = kd instanceof PDFRef ? doc.context.lookup(kd) : kd; if (n instanceof PDFDict) walk(n, depth + 1); }
        };
        walk(pt, 0);
      }
      doc.context.delete(e.ref);
    }
    done.push('tag taken away, its content kept');
  }
  if (!done.length) throw new PdfToolError('Nothing to change', { next: 'give type, alt, actualText, title, lang, move or unwrap' });
  return { bytes: await save(doc), done };
}
