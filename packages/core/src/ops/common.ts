import { createPDFAcroField, PDFAcroForm, PDFAcroNonTerminal, PDFArray, PDFDict, PDFDocument, PDFInvalidObject, PDFName, PDFPage, PDFPageLeaf, PDFRef, PDFStream } from '@cantoo/pdf-lib';
import { PdfToolError, notePageCount } from '../util.js';
import { findRestrictions } from '../restrict.js';
import { joinFields, readLabels, refreshPages, writeLabels } from './carry.js';
import { isSealed, mendDecrypted, openSealed, permitted, saveSealed } from './seal.js';

/*
 * The library lists the fields of a form by going down into every group. In a file made for it the groups hold
 * each other, and the list never ended: every group is entered once.
 */
type Listed = ReturnType<PDFAcroForm['getAllFields']>;
PDFAcroForm.prototype.getAllFields = function (this: PDFAcroForm): Listed {
  const out: Listed = [], seen = new Set<PDFDict>(), todo = [...this.getFields()].reverse();
  while (todo.length) {
    const field = todo.pop()!, [model] = field;
    if (seen.has(model.dict)) continue;
    seen.add(model.dict);
    out.push(field);
    if (model instanceof PDFAcroNonTerminal) todo.push(...kidsOf(model).reverse());
  }
  return out;
};
const kidsOf = (g: PDFAcroNonTerminal): Listed => {
  const kids = g.Kids(), out: Listed = [];
  if (kids) for (let i = 0; i < kids.size(); i++) { const ref = kids.get(i), d = kids.lookup(i); if (ref instanceof PDFRef && d instanceof PDFDict) out.push([createPDFAcroField(d, ref), ref]); }
  return out;
};

export const restrictedError = (what = 'This PDF is restricted: its author does not allow this, and it needs the owner password') => new PdfToolError(what, {
  code: 'restricted', next: 'ask the user for the owner password and call decrypt_pdf with it; viewing, search_text, render_page and save_pdf (protection kept) work without it',
});

/** For operations that only read: a restricted PDF (see restrict.ts) opens like in any reader. */
export async function loadToRead(bytes: Uint8Array): Promise<PDFDocument> {
  return load(bytes, await findRestrictions(bytes) ? '' : undefined);
}

// parseSpeed / objectsPerTick: pdf-lib pauses with a timer every 100 objects read and 50 written, so that a
// page stays responsive; on a 5,000-page file those pauses were most of the time an edit took.
export async function load(bytes: Uint8Array, password?: string): Promise<PDFDocument> {
  // a restricted document, and its author allows what is being done (the tool was asked, see tools.ts):
  // it is opened as every reader opens it, and save() writes it with the protection it has
  if (password === undefined && permitted(bytes) && await findRestrictions(bytes)) return openSealed(bytes);
  try {
    const doc = await PDFDocument.load(bytes, { updateMetadata: false, parseSpeed: 5000, password } as any);
    if (password !== undefined) await mendDecrypted(doc, bytes);
    return doc;
  } catch (e: any) {
    const msg = String(e?.message ?? e);
    if (/encrypt/i.test(msg) || /password/i.test(msg)) {
      if (password === undefined && await findRestrictions(bytes)) throw restrictedError();
      throw new PdfToolError(password
        ? 'Wrong password for this encrypted PDF'
        : 'This PDF is encrypted: open it with its password');
    }
    throw new PdfToolError(`Could not parse PDF: ${msg}`, { why: 'the file is damaged, incomplete (still downloading or copying) or not a PDF', next: 'try the repair tool (repair with path); or check the file opens in another viewer, re-save or print it to a new PDF there and open that copy' });
  }
}

export async function save(doc: PDFDocument): Promise<Uint8Array> {
  doc.setModificationDate(new Date());
  // what was taken out of the document is not written: a deleted page or the text before a change could be read in the file
  await doc.flush();
  collectGarbage(doc);
  const out = isSealed(doc) ? await saveSealed(doc) : await doc.save({ useObjectStreams: true , objectsPerTick: 5000});
  notePageCount(out, doc.getPageCount());
  return out;
}

/**
 * Delete every indirect object that can no longer be reached from the trailer (mark & sweep).
 * pdf-lib writes all objects it holds, so content that was unhooked from the document (old page
 * streams, fonts, removed attachments…) would otherwise stay in the saved file and be recoverable.
 */
export function collectGarbage(doc: PDFDocument): number {
  const ctx = doc.context;
  // a page that is no longer in the document goes too, though a link or a bookmark still names it
  const pages = doc.getPages(), inTree = new Set(pages.map((p) => p.ref.toString()));
  const count = doc.catalog.Pages().lookup(PDFName.of('Count')) as { asNumber?: () => number } | undefined;
  const whole = count?.asNumber?.() === pages.length;
  const seen = new Set<string>();
  const stack: unknown[] = [ctx.trailerInfo.Root, ctx.trailerInfo.Info, ctx.trailerInfo.Encrypt].filter(Boolean);
  while (stack.length) {
    const o = stack.pop();
    if (o instanceof PDFRef) {
      const k = o.toString();
      if (seen.has(k)) continue;
      const t = ctx.lookup(o);
      if (whole && t instanceof PDFDict && t.get(PDFName.of('Type')) === PDFName.of('Page') && !inTree.has(k)) continue;
      seen.add(k);
      stack.push(t);
    } else if (o instanceof PDFInvalidObject) {
      // an object the library could not read may name others: those stay, the rest is still thrown away
      // (keeping everything would leave redacted text in the file because of one damaged object)
      for (const m of rawOf(o).matchAll(/(?<!\d)(\d{1,10})\s+(\d{1,5})\s+R(?![A-Za-z0-9])/g)) stack.push(PDFRef.of(+m[1], +m[2]));
    } else if (o instanceof PDFDict) {
      for (const [, v] of o.entries()) stack.push(v);
    } else if (o instanceof PDFArray) {
      for (const v of o.asArray()) stack.push(v);
    } else if (o instanceof PDFStream) {
      for (const [, v] of o.dict.entries()) stack.push(v);
    }
  }
  let n = 0;
  for (const [ref] of ctx.enumerateIndirectObjects()) if (!seen.has(ref.toString())) { ctx.delete(ref); n++; }
  return n;
}

/** The bytes of an object the library could not read, a letter per byte. */
export function rawOf(o: PDFInvalidObject): string {
  const b = new Uint8Array(o.sizeInBytes());
  o.copyBytesInto(b, 0);
  let s = '';
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return s;
}

/** A page the library cannot read would be left as it is, or a blank one put beside it, while the result says it is done. */
export function checkPages(doc: PDFDocument, shown?: number) {
  const seen = new Set<unknown>(), todo: unknown[] = [doc.catalog.get(PDFName.of('Pages'))];
  let broken = shown !== undefined && shown !== doc.getPageCount();
  while (todo.length && !broken) {
    const raw = todo.pop(), o = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
    if (seen.has(o)) continue;
    seen.add(o);
    if (!(o instanceof PDFDict)) { broken = true; break; }
    const kids = o.lookup(PDFName.of('Kids'));
    if (kids instanceof PDFArray) todo.push(...kids.asArray());
  }
  if (broken) throw new PdfToolError('A page of this PDF is damaged, so nothing can be redacted safely: what is on it would stay in the file', { next: 'use the repair tool, check the pages with render_page, and redact the repaired copy' });
}

/** The content streams of a page, with the list that names them when it is an object of its own. */
export function contentRefs(doc: PDFDocument, node: PDFDict): PDFRef[] {
  const c = node.get(PDFName.of('Contents')), list = c instanceof PDFRef ? doc.context.lookup(c) : c;
  return [...c instanceof PDFRef ? [c] : [], ...list instanceof PDFArray ? list.asArray().filter((x): x is PDFRef => x instanceof PDFRef) : []];
}

/** Throw content away that no page draws any more, whatever else in the file still names it. */
export function dropContent(doc: PDFDocument, old: PDFRef[]) {
  const used = new Set(doc.getPages().flatMap((p) => contentRefs(doc, p.node)).map(String));
  for (const r of old) if (!used.has(String(r))) doc.context.delete(r);
}

/** Open, mutate, save. */
export async function edit(bytes: Uint8Array, fn: (doc: PDFDocument) => Promise<void> | void): Promise<Uint8Array> {
  const doc = await load(bytes);
  await fn(doc);
  return save(doc);
}

const isWidget = (d: unknown): d is PDFDict => d instanceof PDFDict && d.get(PDFName.of('Subtype')) === PDFName.of('Widget');

function widgetRefsOnPages(doc: PDFDocument): Set<string> {
  const s = new Set<string>();
  for (const p of doc.getPages()) {
    const annots = p.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (!annots) continue;
    for (const r of annots.asArray()) if (r instanceof PDFRef && isWidget(doc.context.lookup(r))) s.add(r.toString());
  }
  return s;
}

/** Drop form fields whose widgets are no longer on any page (after deleting / replacing pages). */
export function pruneOrphanFields(doc: PDFDocument) {
  const acro = doc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
  const fields = acro?.lookupMaybe(PDFName.of('Fields'), PDFArray);
  if (!fields) return;
  const live = widgetRefsOnPages(doc);
  const seen = new Set<PDFArray>();
  const walk = (arr: PDFArray, depth = 0) => {
    if (depth > 32 || seen.has(arr)) return;
    seen.add(arr);
    for (let i = arr.size() - 1; i >= 0; i--) {
      const ref = arr.get(i);
      const d = arr.lookup(i);
      if (!(d instanceof PDFDict)) { arr.remove(i); continue; }
      const kids = d.lookupMaybe(PDFName.of('Kids'), PDFArray);
      if (kids) {
        walk(kids, depth + 1);
        if (kids.size() === 0) arr.remove(i);
      } else if (isWidget(d) && !(ref instanceof PDFRef && live.has(ref.toString()))) arr.remove(i);
    }
  };
  walk(fields);
}

/** Register fields of widgets that were copied onto pages (merge / extract / insert) in the AcroForm. */
export function adoptCopiedFields(doc: PDFDocument) {
  const roots = new Map<string, PDFRef>();
  for (const p of doc.getPages()) {
    const annots = p.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (!annots) continue;
    for (const r of annots.asArray()) {
      if (!(r instanceof PDFRef)) continue;
      let ref = r;
      let d = doc.context.lookup(r);
      if (!isWidget(d)) continue;
      for (let guard = 0; guard < 32; guard++) {
        const parent = (d as PDFDict).get(PDFName.of('Parent'));
        if (!(parent instanceof PDFRef)) break;
        ref = parent;
        d = doc.context.lookup(parent);
      }
      roots.set(ref.toString(), ref);
    }
  }
  if (!roots.size) return;
  let acro = doc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
  if (!acro) {
    acro = doc.context.obj({ Fields: [] }) as PDFDict;
    doc.catalog.set(PDFName.of('AcroForm'), doc.context.register(acro));
  }
  let fields = acro.lookupMaybe(PDFName.of('Fields'), PDFArray);
  if (!fields) { fields = doc.context.obj([]) as PDFArray; acro.set(PDFName.of('Fields'), fields); }
  const have = new Set(fields.asArray().map((x) => x.toString()));
  for (const [k, ref] of roots) if (!have.has(k)) fields.push(ref);
  pruneOrphanFields(doc); // boxes on pages that were not taken along
  joinFields(doc);
}

/**
 * Re-order (and drop) pages by rewriting the page tree in place, so that every page keeps its
 * identity: form fields, bookmarks and links that point at pages stay valid.
 * `order` holds zero-based indices and must not repeat.
 */
export function setPageOrder(doc: PDFDocument, order: number[]) {
  const pages = doc.getPages();
  setPages(doc, order.map((i) => pages[i]), order);
}

/** The same with the pages themselves, copies among them; `order` tells which old page each one is. */
export function setPages(doc: PDFDocument, next: PDFPage[], order: number[]) {
  const labels = readLabels(doc), pages = [...doc.getPages()];
  const root = doc.catalog.Pages();
  const rootRef = doc.catalog.get(PDFName.of('Pages')) as PDFRef;
  for (const p of pages) {
    const leaf: PDFPageLeaf = p.node;
    for (const key of ['Resources', 'MediaBox', 'CropBox', 'Rotate']) {
      const k = PDFName.of(key);
      if (!leaf.has(k)) {
        const inherited = leaf.getInheritableAttribute(k);
        if (inherited) leaf.set(k, inherited);
      }
    }
  }
  const kids = doc.context.obj(next.map((p) => p.ref)) as PDFArray;
  for (const p of next) p.node.set(PDFName.of('Parent'), rootRef);
  root.set(PDFName.of('Kids'), kids);
  root.set(PDFName.of('Count'), doc.context.obj(next.length));
  refreshPages(doc);
  writeLabels(doc, labels, order);
  pruneOrphanFields(doc);
}
