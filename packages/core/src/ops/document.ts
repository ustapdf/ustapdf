import {
  PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNull, PDFNumber, PDFRawStream, PDFRef, PDFStream, PDFString,
  decodePDFRawStream,
} from '@cantoo/pdf-lib';
import { countSignatures, pageFrame, parsePages, PdfToolError, round } from '../util.js';
import { collectGarbage, load, save, loadToRead, restrictedError } from './common.js';
import { allowsEverything, findRestrictions } from '../restrict.js';
import { saveEncrypted } from './seal.js';
import { scriptSites } from './scripts.js';

const dec = (o: unknown) => (o instanceof PDFString || o instanceof PDFHexString ? o.decodeText() : o instanceof PDFName ? o.decodeText() : undefined);

/* ------------------------------------------------------------------ info */

export interface DocInfo {
  pageCount: number;
  pdfVersion?: string;
  encrypted: boolean;
  metadata: Record<string, string | undefined>;
  pages: { page: number; width: number; height: number; rotation: number; sizeName?: string }[];
  hasForm: boolean;
  fieldCount: number;
  outlineCount: number;
  attachmentCount: number;
  annotationCount: number;
  bytes: number;
}

function sizeName(w: number, h: number): string | undefined {
  const names: [string, number, number][] = [['A3', 841.89, 1190.55], ['A4', 595.28, 841.89], ['A5', 419.53, 595.28], ['Letter', 612, 792], ['Legal', 612, 1008]];
  for (const [n, a, b] of names) {
    if (Math.abs(w - a) < 3 && Math.abs(h - b) < 3) return n;
    if (Math.abs(w - b) < 3 && Math.abs(h - a) < 3) return `${n} landscape`;
  }
  return undefined;
}

/** Metadata in the wild is often malformed (e.g. empty dates); never let it break inspection. */
function safe<T>(fn: () => T): T | undefined {
  try { return fn(); } catch { return undefined; }
}

export async function getInfo(bytes: Uint8Array): Promise<DocInfo> {
  return infoOf(await loadToRead(bytes), bytes);
}

/**
 * One parse for open_pdf: whether the file is encrypted and, when it is not, its info.
 * (It used to be parsed separately for isEncrypted, the page count and getInfo.)
 */
export async function inspect(bytes: Uint8Array): Promise<{ encrypted: true } | { encrypted: false; info: DocInfo; /** the parsed file, for checks that would otherwise parse it again */ parsed?: PDFDocument }> {
  let doc: PDFDocument;
  try {
    doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, parseSpeed: 5000 });
  } catch {
    return { encrypted: false, info: await getInfo(bytes) }; // load() turns the failure into a clear error
  }
  if (doc.isEncrypted) return { encrypted: true };
  return { encrypted: false, info: infoOf(doc, bytes), parsed: doc };
}

function infoOf(doc: PDFDocument, bytes: Uint8Array): DocInfo {
  const header = new TextDecoder().decode(bytes.subarray(0, 16));
  let fieldCount = 0;
  try { fieldCount = doc.getForm().getFields().length; } catch { /* none */ }
  let annotationCount = 0;
  const pages = doc.getPages().map((p, i) => {
    annotationCount += p.node.Annots()?.size() ?? 0;
    const f = pageFrame(p);
    return { page: i + 1, width: round(f.width), height: round(f.height), rotation: f.rotation, sizeName: sizeName(f.width, f.height) };
  });
  return {
    pageCount: doc.getPageCount(),
    pdfVersion: /%PDF-(\d\.\d)/.exec(header)?.[1],
    encrypted: doc.isEncrypted,
    metadata: {
      title: safe(() => doc.getTitle()), author: safe(() => doc.getAuthor()), subject: safe(() => doc.getSubject()),
      keywords: safe(() => doc.getKeywords()), creator: safe(() => doc.getCreator()), producer: safe(() => doc.getProducer()),
      creationDate: safe(() => doc.getCreationDate()?.toISOString()), modificationDate: safe(() => doc.getModificationDate()?.toISOString()),
      language: safe(() => dec(doc.catalog.lookup(PDFName.of('Lang')))),
    },
    pages,
    hasForm: fieldCount > 0,
    fieldCount,
    outlineCount: countOutline(doc),
    attachmentCount: listEmbedded(doc).length,
    annotationCount,
    bytes: bytes.byteLength,
  };
}

export async function setMetadata(bytes: Uint8Array, m: { title?: string; author?: string; subject?: string; keywords?: string[] | string; creator?: string; producer?: string; language?: string }): Promise<Uint8Array> {
  const doc = await load(bytes);
  if (m.title !== undefined) doc.setTitle(m.title, { showInWindowTitleBar: true });
  if (m.author !== undefined) doc.setAuthor(m.author);
  if (m.subject !== undefined) doc.setSubject(m.subject);
  if (m.keywords !== undefined) doc.setKeywords(Array.isArray(m.keywords) ? m.keywords : m.keywords.split(/\s*,\s*/));
  if (m.creator !== undefined) doc.setCreator(m.creator);
  if (m.producer !== undefined) doc.setProducer(m.producer);
  if (m.language !== undefined) doc.setLanguage(m.language);
  return save(doc);
}

/* ------------------------------------------------------------------ outline / bookmarks */

export interface OutlineItem { title: string; page: number | null; children?: OutlineItem[] }

function countOutline(doc: PDFDocument): number {
  const root = doc.catalog.lookupMaybe(PDFName.of('Outlines'), PDFDict);
  let n = 0;
  const seen = new Set<PDFDict>();
  const walk = (d: PDFDict | undefined, depth = 0) => {
    while (d && !seen.has(d) && depth < 64) {
      seen.add(d);
      n++;
      walk(d.lookupMaybe(PDFName.of('First'), PDFDict), depth + 1);
      d = d.lookupMaybe(PDFName.of('Next'), PDFDict);
    }
  };
  walk(root?.lookupMaybe(PDFName.of('First'), PDFDict));
  return n;
}

function resolveDestPage(doc: PDFDocument, dest: unknown, pageRefs: PDFRef[]): number | null {
  let d: unknown = dest instanceof PDFRef ? doc.context.lookup(dest) : dest;
  if (d instanceof PDFString || d instanceof PDFHexString || d instanceof PDFName) {
    const name = dec(d)!;
    d = lookupNamedDest(doc, name);
  }
  if (d instanceof PDFDict) d = d.lookup(PDFName.of('D'));
  if (d instanceof PDFArray && d.size()) {
    const first = d.get(0);
    if (first instanceof PDFRef) {
      const i = pageRefs.findIndex((r) => r === first || (r.objectNumber === first.objectNumber && r.generationNumber === first.generationNumber));
      return i >= 0 ? i + 1 : null;
    }
    if (first instanceof PDFNumber) return first.asNumber() + 1;
  }
  return null;
}

function lookupNamedDest(doc: PDFDocument, name: string): unknown {
  const old = doc.catalog.lookupMaybe(PDFName.of('Dests'), PDFDict);
  if (old) {
    const v = old.lookup(PDFName.of(name));
    if (v) return v;
  }
  const tree = doc.catalog.lookupMaybe(PDFName.of('Names'), PDFDict)?.lookupMaybe(PDFName.of('Dests'), PDFDict);
  const seen = new Set<PDFDict>(); // (a damaged or made-up tree may lead back to itself)
  const search = (node: PDFDict | undefined, depth = 0): unknown => {
    if (!node || depth > 32 || seen.has(node)) return undefined;
    seen.add(node);
    const names = node.lookupMaybe(PDFName.of('Names'), PDFArray);
    if (names) for (let i = 0; i + 1 < names.size(); i += 2) if (dec(names.lookup(i)) === name) return names.lookup(i + 1);
    const kids = node.lookupMaybe(PDFName.of('Kids'), PDFArray);
    if (kids) for (let i = 0; i < kids.size(); i++) {
      const r = search(kids.lookup(i) as PDFDict, depth + 1);
      if (r) return r;
    }
    return undefined;
  };
  return search(tree);
}

export async function getOutline(bytes: Uint8Array): Promise<OutlineItem[]> {
  const doc = await loadToRead(bytes);
  const refs = doc.getPages().map((p) => p.ref);
  const seen = new Set<PDFDict>();
  const walk = (d: PDFDict | undefined, depth = 0): OutlineItem[] => {
    const items: OutlineItem[] = [];
    while (d && !seen.has(d) && seen.size < 200000 && depth < 64) {
      seen.add(d);
      const action = d.lookupMaybe(PDFName.of('A'), PDFDict);
      const dest = d.get(PDFName.of('Dest')) ?? action?.get(PDFName.of('D'));
      const kids = walk(d.lookupMaybe(PDFName.of('First'), PDFDict), depth + 1);
      items.push({ title: dec(d.lookup(PDFName.of('Title'))) ?? '', page: dest ? resolveDestPage(doc, dest, refs) : null, ...(kids.length ? { children: kids } : {}) });
      d = d.lookupMaybe(PDFName.of('Next'), PDFDict);
    }
    return items;
  };
  return walk(doc.catalog.lookupMaybe(PDFName.of('Outlines'), PDFDict)?.lookupMaybe(PDFName.of('First'), PDFDict));
}

/** Replace the whole bookmark tree. */
export async function setOutline(bytes: Uint8Array, items: OutlineItem[]): Promise<Uint8Array> {
  const doc = await load(bytes);
  const ctx = doc.context;
  const pages = doc.getPages();
  const rootRef = ctx.nextRef();
  const build = (list: OutlineItem[], parent: PDFRef): { first?: PDFRef; last?: PDFRef; count: number } => {
    const refs = list.map(() => ctx.nextRef());
    let count = 0;
    list.forEach((it, i) => {
      const dict: Record<string, any> = { Title: PDFHexString.fromText(it.title), Parent: parent };
      if (i > 0) dict.Prev = refs[i - 1];
      if (i < list.length - 1) dict.Next = refs[i + 1];
      if (it.page) {
        const p = pages[parsePages(it.page, pages.length)[0]];
        dict.Dest = ctx.obj([p.ref, PDFName.of('XYZ'), PDFNull, PDFNull, PDFNull]);
      }
      if (it.children?.length) {
        const sub = build(it.children, refs[i]);
        dict.First = sub.first;
        dict.Last = sub.last;
        dict.Count = -sub.count; // closed by default
      }
      ctx.assign(refs[i], ctx.obj(dict));
      count += 1;
    });
    return { first: refs[0], last: refs[refs.length - 1], count };
  };
  const top = build(items, rootRef);
  ctx.assign(rootRef, ctx.obj({ Type: 'Outlines', ...(top.first ? { First: top.first, Last: top.last } : {}), Count: top.count }));
  doc.catalog.set(PDFName.of('Outlines'), rootRef);
  if (items.length) doc.catalog.set(PDFName.of('PageMode'), PDFName.of('UseOutlines'));
  return save(doc);
}

/* ------------------------------------------------------------------ attachments */

interface Embedded { name: string; spec: PDFDict }

function listEmbedded(doc: PDFDocument): Embedded[] {
  const out: Embedded[] = [];
  const root = doc.catalog.lookupMaybe(PDFName.of('Names'), PDFDict)?.lookupMaybe(PDFName.of('EmbeddedFiles'), PDFDict);
  const seen = new Set<PDFDict>();
  const walk = (node: PDFDict | undefined, depth = 0) => {
    if (!node || depth > 32 || seen.has(node)) return;
    seen.add(node);
    const names = node.lookupMaybe(PDFName.of('Names'), PDFArray);
    if (names) for (let i = 0; i + 1 < names.size(); i += 2) {
      const spec = names.lookup(i + 1);
      if (spec instanceof PDFDict) out.push({ name: dec(spec.lookup(PDFName.of('UF'))) ?? dec(spec.lookup(PDFName.of('F'))) ?? dec(names.lookup(i)) ?? `file${i / 2}`, spec });
    }
    const kids = node.lookupMaybe(PDFName.of('Kids'), PDFArray);
    if (kids) for (let i = 0; i < kids.size(); i++) walk(kids.lookup(i) as PDFDict, depth + 1);
  };
  walk(root);
  return out;
}

function embeddedBytes(e: Embedded): Uint8Array {
  const stream = e.spec.lookupMaybe(PDFName.of('EF'), PDFDict)?.lookup(PDFName.of('F'));
  if (stream instanceof PDFRawStream) return decodePDFRawStream(stream).decode();
  if (stream instanceof PDFStream) return stream.getContents();
  throw new PdfToolError(`Attachment "${e.name}" has no data`);
}

export async function listAttachments(bytes: Uint8Array): Promise<{ name: string; size: number; description?: string }[]> {
  const doc = await loadToRead(bytes);
  return listEmbedded(doc).map((e) => {
    let size = 0;
    try { size = embeddedBytes(e).byteLength; } catch { /* broken */ }
    return { name: e.name, size, description: dec(e.spec.lookup(PDFName.of('Desc'))) };
  });
}

export async function getAttachment(bytes: Uint8Array, name: string): Promise<Uint8Array> {
  const doc = await loadToRead(bytes);
  const e = listEmbedded(doc).find((x) => x.name === name);
  if (!e) throw new PdfToolError(`No attachment named "${name}"`);
  return embeddedBytes(e);
}

export async function addAttachment(bytes: Uint8Array, file: Uint8Array, name: string, o: { mimeType?: string; description?: string } = {}): Promise<Uint8Array> {
  const doc = await load(bytes);
  // two files of one name could not be told apart: the new one is numbered, as a folder does it
  const have = new Set(listEmbedded(doc).map((e) => e.name)), wanted = name;
  for (let n = 2; have.has(name); n++) name = wanted.replace(/(\.[^.]*)?$/, (ext) => ` (${n})${ext}`);
  await doc.attach(file, name, { mimeType: o.mimeType ?? 'application/octet-stream', description: o.description, creationDate: new Date(), modificationDate: new Date() });
  return save(doc);
}

export async function removeAttachments(bytes: Uint8Array, names?: string[]): Promise<Uint8Array> {
  const doc = await load(bytes);
  const namesDict = doc.catalog.lookupMaybe(PDFName.of('Names'), PDFDict);
  if (!namesDict) return bytes;
  const keep = names ? listEmbedded(doc).filter((e) => !names.includes(e.name)) : [];
  if (!names) namesDict.delete(PDFName.of('EmbeddedFiles'));
  else {
    const arr: any[] = [];
    keep.forEach((e) => arr.push(PDFHexString.fromText(e.name), e.spec));
    namesDict.set(PDFName.of('EmbeddedFiles'), doc.context.obj({ Names: arr }));
  }
  // the catalog's associated-files list (PDF/A-3) must not keep the removed files alive
  const af = doc.catalog.lookupMaybe(PDFName.of('AF'), PDFArray);
  if (af) {
    const keepSpecs = new Set<unknown>(keep.map((e) => e.spec));
    for (let i = af.size() - 1; i >= 0; i--) if (!keepSpecs.has(af.lookup(i))) af.remove(i);
    if (!af.size()) doc.catalog.delete(PDFName.of('AF'));
  }
  collectGarbage(doc);
  return save(doc);
}

/* ------------------------------------------------------------------ security */

export interface Permissions {
  printing?: boolean | 'lowResolution' | 'highResolution';
  modifying?: boolean; copying?: boolean; annotating?: boolean; fillingForms?: boolean;
  contentAccessibility?: boolean; documentAssembly?: boolean;
}

/** AES-256 password protection. With only an owner password the file opens freely but permissions apply. */
export async function encrypt(bytes: Uint8Array, o: { userPassword?: string; ownerPassword?: string; permissions?: Permissions }): Promise<Uint8Array> {
  if (!o.userPassword && !o.ownerPassword) throw new PdfToolError('Give a userPassword (to open) and/or an ownerPassword (to change permissions)');
  const doc = await load(bytes);
  const owner = o.ownerPassword ?? o.userPassword!;
  doc.encrypt({
    userPassword: o.userPassword ?? '',
    ownerPassword: owner,
    permissions: { printing: 'highResolution', modifying: false, copying: true, annotating: true, fillingForms: true, contentAccessibility: true, documentAssembly: false, ...o.permissions },
  });
  return saveEncrypted(doc);
}

/** What is written when a document is saved: one that was opened with a password keeps it. */
export async function savedBytes(d: { bytes: Uint8Array; protection?: { password?: string } }): Promise<{ bytes: Uint8Array; password?: 'kept' | 'lost' }> {
  if (!d.protection || await isEncrypted(d.bytes)) return { bytes: d.bytes };
  // encrypting rewrites the file, which would break a signature; and another program may have opened it for us
  if (!d.protection.password || countSignatures(d.bytes)) return { bytes: d.bytes, password: 'lost' };
  return { bytes: await encrypt(d.bytes, { userPassword: d.protection.password, permissions: { modifying: true, documentAssembly: true } }), password: 'kept' };
}

/** Remove encryption using the password. */
export async function decrypt(bytes: Uint8Array, password: string): Promise<Uint8Array> {
  const r = await findRestrictions(bytes);
  if (r && !password && !allowsEverything(r)) throw restrictedError();
  const doc = await load(bytes, password);
  return save(doc);
}

export async function isEncrypted(bytes: Uint8Array): Promise<boolean> {
  try {
    const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, parseSpeed: 5000 });
    return doc.isEncrypted;
  } catch {
    return false;
  }
}

/**
 * Remove hidden or risky content: document metadata, XMP, JavaScript, auto actions,
 * embedded files and (optionally) comments.
 *
 * metadata: every entry of the document information (also dates and entries a program made up), the
 * XMP of the document and of every object in it (pages, pictures, fonts …), private data of the
 * programs that made it (/PieceInfo) and page thumbnails, which can show a page as it once was.
 * javascript: everything show_javascript lists, taken from the same walk (scriptSites), with the
 * calculation order and the XFA form (XML with scripts of its own). Actions that only navigate stay.
 */
export async function sanitize(bytes: Uint8Array, o: { metadata?: boolean; javascript?: boolean; attachments?: boolean; comments?: boolean; links?: boolean } = {}): Promise<{ bytes: Uint8Array; removed: string[] }> {
  const opt = { metadata: true, javascript: true, attachments: true, comments: false, links: false, ...o };
  const doc = await load(bytes);
  const removed: string[] = [];
  const cat = doc.catalog;
  const look = (v: unknown) => (v instanceof PDFRef ? doc.context.lookup(v) : v);
  if (opt.metadata) {
    const info = (doc as any).getInfoDict() as PDFDict;
    for (const k of info.keys()) {
      const name = k.decodeText();
      if (name === 'Trapped') continue; // a print setting, says nothing about the document
      info.delete(k);
      removed.push(`metadata:${name}`);
    }
    if (cat.has(PDFName.of('Metadata'))) { cat.delete(PDFName.of('Metadata')); removed.push('xmp'); }
    for (const p of doc.getPages()) if (p.node.has(PDFName.of('Thumb'))) { p.node.delete(PDFName.of('Thumb')); removed.push('thumbnails'); }
    // every object the document reaches: its own XMP and the private data of programs
    const seen = new Set<unknown>();
    const stack: unknown[] = [doc.context.trailerInfo.Root];
    while (stack.length) {
      let v = stack.pop();
      if (v instanceof PDFRef) v = doc.context.lookup(v);
      if (v instanceof PDFStream) v = v.dict;
      if (!(v instanceof PDFDict) && !(v instanceof PDFArray)) continue;
      if (seen.has(v)) continue;
      seen.add(v);
      if (v instanceof PDFArray) { for (const x of v.asArray()) stack.push(x); continue; }
      if (look(v.get(PDFName.of('Metadata'))) instanceof PDFStream) { v.delete(PDFName.of('Metadata')); removed.push('objectMetadata'); }
      if (look(v.get(PDFName.of('PieceInfo'))) instanceof PDFDict) { v.delete(PDFName.of('PieceInfo')); removed.push('pieceInfo'); }
      for (const [, x] of v.entries()) stack.push(x);
    }
  }
  if (opt.javascript) {
    for (const site of scriptSites(doc)) { site.remove(); removed.push(...site.labels); }
    const acro = look(cat.get(PDFName.of('AcroForm')));
    if (acro instanceof PDFDict) {
      if (acro.has(PDFName.of('CO'))) { acro.delete(PDFName.of('CO')); removed.push('calculationOrder'); }
      if (acro.has(PDFName.of('XFA'))) { acro.delete(PDFName.of('XFA')); cat.delete(PDFName.of('NeedsRendering')); removed.push('xfa'); }
    }
  }
  if (opt.attachments) {
    const names = cat.lookupMaybe(PDFName.of('Names'), PDFDict);
    if (names?.has(PDFName.of('EmbeddedFiles'))) { names.delete(PDFName.of('EmbeddedFiles')); removed.push('attachments'); }
    // associated files (PDF/A-3) and file-attachment annotations hold the same embedded files
    if (cat.has(PDFName.of('AF'))) { cat.delete(PDFName.of('AF')); removed.push('attachments'); }
    for (const p of doc.getPages()) {
      const annots = p.node.Annots();
      if (!annots) continue;
      for (let i = annots.size() - 1; i >= 0; i--) {
        const a = annots.lookup(i);
        if (a instanceof PDFDict && a.get(PDFName.of('Subtype')) === PDFName.of('FileAttachment')) { annots.remove(i); removed.push('attachments'); }
      }
    }
  }
  if (opt.comments || opt.links) {
    for (const p of doc.getPages()) {
      const annots = p.node.Annots();
      if (!annots) continue;
      for (let i = annots.size() - 1; i >= 0; i--) {
        const a = annots.lookup(i);
        const t = a instanceof PDFDict ? dec(a.get(PDFName.of('Subtype'))) : undefined;
        if (t === 'Widget') continue;
        if ((t === 'Link' && opt.links) || (t !== 'Link' && opt.comments)) { annots.remove(i); removed.push(`annotation:${t}`); }
      }
    }
  }
  // removed attachments, XMP streams, scripts… must not survive as unreferenced objects
  collectGarbage(doc);
  const out = await doc.save({ useObjectStreams: true , objectsPerTick: 5000});
  return { bytes: out, removed: [...new Set(removed)] };
}

/**
 * Lossless size optimisation: rewrites the file with compressed object streams and drops
 * objects that are no longer referenced (e.g. left behind by previous edits).
 */
export async function optimize(bytes: Uint8Array): Promise<Uint8Array> {
  const doc = await load(bytes);
  collectGarbage(doc);
  return doc.save({ useObjectStreams: true , objectsPerTick: 5000});
}
