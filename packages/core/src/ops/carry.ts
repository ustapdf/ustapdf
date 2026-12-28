/*
 * Pages that change place or document, and what hangs on them: links and bookmarks that lead to them, the
 * numbers they carry, their notes and their form fields. The library copies a page with everything it can
 * reach, so a link to another page used to bring that whole page along, unseen, and lead nowhere.
 */
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFObject, PDFPage, PDFPageLeaf, PDFRef, PDFStream, PDFString } from '@cantoo/pdf-lib';

const N = PDFName.of;
const MARK = N('UstaPDFFrom');
const isPage = (o: unknown): o is PDFDict => o instanceof PDFDict && o.get(N('Type')) === N('Page');
const dictOf = (o: unknown): PDFDict | undefined => (o instanceof PDFStream ? o.dict : o instanceof PDFDict ? o : undefined);
const text = (o: unknown): string | undefined => (o instanceof PDFString || o instanceof PDFHexString ? o.decodeText() : undefined);

/** Copy pages of another document; put them in place, then call settleCopies once. */
export async function copyIn(out: PDFDocument, src: PDFDocument, idx: number[], from = 0): Promise<PDFPage[]> {
  const pages = src.getPages();
  pages.forEach((p, i) => p.node.set(MARK, PDFHexString.fromText(`${from}:${i}`)));
  try { return await out.copyPages(src, idx); } finally { for (const p of pages) p.node.delete(MARK); }
}

/** Everything that pointed at a page that was copied points at the copy; pages that were not chosen are let go. */
export function settleCopies(doc: PDFDocument): void {
  const real = new Map<string, PDFRef>(), inTree = new Set<string>(), ghosts = new Map<string, string>();
  for (const p of doc.getPages()) {
    inTree.add(p.ref.toString());
    const m = text(p.node.get(MARK));
    if (m !== undefined && !real.has(m)) real.set(m, p.ref);
  }
  const all = doc.context.enumerateIndirectObjects();
  for (const [ref, o] of all) {
    if (!isPage(o)) continue;
    const m = text(o.get(MARK));
    if (m === undefined) continue;
    o.delete(MARK);
    if (!inTree.has(ref.toString())) ghosts.set(ref.toString(), m);
  }
  if (!ghosts.size) return;
  const to = (v: unknown) => (v instanceof PDFRef ? real.get(ghosts.get(v.toString()) ?? '') : undefined);
  const visit = (o: PDFObject | undefined, depth: number) => {
    if (depth > 60) return;
    if (o instanceof PDFArray) for (let i = 0; i < o.size(); i++) { const v = o.get(i), r = to(v); if (r) o.set(i, r); else if (!(v instanceof PDFRef)) visit(v, depth + 1); }
    else { const d = dictOf(o); if (d) for (const [k, v] of d.entries()) { const r = to(v); if (r) d.set(k, r); else if (!(v instanceof PDFRef)) visit(v, depth + 1); } }
  };
  for (const [, o] of all) visit(o, 0);
}

/**
 * A second copy of a page in the same document: it draws the same pictures and fonts, and has notes, links and
 * field boxes of its own.
 */
export function clonePage(doc: PDFDocument, page: PDFPage): PDFPage {
  const ctx = doc.context, src = page.node;
  for (const key of ['Resources', 'MediaBox', 'CropBox', 'Rotate']) if (!src.has(N(key))) { const v = src.getInheritableAttribute(N(key)); if (v) src.set(N(key), v); }
  const leaf = PDFPageLeaf.fromMapWithContext(new Map(src.entries()), ctx, false);
  for (const k of ['Parent', 'StructParents', 'B']) leaf.delete(N(k));
  const ref = ctx.register(leaf);
  // lists that are written into when something is drawn on a page must not be shared
  const contents = src.lookup(N('Contents'));
  if (contents instanceof PDFArray) leaf.set(N('Contents'), contents.clone(ctx));
  const res = src.lookup(N('Resources'));
  if (res instanceof PDFDict) {
    const own = res.clone(ctx);
    for (const [k] of res.entries()) { const v = res.lookup(k); if (v instanceof PDFDict && !(v instanceof PDFStream)) own.set(k, v.clone(ctx)); }
    leaf.set(N('Resources'), own);
  }
  const annots = src.lookup(N('Annots'));
  if (annots instanceof PDFArray) {
    const done = new Map<string, PDFRef>([[page.ref.toString(), ref]]);
    const copy = (o: PDFObject | undefined, depth: number): PDFObject => {
      if (o === undefined || depth > 60) return ctx.obj(null) as unknown as PDFObject;
      if (o instanceof PDFRef) {
        const k = o.toString();
        if (done.has(k)) return done.get(k)!;
        const t = ctx.lookup(o), d = dictOf(t);
        // other pages, pictures and fonts stay the ones they are
        if (isPage(t) || t === undefined || ['Font', 'FontDescriptor', 'Pages', 'Catalog', 'StructElem'].includes((d?.get(N('Type')) as PDFName | undefined)?.decodeText?.() ?? '') || d?.get(N('Subtype')) === N('Image')) return o;
        const r = ctx.nextRef();
        done.set(k, r);
        ctx.assign(r, copy(t, depth + 1));
        return r;
      }
      if (o instanceof PDFArray) { const a = PDFArray.withContext(ctx); for (const v of o.asArray()) a.push(copy(v, depth + 1)); return a; }
      if (o instanceof PDFStream) {
        const s = o.clone(ctx);
        for (const [k, v] of o.dict.entries()) s.dict.set(k, k === N('Length') ? v : copy(v, depth + 1));
        return s;
      }
      if (o instanceof PDFDict) {
        const d = PDFDict.withContext(ctx);
        for (const [k, v] of o.entries()) if (k !== N('StructParent')) d.set(k, k === N('Parent') && o.get(N('Subtype')) === N('Widget') ? v : copy(v, depth + 1));
        return d;
      }
      return o;
    };
    const own = PDFArray.withContext(ctx);
    for (const a of annots.asArray()) {
      const was = ctx.lookup(a);
      const made = copy(a, 0);
      own.push(made);
      const d = ctx.lookup(made);
      if (d instanceof PDFDict && was instanceof PDFDict) {
        if (d.has(N('P'))) d.set(N('P'), ref);
        // a comment is known by its name: the copy gets another one
        if (d.has(N('NM'))) d.set(N('NM'), PDFHexString.fromText(`${/^ustapdf-/.test(text(d.get(N('NM'))) ?? '') ? 'ustapdf-' : ''}${ref.objectNumber}-${own.size()}-${text(d.get(N('NM')))?.replace(/^ustapdf-/, '') ?? ''}`));
        if (d.get(N('Subtype')) === N('Widget') && a instanceof PDFRef && made instanceof PDFRef) secondBox(doc, a, was, made, d);
      }
    }
    leaf.set(N('Annots'), own);
  }
  return PDFPage.of(leaf, ref, doc);
}

/** What belongs to a field and what to one of its boxes, when both are written in one dictionary. */
const FIELD_KEYS = ['FT', 'T', 'TU', 'TM', 'Ff', 'V', 'DV', 'Opt', 'TI', 'I', 'MaxLen', 'Lock', 'SV', 'RV', 'DS', 'Parent'];
const FIELD_ACTIONS = ['K', 'F', 'V', 'C'];

/** A field written together with its only box becomes a field with a list of boxes. */
function fieldOf(doc: PDFDocument, ref: PDFRef, d: PDFDict, later?: Map<string, PDFRef>): { ref: PDFRef; dict: PDFDict; kids: PDFArray } | undefined {
  const ctx = doc.context;
  if (!d.has(N('T'))) {
    const p = d.get(N('Parent')), pd = ctx.lookup(p);
    if (!(p instanceof PDFRef) || !(pd instanceof PDFDict)) return undefined;
    const kids = pd.lookup(N('Kids'));
    return kids instanceof PDFArray ? { ref: p, dict: pd, kids } : undefined;
  }
  const had = d.lookup(N('Kids'));
  if (had instanceof PDFArray) return { ref, dict: d, kids: had };
  const f = PDFDict.withContext(ctx), kids = PDFArray.withContext(ctx), fr = ctx.nextRef();
  for (const k of FIELD_KEYS) { const v = d.get(N(k)); if (v !== undefined) { f.set(N(k), v); d.delete(N(k)); } }
  const da = d.get(N('DA')), q = d.get(N('Q')), aa = d.lookup(N('AA'));
  if (da) f.set(N('DA'), da);
  if (q) f.set(N('Q'), q);
  if (aa instanceof PDFDict) {
    const own = PDFDict.withContext(ctx), rest = PDFDict.withContext(ctx);
    for (const [k, v] of aa.entries()) (FIELD_ACTIONS.includes(k.decodeText()) ? own : rest).set(k, v);
    if (own.keys().length) f.set(N('AA'), own);
    if (rest.keys().length) d.set(N('AA'), rest); else d.delete(N('AA'));
  }
  kids.push(ref);
  f.set(N('Kids'), kids);
  ctx.assign(fr, f);
  d.set(N('Parent'), fr);
  if (later) { later.set(ref.toString(), fr); return { ref: fr, dict: f, kids }; }
  // whoever listed the box as the field lists the field: the form, a group of fields, the order of calculation
  const acro = doc.catalog.lookup(N('AcroForm'));
  const swap = (a: unknown) => { if (a instanceof PDFArray) for (let i = 0; i < a.size(); i++) if (a.get(i) === ref) a.set(i, fr); };
  if (acro instanceof PDFDict) { swap(acro.lookup(N('Fields'))); swap(acro.lookup(N('CO'))); }
  const up = f.lookup(N('Parent'));
  if (up instanceof PDFDict) swap(up.lookup(N('Kids')));
  return { ref: fr, dict: f, kids };
}

/** The copied box is one more box of the same field: filled in once, shown on both pages. A signature is not shared. */
function secondBox(doc: PDFDocument, ref: PDFRef, was: PDFDict, made: PDFRef, copy: PDFDict): void {
  const f = fieldOf(doc, ref, was);
  if (!f) return;
  for (const k of [...FIELD_KEYS, 'Kids']) copy.delete(N(k));
  const aa = copy.lookup(N('AA'));
  if (aa instanceof PDFDict) { for (const k of FIELD_ACTIONS) aa.delete(N(k)); if (!aa.keys().length) copy.delete(N('AA')); }
  if (inherited(f.dict, 'FT') === N('Sig')) {
    // its own empty signature field
    const own = PDFHexString.fromText(`${text(f.dict.get(N('T'))) ?? 'Signature'}_${made.objectNumber}`);
    copy.set(N('FT'), N('Sig')); copy.set(N('T'), own); copy.delete(N('AP'));
    const acro = doc.catalog.lookup(N('AcroForm')), fields = acro instanceof PDFDict ? acro.lookup(N('Fields')) : undefined;
    if (fields instanceof PDFArray) fields.push(made);
    return;
  }
  copy.set(N('Parent'), f.ref);
  f.kids.push(made);
}

function inherited(d: PDFDict, key: string): PDFObject | undefined {
  let at: unknown = d;
  for (let i = 0; i < 32 && at instanceof PDFDict; i++) { const v = at.lookup(N(key)); if (v !== undefined) return v; at = at.lookup(N('Parent')); }
  return undefined;
}

/**
 * Fields of one name that came from different files are one field to every reader: filling one has to fill the
 * other. Those that ask the same and say the same are joined; one with another value or of another kind gets a
 * name of its own, so that no answer is lost.
 */
export function joinFields(doc: PDFDocument): void {
  const ctx = doc.context, acro = doc.catalog.lookup(N('AcroForm'));
  const top = acro instanceof PDFDict ? acro.lookup(N('Fields')) : undefined;
  if (!(top instanceof PDFArray)) return;
  const group = (d: PDFDict) => { const k = d.lookup(N('Kids')); return k instanceof PDFArray && k.asArray().some((x) => { const c = ctx.lookup(x); return c instanceof PDFDict && c.has(N('T')); }) ? k : undefined; };
  const written = new Map<PDFObject, string>(); // (thousands of fields may share one long list)
  const read = (v: PDFObject) => { let s = written.get(v); if (s === undefined) written.set(v, s = text(v) ?? String(v)); return s; };
  const says = (d: PDFDict) => ['FT', 'Ff', 'V', 'Opt', 'MaxLen'].map((k) => { const v = inherited(d, k); return v === undefined || (k === 'V' && ['', 'Off'].includes(text(v) ?? (v instanceof PDFName ? v.decodeText() : '-'))) ? '' : read(v); });
  const alike = (a: PDFDict, b: PDFDict) => { const q = says(b); return says(a).every((v, i) => v === q[i]); };
  const renamed = new Map<string, PDFRef>();
  const seen = new Set<PDFArray>(); // (one list may stand in several groups)
  const run = (list: PDFArray, depth: number) => {
    if (depth > 32 || seen.has(list)) return;
    seen.add(list);
    const first = new Map<string, PDFRef>(), used = new Set<string>();
    const nameAt = (i: number) => { const d = list.lookup(i); return d instanceof PDFDict ? text(d.lookup(N('T'))) : undefined; };
    for (let i = 0; i < list.size(); i++) { const n = nameAt(i); if (n !== undefined) used.add(n); }
    const next = new Map<string, number>(), keep: PDFObject[] = [];
    for (let i = 0; i < list.size(); i++) {
      const ref = list.get(i), d = list.lookup(i), name = nameAt(i);
      if (!(ref instanceof PDFRef) || !(d instanceof PDFDict) || name === undefined) { keep.push(ref); continue; }
      const had = first.get(name);
      if (!had) { first.set(name, ref); keep.push(ref); continue; }
      if (had === ref) continue; // listed twice
      const a = ctx.lookup(had) as PDFDict, ka = group(a), kb = group(d);
      if (ka && ka === kb) continue; // two names for one group
      if (ka && kb) {
        for (const k of kb.asArray()) { const c = ctx.lookup(k); if (c instanceof PDFDict) c.set(N('Parent'), had); ka.push(k); }
        continue;
      }
      const fa = !ka && !kb && alike(a, d) && inherited(a, 'FT') !== N('Sig') ? fieldOf(doc, had, a, renamed) : undefined;
      if (fa) {
        first.set(name, fa.ref);
        const boxes = d.lookup(N('Kids'));
        if (boxes instanceof PDFArray) for (const k of boxes.asArray()) { const c = ctx.lookup(k); if (c instanceof PDFDict) c.set(N('Parent'), fa.ref); fa.kids.push(k); }
        else { for (const k of FIELD_KEYS) d.delete(N(k)); d.set(N('Parent'), fa.ref); fa.kids.push(ref); }
        continue;
      }
      let n = next.get(name) ?? 2;
      while (used.has(`${name}_${n}`)) n++;
      next.set(name, n + 1);
      used.add(`${name}_${n}`);
      d.set(N('T'), PDFHexString.fromText(`${name}_${n}`));
      keep.push(ref);
    }
    while (list.size()) list.remove(list.size() - 1);
    for (const k of keep) list.push(k instanceof PDFRef ? renamed.get(k.toString()) ?? k : k);
    for (let i = 0; i < list.size(); i++) { const d = list.lookup(i); if (d instanceof PDFDict) { const k = group(d); if (k) run(k, depth + 1); } }
  };
  run(top, 0);
  const co = (acro as PDFDict).lookup(N('CO'));
  if (co instanceof PDFArray && renamed.size) for (let i = 0; i < co.size(); i++) { const f = renamed.get(String(co.get(i))); if (f) co.set(i, f); }
}

/* ------------------------------------------------------------------ the numbers of the pages */

interface Labelled { range: number; value: number }
interface Labels { ranges: { start: number; dict: PDFDict }[]; pages: Labelled[] }

/** What number each page carries, before pages are added, moved or taken away. */
export function readLabels(doc: PDFDocument): Labels | undefined {
  const root = doc.catalog.lookup(N('PageLabels'));
  if (!(root instanceof PDFDict)) return undefined;
  const ranges: Labels['ranges'] = [];
  const seen = new Set<PDFDict>();
  const walk = (node: PDFDict, depth: number) => {
    if (seen.has(node)) return;
    seen.add(node);
    const nums = node.lookup(N('Nums')), kids = node.lookup(N('Kids'));
    if (nums instanceof PDFArray) for (let i = 0; i + 1 < nums.size(); i += 2) { const k = nums.lookup(i), d = nums.lookup(i + 1); if (k instanceof PDFNumber && d instanceof PDFDict) ranges.push({ start: k.asNumber(), dict: d }); }
    if (kids instanceof PDFArray && depth < 32) for (let i = 0; i < kids.size(); i++) { const k = kids.lookup(i); if (k instanceof PDFDict) walk(k, depth + 1); }
  };
  walk(root, 0);
  if (!ranges.length) return undefined;
  ranges.sort((a, b) => a.start - b.start);
  const pages: Labelled[] = [];
  for (let p = 0, r = -1; p < doc.getPageCount(); p++) {
    while (r + 1 < ranges.length && ranges[r + 1].start <= p) r++;
    const st = r < 0 ? 1 : (ranges[r].dict.lookup(N('St')) as PDFNumber | undefined)?.asNumber?.() ?? 1;
    pages.push({ range: r, value: st + p - (r < 0 ? 0 : ranges[r].start) });
  }
  return { ranges, pages };
}

/**
 * Write the ranges again for the new sequence: `order` gives the old index of every page, -1 for a new one.
 * A range moves with its pages; inside it the numbers run on, over a page that is gone or one that came in.
 */
export function writeLabels(doc: PDFDocument, was: Labels | undefined, order: number[]): void {
  if (!was) return;
  const nums: unknown[] = [];
  let now = -2, ends = 0;
  const seen = new Set<number>();
  const following = (i: number) => { for (let k = i; k < order.length; k++) if (order[k] >= 0) return was.pages[order[k]]; return undefined; };
  for (let i = 0; i < order.length; i++) {
    const old = order[i] >= 0 ? was.pages[order[i]] : undefined;
    const range = old ? old.range : now >= -1 ? now : following(i)?.range ?? -1;
    // the same range goes on, unless pages of it were put in another order
    if (range === now && (!old || old.value >= ends)) { ends = old?.value ?? ends; continue; }
    const dict = range < 0 ? (doc.context.obj({ S: 'D' }) as PDFDict) : (was.ranges[range].dict.clone(doc.context) as PDFDict);
    if (seen.has(range) && old) { if (old.value > 1) dict.set(N('St'), PDFNumber.of(old.value)); else dict.delete(N('St')); }
    seen.add(range);
    nums.push(i, dict);
    now = range; ends = old?.value ?? 0;
  }
  doc.catalog.set(N('PageLabels'), doc.context.obj({ Nums: nums as any }));
}

/** The library keeps a list of the pages: after the tree was changed by hand it has to be read again. */
export function refreshPages(doc: PDFDocument): void {
  (doc as any).pageCache?.invalidate?.();
  (doc as any).pageCount = undefined;
}
