/*
 * Certificate chain validation for signatures (#10).
 * Builds the chain from the signer to a trusted root using the certificates in the signature,
 * the document security store (DSS) and the trust list; checks each certificate's validity at
 * signing time, its revocation status from the OCSP responses / CRLs embedded in the document
 * (no network), and reports qualified-certificate markers (ETSI QC statements).
 * RSA certificates only (node-forge); others are reported as not checkable.
 */
import forge from 'node-forge';
import * as cms from './pades.js';

type Asn1 = forge.asn1.Asn1;
const A = forge.asn1;
const kids = (a: Asn1 | undefined) => (a && Array.isArray(a.value) ? (a.value as Asn1[]) : []);
const oidOf = (a: Asn1 | undefined) => (a && a.type === A.Type.OID ? A.derToOid(a.value as string) : '');
const timeOf = (a: Asn1) => (a.type === A.Type.UTCTIME ? A.utcTimeToDate(a.value as string) : A.generalizedTimeToDate(a.value as string));
const normSerial = (s: string) => s.toLowerCase().replace(/^0+/, '');
const cn = (c: forge.pki.Certificate) => { const v = String(c.subject.getField('CN')?.value ?? c.subject.getField('O')?.value ?? 'certificate'); try { return forge.util.decodeUtf8(v); } catch { return v; } };
const fingerprint = (c: forge.pki.Certificate) => forge.md.sha256.create().update(cms.certDer(c)).digest().toHex();

const SIG_MD: Record<string, () => forge.md.MessageDigest> = {
  '1.2.840.113549.1.1.5': () => forge.md.sha1.create(), '1.2.840.113549.1.1.11': () => forge.md.sha256.create(),
  '1.2.840.113549.1.1.12': () => forge.md.sha384.create(), '1.2.840.113549.1.1.13': () => forge.md.sha512.create(),
};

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

export interface Revocation { ocsps: string[]; crls: string[] }
export interface ChainLink { subject: string; issuer: string; validFrom: string; validTo: string; validAtSigning: boolean; revocation: 'good' | 'revoked' | 'revoked after signing' | 'not checked' | 'unknown'; revokedAt?: string; source?: string }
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

/** Signature over a DER structure (CRL / OCSP) with an RSA certificate. */
function verifyWith(cert: forge.pki.Certificate, tbsDer: string, sigAlg: string, sig: string): boolean {
  const md = SIG_MD[sigAlg]?.();
  if (!md) return false;
  try { md.update(tbsDer); return (cert.publicKey as forge.pki.rsa.PublicKey).verify(md.digest().bytes(), sig); } catch { return false; }
}

const bitString = (a: Asn1) => (a.value as string).slice(1);

interface CrlEntry { issuerDer: string; thisUpdate: Date; revoked: Map<string, Date>; tbs: string; sigAlg: string; sig: string }
function parseCrl(derStr: string): CrlEntry | undefined {
  try {
    const [tbs, alg, sig] = kids(cms.fromDer(derStr));
    const t = kids(tbs);
    let k = t[0].type === A.Type.INTEGER ? 1 : 0;
    k++; // signature algorithm
    const issuer = t[k++];
    const thisUpdate = timeOf(t[k++]);
    if (t[k] && (t[k].type === A.Type.UTCTIME || t[k].type === A.Type.GENERALIZEDTIME)) k++;
    const revoked = new Map<string, Date>();
    if (t[k] && t[k].type === A.Type.SEQUENCE && t[k].tagClass === A.Class.UNIVERSAL) {
      for (const r of kids(t[k])) { const rr = kids(r); revoked.set(normSerial(forge.util.bytesToHex(rr[0].value as string)), timeOf(rr[1])); }
    }
    return { issuerDer: cms.der(issuer), thisUpdate, revoked, tbs: cms.der(tbs), sigAlg: oidOf(kids(alg)[0]), sig: bitString(sig) };
  } catch { return undefined; }
}

interface OcspEntry { tbs: string; sigAlg: string; sig: string; certs: forge.pki.Certificate[]; producedAt?: Date; singles: { serial: string; status: 'good' | 'revoked' | 'unknown'; revokedAt?: Date }[] }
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
      return { serial: normSerial(forge.util.bytesToHex(certId[3].value as string)), status, revokedAt: status === 'revoked' ? timeOf(kids(st)[0]) : undefined };
    });
    const certs: forge.pki.Certificate[] = [];
    if (certsNode) for (const c of kids(kids(certsNode)[0])) { try { certs.push(forge.pki.certificateFromAsn1(c)); } catch { /* skip */ } }
    return { tbs: cms.der(tbs), sigAlg: oidOf(kids(alg)[0]), sig: bitString(sig), certs, producedAt, singles };
  } catch { return undefined; }
}

function revocationOf(cert: forge.pki.Certificate, issuer: forge.pki.Certificate | undefined, rev: Revocation, at: Date, timestamped: boolean): Pick<ChainLink, 'revocation' | 'revokedAt' | 'source'> {
  if (!issuer) return { revocation: 'not checked' };
  const serial = normSerial(cert.serialNumber);
  for (const o of rev.ocsps) {
    const r = parseOcsp(o);
    const single = r?.singles.find((s) => s.serial === serial);
    if (!r || !single) continue;
    // signed by the CA itself, or by a responder certificate the CA issued
    const responder: forge.pki.Certificate | undefined = [issuer, ...r.certs].find((c) => verifyWith(c, r.tbs, r.sigAlg, r.sig));
    if (!responder || (responder !== issuer && !issuerVerifies(issuer, responder))) continue;
    if (single.status === 'revoked') return revokedResult(single.revokedAt, at, timestamped, 'OCSP');
    return { revocation: single.status, source: `OCSP ${r.producedAt?.toISOString().slice(0, 10) ?? ''}`.trim() };
  }
  for (const c of rev.crls) {
    const crl = parseCrl(c);
    if (!crl || !verifyWith(issuer, crl.tbs, crl.sigAlg, crl.sig)) continue;
    const when = crl.revoked.get(serial);
    if (when) return revokedResult(when, at, timestamped, 'CRL');
    return { revocation: 'good', source: `CRL ${crl.thisUpdate.toISOString().slice(0, 10)}` };
  }
  return { revocation: 'not checked' };
}

function revokedResult(when: Date | undefined, at: Date, timestamped: boolean, source: string): Pick<ChainLink, 'revocation' | 'revokedAt' | 'source'> {
  // revoked after a time-stamped signing time: the signature stays valid (that is what LTV is for)
  const after = when && timestamped && when > at;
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
 * DSS; `roots`: the trust list. `timestamped`: the signing time comes from a valid time-stamp.
 */
export function validateChain(signer: forge.pki.Certificate, pool: forge.pki.Certificate[], roots: forge.pki.Certificate[], rev: Revocation, at: Date, timestamped: boolean): ChainReport {
  const problems: string[] = [];
  const rootPrints = new Set(roots.map(fingerprint));
  const all = [...pool, ...roots];
  const chain: forge.pki.Certificate[] = [signer];
  let anchored: forge.pki.Certificate | undefined;
  for (let cur = signer; chain.length < 12;) {
    if (rootPrints.has(fingerprint(cur))) { anchored = cur; break; }
    const issuer = all.find((p) => p !== cur && fingerprint(p) !== fingerprint(cur) && issuerVerifies(p, cur));
    if (!issuer) {
      if (issuerVerifies(cur, cur)) problems.push(`the chain ends at "${cn(cur)}", which is not in the trust list`);
      else problems.push(`the issuer of "${cn(cur)}" is not in the document or the trust list`);
      break;
    }
    if (chain.some((c) => fingerprint(c) === fingerprint(issuer))) break;
    chain.push(issuer);
    cur = issuer;
  }
  const links: ChainLink[] = chain.map((c, i) => {
    const validAtSigning = at >= c.validity.notBefore && at <= c.validity.notAfter;
    if (!validAtSigning) problems.push(`"${cn(c)}" was not valid at signing time (${c.validity.notBefore.toISOString().slice(0, 10)} – ${c.validity.notAfter.toISOString().slice(0, 10)})`);
    const isRoot = i === chain.length - 1 && issuerVerifies(c, c);
    const r = isRoot ? { revocation: 'good' as const, source: 'trust anchor' } : revocationOf(c, chain[i + 1], rev, at, timestamped);
    if (r.revocation === 'revoked') problems.push(`"${cn(c)}" was revoked${r.revokedAt ? ` on ${r.revokedAt.slice(0, 10)}` : ''} (${r.source})`);
    return { subject: cn(c), issuer: (() => { const v = String(c.issuer.getField('CN')?.value ?? ''); try { return forge.util.decodeUtf8(v); } catch { return v; } })(), validFrom: c.validity.notBefore.toISOString(), validTo: c.validity.notAfter.toISOString(), validAtSigning, ...(isRoot ? { revocation: 'good' as const, source: 'trust anchor' } : r) };
  });
  const unchecked = links.slice(0, anchored ? -1 : undefined).filter((l) => l.revocation === 'not checked').length;
  const qc = qcInfo(signer);
  const trusted = !!anchored && !problems.length;
  const summary = !roots.length
    ? 'no trust list configured: the chain was built but not anchored (add trusted root certificates)'
    : trusted
      ? `trusted: chain to "${cn(anchored!)}"${unchecked ? `; revocation not checked for ${unchecked} certificate(s) (no OCSP/CRL in the document: run add_ltv)` : '; not revoked'}`
      : `NOT trusted: ${problems[0]}`;
  return { trusted, chain: links, root: anchored ? cn(anchored) : undefined, qualified: qc.qualified, policies: qc.policies, problems, summary };
}

/** OCSP responses and CRLs carried in a signature's adbe-revocationInfoArchival attribute. */
export function archivedRevocation(si: cms.ParsedSignerInfo): Revocation {
  const out: Revocation = { ocsps: [], crls: [] };
  for (const v of cms.attrValues(si.signedAttrs as any, cms.OID.revocationInfoArchival)) {
    for (const part of kids(v)) {
      if (part.tagClass !== A.Class.CONTEXT_SPECIFIC) continue;
      for (const item of kids(kids(part)[0] ?? part)) (part.type === 0 ? out.crls : out.ocsps).push(cms.der(item));
    }
  }
  return out;
}
