/*
 * Writing an encrypted PDF.
 *
 * A restricted PDF (restrict.ts) may be changed in the ways its author allows: fill in its form, add
 * comments, turn its pages. Such a change must leave the protection as it is: the same /Encrypt
 * dictionary, the same file identifier and the same key, so that the owner password still works and
 * nothing more is allowed afterwards than before. The key of a restricted PDF needs no password (the
 * user password is empty, which is how every reader opens it), so the file can be written again with
 * it. The owner password is never known here and is not needed.
 *
 * pdf-lib writes the streams of an encrypted file encrypted and leaves its strings as they are, while
 * the file says that both are encrypted: titles, bookmarks and field values then read as garbage in
 * every reader. encryptStrings() does the strings; it is used for new encryption (encrypt_pdf) as well.
 */
import { PDFArray, PDFBool, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFObject, PDFObjectCopier, PDFParser, PDFRef, PDFStream, PDFString } from '@cantoo/pdf-lib';
import { PdfToolError } from '../util.js';
import { mentionsEncrypt } from '../restrict.js';
import { wholeTable } from './xref.js';

type Enc = (data: Uint8Array) => Uint8Array;
/** What encrypts the strings and the streams of the object with this number. */
interface Keys { strings: (obj: number, gen: number) => Enc; streams: (obj: number, gen: number) => Enc; metadata: boolean }
interface Seal { raw: PDFDocument; keys: Keys; scope?: Scope }
interface Scope { active: boolean }

const seals = new WeakMap<PDFDocument, Seal>();
const allowed = new WeakMap<Uint8Array, Scope>();

/** While run() goes on, load() opens this restricted document: the caller has seen that its author allows what run() does. */
export async function withPermission<T>(bytes: Uint8Array, run: () => Promise<T>): Promise<T> {
  const scope: Scope = { active: true };
  allowed.set(bytes, scope);
  try { return await run(); } finally { scope.active = false; if (allowed.get(bytes) === scope) allowed.delete(bytes); }
}
export const permitted = (bytes: Uint8Array): boolean => !!allowed.get(bytes)?.active;
export const isSealed = (doc: PDFDocument): boolean => seals.has(doc);

const iv16 = (): Uint8Array => {
  const iv = new Uint8Array(16);
  const c = (globalThis as any).crypto;
  if (c?.getRandomValues) c.getRandomValues(iv); else for (let i = 0; i < 16; i++) iv[i] = Math.floor(256 * Math.random());
  return iv;
};

/** A cipher of the library as a function on bytes. AES (CBC): padded as 7.6.2 says, behind its initialisation vector. */
function encWith(make: () => any): Enc {
  return (data) => {
    const cipher = make();
    if (typeof cipher.encrypt !== 'function') throw new PdfToolError('This kind of encryption cannot be written');
    if (cipher.encrypt.length < 2) return cipher.encrypt(data); // RC4, or none (Identity)
    const pad = 16 - (data.length % 16);
    const padded = new Uint8Array(data.length + pad).fill(pad);
    padded.set(data);
    const iv = iv16(), body: Uint8Array = cipher.encrypt(padded, iv);
    const out = new Uint8Array(16 + body.length);
    out.set(iv);
    out.set(body, 16);
    return out;
  };
}

/**
 * What the library gets wrong when it opens an encrypted file with its password, put right from the file as it is:
 *  - it decrypts the cross-reference stream, which is never encrypted, then finds the objects by looking through
 *    the file and forgets what the trailer said: the document information (title, author) and the file identifier;
 *  - it decrypts the metadata of a file that says its metadata is not encrypted (/EncryptMetadata false).
 * Gives back the file as it is (not decrypted) and whether its metadata is plain.
 */
export async function mendDecrypted(doc: PDFDocument, bytes: Uint8Array): Promise<{ raw: PDFDocument; plainMetadata: boolean } | undefined> {
  if (!mentionsEncrypt(bytes)) return undefined;
  const raw = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, parseSpeed: 5000 });
  const enc = raw.context.lookup(raw.context.trailerInfo.Encrypt);
  if (!(enc instanceof PDFDict)) return undefined;
  const t = doc.context.trailerInfo, r = raw.context.trailerInfo;
  if (!t.Info && r.Info instanceof PDFRef && doc.context.lookup(r.Info) instanceof PDFDict) t.Info = r.Info;
  if (!t.ID && r.ID) t.ID = PDFObjectCopier.for(raw.context, doc.context).copy(r.ID);
  const v = enc.lookup(PDFName.of('V')), em = enc.lookup(PDFName.of('EncryptMetadata'));
  const plainMetadata = v instanceof PDFNumber && v.asNumber() >= 4 && em instanceof PDFBool && !em.asBoolean();
  if (plainMetadata) {
    const ref = raw.catalog.get(PDFName.of('Metadata')), stream = raw.context.lookup(ref);
    if (ref instanceof PDFRef && stream instanceof PDFStream) doc.context.assign(ref, PDFObjectCopier.for(raw.context, doc.context).copy(stream));
  }
  return { raw, plainMetadata };
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * Open a restricted PDF with its (empty) user password and keep what is needed to write it back as it was.
 * The library makes the ciphers while it reads the file and does not hand them out; they are taken where it
 * passes them to its parser. One file at a time, so that the ciphers are this file's.
 */
export function openSealed(bytes: Uint8Array): Promise<PDFDocument> {
  const run = async () => {
    const P = PDFParser as any, orig = P.forBytesWithOptions;
    let factory: any;
    P.forBytesWithOptions = function (...a: any[]) { if (a[5]) factory = a[5]; return orig.apply(this, a); };
    let doc: PDFDocument;
    try { doc = await PDFDocument.load(bytes, { password: '', updateMetadata: false, parseSpeed: 5000 } as any); } finally { P.forBytesWithOptions = orig; }
    if (!factory?.createCipherTransform) throw new PdfToolError('This restricted PDF cannot be changed here: its key could not be read', { next: 'unlock it with its owner password (decrypt_pdf)' });
    const mended = await mendDecrypted(doc, bytes);
    if (!mended) throw new PdfToolError('The protection of this PDF cannot be read');
    const keys: Keys = {
      strings: (o, g) => encWith(factory.createCipherTransform(o, g).StringCipherConstructor),
      streams: (o, g) => encWith(factory.createCipherTransform(o, g).StreamCipherConstructor),
      metadata: !mended.plainMetadata,
    };
    seals.set(doc, { raw: mended.raw, keys, scope: allowed.get(bytes) });
    return doc;
  };
  const p = queue.then(run, run);
  queue = p.catch(() => undefined);
  return p;
}

/**
 * Encrypt every string of the document, each with the key of the object it stands in. Not the strings of
 * the /Encrypt dictionary and not the /Contents of a signature (7.6.2), which readers take as they are.
 */
export function encryptStrings(doc: PDFDocument, key: (obj: number, gen: number) => Enc): void {
  const ctx = doc.context;
  const skip = ctx.trailerInfo.Encrypt instanceof PDFRef ? ctx.trailerInfo.Encrypt : undefined;
  const hex = (b: Uint8Array) => { let s = ''; for (let i = 0; i < b.length; i++) s += (b[i] < 16 ? '0' : '') + b[i].toString(16); return PDFHexString.of(s); };
  const done = new WeakSet<object>();
  for (const [ref, top] of ctx.enumerateIndirectObjects()) {
    if (ref === skip) continue;
    let enc: Enc | undefined;
    const str = (o: PDFObject): PDFObject | undefined => {
      if (!(o instanceof PDFString || o instanceof PDFHexString) || done.has(o)) return undefined;
      const out = hex((enc ??= key(ref.objectNumber, ref.generationNumber))(o.asBytes()));
      done.add(out);
      return out;
    };
    const walk = (o: PDFObject | undefined): void => {
      if (!o || done.has(o)) return;
      if (o instanceof PDFStream) return walk(o.dict);
      if (o instanceof PDFDict) {
        done.add(o);
        const signature = o.has(PDFName.of('ByteRange'));
        for (const [k, v] of o.entries()) {
          if (signature && k === PDFName.of('Contents')) continue;
          const s = str(v);
          if (s) o.set(k, s); else walk(v);
        }
      } else if (o instanceof PDFArray) {
        done.add(o);
        for (let i = 0; i < o.size(); i++) { const v = o.get(i), s = str(v); if (s) o.set(i, s); else walk(v); }
      }
    };
    const s = str(top);
    if (s) ctx.assign(ref, s); else walk(top);
  }
}

/** Everything the document still has to make before it is written (fonts, pictures, the looks of changed fields). */
async function settle(doc: PDFDocument): Promise<void> {
  if (doc.catalog.has(PDFName.of('AcroForm'))) doc.getForm().updateFieldAppearances();
  await doc.flush();
}

/** Write a document that doc.encrypt() was called on: the library encrypts its streams, this its strings. */
export async function saveEncrypted(doc: PDFDocument): Promise<Uint8Array> {
  const security = (doc.context as any).security;
  if (!security) throw new PdfToolError('The document is not set to be encrypted');
  await settle(doc);
  encryptStrings(doc, (o, g) => security.getEncryptFn(o, g));
  return wholeTable(await doc.save({ useObjectStreams: false, objectsPerTick: 5000, updateFieldAppearances: false, addDefaultPage: false }));
}

/** Write a document opened with openSealed() with the protection it came with. */
export async function saveSealed(doc: PDFDocument): Promise<Uint8Array> {
  const seal = seals.get(doc);
  if (!seal) throw new PdfToolError('The document was not opened to keep its protection');
  const ctx = doc.context, raw = seal.raw.context;
  await settle(doc);
  // the /Encrypt dictionary and the file identifier as they are in the file (the key depends on both)
  const encRef = raw.trailerInfo.Encrypt;
  const encDict = raw.lookup(encRef);
  if (!(encDict instanceof PDFDict)) throw new PdfToolError('The protection of this PDF cannot be read');
  const copy = PDFObjectCopier.for(raw, ctx).copy(encDict);
  if (encRef instanceof PDFRef) { ctx.assign(encRef, copy); ctx.trailerInfo.Encrypt = encRef; } else ctx.trailerInfo.Encrypt = ctx.register(copy);
  const id = raw.lookup(raw.trailerInfo.ID);
  if (id instanceof PDFArray) ctx.trailerInfo.ID = PDFObjectCopier.for(raw, ctx).copy(id);
  // metadata that the file says is not encrypted stays readable without the key
  const meta = seal.keys.metadata ? undefined : doc.catalog.get(PDFName.of('Metadata'));
  const same = (o: number, g: number) => meta instanceof PDFRef && meta.objectNumber === o && meta.generationNumber === g;
  encryptStrings(doc, seal.keys.strings);
  (ctx as any).security = { getEncryptFn: (o: number, g: number): Enc => (same(o, g) ? (d) => d : seal.keys.streams(o, g)) };
  const out = wholeTable(await doc.save({ useObjectStreams: false, objectsPerTick: 5000, updateFieldAppearances: false, addDefaultPage: false }));
  if (seal.scope?.active) allowed.set(out, seal.scope); // the operation may open what it wrote (a second pass)
  return out;
}
