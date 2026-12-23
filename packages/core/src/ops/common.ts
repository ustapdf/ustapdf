import { PDFArray, PDFDict, PDFDocument, PDFName, PDFPageLeaf, PDFRef, PDFStream } from '@cantoo/pdf-lib';
import { PdfToolError, notePageCount } from '../util.js';
import { findRestrictions } from '../restrict.js';
import { isSealed, mendDecrypted, openSealed, permitted, saveSealed } from './seal.js';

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
  const seen = new Set<string>();
  const stack: unknown[] = [ctx.trailerInfo.Root, ctx.trailerInfo.Info, ctx.trailerInfo.Encrypt].filter(Boolean);
  while (stack.length) {
    const o = stack.pop();
    if (o instanceof PDFRef) {
      const k = o.toString();
      if (seen.has(k)) continue;
      seen.add(k);
      stack.push(ctx.lookup(o));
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
  const walk = (arr: PDFArray, depth = 0) => {
    if (depth > 32) return;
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
}

/**
 * Re-order (and drop) pages by rewriting the page tree in place, so that every page keeps its
 * identity: form fields, bookmarks and links that point at pages stay valid.
 * `order` holds zero-based indices and must not repeat.
 */
export function setPageOrder(doc: PDFDocument, order: number[]) {
  const pages = doc.getPages();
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
  const kids = doc.context.obj(order.map((i) => pages[i].ref)) as PDFArray;
  for (const i of order) pages[i].node.set(PDFName.of('Parent'), rootRef);
  root.set(PDFName.of('Kids'), kids);
  root.set(PDFName.of('Count'), doc.context.obj(order.length));
  // let pdf-lib rebuild its page cache
  (doc as any).pageCache?.invalidate?.();
  pruneOrphanFields(doc);
}
