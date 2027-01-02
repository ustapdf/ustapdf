/*
 * Certificates and signature checks for every kind of key.
 *
 * node-forge knows RSA only and refuses a certificate with another key, although everything else in it
 * (names, dates, extensions) can be read. Certificates issued today are mostly not RSA: Kamu SM puts
 * P-384 keys into e-imza certificates since May 2025. Here a certificate is read whatever its key is,
 * the bytes it came with are kept, and one function checks a signature with whatever key made it. What
 * cannot be checked is reported as that, never as a broken signature.
 */
import forge from 'node-forge';
import { p256, p384, p521 } from '@noble/curves/nist.js';
import { brainpoolP256r1, brainpoolP384r1, brainpoolP512r1 } from '@noble/curves/misc.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { ml_dsa44, ml_dsa65, ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import {
  slh_dsa_sha2_128f, slh_dsa_sha2_128s, slh_dsa_sha2_192f, slh_dsa_sha2_192s, slh_dsa_sha2_256f, slh_dsa_sha2_256s,
  slh_dsa_shake_128f, slh_dsa_shake_128s, slh_dsa_shake_192f, slh_dsa_shake_192s, slh_dsa_shake_256f, slh_dsa_shake_256s,
} from '@noble/post-quantum/slh-dsa.js';
import * as cms from './pades.js';

type Asn1 = forge.asn1.Asn1;
type Certificate = forge.pki.Certificate;
const A = forge.asn1;
const kids = (a: Asn1 | undefined) => (a && Array.isArray(a.value) ? (a.value as Asn1[]) : []);
const oidOf = (a: Asn1 | undefined) => (a && a.type === A.Type.OID && a.tagClass === A.Class.UNIVERSAL ? A.derToOid(a.value as string) : '');

/* ------------------------------------------------------------------ keys */

interface Curve { name: string; bits: number; size: number; digestOid: string; ec: typeof p256 }
const SHA256 = '2.16.840.1.101.3.4.2.1', SHA384 = '2.16.840.1.101.3.4.2.2', SHA512 = '2.16.840.1.101.3.4.2.3', SHA1 = '1.3.14.3.2.26';
const CURVES: Record<string, Curve> = {
  '1.2.840.10045.3.1.7': { name: 'P-256', bits: 256, size: 32, digestOid: SHA256, ec: p256 },
  '1.3.132.0.34': { name: 'P-384', bits: 384, size: 48, digestOid: SHA384, ec: p384 },
  '1.3.132.0.35': { name: 'P-521', bits: 521, size: 66, digestOid: SHA512, ec: p521 },
  '1.3.36.3.3.2.8.1.1.7': { name: 'brainpoolP256r1', bits: 256, size: 32, digestOid: SHA256, ec: brainpoolP256r1 },
  '1.3.36.3.3.2.8.1.1.11': { name: 'brainpoolP384r1', bits: 384, size: 48, digestOid: SHA384, ec: brainpoolP384r1 },
  '1.3.36.3.3.2.8.1.1.13': { name: 'brainpoolP512r1', bits: 512, size: 64, digestOid: SHA512, ec: brainpoolP512r1 },
};
const RSA_KEY = '1.2.840.113549.1.1.1', RSA_PSS = '1.2.840.113549.1.1.10', EC_KEY = '1.2.840.10045.2.1', ED25519 = '1.3.101.112';

/** Post-quantum signatures: FIPS 204 and 205, the pure variants only. RFC 9882 and 9814 allow no pre-hashed ones in CMS. */
interface PostQuantum { name: string; verify(signature: Uint8Array, data: Uint8Array, key: Uint8Array): boolean }
const NIST_SIG = '2.16.840.1.101.3.4.3.';
const POST_QUANTUM: Record<string, PostQuantum> = Object.fromEntries(([
  [17, 'ML-DSA-44', ml_dsa44], [18, 'ML-DSA-65', ml_dsa65], [19, 'ML-DSA-87', ml_dsa87],
  [20, 'SLH-DSA-SHA2-128s', slh_dsa_sha2_128s], [21, 'SLH-DSA-SHA2-128f', slh_dsa_sha2_128f], [22, 'SLH-DSA-SHA2-192s', slh_dsa_sha2_192s],
  [23, 'SLH-DSA-SHA2-192f', slh_dsa_sha2_192f], [24, 'SLH-DSA-SHA2-256s', slh_dsa_sha2_256s], [25, 'SLH-DSA-SHA2-256f', slh_dsa_sha2_256f],
  [26, 'SLH-DSA-SHAKE-128s', slh_dsa_shake_128s], [27, 'SLH-DSA-SHAKE-128f', slh_dsa_shake_128f], [28, 'SLH-DSA-SHAKE-192s', slh_dsa_shake_192s],
  [29, 'SLH-DSA-SHAKE-192f', slh_dsa_shake_192f], [30, 'SLH-DSA-SHAKE-256s', slh_dsa_shake_256s], [31, 'SLH-DSA-SHAKE-256f', slh_dsa_shake_256f],
] as [number, string, { verify: PostQuantum['verify'] }][]).map(([n, name, alg]) => [`${NIST_SIG}${n}`, { name, verify: (s, d, k) => alg.verify(s, d, k) } satisfies PostQuantum]));

/** Known by name only: composites (RFC 10073), whose use in CMS is not settled, and the pre-hashed variants. */
function uncheckedName(oid: string): string | undefined {
  const comp = /^1\.3\.6\.1\.5\.5\.7\.6\.(\d+)$/.exec(oid);
  if (comp && Number(comp[1]) >= 37 && Number(comp[1]) <= 54) return 'composite ML-DSA';
  const n = oid.startsWith(NIST_SIG) ? Number(oid.slice(NIST_SIG.length)) : 0;
  return n >= 32 && n <= 34 ? 'HashML-DSA' : n >= 35 && n <= 46 ? 'HashSLH-DSA' : undefined;
}

export interface KeyInfo {
  kind: 'rsa' | 'ec' | 'ed25519' | 'post-quantum' | 'other';
  /** "RSA 2048", "ECDSA P-384", "ML-DSA-65"… */
  name: string;
  bits?: number;
  /** UstaPDF can check signatures made with this key */
  supported: boolean;
}
interface Key extends KeyInfo { bytes: Uint8Array; curve?: Curve; rsa?: forge.pki.rsa.PublicKey; pq?: PostQuantum & { oid: string } }

/** What the certificate was read from. A certificate made here (create_certificate) has none. */
const source = new WeakMap<Certificate, Asn1>();
const keys = new WeakMap<Certificate, Key>();

/** The certificate as ASN.1, exactly as it was received. */
export const asn1Of = (c: Certificate): Asn1 => source.get(c) ?? forge.pki.certificateToAsn1(c);
export const derOf = (c: Certificate): string => cms.received(asn1Of(c));

/** The parts of tbsCertificate: [version], serial, signature, issuer, validity, subject, key. */
function tbsParts(c: Certificate): Asn1[] {
  const parts = kids(kids(asn1Of(c))[0]);
  return parts[0]?.tagClass === A.Class.CONTEXT_SPECIFIC ? parts.slice(1) : parts;
}
export const serialAsn1 = (c: Certificate) => tbsParts(c)[0];
export const issuerAsn1 = (c: Certificate) => tbsParts(c)[2];
export const subjectAsn1 = (c: Certificate) => tbsParts(c)[4];

/** The key bits of a certificate (what an OCSP CertID hashes), without the count of unused bits. */
export const keyBits = (c: Certificate): string => bitString(kids(tbsParts(c)[5])[1]);
export function bitString(a: Asn1 | undefined): string {
  if (!a) return '';
  // forge may have read the content as nested ASN.1: then the bytes are taken from the received element
  if (typeof a.value === 'string') return a.value.slice(1);
  const whole = cms.received(a);
  let at = 2;
  const len = whole.charCodeAt(1);
  if (len & 0x80) at += len & 0x7f;
  return whole.slice(at + 1);
}

export function keyOf(c: Certificate): Key {
  const known = keys.get(c);
  if (known) return known;
  const spki = tbsParts(c)[5];
  const alg = kids(kids(spki)[0]);
  const id = oidOf(alg[0]);
  const bytes = cms.fromLatin1(keyBits(c));
  let key: Key;
  if (id === RSA_KEY) {
    const rsa = c.publicKey as forge.pki.rsa.PublicKey;
    const bits = rsa?.n?.bitLength();
    key = { kind: 'rsa', name: `RSA ${bits ?? '?'}`, bits, supported: !!bits, bytes, rsa };
  } else if (id === EC_KEY) {
    const curve = Object.hasOwn(CURVES, oidOf(alg[1])) ? CURVES[oidOf(alg[1])] : undefined;
    key = curve ? { kind: 'ec', name: `ECDSA ${curve.name}`, bits: curve.bits, supported: true, bytes, curve } : { kind: 'ec', name: 'ECDSA on an unknown curve', supported: false, bytes };
  } else if (id === ED25519) key = { kind: 'ed25519', name: 'Ed25519', bits: 256, supported: true, bytes };
  else {
    const pq = Object.hasOwn(POST_QUANTUM, id) ? POST_QUANTUM[id] : undefined, name = pq?.name ?? uncheckedName(id);
    key = { kind: name ? 'post-quantum' : 'other', name: name ?? `an unknown key type (${id || 'none'})`, supported: !!pq, bytes, ...(pq ? { pq: { ...pq, oid: id } } : {}) };
  }
  keys.set(c, key);
  return key;
}
export const keyInfo = (c: Certificate): KeyInfo => { const { kind, name, bits, supported } = keyOf(c); return { kind, name, bits, supported }; };

/* ------------------------------------------------------------------ reading a certificate */

/** A well-formed RSA key that stands in for another kind while forge reads the rest; it is never used. */
let standIn: Asn1 | undefined;

/** Read a certificate with any kind of key. Throws when it is not an X.509 certificate. */
export function readCertificate(a: Asn1): Certificate {
  const parts = kids(a), tbs = kids(parts[0]);
  const at = tbs[0]?.tagClass === A.Class.CONTEXT_SPECIFIC ? 6 : 5;
  const id = oidOf(kids(kids(tbs[at])[0])[0]);
  let cert: Certificate;
  if (id === RSA_KEY) cert = forge.pki.certificateFromAsn1(a);
  else {
    if (!id) throw new Error('not an X.509 certificate');
    standIn ??= forge.pki.publicKeyToAsn1(forge.pki.setRsaPublicKey(new forge.jsbn.BigInteger('ff'.repeat(128), 16), new forge.jsbn.BigInteger('3', 16)));
    const swapped = tbs.map((x, i) => (i === at ? standIn! : x));
    const plain = (tag: number, value: Asn1[]) => A.create(A.Class.UNIVERSAL, tag, true, value);
    cert = forge.pki.certificateFromAsn1(plain(A.Type.SEQUENCE, [plain(A.Type.SEQUENCE, swapped), ...parts.slice(1)]));
    // no RSA code may take the stand-in for the key of this certificate
    cert.publicKey = {} as any;
    (cert as any).tbsCertificate = parts[0];
  }
  source.set(cert, a);
  return cert;
}

/* ------------------------------------------------------------------ checking a signature */

/** The three numbers from `first` on name a signature with SHA3-256, -384 and -512. */
function sha3Names(first: number): Record<string, string> { return Object.fromEntries([8, 9, 10].map((md, i) => [`${NIST_SIG}${first + i}`, `2.16.840.1.101.3.4.2.${md}`])); }
/** xxxWithRSAEncryption and ecdsa-with-xxx → digest */
const RSA_MD: Record<string, string> = { '1.2.840.113549.1.1.5': SHA1, '1.2.840.113549.1.1.11': SHA256, '1.2.840.113549.1.1.12': SHA384, '1.2.840.113549.1.1.13': SHA512, ...sha3Names(14) };
const EC_MD: Record<string, string> = { '1.2.840.10045.4.1': SHA1, '1.2.840.10045.4.3.2': SHA256, '1.2.840.10045.4.3.3': SHA384, '1.2.840.10045.4.3.4': SHA512, ...sha3Names(10) };
export const EC_SIGNATURE: Record<string, string> = { [SHA256]: '1.2.840.10045.4.3.2', [SHA384]: '1.2.840.10045.4.3.3', [SHA512]: '1.2.840.10045.4.3.4' };

/** `uncheckable`: why nothing can be said about the signature. It is then neither valid nor broken. */
export interface Verdict { valid: boolean; uncheckable?: string; problem?: string }
const cannot = (why: string): Verdict => ({ valid: false, uncheckable: why });

/** RSASSA-PSS with the hash, mask hash and salt length its parameters name (RFC 4055). */
function pss(pub: forge.pki.rsa.PublicKey, params: Asn1 | undefined, hash: (oid: string) => string, signature: string, expect?: string): Verdict {
  let md = SHA1, mask = SHA1, salt = 20;
  for (const p of kids(params)) {
    if (p.tagClass !== A.Class.CONTEXT_SPECIFIC) continue;
    const v = kids(p)[0];
    if (p.type === 0) md = oidOf(kids(v)[0]);
    else if (p.type === 1) { if (oidOf(kids(v)[0]) !== '1.2.840.113549.1.1.8') return cannot('it uses an unknown mask function'); mask = oidOf(kids(kids(v)[1])[0]); }
    else if (p.type === 2) salt = A.derToInteger(v.value as string);
  }
  if (!Object.hasOwn(cms.DIGESTS, md) || !Object.hasOwn(cms.DIGESTS, mask)) return cannot('it uses a digest algorithm UstaPDF does not know');
  if (expect && expect !== md) return { valid: false, problem: 'the signature names two different digest algorithms' };
  if (!(salt >= 0 && salt <= 512)) return { valid: false };
  try {
    return { valid: pub.verify(hash(md), signature, forge.pss.create({ md: cms.DIGESTS[md](), mgf: forge.mgf.mgf1.create(cms.DIGESTS[mask]()), saltLength: salt }) as any) };
  } catch { return { valid: false }; }
}

/**
 * Check `signature` with the key of `cert`. `alg` is the AlgorithmIdentifier that came with it. The
 * signed bytes are given whole (`data`), or as their digest only (`digest`, made with `digestOid`).
 * `digestOid` is also what a SignerInfo names beside `alg`: the two must agree.
 */
export function checkSignature(cert: Certificate, alg: Asn1 | undefined, signature: string, signed: { data?: string; digest?: string; digestOid?: string }): Verdict {
  const key = keyOf(cert), id = oidOf(kids(alg)[0]);
  if (!key.supported) return cannot(`it is made with ${key.name}, which UstaPDF cannot check yet`);
  const hash = (md: string) => (signed.data !== undefined ? cms.digest(md, signed.data) : signed.digest!);
  if (key.kind === 'rsa') {
    if (id === RSA_PSS) return pss(key.rsa!, kids(alg)[1], hash, signature, signed.digestOid);
    // a SignerInfo may name plain rsaEncryption; the digest is then the one it names itself
    const md = signed.digestOid && (id === RSA_KEY || Object.hasOwn(RSA_MD, id)) ? signed.digestOid : Object.hasOwn(RSA_MD, id) ? RSA_MD[id] : undefined;
    if (!md) return cannot(`its algorithm (${id || 'none'}) is not one UstaPDF can check with an RSA key`);
    try { return { valid: cms.pkcs1v15Verify(key.rsa!, md, hash(md), signature) }; } catch { return { valid: false }; }
  }
  if (key.kind === 'ec') {
    // some signers name the key type here instead of ecdsa-with-SHA…
    const md = Object.hasOwn(EC_MD, id) ? EC_MD[id] : id === EC_KEY ? signed.digestOid : undefined;
    if (!md || !Object.hasOwn(cms.DIGESTS, md)) return cannot(`its algorithm (${id || 'none'}) is not one UstaPDF can check with an elliptic curve key`);
    if (signed.digestOid && signed.digestOid !== md) return { valid: false, problem: 'the signature names two different digest algorithms' };
    try {
      // low-S is a rule of blockchains, not of X.509 or CMS; the digest is already made
      return { valid: key.curve!.ec.verify(cms.fromLatin1(signature), cms.fromLatin1(hash(md)), key.bytes, { prehash: false, lowS: false, format: 'der' }) };
    } catch { return { valid: false }; }
  }
  if (key.pq) {
    // one name stands for the key and the signature; it signs the data itself, with an empty context
    if (id !== key.pq.oid) return cannot(`its algorithm (${id || 'none'}) does not belong to an ${key.name} key`);
    if (signed.data === undefined) return cannot(`an ${key.name} signature without signed attributes cannot be checked here`);
    try { return { valid: key.pq.verify(cms.fromLatin1(signature), cms.fromLatin1(signed.data), key.bytes) }; } catch { return { valid: false }; }
  }
  // Ed25519 signs the data itself, not a digest of it
  if (id !== ED25519) return cannot(`its algorithm (${id || 'none'}) does not belong to an Ed25519 key`);
  if (signed.data === undefined) return cannot('an Ed25519 signature without signed attributes cannot be checked here');
  try { return { valid: ed25519.verify(cms.fromLatin1(signature), cms.fromLatin1(signed.data), key.bytes, { zip215: false }) }; } catch { return { valid: false }; }
}

/** The digest the authority signed this certificate with (its OID); undefined when the method has none of its own. */
export function certificateDigest(c: Certificate): string | undefined {
  const alg = kids(asn1Of(c))[1], id = oidOf(kids(alg)[0]);
  if (id === RSA_PSS) { const p = kids(kids(alg)[1]).find((x) => x.tagClass === A.Class.CONTEXT_SPECIFIC && x.type === 0); return p ? oidOf(kids(kids(p)[0])[0]) : SHA1; }
  const old: Record<string, string> = { '1.2.840.113549.1.1.2': '1.2.840.113549.2.2', '1.2.840.113549.1.1.4': '1.2.840.113549.2.5', '1.3.14.3.2.29': SHA1 };
  return [old, RSA_MD, EC_MD].find((t) => Object.hasOwn(t, id))?.[id];
}

/** What was already checked: a chain asks for the same pairs again and again, and a curve takes milliseconds. */
const checked = new WeakMap<Certificate, { by: WeakMap<Certificate, boolean>; failed: number }>();
/** A file can carry thousands of certificates that share the issuer's name; real ones have a few (renewals, cross-signing). */
const MAX_WRONG_ISSUERS = 24;

/** The signature on `child` was made with the key of `issuer`. Names are not compared here. */
export function signedBy(child: Certificate, issuer: Certificate): boolean {
  let known = checked.get(child);
  if (!known) checked.set(child, known = { by: new WeakMap(), failed: 0 });
  const seen = known.by.get(issuer);
  if (seen !== undefined) return seen;
  if (known.failed >= MAX_WRONG_ISSUERS) return false;
  let ok = false;
  if (keyOf(issuer).kind === 'rsa') { try { ok = issuer.verify(child); } catch { ok = false; } } else {
    const parts = kids(asn1Of(child));
    const inner = tbsParts(child)[1];
    // RFC 5280 4.1.1.2: both places must name the same algorithm; only the inner one is signed
    ok = cms.received(inner) === cms.received(parts[1]) && checkSignature(issuer, parts[1], bitString(parts[2]), { data: cms.received(parts[0]) }).valid;
  }
  known.by.set(issuer, ok);
  if (!ok) known.failed++;
  return ok;
}

/* ------------------------------------------------------------------ signing */

/** The digest a key signs with: the one of its own strength for a curve, SHA-256 for RSA. */
export function signingDigest(cert: Certificate): string {
  const k = keyOf(cert);
  return k.kind === 'ec' && k.curve ? k.curve.digestOid : SHA256;
}

/** An ECDSA signature as CMS writes it (DER). Cards and Windows give the two numbers side by side. */
export function ecSignatureDer(cert: Certificate, signature: Uint8Array, digest: Uint8Array): Uint8Array {
  const { curve, bytes } = keyOf(cert);
  if (!curve) return signature;
  const fits = (s: Uint8Array) => { try { return curve.ec.verify(s, digest, bytes, { prehash: false, lowS: false, format: 'der' }); } catch { return false; } };
  if (fits(signature)) return signature;
  if (signature.length === 2 * curve.size) {
    const num = (b: Uint8Array) => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; const s = cms.latin1(b.subarray(i)); return s.charCodeAt(0) & 0x80 ? '\x00' + s : s; };
    const d = cms.fromLatin1(cms.der(cms.seq(cms.intBytes(num(signature.subarray(0, curve.size))), cms.intBytes(num(signature.subarray(curve.size))))));
    if (fits(d)) return d;
  }
  return signature;
}

/** A private key on a curve, as a .p12 file holds it (PKCS#8 with the SEC 1 key inside). */
export interface EcPrivateKey { curve: Curve; secret: Uint8Array }
export function readEcPrivateKey(pkcs8: Asn1): EcPrivateKey | undefined {
  try {
    const [, alg, body] = kids(pkcs8);
    const id = oidOf(kids(alg)[1]);
    if (oidOf(kids(alg)[0]) !== EC_KEY || !Object.hasOwn(CURVES, id)) return undefined;
    const curve = CURVES[id];
    const sec1 = kids(cms.fromDer(typeof body.value === 'string' ? body.value : cms.der(kids(body)[0])));
    const raw = cms.fromLatin1(sec1[1].value as string);
    const secret = new Uint8Array(curve.size);
    if (raw.length > curve.size) return undefined;
    secret.set(raw, curve.size - raw.length);
    return { curve, secret };
  } catch { return undefined; }
}
export const ecPublicMatches = (key: EcPrivateKey, cert: Certificate): boolean => {
  const k = keyOf(cert);
  if (k.curve !== key.curve) return false;
  const hex = (b: Uint8Array) => forge.util.bytesToHex(cms.latin1(b));
  try { return hex(key.curve.ec.getPublicKey(key.secret, k.bytes[0] !== 4)) === hex(k.bytes); } catch { return false; }
};
export const ecSign = (key: EcPrivateKey, digest: Uint8Array): Uint8Array => key.curve.ec.sign(digest, key.secret, { prehash: false, lowS: false, format: 'der' });
