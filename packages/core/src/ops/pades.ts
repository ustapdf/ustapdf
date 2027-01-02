/*
 * CMS / PAdES building blocks: SignedData builder and parser, RFC 3161 time-stamp client,
 * OCSP / CRL / certificate fetching for long-term validation (LTV).
 * Built on node-forge ASN.1 so it runs in Node and in the browser.
 */
import forge from 'node-forge';
import { sha3_256, sha3_384, sha3_512, shake128, shake256 } from '@noble/hashes/sha3.js';
import { PdfToolError } from '../util.js';
import { asn1Of, checkSignature, derOf, EC_SIGNATURE, ecSignatureDer, issuerAsn1, keyBits, keyInfo, readCertificate, serialAsn1, signedBy, signingDigest, type Verdict } from './x509.js';

const A = forge.asn1;
type Asn1 = forge.asn1.Asn1;
const U = A.Class.UNIVERSAL;
const T = A.Type;

/** Bytes as a binary (ISO-8859-1) string. Node's Buffer does it natively; the loop is ~40 MB/s. */
export const latin1 = (b: Uint8Array) => {
  const B = (globalThis as any).Buffer;
  if (B && b.length > 4096) return B.from(b.buffer, b.byteOffset, b.byteLength).toString('latin1') as string;
  let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return s;
};
export const fromLatin1 = (s: string) => { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff; return b; };

export const OID = {
  data: '1.2.840.113549.1.7.1',
  signedData: '1.2.840.113549.1.7.2',
  tstInfo: '1.2.840.113549.1.9.16.1.4',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingTime: '1.2.840.113549.1.9.5',
  signingCertificate: '1.2.840.113549.1.9.16.2.12',
  signingCertificateV2: '1.2.840.113549.1.9.16.2.47',
  signatureTimeStamp: '1.2.840.113549.1.9.16.2.14',
  revocationInfoArchival: '1.2.840.113583.1.1.8',
  rsaEncryption: '1.2.840.113549.1.1.1',
  sha1: '1.3.14.3.2.26',
  sha256: '2.16.840.1.101.3.4.2.1',
  sha384: '2.16.840.1.101.3.4.2.2',
  sha512: '2.16.840.1.101.3.4.2.3',
  sha3_256: '2.16.840.1.101.3.4.2.8',
  sha3_384: '2.16.840.1.101.3.4.2.9',
  sha3_512: '2.16.840.1.101.3.4.2.10',
  shake128: '2.16.840.1.101.3.4.2.11',
  shake256: '2.16.840.1.101.3.4.2.12',
  ocsp: '1.3.6.1.5.5.7.48.1',
  caIssuers: '1.3.6.1.5.5.7.48.2',
  ocspBasic: '1.3.6.1.5.5.7.48.1.1',
  aia: '1.3.6.1.5.5.7.1.1',
  crlDp: '2.5.29.31',
};

/** A digest forge does not have (SHA-3, ISO/TS 32001), in the shape of forge's own. */
function md3(create: () => { update(b: Uint8Array): unknown; digest(): Uint8Array }, digestLength: number, blockLength: number): forge.md.MessageDigest {
  let h = create();
  const md = {
    digestLength, blockLength,
    start: () => { h = create(); return md; },
    update: (s: string, encoding?: string) => { h.update(encoding === 'utf8' ? new TextEncoder().encode(s) : fromLatin1(s)); return md; },
    digest: () => forge.util.createBuffer(latin1(h.digest())),
  };
  return md as unknown as forge.md.MessageDigest;
}
export const DIGESTS: Record<string, () => forge.md.MessageDigest> = {
  [OID.sha1]: () => forge.md.sha1.create(),
  [OID.sha256]: () => forge.md.sha256.create(),
  [OID.sha384]: () => forge.md.sha384.create(),
  [OID.sha512]: () => forge.md.sha512.create(),
  [OID.sha3_256]: () => md3(() => sha3_256.create(), 32, 136),
  [OID.sha3_384]: () => md3(() => sha3_384.create(), 48, 104),
  [OID.sha3_512]: () => md3(() => sha3_512.create(), 64, 72),
  // the output lengths CMS gives them (RFC 8702)
  [OID.shake128]: () => md3(() => shake128.create({ dkLen: 32 }), 32, 168),
  [OID.shake256]: () => md3(() => shake256.create({ dkLen: 64 }), 64, 136),
};
const NATIVE_ALG: Record<string, { node: string; web: string }> = {
  [OID.sha1]: { node: 'sha1', web: 'SHA-1' },
  [OID.sha256]: { node: 'sha256', web: 'SHA-256' },
  [OID.sha384]: { node: 'sha384', web: 'SHA-384' },
  [OID.sha512]: { node: 'sha512', web: 'SHA-512' },
};

interface NodeCrypto { createHash(alg: string): { update(d: Uint8Array | string, enc?: string): any; digest(enc: string): string } }
let nodeCryptoMod: NodeCrypto | null | undefined;
/** Node's native crypto, without an import statement so browser bundles stay clean. */
function nodeCrypto(): NodeCrypto | null {
  if (nodeCryptoMod === undefined) {
    try { nodeCryptoMod = ((globalThis as any).process?.getBuiltinModule?.('node:crypto') as NodeCrypto | undefined) ?? null; } catch { nodeCryptoMod = null; }
  }
  return nodeCryptoMod;
}
/** Force the pure-JS (node-forge) hash, for tests that compare it with the native one. */
export function setNativeHashing(on: boolean) { nodeCryptoMod = on ? undefined : null; webHashing = on; }
let webHashing = true;

/** Hash of a binary string, as a binary string. Native (Node crypto) when available, else node-forge. */
export const digest = (oid: string, data: string) => {
  const m = DIGESTS[oid];
  if (!m) throw new PdfToolError(`unsupported digest algorithm ${oid}`);
  const nc = NATIVE_ALG[oid] && nodeCrypto();
  if (nc) return nc.createHash(NATIVE_ALG[oid].node).update(data, 'latin1').digest('latin1');
  return m().update(data).digest().getBytes();
};

/**
 * Hash of byte ranges taken in order (e.g. a signature's /ByteRange), as a binary string.
 * Node crypto streams the parts without copying; in the browser, WebCrypto hashes one joined
 * buffer; node-forge (pure JS, ~15 MB/s) is the last resort. All three give the same bytes.
 */
export async function digestBytes(oid: string, parts: Uint8Array[]): Promise<string> {
  const m = DIGESTS[oid];
  if (!m) throw new PdfToolError(`unsupported digest algorithm ${oid}`);
  const alg = NATIVE_ALG[oid];
  const nc = alg && nodeCrypto();
  if (nc) {
    const h = nc.createHash(alg.node);
    for (const p of parts) h.update(p);
    return h.digest('latin1');
  }
  const subtle = webHashing ? (globalThis as any).crypto?.subtle : undefined;
  if (alg && subtle?.digest) {
    try {
      let joined: Uint8Array;
      if (parts.length === 1) joined = parts[0];
      else {
        joined = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
        let o = 0;
        for (const p of parts) { joined.set(p, o); o += p.byteLength; }
      }
      return latin1(new Uint8Array(await subtle.digest(alg.web, joined)));
    } catch { /* fall back to forge */ }
  }
  const md = m();
  for (const p of parts) for (let i = 0; i < p.length; i += 1 << 20) md.update(latin1(p.subarray(i, i + (1 << 20))));
  return md.digest().getBytes();
}

/* ------------------------------------------------------------------ ASN.1 helpers */
export const seq = (...v: Asn1[]) => A.create(U, T.SEQUENCE, true, v);
export const set = (...v: Asn1[]) => A.create(U, T.SET, true, v);
export const oid = (o: string) => A.create(U, T.OID, false, A.oidToDer(o).getBytes());
export const nul = () => A.create(U, T.NULL, false, '');
export const octets = (s: string) => A.create(U, T.OCTETSTRING, false, s);
export const intBytes = (s: string) => A.create(U, T.INTEGER, false, s);
export const int = (n: number) => A.create(U, T.INTEGER, false, A.integerToDer(n).getBytes());
export const bool = (b: boolean) => A.create(U, T.BOOLEAN, false, b ? '\xff' : '\x00');
export const ctx = (n: number, v: Asn1[] | string, constructed = Array.isArray(v)) => A.create(A.Class.CONTEXT_SPECIFIC, n, constructed, v as any);
export const algId = (o: string, withNull = true) => (withNull ? seq(oid(o), nul()) : seq(oid(o)));
export const der = (a: Asn1) => A.toDer(a).getBytes();
export const fromDer = (s: string) => A.fromDer(s, { parseAllBytes: false, strict: false } as any);
/**
 * A parsed structure as it was received. What was signed are these bytes: a new encoding would undo changes made to
 * the old one (a serial number with other leading bytes), and the signature would still seem to fit.
 */
export const received = (a: Asn1): string => (a as { receivedBytes?: string }).receivedBytes ?? der(a);
const kids = (a: Asn1) => (Array.isArray(a.value) ? (a.value as Asn1[]) : []);
const oidOf = (a: Asn1 | undefined) => (a && a.type === T.OID && a.tagClass === U ? A.derToOid(a.value as string) : '');

export function certDer(c: forge.pki.Certificate): string { return derOf(c); }
export function certFromDer(s: string): forge.pki.Certificate { return readCertificate(fromDer(s)); }

/* ------------------------------------------------------------------ SignedData builder */

export interface BuildSignedData {
  /** what signs: an RSA private key, or anything that gives the signature for a digest */
  key?: { sign(md: forge.md.MessageDigest): string };
  cert: forge.pki.Certificate;
  chain?: forge.pki.Certificate[];
  /** detached content (binary string) — or `eContent` for encapsulated content (time-stamp tokens) */
  content?: string;
  /** precomputed digest of the detached content (binary string, `digestOid`): avoids holding the content as a string */
  contentDigest?: string;
  eContent?: { type: string; der: string };
  digestOid?: string;
  /** PAdES (ETSI.CAdES.detached): signing-certificate-v2, no signing time */
  pades?: boolean;
  signingTime?: Date;
  /** extra signed attributes (e.g. adbe-revocationInfoArchival) */
  extraSigned?: Asn1[];
}

export function attr(type: string, ...values: Asn1[]): Asn1 { return seq(oid(type), set(...values)); }

/** SET OF in DER must be sorted by encoding. */
function derSet(items: Asn1[]): Asn1 {
  const enc = items.map((i) => ({ i, d: der(i) }));
  enc.sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0));
  return set(...enc.map((e) => e.i));
}

export function issuerAndSerial(c: forge.pki.Certificate): Asn1 {
  return seq(issuerAsn1(c), serialAsn1(c));
}

/**
 * External signing: `signHash` gets the digest of the signed attributes and returns the RSA
 * PKCS#1 v1.5 or ECDSA signature over it (e.g. from a smart card through the operating system).
 */
export async function buildSignedDataExternal(o: Omit<BuildSignedData, 'key'>, signHash: (digest: Uint8Array, digestOid: string) => Promise<Uint8Array>): Promise<{ der: string; signatureValue: string; signerInfo: Asn1; root: Asn1 }> {
  let pending: string | undefined;
  // first pass: collect what to sign (the builder is synchronous)
  buildSignedData({ ...o, key: { sign: (md: forge.md.MessageDigest) => { pending = md.digest().getBytes(); return ''; } } as any });
  const dOid = o.digestOid ?? signingDigest(o.cert);
  const sig = ecSignatureDer(o.cert, await signHash(fromLatin1(pending!), dOid), fromLatin1(pending!));
  // a card with another key than the certificate's gives a signature no reader accepts: better known now
  if (!checkSignature(o.cert, algId(signatureAlgorithm(o.cert, dOid), false), latin1(sig), { digest: pending!, digestOid: dOid }).valid) throw new PdfToolError('The card or certificate store returned a signature that does not fit the certificate; nothing was signed', { next: 'choose the certificate that belongs to the inserted card (list_signing_certificates)' });
  return buildSignedData({ ...o, key: { sign: () => latin1(sig) } as any });
}

/** What a SignerInfo names as its signature algorithm for the key of this certificate. */
function signatureAlgorithm(cert: forge.pki.Certificate, digestOid: string): string {
  const k = keyInfo(cert);
  if (k.kind === 'rsa') return OID.rsaEncryption;
  if (k.kind === 'ec' && k.supported && EC_SIGNATURE[digestOid]) return EC_SIGNATURE[digestOid];
  throw new PdfToolError(`UstaPDF cannot sign with ${k.name}`, { next: 'sign with an RSA or ECDSA certificate (P-256, P-384, P-521)' });
}

/** Returns the ContentInfo DER and the raw signature value (for signature time-stamps). */
export function buildSignedData(o: BuildSignedData): { der: string; signatureValue: string; signerInfo: Asn1; root: Asn1 } {
  if (!o.key) throw new PdfToolError('No private key to sign with');
  const dOid = o.digestOid ?? signingDigest(o.cert);
  const sigOid = signatureAlgorithm(o.cert, dOid);
  const eType = o.eContent?.type ?? OID.data;
  const contentDigest = !o.eContent && o.contentDigest !== undefined ? o.contentDigest : digest(dOid, o.eContent ? o.eContent.der : (o.content ?? ''));
  const signed: Asn1[] = [attr(OID.contentType, oid(eType))];
  if (!o.pades && o.signingTime) signed.push(attr(OID.signingTime, A.create(U, T.UTCTIME, false, A.dateToUtcTime(o.signingTime))));
  signed.push(attr(OID.messageDigest, octets(contentDigest)));
  if (o.pades || o.eContent) {
    // ESS signing-certificate-v2 (SHA-256 default algorithm omitted)
    const certHash = digest(OID.sha256, certDer(o.cert));
    const iss = issuerAndSerial(o.cert);
    const generalNames = seq(ctx(4, [kids(iss)[0]]));
    signed.push(attr(OID.signingCertificateV2, seq(seq(seq(octets(certHash), seq(generalNames, kids(iss)[1]))))));
  }
  for (const e of o.extraSigned ?? []) signed.push(e);
  const signedSet = derSet(signed);
  const md = DIGESTS[dOid]();
  md.update(der(signedSet));
  const signatureValue = o.key.sign(md);
  const signerInfo = seq(
    int(1), issuerAndSerial(o.cert), algId(dOid),
    ctx(0, kids(signedSet)),
    algId(sigOid, sigOid === OID.rsaEncryption), octets(signatureValue),
  );
  const certs = [o.cert, ...(o.chain ?? [])].map(asn1Of);
  const sd = seq(
    int(o.eContent ? 3 : 1),
    set(algId(dOid)),
    o.eContent ? seq(oid(eType), ctx(0, [octets(o.eContent.der)])) : seq(oid(OID.data)),
    ctx(0, certs),
    set(signerInfo),
  );
  const root = seq(oid(OID.signedData), ctx(0, [sd]));
  return { der: der(root), signatureValue, signerInfo, root };
}

/** Add unsigned attributes (e.g. a signature time-stamp) to the first SignerInfo of a ContentInfo. */
export function addUnsignedAttribute(contentInfoDer: string, a: Asn1): string {
  const root = fromDer(contentInfoDer);
  const sd = kids(kids(root)[1])[0];
  const sis = kids(sd)[kids(sd).length - 1];
  const si = kids(sis)[0];
  const parts = kids(si);
  const last = parts[parts.length - 1];
  if (last.tagClass === A.Class.CONTEXT_SPECIFIC && last.type === 1) (last.value as Asn1[]).push(a);
  else parts.push(ctx(1, [a]));
  return der(root);
}

/* ------------------------------------------------------------------ SignedData parser */

export interface ParsedSignerInfo {
  serial: string;
  issuer?: Asn1;
  digestOid: string;
  signedAttrs?: Asn1;
  /** AlgorithmIdentifier of the signature */
  sigAlg?: Asn1;
  signature: string;
  unsignedAttrs: Asn1[];
}
export interface ParsedSignedData { certs: forge.pki.Certificate[]; signers: ParsedSignerInfo[]; eContentType: string; eContent?: string; crls: string[] }

export function parseSignedData(derBytes: string): ParsedSignedData {
  const root = fromDer(derBytes);
  const rp = kids(root);
  if (oidOf(rp[0]) !== OID.signedData) throw new Error('not a CMS SignedData');
  const sd = kids(rp[1])[0];
  const p = kids(sd);
  const enc = kids(p[2]);
  const eContentType = oidOf(enc[0]);
  let eContent: string | undefined;
  if (enc[1]) {
    const inner = kids(enc[1])[0];
    eContent = inner.constructed ? kids(inner).map((x) => x.value as string).join('') : (inner.value as string);
  }
  const certs: forge.pki.Certificate[] = [];
  const crls: string[] = [];
  let i = 3;
  for (; i < p.length - 1; i++) {
    if (p[i].tagClass === A.Class.CONTEXT_SPECIFIC && p[i].type === 0) {
      for (const c of kids(p[i])) { try { certs.push(readCertificate(c)); } catch { /* other certificate types */ } }
    } else if (p[i].tagClass === A.Class.CONTEXT_SPECIFIC && p[i].type === 1) {
      for (const c of kids(p[i])) crls.push(received(c));
    }
  }
  const signers: ParsedSignerInfo[] = kids(p[p.length - 1]).map((si) => {
    const s = kids(si);
    let k = 1;
    const sid = s[k++];
    let serial = '', issuer: Asn1 | undefined;
    if (sid.tagClass === U) { issuer = kids(sid)[0]; serial = forge.util.bytesToHex(kids(sid)[1].value as string); }
    const digestOid = oidOf(kids(s[k++])[0]);
    let signedAttrs: Asn1 | undefined;
    if (s[k].tagClass === A.Class.CONTEXT_SPECIFIC && s[k].type === 0) signedAttrs = s[k++];
    const sigAlg = s[k++];
    const signature = s[k++].value as string;
    const unsignedAttrs = s[k] && s[k].tagClass === A.Class.CONTEXT_SPECIFIC && s[k].type === 1 ? kids(s[k]) : [];
    return { serial, issuer, digestOid, signedAttrs, sigAlg, signature, unsignedAttrs };
  });
  return { certs, signers, eContentType, eContent, crls };
}

export function attrValues(attrs: Asn1[] | Asn1 | undefined, type: string): Asn1[] {
  const list = !attrs ? [] : Array.isArray(attrs) ? attrs : kids(attrs);
  for (const a of list) if (oidOf(kids(a)[0]) === type) return kids(kids(a)[1]);
  return [];
}

const stripZeros = (s: string) => s.replace(/^\x00+/, '');

/** Digest algorithms that no longer protect a signature (collisions are practical). */
export const WEAK_DIGESTS: Record<string, string> = { [OID.sha1]: 'SHA-1', '1.2.840.113549.2.5': 'MD5', '1.2.840.113549.2.2': 'MD2' };

/**
 * Strict RSASSA-PKCS1-v1_5 verification (RFC 8017 §8.2.2 by comparison): the signature block must be
 * exactly 00 01 FF…FF 00 DigestInfo(digestOid, digest) — nothing after the digest, no short padding,
 * no other DigestInfo encoding than the two in use (algorithm parameters NULL, or absent).
 * A lenient parse here lets a forged block with trailing bytes pass for keys with a small exponent.
 */
export function pkcs1v15Verify(pub: forge.pki.rsa.PublicKey, digestOid: string, digestValue: string, signature: string): boolean {
  const k = Math.ceil(pub.n.bitLength() / 8);
  if (signature.length !== k) return false;
  let em: string;
  try { em = (forge.pki.rsa as any).decrypt(signature, pub, true, false) as string; } catch { return false; }
  for (const withNull of [true, false]) {
    const t = der(seq(algId(digestOid, withNull), octets(digestValue)));
    if (k < t.length + 11) continue;
    if (em === '\x00\x01' + '\xff'.repeat(k - t.length - 3) + '\x00' + t) return true;
  }
  return false;
}

export interface SignerCheck {
  cert?: forge.pki.Certificate;
  digestMatches: boolean;
  signatureValid: boolean;
  /** why the signature could not be checked: then it is neither valid nor broken */
  uncheckable?: string;
  signingTime?: Date;
  problems: string[];
}

/**
 * The certificate the signer named inside the signature (ESS signing-certificate, v2 or v1). The signature alone
 * only proves the key: another certificate for the same key, in another name, would fit as well.
 */
function namesCertificate(signedAttrs: Asn1 | undefined): ((c: forge.pki.Certificate) => boolean) | undefined {
  for (const type of [OID.signingCertificateV2, OID.signingCertificate]) {
    const id = kids(kids(attrValues(signedAttrs, type)[0] ?? nul())[0] ?? nul())[0];
    const parts = id ? kids(id) : [], hash = parts.find((x) => x.tagClass === U && x.type === T.OCTETSTRING);
    const md = type === OID.signingCertificate ? OID.sha1 : parts[0]?.type === T.SEQUENCE && parts[0] !== hash && parts.indexOf(hash!) > 0 ? oidOf(kids(parts[0])[0]) : OID.sha256;
    if (typeof hash?.value === 'string' && Object.hasOwn(DIGESTS, md)) return (c) => digest(md, certDer(c)) === hash.value;
  }
  return undefined;
}

/** Verify one SignerInfo. `content` is the detached content, or the encapsulated content. */
export function verifySignerInfo(si: ParsedSignerInfo, certs: forge.pki.Certificate[], content: string | { digest: string }): SignerCheck {
  const problems: string[] = [];
  const fits = certs.filter((c) => stripZeros(forge.util.hexToBytes(c.serialNumber)) === stripZeros(forge.util.hexToBytes(si.serial)));
  const named = namesCertificate(si.signedAttrs), own = named && fits.find(named);
  const cert = own ?? fits[0] ?? (certs.length === 1 ? certs[0] : undefined);
  if (!Object.hasOwn(DIGESTS, si.digestOid)) {
    if (WEAK_DIGESTS[si.digestOid]) return { cert, digestMatches: false, signatureValid: false, problems: [`weak digest algorithm ${WEAK_DIGESTS[si.digestOid]}: the signature cannot be relied on`] };
    // nothing was compared: that must not read as a changed document
    return { cert, digestMatches: true, signatureValid: false, uncheckable: `its digest algorithm (${si.digestOid}) is not known to UstaPDF`, problems };
  }
  if (WEAK_DIGESTS[si.digestOid]) problems.push(`weak digest algorithm ${WEAK_DIGESTS[si.digestOid]}: a different document with the same digest can be made, so this signature does not prove the content`);
  const contentDigest = typeof content === 'string' ? digest(si.digestOid, content) : content.digest;
  let signed: { data?: string; digest?: string };
  let digestMatches = true;
  let signingTime: Date | undefined;
  if (si.signedAttrs) {
    const md = attrValues(si.signedAttrs, OID.messageDigest)[0]?.value as string | undefined;
    digestMatches = md === contentDigest;
    const t = attrValues(si.signedAttrs, OID.signingTime)[0];
    if (t) { try { signingTime = t.type === T.UTCTIME ? A.utcTimeToDate(t.value as string) : A.generalizedTimeToDate(t.value as string); } catch { /* ignore */ } }
    signed = { data: der(A.create(U, T.SET, true, kids(si.signedAttrs))) };
  } else signed = typeof content === 'string' ? { data: content } : { digest: contentDigest };
  const v: Verdict = cert ? checkSignature(cert, si.sigAlg, si.signature, { ...signed, digestOid: si.digestOid }) : { valid: false, uncheckable: 'the certificate of the signer is not in it' };
  if (v.problem) problems.push(v.problem);
  const exchanged = !!cert && !!named && !own && !named(cert);
  if (exchanged) problems.push('the certificate is not the one the signer named in the signature: it was exchanged');
  return { cert, digestMatches, signatureValid: v.valid && !exchanged, uncheckable: v.uncheckable, signingTime, problems };
}

/* ------------------------------------------------------------------ time-stamps (RFC 3161) */

export type HttpFn = (url: string, body?: Uint8Array, contentType?: string) => Promise<Uint8Array>;

/** "https://user:pw@host/x" → URL without credentials plus a basic Authorization header. */
export function splitCredentials(url: string): { url: string; auth?: string } {
  let u: URL;
  try { u = new URL(url); } catch { return { url }; }
  if (!u.username && !u.password) return { url };
  const user = decodeURIComponent(u.username), pw = decodeURIComponent(u.password);
  u.username = ''; u.password = '';
  const raw = new TextEncoder().encode(`${user}:${pw}`);
  let bin = '';
  for (const b of raw) bin += String.fromCharCode(b);
  return { url: u.toString(), auth: `Basic ${btoa(bin)}` };
}

export const defaultHttp: HttpFn = async (url, body, contentType) => {
  if (typeof fetch !== 'function') throw new PdfToolError('no network access in this host');
  if (!/^https?:\/\//i.test(url)) throw new PdfToolError(`only http(s) URLs are supported: ${url}`);
  const ctl = typeof AbortController === 'function' ? new AbortController() : undefined;
  const timer = ctl ? setTimeout(() => ctl.abort(), 20000) : undefined;
  // fetch refuses URLs with credentials: send them as HTTP basic auth instead, and never show them
  const { url: plain, auth } = splitCredentials(url);
  url = plain;
  try {
    const headers: Record<string, string> = {};
    if (contentType) headers['Content-Type'] = contentType;
    if (auth) headers.Authorization = auth;
    const res = await fetch(url, { method: body ? 'POST' : 'GET', body: body as any, headers, signal: ctl?.signal } as any);
    if (res.status === 401 || res.status === 403) throw new PdfToolError(`${url}: HTTP ${res.status} — the time-stamp server needs a login, or the user name / password is wrong`);
    if (!res.ok) throw new PdfToolError(`${url}: HTTP ${res.status}`);
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > 20 * 1024 * 1024) throw new PdfToolError(`${url}: response too large`);
    return buf;
  } catch (e: any) {
    if (e instanceof PdfToolError) throw e;
    throw new PdfToolError(`${url}: ${e?.name === 'AbortError' ? 'timed out' : e?.message ?? e}${typeof window !== 'undefined' ? ' (in the browser the server must allow cross-origin requests; the desktop app and the MCP server have no such limit)' : ''}`);
  } finally { if (timer) clearTimeout(timer); }
};

export interface TsaOptions { url: string; http?: HttpFn; policy?: string; username?: string; password?: string }

export interface TimeStampInfo { time: Date; tsa?: string; serial: string; policy: string; imprintMatches: boolean; signatureValid: boolean; /** why its signature could not be checked */ uncheckable?: string; /** kind of key of the authority */ key?: string; /** certificate the token was checked with */ cert?: forge.pki.Certificate; problems: string[] }

/** Request a time-stamp token for the given data hash (SHA-256). Returns the token (ContentInfo DER). */
export async function requestTimestamp(hash: string, o: TsaOptions): Promise<string> {
  const nonce = forge.random.getBytesSync(8).replace(/^./, (c) => String.fromCharCode(c.charCodeAt(0) & 0x7f | 0x01));
  const req = seq(int(1), seq(algId(OID.sha256), octets(hash)), ...(o.policy ? [oid(o.policy)] : []), intBytes(nonce), bool(true));
  let url = o.url;
  if (o.username) {
    // credentials go in the URL only for servers that use basic auth this way
    const u = new URL(url);
    u.username = o.username; u.password = o.password ?? '';
    url = u.toString();
  }
  const resp = latin1(await (o.http ?? defaultHttp)(url, fromLatin1(der(req)), 'application/timestamp-query'));
  let root: Asn1;
  try { root = fromDer(resp); } catch { throw new PdfToolError(`the time-stamp server did not return a time-stamp response (${o.url})`, { why: 'the address is not an RFC 3161 time-stamp service, or it needs a login', next: 'check tsaUrl (or leave it out for the default server); for a server with a login give tsaUsername / tsaPassword' }); }
  const status = kids(root)[0];
  const code = A.derToInteger(kids(status)[0].value as string);
  if (code !== 0 && code !== 1) {
    const text = kids(status)[1] ? kids(kids(status)[1]).map((x) => x.value).join(' ') : '';
    throw new PdfToolError(`the time-stamp server refused the request (status ${code}${text ? `: ${text}` : ''})`, { next: 'try again later or another tsaUrl; to sign now, call sign_pdf without timestamp and add timestamp_pdf later' });
  }
  const token = kids(root)[1];
  if (!token) throw new PdfToolError('the time-stamp response has no token');
  const tokenDer = der(token);
  const info = checkTimestamp(tokenDer, { hash });
  if (!info.imprintMatches) throw new PdfToolError('the time-stamp token does not match the request');
  const n = kids(fromDer(parseSignedData(tokenDer).eContent ?? '')).find((x, i) => i > 4 && x.tagClass === U && x.type === T.INTEGER);
  if (n && stripZeros(n.value as string) !== stripZeros(nonce)) throw new PdfToolError('the time-stamp response nonce does not match');
  return tokenDer;
}

/** Digest algorithm of a time-stamp token's message imprint (to hash the covered data before checkTimestamp). */
export function timestampImprintOid(tokenDer: string): string {
  const sd = parseSignedData(tokenDer);
  if (sd.eContentType !== OID.tstInfo || !sd.eContent) throw new PdfToolError('not a time-stamp token');
  return oidOf(kids(kids(kids(fromDer(sd.eContent))[2])[0])[0]);
}

/** Inspect and verify a time-stamp token against the hash it should cover. */
export function checkTimestamp(tokenDer: string, data: { hash?: string; content?: string }): TimeStampInfo {
  const problems: string[] = [];
  const sd = parseSignedData(tokenDer);
  if (sd.eContentType !== OID.tstInfo || !sd.eContent) throw new PdfToolError('not a time-stamp token');
  const tst = kids(fromDer(sd.eContent));
  // TSTInfo: version, policy, messageImprint, serialNumber, genTime, [accuracy], [ordering], [nonce], [tsa [0]], ...
  const policy = oidOf(tst[1]);
  const mi = kids(tst[2]);
  const miOid = oidOf(kids(mi[0])[0]);
  const imprint = mi[1].value as string;
  const serial = forge.util.bytesToHex(tst[3].value as string);
  const time = A.generalizedTimeToDate(tst[4].value as string);
  let tsa: string | undefined;
  const expected = data.hash ?? (data.content !== undefined && DIGESTS[miOid] ? digest(miOid, data.content) : '');
  const imprintMatches = expected === imprint;
  if (!imprintMatches) problems.push('the time-stamp does not cover this data');
  if (WEAK_DIGESTS[miOid]) problems.push(`weak digest algorithm ${WEAK_DIGESTS[miOid]} in the time-stamp`);
  const v = sd.signers[0] ? verifySignerInfo(sd.signers[0], sd.certs, sd.eContent) : undefined;
  if (!v) problems.push('the time-stamp has no signer');
  else {
    problems.push(...v.problems);
    if (!v.digestMatches) problems.push('the time-stamp content was modified');
    if (v.uncheckable) problems.push(`the time-stamp could not be checked: ${v.uncheckable}`);
    else if (!v.signatureValid) problems.push('the time-stamp signature is invalid');
    if (v.cert) tsa = tsa ?? cnOf(v.cert);
  }
  return { time, tsa, serial, policy, imprintMatches, signatureValid: !!v && v.signatureValid && v.digestMatches, ...(v?.cert ? { key: keyInfo(v.cert).name, cert: v.cert } : {}), ...(v?.uncheckable && v.digestMatches && imprintMatches ? { uncheckable: v.uncheckable } : {}), problems };
}

/* ------------------------------------------------------------------ revocation data (OCSP / CRL) */

function extensionUris(cert: forge.pki.Certificate, extId: string, method?: string): string[] {
  const ext = (cert as any).extensions?.find((e: any) => e.id === extId);
  if (!ext?.value) return [];
  const out: string[] = [];
  const walk = (a: Asn1, inMethod: boolean) => {
    if (a.tagClass === A.Class.CONTEXT_SPECIFIC && a.type === 6 && !a.constructed) { if (inMethod) out.push(String(a.value)); return; }
    const k = kids(a);
    if (method && a.type === T.SEQUENCE && a.tagClass === U && k.length === 2 && k[0].type === T.OID) { walk(k[1], oidOf(k[0]) === method); return; }
    for (const c of k) walk(c, inMethod);
  };
  try { walk(fromDer(ext.value), !method); } catch { /* malformed */ }
  return out.filter((u) => /^https?:\/\//i.test(u));
}

export const ocspUrls = (c: forge.pki.Certificate) => extensionUris(c, OID.aia, OID.ocsp);
export const caIssuerUrls = (c: forge.pki.Certificate) => extensionUris(c, OID.aia, OID.caIssuers);
export const crlUrls = (c: forge.pki.Certificate) => extensionUris(c, OID.crlDp);

/** Text from a file for a report: no line breaks or direction marks that would make it look like lines of the report. */
export const oneLine = (s: string) => s.replace(/[\x00-\x1f\x7f-\x9f\u200e\u200f\u2028-\u202e\u2066-\u2069]+/g, ' ').trim();
const cnOf = (c: forge.pki.Certificate) => { const v = String(c.subject.getField('CN')?.value ?? 'certificate'); try { return oneLine(forge.util.decodeUtf8(v)); } catch { return oneLine(v); } };

/**
 * Same distinguished name: equal attribute types and values. forge's isIssuer compares DER hashes
 * when it has them, which fails when the same name is written with another string type.
 */
export function sameName(a: forge.pki.Certificate['subject'], b: forge.pki.Certificate['subject']): boolean {
  if (a.hash && b.hash && a.hash === b.hash) return true;
  if (a.attributes.length !== b.attributes.length) return false;
  const norm = (v: unknown) => String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  return a.attributes.every((x, i) => x.type === b.attributes[i].type && norm(x.value) === norm(b.attributes[i].value));
}

/** `issuer` issued `child`: names match and the signature verifies. */
export function issuedBy(child: forge.pki.Certificate, issuer: forge.pki.Certificate): boolean {
  try { return sameName(child.issuer, issuer.subject) && signedBy(child, issuer); } catch { return false; }
}

/** Extended key usage OIDs of a certificate ([] when the extension is absent). */
export function extKeyUsages(c: forge.pki.Certificate): string[] {
  const ext = ((c as any).extensions ?? []).find((e: any) => e.id === '2.5.29.37');
  if (!ext?.value) return [];
  try { return kids(fromDer(ext.value)).map((x) => oidOf(x)).filter(Boolean); } catch { return []; }
}
export const EKU = { timeStamping: '1.3.6.1.5.5.7.3.8', ocspSigning: '1.3.6.1.5.5.7.3.9' };

/**
 * Why `issuer` may not issue certificates, or undefined when it may. `below`: how many CA
 * certificates sit between it and the end-entity certificate (for pathLenConstraint).
 * `anchor`: a certificate from the trust list — one without basicConstraints (old X.509 v1 roots)
 * is taken as it is; an explicit "not a CA" is still honoured.
 */
export function caProblem(issuer: forge.pki.Certificate, below: number, anchor = false): string | undefined {
  const exts = ((issuer as any).extensions ?? []) as any[];
  const bc = exts.find((e) => e.id === '2.5.29.19' || e.name === 'basicConstraints');
  const ku = exts.find((e) => e.id === '2.5.29.15' || e.name === 'keyUsage');
  if (!bc) { if (!anchor) return 'is not a certificate authority (no basicConstraints)'; } else {
    if (bc.cA !== true) return 'is not a certificate authority (basicConstraints cA is not set)';
    if (typeof bc.pathLenConstraint === 'number' && below > bc.pathLenConstraint) return `may have at most ${bc.pathLenConstraint} certificate authority(ies) below it (pathLenConstraint), the chain has ${below}`;
  }
  if (ku && ku.keyCertSign !== true) return 'is not allowed to sign certificates (keyUsage has no keyCertSign)';
  return undefined;
}

export function isSelfSigned(c: forge.pki.Certificate): boolean {
  return issuedBy(c, c);
}

export function findIssuer(c: forge.pki.Certificate, pool: forge.pki.Certificate[]): forge.pki.Certificate | undefined {
  return pool.find((p) => p !== c && issuedBy(c, p));
}

/** Download an issuer certificate from the AIA caIssuers URL. */
export async function fetchIssuer(c: forge.pki.Certificate, http: HttpFn): Promise<forge.pki.Certificate | undefined> {
  for (const url of caIssuerUrls(c)) {
    try {
      const b = latin1(await http(url));
      const derStr = b.startsWith('-----') ? forge.pem.decode(b)[0].body : b;
      try { return certFromDer(derStr); } catch {
        const sd = parseSignedData(derStr.startsWith('\x30') ? derStr : '');
        const iss = findIssuer(c, sd.certs);
        if (iss) return iss;
      }
    } catch { /* try the next URL */ }
  }
  return undefined;
}

export function ocspRequest(cert: forge.pki.Certificate, issuer: forge.pki.Certificate): string {
  const nameHash = digest(OID.sha1, received(issuerAsn1(cert)));
  const keyHash = digest(OID.sha1, keyBits(issuer));
  const certId = seq(algId(OID.sha1), octets(nameHash), octets(keyHash), intBytes(forge.util.hexToBytes(cert.serialNumber)));
  return der(seq(seq(seq(seq(certId)))));
}

export interface OcspResult { der: string; status: 'good' | 'revoked' | 'unknown'; producedAt?: Date; certs: forge.pki.Certificate[] }

export function parseOcspResponse(derStr: string): OcspResult {
  const root = kids(fromDer(derStr));
  const respStatus = A.derToInteger(root[0].value as string);
  if (respStatus !== 0) throw new PdfToolError(`OCSP responder answered with status ${respStatus}`);
  const rb = kids(kids(root[1])[0]);
  if (oidOf(rb[0]) !== OID.ocspBasic) throw new PdfToolError('unsupported OCSP response type');
  const basic = kids(fromDer(rb[1].value as string));
  const tbs = kids(basic[0]);
  let k = 0;
  if (tbs[k].tagClass === A.Class.CONTEXT_SPECIFIC && tbs[k].type === 0) k++; // version
  k++; // responderID
  const producedAt = A.generalizedTimeToDate(tbs[k++].value as string);
  const single = kids(kids(tbs[k])[0]);
  const cs = single[1];
  const status = cs.type === 0 ? 'good' : cs.type === 1 ? 'revoked' : 'unknown';
  const certs: forge.pki.Certificate[] = [];
  const certsNode = basic.find((x, i) => i >= 3 && x.tagClass === A.Class.CONTEXT_SPECIFIC && x.type === 0);
  if (certsNode) for (const c of kids(kids(certsNode)[0])) { try { certs.push(readCertificate(c)); } catch { /* skip */ } }
  return { der: derStr, status, producedAt, certs };
}

export async function fetchOcsp(cert: forge.pki.Certificate, issuer: forge.pki.Certificate, http: HttpFn): Promise<OcspResult | undefined> {
  for (const url of ocspUrls(cert)) {
    try { return parseOcspResponse(latin1(await http(url, fromLatin1(ocspRequest(cert, issuer)), 'application/ocsp-request'))); } catch { /* next */ }
  }
  return undefined;
}

/** A DER certificate revocation list: SEQUENCE { tbsCertList SEQUENCE, signatureAlgorithm SEQUENCE, signature BIT STRING }. */
function isCrl(der: string): boolean {
  try {
    const k = kids(fromDer(der));
    return k.length === 3 && k[0].type === T.SEQUENCE && k[1].type === T.SEQUENCE && k[2].type === T.BITSTRING && k.every((x) => x.tagClass === U);
  } catch { return false; }
}

export async function fetchCrl(cert: forge.pki.Certificate, http: HttpFn): Promise<string | undefined> {
  for (const url of crlUrls(cert)) {
    try {
      const b = latin1(await http(url));
      const crl = b.startsWith('-----') ? forge.pem.decode(b)[0].body : b;
      // only a revocation list goes into the document: the address comes from a certificate anyone can make,
      // and whatever a server answers there must not be carried out inside the file
      if (isCrl(crl)) return crl;
    } catch { /* next */ }
  }
  return undefined;
}

export interface RevocationBundle { certs: forge.pki.Certificate[]; ocsps: string[]; crls: string[]; notes: string[] }

/** Build the chain of `cert` and fetch revocation data for every non-root certificate in it. */
export async function collectValidationData(cert: forge.pki.Certificate, pool: forge.pki.Certificate[], http: HttpFn, notes: string[] = []): Promise<RevocationBundle> {
  const chain: forge.pki.Certificate[] = [cert];
  const out: RevocationBundle = { certs: [], ocsps: [], crls: [], notes };
  let cur = cert;
  for (let depth = 0; depth < 8 && !isSelfSigned(cur); depth++) {
    let iss = findIssuer(cur, pool);
    if (!iss) { iss = await fetchIssuer(cur, http); if (iss) pool.push(iss); }
    if (!iss) { notes.push(`issuer of ${cnOf(cur)} not found`); break; }
    chain.push(iss);
    cur = iss;
  }
  out.certs.push(...chain);
  for (let i = 0; i < chain.length - 1; i++) {
    const c = chain[i], iss = chain[i + 1];
    const cn = cnOf(c);
    const o = iss ? await fetchOcsp(c, iss, http) : undefined;
    if (o) {
      out.ocsps.push(o.der);
      out.certs.push(...o.certs);
      if (o.status !== 'good') notes.push(`${cn}: OCSP status ${o.status}`);
      continue;
    }
    const crl = await fetchCrl(c, http);
    if (crl) out.crls.push(crl);
    else notes.push(`${cn}: no revocation information available (no OCSP/CRL address or the server did not answer)`);
  }
  if (chain.length === 1 && isSelfSigned(cert)) notes.push(`${cnOf(cert)} is self-signed: there is no revocation information to add`);
  return out;
}
