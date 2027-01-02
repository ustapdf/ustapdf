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
import { wholeTable, xrefProblems } from './xref.js';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFString, PDFPage, decodePDFRawStream } from '@cantoo/pdf-lib';
import type { FontProvider } from '../fonts.js';
import { resolveFont } from '../fonts.js';
import { detectImage, pageFrame, parsePages, PdfToolError } from '../util.js';
import * as cms from './pades.js';
import * as trust from './trust.js';
import { ecPublicMatches, ecSign, type EcPrivateKey, keyInfo, readCertificate, readEcPrivateKey, signingDigest } from './x509.js';
import type { HttpFn, TsaOptions } from './pades.js';

const { latin1, fromLatin1 } = cms;

/* ------------------------------------------------------------------ certificates */

const utf8 = (v: unknown) => { const s = String(v ?? ''); try { return cms.oneLine(forge.util.decodeUtf8(s)); } catch { return cms.oneLine(s); } };

export interface CertificateInfo { subject: string; issuer: string; serial: string; validFrom: string; validTo: string; selfSigned: boolean; email?: string; /** kind of key: "RSA 2048", "ECDSA P-384" */ key: string }

function certInfo(c: forge.pki.Certificate): CertificateInfo {
  const dn = (attrs: forge.pki.CertificateField[]) => attrs.map((a) => `${a.shortName ?? a.name}=${utf8(a.value)}`).join(', ');
  const selfSigned = cms.isSelfSigned(c);
  return {
    subject: dn(c.subject.attributes), issuer: dn(c.issuer.attributes), serial: c.serialNumber,
    validFrom: c.validity.notBefore.toISOString(), validTo: c.validity.notAfter.toISOString(), selfSigned, key: keyInfo(c).name,
    email: (c.subject.getField('E') ?? c.subject.getField({ name: 'emailAddress' }))?.value as string | undefined,
  };
}

type SigningKey = cms.BuildSignedData['key'];

export function readP12(p12: Uint8Array, password: string): { key: SigningKey; cert: forge.pki.Certificate; chain: forge.pki.Certificate[] } {
  let parsed: forge.pkcs12.Pkcs12Pfx;
  try {
    parsed = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(latin1(p12)), password);
  } catch (e: any) {
    throw new PdfToolError(/mac|password|invalid/i.test(String(e?.message)) ? 'Could not open the certificate: wrong password or not a .p12/.pfx file' : `Could not read the certificate: ${e?.message ?? e}`);
  }
  const bagsOf = (type: string) => (parsed.getBags({ bagType: type })[type] ?? []) as { key?: forge.pki.PrivateKey; cert?: forge.pki.Certificate; asn1?: forge.asn1.Asn1 }[];
  const keyBags = [...bagsOf(forge.pki.oids.pkcs8ShroudedKeyBag), ...bagsOf(forge.pki.oids.keyBag)];
  // forge leaves a certificate or key that is not RSA as ASN.1
  const certs = bagsOf(forge.pki.oids.certBag).flatMap((b) => {
    if (b.cert) return [b.cert];
    try { return b.asn1 ? [readCertificate(b.asn1)] : []; } catch { return []; }
  });
  const rsa = keyBags.find((b) => b.key)?.key as forge.pki.rsa.PrivateKey | undefined;
  const ec: EcPrivateKey | undefined = rsa ? undefined : keyBags.map((b) => b.asn1 && readEcPrivateKey(b.asn1)).find(Boolean);
  if (!rsa && !ec) {
    if (keyBags.length) throw new PdfToolError('The private key in the certificate file is of a kind UstaPDF cannot sign with', { why: 'RSA keys and ECDSA keys on P-256, P-384, P-521 and the brainpool curves are supported' });
    throw new PdfToolError('The certificate file has no private key', { why: 'a .cer/.crt holds only the public certificate; signing needs the .p12/.pfx export with the private key', next: 'export the certificate with its private key as .p12/.pfx, or for a test create one with create_certificate' });
  }
  if (!certs.length) throw new PdfToolError('The certificate file has no certificate');
  // the signing certificate is the one whose public key matches the private key
  const own = certs.find((c) => (rsa ? (c.publicKey as forge.pki.rsa.PublicKey).n?.equals(rsa.n) : ecPublicMatches(ec!, c)));
  if (!own && ec) throw new PdfToolError('The certificate file has no certificate for its private key');
  const cert = own ?? certs[0];
  const key: SigningKey = rsa ?? { sign: (md: forge.md.MessageDigest) => latin1(ecSign(ec!, fromLatin1(md.digest().getBytes()))) };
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
  const asn = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], o.password, { algorithm: 'aes256', friendlyName: o.name.normalize('NFD').replace(/[^\x20-\x7e]/g, '') || 'UstaPDF' });
  return { p12: fromLatin1(forge.asn1.toDer(asn).getBytes()), certificatePem: forge.pki.certificateToPem(cert), info: certInfo(cert) };
}

/* ------------------------------------------------------------------ signing */

/** A key that stays outside UstaPDF (smart card, OS certificate store): it signs a digest. */
export interface ExternalSigner {
  /** signing certificate, DER */
  certificate: Uint8Array;
  /** issuer certificates, DER (optional) */
  chain?: Uint8Array[];
  /** signature over the digest: PKCS#1 v1.5 with an RSA key (SHA-256), ECDSA with a key on a curve (DER, or both numbers side by side) */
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
    out = wholeTable(await doc.save({ useObjectStreams: false, objectsPerTick: 5000, updateFieldAppearances: false }));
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
  let key: SigningKey | undefined, cert: forge.pki.Certificate, chain: forge.pki.Certificate[];
  if (o.external) {
    try { cert = cms.certFromDer(latin1(o.external.certificate)); } catch (e: any) { throw new PdfToolError(`The signing certificate cannot be used: ${e?.message ?? e}`); }
    chain = (o.external.chain ?? []).flatMap((d) => { try { return [cms.certFromDer(latin1(d))]; } catch { return []; } }).filter((c) => cms.certDer(c) !== cms.certDer(cert));
  } else {
    if (!o.p12) throw new PdfToolError('No certificate to sign with', { next: 'give a .p12/.pfx file, or a certificate from the system store / smart card (storeCertificate)' });
    ({ key, cert, chain } = readP12(o.p12, o.password ?? ''));
  }
  const now = new Date();
  const kind = keyInfo(cert);
  if (!kind.supported || (kind.kind !== 'rsa' && kind.kind !== 'ec')) throw new PdfToolError(`UstaPDF cannot sign with this certificate: its key is ${kind.name}`, { next: 'sign with an RSA or ECDSA certificate' });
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
  const digestOid = signingDigest(cert);
  const sdOpts = { cert, chain, digestOid, contentDigest: await cms.digestBytes(digestOid, signedParts(placed)), pades, signingTime: now };
  const built = o.external ? await cms.buildSignedDataExternal(sdOpts, (d, oid) => o.external!.signHash(d, oid)) : cms.buildSignedData({ ...sdOpts, key: key! });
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
  // hash-based quantum-safe signatures take up to 50 KB: ask again, with the room this server needs
  if (o.reserve === undefined && token.length > placed.reserve) return timestampPdf(bytes, { ...o, reserve: token.length + 2048 });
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

type Ctx = PDFDocument['context'];
const N = (k: string) => PDFName.of(k);
const nameOf = (o: unknown) => (o instanceof PDFName ? o.decodeText() : undefined);
const isStream = (o: unknown): o is { dict: PDFDict } => !!o && typeof o === 'object' && !(o instanceof PDFDict) && (o as any).dict instanceof PDFDict;
const streamBytes = (o: any): Uint8Array | undefined => { try { return o.contents ?? o.getContents?.(); } catch { return undefined; } };

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** The same definition of one object in two parses of the file (references are not followed). */
function sameObject(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return a === b;
  const sa = isStream(a), sb = isStream(b);
  if (sa !== sb) return false;
  if (sa && sb) {
    if (a.dict.toString() !== b.dict.toString()) return false;
    const ca = streamBytes(a), cb = streamBytes(b);
    return !!ca && !!cb && sameBytes(ca, cb);
  }
  // objects the parser could not read print only their length
  const da = (a as any).data, db = (b as any).data;
  if (da instanceof Uint8Array || db instanceof Uint8Array) return da instanceof Uint8Array && db instanceof Uint8Array && sameBytes(da, db);
  return String(a) === String(b);
}

/** What a signature field's widget may carry. Everything else (actions above all) is refused. */
const WIDGET_KEYS = new Set(['Type', 'Subtype', 'FT', 'T', 'TU', 'TM', 'V', 'F', 'Ff', 'Rect', 'P', 'AP', 'AS', 'MK', 'DA', 'Q', 'M', 'NM', 'BS', 'Border', 'H', 'Lock', 'SV', 'StructParent', 'C', 'DR', 'Parent']);
const FIELD_KEYS = new Set(['FT', 'T', 'TU', 'TM', 'V', 'Kids', 'Ff', 'Lock', 'SV']);
/** Entries of a widget that only it uses: not followed, see compareRevisions. */
const WIDGET_OWN = new Set(['V', 'AP', 'P', 'MK', 'DR', 'Lock', 'SV', 'Parent']);
/** A later signature's box up to this share of the page is a remark; a larger one counts as a change. */
const VISIBLE_SHARE = 0.15;

/**
 * What the whole file shows that the signed revision did not, apart from what PAdES allows to be
 * added: later signatures and document time-stamps, and validation data (DSS).
 *
 * It works by allow-list. The file is walked from its trailer the way a reader opens it; every
 * object met on the way must have the definition it had in the signed revision — a new object
 * number does not excuse it. Only these may differ, each checked for its shape:
 *  - the catalog's /DSS (and nothing under it is looked at: it is reached from there alone or the
 *    walk meets it elsewhere and reports it), /Extensions without streams, /Perms naming a new
 *    signature, /Version;
 *  - the form: /Fields may grow by new signature fields, /SigFlags, /DR may gain entries;
 *  - a page: /Annots may grow by widgets of new signature fields;
 *  - a signature field that was empty may get its value and appearance;
 *  - the information dictionary's /ModDate, /Producer, /Creator.
 * A new signature's widget is confined to its /Rect by the way readers draw annotations; its box
 * is reported (`remarks`), and counts as a change when it covers much of the page.
 */
function compareRevisions(oldDoc: PDFDocument, newDoc: PDFDocument): { changes: string[]; remarks: string[] } {
  const oc: Ctx = oldDoc.context, nc: Ctx = newDoc.context;
  const changes: string[] = [], remarks: string[] = [];
  const say = (m: string) => { if (!changes.includes(m)) changes.push(m); };
  const remark = (m: string) => { if (!remarks.includes(m)) remarks.push(m); };
  const res = (c: Ctx, o: unknown) => (o instanceof PDFRef ? c.lookup(o) : o);
  const dictOf = (c: Ctx, o: unknown) => { const v = res(c, o); return v instanceof PDFDict ? v : undefined; };
  const arrOf = (c: Ctx, o: unknown) => { const v = res(c, o); return v instanceof PDFArray ? v : undefined; };
  const isNew = (r: PDFRef) => oc.lookup(r) === undefined;
  const dirtyCache = new Map<string, boolean>();
  const dirty = (r: PDFRef) => { const k = r.toString(); let d = dirtyCache.get(k); if (d === undefined) { d = !sameObject(oc.lookup(r), nc.lookup(r)); dirtyCache.set(k, d); } return d; };
  const keysOf = (...ds: (PDFDict | undefined)[]) => [...new Set(ds.flatMap((d) => (d ? d.keys().map((k) => k.decodeText()) : [])))];
  const same = (a: unknown, b: unknown) => String(a) === String(b);
  /** no stream anywhere under it: cannot draw or run anything */
  const inert = (v: unknown, depth = 0, left = { n: 100000 }): boolean => {
    if (depth > 8 || --left.n < 0) return false;
    const o = res(nc, v);
    if (isStream(o)) return false;
    if (o instanceof PDFDict) return o.values().every((x) => inert(x, depth + 1, left));
    if (o instanceof PDFArray) return o.asArray().every((x) => inert(x, depth + 1, left));
    return true;
  };
  /** direct values only (no references) */
  const plain = (v: unknown, depth = 0): boolean => {
    if (depth > 8 || v instanceof PDFRef || isStream(v)) return false;
    if (v instanceof PDFDict) return v.values().every((x) => plain(x, depth + 1));
    if (v instanceof PDFArray) return v.asArray().every((x) => plain(x, depth + 1));
    return true;
  };
  const pageNo = new Map<string, number>();
  try { newDoc.getPages().forEach((p, i) => pageNo.set(p.ref.toString(), i + 1)); } catch { /* page numbers are for the messages only */ }
  const pageLabel = (r: unknown) => (r instanceof PDFRef && pageNo.has(r.toString()) ? `page ${pageNo.get(r.toString())}` : 'a page');
  const text = (v: unknown) => { const o = res(nc, v); return o instanceof PDFString || o instanceof PDFHexString ? o.decodeText() : ''; };
  const numbers = (c: Ctx, v: unknown): number[] | undefined => {
    const a = arrOf(c, v);
    if (!a) return undefined;
    const out = a.asArray().map((x) => { const n = res(c, x); return n instanceof PDFNumber ? n.asNumber() : NaN; });
    return out.every(Number.isFinite) ? out : undefined;
  };
  const pageBox = (page: PDFRef): number[] | undefined => {
    let d = dictOf(nc, page);
    for (let i = 0; d && i < 32; i++) {
      const b = numbers(nc, d.get(N('CropBox'))) ?? numbers(nc, d.get(N('MediaBox')));
      if (b?.length === 4) return b;
      d = dictOf(nc, d.get(N('Parent')));
    }
    return undefined;
  };

  /** A signature dictionary this update brought: a new object with /ByteRange and /Contents. */
  const newSigDict = (v: unknown): boolean => {
    if (!(v instanceof PDFRef) || !isNew(v)) return false;
    const d = nc.lookup(v);
    if (!(d instanceof PDFDict)) return false;
    const t = nameOf(d.get(N('Type')));
    if (t !== undefined && t !== 'Sig' && t !== 'DocTimeStamp') return false;
    const c = d.get(N('Contents'));
    return (c instanceof PDFHexString || c instanceof PDFString) && d.get(N('ByteRange')) instanceof PDFArray;
  };

  /** Why `e` is not the widget of a new signature field, or undefined when it is one. */
  const newSigWidget = (e: unknown, page?: PDFRef, parent?: PDFRef): string | undefined => {
    if (!(e instanceof PDFRef) || !isNew(e)) return 'an annotation was added or replaced';
    const d = nc.lookup(e);
    if (!(d instanceof PDFDict)) return 'an annotation was added';
    const subtype = nameOf(d.get(N('Subtype')));
    if (subtype !== 'Widget') return `an annotation was added (${subtype ?? 'unknown kind'})`;
    const type = nameOf(d.get(N('Type')));
    if (d.get(N('Type')) !== undefined && type !== 'Annot') return 'an annotation was added';
    const up = d.get(N('Parent'));
    if (up !== undefined) {
      if (!(up instanceof PDFRef)) return 'a form field was added';
      if (parent ? up !== parent : !!newSigField(up, e)) return 'a form field was added that is not a plain signature field';
    }
    const ft = nameOf(d.get(N('FT'))) ?? (up instanceof PDFRef ? nameOf(dictOf(nc, up)?.get(N('FT'))) : undefined);
    if (ft !== 'Sig') return `a form field was added (${ft ?? 'not a signature field'})`;
    for (const k of keysOf(d)) {
      if (!WIDGET_KEYS.has(k)) return `the added signature field carries /${k}, which a signature field does not need`;
      if (!WIDGET_OWN.has(k) && !plain(d.get(N(k)))) return `the added signature field's /${k} points at other objects`;
    }
    const v = d.get(N('V'));
    if (v !== undefined && !newSigDict(v)) return 'the added signature field does not hold a new signature';
    const p = d.get(N('P'));
    if (p !== undefined && (!(p instanceof PDFRef) || (page && p !== page))) return 'the added signature field names another page';
    const fl = d.get(N('F'));
    if (fl instanceof PDFNumber && fl.asNumber() & 24) return 'the added signature field does not scale or turn with the page (NoZoom / NoRotate)';
    const r = d.get(N('Rect'));
    if (r !== undefined && numbers(nc, r)?.length !== 4) return 'the added signature field has no usable /Rect';
    return undefined;
  };

  /** Why `e` is not a new signature field (with its widgets), or undefined when it is one. */
  function newSigField(e: unknown, kid?: PDFRef): string | undefined {
    if (!(e instanceof PDFRef) || !isNew(e)) return 'a form field was added or replaced';
    const d = nc.lookup(e);
    if (!(d instanceof PDFDict)) return 'a form field was added';
    if (d.get(N('Subtype')) !== undefined) return kid ? 'a form field was added that is not a plain signature field' : newSigWidget(e);
    if (nameOf(d.get(N('FT'))) !== 'Sig') return 'a form field was added that is not a signature field';
    for (const k of keysOf(d)) {
      if (!FIELD_KEYS.has(k)) return `the added signature field carries /${k}, which a signature field does not need`;
      if (k !== 'V' && k !== 'Kids' && k !== 'Lock' && k !== 'SV' && !plain(d.get(N(k)))) return `the added signature field's /${k} points at other objects`;
    }
    const v = d.get(N('V'));
    if (v !== undefined && !newSigDict(v)) return 'the added signature field does not hold a new signature';
    const kidsArr = d.get(N('Kids'));
    const list = kidsArr === undefined ? [] : kidsArr instanceof PDFArray ? kidsArr.asArray() : undefined;
    if (!list) return 'a form field was added that is not a plain signature field';
    if (kid && !list.includes(kid)) return 'a form field was added that is not a plain signature field';
    for (const k of list) { const why = newSigWidget(k, undefined, e); if (why) return why; }
    return undefined;
  }

  /** A signature's box on a page: nothing for an empty box, a remark for a small one, a change for a large one. */
  const visible = (widget: PDFDict, page: PDFRef | undefined, how: string) => {
    const r = numbers(nc, widget.get(N('Rect')));
    if (!r || r.length !== 4) return;
    const x0 = Math.min(r[0], r[2]), x1 = Math.max(r[0], r[2]), y0 = Math.min(r[1], r[3]), y1 = Math.max(r[1], r[3]);
    const w = x1 - x0, h = y1 - y0;
    if (!(w > 0 && h > 0)) return; // an empty box shows nothing
    const where = pageLabel(page);
    const box = page ? pageBox(page) : undefined;
    const bx0 = box ? Math.min(box[0], box[2]) : 0, bx1 = box ? Math.max(box[0], box[2]) : 0, by0 = box ? Math.min(box[1], box[3]) : 0, by1 = box ? Math.max(box[1], box[3]) : 0;
    const area = (bx1 - bx0) * (by1 - by0);
    const share = area > 0 ? (w * h) / area : 1;
    const inside = !!box && x0 >= bx0 - 1 && x1 <= bx1 + 1 && y0 >= by0 - 1 && y1 <= by1 + 1;
    const name = text(widget.get(N('T')));
    const what = `${how} on ${where}${name ? ` (field "${name}")` : ''}`;
    if (inside && share <= VISIBLE_SHARE) remark(`${what}: a box of ${Math.round(w)} × ${Math.round(h)} pt at ${Math.round(x0)}, ${Math.round(y0)} (${Math.max(1, Math.round(share * 100))}% of the page) — what lies under it was signed, the box was not`);
    else say(`${what} that covers ${inside ? `${Math.round(share * 100)}% of the page` : 'the page beyond its edges'}`);
  };

  const stack: [unknown, string][] = [];
  const seen = new Set<string>();
  const push = (v: unknown, where: string) => { if (v !== undefined) stack.push([v, where]); };
  const pushChildren = (o: unknown, where: string) => {
    const d = isStream(o) ? o.dict : o;
    if (d instanceof PDFDict) for (const v of d.values()) push(v, where);
    else if (d instanceof PDFArray) for (const v of d.asArray()) push(v, where);
  };

  /** An array that may only grow, and only by what `added` accepts. Entries that stay are walked. */
  const grows = (ov: unknown, nv: unknown, where: string, what: string, added: (e: unknown) => void) => {
    const oa = ov === undefined ? [] : arrOf(oc, ov)?.asArray();
    const na = nv === undefined ? [] : arrOf(nc, nv)?.asArray();
    if (!oa || !na) { if (same(ov, nv)) push(nv, where); else say(`${where}: ${what} were replaced`); return; }
    if (na.length < oa.length || oa.some((x, i) => !same(x, na[i]))) { say(`${where}: ${what} were removed or replaced`); return; }
    for (let i = 0; i < oa.length; i++) push(na[i], where);
    for (const e of na.slice(oa.length)) added(e);
  };

  const pageRule = (ref: PDFRef, prev: PDFDict, obj: PDFDict) => {
    const where = pageNo.has(ref.toString()) ? pageLabel(ref) : `object ${ref.objectNumber} (a page)`;
    for (const k of keysOf(prev, obj)) {
      if (k === 'Annots') continue;
      if (same(prev.get(N(k)), obj.get(N(k)))) push(obj.get(N(k)), where);
      else say(`${where}: /${k} changed`);
    }
    grows(prev.get(N('Annots')), obj.get(N('Annots')), where, 'annotations', (e) => {
      const why = newSigWidget(e, ref);
      if (why) say(`${where}: ${why}`);
      else visible(nc.lookup(e as PDFRef) as PDFDict, ref, 'a later signature added a visible appearance');
    });
  };

  /** FT and V of a field, its own or inherited. */
  const fieldOf = (c: Ctx, d: PDFDict) => {
    let ft: string | undefined, hasV = false;
    for (let cur: PDFDict | undefined = d, i = 0; cur && i < 16; i++, cur = dictOf(c, cur.get(N('Parent')))) {
      ft ??= nameOf(cur.get(N('FT')));
      if (cur.get(N('V')) !== undefined) hasV = true;
    }
    return { ft, hasV };
  };

  /** A signature field that was empty in the signed revision gets its signature (and its appearance). */
  const emptySigRule = (prev: unknown, obj: unknown, where: string): boolean => {
    if (!(prev instanceof PDFDict) || !(obj instanceof PDFDict)) return false;
    const f = fieldOf(oc, prev);
    if (f.ft !== 'Sig' || f.hasV) return false;
    const changed = keysOf(prev, obj).filter((k) => !same(prev.get(N(k)), obj.get(N(k))));
    if (changed.some((k) => !['V', 'AP', 'M', 'F', 'Ff', 'AS', 'MK'].includes(k))) return false;
    if (changed.includes('V') && !newSigDict(obj.get(N('V')))) return false;
    const fl = obj.get(N('F'));
    if (changed.includes('F') && (!(fl instanceof PDFNumber) || fl.asNumber() & 24)) return false;
    if (changed.some((k) => (k === 'M' || k === 'Ff' || k === 'AS') && !plain(obj.get(N(k))))) return false;
    for (const k of keysOf(obj)) if (!changed.includes(k)) push(obj.get(N(k)), where);
    if (changed.includes('AP') || changed.includes('MK')) {
      const p = obj.get(N('P'));
      visible(obj, p instanceof PDFRef ? p : undefined, 'a later signature filled a signature field with a visible appearance');
    }
    return true;
  };

  const formRule = (ov: unknown, nv: unknown) => {
    const where = 'the form';
    if (nv === undefined) { if (ov !== undefined) say('the form (AcroForm) was removed'); return; }
    const od = dictOf(oc, ov), nd = dictOf(nc, nv);
    if (!nd || (ov !== undefined && !od)) { say('the form (AcroForm) was replaced'); return; }
    for (const k of keysOf(od, nd)) {
      if (k === 'Fields') continue;
      const o = od?.get(N(k)), n = nd.get(N(k));
      if (od && same(o, n)) { if (k !== 'DR' || !(n instanceof PDFRef) || !dirty(n)) { push(n, where); continue; } }
      if (k === 'SigFlags' && res(nc, n) instanceof PDFNumber) continue;
      if (k === 'DR' && n !== undefined) {
        // resources for field appearances may gain entries; the ones that were there stay as they were
        const odr = dictOf(oc, o), ndr = dictOf(nc, n);
        let kept = !!ndr && (o === undefined || !!odr);
        for (const g of kept && odr ? keysOf(odr) : []) {
          const og = odr!.get(N(g)), ng = ndr!.get(N(g));
          if (same(og, ng) && !(ng instanceof PDFRef && dirty(ng))) { push(ng, where); continue; }
          const ogd = dictOf(oc, og), ngd = dictOf(nc, ng);
          if (!ogd || !ngd) { kept = false; break; }
          for (const e of keysOf(ogd)) { if (same(ogd.get(N(e)), ngd.get(N(e)))) push(ngd.get(N(e)), where); else kept = false; }
        }
        if (kept) continue;
      }
      if (!od && (k === 'DA' || k === 'Q') && plain(n)) continue;
      say(`${where}: /${k} changed`);
    }
    grows(od?.get(N('Fields')), nd.get(N('Fields')), where, 'fields', (e) => { const why = newSigField(e); if (why) say(`${where}: ${why}`); });
  };

  // ---- the trailer: catalog, information dictionary, encryption
  const oRoot = oc.trailerInfo.Root, nRoot = nc.trailerInfo.Root;
  const oCat = dictOf(oc, oRoot), nCat = dictOf(nc, nRoot);
  if (!(nRoot instanceof PDFRef) || !same(oRoot, nRoot) || !oCat || !nCat) return { changes: ['the document catalog was replaced'], remarks };
  seen.add(nRoot.toString());
  if (!same(oc.trailerInfo.Encrypt, nc.trailerInfo.Encrypt)) say('the encryption settings changed');
  {
    const oi = dictOf(oc, oc.trailerInfo.Info), ni = dictOf(nc, nc.trailerInfo.Info);
    for (const k of keysOf(oi, ni)) {
      if (k === 'ModDate' || k === 'Producer' || k === 'Creator') continue;
      const o = oi ? res(oc, oi.get(N(k))) : undefined, n = ni ? res(nc, ni.get(N(k))) : undefined;
      if (!sameObject(o, n)) say(`document information: /${k} changed`);
    }
  }
  for (const k of keysOf(oCat, nCat)) {
    const o = oCat.get(N(k)), n = nCat.get(N(k));
    const where = 'the document catalog';
    if (k === 'AcroForm') { formRule(o, n); continue; }
    if (k === 'DSS') {
      if (n === undefined) { say('the validation data (DSS) was removed'); continue; }
      const d = dictOf(nc, n);
      if (!d || keysOf(d).some((x) => !['Type', 'VRI', 'Certs', 'OCSPs', 'CRLs'].includes(x))) say('the validation data (DSS) carries entries that are not validation data');
      continue;
    }
    const unchanged = same(o, n);
    if (k === 'Extensions' && inert(n)) continue;
    if (k === 'Version' && n instanceof PDFName) continue;
    if (k === 'Perms' && !unchanged) {
      const d = dictOf(nc, n);
      if (d && !(n instanceof PDFRef && !isNew(n)) && d.values().every((x) => newSigDict(x))) continue;
    }
    if (unchanged) push(n, where);
    else say(`${where}: /${k} ${n === undefined ? 'was removed' : o === undefined ? 'was added' : 'changed'}`);
  }

  // ---- everything a reader reaches from there
  while (stack.length) {
    const [v, where] = stack.pop()!;
    if (!(v instanceof PDFRef)) { pushChildren(v, where); continue; }
    const key = v.toString();
    if (seen.has(key)) continue;
    seen.add(key);
    const obj = nc.lookup(v), prev = oc.lookup(v);
    if (obj === undefined && prev === undefined) continue; // points nowhere, as before
    if (prev instanceof PDFDict && obj instanceof PDFDict && nameOf(prev.get(N('Type'))) === 'Page' && nameOf(obj.get(N('Type'))) === 'Page') { pageRule(v, prev, obj); continue; }
    if (dirty(v)) {
      if (emptySigRule(prev, obj, where)) continue;
      const kind = nameOf((isStream(obj) ? obj.dict : obj instanceof PDFDict ? obj : undefined)?.get(N('Type')));
      const what = kind === 'Pages' ? `the page list (object ${v.objectNumber})` : kind === 'Page' ? `a page (object ${v.objectNumber})` : `object ${v.objectNumber}`;
      say(`${what} was ${prev === undefined ? 'added' : 'modified'} and is used by ${where}`);
      continue;
    }
    pushChildren(obj, pageNo.has(key) ? pageLabel(v) : where);
  }
  return { changes, remarks };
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
  /** why the signature could not be checked (an unknown kind of key…): it is then neither intact nor broken */
  uncheckable?: string;
  /** the signature covers the whole file (nothing was added after signing) */
  coversWholeDocument: boolean;
  /** only validation data / time-stamps / signatures were added after it (allowed by PAdES) */
  laterChangesAreValidationData?: boolean;
  /** the certificate was valid at `validatedAt` */
  certificateValidAtSigning?: boolean;
  /** the time the certificate and its chain were checked for, and where that time comes from */
  validatedAt?: string;
  timeSource?: 'trusted time-stamp' | 'trusted document time-stamp' | 'time-stamp (authority not checked)' | 'signer\'s claim' | 'now';
  /** RFC 3161 time-stamp of the signature (or the document time-stamp itself); `trusted`: its authority chains to the trust list */
  timestamp?: { time: string; tsa?: string; valid: boolean; trusted?: boolean; key?: string };
  /** validation data for this signature is stored in the document (DSS) */
  ltv: boolean;
  trust: string;
  /** certificate chain to a trusted root, validity, revocation, qualified status */
  chain?: trust.ChainReport;
  /** the signature is in the file, but a later change took its field out of the form */
  removed?: boolean;
  problems: string[];
}

/**
 * The /ByteRange of a signature must be [0 a b c] with the gap a…b being exactly this signature's
 * /Contents string. Anything else lets unsigned bytes into the file between the two signed parts
 * (signature wrapping). Returns the problem, or the signature value read from the gap.
 */
function signedRange(bytes: Uint8Array, br: PDFArray, contents: Uint8Array): { problem: string } | { a: number; b: number; end: number; value: Uint8Array } {
  const items = br.asArray();
  if (items.length !== 4) return { problem: `invalid byte range: a signature covers the file in two parts around its own value, this one names ${items.length / 2} part(s)` };
  const n = items.map((x) => (x instanceof PDFNumber ? x.asNumber() : NaN));
  if (n.some((x) => !Number.isSafeInteger(x) || x < 0)) return { problem: 'invalid byte range' };
  const [start, a, b, c] = n;
  if (start !== 0) return { problem: 'invalid byte range: the signed part does not start at the beginning of the file' };
  if (!(a < b) || b + c > bytes.length) return { problem: 'invalid byte range' };
  const notContents = { problem: 'invalid byte range: the part left out of the signature is not exactly the signature value (/Contents) — unsigned content sits inside the signed range' };
  if (b - a < 2 || bytes[a] !== 0x3c || bytes[b - 1] !== 0x3e) return notContents;
  const hexLen = b - a - 2;
  const value = new Uint8Array(Math.ceil(hexLen / 2));
  for (let i = 0; i < hexLen; i++) {
    const ch = bytes[a + 1 + i];
    const d = ch >= 0x30 && ch <= 0x39 ? ch - 0x30 : ch >= 0x41 && ch <= 0x46 ? ch - 0x37 : ch >= 0x61 && ch <= 0x66 ? ch - 0x57 : -1;
    if (d < 0) return notContents;
    value[i >> 1] |= i & 1 ? d : d << 4;
  }
  const trim = (u: Uint8Array) => { let e = u.length; while (e > 0 && u[e - 1] === 0) e--; return u.subarray(0, e); };
  if (!sameBytes(trim(value), trim(contents))) return notContents;
  return { a, b, end: b + c, value };
}

/** Every "/ByteRange [0 a b c]" written in the file whose gap is a hex string: the signatures the bytes hold, whatever the last revision says. */
function rawByteRanges(bytes: Uint8Array): number[][] {
  const out: number[][] = [];
  const needle = '/ByteRange';
  const B = (globalThis as any).Buffer;
  const buf = B ? B.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) : undefined;
  const find = (from: number): number => {
    if (buf) return buf.indexOf(needle, from, 'latin1');
    for (let i = bytes.indexOf(0x2f, from); i >= 0; i = bytes.indexOf(0x2f, i + 1)) {
      let k = 1;
      while (k < needle.length && bytes[i + k] === needle.charCodeAt(k)) k++;
      if (k === needle.length) return i;
    }
    return -1;
  };
  for (let i = find(0); i >= 0; i = find(i + needle.length)) {
    const m = /^\/ByteRange\s*\[\s*(\d{1,15})\s+(\d{1,15})\s+(\d{1,15})\s+(\d{1,15})\s*\]/.exec(latin1(bytes.subarray(i, i + 120)));
    if (!m) continue;
    const [z, a, b, c] = m.slice(1).map(Number);
    if (z !== 0 || !(a < b) || b + c > bytes.length || bytes[a] !== 0x3c || bytes[b - 1] !== 0x3e) continue;
    out.push([z, a, b, c]);
  }
  return out;
}

interface FoundField { name: string; v: PDFDict; vRef?: PDFRef; fieldRef?: PDFRef; pageRef?: PDFRef }

/** Signature fields with a value, read from the form tree without pdf-lib's form layer (which may create an AcroForm). */
function signatureFields(doc: PDFDocument): FoundField[] {
  const c = doc.context;
  const out: FoundField[] = [];
  const seen = new Set<PDFDict>();
  const acro = doc.catalog.lookup(N('AcroForm'));
  const top = acro instanceof PDFDict ? acro.lookup(N('Fields')) : undefined;
  const visit = (item: unknown, names: string[], ft: string | undefined, depth: number) => {
    const d = item instanceof PDFRef ? c.lookup(item) : item;
    if (!(d instanceof PDFDict) || seen.has(d) || depth > 32) return;
    seen.add(d);
    const t = d.lookup(N('T'));
    const path = t instanceof PDFString || t instanceof PDFHexString ? [...names, t.decodeText()] : names;
    const type = nameOf(d.lookup(N('FT'))) ?? ft;
    const vRaw = d.get(N('V'));
    const v = d.lookup(N('V'));
    if (type === 'Sig' && v instanceof PDFDict) {
      const kid = d.lookup(N('Kids'));
      const w = kid instanceof PDFArray && kid.size() ? kid.lookup(0) : d;
      const p = w instanceof PDFDict ? w.get(N('P')) : undefined;
      out.push({ name: path.join('.'), v, vRef: vRaw instanceof PDFRef ? vRaw : undefined, fieldRef: item instanceof PDFRef ? item : undefined, pageRef: p instanceof PDFRef ? p : undefined });
    }
    const kids = d.lookup(N('Kids'));
    if (kids instanceof PDFArray) for (const k of kids.asArray()) visit(k, path, type, depth + 1);
  };
  if (top instanceof PDFArray) for (const f of top.asArray()) visit(f, [], undefined, 0);
  return out;
}

/** Validation data read from a document: pieces, bytes of one (revocation lists of large authorities have some MB), bytes of all. */
const DSS_ITEMS = 2000, DSS_ITEM_BYTES = 32 << 20, DSS_BYTES = 96 << 20;

export async function verifySignatures(bytes: Uint8Array, o: { roots?: forge.pki.Certificate[] } = {}): Promise<{ signatures: SignatureReport[]; summary: string; dss?: { certs: number; ocsps: number; crls: number }; trustList: number }> {
  const load = (b: Uint8Array) => PDFDocument.load(b, { ignoreEncryption: true, updateMetadata: false, parseSpeed: 5000 } as any);
  const doc = await load(bytes);
  const roots = o.roots ?? [];
  const now = new Date();
  const pages = doc.getPages();
  const dssDict = doc.catalog.lookupMaybe(PDFName.of('DSS'), PDFDict);
  const count = (k: string) => dssDict?.lookupMaybe(PDFName.of(k), PDFArray)?.size() ?? 0;
  const dss = dssDict ? { certs: count('Certs'), ocsps: count('OCSPs'), crls: count('CRLs') } : undefined;
  const vri = dssDict?.lookupMaybe(PDFName.of('VRI'), PDFDict);
  // validation material stored in the document (DSS)
  let dssLeft = DSS_BYTES;
  const dssStreams = (k: string): string[] => {
    const arr = dssDict?.lookupMaybe(PDFName.of(k), PDFArray);
    const out: string[] = [];
    const once = new Set<unknown>();
    // the same object named a thousand times is one object, and a small file can unpack to gigabytes
    for (let i = 0; i < (arr?.size() ?? 0) && once.size < DSS_ITEMS && dssLeft > 0; i++) {
      const s = arr!.lookup(i);
      if (!(s instanceof PDFRawStream) || once.has(s)) continue;
      once.add(s);
      try {
        const b = decodePDFRawStream(s).getBytes(Math.min(DSS_ITEM_BYTES, dssLeft) + 1);
        dssLeft -= b.length;
        if (b.length <= DSS_ITEM_BYTES && dssLeft >= 0) out.push(latin1(new Uint8Array(b.buffer, b.byteOffset, b.length)));
      } catch { /* skip */ }
    }
    return [...new Set(out)];
  };
  const dssCerts = trust.parseCertificates(dssStreams('Certs')).certs;
  const seen = trust.newSeen();
  const dssRev = { ocsps: dssStreams('OCSPs'), crls: dssStreams('CRLs') };
  const chainOf = (cert: forge.pki.Certificate, certs: forge.pki.Certificate[], extra: trust.Revocation, at: Date, timestamped: boolean, when?: string, use?: 'sign' | 'stamp') =>
    trust.validateChain(cert, [...certs, ...dssCerts], roots, { ocsps: [...dssRev.ocsps, ...extra.ocsps], crls: [...dssRev.crls, ...extra.crls], seen }, at, timestamped, when, use);

  // the file as it is now and as it was when a signature was made: parsed apart from `doc`, whose form layer may add to it
  let whole: Promise<PDFDocument> | undefined;
  let lastRev: { end: number; doc: Promise<PDFDocument> } | undefined;
  const wholeDoc = () => (whole ??= load(bytes));
  const revision = (end: number) => {
    if (end === bytes.length) return wholeDoc();
    if (lastRev?.end !== end) lastRev = { end, doc: load(bytes.subarray(0, end)) };
    return lastRev.doc;
  };

  /** The time-stamp authority of a token: its chain to the trust list and its right to time-stamp. */
  const authority = (tokenDer: string, time: Date, cert: forge.pki.Certificate | undefined) => {
    const sd = cms.parseSignedData(tokenDer);
    if (!cert) return { trusted: false, why: 'its certificate is not in the time-stamp' };
    const chain = chainOf(cert, sd.certs, { ocsps: [], crls: sd.crls }, time, true, 'at the time of the time-stamp', 'stamp');
    const forStamping = cms.extKeyUsages(cert).includes(cms.EKU.timeStamping);
    const why = !forStamping ? 'its certificate is not issued for time-stamping (no timeStamping extended key usage)' : chain.trusted ? undefined : chain.problems[0] ?? 'it does not chain to the trust list';
    return { cert, chain, forStamping, trusted: chain.trusted && forStamping, why };
  };

  interface Item { name: string; v: PDFDict; vRef?: PDFRef; fieldRef?: PDFRef; page?: number; order: number; removed?: boolean }
  const items: Item[] = [];
  let fields: any[] = [];
  try { fields = doc.getForm().getFields(); } catch { /* no form */ }
  for (const f of fields) {
    const d: PDFDict = f.acroField.dict;
    if (d.get(PDFName.of('FT')) !== PDFName.of('Sig')) continue;
    const v = d.lookup(PDFName.of('V'));
    if (!(v instanceof PDFDict)) continue;
    const vRaw = d.get(PDFName.of('V'));
    const pref = f.acroField.getWidgets()[0]?.P();
    const pi = pref ? pages.findIndex((p) => p.ref === pref) : -1;
    items.push({ name: f.getName(), v, vRef: vRaw instanceof PDFRef ? vRaw : undefined, fieldRef: f.acroField.ref, page: pi >= 0 ? pi + 1 : undefined, order: items.length });
  }

  // signatures the bytes hold but the last revision no longer shows: a later change dropped or replaced their field
  {
    const shown = new Set<string>();
    for (const it of items) { const br = it.v.lookup(PDFName.of('ByteRange')); if (br instanceof PDFArray) shown.add(br.asArray().map(String).join(' ')); }
    const hidden = rawByteRanges(bytes).filter((r) => !shown.has(r.join(' '))).sort((x, y) => x[2] + x[3] - (y[2] + y[3]));
    const done = new Set<string>();
    const holds = (d: PDFDocument, r: number[]) => signatureFields(d).find((x) => { const br = x.v.lookup(PDFName.of('ByteRange')); return br instanceof PDFArray && br.asArray().map(String).join(' ') === r.join(' '); });
    for (const r of hidden) {
      if (done.has(r.join(' '))) continue;
      done.add(r.join(' '));
      try {
        // still a field's value in the last revision (the form layer above skipped it): an ordinary signature
        const last = await wholeDoc();
        const rev = holds(last, r) ? last : await revision(r[2] + r[3]);
        const f = holds(rev, r);
        if (!f) continue; // not the value of a signature field in its own revision: not a signature
        const pi = f.pageRef ? rev.getPages().findIndex((p) => p.ref === f.pageRef) : -1;
        items.push({ name: f.name, v: f.v, vRef: f.vRef, fieldRef: f.fieldRef, page: pi >= 0 ? pi + 1 : undefined, order: items.length, removed: rev !== last });
      } catch { /* a revision that cannot be read holds no signature we could show */ }
    }
  }

  /** document time-stamps from a trusted authority: what lies before their own value existed at that time */
  const proven: { before: number; time: Date }[] = [];
  const done: { order: number; rep: SignatureReport }[] = [];
  const isStamp = (it: Item) => nameOf(it.v.lookup(PDFName.of('SubFilter'))) === 'ETSI.RFC3161';

  for (const it of [...items.filter(isStamp), ...items.filter((x) => !isStamp(x))]) {
    const v = it.v;
    const problems: string[] = [];
    const str = (k: string) => { const x = v.lookup(PDFName.of(k)); return x instanceof PDFString || x instanceof PDFHexString ? cms.oneLine(x.decodeText()) : undefined; };
    const subFilter = nameOf(v.lookup(PDFName.of('SubFilter')));
    const kind: SignatureReport['kind'] = subFilter === 'ETSI.RFC3161' ? 'timestamp' : 'signature';
    const rep: SignatureReport = { field: cms.oneLine(it.name), kind, intact: false, coversWholeDocument: false, ltv: false, trust: 'not checked against a trust list (UstaPDF has no certificate store)', problems, reason: str('Reason'), location: str('Location'), subFilter, page: it.page };
    done.push({ order: it.order, rep });
    if (it.removed) { rep.removed = true; rep.laterChangesAreValidationData = false; problems.push('a later change took this signature out of the document: its field was removed or given another value after signing'); }
    const br = v.lookup(PDFName.of('ByteRange'));
    const contents = v.lookup(PDFName.of('Contents'));
    if (!(br instanceof PDFArray) || !(contents instanceof PDFHexString || contents instanceof PDFString)) { problems.push('malformed signature dictionary'); continue; }
    const raw = contents.asBytes();
    const sr = signedRange(bytes, br, raw);
    if ('problem' in sr) { problems.push(sr.problem); continue; }
    const { a, b, end } = sr;
    const parts = [bytes.subarray(0, a), bytes.subarray(b, end)];
    rep.coversWholeDocument = end === bytes.length && !it.removed;

    // the dictionary that was signed is the one in the revision that ends where the signature ends;
    // a later revision can give the same object number another /Reason, /ByteRange or /Contents
    let later: { changes: string[]; remarks: string[] } | undefined;
    if (end !== bytes.length) {
      let rev: PDFDocument;
      try { rev = await revision(end); } catch (e: any) { problems.push(`the signed revision could not be read (${e?.message ?? e})`); continue; }
      if (!it.removed) {
        let signedDict: unknown;
        if (it.vRef) signedDict = rev.context.lookup(it.vRef);
        else { const fd = it.fieldRef ? rev.context.lookup(it.fieldRef) : undefined; signedDict = fd instanceof PDFDict ? fd.lookup(PDFName.of('V')) : undefined; }
        if (!(signedDict instanceof PDFDict) || signedDict.toString() !== v.toString()) {
          problems.push('the signature dictionary is not the one that was signed: a later change replaced it');
          rep.laterChangesAreValidationData = false;
          continue;
        }
        try { later = compareRevisions(rev, await wholeDoc()); } catch (e: any) { later = { changes: [`later revisions could not be compared (${e?.message ?? e})`], remarks: [] }; }
        // and a reader must be shown the very objects that were compared (xref.ts)
        try { later.changes.push(...await xrefProblems(bytes, end, (await wholeDoc()).context)); } catch (e: any) { later.changes.push(`the cross-reference tables could not be checked (${e?.message ?? e})`); }
      }
    }

    if (vri) {
      try {
        const keyBytes = kind === 'timestamp' ? stripDer(raw) : latin1(raw);
        rep.ltv = !!vri.get(PDFName.of(forge.util.bytesToHex(cms.digest(cms.OID.sha1, keyBytes)).toUpperCase()));
      } catch { /* ignore */ }
    }
    if (!rep.ltv && dss && (dss.ocsps + dss.crls > 0 || dss.certs > 0)) rep.ltv = true;
    try {
      const der = stripDer(sr.value);
      if (kind === 'timestamp') {
        const ts = cms.checkTimestamp(der, await (async () => { const mi = cms.timestampImprintOid(der); return cms.DIGESTS[mi] ? { hash: await cms.digestBytes(mi, parts) } : { hash: '' }; })());
        rep.timestamp = { time: ts.time.toISOString(), tsa: ts.tsa, valid: ts.signatureValid && ts.imprintMatches, key: ts.key };
        rep.signedAt = ts.time.toISOString();
        rep.signer = ts.tsa;
        rep.intact = ts.imprintMatches && ts.signatureValid;
        if (ts.uncheckable) rep.uncheckable = ts.uncheckable;
        problems.push(...ts.problems);
        const tsa = authority(der, ts.time, ts.cert);
        if (tsa.cert && tsa.chain) {
          rep.certificate = certInfo(tsa.cert);
          rep.chain = tsa.chain;
          rep.trust = `time-stamp authority ${tsa.chain.summary}`;
          rep.timestamp.trusted = tsa.trusted;
          if (roots.length && !tsa.forStamping) problems.push('the time-stamp authority\'s certificate is not issued for time-stamping');
          if (rep.intact && tsa.trusted && !it.removed) proven.push({ before: a, time: ts.time });
        } else rep.trust = 'time-stamp authority certificate not found';
      } else if (subFilter && !/pkcs7\.detached|CAdES\.detached/i.test(subFilter)) {
        problems.push(`signature format ${subFilter} is not supported by the verifier`);
      } else {
        const sd = cms.parseSignedData(der);
        const si = sd.signers[0];
        if (!si) { problems.push('no signer information'); continue; }
        const r = cms.verifySignerInfo(si, sd.certs, Object.hasOwn(cms.DIGESTS, si.digestOid) ? { digest: await cms.digestBytes(si.digestOid, parts) } : '');
        problems.push(...r.problems);
        if (r.uncheckable && r.digestMatches) rep.uncheckable = r.uncheckable;
        if (r.uncheckable) problems.push(`the signature could not be checked: ${r.uncheckable}`);
        if (!r.cert) { if (!r.digestMatches) problems.push('the signed content does not match the signature (document modified)'); continue; }
        const cert = r.cert;
        rep.certificate = certInfo(cert);
        rep.signer = cert.subject.getField('CN') ? utf8(cert.subject.getField('CN').value) : rep.certificate.subject;
        if (!r.digestMatches) problems.push('the signed content does not match the signature (document modified)');
        if (!r.signatureValid && !r.uncheckable) problems.push('the cryptographic signature is invalid');
        rep.intact = r.digestMatches && r.signatureValid;
        if (r.signingTime) rep.signedAt = r.signingTime.toISOString();
        const tok = cms.attrValues(si.unsignedAttrs, cms.OID.signatureTimeStamp)[0];
        let stampTrust: ReturnType<typeof authority> | undefined;
        if (tok) {
          try {
            const tokDer = cms.der(tok);
            const ts = cms.checkTimestamp(tokDer, { content: si.signature });
            rep.timestamp = { time: ts.time.toISOString(), tsa: ts.tsa, valid: ts.signatureValid && ts.imprintMatches, key: ts.key };
            if (!rep.timestamp.valid) problems.push(...ts.problems.map((p) => `time-stamp: ${p}`));
            else {
              problems.push(...ts.problems.filter((p) => /weak digest/.test(p)).map((p) => `time-stamp: ${p}`));
              stampTrust = authority(tokDer, ts.time, ts.cert);
              rep.timestamp.trusted = stampTrust.trusted;
            }
          } catch (e: any) { problems.push(`time-stamp: ${e?.message ?? e}`); }
        }
        if (!rep.signedAt) { const m = str('M'); if (m) rep.signedAt = m; }
        // The time the certificate is checked for. A time-stamp counts on cryptography alone only while
        // there is no trust list; with one, the time must come from an authority that chains to it —
        // otherwise anyone could date a signature before its certificate was revoked or expired.
        let at: Date, proved = false, say: string;
        if (roots.length) {
          const cover = proven.filter((p) => p.before >= end).sort((x, y) => x.time.getTime() - y.time.getTime())[0];
          if (rep.timestamp?.valid && stampTrust?.trusted) { at = new Date(rep.timestamp.time); proved = true; rep.timeSource = 'trusted time-stamp'; say = 'signing time proven by a time-stamp from a trusted authority'; }
          else if (cover) { at = cover.time; proved = true; rep.timeSource = 'trusted document time-stamp'; say = `existence at ${cover.time.toISOString()} proven by a document time-stamp from a trusted authority`; }
          else {
            at = now; rep.timeSource = 'now';
            say = rep.timestamp?.valid ? `the time-stamp is not from a trusted authority (${stampTrust?.why ?? 'not checked'}), so the certificate was checked as of now, not as of the claimed signing time` : 'no trusted time-stamp: the signing time is the signer\'s own claim, so the certificate was checked as of now';
          }
        } else {
          const atStr = rep.timestamp?.valid ? rep.timestamp.time : rep.signedAt;
          at = atStr && !atStr.startsWith('D:') ? new Date(atStr) : now;
          proved = !!rep.timestamp?.valid;
          rep.timeSource = rep.timestamp?.valid ? 'time-stamp (authority not checked)' : 'signer\'s claim';
          say = rep.timestamp?.valid ? 'the signing time comes from a time-stamp whose authority was not checked (no trust list): not a trusted source' : 'the signing time is the signer\'s own claim: not a trusted source';
        }
        if (Number.isNaN(at.getTime())) at = now;
        rep.validatedAt = at.toISOString();
        const when = rep.timeSource === 'now' ? 'now' : 'at signing time';
        rep.certificateValidAtSigning = at >= cert.validity.notBefore && at <= cert.validity.notAfter;
        if (!rep.certificateValidAtSigning) problems.push(rep.timeSource === 'now' ? `the certificate is not valid now (${cert.validity.notBefore.toISOString().slice(0, 10)} – ${cert.validity.notAfter.toISOString().slice(0, 10)}) and no trusted time-stamp proves when the document was signed` : 'the certificate was not valid at signing time');
        const arch = trust.archivedRevocation(si);
        rep.chain = chainOf(cert, sd.certs, { ocsps: arch.ocsps, crls: [...sd.crls, ...arch.crls] }, at, proved, when);
        rep.trust = rep.certificate.selfSigned && !rep.chain.trusted ? 'self-signed certificate: proves the document is unchanged, but not who signed it' : rep.chain.summary;
        if (rep.chain.qualified !== 'not marked as qualified') rep.trust += ` · ${rep.chain.qualified} certificate`;
        rep.trust += ` · ${say}`;
        if (roots.length && !rep.chain.trusted) problems.push(...rep.chain.problems.filter((p) => !problems.includes(p)));
      }
    } catch (e: any) {
      problems.push(`could not parse the signature: ${e?.message ?? e}`);
    }
    // what was appended after the signature: later signatures, validation data (DSS) and
    // document time-stamps are allowed (PAdES); anything else means the document changed
    if (later) {
      rep.laterChangesAreValidationData = !later.changes.length;
      if (later.changes.length) problems.push(`the document was changed after this signature: ${later.changes.slice(0, 4).join('; ')}${later.changes.length > 4 ? ` (+${later.changes.length - 4} more)` : ''}`);
      problems.push(...later.remarks.slice(0, 4));
    }
  }
  const reports = done.sort((x, y) => x.order - y.order).map((d) => d.rep);
  const sigs = reports.filter((r) => r.kind === 'signature');
  const ok = sigs.filter((r) => r.intact).length;
  const unknown = sigs.filter((r) => r.uncheckable).length;
  const ts = reports.filter((r) => r.kind === 'timestamp');
  const tsUnknown = ts.filter((r) => r.uncheckable).length, tsBad = ts.filter((r) => !r.intact && !r.uncheckable).length;
  const summary = !reports.length ? 'The document has no digital signatures.'
    : [
      sigs.length ? `${sigs.length} signature(s): ${ok} intact, ${sigs.length - ok - unknown} broken${unknown ? `, ${unknown} could not be checked` : ''}.` : '',
      ts.length ? `${ts.length} document time-stamp(s)${tsBad ? ', not all valid' : tsUnknown ? '' : ', valid'}${tsUnknown ? `, ${tsUnknown} could not be checked` : ''}.` : '',
      sigs.some((r) => r.timestamp?.valid) ? 'Time-stamped by a TSA.' : '',
      dss ? `Long-term validation data present (${dss.certs} certificate(s), ${dss.ocsps} OCSP, ${dss.crls} CRL).` : '',
      reports.some((r) => r.removed) ? 'A later change removed a signature from the document.' : '',
      reports.some((r) => !r.removed && !r.coversWholeDocument && r.laterChangesAreValidationData === false) ? 'The document was changed after some signatures.' : '',
      roots.length ? `Trust: ${sigs.filter((r) => r.chain?.trusted).length}/${sigs.length} signer(s) chain to the trust list (${roots.length} root(s)).` : 'No trust list configured: certificate chains were not anchored.',
    ].filter(Boolean).join(' ');
  return { signatures: reports, summary, dss, trustList: roots.length };
}
