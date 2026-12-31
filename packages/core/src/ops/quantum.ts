/*
 * Which protections of a PDF a large quantum computer would break: signatures, their certificates and
 * time-stamps, and the encryption. A signature is not judged here (verify_signatures does that), only
 * what kind of key it relies on.
 *
 * RSA and elliptic curves fall to Shor's algorithm whatever their size. AES does not: NIST keeps AES-128
 * and up in use, so a password-protected file stands or falls with its password.
 */
import { PDFDict, PDFDocument, PDFName, PDFNumber } from '@cantoo/pdf-lib';
import { mentionsEncrypt } from '../restrict.js';
import { verifySignatures } from './sign.js';

export type Standing = 'resistant' | 'not resistant' | 'outdated' | 'unknown';
export interface QuantumItem {
  what: 'signature' | 'certificate authority' | 'time-stamp' | 'encryption';
  /** field of the signature, name of the authority */
  name?: string;
  /** "ECDSA P-384", "AES-256, password" */
  method: string;
  standing: Standing;
}
export interface QuantumReport { items: QuantumItem[]; overall: 'nothing to protect' | Standing; summary: string; advice: string[] }

export function standingOf(key: string | undefined): Standing {
  if (!key) return 'unknown';
  if (/composite|ML-DSA|SLH-DSA/.test(key)) return 'resistant';
  const rsa = /^RSA (\d+)$/.exec(key);
  if (rsa) return Number(rsa[1]) < 2048 ? 'outdated' : 'not resistant';
  return /^(ECDSA|Ed25519)/.test(key) ? 'not resistant' : 'unknown';
}

/** Curves NIST has deprecated since 30 December 2026; the brainpool ones are not on its list. */
const shortCurve = (method: string) => /P-256$|^Ed25519/.test(method);

/** The encryption a file names, read without a password. */
async function encryptionOf(bytes: Uint8Array): Promise<QuantumItem | undefined> {
  if (!mentionsEncrypt(bytes)) return undefined;
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, parseSpeed: 5000 } as any);
  const enc = doc.context.lookup(doc.context.trailerInfo.Encrypt);
  if (!(enc instanceof PDFDict)) return undefined;
  const name = (d: PDFDict, k: string) => { const v = d.lookup(PDFName.of(k)); return v instanceof PDFName ? v.decodeText() : undefined; };
  const num = (d: PDFDict, k: string) => { const v = d.lookup(PDFName.of(k)); return v instanceof PDFNumber ? v.asNumber() : undefined; };
  const v = num(enc, 'V') ?? 0, byCertificate = name(enc, 'Filter') !== 'Standard';
  let method = v >= 5 ? 'AES-256' : v === 1 ? 'RC4, 40 bits' : `RC4, ${num(enc, 'Length') ?? 40} bits`;
  if (v >= 4) {
    const cf = enc.lookup(PDFName.of('CF')), f = cf instanceof PDFDict ? cf.lookup(PDFName.of(name(enc, 'StmF') ?? 'StdCF')) : undefined;
    const cfm = f instanceof PDFDict ? name(f, 'CFM') : undefined;
    if (cfm === 'AESV2') method = 'AES-128';
    else if (cfm === 'AESV3' || cfm === 'AESV4') method = 'AES-256';
    else if (cfm === 'V2') method = 'RC4, 128 bits';
    else return { what: 'encryption', method: `an unknown method (${cfm ?? 'none named'})`, standing: 'unknown' };
  }
  if (/^RC4/.test(method)) return { what: 'encryption', method, standing: 'outdated' };
  // the file key is wrapped with each reader's RSA or curve key: that wrapping is what breaks
  if (byCertificate) return { what: 'encryption', method: `${method}, opened with a certificate`, standing: 'not resistant' };
  return { what: 'encryption', method: `${method}, password`, standing: 'resistant' };
}

export async function quantumReport(bytes: Uint8Array, o: { openedWithPassword?: boolean } = {}): Promise<QuantumReport> {
  const items: QuantumItem[] = [];
  const enc = await encryptionOf(bytes);
  if (enc) items.push(enc);
  // opened with its password it is held decrypted; saving encrypts it again (document.encrypt)
  else if (o.openedWithPassword) items.push({ what: 'encryption', method: 'AES-256, password (as UstaPDF saves it)', standing: 'resistant' });
  const seen = new Set<string>();
  for (const s of (await verifySignatures(bytes)).signatures) {
    items.push({ what: s.kind === 'timestamp' ? 'time-stamp' : 'signature', name: s.field, method: s.certificate?.key ?? 'unknown key', standing: standingOf(s.certificate?.key) });
    for (const l of s.chain?.chain.slice(1) ?? []) {
      const id = `${l.subject}\n${l.key}`;
      if (!seen.has(id)) { seen.add(id); items.push({ what: 'certificate authority', name: l.subject, method: l.key, standing: standingOf(l.key) }); }
    }
    if (s.kind === 'signature' && s.timestamp) items.push({ what: 'time-stamp', name: s.timestamp.tsa ?? s.field, method: s.timestamp.key ?? 'unknown key', standing: standingOf(s.timestamp.key) });
  }
  const has = (x: Standing) => items.some((i) => i.standing === x);
  const overall = !items.length ? 'nothing to protect' as const : has('outdated') ? 'outdated' as const : has('not resistant') ? 'not resistant' as const : has('unknown') ? 'unknown' as const : 'resistant' as const;
  const signed = items.filter((i) => i.what !== 'encryption'), weak = signed.filter((i) => i.standing === 'not resistant' || i.standing === 'outdated');
  const advice: string[] = [];
  if (weak.length) {
    advice.push('No published attack breaks these methods today (whether a signature is valid is for verify_signatures).');
    // csrc.nist.gov/projects/crypto-transitions, 30 December 2026; it replaces the 2030/2035 dates of IR 8547
    if (weak.some((i) => shortCurve(i.method))) advice.push('NIST advises moving off elliptic curves below 384 bits (P-256, Ed25519) now and disallows them for new signatures after 2027.');
    advice.push('NIST deprecates RSA and P-384 or larger curves after 2028 and plans to disallow them for new signatures after 2032.');
    advice.push('For a document kept longer than that: have a trusted time-stamp on it (timestamp_pdf) and renew it with a quantum-safe one when time-stamp authorities offer them, while the present algorithms still hold. No public authority is known to offer one yet, and other PDF readers mostly do not check quantum-safe signatures yet.');
  }
  if (enc?.standing === 'outdated') advice.push('RC4 encryption can be broken today: open the file with its password and save it, or use encrypt_pdf, to protect it with AES-256.');
  if (enc?.standing === 'not resistant') advice.push('The file is encrypted for the holders of certificates: a copy taken now could be read later. Protect it with a long password instead (encrypt_pdf, AES-256).');
  if (items.some((i) => i.what === 'encryption' && i.standing === 'resistant')) advice.push('The encryption method holds; the password is the weak point: use a long one that is not used elsewhere.');
  if (has('outdated') && weak.some((i) => i.standing === 'outdated')) advice.push('An RSA key shorter than 2048 bits is too weak already today.');
  const summary = {
    'nothing to protect': 'The document has no signatures and no encryption: nothing in it relies on cryptography.',
    resistant: 'Everything found here is resistant to known quantum attacks.',
    'not resistant': 'Some protections of this document would not withstand a large quantum computer. None exists that can do this today.',
    outdated: 'Some protections of this document are too weak already today, without a quantum computer.',
    unknown: 'Some protections of this document use a method UstaPDF does not know.',
  }[overall];
  return { items, overall, summary, advice };
}
