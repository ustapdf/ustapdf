/*
 * Rules a certificate brings with it, beside its signature and its dates (RFC 5280): what it may be used for,
 * which names the authorities above it may certify, extensions marked critical, and whether it was signed in a
 * way that still proves something. And which certificates a revocation list speaks about.
 */
import forge from 'node-forge';
import * as cms from './pades.js';
import { certificateDigest, subjectAsn1 } from './x509.js';

type Asn1 = forge.asn1.Asn1;
type Certificate = forge.pki.Certificate;
const A = forge.asn1, T = A.Type;
const CTX = A.Class.CONTEXT_SPECIFIC;
const kids = (a: Asn1 | undefined) => (a && Array.isArray(a.value) ? (a.value as Asn1[]) : []);
const oidOf = (a: Asn1 | undefined) => (a && a.type === T.OID && a.tagClass === A.Class.UNIVERSAL ? A.derToOid(a.value as string) : '');

interface Ext { id: string; critical: boolean; value: string }
const extsOf = (c: Certificate): any[] => (c as any).extensions ?? [];
const isCa = (c: Certificate) => extsOf(c).some((e) => e.id === '2.5.29.19' && e.cA === true);

/** Extensions of a CRL or of one of its entries. */
export function readExtensions(list: Asn1 | undefined): Ext[] {
  return kids(list).map((e) => {
    const k = kids(e), value = k[k.length - 1];
    return { id: oidOf(k[0]), critical: k[1]?.type === T.BOOLEAN && k[1].value !== '\x00', value: typeof value?.value === 'string' ? value.value : value ? kids(value).map(cms.der).join('') : '' };
  });
}

/* ------------------------------------------------------------------ names */

const plain = (a: Asn1) => {
  let s = typeof a.value === 'string' ? a.value : '';
  if (a.type === T.UTF8) try { s = forge.util.decodeUtf8(s); } catch { /* already decoded, or not UTF-8 */ }
  return s.trim().replace(/\s+/g, ' ').toLowerCase();
};
/** A distinguished name as comparable steps, however its text is encoded. */
const steps = (name: Asn1 | undefined) => kids(name).map((rdn) => kids(rdn).map((x) => JSON.stringify([oidOf(kids(x)[0]), kids(x)[1] ? plain(kids(x)[1]) : ''])).sort().join());
export const sameDn = (a: Asn1, b: Asn1) => JSON.stringify(steps(a)) === JSON.stringify(steps(b));

/** General names by kind: 1 e-mail, 2 host, 4 directory name, 6 address, 7 IP. */
function namesOf(c: Certificate): { kind: number; value: Asn1 | string }[] {
  const out: { kind: number; value: Asn1 | string }[] = [];
  const subject = subjectAsn1(c);
  if (kids(subject).length) out.push({ kind: 4, value: subject });
  for (const rdn of kids(subject)) for (const x of kids(rdn)) if (oidOf(kids(x)[0]) === '1.2.840.113549.1.9.1') out.push({ kind: 1, value: plain(kids(x)[1]) });
  const san = extsOf(c).find((e) => e.id === '2.5.29.17');
  if (san?.value) for (const n of kids(cms.fromDer(san.value))) if (n.tagClass === CTX) out.push({ kind: n.type, value: n.type === 4 ? kids(n)[0] : String(n.value).toLowerCase() });
  return out;
}
/** undefined: a kind of name that is not compared here */
function within(kind: number, name: Asn1 | string, base: Asn1): boolean | undefined {
  if (kind === 4) { const b = steps(kids(base)[0]), n = steps(name as Asn1); return b.every((x, i) => x === n[i]); }
  const b = String(base.value).toLowerCase(), n = name as string;
  if (kind === 1) { const host = n.slice(n.lastIndexOf('@') + 1); return b.includes('@') ? n === b : b.startsWith('.') ? host.endsWith(b) : host === b; }
  if (kind === 2) return !b || n === b || n.endsWith(b.startsWith('.') ? b : `.${b}`);
  return undefined;
}
/** Why `below` (a certificate under `authority`) has a name the authority may not certify. */
function nameProblem(authority: Certificate, below: Certificate): string | undefined {
  const nc = extsOf(authority).find((e) => e.id === '2.5.29.30');
  if (!nc?.value) return undefined;
  const lists = kids(cms.fromDer(nc.value));
  const bases = (tag: number) => lists.filter((l) => l.tagClass === CTX && l.type === tag).flatMap((l) => kids(l).map((s) => kids(s)[0])).filter(Boolean);
  const permitted = bases(0), excluded = bases(1);
  for (const n of namesOf(below)) {
    const yes = permitted.filter((b) => b.type === n.kind).map((b) => within(n.kind, n.value, b)), no = excluded.filter((b) => b.type === n.kind).map((b) => within(n.kind, n.value, b));
    if (no.includes(true) || (yes.length && !yes.includes(true)) || no.includes(undefined)) return 'has a name its authority is not allowed to certify (nameConstraints)';
  }
  return undefined;
}

/* ------------------------------------------------------------------ one chain */

/** Extensions whose meaning is honoured, here or in the chain; policies are shown, not enforced. */
const KNOWN = new Set(['2.5.29.14', '2.5.29.15', '2.5.29.17', '2.5.29.18', '2.5.29.19', '2.5.29.30', '2.5.29.31', '2.5.29.32', '2.5.29.33', '2.5.29.35', '2.5.29.36', '2.5.29.37', '2.5.29.46', '2.5.29.54', '1.3.6.1.5.5.7.1.1', '1.3.6.1.5.5.7.1.3']);
/** Purposes that alone say a certificate is not for signing documents: web server, time-stamps, OCSP. */
const OTHER_USES = new Set(['1.3.6.1.5.5.7.3.1', cms.EKU.timeStamping, cms.EKU.ocspSigning]);
/** Since then no public authority signs certificates with SHA-1, and two contents with one SHA-1 value can be made. */
const SHA1_END = Date.UTC(2017, 0, 1);

/** Is the signature on this certificate made with a digest that can be forged? `proven`: a proven time it existed at. */
export function weakLink(c: Certificate, proven?: Date): string | undefined {
  const md = certificateDigest(c), weak = md && Object.hasOwn(cms.WEAK_DIGESTS, md) ? cms.WEAK_DIGESTS[md] : undefined;
  return weak === 'SHA-1' && proven && proven.getTime() < SHA1_END ? undefined : weak;
}

/**
 * What speaks against a chain (signer first) although every signature in it fits. `anchored`: its last
 * certificate is one of the trust list, which is taken as it is.
 */
export function ruleProblems(chain: Certificate[], anchored: boolean, use: 'sign' | 'stamp', proven: Date | undefined, name: (c: Certificate) => string): string[] {
  const out: string[] = [];
  chain.forEach((c, i) => {
    if (anchored && i === chain.length - 1) return;
    const say = (why: string) => out.push(`"${name(c)}" ${why}`);
    try {
      const weak = weakLink(c, proven);
      if (weak) say(`was signed by its authority with ${weak}, which can be forged`);
      const odd = extsOf(c).find((e) => e.critical && !KNOWN.has(e.id));
      if (odd) say(`has a critical extension UstaPDF does not know (${odd.id})`);
      for (let k = i + 1; k < chain.length; k++) {
        if (i && sameDn(subjectAsn1(c), subjectAsn1(chain[k]))) continue; // a renewed authority certificate
        const why = nameProblem(chain[k], c);
        if (why) { say(why); break; }
      }
      if (i) return;
      const ku = extsOf(c).find((e) => e.id === '2.5.29.15');
      if (ku && !ku.digitalSignature && !ku.nonRepudiation) say('is not issued for signatures (keyUsage)');
      const eku = cms.extKeyUsages(c);
      if (use === 'sign' && eku.length && eku.every((e) => OTHER_USES.has(e))) say('is not issued for signing documents (extended key usage)');
    } catch { say('has an extension that could not be read'); }
  });
  return out;
}

/* ------------------------------------------------------------------ revocation lists */

/** What a CRL covers. `partial`: it must not be read as "everything not listed is good". */
export interface CrlScope { indirect: boolean; partial: boolean; onlyUser: boolean; onlyCa: boolean; /** addresses of the part of a split list; undefined: the whole list */ parts?: string[] }
const uris = (a: Asn1 | undefined): string[] => (!a ? [] : a.tagClass === CTX && a.type === 6 && typeof a.value === 'string' ? [a.value] : kids(a).flatMap(uris));
export function crlScope(exts: Ext[]): CrlScope {
  const s: CrlScope = { indirect: false, partial: false, onlyUser: false, onlyCa: false };
  for (const e of exts) {
    if (e.id === '2.5.29.27') s.partial = true; // changes since another list
    else if (e.id === '2.5.29.28') {
      for (const f of kids(cms.fromDer(e.value))) {
        if (f.tagClass !== CTX) continue;
        const yes = f.value !== '\x00';
        if (f.type === 0) s.parts = uris(f);
        else if (f.type === 1) s.onlyUser = yes;
        else if (f.type === 2) s.onlyCa = yes;
        else if (f.type === 3) s.partial = true; // some reasons only
        else if (f.type === 4) s.indirect = yes;
        else if (f.type === 5 && yes) s.partial = true; // attribute certificates
      }
    } else if (e.critical) s.partial = true;
  }
  return s;
}
/** A certificate missing from this list is not revoked. */
export function crlCovers(s: CrlScope, c: Certificate): boolean {
  if (s.partial || s.indirect || (isCa(c) ? s.onlyUser : s.onlyCa)) return false;
  if (!s.parts) return true;
  const dp = extsOf(c).find((e) => e.id === '2.5.29.31');
  try { const own = dp?.value ? uris(cms.fromDer(dp.value)) : []; return s.parts.some((u) => own.includes(u)); } catch { return false; }
}
