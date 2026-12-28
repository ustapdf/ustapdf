/*
 * Automatic tagging of untagged PDFs (accessibility / PDF/UA groundwork).
 *
 * 1. The page layout is analysed from positioned text: headings, paragraphs, lists, tables,
 *    page furniture (page numbers).
 * 2. Every page content stream is rewritten: each piece of text is wrapped in a marked-content
 *    sequence with an MCID belonging to its structure element; paths, decorations and page
 *    furniture become artifacts; images become Figures (or artifacts when tiny).
 * 3. A structure tree is built in reading order (Document > H1..H6 / P / L > LI > LBody /
 *    Table > TR > TH/TD / Figure / Link / Form / Annot) with a ParentTree, and the catalog
 *    gets MarkInfo, language, title display and structure tab order.
 */
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, PDFString, PDFBool, decodePDFRawStream } from '@cantoo/pdf-lib';
import type { Engine, TextItem } from '../engine.js';
import { pageFrame, PdfToolError } from '../util.js';
import { load, save, loadToRead } from './common.js';
import { declarePdfUa, embedMissingFonts } from './pdfa.js';
import type { FontProvider } from '../fonts.js';
import { analysePages, pageLayout, type Line } from './structure.js';
import { apply, IDENTITY, MARKED, Matrix, mul, num, parseContent, PATH_CONSTRUCT, PATH_PAINT, TEXT_SHOW, type Operation } from './contentstream.js';

const N = (s: string) => PDFName.of(s);
const nameOf = (v: unknown) => (v instanceof PDFName ? v.decodeText() : undefined);
const latin1 = (b: Uint8Array) => { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return s; };
const fromLatin1 = (s: string) => { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff; return b; };

export interface TagOptions {
  /** document language, e.g. "tr-TR" (default: guessed from the text) */
  lang?: string;
  title?: string;
  /** re-tag a document that is already tagged (its old tags are removed) */
  force?: boolean;
  /** images smaller than this (points, both sides) become artifacts instead of Figures (default 24) */
  minFigureSize?: number;
  /** also embed missing fonts and declare PDF/UA-1 in the XMP metadata (default true) */
  pdfua?: boolean;
}

export interface TagResult {
  bytes: Uint8Array;
  pages: number;
  elements: Record<string, number>;
  figures: { page: number; index: number; rect: { x: number; y: number; width: number; height: number } }[];
  untaggedText: number;
  notes: string[];
}

/* ------------------------------------------------------------------ element model */

interface Elem {
  role: string;
  page?: number; // page index
  mcids: number[];
  kids: Elem[];
  alt?: string;
  attrs?: Record<string, any>;
  objr?: PDFRef; // annotation reference (Link / Form / Annot)
  ref?: PDFRef;
  /** visual rect for figures */
  rect?: { x: number; y: number; width: number; height: number };
}

const elem = (role: string, page?: number, kids: Elem[] = []): Elem => ({ role, page, mcids: [], kids });

/* ------------------------------------------------------------------ content of a page */

function pageContentString(doc: PDFDocument, pageNode: PDFDict): string {
  const c = pageNode.lookup(N('Contents'));
  const streams: unknown[] = c instanceof PDFArray ? c.asArray().map((x) => doc.context.lookup(x)) : [c];
  return streams.map((s) => {
    if (s instanceof PDFRawStream) return latin1(decodePDFRawStream(s).decode());
    if (s instanceof PDFStream) return latin1(s.getContents());
    return '';
  }).join('\n');
}

function xobjectSubtype(doc: PDFDocument, resources: PDFDict | undefined, name: string): { subtype?: string; dict?: PDFDict } {
  const xo = resources?.lookupMaybe(N('XObject'), PDFDict);
  const o = xo?.lookup(N(name));
  const d = o instanceof PDFStream ? o.dict : o instanceof PDFDict ? o : undefined;
  return { subtype: nameOf(d?.get(N('Subtype'))), dict: d };
}

const pdfStr = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? PDFString.of(s) : PDFHexString.fromText(s));

/** Guess the language from letters typical of a language. */
function guessLang(text: string): string {
  const t = text.slice(0, 20000);
  if (/[ğışİĞŞ]/.test(t) || (/[çöü]/.test(t) && /\b(ve|bir|ile|için|bu)\b/i.test(t))) return 'tr-TR';
  if (/[äöüß]/.test(t) && /\b(und|der|die|das)\b/i.test(t)) return 'de-DE';
  if (/[éèêàç]/.test(t) && /\b(le|la|les|et|des)\b/i.test(t)) return 'fr-FR';
  if (/[ñ¿¡]/.test(t) || /\b(el|los|las|y|que)\b/.test(t) && /[áéíóú]/.test(t)) return 'es-ES';
  return 'en-US';
}

/* ------------------------------------------------------------------ main */

export async function autoTag(engine: Engine | undefined, fonts: FontProvider, bytes: Uint8Array, o: TagOptions = {}): Promise<TagResult> {
  if (!engine) throw new PdfToolError('Tagging needs the rendering engine');
  const doc = await load(bytes);
  const ctx = doc.context;
  const catalog = doc.catalog;
  const notes: string[] = [];
  if (catalog.has(N('StructTreeRoot')) && !o.force) throw new PdfToolError('The document is already tagged. Use force=true to replace its tags with automatic ones.');
  const retag = catalog.has(N('StructTreeRoot'));
  const analysis = await analysePages(engine, bytes);
  const minFig = o.minFigureSize ?? 24;
  const root = elem('Document');
  const counts: Record<string, number> = {};
  const figures: TagResult['figures'] = [];
  const parentTree: [number, PDFRef[] | PDFRef | (() => PDFRef[]) | (() => PDFRef)][] = [];
  let nextKey = 0;
  let untaggedText = 0;
  let allText = '';
  const pageMcidOwners: Elem[][] = [];

  const pages = doc.getPages();
  for (let pi = 0; pi < pages.length; pi++) {
    const page = pages[pi];
    const pa = analysis.pages[pi];
    const frame = pageFrame(page);
    const { lines, pt } = pa;
    allText += pt.text + '\n';
    const layout = pageLayout(pa, analysis.headingLevel);

    /* ---- elements of the page, in reading order, and the owner of every text item */
    const owner = new Map<TextItem, Elem | 'artifact'>();
    const pageElems: Elem[] = [];
    let list: Elem | undefined;
    const lineIndexOf = new Map<Line, number>();
    lines.forEach((l, k) => lineIndexOf.set(l, k));
    for (const b of layout) {
      if (b.type !== 'paragraph' || !b.list) list = undefined;
      if (b.type === 'furniture') { for (const k of b.lines) for (const it of lines[k].items) owner.set(it, 'artifact'); continue; }
      if (b.type === 'heading') {
        const e = elem(`H${b.level}`, pi);
        for (const k of b.lines) for (const it of lines[k].items) owner.set(it, e);
        pageElems.push(e);
      } else if (b.type === 'paragraph') {
        if (b.list) {
          if (!list) { list = elem('L', pi); pageElems.push(list); }
          const body = elem('LBody', pi);
          list.kids.push(elem('LI', pi, [body]));
          for (const k of b.lines) for (const it of lines[k].items) owner.set(it, body);
        } else {
          const e = elem('P', pi);
          for (const k of b.lines) for (const it of lines[k].items) owner.set(it, e);
          pageElems.push(e);
        }
      } else if (b.type === 'table') {
        const t = b.table;
        const cols = t.cols ?? [];
        const table = elem('Table', pi);
        const rows: Elem[] = t.rows.map((r, ri) => elem('TR', pi, r.map(() => {
          const cell = elem(ri === 0 ? 'TH' : 'TD', pi);
          if (ri === 0) cell.attrs = { O: 'Table', Scope: 'Column' };
          return cell;
        })));
        table.kids = rows;
        t.lineIndexes.forEach((k, j) => {
          const ri = t.rowOfLine?.[j] ?? 0;
          for (const it of lines[k].items) {
            const mid = it.x + it.width / 2;
            let c = cols.findIndex(([a, z]) => mid >= a - 1 && mid <= z + 1);
            if (c < 0) c = cols.reduce((best, [a], m) => (Math.abs(a - it.x) < Math.abs(cols[best][0] - it.x) ? m : best), 0);
            const cell = rows[ri]?.kids[Math.max(0, c)];
            if (cell) owner.set(it, cell);
          }
        });
        pageElems.push(table);
      }
    }
    const items = [...owner.keys()];

    /** find the element for text shown at a point (visual coordinates) */
    const ownerAt = (vx: number, vy: number, size: number): Elem | 'artifact' | undefined => {
      let best: TextItem | undefined, bestD = Infinity;
      const tol = Math.max(2, size * 0.7);
      for (const it of items) {
        const base = it.baseline ?? it.y + it.height * 0.8;
        const dy = Math.abs(base - vy);
        const dx = vx < it.x - 1 ? it.x - vx : vx > it.x + it.width + 1 ? vx - (it.x + it.width) : 0;
        const d = dx + dy * 2;
        if (d < bestD && dy < Math.max(tol, it.height)) { bestD = d; best = it; }
      }
      if (best && bestD < Math.max(6, size * 2)) return owner.get(best);
      // glyphs the text layer does not report (bullets from symbol fonts, …): the nearest text on the same line
      best = undefined; bestD = Infinity;
      for (const it of items) {
        const base = it.baseline ?? it.y + it.height * 0.8;
        if (Math.abs(base - vy) > Math.max(2, size * 0.6)) continue;
        const dx = vx < it.x ? it.x - vx : Math.max(0, vx - (it.x + it.width));
        if (dx < bestD) { bestD = dx; best = it; }
      }
      if (best && bestD < Math.max(40, size * 5)) return owner.get(best);
      return undefined;
    };
    const ownersIn = (r: { x: number; y: number; width: number; height: number }) => {
      const m = new Map<Elem | 'artifact', number>();
      for (const it of items) {
        const cx = it.x + it.width / 2, cy = it.y + it.height / 2;
        if (cx >= r.x && cx <= r.x + r.width && cy >= r.y && cy <= r.y + r.height) { const ow = owner.get(it)!; m.set(ow, (m.get(ow) ?? 0) + 1); }
      }
      return [...m].sort((a, b) => b[1] - a[1]);
    };

    /* ---- rewrite the content stream */
    const ops = parseContent(pageContentString(doc, page.node));
    const resources = page.node.Resources();
    const out: string[] = [];
    let mcid = 0;
    const mcidOwner: Elem[] = [];
    let open: Elem | 'artifact' | 'pagination' | undefined = undefined as Elem | 'artifact' | 'pagination' | undefined;
    const close = () => { if (open !== undefined) { out.push('EMC'); open = undefined; } };
    const openFor = (target: Elem | 'artifact' | 'pagination') => {
      if (open === target) return;
      close();
      if (target === 'artifact') out.push('/Artifact BMC');
      else if (target === 'pagination') out.push('/Artifact <</Type /Pagination>> BDC');
      else {
        out.push(`/${target.role} <</MCID ${mcid}>> BDC`);
        target.mcids.push(mcid);
        mcidOwner[mcid] = target;
        mcid++;
      }
      open = target;
    };
    // graphics state
    let ctm: Matrix = [...IDENTITY] as Matrix;
    const stack: Matrix[] = [];
    let tm: Matrix = [...IDENTITY] as Matrix, tlm: Matrix = [...IDENTITY] as Matrix;
    let tl = 0, fontSize = 10, rise = 0;
    let inText = false;
    // existing marked content (when re-tagging, sequences with MCIDs are dropped)
    const existing: boolean[] = [];
    let lastOwner: Elem | undefined;
    const figureFor = (r: { x: number; y: number; width: number; height: number }): Elem | 'artifact' => {
      if (r.width < minFig || r.height < minFig) return 'artifact';
      const f = elem('Figure', pi);
      f.rect = r;
      f.alt = `Image ${figures.length + 1} (page ${pi + 1})`;
      f.attrs = { O: 'Layout', BBox: [] };
      figures.push({ page: pi + 1, index: figures.length, rect: r });
      // reading order: after the last element above the image
      const at = pageElems.findIndex((e) => (e.rect?.y ?? firstY(e)) > r.y + r.height / 2);
      if (at < 0) pageElems.push(f); else pageElems.splice(at, 0, f);
      return f;
    };
    const firstY = (e: Elem): number => {
      let y = Infinity;
      for (const [it, ow] of owner) if (ow === e || (ow !== 'artifact' && e.kids.some((k) => k === ow || k.kids.includes(ow as Elem)))) y = Math.min(y, it.y);
      return y;
    };
    const visualRect = (m: Matrix) => {
      const pts = [apply(m, 0, 0), apply(m, 1, 0), apply(m, 0, 1), apply(m, 1, 1)].map(([x, y]) => frame.toVisual(x, y));
      const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
      return { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
    };

    for (let k = 0; k < ops.length; k++) {
      const op: Operation = ops[k];
      const a = op.operands;
      switch (op.op) {
        case 'q': close(); stack.push(ctm); out.push(op.raw); continue;
        case 'Q': close(); ctm = stack.pop() ?? ctm; out.push(op.raw); continue;
        case 'cm': ctm = mul([num(a[0], 1), num(a[1]), num(a[2]), num(a[3], 1), num(a[4]), num(a[5])], ctm); out.push(op.raw); continue;
        case 'BT': close(); inText = true; tm = [...IDENTITY] as Matrix; tlm = [...IDENTITY] as Matrix; out.push(op.raw); continue;
        case 'ET': close(); inText = false; out.push(op.raw); continue;
        case 'Tf': fontSize = Math.abs(num(a[1], fontSize)) || fontSize; out.push(op.raw); continue;
        case 'TL': tl = num(a[0]); out.push(op.raw); continue;
        case 'Ts': rise = num(a[0]); out.push(op.raw); continue;
        case 'Tm': tm = tlm = [num(a[0], 1), num(a[1]), num(a[2]), num(a[3], 1), num(a[4]), num(a[5])]; out.push(op.raw); continue;
        case 'Td': tlm = mul([1, 0, 0, 1, num(a[0]), num(a[1])], tlm); tm = tlm; out.push(op.raw); continue;
        case 'TD': tl = -num(a[1]); tlm = mul([1, 0, 0, 1, num(a[0]), num(a[1])], tlm); tm = tlm; out.push(op.raw); continue;
        case 'T*': tlm = mul([1, 0, 0, 1, 0, -tl], tlm); tm = tlm; out.push(op.raw); continue;
        case 'BMC': case 'BDC': {
          close();
          const hasMcid = op.op === 'BDC' && /\/MCID\s+\d+/.test(op.raw) && retag;
          const isArtifact = /^\s*\/Artifact\b/.test(op.raw) && retag;
          existing.push(hasMcid || isArtifact);
          if (!(hasMcid || isArtifact)) out.push(op.raw);
          continue;
        }
        case 'EMC': close(); { const dropped = existing.pop(); if (!dropped) out.push(op.raw); } continue;
        case 'MP': case 'DP': close(); out.push(op.raw); continue;
      }
      if (TEXT_SHOW.has(op.op)) {
        if (op.op === "'" || op.op === '"') { tlm = mul([1, 0, 0, 1, 0, -tl], tlm); tm = tlm; }
        const m = mul(tm, ctm);
        const [ux, uy] = apply(m, 0, rise);
        const v = frame.toVisual(ux, uy);
        const size = fontSize * Math.hypot(m[2], m[3]);
        const found = ownerAt(v.x, v.y, size);
        let target: Elem | 'artifact' | 'pagination';
        if (found === 'artifact') target = 'pagination';
        else if (found) target = found;
        else {
          // whitespace, or text pdf.js did not report: keep it with the element shown just before
          const isBlank = /^\(\s*\)$|^\[\s*(\(\s*\)\s*|-?\d+\.?\d*\s*)*\]$/.test(a[a.length - 1]?.text ?? '');
          if (lastOwner && isBlank) target = lastOwner;
          else if (lastOwner && open === lastOwner) target = lastOwner;
          else { target = 'artifact'; if (!isBlank) untaggedText++; } // every piece of text left out is counted, wherever it stands
        }
        if (target !== 'artifact' && target !== 'pagination') lastOwner = target;
        openFor(target);
        out.push(op.raw);
        continue;
      }
      if (inText) { out.push(op.raw); continue; }
      if (PATH_CONSTRUCT.has(op.op) || PATH_PAINT.has(op.op) || op.op === 'W' || op.op === 'W*') {
        if (open !== 'artifact') openFor('artifact');
        out.push(op.raw);
        continue;
      }
      if (op.op === 'sh') { openFor('artifact'); out.push(op.raw); close(); continue; }
      if (op.op === 'Do') {
        const nm = a[0]?.text.slice(1) ?? '';
        const { subtype, dict } = xobjectSubtype(doc, resources, nm);
        close();
        let target: Elem | 'artifact' = 'artifact';
        if (subtype === 'Image') target = figureFor(visualRect(ctm));
        else if (subtype === 'Form') {
          const bb = dict?.lookupMaybe(N('BBox'), PDFArray)?.asArray().map((x) => (x as PDFNumber).asNumber()) ?? [0, 0, 1, 1];
          const fm = dict?.lookupMaybe(N('Matrix'), PDFArray)?.asArray().map((x) => (x as PDFNumber).asNumber()) as Matrix | undefined;
          const m = mul(mul([bb[2] - bb[0], 0, 0, bb[3] - bb[1], bb[0], bb[1]], fm ?? IDENTITY), ctm);
          const r = visualRect(m);
          const inside = ownersIn(r);
          const top = inside[0]?.[0];
          if (top && top !== 'artifact') target = top;
          else if (!inside.length && r.width * r.height > (minFig * 4) ** 2) target = figureFor(r);
        }
        if (target === 'artifact') openFor('artifact'); else openFor(target);
        out.push(op.raw);
        close();
        continue;
      }
      if (op.op === 'BI') {
        close();
        const target = figureFor(visualRect(ctm));
        openFor(target);
        out.push(op.raw);
        close();
        continue;
      }
      // colour, line style, gs ...: neutral
      out.push(op.raw);
    }
    close();
    while (existing.length) { if (!existing.pop()) out.push('EMC'); }
    const newStream = ctx.flateStream(fromLatin1(out.join('\n')));
    page.node.set(N('Contents'), ctx.register(newStream));
    pageMcidOwners.push(mcidOwner);

    /* ---- annotations */
    const annots = page.node.lookupMaybe(N('Annots'), PDFArray);
    if (annots) for (let ai = 0; ai < annots.size(); ai++) {
      const ref = annots.get(ai);
      const ad = annots.lookup(ai);
      if (!(ref instanceof PDFRef) || !(ad instanceof PDFDict)) continue;
      const sub = nameOf(ad.get(N('Subtype')));
      if (sub === 'Popup') continue;
      const flags = (ad.lookup(N('F')) as PDFNumber | undefined)?.asNumber?.() ?? 0;
      if (flags & 2) continue; // hidden
      const role = sub === 'Link' ? 'Link' : sub === 'Widget' ? 'Form' : 'Annot';
      const e = elem(role, pi);
      e.objr = ref;
      let placed = false;
      if (sub === 'Link') {
        const r = ad.lookupMaybe(N('Rect'), PDFArray)?.asArray().map((x) => (x as PDFNumber).asNumber());
        let label = 'Link';
        if (r) {
          const p1 = frame.toVisual(r[0], r[1]), p2 = frame.toVisual(r[2], r[3]);
          const box = { x: Math.min(p1.x, p2.x), y: Math.min(p1.y, p2.y), width: Math.abs(p2.x - p1.x), height: Math.abs(p2.y - p1.y) };
          const txt = items.filter((it) => it.x + it.width / 2 >= box.x && it.x + it.width / 2 <= box.x + box.width && it.y + it.height / 2 >= box.y && it.y + it.height / 2 <= box.y + box.height).map((it) => it.str).join('').trim();
          const uri = ad.lookupMaybe(N('A'), PDFDict)?.lookup(N('URI'));
          label = txt || (uri instanceof PDFString || uri instanceof PDFHexString ? uri.decodeText() : 'Link');
          // place the link inside the element that contains it
          const host = ownersIn(box)[0]?.[0];
          if (host && host !== 'artifact') { host.kids.push(e); placed = true; }
        }
        if (!ad.has(N('Contents'))) ad.set(N('Contents'), pdfStr(label));
      }
      if (!placed) pageElems.push(e);
      if (role === 'Annot' && !ad.has(N('Contents'))) ad.set(N('Contents'), pdfStr(sub ?? 'Annotation'));
      const key = nextKey++;
      ad.set(N('StructParent'), PDFNumber.of(key));
      parentTree.push([key, () => e.ref!]);
    }
    // the page itself
    const pageKey = nextKey++;
    page.node.set(N('StructParents'), PDFNumber.of(pageKey));
    page.node.set(N('Tabs'), N('S'));
    parentTree.push([pageKey, () => mcidOwner.map((e) => e.ref!)]);
    root.kids.push(...pageElems);
  }

  /* ---- prune empty elements and write the structure tree */
  const prune = (e: Elem): boolean => {
    e.kids = e.kids.filter(prune);
    if (e.role === 'TR' || e.role === 'Table' || e.role === 'L' || e.role === 'LI') return e.kids.length > 0 || e.mcids.length > 0;
    if (e.role === 'TH' || e.role === 'TD') return true; // empty cells keep the table rectangular
    return e.mcids.length > 0 || e.kids.length > 0 || !!e.objr;
  };
  root.kids = root.kids.filter(prune);
  // a table whose cells all lost their text is dropped
  const treeRef = ctx.nextRef();
  const write = (e: Elem, parent: PDFRef) => {
    e.ref = ctx.nextRef();
    counts[e.role] = (counts[e.role] ?? 0) + 1;
    const k: any[] = [];
    const pageRef = e.page !== undefined ? pages[e.page].ref : undefined;
    for (const kid of e.kids) { write(kid, e.ref); }
    // MCIDs and children in content order: MCIDs first, then children (good enough for reading order)
    for (const m of e.mcids) k.push(PDFNumber.of(m));
    for (const kid of e.kids) k.push(kid.ref!);
    if (e.objr) k.push(ctx.obj({ Type: 'OBJR', Obj: e.objr, ...(pageRef ? { Pg: pageRef } : {}) }));
    const d: Record<string, any> = { Type: 'StructElem', S: e.role, P: parent, K: k.length === 1 && typeof k[0] !== 'number' ? k[0] : k };
    if (pageRef) d.Pg = pageRef;
    if (e.alt) d.Alt = pdfStr(e.alt);
    if (e.attrs) {
      const at = { ...e.attrs };
      if (at.BBox && e.rect && e.page !== undefined) {
        const fr = pageFrame(pages[e.page]);
        const [x1, y1, x2, y2] = fr.rectToUser(e.rect.x, e.rect.y, e.rect.width, e.rect.height);
        at.BBox = [x1, y1, x2, y2].map((v) => Math.round(v * 100) / 100);
      } else delete at.BBox;
      d.A = ctx.obj(Object.fromEntries(Object.entries(at).map(([kk, v]) => [kk, typeof v === 'string' ? N(v) : v])));
    }
    ctx.assign(e.ref, ctx.obj(d));
  };
  const docRef = ctx.nextRef();
  root.ref = docRef;
  for (const kid of root.kids) write(kid, docRef);
  counts.Document = 1;
  ctx.assign(docRef, ctx.obj({ Type: 'StructElem', S: 'Document', P: treeRef, K: root.kids.map((x) => x.ref!) }));
  // parent tree
  const nums: any[] = [];
  parentTree.sort((a, b) => a[0] - b[0]);
  for (const [key, v] of parentTree) {
    const val = typeof v === 'function' ? v() : v;
    nums.push(PDFNumber.of(key));
    if (Array.isArray(val)) nums.push(ctx.register(ctx.obj(val.map((r) => r ?? docRef))));
    else nums.push(val ?? docRef);
  }
  const parentTreeRef = ctx.register(ctx.obj({ Nums: nums }));
  ctx.assign(treeRef, ctx.obj({ Type: 'StructTreeRoot', K: docRef, ParentTree: parentTreeRef, ParentTreeNextKey: nextKey }));
  catalog.set(N('StructTreeRoot'), treeRef);
  catalog.set(N('MarkInfo'), ctx.obj({ Marked: true }));
  const lang = o.lang ?? (catalog.lookup(N('Lang')) instanceof PDFString || catalog.lookup(N('Lang')) instanceof PDFHexString ? undefined : guessLang(allText));
  if (lang) catalog.set(N('Lang'), PDFString.of(lang));
  const firstHeading = (function find(es: Elem[]): Elem | undefined { for (const e of es) { if (/^H\d$/.test(e.role)) return e; const f = find(e.kids); if (f) return f; } return undefined; })(root.kids);
  const title = o.title ?? doc.getTitle() ?? (firstHeading ? headingText(analysis, firstHeading) : undefined);
  if (title) doc.setTitle(title, { showInWindowTitleBar: true });
  else notes.push('no title: set one with improve_accessibility (title) — PDF/UA requires it');
  const vp = catalog.lookupMaybe(N('ViewerPreferences'), PDFDict) ?? ctx.obj({});
  vp.set(N('DisplayDocTitle'), PDFBool.True);
  catalog.set(N('ViewerPreferences'), vp);
  if (retag) notes.push('the previous tags were replaced');
  if (o.pdfua !== false) {
    const f = await embedMissingFonts(doc, fonts);
    if (f.fixes.length) notes.push(...f.fixes);
    if (f.warnings.length) notes.push(...f.warnings);
    declarePdfUa(doc, doc.getTitle() ?? 'Document');
  }
  if (figures.length) notes.push(`${figures.length} figure(s) got placeholder alternate text: describe them with set_alt_text (render the page to see them)`);
  if (untaggedText) notes.push(`${untaggedText} text fragment(s) could not be placed in the reading order and were marked as artifacts: a screen reader will not read them`);
  void pageMcidOwners;
  return { bytes: await save(doc), pages: pages.length, elements: counts, figures, untaggedText, notes };
}

function headingText(analysis: Awaited<ReturnType<typeof analysePages>>, e: Elem): string | undefined {
  // the first line of the heading's page that the analysis classified as a heading of this level
  const pa = analysis.pages[e.page ?? 0];
  const lv = Number(e.role.slice(1));
  const l = pa?.lines.find((x) => analysis.headingLevel(x) === lv);
  return l?.text.replace(/\t/g, ' ').slice(0, 200);
}

/* ------------------------------------------------------------------ alternate text */

/** Set the alternate text of Figure structure elements (index = order in the structure tree, from list_figures / autoTag). */
export async function setAltText(bytes: Uint8Array, items: { index: number; alt: string }[]): Promise<{ bytes: Uint8Array; set: number; figures: number }> {
  const doc = await load(bytes);
  const figs = listFigureElems(doc);
  let set = 0;
  for (const it of items) {
    const f = figs[it.index];
    if (!f) throw new PdfToolError(`There is no figure ${it.index} (the document has ${figs.length})`);
    f.dict.set(N('Alt'), pdfStr(it.alt));
    set++;
  }
  return { bytes: await save(doc), set, figures: figs.length };
}

function listFigureElems(doc: PDFDocument): { dict: PDFDict; page?: number }[] {
  const root = doc.catalog.lookupMaybe(N('StructTreeRoot'), PDFDict);
  if (!root) throw new PdfToolError('The document is not tagged: run auto_tag first');
  const pages = doc.getPages();
  const out: { dict: PDFDict; page?: number }[] = [];
  const seen = new Set<unknown>();
  const walk = (o: unknown, depth: number) => {
    if (depth > 200) return;
    const d = o instanceof PDFRef ? doc.context.lookup(o) : o;
    if (!(d instanceof PDFDict || d instanceof PDFArray) || seen.has(d)) return;
    seen.add(d);
    if (d instanceof PDFArray) { for (const x of d.asArray()) walk(x, depth + 1); return; }
    if (nameOf(d.get(N('S'))) === 'Figure') {
      const pg = d.get(N('Pg'));
      const pi = pg instanceof PDFRef ? pages.findIndex((p) => p.ref === pg) : -1;
      out.push({ dict: d, page: pi >= 0 ? pi + 1 : undefined });
    }
    if (nameOf(d.get(N('Type'))) === 'OBJR' || nameOf(d.get(N('Type'))) === 'MCR') return;
    walk(d.get(N('K')), depth + 1);
  };
  walk(root.get(N('K')), 0);
  return out;
}

export async function listFigures(bytes: Uint8Array): Promise<{ index: number; page?: number; alt?: string }[]> {
  const doc = await loadToRead(bytes);
  return listFigureElems(doc).map((f, index) => {
    const alt = f.dict.lookup(N('Alt'));
    return { index, page: f.page, alt: alt instanceof PDFString || alt instanceof PDFHexString ? alt.decodeText() : undefined };
  });
}
