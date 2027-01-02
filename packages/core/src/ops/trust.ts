/*
 * Certificate chain validation for signatures (#10).
 * Builds the chain from the signer to a trusted root using the certificates in the signature,
 * the document security store (DSS) and the trust list; checks each certificate's validity at
 * signing time, its revocation status from the OCSP responses / CRLs embedded in the document
 * (no network), and reports qualified-certificate markers (ETSI QC statements).
 */
import forge from 'node-forge';
import * as cms from './pades.js';
import { crlCovers, crlScope, readExtensions, ruleProblems, sameDn, weakLink, type CrlScope } from './certrules.js';
import { bitString, checkSignature, issuerAsn1, keyBits, keyInfo, readCertificate, subjectAsn1 } from './x509.js';

type Asn1 = forge.asn1.Asn1;
const A = forge.asn1;
const kids = (a: Asn1 | undefined) => (a && Array.isArray(a.value) ? (a.value as Asn1[]) : []);
const oidOf = (a: Asn1 | undefined) => (a && a.type === A.Type.OID ? A.derToOid(a.value as string) : '');
const timeOf = (a: Asn1) => (a.type === A.Type.UTCTIME ? A.utcTimeToDate(a.value as string) : A.generalizedTimeToDate(a.value as string));
const normSerial = (s: string) => s.toLowerCase().replace(/^0+/, '');
const cn = (c: forge.pki.Certificate) => { const v = String(c.subject.getField('CN')?.value ?? c.subject.getField('O')?.value ?? 'certificate'); try { return cms.oneLine(forge.util.decodeUtf8(v)); } catch { return cms.oneLine(v); } };
const fingerprint = (c: forge.pki.Certificate) => forge.md.sha256.create().update(cms.certDer(c)).digest().toHex();

/** An OCSP answer without nextUpdate says nothing about later: it is used for this long after thisUpdate. */
const NO_NEXT_UPDATE_MS = 7 * 86400e3;

/** Parse trusted roots: PEM (one or many) or DER, in any order. */
export function parseCertificates(files: (Uint8Array | string)[]): { certs: forge.pki.Certificate[]; skipped: number } {
  const certs: forge.pki.Certificate[] = [];
  let skipped = 0;
  for (const f of files) {
    const s = typeof f === 'string' ? f : cms.latin1(f);
    const ders = /-----BEGIN/.test(s) ? forge.pem.decode(s).filter((p) => /CERTIFICATE/.test(p.type)).map((p) => p.body) : [s];
    for (const d of ders) { try { certs.push(cms.certFromDer(d)); } catch { skipped++; } }
  }
  return { certs, skipped };
}

export interface Revocation { ocsps: string[]; crls: string[]; /** what was read and checked already; shared by the chains of one document */ seen?: Seen }
/** Every answer is read once, and its signature checked once per authority. */
interface Seen { ocsps: Map<string, OcspEntry | undefined>; crls: Map<string, CrlEntry | undefined>; by: Map<object, Map<string, boolean>> }
export const newSeen = (): Seen => ({ ocsps: new Map(), crls: new Map(), by: new Map() });
export interface ChainLink { subject: string; /** kind of key: "ECDSA P-384" */ key: string; issuer: string; validFrom: string; validTo: string; validAtSigning: boolean; revocation: 'good' | 'revoked' | 'revoked after signing' | 'not checked' | 'unknown'; revokedAt?: string; source?: string }
export interface ChainReport {
  /** the chain ends at a certificate in the trust list, every link verifies and none was revoked at signing time */
  trusted: boolean;
  chain: ChainLink[];
  root?: string;
  qualified: 'qualified' | 'qualified (key on a secure device)' | 'not marked as qualified';
  policies: string[];
  problems: string[];
  summary: string;
}

const issuerVerifies = (issuer: forge.pki.Certificate, child: forge.pki.Certificate) => cms.issuedBy(child, issuer);

/** Signature over a DER structure (CRL / OCSP). */
const verifyWith = (cert: forge.pki.Certificate, tbs: string, alg: Asn1, sig: string): boolean => checkSignature(cert, alg, sig, { data: tbs }).valid;

interface CrlEntry { issuer: Asn1; scope: CrlScope; thisUpdate: Date; nextUpdate?: Date; revoked: Map<string, { when: Date; reason?: number }>; tbs: string; sigAlg: Asn1; sig: string }
function parseCrl(derStr: string): CrlEntry | undefined {
  try {
    const [tbs, alg, sig] = kids(cms.fromDer(derStr));
    const t = kids(tbs);
    let k = t[0].type === A.Type.INTEGER ? 1 : 0;
    k++; // signature algorithm
    const issuer = t[k++];
    const thisUpdate = timeOf(t[k++]);
    let nextUpdate: Date | undefined;
    if (t[k] && t[k].tagClass === A.Class.UNIVERSAL && (t[k].type === A.Type.UTCTIME || t[k].type === A.Type.GENERALIZEDTIME)) nextUpdate = timeOf(t[k++]);
    const revoked: CrlEntry['revoked'] = new Map();
    if (t[k] && t[k].type === A.Type.SEQUENCE && t[k].tagClass === A.Class.UNIVERSAL) {
      for (const r of kids(t[k])) {
        const rr = kids(r), code = readExtensions(rr[2]).find((e) => e.id === '2.5.29.21');
        const reason = code ? cms.fromDer(code.value).value : undefined;
        revoked.set(normSerial(forge.util.bytesToHex(rr[0].value as string)), { when: timeOf(rr[1]), ...(typeof reason === 'string' && reason ? { reason: reason.charCodeAt(0) } : {}) });
      }
      k++;
    }
    const exts = t[k]?.tagClass === A.Class.CONTEXT_SPECIFIC && t[k].type === 0 ? readExtensions(kids(t[k])[0]) : [];
    return { issuer, scope: crlScope(exts), thisUpdate, nextUpdate, revoked, tbs: cms.received(tbs), sigAlg: alg, sig: bitString(sig) };
  } catch { return undefined; }
}

interface OcspSingle { serial: string; hashOid: string; nameHash: string; keyHash: string; status: 'good' | 'revoked' | 'unknown'; revokedAt?: Date; reason?: number; thisUpdate?: Date; nextUpdate?: Date }
interface OcspEntry { tbs: string; sigAlg: Asn1; sig: string; certs: forge.pki.Certificate[]; producedAt?: Date; singles: OcspSingle[] }
function parseOcsp(derStr: string): OcspEntry | undefined {
  try {
    let root = cms.fromDer(derStr);
    let k0 = kids(root);
    // a full OCSPResponse wraps the BasicOCSPResponse; DSS may hold either
    if (k0[0]?.type === A.Type.ENUMERATED) {
      const rb = kids(kids(k0[1])[0]);
      root = cms.fromDer(rb[1].value as string);
      k0 = kids(root);
    }
    const [tbs, alg, sig, certsNode] = k0;
    const t = kids(tbs);
    let k = t[0].tagClass === A.Class.CONTEXT_SPECIFIC && t[0].type === 0 ? 1 : 0;
    k++; // responder id
    const producedAt = A.generalizedTimeToDate(t[k++].value as string);
    const singles = kids(t[k]).map((s) => {
      const ss = kids(s);
      const certId = kids(ss[0]);
      const st = ss[1];
      const status = st.type === 0 ? 'good' as const : st.type === 1 ? 'revoked' as const : 'unknown' as const;
      let thisUpdate: Date | undefined, nextUpdate: Date | undefined;
      try { thisUpdate = timeOf(ss[2]); } catch { /* left undefined: the answer then never counts as current */ }
      const nu = ss.slice(3).find((x) => x.tagClass === A.Class.CONTEXT_SPECIFIC && x.type === 0);
      if (nu) try { nextUpdate = timeOf(kids(nu)[0]); } catch { /* ignore */ }
      return {
        serial: normSerial(forge.util.bytesToHex(certId[3].value as string)), hashOid: oidOf(kids(certId[0])[0]), nameHash: String(certId[1].value), keyHash: String(certId[2].value),
        status, revokedAt: status === 'revoked' ? timeOf(kids(st)[0]) : undefined, reason: status === 'revoked' && kids(kids(st)[1])[0] ? String(kids(kids(st)[1])[0].value).charCodeAt(0) : undefined, thisUpdate, nextUpdate,
      };
    });
    const certs: forge.pki.Certificate[] = [];
    if (certsNode) for (const c of kids(kids(certsNode)[0])) { try { certs.push(readCertificate(c)); } catch { /* skip */ } }
    return { tbs: cms.received(tbs), sigAlg: alg, sig: bitString(sig), certs, producedAt, singles };
  } catch { return undefined; }
}

/** The OCSP CertID names this certificate's issuer: hash of the issuer name and of the issuer key. */
function certIdMatches(single: OcspSingle, cert: forge.pki.Certificate, issuer: forge.pki.Certificate): boolean {
  if (!cms.DIGESTS[single.hashOid]) return false;
  try {
    const keyHash = cms.digest(single.hashOid, keyBits(issuer));
    if (keyHash !== single.keyHash) return false;
    const names = [issuerAsn1(cert), subjectAsn1(issuer)].map((n) => cms.digest(single.hashOid, cms.received(n)));
    return names.includes(single.nameHash);
  } catch { return false; }
}

/**
 * A "good" answer says the certificate was not revoked when the answer was made. It counts for the
 * validation time `at` when it was made after it, or when `at` lies inside its validity
 * (thisUpdate … nextUpdate). An older answer says nothing about `at`.
 */
function current(at: Date, thisUpdate?: Date, nextUpdate?: Date): boolean {
  if (!thisUpdate) return false;
  if (thisUpdate > at) return true;
  return nextUpdate ? nextUpdate >= at : at.getTime() - thisUpdate.getTime() <= NO_NEXT_UPDATE_MS;
}

/** An answer carries the responder and perhaps its chain; a hostile one could carry thousands. */
const MAX_RESPONDERS = 12;
/** Signatures checked for one certificate's status: a document has a few answers about it, a hostile one thousands. */
const MAX_CHECKS = 64;

function revocationOf(cert: forge.pki.Certificate, issuer: forge.pki.Certificate | undefined, rev: Revocation, at: Date, timestamped: boolean, selfDated: boolean): Pick<ChainLink, 'revocation' | 'revokedAt' | 'source'> {
  if (!issuer) return { revocation: 'not checked' };
  const serial = normSerial(cert.serialNumber);
  let good: Pick<ChainLink, 'revocation' | 'source'> | undefined;
  let unknown = false, stale = '', checks = 0;
  const seen = (rev.seen ??= newSeen());
  const read = <E>(known: Map<string, E>, text: string, parse: (s: string) => E): E => { if (!known.has(text)) known.set(text, parse(text)); return known.get(text)!; };
  const signedBy = (c: forge.pki.Certificate, e: { tbs: string; sigAlg: Asn1; sig: string }): boolean => {
    let by = seen.by.get(e);
    if (!by) seen.by.set(e, by = new Map());
    const key = fingerprint(c);
    let ok = by.get(key);
    if (ok === undefined) { if (++checks > MAX_CHECKS) return false; by.set(key, ok = verifyWith(c, e.tbs, e.sigAlg, e.sig)); }
    return ok;
  };
  for (const o of rev.ocsps) {
    if (checks > MAX_CHECKS) break;
    const r = read(seen.ocsps, o, parseOcsp);
    const single = r?.singles.find((s) => s.serial === serial && certIdMatches(s, cert, issuer));
    if (!r || !single) continue;
    // signed by the CA itself, or by a responder the same CA issued for OCSP signing (id-kp-OCSPSigning)
    const responder: forge.pki.Certificate | undefined = [issuer, ...r.certs.slice(0, MAX_RESPONDERS)].find((c) => signedBy(c, r));
    if (!responder) continue;
    if (fingerprint(responder) !== fingerprint(issuer)) {
      if (!issuerVerifies(issuer, responder) || !cms.extKeyUsages(responder).includes(cms.EKU.ocspSigning) || weakLink(responder)) continue;
      const when = r.producedAt ?? single.thisUpdate;
      if (when && (when < responder.validity.notBefore || when > responder.validity.notAfter)) continue;
    }
    if (single.status === 'revoked') return revokedResult(single.revokedAt, at, timestamped, 'OCSP', selfDated, single.reason);
    if (single.status === 'unknown') { unknown = true; continue; }
    if (current(at, single.thisUpdate, single.nextUpdate)) good ??= { revocation: 'good', source: `OCSP ${(single.thisUpdate ?? r.producedAt)?.toISOString().slice(0, 10) ?? ''}`.trim() };
    else stale ||= `OCSP ${single.thisUpdate?.toISOString().slice(0, 10) ?? ''}`.trim();
  }
  const ku = ((issuer as any).extensions ?? []).find((e: any) => e.id === '2.5.29.15'), mayRevoke = !ku || ku.cRLSign === true;
  for (const c of rev.crls) {
    if (checks > MAX_CHECKS) break;
    const crl = read(seen.crls, c, parseCrl);
    // a list of another authority, or one whose entries may belong to others, says nothing about this serial number
    if (!crl || crl.scope.indirect || !mayRevoke || !sameDn(crl.issuer, subjectAsn1(issuer)) || !signedBy(issuer, crl)) continue;
    const entry = crl.revoked.get(serial);
    if (entry && entry.reason !== 8) return revokedResult(entry.when, at, timestamped, 'CRL', selfDated, entry.reason); // 8: taken off the list again
    if (!crlCovers(crl.scope, cert)) continue;
    if (current(at, crl.thisUpdate, crl.nextUpdate)) good ??= { revocation: 'good', source: `CRL ${crl.thisUpdate.toISOString().slice(0, 10)}` };
    else stale ||= `CRL ${crl.thisUpdate.toISOString().slice(0, 10)}`;
  }
  if (good) return good;
  if (unknown) return { revocation: 'unknown', source: 'OCSP' };
  if (stale) return { revocation: 'not checked', source: `${stale} is out of date for ${at.toISOString().slice(0, 10)}` };
  return { revocation: 'not checked' };
}

function revokedResult(when: Date | undefined, at: Date, timestamped: boolean, source: string, selfDated: boolean, reason?: number): Pick<ChainLink, 'revocation' | 'revokedAt' | 'source'> {
  // revoked after a time-stamped signing time: the signature stays valid (that is what LTV is for)
  // but a time-stamp authority dates its own tokens: with a stolen key it can write any time, so there only
  // reasons that leave the key safe count (RFC 3161 4: affiliation changed, superseded, ceased)
  const after = when && timestamped && when > at && (!selfDated || [3, 4, 5].includes(reason ?? 0));
  return { revocation: after ? 'revoked after signing' : 'revoked', revokedAt: when?.toISOString(), source };
}

function qcInfo(c: forge.pki.Certificate): { qualified: ChainReport['qualified']; policies: string[] } {
  const exts = ((c as any).extensions ?? []) as { id: string; value: string }[];
  const policies: string[] = [];
  const pol = exts.find((e) => e.id === '2.5.29.32');
  if (pol) try { for (const p of kids(cms.fromDer(pol.value))) policies.push(oidOf(kids(p)[0])); } catch { /* ignore */ }
  const qc = exts.find((e) => e.id === '1.3.6.1.5.5.7.1.3');
  let compliance = false, sscd = false;
  if (qc) try { for (const s of kids(cms.fromDer(qc.value))) { const id = oidOf(kids(s)[0]); if (id === '0.4.0.1862.1.1') compliance = true; if (id === '0.4.0.1862.1.4') sscd = true; } } catch { /* ignore */ }
  return { qualified: compliance ? (sscd ? 'qualified (key on a secure device)' : 'qualified') : 'not marked as qualified', policies };
}

/**
 * Validate the chain of `signer` at time `at`. `pool`: certificates found in the signature and the
 * DSS; `roots`: the trust list. `timestamped`: `at` is a proven signing time (a trusted time-stamp),
 * so a revocation after it does not count. `when`: how `at` is called in the messages.
 *
 * An issuer must be a certificate authority: basicConstraints cA, keyUsage keyCertSign when keyUsage
 * is present, and pathLenConstraint respected. Without this, anyone holding an ordinary certificate
 * under a trusted root could issue a certificate in another name. A certificate from the trust list
 * is the anchor as it is; it issues others unless it says itself that it is not a CA.
 * `use`: a signer's certificate, or that of a time-stamp authority (which states `at` itself).
 */
export function validateChain(signer: forge.pki.Certificate, pool: forge.pki.Certificate[], roots: forge.pki.Certificate[], rev: Revocation, at: Date, timestamped: boolean, when = 'at signing time', use: 'sign' | 'stamp' = 'sign'): ChainReport {
  const problems: string[] = [];
  const rootPrints = new Set(roots.map(fingerprint));
  const all = [...roots, ...pool]; // the trusted ones first: a file must not crowd them out
  const chain: forge.pki.Certificate[] = [signer];
  let anchored: forge.pki.Certificate | undefined;
  for (let cur = signer; chain.length < 12;) {
    if (rootPrints.has(fingerprint(cur))) { anchored = cur; break; }
    const curPrint = fingerprint(cur);
    const below = chain.length - 1; // certificate authorities between the issuer and the signer
    let notCa = '';
    const issuer = all.find((p) => {
      if (p === cur || fingerprint(p) === curPrint || !issuerVerifies(p, cur)) return false;
      const why = cms.caProblem(p, below, rootPrints.has(fingerprint(p)));
      if (why) notCa ||= `"${cn(p)}" ${why}, so its signature on "${cn(cur)}" does not count`;
      return !why;
    });
    if (!issuer) {
      if (notCa) problems.push(notCa);
      else if (all.some((p) => fingerprint(p) !== curPrint && cms.sameName(cur.issuer, p.subject) && !keyInfo(p).supported)) { const p = all.find((x) => fingerprint(x) !== curPrint && cms.sameName(cur.issuer, x.subject) && !keyInfo(x).supported)!; problems.push(`the signature of "${cn(p)}" on "${cn(cur)}" could not be checked: it is made with ${keyInfo(p).name}`); }
      else if (issuerVerifies(cur, cur)) problems.push(`the chain ends at "${cn(cur)}", which is not in the trust list`);
      else problems.push(`the issuer of "${cn(cur)}" is not in the document or the trust list`);
      break;
    }
    if (chain.some((c) => fingerprint(c) === fingerprint(issuer))) break;
    chain.push(issuer);
    cur = issuer;
  }
  problems.push(...ruleProblems(chain, !!anchored, use, timestamped && use === 'sign' ? at : undefined, cn));
  const links: ChainLink[] = chain.map((c, i) => {
    const validAtSigning = at >= c.validity.notBefore && at <= c.validity.notAfter;
    if (!validAtSigning) problems.push(`"${cn(c)}" was not valid ${when} (${c.validity.notBefore.toISOString().slice(0, 10)} – ${c.validity.notAfter.toISOString().slice(0, 10)})`);
    const isRoot = i === chain.length - 1 && issuerVerifies(c, c);
    const r = isRoot ? { revocation: 'good' as const, source: 'trust anchor' } : revocationOf(c, chain[i + 1], rev, at, timestamped, use === 'stamp');
    if (r.revocation === 'revoked') problems.push(`"${cn(c)}" was revoked${r.revokedAt ? ` on ${r.revokedAt.slice(0, 10)}` : ''} (${r.source})`);
    if (r.revocation === 'unknown') problems.push(`the authority of "${cn(c)}" does not know this certificate (${r.source})`);
    return { subject: cn(c), key: keyInfo(c).name, issuer: (() => { const v = String(c.issuer.getField('CN')?.value ?? ''); try { return cms.oneLine(forge.util.decodeUtf8(v)); } catch { return cms.oneLine(v); } })(), validFrom: c.validity.notBefore.toISOString(), validTo: c.validity.notAfter.toISOString(), validAtSigning, ...(isRoot ? { revocation: 'good' as const, source: 'trust anchor' } : r) };
  });
  const unchecked = links.slice(0, anchored ? -1 : undefined).filter((l) => l.revocation === 'not checked').length;
  const qc = qcInfo(signer);
  const trusted = !!anchored && !problems.length;
  const summary = !roots.length
    ? 'no trust list configured: the chain was built but not anchored (add trusted root certificates)'
    : trusted
      ? `trusted: chain to "${cn(anchored!)}"${unchecked ? `; revocation not checked for ${unchecked} certificate(s) (no current OCSP/CRL in the document: run add_ltv)` : '; not revoked'}`
      : `NOT trusted: ${problems[0]}`;
  return { trusted, chain: links, root: anchored ? cn(anchored) : undefined, qualified: qc.qualified, policies: qc.policies, problems, summary };
}

/** OCSP responses and CRLs carried in a signature's adbe-revocationInfoArchival attribute. */
export function archivedRevocation(si: cms.ParsedSignerInfo): Revocation {
  const out: Revocation = { ocsps: [], crls: [] };
  for (const v of cms.attrValues(si.signedAttrs as any, cms.OID.revocationInfoArchival)) {
    for (const part of kids(v)) {
      if (part.tagClass !== A.Class.CONTEXT_SPECIFIC) continue;
      for (const item of kids(kids(part)[0] ?? part)) (part.type === 0 ? out.crls : out.ocsps).push(cms.received(item));
    }
  }
  return out;
}
