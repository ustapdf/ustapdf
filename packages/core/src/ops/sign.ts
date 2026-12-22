/*
 * Certificate-based digital signatures (PAdES: ETSI.CAdES.detached, or adbe.pkcs7.detached),
 * readable by Acrobat and other PDF readers, with RFC 3161 signature time-stamps, document
 * time-stamps and long-term validation data (DSS: certificates, OCSP responses, CRLs),
 * plus verification and test certificates.
 *
 * Signing writes a signature field whose /Contents holds a CMS SignedData over the
 * /ByteRange (the whole file except the /Contents hex string). Documents that already
 * carry signatures are signed with an incremental update, so earlier signatures stay valid.
 */
import forge from 'node-forge';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFString, PDFPage, decodePDFRawStream } from '@cantoo/pdf-lib';
import type { FontProvider } from '../fonts.js';
import { resolveFont } from '../fonts.js';
import { detectImage, pageFrame, parsePages, PdfToolError } from '../util.js';
import * as cms from './pades.js';
import * as trust from './trust.js';
import type { HttpFn, TsaOptions } from './pades.js';

const { latin1, fromLatin1 } = cms;

/* ------------------------------------------------------------------ certificates */

const utf8 = (v: unknown) => { const s = String(v ?? ''); try { return forge.util.decodeUtf8(s); } catch { return s; } };

export interface CertificateInfo { subject: string; issuer: string; serial: string; validFrom: string; validTo: string; selfSigned: boolean; email?: string }

function certInfo(c: forge.pki.Certificate): CertificateInfo {
  const dn = (attrs: forge.pki.CertificateField[]) => attrs.map((a) => `${a.shortName ?? a.name}=${utf8(a.value)}`).join(', ');
  const selfSigned = cms.isSelfSigned(c);
  return {
    subject: dn(c.subject.attributes), issuer: dn(c.issuer.attributes), serial: c.serialNumber,
    validFrom: c.validity.notBefore.toISOString(), validTo: c.validity.notAfter.toISOString(), selfSigned,
    email: (c.subject.getField('E') ?? c.subject.getField({ name: 'emailAddress' }))?.value as string | undefined,
  };
}

export function readP12(p12: Uint8Array, password: string): { key: forge.pki.PrivateKey; cert: forge.pki.Certificate; chain: forge.pki.Certificate[] } {
  let parsed: forge.pkcs12.Pkcs12Pfx;
  try {
    parsed = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(latin1(p12)), password);
  } catch (e: any) {
    throw new PdfToolError(/mac|password|invalid/i.test(String(e?.message)) ? 'Could not open the certificate: wrong password or not a .p12/.pfx file' : `Could not read the certificate: ${e?.message ?? e}`);
  }
  const keyBag = [...(parsed.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag] ?? []), ...(parsed.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag] ?? [])][0];
  const certs = (parsed.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] ?? []).map((b) => b.cert).filter(Boolean) as forge.pki.Certificate[];
  if (!keyBag?.key) throw new PdfToolError('The certificate file has no private key (RSA keys are supported)', { why: 'a .cer/.crt holds only the public certificate; signing needs the .p12/.pfx export with the private key', next: 'export the certificate with its private key as .p12/.pfx, or for a test create one with create_certificate' });
  if (!certs.length) throw new PdfToolError('The certificate file has no certificate');
  const key = keyBag.key as forge.pki.rsa.PrivateKey;
  // the signing certificate is the one whose public key matches the private key
  const cert = certs.find((c) => (c.publicKey as forge.pki.rsa.PublicKey).n?.equals(key.n)) ?? certs[0];
  return { key, cert, chain: certs.filter((c) => c !== cert) };
}

export interface CreateCertificateOptions { name: string; email?: string; organization?: string; country?: string; years?: number; password: string }

/** Self-signed RSA-2048 signing certificate as a password-protected .p12 (for testing / internal use). */
export function createCertificate(o: CreateCertificateOptions): { p12: Uint8Array; certificatePem: string; info: CertificateInfo } {
  if (!o.password || o.password.length < 4) throw new PdfToolError('Choose a password of at least 4 characters for the certificate file');
  const keys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 });
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = '01' + forge.util.bytesToHex(forge.random.getBytesSync(15));
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + (o.years ?? 3) * 365.25 * 86400_000);
  // UTF8String so non-ASCII names survive (forge encodes on write, keeps bytes on parse)
  const u = (v: string) => ({ value: v, valueTagClass: forge.asn1.Type.UTF8 as any });
  const attrs: forge.pki.CertificateField[] = [{ name: 'commonName', ...u(o.name) }];
  if (o.organization) attrs.push({ name: 'organizationName', ...u(o.organization) });
  if (o.country) attrs.push({ name: 'countryName', value: o.country.toUpperCase().slice(0, 2) });
  if (o.email) attrs.push({ name: 'emailAddress', value: o.email });
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, nonRepudiation: true },
    { name: 'extKeyUsage', emailProtection: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const asn = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], o.password, { algorithm: '3des', friendlyName: o.name.normalize('NFD').replace(/[^\x20-\x7e]/g, '') || 'UstaPDF' });
  return { p12: fromLatin1(forge.asn1.toDer(asn).getBytes()), certificatePem: forge.pki.certificateToPem(cert), info: certInfo(cert) };
}

/* ------------------------------------------------------------------ signing */

/** A key that stays outside UstaPDF (smart card, OS certificate store): it signs a digest. */
export interface ExternalSigner {
  /** signing certificate, DER */
  certificate: Uint8Array;
  /** issuer certificates, DER (optional) */
  chain?: Uint8Array[];
  /** RSA PKCS#1 v1.5 signature over the digest (SHA-256) */
  signHash(digest: Uint8Array, digestOid: string): Promise<Uint8Array>;
}

export interface SignOptions {
  p12?: Uint8Array;
  password?: string;
  /** sign with an external key instead of a .p12 */
  external?: ExternalSigner;
  reason?: string;
  location?: string;
  contact?: string;
  /** signer name shown in readers (default: certificate common name) */
  name?: string;
  fieldName?: string;
  /** visible signature: page and box (visual coordinates, points, origin top-left) */
  page?: number;
  rect?: { x: number; y: number; width: number; height: number };
  /** PNG/JPEG of a hand-written signature shown in the box */
  image?: Uint8Array;
  /** extra line shown in the box */
  text?: string;
  /** reserved bytes for the signature (default 16384, 32768 with a time-stamp) */
  reserve?: number;
  /** "pades" (default): ETSI.CAdES.detached (PAdES baseline); "pkcs7": adbe.pkcs7.detached */
  format?: 'pades' | 'pkcs7';
  /** add an RFC 3161 signature time-stamp from this time-stamp authority */
  timestamp?: TsaOptions;
  /** HTTP access for time-stamps and revocation data (default: fetch) */
  http?: HttpFn;
}

function pdfDate(d: Date) {
  const p = (n: number) => String(n).padStart(2, '0');
  return `D:${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

function existingSignatures(doc: PDFDocument): number {
  try { return doc.getForm().getFields().filter((f) => f.acroField.dict.get(PDFName.of('FT')) === PDFName.of('Sig') && f.acroField.dict.get(PDFName.of('V'))).length; } catch { return 0; }
}

async function appearance(doc: PDFDocument, fonts: FontProvider, w: number, h: number, lines: string[], image?: Uint8Array): Promise<PDFRef> {
  const font = await resolveFont(doc, fonts, { family: 'Helvetica' }, lines.join(' '));
  const fontRef = (font as any).ref as PDFRef;
  const ops: string[] = ['q', '0.93 0.96 1 rg', `0 0 ${w} ${h} re f`, '0.35 0.5 0.8 RG 0.8 w', `0.4 0.4 ${w - 0.8} ${h - 0.8} re S`, 'Q'];
  const resources: Record<string, any> = { Font: { F1: fontRef } };
  let textX = 4;
  if (image) {
    const kind = detectImage(image);
    const img = kind === 'png' ? await doc.embedPng(image) : await doc.embedJpg(image);
    const ih = h - 6, iw = Math.min(w * 0.45, (img.width / img.height) * ih);
    const ihh = (iw / img.width) * img.height;
    ops.push('q', `${iw} 0 0 ${ihh} 3 ${(h - ihh) / 2} cm`, '/Im1 Do', 'Q');
    resources.XObject = { Im1: img.ref };
    textX = iw + 8;
  }
  const avail = w - textX - 3;
  let size = Math.min(10, (h - 6) / (lines.length * 1.25));
  for (const l of lines) { const lw = font.widthOfTextAtSize(l, size); if (lw > avail) size = Math.max(4, size * (avail / lw)); }
  const lh = size * 1.25;
  let y = h - 3 - size;
  ops.push('BT', '0.1 0.15 0.3 rg', `/F1 ${size.toFixed(2)} Tf`);
  for (const l of lines) {
    ops.push(`1 0 0 1 ${textX} ${y.toFixed(2)} Tm`, `${font.encodeText(l).toString()} Tj`);
    y -= lh;
  }
  ops.push('ET');
  const stream = doc.context.stream(ops.join('\n'), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, w, h], Resources: resources });
  return doc.context.register(stream);
}

interface Placed { out: Uint8Array; cStart: number; cEnd: number; reserve: number; fieldName: string; incremental: boolean }

/** Add a signature field + dictionary with placeholders, save, and patch the /ByteRange. */
async function placeSignature(bytes: Uint8Array, entries: Record<string, any>, o: { reserve: number; fieldName?: string; defaultName: string; page?: number; rect?: SignOptions['rect']; appearance?: (doc: PDFDocument, w: number, h: number) => Promise<PDFRef> }): Promise<Placed> {
  const probe = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, parseSpeed: 5000 } as any);
  if (probe.isEncrypted) throw new PdfToolError('Decrypt the document before signing it', { next: 'call decrypt_pdf (with the password), sign, then save_pdf with userPassword if it must stay protected' });
  const incremental = existingSignatures(probe) > 0 || !!probe.catalog.get(PDFName.of('DSS'));
  const doc = incremental ? await PDFDocument.load(bytes, { forIncrementalUpdate: true, updateMetadata: false, parseSpeed: 5000 } as any) : probe;
  const snapshot = incremental ? doc.takeSnapshot() : undefined;
  const mark = (ref?: PDFRef) => { if (ref && snapshot) snapshot.markRefForSave(ref); };
  const reserve = o.reserve;

  const byteRangePlaceholder = PDFArray.withContext(doc.context);
  byteRangePlaceholder.push(PDFNumber.of(0));
  for (let i = 0; i < 3; i++) byteRangePlaceholder.push(PDFName.of('USTAPDF_BR_PLACEHOLDER_' + i));
  const sigDict = doc.context.obj({ ...entries, ByteRange: byteRangePlaceholder, Contents: PDFHexString.of('0'.repeat(reserve * 2)) });
  const sigRef = doc.context.register(sigDict);

  const visible = !!o.rect;
  const pageIdx = visible ? parsePages(o.page ?? 1, doc.getPageCount())[0] : 0;
  const page: PDFPage = doc.getPage(pageIdx);
  const form = doc.getForm();
  const taken = new Set(form.getFields().map((f) => f.getName()));
  let fieldName = o.fieldName ?? `${o.defaultName}1`;
  for (let i = 2; taken.has(fieldName); i++) fieldName = `${o.fieldName ?? o.defaultName}${i}`;
  let rect = [0, 0, 0, 0];
  let ap: PDFRef | undefined;
  if (visible && o.appearance) {
    const f = pageFrame(page);
    rect = f.rectToUser(o.rect!.x, o.rect!.y, o.rect!.width, o.rect!.height);
    ap = await o.appearance(doc, rect[2] - rect[0], rect[3] - rect[1]);
  }
  const widget = doc.context.obj({
    Type: 'Annot', Subtype: 'Widget', FT: 'Sig', T: PDFHexString.fromText(fieldName), V: sigRef, F: 132, Rect: rect, P: page.ref,
    ...(ap ? { AP: { N: ap } } : {}),
  });
  const widgetRef = doc.context.register(widget);

  const annots = page.node.get(PDFName.of('Annots'));
  if (annots instanceof PDFRef) {
    (doc.context.lookup(annots, PDFArray)).push(widgetRef);
    mark(annots);
  } else if (annots instanceof PDFArray) {
    annots.push(widgetRef);
  } else {
    page.node.set(PDFName.of('Annots'), doc.context.obj([widgetRef]));
  }
  mark(page.ref);

  const catalog = doc.catalog;
  let acro = catalog.get(PDFName.of('AcroForm'));
  let acroDict: PDFDict;
  if (acro instanceof PDFRef) { acroDict = doc.context.lookup(acro, PDFDict); mark(acro); } else if (acro instanceof PDFDict) { acroDict = acro; } else {
    acroDict = doc.context.obj({ Fields: [] });
    acro = doc.context.register(acroDict);
    catalog.set(PDFName.of('AcroForm'), acro);
  }
  mark(doc.context.trailerInfo.Root as PDFRef);
  let fields = acroDict.get(PDFName.of('Fields'));
  if (fields instanceof PDFRef) { mark(fields); fields = doc.context.lookup(fields, PDFArray); }
  if (!(fields instanceof PDFArray)) { fields = doc.context.obj([]); acroDict.set(PDFName.of('Fields'), fields); }
  (fields as PDFArray).push(widgetRef);
  acroDict.set(PDFName.of('SigFlags'), PDFNumber.of(3));

  let out: Uint8Array;
  if (incremental) {
    const inc = await doc.saveIncremental(snapshot!, { useObjectStreams: false });
    out = new Uint8Array(bytes.length + inc.length);
    out.set(bytes);
    out.set(inc, bytes.length);
  } else {
    out = await doc.save({ useObjectStreams: false, objectsPerTick: 5000, updateFieldAppearances: false });
  }

  // search the bytes: a latin1 string of a 100 MB file alone took ~3 s
  const ph = `<${'0'.repeat(reserve * 2)}>`;
  const cStart = lastIndexOfBytes(out, ph, out.length - ph.length);
  if (cStart < 0) throw new PdfToolError('Internal error: signature placeholder not found');
  const cEnd = cStart + ph.length;
  const a1 = lastIndexOfBytes(out, '[ 0 /USTAPDF_BR_PLACEHOLDER_0', cStart), a2 = lastIndexOfBytes(out, '[0 /USTAPDF_BR_PLACEHOLDER_0', cStart);
  const brStart = Math.max(a1, a2);
  if (brStart < 0) throw new PdfToolError('Internal error: byte range placeholder not found');
  const brEnd = out.indexOf(0x5d, brStart) + 1;
  const range = [0, cStart, cEnd, out.length - cEnd];
  const brText = `[${range.join(' ')}]`;
  if (brText.length > brEnd - brStart) throw new PdfToolError('Internal error: byte range does not fit');
  out.set(fromLatin1(brText.padEnd(brEnd - brStart, ' ')), brStart);
  return { out, cStart, cEnd, reserve, fieldName, incremental };
}

/** Last position at or before `from` where the ASCII string `needle` occurs in `hay`, or -1. */
function lastIndexOfBytes(hay: Uint8Array, needle: string, from = hay.length - needle.length): number {
  const n = fromLatin1(needle);
  for (let i = hay.lastIndexOf(n[0], Math.min(from, hay.length - n.length)); i >= 0; i = i > 0 ? hay.lastIndexOf(n[0], i - 1) : -1) {
    let k = 1;
    while (k < n.length && hay[i + k] === n[k]) k++;
    if (k === n.length) return i;
  }
  return -1;
}

/** The signed byte ranges (everything but the /Contents hole), hashed natively without joining them. */
const signedParts = (p: Placed) => [p.out.subarray(0, p.cStart), p.out.subarray(p.cEnd)];

function fill(p: Placed, derStr: string) {
  const hex = forge.util.bytesToHex(derStr);
  if (hex.length > p.reserve * 2) throw new PdfToolError(`The signature needs ${derStr.length} bytes; call again with reserve >= ${derStr.length + 2048}`);
  p.out.set(fromLatin1(hex.padEnd(p.reserve * 2, '0')), p.cStart + 1);
}

export async function signPdf(bytes: Uint8Array, fonts: FontProvider, o: SignOptions): Promise<{ bytes: Uint8Array; field: string; signer: CertificateInfo; incremental: boolean; visible: boolean; format: string; timestamp?: { time: string; tsa?: string } }> {
  let key: forge.pki.PrivateKey | undefined, cert: forge.pki.Certificate, chain: forge.pki.Certificate[];
  if (o.external) {
    try { cert = cms.certFromDer(latin1(o.external.certificate)); } catch (e: any) { throw new PdfToolError(`The signing certificate cannot be used: ${e?.message ?? e}`, { why: 'only RSA certificates are supported for signing' }); }
    chain = (o.external.chain ?? []).flatMap((d) => { try { return [cms.certFromDer(latin1(d))]; } catch { return []; } }).filter((c) => cms.certDer(c) !== cms.certDer(cert));
  } else {
    if (!o.p12) throw new PdfToolError('No certificate to sign with', { next: 'give a .p12/.pfx file, or a certificate from the system store / smart card (storeCertificate)' });
    ({ key, cert, chain } = readP12(o.p12, o.password ?? ''));
  }
  const now = new Date();
  if (cert.validity.notAfter < now) throw new PdfToolError(`The certificate expired on ${cert.validity.notAfter.toISOString().slice(0, 10)}`, { next: 'sign with a valid certificate; signatures made with an expired one are rejected by readers' });
  const pades = (o.format ?? 'pades') === 'pades';
  const cn = cert.subject.getField('CN') ? utf8(cert.subject.getField('CN').value) : 'Signer';
  const entries: Record<string, any> = {
    Type: 'Sig', Filter: 'Adobe.PPKLite', SubFilter: pades ? 'ETSI.CAdES.detached' : 'adbe.pkcs7.detached',
    M: PDFString.of(pdfDate(now)),
    Name: PDFHexString.fromText(o.name ?? cn),
    Prop_Build: { App: { Name: 'UstaPDF' } },
  };
  if (o.reason) entries.Reason = PDFHexString.fromText(o.reason);
  if (o.location) entries.Location = PDFHexString.fromText(o.location);
  if (o.contact) entries.ContactInfo = PDFHexString.fromText(o.contact);
  const placed = await placeSignature(bytes, entries, {
    reserve: Math.max(4096, o.reserve ?? (o.timestamp ? 32768 : 16384)), fieldName: o.fieldName, defaultName: 'Signature', page: o.page, rect: o.rect,
    appearance: async (doc, w, h) => {
      const lines = [`${o.name ?? cn}`, `${now.toISOString().replace('T', ' ').slice(0, 16)} UTC`];
      if (o.reason) lines.push(o.reason);
      if (o.location) lines.push(o.location);
      if (o.text) lines.push(o.text);
      return appearance(doc, fonts, w, h, lines, o.image);
    },
  });
  const sdOpts = { cert, chain, contentDigest: await cms.digestBytes(cms.OID.sha256, signedParts(placed)), pades, signingTime: now };
  const built = o.external ? await cms.buildSignedDataExternal(sdOpts, (d, oid) => o.external!.signHash(d, oid)) : cms.buildSignedData({ ...sdOpts, key: key as forge.pki.rsa.PrivateKey });
  let derStr = built.der;
  let timestamp: { time: string; tsa?: string } | undefined;
  if (o.timestamp) {
    const token = await cms.requestTimestamp(cms.digest(cms.OID.sha256, built.signatureValue), { http: o.http, ...o.timestamp });
    const info = cms.checkTimestamp(token, { hash: cms.digest(cms.OID.sha256, built.signatureValue) });
    timestamp = { time: info.time.toISOString(), tsa: info.tsa };
    derStr = cms.addUnsignedAttribute(derStr, cms.attr(cms.OID.signatureTimeStamp, cms.fromDer(token)));
  }
  fill(placed, derStr);
  return { bytes: placed.out, field: placed.fieldName, signer: certInfo(cert), incremental: placed.incremental, visible: !!o.rect, format: entries.SubFilter, timestamp };
}

/** Add a document time-stamp (ETSI.RFC3161): proves the document existed unchanged at that time (PAdES B-LTA). */
export async function timestampPdf(bytes: Uint8Array, o: { tsa: TsaOptions; http?: HttpFn; fieldName?: string; reserve?: number }): Promise<{ bytes: Uint8Array; field: string; time: string; tsa?: string }> {
  const placed = await placeSignature(bytes, { Type: 'DocTimeStamp', Filter: 'Adobe.PPKLite', SubFilter: 'ETSI.RFC3161', Prop_Build: { App: { Name: 'UstaPDF' } } }, {
    reserve: Math.max(4096, o.reserve ?? 20000), fieldName: o.fieldName, defaultName: 'DocTimeStamp',
  });
  const hash = await cms.digestBytes(cms.OID.sha256, signedParts(placed));
  const token = await cms.requestTimestamp(hash, { http: o.http, ...o.tsa });
  const info = cms.checkTimestamp(token, { hash });
  fill(placed, token);
  return { bytes: placed.out, field: placed.fieldName, time: info.time.toISOString(), tsa: info.tsa };
}

/* ------------------------------------------------------------------ long-term validation (DSS) */

interface SigEntry { field: string; dict: PDFDict; contents: Uint8Array; subFilter?: string; range: number[] }

function signatureEntries(doc: PDFDocument): SigEntry[] {
  const out: SigEntry[] = [];
  let fields: any[] = [];
  try { fields = doc.getForm().getFields(); } catch { /* no form */ }
  for (const f of fields) {
    const d: PDFDict = f.acroField.dict;
    if (d.get(PDFName.of('FT')) !== PDFName.of('Sig')) continue;
    const v = d.lookup(PDFName.of('V'));
    if (!(v instanceof PDFDict)) continue;
    const c = v.lookup(PDFName.of('Contents'));
    const br = v.lookup(PDFName.of('ByteRange'));
    if (!(c instanceof PDFHexString || c instanceof PDFString) || !(br instanceof PDFArray)) continue;
    out.push({ field: f.getName(), dict: v, contents: c.asBytes(), subFilter: (v.lookup(PDFName.of('SubFilter')) as PDFName | undefined)?.decodeText?.(), range: br.asArray().map((n) => (n as PDFNumber).asNumber()) });
  }
  return out;
}

const stripDer = (b: Uint8Array) => { const s = latin1(b); return cms.der(cms.fromDer(s)); };

/**
 * Make the signatures verifiable long after the certificates expire: collect the certificate chains
 * and their revocation data (OCSP responses / CRLs) and store them in the document security store (/DSS)
 * with an incremental update. Optionally add a document time-stamp afterwards (PAdES B-LTA).
 */
export async function addLtv(bytes: Uint8Array, o: { http?: HttpFn; timestamp?: TsaOptions } = {}): Promise<{ bytes: Uint8Array; signatures: number; certs: number; ocsps: number; crls: number; notes: string[]; timestamp?: { time: string; tsa?: string } }> {
  const http = o.http ?? cms.defaultHttp;
  const doc = await PDFDocument.load(bytes, { forIncrementalUpdate: true, updateMetadata: false, parseSpeed: 5000 } as any);
  const sigs = signatureEntries(doc);
  if (!sigs.length) throw new PdfToolError('The document has no signatures or time-stamps to add validation data for');
  const notes: string[] = [];
  const certs = new Map<string, forge.pki.Certificate>();
  const ocsps = new Set<string>();
  const crls = new Set<string>();
  const vri: { key: string; certs: string[]; ocsps: string[]; crls: string[] }[] = [];
  const addCerts = (list: forge.pki.Certificate[]) => list.map((c) => { const d = cms.certDer(c); certs.set(d, c); return d; });
  for (const s of sigs) {
    let sd: cms.ParsedSignedData;
    const derStr = stripDer(s.contents);
    try { sd = cms.parseSignedData(derStr); } catch (e: any) { notes.push(`${s.field}: ${e?.message ?? e}`); continue; }
    const pool = [...sd.certs];
    const entry = { key: '', certs: [] as string[], ocsps: [] as string[], crls: [] as string[] };
    const subjects: forge.pki.Certificate[] = [];
    const si = sd.signers[0];
    const signer = si && (pool.find((c) => c.serialNumber.replace(/^0+/, '') === si.serial.replace(/^0+/, '')) ?? pool[0]);
    if (signer) subjects.push(signer);
    // time-stamp tokens inside the signature: their TSA certificates need validation data too
    for (const tok of si ? cms.attrValues(si.unsignedAttrs, cms.OID.signatureTimeStamp) : []) {
      try {
        const t = cms.parseSignedData(cms.der(tok));
        pool.push(...t.certs);
        const tsaCert = t.certs.find((c) => c.serialNumber.replace(/^0+/, '') === t.signers[0]?.serial.replace(/^0+/, '')) ?? t.certs[0];
        if (tsaCert) subjects.push(tsaCert);
      } catch { /* ignore */ }
    }
    for (const c of subjects) {
      const b = await cms.collectValidationData(c, pool, http, notes);
      entry.certs.push(...addCerts(b.certs));
      for (const x of b.ocsps) { ocsps.add(x); entry.ocsps.push(x); }
      for (const x of b.crls) { crls.add(x); entry.crls.push(x); }
    }
    // VRI key: upper-case hex SHA-1 of the signature value (/Contents; for document time-stamps without padding)
    const keyBytes = s.subFilter === 'ETSI.RFC3161' ? derStr : latin1(s.contents);
    entry.key = forge.util.bytesToHex(cms.digest(cms.OID.sha1, keyBytes)).toUpperCase();
    vri.push(entry);
  }

  const snapshot = doc.takeSnapshot();
  const ctx = doc.context;
  const refs = new Map<string, PDFRef>();
  const streamRef = (d: string) => { let r = refs.get(d); if (!r) { r = ctx.register(ctx.flateStream(fromLatin1(d))); refs.set(d, r); } return r; };
  // merge with an existing DSS
  const old = doc.catalog.lookupMaybe(PDFName.of('DSS'), PDFDict);
  const arr = (name: string, values: string[]) => {
    const a = ctx.obj([]) as PDFArray;
    const prev = old?.lookupMaybe(PDFName.of(name), PDFArray);
    if (prev) for (const x of prev.asArray()) a.push(x);
    for (const v of values) a.push(streamRef(v));
    return a;
  };
  const vriDict = old?.lookupMaybe(PDFName.of('VRI'), PDFDict) ?? ctx.obj({});
  for (const v of vri) {
    vriDict.set(PDFName.of(v.key), ctx.obj({
      ...(v.certs.length ? { Cert: [...new Set(v.certs)].map(streamRef) } : {}),
      ...(v.ocsps.length ? { OCSP: v.ocsps.map(streamRef) } : {}),
      ...(v.crls.length ? { CRL: v.crls.map(streamRef) } : {}),
      TU: PDFString.of(pdfDate(new Date())),
    }));
  }
  const dss = ctx.obj({ Type: 'DSS', Certs: arr('Certs', [...certs.keys()]), OCSPs: arr('OCSPs', [...ocsps]), CRLs: arr('CRLs', [...crls]), VRI: vriDict });
  doc.catalog.set(PDFName.of('DSS'), ctx.register(dss));
  // ISO 32000-2 extension marker for DSS (ETSI PAdES)
  const ext = doc.catalog.lookupMaybe(PDFName.of('Extensions'), PDFDict) ?? ctx.obj({});
  ext.set(PDFName.of('ESIC'), ctx.obj({ BaseVersion: PDFName.of('1.7'), ExtensionLevel: 5 }));
  doc.catalog.set(PDFName.of('Extensions'), ext);
  snapshot.markRefForSave(ctx.trailerInfo.Root as PDFRef);
  const inc = await doc.saveIncremental(snapshot, { useObjectStreams: false });
  let out: Uint8Array = new Uint8Array(bytes.length + inc.length);
  out.set(bytes);
  out.set(inc, bytes.length);
  let timestamp: { time: string; tsa?: string } | undefined;
  if (o.timestamp) {
    const t = await timestampPdf(out, { tsa: o.timestamp, http });
    out = t.bytes;
    timestamp = { time: t.time, tsa: t.tsa };
    notes.push('the document time-stamp itself gets validation data the next time LTV is added (repeat before its certificate expires)');
  }
  return { bytes: out, signatures: sigs.length, certs: certs.size, ocsps: ocsps.size, crls: crls.size, notes: [...new Set(notes)], timestamp };
}

/* ------------------------------------------------------------------ revision comparison */

const SIG_TYPES = new Set(['Sig', 'DocTimeStamp']);
const nameOf = (o: unknown) => (o instanceof PDFName ? o.decodeText() : undefined);

function isSigWidget(o: unknown, ctx: any): boolean {
  const d = o instanceof PDFRef ? ctx.lookup(o) : o;
  if (!(d instanceof PDFDict)) return false;
  return nameOf(d.get(PDFName.of('Subtype'))) === 'Widget' && nameOf(d.get(PDFName.of('FT'))) === 'Sig';
}

function serial(o: unknown): string {
  if (o instanceof PDFRawStream || (o as any)?.getContents) {
    const st = o as any;
    const c = st.contents ?? st.getContents?.();
    return `${st.dict.toString()}#${c ? latin1(c).length + ':' + forge.util.bytesToHex(forge.md.sha1.create().update(latin1(c)).digest().getBytes()) : ''}`;
  }
  return String((o as any)?.toString?.() ?? o);
}

/** Differences between the revision ending at `end` and the whole file that are not signatures / validation data. */
async function changesSince(bytes: Uint8Array, end: number): Promise<string[]> {
  const oldDoc = await PDFDocument.load(bytes.subarray(0, end), { ignoreEncryption: true, updateMetadata: false, parseSpeed: 5000, throwOnInvalidObject: false } as any);
  const newDoc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, parseSpeed: 5000, throwOnInvalidObject: false } as any);
  const oc = oldDoc.context, nc = newDoc.context;
  const problems: string[] = [];
  const pageRefs = new Set(newDoc.getPages().map((p) => p.ref.toString()));
  const allowedArrayGrowth = (oldA: PDFArray, newA: PDFArray) => {
    const before = oldA.asArray().map((x) => x.toString());
    const after = newA.asArray();
    if (after.length < before.length) return false;
    for (let i = 0; i < before.length; i++) if (after[i].toString() !== before[i]) return false;
    return after.slice(before.length).every((x) => isSigWidget(x, nc));
  };
  for (const [ref, obj] of nc.enumerateIndirectObjects()) {
    const prev = oc.lookup(ref);
    if (prev === undefined) continue; // new objects only matter once something existing points at them
    if (serial(prev) === serial(obj)) continue;
    const label = pageRefs.has(ref.toString()) ? `page ${newDoc.getPages().findIndex((p) => p.ref.toString() === ref.toString()) + 1}` : `object ${ref.objectNumber}`;
    if (obj instanceof PDFArray && prev instanceof PDFArray) {
      if (allowedArrayGrowth(prev, obj)) continue;
      problems.push(`${label} (array) modified`);
      continue;
    }
    if (!(obj instanceof PDFDict) || !(prev instanceof PDFDict)) {
      if ((obj as any)?.dict && nameOf((obj as any).dict.get(PDFName.of('Type'))) === 'XRef') continue;
      problems.push(`${label} modified`);
      continue;
    }
    const type = nameOf(obj.get(PDFName.of('Type')));
    if (type && SIG_TYPES.has(type)) continue;
    const keys = new Set([...obj.keys(), ...prev.keys()].map((k) => k.decodeText()));
    const changed = [...keys].filter((k) => String(obj.get(PDFName.of(k))) !== String(prev.get(PDFName.of(k))));
    let allowed: string[] = [];
    if (type === 'Catalog') allowed = ['DSS', 'Extensions', 'AcroForm', 'Version', 'Perms'];
    else if (type === 'Page') allowed = ['Annots'];
    else if (obj.get(PDFName.of('Fields')) || prev.get(PDFName.of('Fields'))) allowed = ['Fields', 'SigFlags', 'DR', 'DA'];
    else if (type === 'DSS' || obj.get(PDFName.of('VRI'))) continue;
    else if (obj.get(PDFName.of('Producer')) || obj.get(PDFName.of('ModDate'))) allowed = ['Producer', 'ModDate', 'Creator'];
    const bad = changed.filter((k) => {
      if (!allowed.includes(k)) return true;
      if (k === 'Annots' || k === 'Fields') {
        const na = obj.lookup(PDFName.of(k)), pa = prev.lookup(PDFName.of(k));
        if (na instanceof PDFArray && pa instanceof PDFArray) return !allowedArrayGrowth(pa, na);
        if (na instanceof PDFArray && !pa) return !na.asArray().every((x) => isSigWidget(x, nc));
        // the array is an indirect object: compared on its own
        return !(obj.get(PDFName.of(k)) instanceof PDFRef && String(obj.get(PDFName.of(k))) === String(prev.get(PDFName.of(k))));
      }
      return false;
    });
    if (bad.length) problems.push(`${label}: ${bad.map((k) => `/${k}`).join(', ')} changed`);
  }
  return problems;
}

/* ------------------------------------------------------------------ verification */

export interface SignatureReport {
  field: string;
  /** "signature" or a document "timestamp" (ETSI.RFC3161) */
  kind: 'signature' | 'timestamp';
  page?: number;
  signer?: string;
  certificate?: CertificateInfo;
  signedAt?: string;
  reason?: string;
  location?: string;
  subFilter?: string;
  /** the signed bytes still match the signature */
  intact: boolean;
  /** the signature covers the whole file (nothing was added after signing) */
  coversWholeDocument: boolean;
  /** only validation data / time-stamps were added after it (allowed by PAdES) */
  laterChangesAreValidationData?: boolean;
  /** the certificate was valid at signing time */
  certificateValidAtSigning?: boolean;
  /** RFC 3161 time-stamp of the signature (or the document time-stamp itself) */
  timestamp?: { time: string; tsa?: string; valid: boolean };
  /** validation data for this signature is stored in the document (DSS) */
  ltv: boolean;
  trust: string;
  /** certificate chain to a trusted root, validity, revocation, qualified status */
  chain?: trust.ChainReport;
  problems: string[];
}

export async function verifySignatures(bytes: Uint8Array, o: { roots?: forge.pki.Certificate[] } = {}): Promise<{ signatures: SignatureReport[]; summary: string; dss?: { certs: number; ocsps: number; crls: number }; trustList: number }> {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, parseSpeed: 5000 } as any);
  const roots = o.roots ?? [];
  const reports: SignatureReport[] = [];
  const pages = doc.getPages();
  const dssDict = doc.catalog.lookupMaybe(PDFName.of('DSS'), PDFDict);
  const count = (k: string) => dssDict?.lookupMaybe(PDFName.of(k), PDFArray)?.size() ?? 0;
  const dss = dssDict ? { certs: count('Certs'), ocsps: count('OCSPs'), crls: count('CRLs') } : undefined;
  const vri = dssDict?.lookupMaybe(PDFName.of('VRI'), PDFDict);
  // validation material stored in the document (DSS)
  const dssStreams = (k: string): string[] => {
    const arr = dssDict?.lookupMaybe(PDFName.of(k), PDFArray);
    const out: string[] = [];
    for (let i = 0; i < (arr?.size() ?? 0); i++) {
      const s = arr!.lookup(i);
      try { if (s instanceof PDFRawStream) out.push(latin1(decodePDFRawStream(s).decode())); } catch { /* skip */ }
    }
    return out;
  };
  const dssCerts = trust.parseCertificates(dssStreams('Certs')).certs;
  const dssRev = { ocsps: dssStreams('OCSPs'), crls: dssStreams('CRLs') };
  const chainOf = (cert: forge.pki.Certificate, certs: forge.pki.Certificate[], extra: trust.Revocation, at: Date, timestamped: boolean) =>
    trust.validateChain(cert, [...certs, ...dssCerts], roots, { ocsps: [...dssRev.ocsps, ...extra.ocsps], crls: [...dssRev.crls, ...extra.crls] }, at, timestamped);
  let fields: any[] = [];
  try { fields = doc.getForm().getFields(); } catch { /* no form */ }
  const sigEndByField = new Map<string, number>();
  for (const f of fields) {
    const d: PDFDict = f.acroField.dict;
    if (d.get(PDFName.of('FT')) !== PDFName.of('Sig')) continue;
    const v = d.lookup(PDFName.of('V'));
    if (!(v instanceof PDFDict)) continue;
    const problems: string[] = [];
    const str = (k: string) => { const x = v.lookup(PDFName.of(k)); return x instanceof PDFString || x instanceof PDFHexString ? x.decodeText() : undefined; };
    const subFilter = (v.lookup(PDFName.of('SubFilter')) as PDFName | undefined)?.decodeText?.();
    const kind: SignatureReport['kind'] = subFilter === 'ETSI.RFC3161' ? 'timestamp' : 'signature';
    const rep: SignatureReport = { field: f.getName(), kind, intact: false, coversWholeDocument: false, ltv: false, trust: 'not checked against a trust list (UstaPDF has no certificate store)', problems, reason: str('Reason'), location: str('Location'), subFilter };
    const widgets = f.acroField.getWidgets();
    const pref = widgets[0]?.P();
    if (pref) { const pi = pages.findIndex((p) => p.ref === pref); if (pi >= 0) rep.page = pi + 1; }
    const br = v.lookup(PDFName.of('ByteRange'));
    const contents = v.lookup(PDFName.of('Contents'));
    if (!(br instanceof PDFArray) || !(contents instanceof PDFHexString || contents instanceof PDFString)) { problems.push('malformed signature dictionary'); reports.push(rep); continue; }
    const range = br.asArray().map((n) => (n as PDFNumber).asNumber());
    if (range.length % 2 || range.some((n) => !Number.isFinite(n) || n < 0) || range[range.length - 2] + range[range.length - 1] > bytes.length) { problems.push('invalid byte range'); reports.push(rep); continue; }
    const parts: Uint8Array[] = [];
    for (let i = 0; i < range.length; i += 2) parts.push(bytes.subarray(range[i], range[i] + range[i + 1]));
    const end = range[range.length - 2] + range[range.length - 1];
    sigEndByField.set(f.getName(), end);
    rep.coversWholeDocument = end === bytes.length;
    const raw = contents.asBytes();
    if (vri) {
      try {
        const keyBytes = kind === 'timestamp' ? stripDer(raw) : latin1(raw);
        rep.ltv = !!vri.get(PDFName.of(forge.util.bytesToHex(cms.digest(cms.OID.sha1, keyBytes)).toUpperCase()));
      } catch { /* ignore */ }
    }
    if (!rep.ltv && dss && (dss.ocsps + dss.crls > 0 || dss.certs > 0)) rep.ltv = true;
    try {
      const der = stripDer(raw);
      if (kind === 'timestamp') {
        const ts = cms.checkTimestamp(der, await (async () => { const mi = cms.timestampImprintOid(der); return cms.DIGESTS[mi] ? { hash: await cms.digestBytes(mi, parts) } : { hash: '' }; })());
        rep.timestamp = { time: ts.time.toISOString(), tsa: ts.tsa, valid: ts.signatureValid && ts.imprintMatches };
        rep.signedAt = ts.time.toISOString();
        rep.signer = ts.tsa;
        rep.intact = ts.imprintMatches && ts.signatureValid;
        problems.push(...ts.problems);
        const sd = cms.parseSignedData(der);
        const tsaCert = sd.certs.find((c) => c.serialNumber.replace(/^0+/, '') === sd.signers[0]?.serial.replace(/^0+/, '')) ?? sd.certs[0];
        if (tsaCert) {
          rep.certificate = certInfo(tsaCert);
          rep.chain = chainOf(tsaCert, sd.certs, { ocsps: [], crls: sd.crls }, ts.time, true);
          rep.trust = `time-stamp authority ${rep.chain.summary}`;
        } else rep.trust = 'time-stamp authority certificate not found';
        reports.push(rep);
        continue;
      }
      if (subFilter && !/pkcs7\.detached|CAdES\.detached/i.test(subFilter)) { problems.push(`signature format ${subFilter} is not supported by the verifier`); reports.push(rep); continue; }
      const sd = cms.parseSignedData(der);
      const si = sd.signers[0];
      if (!si) { problems.push('no signer information'); reports.push(rep); continue; }
      const r = cms.verifySignerInfo(si, sd.certs, cms.DIGESTS[si.digestOid] ? { digest: await cms.digestBytes(si.digestOid, parts) } : '');
      problems.push(...r.problems);
      if (!r.cert) { reports.push(rep); continue; }
      const cert = r.cert;
      rep.certificate = certInfo(cert);
      rep.signer = cert.subject.getField('CN') ? utf8(cert.subject.getField('CN').value) : rep.certificate.subject;
      if (!r.digestMatches) problems.push('the signed content does not match the signature (document modified)');
      if (!r.signatureValid) problems.push('the cryptographic signature is invalid');
      rep.intact = r.digestMatches && r.signatureValid;
      if (r.signingTime) rep.signedAt = r.signingTime.toISOString();
      const tok = cms.attrValues(si.unsignedAttrs, cms.OID.signatureTimeStamp)[0];
      if (tok) {
        try {
          const ts = cms.checkTimestamp(cms.der(tok), { content: si.signature });
          rep.timestamp = { time: ts.time.toISOString(), tsa: ts.tsa, valid: ts.signatureValid && ts.imprintMatches };
          if (!rep.timestamp.valid) problems.push(...ts.problems.map((p) => `time-stamp: ${p}`));
        } catch (e: any) { problems.push(`time-stamp: ${e?.message ?? e}`); }
      }
      if (!rep.signedAt) { const m = str('M'); if (m) rep.signedAt = m; }
      const atStr = rep.timestamp?.valid ? rep.timestamp.time : rep.signedAt;
      const at = atStr && !atStr.startsWith('D:') ? new Date(atStr) : new Date();
      rep.certificateValidAtSigning = at >= cert.validity.notBefore && at <= cert.validity.notAfter;
      if (!rep.certificateValidAtSigning) problems.push('the certificate was not valid at signing time');
      const arch = trust.archivedRevocation(si);
      rep.chain = chainOf(cert, sd.certs, { ocsps: arch.ocsps, crls: [...sd.crls, ...arch.crls] }, at, !!rep.timestamp?.valid);
      rep.trust = rep.certificate.selfSigned && !rep.chain.trusted ? 'self-signed certificate: proves the document is unchanged, but not who signed it' : rep.chain.summary;
      if (rep.chain.qualified !== 'not marked as qualified') rep.trust += ` · ${rep.chain.qualified} certificate`;
      if (roots.length && !rep.chain.trusted) problems.push(...rep.chain.problems.filter((p) => !problems.includes(p)));
    } catch (e: any) {
      problems.push(`could not parse the signature: ${e?.message ?? e}`);
    }
    reports.push(rep);
  }
  // what was appended after each signature: later signatures, validation data (DSS) and
  // document time-stamps are allowed (PAdES); anything else means the document changed
  for (const r of reports) {
    if (r.coversWholeDocument) continue;
    const end = sigEndByField.get(r.field) ?? 0;
    let changes: string[];
    try { changes = await changesSince(bytes, end); } catch (e: any) { changes = [`later revisions could not be compared (${e?.message ?? e})`]; }
    r.laterChangesAreValidationData = !changes.length;
    if (!changes.length) continue;
    r.problems.push(`the document was changed after this signature: ${changes.slice(0, 4).join('; ')}${changes.length > 4 ? ` (+${changes.length - 4} more)` : ''}`);
  }
  const sigs = reports.filter((r) => r.kind === 'signature');
  const ok = sigs.filter((r) => r.intact).length;
  const ts = reports.filter((r) => r.kind === 'timestamp');
  const summary = !reports.length ? 'The document has no digital signatures.'
    : [
      sigs.length ? `${sigs.length} signature(s): ${ok} intact, ${sigs.length - ok} broken or unverifiable.` : '',
      ts.length ? `${ts.length} document time-stamp(s)${ts.every((t) => t.intact) ? ', valid' : ', not all valid'}.` : '',
      sigs.some((r) => r.timestamp?.valid) ? 'Time-stamped by a TSA.' : '',
      dss ? `Long-term validation data present (${dss.certs} certificate(s), ${dss.ocsps} OCSP, ${dss.crls} CRL).` : '',
      reports.some((r) => r.intact && !r.coversWholeDocument && !r.laterChangesAreValidationData) ? 'Some signatures do not cover later changes.' : '',
      roots.length ? `Trust: ${sigs.filter((r) => r.chain?.trusted).length}/${sigs.length} signer(s) chain to the trust list (${roots.length} root(s)).` : 'No trust list configured: certificate chains were not anchored.',
    ].filter(Boolean).join(' ');
  return { signatures: reports, summary, dss, trustList: roots.length };
}
