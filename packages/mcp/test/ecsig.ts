/*
 * Signatures and certificates that are not RSA. Node's own crypto (OpenSSL) makes the keys, certificates,
 * signatures, time-stamps, CRLs and OCSP answers; UstaPDF must accept each one, refuse it after any change,
 * and must never call a signature broken only because it cannot check it. Then the other way round:
 * UstaPDF signs with a key on a curve and Node checks it.
 */
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import forge from 'node-forge';
import { PDFDocument, PDFName, PDFRef } from '@cantoo/pdf-lib';
import { pades } from '@ustapdf/core';
import * as sign from '../../core/src/ops/sign.js';
import * as cms from '../../core/src/ops/pades.js';
import { readXref, wholeTable } from '../../core/src/ops/xref.js';
import * as x509 from '../../core/src/ops/x509.js';
import { quantumReport } from '../../core/src/ops/quantum.js';
import { encrypt } from '../../core/src/ops/document.js';
import { parseCertificates } from '../../core/src/ops/trust.js';

let failed = 0, passed = 0;
const check = (ok: unknown, what: string) => { if (ok) passed++; else { failed++; console.log(`FAIL ${what}`); } };
const A = forge.asn1, U = A.Class.UNIVERSAL, T = A.Type;
const lat = (b: Uint8Array) => Buffer.from(b).toString('latin1');
const raw = (s: string) => new Uint8Array(Buffer.from(s, 'latin1'));
const { seq, set, oid, octets, int, intBytes, ctx, der, algId, OID } = cms;
const time = (d: Date) => A.create(U, T.GENERALIZEDTIME, false, A.dateToGeneralizedTime(d));
const DAY = 86400e3;

/** algorithm of a signature: OID of the AlgorithmIdentifier, digest, and what Node calls it */
interface Kind { name: string; make: () => crypto.KeyPairKeyObjectResult; alg: string; md: string; mdOid: string; withNull?: boolean }
const ec = (name: string, curve: string, bits: 256 | 384 | 512): Kind => ({ name, make: () => crypto.generateKeyPairSync('ec', { namedCurve: curve }), alg: { 256: '1.2.840.10045.4.3.2', 384: '1.2.840.10045.4.3.3', 512: '1.2.840.10045.4.3.4' }[bits], md: `sha${bits}`, mdOid: { 256: OID.sha256, 384: OID.sha384, 512: OID.sha512 }[bits] });
const RSA: Kind = { name: 'RSA', make: () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }), alg: '1.2.840.113549.1.1.11', md: 'sha256', mdOid: OID.sha256, withNull: true };
const P384 = ec('ECDSA P-384', 'secp384r1', 384);
const ED: Kind = { name: 'Ed25519', make: () => crypto.generateKeyPairSync('ed25519'), alg: '1.3.101.112', md: '', mdOid: OID.sha512 };
const pq = (name: string, n: number, mdOid: string): Kind => ({ name, make: () => crypto.generateKeyPairSync(name.toLowerCase() as any) as any, alg: `2.16.840.1.101.3.4.3.${n}`, md: '', mdOid });
const MLDSA = pq('ML-DSA-65', 18, OID.sha512);
/** The quick ones go through every check, all twelve SLH-DSA sets through a short one below. */
const PQ = [pq('ML-DSA-44', 17, OID.sha384), MLDSA, pq('ML-DSA-87', 19, OID.shake256), pq('SLH-DSA-SHA2-128f', 21, OID.sha256), pq('SLH-DSA-SHAKE-192f', 29, OID.shake256)];
/** Node 24 has them; the CI runs this file with it (USTAPDF_REQUIRE_PQ_TEST), beside Node 22. */
const havePq = (() => { try { MLDSA.make(); PQ[3].make(); return true; } catch { return false; } })();
if (!havePq) { if (process.env.USTAPDF_REQUIRE_PQ_TEST) check(false, 'this Node makes post-quantum keys'); console.log('SKIP post-quantum signatures: this Node cannot make them (Node 24 can)'); }
const isEc = (k: Kind) => k.name.startsWith('ECDSA');
const KINDS = [RSA, ec('ECDSA P-256', 'prime256v1', 256), P384, ec('ECDSA P-521', 'secp521r1', 512), ec('ECDSA brainpoolP256r1', 'brainpoolP256r1', 256), ec('ECDSA brainpoolP384r1', 'brainpoolP384r1', 384), ec('ECDSA brainpoolP512r1', 'brainpoolP512r1', 512), ED, ...(havePq ? PQ : [])];

interface Who { kind: Kind; key: crypto.KeyObject; pub: crypto.KeyObject; name: string; serial: string; der: string; cert: forge.pki.Certificate }
const signWith = (w: { kind: Kind; key: crypto.KeyObject }, data: string) => lat(crypto.sign(w.kind.md || null, raw(data), w.key));
const algOf = (k: Kind) => algId(k.alg, !!k.withNull);
const dn = (cn: string) => seq(set(seq(oid('2.5.4.6'), A.create(U, T.PRINTABLESTRING, false, 'TR'))), set(seq(oid('2.5.4.3'), A.create(U, T.UTF8, false, Buffer.from(cn, 'utf8').toString('latin1')))));
const bits = (s: string) => A.create(U, T.BITSTRING, false, `\x00${s}`);
let serials = 0x1000;

function cert(name: string, kind: Kind, issuer?: Who, o: { ca?: boolean; usage?: string; ku?: string; exts?: forge.asn1.Asn1[]; signKind?: Kind; from?: Date; serial?: string; keys?: crypto.KeyPairKeyObjectResult } = {}): Who {
  const { publicKey, privateKey } = o.keys ?? kind.make();
  const me = { kind, key: privateKey, pub: publicKey, name, serial: o.serial ?? (++serials).toString(16) };
  const by = issuer ?? me, byKind = o.signKind ?? by.kind;
  const ext = (id: string, critical: boolean, value: forge.asn1.Asn1) => seq(oid(id), ...(critical ? [cms.bool(true)] : []), octets(der(value)));
  const tbs = seq(
    ctx(0, [int(2)]), intBytes(forge.util.hexToBytes(me.serial)), algOf(byKind), dn(by.name),
    seq(time(o.from ?? new Date(Date.now() - 100 * DAY)), time(new Date(Date.now() + 100 * DAY))), dn(name), cms.fromDer(lat(publicKey.export({ type: 'spki', format: 'der' }))),
    ctx(3, [seq(
      ext('2.5.29.19', true, seq(...(o.ca ? [cms.bool(true)] : []))),
      ext('2.5.29.15', true, A.create(U, T.BITSTRING, false, o.ku ?? (o.ca ? '\x01\x06' : '\x06\xc0'))),
      ...(o.usage ? [ext('2.5.29.37', true, seq(oid(o.usage)))] : []),
      ...(o.exts ?? []),
    )]),
  );
  const d = der(seq(tbs, algOf(byKind), bits(signWith({ ...by, kind: byKind }, der(tbs)))));
  return { ...me, der: d, cert: cms.certFromDer(d) };
}

/** CMS SignedData made without UstaPDF's builder. `content` is signed whole; `change` edits parts of it. */
function signedData(w: Who, chain: Who[], content: string, o: { type?: string; inside?: boolean; attrs?: boolean; alg?: forge.asn1.Asn1; mdOid?: string; sig?: (s: string) => string } = {}): string {
  const type = o.type ?? OID.data, mdOid = o.mdOid ?? w.kind.mdOid;
  const attrs = set(cms.attr(OID.contentType, oid(type)), cms.attr(OID.messageDigest, octets(cms.digest(mdOid, content))));
  const signed = o.attrs === false ? content : der(attrs);
  const sig = (o.sig ?? ((s) => s))(signWith(w, signed));
  const si = seq(int(1), seq(dn(chain[0]?.name ?? w.name), intBytes(forge.util.hexToBytes(w.serial))), algId(mdOid, false), ...(o.attrs === false ? [] : [ctx(0, attrs.value as forge.asn1.Asn1[])]), o.alg ?? algOf(w.kind), octets(sig));
  return der(seq(oid(OID.signedData), ctx(0, [seq(int(1), set(algId(mdOid, false)), o.inside ? seq(oid(type), ctx(0, [octets(content)])) : seq(oid(type)), ctx(0, [w, ...chain].map((c) => cms.fromDer(c.der))), set(si))])));
}
/** RFC 3161 server of `w` */
const tsa = (w: Who, chain: Who[]) => async (_url: string, body?: Uint8Array) => {
  const k = cms.fromDer(lat(body!)).value as forge.asn1.Asn1[];
  const nonce = k.find((x, i) => i > 1 && x.type === T.INTEGER);
  const tst = der(seq(int(1), oid('1.2.3.4.1'), k[1], int(7), time(new Date()), ...(nonce ? [nonce] : [])));
  return raw(der(seq(seq(int(0)), cms.fromDer(signedData(w, chain, tst, { type: OID.tstInfo, inside: true })))));
};

const doc = await PDFDocument.create();
doc.addPage().drawText('Eliptik');
const plain = await doc.save();
const other = sign.createCertificate({ name: 'Yer Tutucu', password: 'pw1234' });
const base = (await sign.signPdf(plain, undefined as any, { p12: other.p12, password: 'pw1234', reserve: 160 * 1024 })).bytes;
const range = (b: Uint8Array) => { const m = [...lat(b).matchAll(/\/ByteRange\s*\[\s*0\s+(\d+)\s+(\d+)\s+(\d+)/g)].pop()!; return m.slice(1).map(Number); };
const [a, b, c] = range(base);
const content = lat(base.subarray(0, a)) + lat(base.subarray(b, b + c));
const put = (d: string) => { const out = base.slice(); out.set(raw(forge.util.bytesToHex(d).padEnd(b - a - 2, '0')), a + 1); return out; };
const verify = async (bytes: Uint8Array, roots: Who[] = []) => sign.verifySignatures(bytes, { roots: roots.map((r) => cms.certFromDer(r.der)) });
const first = async (bytes: Uint8Array, roots: Who[] = []) => (await verify(bytes, roots)).signatures[0];

// every kind of key: accepted with its chain, refused after a change
const people: Record<string, { ca: Who; me: Who }> = {};
for (const kind of KINDS) {
  const ca = cert(`Kök ${kind.name}`, kind, undefined, { ca: true }), me = cert(`Ayşe Işık ${kind.name}`, kind, ca);
  people[kind.name] = { ca, me };
  const good = signedData(me, [ca], content);
  const s = await first(put(good), [ca]);
  check(s.intact && !s.uncheckable && s.chain?.trusted && !s.problems.length, `${kind.name}: a sound signature is intact and trusted: ${s.problems.join(' | ')} ${s.trust}`);
  check(s.signer === me.name && s.certificate?.key.startsWith(kind.name), `${kind.name}: the signer and the kind of key are named (${s.signer}, ${s.certificate?.key})`);
  const stranger = await first(put(good), [people.RSA.ca].filter((x) => x !== ca));
  check(stranger.intact && !stranger.chain?.trusted, `${kind.name}: without its root it is intact but not trusted`);

  const changed = put(good); const at = lat(changed).indexOf('/MediaBox'); changed[at + 1] ^= 1;
  const ch = await verify(changed).then((r) => r.signatures[0], () => undefined);
  check(!ch?.intact && !ch?.uncheckable, `${kind.name}: a changed document is not valid, and not "could not be checked"`);
  const flip = await first(put(signedData(me, [ca], content, { sig: (x) => x.slice(0, -1) + String.fromCharCode(x.charCodeAt(x.length - 1) ^ 1) })), [ca]);
  check(!flip.intact && !flip.uncheckable && /signature is invalid/.test(flip.problems.join()), `${kind.name}: a changed signature value is invalid`);
  // another person's key under this name
  const thief = await first(put(signedData({ ...me, key: cert('Hırsız', kind).key }, [ca], content)), [ca]);
  check(!thief.intact && !thief.uncheckable, `${kind.name}: a signature made with another key is invalid`);
  // a certificate that names this authority, but was signed by another one of the same name
  const fake = cert(ca.name, kind, undefined, { ca: true }), forged = cert('Sahte Kişi', kind, fake);
  const f = await first(put(signedData(forged, [ca], content)), [ca]);
  check(f.intact && !f.chain?.trusted, `${kind.name}: a certificate from another authority with the same name does not reach the root`);
  if (kind === RSA || isEc(kind)) {
    const noAttrs = await first(put(signedData(me, [ca], content, { attrs: false })), [ca]);
    check(noAttrs.intact, `${kind.name}: a signature without signed attributes is checked too`);
  }
}

// authorities and people with different keys (Kamu SM: a P-384 root over RSA certificates, and P-384 ones)
for (const [up, down] of [...(havePq ? [[MLDSA, P384], [P384, MLDSA], [PQ[3], MLDSA]] : []), [P384, RSA], [RSA, P384], [KINDS[1], KINDS[3]]]) {
  const root = cert('Karma Kök', up, undefined, { ca: true }), mid = cert('Karma Ara', down, root, { ca: true }), me = cert('Karma Kişi', up, mid);
  const s = await first(put(signedData(me, [mid], content)), [root]);
  check(s.intact && s.chain?.trusted && s.chain.chain.length === 3, `${up.name} over ${down.name}: mixed chain is trusted: ${s.problems.join(' | ')}`);
  const notCa = cert('Yetkisiz', down, root), child = cert('Çocuk', up, notCa);
  const n = await first(put(signedData(child, [notCa], content)), [root]);
  check(n.intact && !n.chain?.trusted && /not a certificate authority/.test(n.problems.join()), `${down.name}: an ordinary certificate cannot issue others`);
}

// values a curve signature must not have, and algorithms that do not belong together
{
  const { ca, me } = people['ECDSA P-384'];
  const num = (s: string) => intBytes(s);
  const order = Buffer.from('ffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973', 'hex').toString('latin1');
  const bad: [string, (s: string) => string][] = [
    ['r and s zero', () => der(seq(num('\x00'), num('\x00')))],
    ['r = s = n', () => der(seq(num(`\x00${order}`), num(`\x00${order}`)))],
    ['empty', () => ''], ['not DER', () => 'x'.repeat(96)],
    ['bytes after the value', (s) => `${s}\x00`],
    ['a third number', (s) => der(seq(...(cms.fromDer(s).value as forge.asn1.Asn1[]), num('\x01')))],
  ];
  for (const [what, sig] of bad) {
    const s = await first(put(signedData(me, [ca], content, { sig })), [ca]);
    check(!s.intact && !s.uncheckable, `P-384: ${what} is refused`);
  }
  const mixed = await first(put(signedData(me, [ca], content, { alg: algId('1.2.840.10045.4.3.2', false) })), [ca]);
  check(!mixed.intact && /two different digest/.test(mixed.problems.join()), 'two digests in one signature are refused');
  const keyAsAlg = await first(put(signedData(me, [ca], content, { alg: seq(oid('1.2.840.10045.2.1'), oid('1.3.132.0.34')) })), [ca]);
  check(keyAsAlg.intact, 'a signer that names the key type as its algorithm is understood');
  const rsaAlg = await first(put(signedData(me, [ca], content, { alg: algId('1.2.840.113549.1.1.11') })), [ca]);
  check(!rsaAlg.intact, 'an RSA algorithm with a key on a curve is not intact');
  // low-S is not a rule here: half of all sound signatures have a high s
  const half = BigInt(`0x${Buffer.from(order, 'latin1').toString('hex')}`) >> 1n;
  let high = '';
  for (let i = 0; i < 60 && !high; i++) { const s = signWith(me, 'x'); const v = BigInt(`0x${forge.util.bytesToHex((cms.fromDer(s).value as any)[1].value)}`); if (v > half) high = s; }
  check(high && x509.checkSignature(me.cert, algOf(P384), high, { data: 'x' }).valid, 'a signature with a high s is accepted');
  // a point that is not on the curve
  const spki = me.pub.export({ type: 'spki', format: 'der' }), hurt = Buffer.from(me.der, 'latin1'), p = hurt.indexOf(spki);
  hurt[p + spki.length - 1] ^= 1;
  const off = x509.checkSignature(cms.certFromDer(hurt.toString('latin1')), algOf(P384), signWith(me, 'x'), { data: 'x' });
  check(!off.valid && !off.uncheckable, 'a key that is not a point of the curve verifies nothing');
}

// post-quantum signatures: what must not pass, and all SLH-DSA sets
if (havePq) {
  const { ca, me } = people['ML-DSA-65'];
  const pre = await first(put(signedData(me, [ca], content, { alg: algId('2.16.840.1.101.3.4.3.33', false) })), [ca]);
  check(!pre.intact && pre.uncheckable, 'ML-DSA: a pre-hashed algorithm beside a pure key is not checked');
  const level = await first(put(signedData(me, [ca], content, { alg: algId('2.16.840.1.101.3.4.3.17', false) })), [ca]);
  check(!level.intact, 'ML-DSA: the name of another strength is refused');
  for (const [what, sig] of [['cut short', (s: string) => s.slice(0, -1)], ['longer', (s: string) => `${s}\x00`], ['empty', () => ''], ['all zero', (s: string) => '\x00'.repeat(s.length)], ['all ones', (s: string) => '\xff'.repeat(s.length)]] as const) {
    const s = await first(put(signedData(me, [ca], content, { sig })), [ca]);
    check(!s.intact && !s.uncheckable, `ML-DSA: a signature that is ${what} is refused`);
  }
  const inContext = lat((crypto as any).sign(null, raw('x'), { key: me.key, context: Buffer.from('baska') }));
  check(!x509.checkSignature(me.cert, algOf(MLDSA), inContext, { data: 'x' }).valid, 'ML-DSA: a signature made for another purpose (context) is refused');
  check(x509.checkSignature(me.cert, algOf(MLDSA), signWith(me, 'x'), { data: 'x' }).valid, 'ML-DSA: the same without a context is valid');
  const bare = await first(put(signedData(me, [ca], content, { attrs: false })), [ca]);
  check(!bare.intact && bare.uncheckable, 'ML-DSA: without signed attributes it is not checked, and not called broken');
  await sign.signPdf(plain, undefined as any, { external: { certificate: raw(me.der), signHash: async (d) => d } }).then(() => check(false, 'ML-DSA: not signed with yet'), (e) => check(/ML-DSA-65/.test(e.message), 'ML-DSA: signing is refused in words'));
  const sets = ['SHA2-128s', 'SHA2-128f', 'SHA2-192s', 'SHA2-192f', 'SHA2-256s', 'SHA2-256f', 'SHAKE-128s', 'SHAKE-128f', 'SHAKE-192s', 'SHAKE-192f', 'SHAKE-256s', 'SHAKE-256f'];
  let slowest = 0;
  sets.forEach((n, i) => {
    const kind = pq(`SLH-DSA-${n}`, 20 + i, OID.sha512), who = cert(`Özet ${n}`, kind), t0 = Date.now(); // signs itself once
    check(x509.keyInfo(who.cert).name === kind.name && x509.signedBy(who.cert, who.cert), `${kind.name}: a certificate signed with it is accepted`);
    slowest = Math.max(slowest, Date.now() - t0);
    const other = cert(`Özet ${n}`, kind, { ...who, key: kind.make().privateKey });
    check(!x509.signedBy(other.cert, who.cert), `${kind.name}: one signed with another key is not`);
  });
  check(slowest < 3000, `SLH-DSA is checked in time (${slowest} ms)`);
}

// SHA-3 (ISO/TS 32001) with the older keys
for (const [kind, first3] of [[P384, 10], [RSA, 14]] as const) {
  const { ca, me } = people[kind.name];
  for (const [i, md] of ['sha3-256', 'sha3-384', 'sha3-512'].entries()) {
    const k: Kind = { ...kind, md, mdOid: `2.16.840.1.101.3.4.2.${8 + i}`, alg: `2.16.840.1.101.3.4.3.${first3 + i}` };
    const s = await first(put(signedData({ ...me, kind: k }, [ca], content)), [ca]);
    check(s.intact && s.chain?.trusted, `${kind.name} with ${md}: ${s.problems.join(' | ')}`);
  }
}
for (const [o, name, size] of [[OID.sha3_256, 'sha3-256'], [OID.sha3_384, 'sha3-384'], [OID.sha3_512, 'sha3-512'], [OID.shake128, 'shake128', 32], [OID.shake256, 'shake256', 64]] as const) {
  const want = lat(crypto.createHash(name, size ? { outputLength: size } : {}).update(base).digest());
  check(cms.digest(o, lat(base)) === want && await cms.digestBytes(o, [base.subarray(0, 7), base.subarray(7)]) === want, `${name} is what OpenSSL gives`);
}

// RSA-PSS with the digests and salts in use
{
  const { ca, me } = people.RSA;
  for (const [md, o, salt] of [['sha3-256', OID.sha3_256, 32], ['sha256', OID.sha256, 32], ['sha384', OID.sha384, 48], ['sha512', OID.sha512, 64]] as const) {
    const params = (n: number) => seq(oid('1.2.840.113549.1.1.10'), seq(ctx(0, [algId(o)]), ctx(1, [seq(oid('1.2.840.113549.1.1.8'), algId(o))]), ctx(2, [int(n)])));
    const sig = (d: string) => lat(crypto.sign(md, raw(d), { key: me.key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: salt }));
    check(x509.checkSignature(me.cert, params(salt), sig('x'), { data: 'x', digestOid: o }).valid, `RSA-PSS ${md} with a ${salt} byte salt`);
    check(!x509.checkSignature(me.cert, params(salt), sig('x'), { data: 'y', digestOid: o }).valid, `RSA-PSS ${md}: other data is refused`);
  }
  check(ca, 'authority');
}

// what cannot be checked is said to be that: a key UstaPDF does not know, a certificate that is missing
{
  const { ca, me } = people['ECDSA P-256'];
  const strange = (keyOid: string) => { const parts = cms.fromDer(me.der).value as forge.asn1.Asn1[], tbs = parts[0].value as forge.asn1.Asn1[]; const t = seq(...tbs.map((x, i) => (i === 6 ? seq(algId(keyOid, false), bits('k'.repeat(1952))) : x))); return { ...me, der: der(seq(t, parts[1], parts[2])) } as Who; };
  for (const [id, name] of [['1.3.6.1.5.5.7.6.45', 'composite ML-DSA'], ['2.16.840.1.101.3.4.3.33', 'HashML-DSA'], ['1.3.101.113', 'unknown key type']]) {
    const r = await verify(put(signedData(strange(id), [ca], content, { alg: algId(id, false) })), [ca]);
    const s = r.signatures[0];
    check(!s.intact && s.uncheckable?.includes(name) && s.signer === me.name, `${name}: could not be checked, the signer is still named: ${s.uncheckable}`);
    check(/0 broken, 1 could not be checked/.test(r.summary) && !/modified|invalid/.test(s.problems.join()), `${name}: nothing says the document was changed: ${r.summary} ${s.problems.join(' | ')}`);
    const changed = put(signedData(strange(id), [ca], content, { alg: algId(id, false) })); changed[lat(changed).indexOf('/MediaBox') + 1] ^= 1;
    const c2 = (await verify(changed)).signatures[0];
    check(!c2.uncheckable && /modified/.test(c2.problems.join()), `${name}: a changed document is still found out`);
  }
  check(parseCertificates([raw(ca.der), raw('no certificate')]).skipped === 1 && parseCertificates([raw(ca.der)]).certs.length === 1, 'roots with a key on a curve are read; other files are counted');
}

// thousands of certificates with the authority's name do not keep the program busy, nor crowd out the real root
{
  const { ca, me } = people['ECDSA P-521'];
  const crowd = Array.from({ length: 1500 }, (_, i) => ({ ...ca, der: ca.der.slice(0, -3) + String.fromCharCode(i & 255, i >> 8, 1) }) as Who);
  const { validateChain } = await import('../../core/src/ops/trust.js');
  const parsed = cms.parseSignedData(signedData(me, crowd, 'x')).certs, t0 = Date.now();
  const lost = validateChain(parsed[0], parsed.slice(1), [], { ocsps: [], crls: [] }, new Date(), false), ms = Date.now() - t0;
  check(parsed.length === 1501 && !lost.trusted && ms < 8000, `1500 false issuers: ${ms} ms`);
  check(validateChain(cms.certFromDer(me.der), parsed.slice(1), [cms.certFromDer(ca.der)], { ocsps: [], crls: [] }, new Date(), false).trusted, 'the trusted root is still found among them');
}

// signing with a key on a curve; time-stamps; revocation data
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ustapdf-ec-'));
try {
  const root = cert('Zaman Kökü', P384, undefined, { ca: true }), stamper = cert('Zaman Damgası EC384', P384, root, { usage: '1.3.6.1.5.5.7.3.8' });
  for (const kind of KINDS.filter(isEc)) {
    const { ca, me } = people[kind.name];
    let given = 0;
    for (const shape of ['der', 'ieee-p1363'] as const) {
      const external = { certificate: raw(me.der), chain: [raw(ca.der)], signHash: async (d: Uint8Array) => { given = d.length; return nodeSignDigest(me.key, d, shape); } };
      const out = await sign.signPdf(plain, undefined as any, { external, timestamp: { url: 'http://tsa.invalid/' }, http: tsa(stamper, [root]) });
      const s = await first(out.bytes, [ca, root]);
      check(s.intact && s.chain?.trusted && s.timestamp?.valid && s.timestamp.trusted && s.timeSource === 'trusted time-stamp' && !s.problems.length, `${kind.name} (${shape}): card signature with an EC384 time-stamp: ${s.problems.join(' | ')}`);
    }
    check(given === { sha256: 32, sha384: 48, sha512: 64 }[kind.md], `${kind.name}: the digest fits the key (${given})`);
    const wrong = await sign.signPdf(plain, undefined as any, { external: { certificate: raw(me.der), signHash: async (d) => nodeSignDigest(cert('Başka', kind).key, d, 'der') } }).then(() => '', (e) => e.message);
    check(/does not fit the certificate/.test(wrong), `${kind.name}: a card with another key signs nothing`);
  }
  const stamped = await sign.timestampPdf(plain, { tsa: { url: 'http://tsa.invalid/' }, http: tsa(stamper, [root]) });
  const st = await verify(stamped.bytes, [root]);
  check(st.signatures[0].intact && st.signatures[0].timestamp?.trusted && /1 document time-stamp\(s\), valid/.test(st.summary), `document time-stamp with EC384: ${st.summary}`);
  const strangeStamp = cert('Bilinmeyen Damga', { ...ED, alg: '1.3.101.113', make: () => crypto.generateKeyPairSync('ed448') }, root, { usage: '1.3.6.1.5.5.7.3.8' });
  const odd = await verify((await sign.timestampPdf(plain, { tsa: { url: 'http://tsa.invalid/' }, http: tsa(strangeStamp, [root]) })).bytes, [root]);
  check(odd.signatures[0].uncheckable && /1 could not be checked/.test(odd.summary) && !/invalid|modified/.test(odd.signatures[0].problems.join()), `a time-stamp with an unknown key could not be checked: ${odd.summary} ${odd.signatures[0].problems.join(' | ')}`);

  if (havePq) {
  const pqStamp = cert('Kuantum Damga', PQ[4], root, { usage: '1.3.6.1.5.5.7.3.8' });
  const pt = await verify((await sign.timestampPdf(plain, { tsa: { url: 'http://tsa.invalid/' }, http: tsa(pqStamp, [root]) })).bytes, [root]);
  check(pt.signatures[0].intact && pt.signatures[0].timestamp?.trusted, `document time-stamp with SLH-DSA: ${pt.summary} ${pt.signatures[0].problems.join(' | ')}`);
  }

  // revocation lists and OCSP answers signed on a curve, and with ML-DSA
  for (const kind of havePq ? [P384, MLDSA] : [P384]) {
  const { ca, me } = people[kind.name];
  const crl = (serial: string) => { const tbs = seq(int(1), algOf(ca.kind), dn(ca.name), time(new Date(Date.now() - DAY)), time(new Date(Date.now() + DAY)), seq(seq(intBytes(forge.util.hexToBytes(serial)), time(new Date(Date.now() - DAY))))); return der(seq(tbs, algOf(ca.kind), bits(signWith(ca, der(tbs))))); };
  const { validateChain } = await import('../../core/src/ops/trust.js');
  const chain = (rev: { ocsps: string[]; crls: string[] }) => validateChain(me.cert, [], [ca.cert], rev, new Date(), false);
  check(chain({ ocsps: [], crls: [crl(me.serial)] }).chain[0].revocation === 'revoked', 'a CRL signed on a curve revokes');
  check(chain({ ocsps: [], crls: [crl('77')] }).chain[0].revocation === 'good', 'a CRL signed on a curve clears');
  const ocsp = (by: Who, revoked: boolean) => {
    const keyBits = (w: Who) => { const s = cms.fromDer(lat(w.pub.export({ type: 'spki', format: 'der' }))).value as forge.asn1.Asn1[]; return x509.bitString(s[1]); };
    const sha1 = (s: string) => cms.digest(OID.sha1, s);
    const single = seq(seq(algId(OID.sha1), octets(sha1(der(dn(ca.name)))), octets(sha1(keyBits(ca))), intBytes(forge.util.hexToBytes(me.serial))), revoked ? ctx(1, [time(new Date(Date.now() - DAY))]) : ctx(0, '', false), time(new Date(Date.now() - 3600e3)), ctx(0, [time(new Date(Date.now() + DAY))]));
    const tbs = seq(ctx(2, [octets(sha1(keyBits(by)))]), time(new Date()), seq(single));
    const basic = seq(tbs, algOf(by.kind), bits(signWith(by, der(tbs))), ctx(0, [seq(cms.fromDer(by.der))]));
    return der(seq(A.create(U, T.ENUMERATED, false, '\x00'), ctx(0, [seq(oid(OID.ocspBasic), octets(der(basic)))])));
  };
  const responder = cert('OCSP', kind, ca, { usage: '1.3.6.1.5.5.7.3.9' }), notResponder = cert('OCSP değil', kind, ca);
  check(chain({ ocsps: [ocsp(responder, false)], crls: [] }).chain[0].revocation === 'good', 'an OCSP answer signed on a curve clears');
  check(chain({ ocsps: [ocsp(ca, true)], crls: [] }).chain[0].revocation === 'revoked', 'an OCSP answer signed by the authority itself revokes');
  check(chain({ ocsps: [ocsp(notResponder, false)], crls: [] }).chain[0].revocation === 'not checked', 'a certificate without the OCSP usage does not answer');
  if (kind === MLDSA) continue;
  // what UstaPDF asks an OCSP server names the authority by its real key and name
  const asked = cms.ocspRequest(me.cert, ca.cert), h = (s: string) => cms.digest(OID.sha1, s);
  check(asked.includes(h(der(dn(ca.name)))) && asked.includes(h(lat(ca.pub.export({ type: 'spki', format: 'der' })).slice(-97))), 'the OCSP request names the authority');

  }

  // a .p12 with a key on a curve, made by OpenSSL where it is installed
  const { execFileSync } = await import('node:child_process');
  const have = (() => { try { execFileSync('openssl', ['version'], { stdio: 'pipe' }); return true; } catch { return false; } })();
  if (!have) check(!process.env.CI, 'OpenSSL is there for the .p12 test');
  else for (const kind of KINDS.filter(isEc)) {
    const { ca: up, me: who } = people[kind.name];
    const f = (n: string) => path.join(dir, n);
    const pem = (d: string) => new crypto.X509Certificate(raw(d)).toString();
    await fs.writeFile(f('k.pem'), who.key.export({ type: 'pkcs8', format: 'pem' })); await fs.writeFile(f('c.pem'), pem(who.der)); await fs.writeFile(f('ca.pem'), pem(up.der));
    execFileSync('openssl', ['pkcs12', '-export', '-inkey', f('k.pem'), '-in', f('c.pem'), '-certfile', f('ca.pem'), '-passout', 'pass:pw1234', '-out', f('x.p12')], { stdio: 'pipe' });
    const out = await sign.signPdf(plain, undefined as any, { p12: new Uint8Array(await fs.readFile(f('x.p12'))), password: 'pw1234' });
    const s = await first(out.bytes, [up]);
    check(s.intact && s.chain?.trusted && s.signer === who.name, `${kind.name}: signs with a .p12 file: ${s.problems.join(' | ')}`);
    // the same through the Windows key API, as the certificate store and card drivers are reached
    if (process.platform === 'win32' && kind.name.includes('P-')) {
      const { windowsCertStore } = await import('../src/certstore.js');
      const store = windowsCertStore({ pfx: { path: f('x.p12'), password: 'pw1234' } });
      const [mine] = await store.list();
      const w = await sign.signPdf(plain, undefined as any, { external: { certificate: mine.certificate, signHash: (d) => store.signHash(mine.id, d) } }).then((r) => first(r.bytes, [up]), (e) => ({ intact: false, problems: [e.message] }));
      check(w.intact, `${kind.name}: signs through the Windows key API: ${w.problems.join(' | ')}`);
    }
    // OpenSSL agrees
    const [x, y, z] = range(out.bytes), hex = lat(out.bytes.subarray(x + 1, y - 1));
    const cmsDer = der(cms.fromDer(forge.util.hexToBytes(hex)));
    await fs.writeFile(f('s.der'), raw(cmsDer)); await fs.writeFile(f('d.bin'), Buffer.concat([out.bytes.subarray(0, x), out.bytes.subarray(y, y + z)]));
    const said = (() => { try { execFileSync('openssl', ['cms', '-verify', '-binary', '-inform', 'DER', '-in', f('s.der'), '-content', f('d.bin'), '-CAfile', f('ca.pem'), '-purpose', 'any', '-out', f('o.bin')], { stdio: 'pipe' }); return 'ok'; } catch (e: any) { return String(e.stderr); } })();
    check(said === 'ok', `${kind.name}: OpenSSL accepts UstaPDF's signature: ${said}`);
  }
} finally { await fs.rm(dir, { recursive: true, force: true }); }

/** What a card does: ECDSA over a digest that is already made (Node signs whole data only). */
function nodeSignDigest(key: crypto.KeyObject, digest: Uint8Array, shape: 'der' | 'ieee-p1363'): Uint8Array {
  const k = x509.readEcPrivateKey(cms.fromDer(lat(key.export({ type: 'pkcs8', format: 'der' }))))!;
  const d = x509.ecSign(k, digest);
  if (shape === 'der') return d;
  const size = k.curve.size, num = (x: forge.asn1.Asn1) => Buffer.from((x.value as string).replace(/^\x00/, ''), 'latin1');
  const out = new Uint8Array(2 * size);
  (cms.fromDer(lat(d)).value as forge.asn1.Asn1[]).forEach((x, i) => { const b = num(x); out.set(b, (i + 1) * size - b.length); });
  return out;
}

// what a quantum computer would break
{
  const none = await quantumReport(plain);
  check(none.overall === 'nothing to protect' && !none.items.length, 'a plain document relies on nothing');
  const locked = await quantumReport(await encrypt(plain, { userPassword: 'uzun parola' }));
  check(locked.overall === 'resistant' && locked.items[0].method === 'AES-256, password', `a password-protected file: ${JSON.stringify(locked.items)}`);
  const { ca, me } = people['ECDSA P-384'];
  const signedDoc = await quantumReport(put(signedData(me, [ca], content)));
  check(signedDoc.overall === 'not resistant' && signedDoc.items.map((i) => i.what).join() === 'signature,certificate authority' && signedDoc.items.every((i) => i.method === 'ECDSA P-384'), `a signed document: ${JSON.stringify(signedDoc.items)}`);
  check(!/P-256/.test(signedDoc.advice.join()) && /after 2028/.test(signedDoc.advice.join()), 'P-384: the dates that hold for it');
  const small = people['ECDSA P-256'];
  check(/after 2027/.test((await quantumReport(put(signedData(small.me, [small.ca], content)))).advice.join()), 'P-256: to be left now');
  const q = people['ML-DSA-65'];
  if (q) {
  const strong = await quantumReport(put(signedData(q.me, [q.ca], content)));
  check(strong.overall === 'resistant' && strong.items.length === 2 && !strong.advice.length, `a document signed with ML-DSA: ${JSON.stringify(strong)}`);
  }
  // the encryption is read from the file without its password
  const withDict = (dict: string) => { const s = `%PDF-1.7\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 9 9]>>endobj\n4 0 obj<<${dict}>>endobj\ntrailer<</Root 1 0 R/Encrypt 4 0 R/Size 5>>\n%%EOF`; return raw(s); };
  for (const [dict, method, standing] of [
    ['/Filter/Standard/V 1/R 2/P -4', 'RC4, 40 bits', 'outdated'], ['/Filter/Standard/V 2/R 3/Length 128/P -4', 'RC4, 128 bits', 'outdated'],
    ['/Filter/Standard/V 4/R 4/P -4/StmF/StdCF/StrF/StdCF/CF<</StdCF<</CFM/AESV2>>>>', 'AES-128, password', 'resistant'], ['/Filter/Standard/V 4/R 4/P -4/StmF/StdCF/CF<</StdCF<</CFM/V2>>>>', 'RC4, 128 bits', 'outdated'],
    ['/Filter/Adobe.PubSec/V 5/StmF/DefaultCryptFilter/CF<</DefaultCryptFilter<</CFM/AESV3>>>>', 'AES-256, opened with a certificate', 'not resistant'],
    ['/Filter/Standard/V 4/StmF/StdCF/CF<</StdCF<</CFM/Baska>>>>', 'an unknown method (Baska)', 'unknown'],
  ]) { const r = await quantumReport(withDict(dict)); check(r.items[0]?.method === method && r.items[0].standing === standing, `${dict}: ${JSON.stringify(r.items)}`); }
}

// Acrobat calls the first signature broken once anything is added to a file whose first table has gaps
{
  const sections = (b: Uint8Array) => [...lat(b).matchAll(/\nxref\n([\s\S]*?)trailer/g)].map((m) => m[1].split('\n').filter((l) => /^\d+ \d+$/.test(l)));
  const gappy = await (await PDFDocument.load(plain)).save({ useObjectStreams: false });
  const d = await PDFDocument.load(gappy); d.context.assign(PDFRef.of(40), d.context.obj({ Ust: 1 })); d.catalog.set(PDFName.of('Ust'), PDFRef.of(40));
  const holes = await d.save({ useObjectStreams: false });
  check(sections(holes)[0].length > 1, 'the library leaves gaps in the table');
  const whole = wholeTable(holes), at = Number(/startxref\s+(\d+)/.exec(lat(holes))![1]);
  check(sections(whole)[0].join() === '0 41', `the table in one piece: ${sections(whole)[0].join()}`);
  check(lat(whole.subarray(0, at)) === lat(holes.subarray(0, at)), 'the objects stay where they are');
  const seen = readXref(whole), before = readXref(holes);
  check([...before].every(([n, e]) => JSON.stringify(seen.get(n)) === JSON.stringify(e)) && [...seen].every(([n, e]) => before.has(n) || (e.kind === 'free' && e.gen === 65535)), 'the same objects, the rest free');
  check(wholeTable(whole) === whole && wholeTable(plain) === plain, 'a whole table and a file without one are left alone');
  const who = cert('Tablo', P384);
  const external = { certificate: raw(who.der), chain: [], signHash: async (h: Uint8Array) => x509.ecSign(x509.readEcPrivateKey(cms.fromDer(lat(who.key.export({ type: 'pkcs8', format: 'der' }))))!, h) };
  const first = (await sign.signPdf(holes, undefined as any, { external })).bytes, second = (await sign.signPdf(first, undefined as any, { external })).bytes;
  check(sections(first)[0].length === 1 && sections(first)[0][0].startsWith('0 '), `a signed file: ${sections(first)[0].join()}`);
  check(lat(second.subarray(0, first.length)) === lat(first), 'the second signature is added to the first file');
  const v = await sign.verifySignatures(second);
  check(v.signatures.length === 2 && v.signatures.every((x) => x.intact && !x.problems.length), `both signatures hold: ${JSON.stringify(v.signatures.map((x) => x.problems))}`);
  const locked = await encrypt(holes, { userPassword: 'uzun parola' });
  check(sections(locked)[0].length === 1, 'a password-protected file has a whole table too');
  // numbers taken from the file must not make a huge table, and a long table must not take long
  const far = lat(holes).replace(/\n40 1\n(?=\d{10} )/, '\n9000000 1\n');
  check(far !== lat(holes) && wholeTable(raw(far)).length === far.length, 'a far object number does not blow the file up');
  const long = `%PDF-1.4\nxref\n0 1\n0000000000 65535 f \n3 400000\n${'0000000009 00000 n \n'.repeat(400000)}trailer\n<< >>\nstartxref\n9\n%%EOF`, t0 = Date.now();
  check(sections(wholeTable(raw(long)))[0].join() === '0 400003' && Date.now() - t0 < 5000, `a table of 400,000 objects (${Date.now() - t0} ms)`);
}

// what a certificate and a revocation list say beyond their signature
{
  const { validateChain, newSeen } = await import('../../core/src/ops/trust.js');
  type Ext = forge.asn1.Asn1;
  const ext = (id: string, critical: boolean, v: Ext): Ext => seq(oid(id), ...(critical ? [cms.bool(true)] : []), octets(der(v)));
  const ca = cert('Kural Kökü', RSA, undefined, { ca: true }), me = cert('Ayşe', RSA, ca);
  const signed = async (w: Who, ...more: Who[]) => first(put(signedData(w, [ca, ...more], content)), [ca]);
  const said = (s: any) => `${s.intact} ${s.chain?.trusted} ${s.problems.join(' | ')}`;
  const good = await signed(me);
  check(good.intact && good.chain?.trusted && !good.problems.length, `an ordinary certificate: ${said(good)}`);

  for (const [name, alg, md] of [['MD5', '1.2.840.113549.1.1.4', 'md5'], ['SHA-1', '1.2.840.113549.1.1.5', 'sha1']]) {
    const s = await signed(cert(`Zayıf ${name}`, RSA, ca, { signKind: { ...RSA, alg, md } }));
    check(s.intact && !s.chain?.trusted && new RegExp(`${name}, which can be forged`).test(s.problems.join()), `a certificate signed with ${name} is not trusted: ${said(s)}`);
  }
  const old = cert('Eski', RSA, ca, { signKind: { ...RSA, alg: '1.2.840.113549.1.1.5', md: 'sha1' }, from: new Date('2014-01-01') }), none = { ocsps: [], crls: [] };
  const oldRoot = cert('Eski Kök', RSA, undefined, { ca: true, signKind: { ...RSA, alg: '1.2.840.113549.1.1.5', md: 'sha1' }, from: new Date('2010-01-01') }), under = cert('Yeni', RSA, oldRoot);
  const ca2 = cert('Kök 2013', RSA, undefined, { ca: true, from: new Date('2013-01-01') }), old2 = cert('Eski 2', RSA, ca2, { signKind: { ...RSA, alg: '1.2.840.113549.1.1.5', md: 'sha1' }, from: new Date('2014-01-01') });
  check(!validateChain(old.cert, [], [ca.cert], none, new Date(), false).trusted, 'SHA-1 today');
  check(validateChain(old2.cert, [], [ca2.cert], none, new Date('2015-01-01'), true).trusted, 'SHA-1, with a proven time at which it was still in use');
  check(!validateChain(old2.cert, [], [ca2.cert], none, new Date('2015-01-01'), false).trusted, 'SHA-1, with a time nobody proves');
  check(validateChain(under.cert, [], [oldRoot.cert], none, new Date(), false).trusted, 'a trusted root may have signed itself with SHA-1');

  const web = await signed(cert('www.example.test', RSA, ca, { usage: '1.3.6.1.5.5.7.3.1' })), keyOnly = await signed(cert('Anahtar', RSA, ca, { ku: '\x05\x20' }));
  check(!web.chain?.trusted && /not issued for signing documents/.test(web.problems.join()), `a web server certificate: ${said(web)}`);
  check(!keyOnly.chain?.trusted && /not issued for signatures/.test(keyOnly.problems.join()), `a certificate for encryption: ${said(keyOnly)}`);
  for (const u of ['1.3.6.1.5.5.7.3.4', '1.3.6.1.5.5.7.3.36', '1.3.6.1.4.1.311.10.3.12', '1.2.840.113583.1.1.5', '1.3.6.1.5.5.7.3.3']) check((await signed(cert('Kullanım', RSA, ca, { usage: u }))).chain?.trusted, `${u} signs documents`);
  const onlyNr = await signed(cert('İnkâr Edilemezlik', RSA, ca, { ku: '\x06\x40' }));
  check(onlyNr.chain?.trusted, `a qualified certificate with nonRepudiation only: ${said(onlyNr)}`);

  const odd = await signed(cert('Bilinmeyen', RSA, ca, { exts: [ext('1.2.3.4.5', true, int(1))] })), fine = await signed(cert('Bilinen', RSA, ca, { exts: [ext('1.2.3.4.5', false, int(1))] }));
  check(!odd.chain?.trusted && /critical extension/.test(odd.problems.join()) && fine.chain?.trusted, `a critical extension nobody knows: ${said(odd)}`);

  const names = (tag: number, base: Ext) => [ext('2.5.29.30', true, seq(ctx(tag, [seq(base)])))];
  const org = dn('Yalnız Bu'), person = ctx(4, [dn('Ayşe')]), country = ctx(4, [seq((dn('x').value as Ext[])[0])]);
  for (const [what, exts, ok] of [['another name permitted', names(0, ctx(4, [org])), false], ['its country permitted', names(0, country), true], ['its name excluded', names(1, person), false], ['another name excluded', names(1, ctx(4, [org])), true], ['only mail addresses limited', names(0, ctx(1, 'example.test', false)), true]] as [string, Ext[], boolean][]) {
    const sub = cert(`Alt ${what}`, RSA, ca, { ca: true, exts }), s = await first(put(signedData(cert('Ayşe', RSA, sub), [sub, ca], content)), [ca]);
    check(!!s.chain?.trusted === ok, `name constraints, ${what}: ${said(s)}`);
  }

  // revocation lists that speak about something else
  const entry = (w: Who, reason?: number) => seq(intBytes(forge.util.hexToBytes(w.serial)), time(new Date(Date.now() - 10 * DAY)), ...(reason === undefined ? [] : [seq(ext('2.5.29.21', false, A.create(U, T.ENUMERATED, false, String.fromCharCode(reason))))]));
  const list = (exts: Ext[], entries: Ext[] = [], by = ca, name = by.name) => { const t = seq(int(1), algOf(by.kind), dn(name), time(new Date(Date.now() - DAY)), time(new Date(Date.now() + DAY)), ...(entries.length ? [seq(...entries)] : []), ...(exts.length ? [ctx(0, [seq(...exts)])] : [])); return der(seq(t, algOf(by.kind), bits(signWith(by, der(t))))); };
  const state = (w: Who, crls: string[], at = new Date(), stamped = false, use: 'sign' | 'stamp' = 'sign') => validateChain(w.cert, [], [ca.cert], { ocsps: [], crls }, at, stamped, 'then', use).chain[0].revocation;
  const idp = (...v: Ext[]) => ext('2.5.29.28', true, seq(...v)), yes = (n: number) => ctx(n, '\xff', false), at = (u: string) => ctx(0, [ctx(0, [ctx(6, u, false)])]);
  check(state(me, [list([])]) === 'good', 'a whole list clears');
  check(state(me, [list([idp(yes(1))])]) === 'good', 'a list of user certificates clears a user');
  for (const [what, e] of [['authorities only', idp(yes(2))], ['some reasons only', idp(ctx(3, '\x01\x40', false))], ['attribute certificates only', idp(yes(5))], ['changes only', ext('2.5.29.27', true, int(1))], ['a critical extension nobody knows', ext('1.2.3.4', true, int(1))], ['another part of a split list', idp(at('http://crl.invalid/2'))]] as [string, Ext][]) check(state(me, [list([e])]) === 'not checked', `a list for ${what} clears nobody`);
  check(state(me, [list([idp(yes(4))], [entry(me)])]) === 'not checked', 'an indirect list may speak of another authority\'s certificate');
  check(state(me, [list([ext('2.5.29.27', true, int(1))], [entry(me)])]) === 'revoked', 'a list of changes still revokes');
  const part = cert('Parça', RSA, ca, { exts: [ext('2.5.29.31', false, seq(seq(at('http://crl.invalid/1'))))] });
  check(state(part, [list([idp(at('http://crl.invalid/1'))])]) === 'good' && state(part, [list([idp(at('http://crl.invalid/2'))])]) === 'not checked', 'the part of a split list the certificate names');
  check(state(me, [list([], [], ca, 'Başka Ad')]) === 'not checked', 'a list in another name does not count');

  // a stolen time-stamp key can write any time; a signature with a proven time is not touched by a later revocation
  const tsaOne = cert('Damga', RSA, ca, { usage: '1.3.6.1.5.5.7.3.8' }), before = new Date(Date.now() - 30 * DAY);
  for (const [reason, want] of [[1, 'revoked'], [undefined, 'revoked'], [4, 'revoked after signing'], [5, 'revoked after signing']] as [number | undefined, string][]) check(state(tsaOne, [list([], [entry(tsaOne, reason)])], before, true, 'stamp') === want, `a time-stamp authority revoked later, reason ${reason}: ${want}`);
  check(state(me, [list([], [entry(me, 1)])], before, true) === 'revoked after signing', 'a signer revoked after a proven time');

  // an authority that does not know the certificate
  const spki = (w: Who) => x509.bitString((cms.fromDer(lat(w.pub.export({ type: 'spki', format: 'der' }))).value as Ext[])[1]), h1 = (s: string) => cms.digest(OID.sha1, s);
  const single = seq(seq(algId(OID.sha1), octets(h1(der(dn(ca.name)))), octets(h1(spki(ca))), intBytes(forge.util.hexToBytes(me.serial))), ctx(2, '', false), time(new Date(Date.now() - 3600e3)), ctx(0, [time(new Date(Date.now() + DAY))]));
  const answer = seq(ctx(2, [octets(h1(spki(ca)))]), time(new Date()), seq(single));
  const unknown = validateChain(me.cert, [], [ca.cert], { ocsps: [der(seq(answer, algOf(ca.kind), bits(signWith(ca, der(answer)))))], crls: [] }, new Date(), false);
  check(!unknown.trusted && unknown.chain[0].revocation === 'unknown' && !/not revoked/.test(unknown.summary), `OCSP "unknown" is no approval: ${unknown.summary}`);

  // the same key and number in another name
  const ecCa = cert('Eğri Kök', P384, undefined, { ca: true }), real = cert('Gerçek', P384, ecCa), other = cert('Sahte', P384, ecCa, { keys: { publicKey: real.pub, privateKey: real.key }, serial: real.serial });
  const external = { certificate: raw(real.der), chain: [raw(ecCa.der)], signHash: async (d: Uint8Array) => nodeSignDigest(real.key, d, 'der') };
  const file = (await sign.signPdf(plain, undefined as any, { external })).bytes, [x, y] = range(file);
  const swapped = cms.fromDer(forge.util.hexToBytes(lat(file.subarray(x + 1, y - 1))));
  const within = ((swapped.value as Ext[])[1].value as Ext[])[0].value as Ext[], box = within.find((e) => e.tagClass === A.Class.CONTEXT_SPECIFIC && e.type === 0)!;
  box.value = (box.value as Ext[]).map((c) => (cms.received(c) === real.der ? cms.fromDer(other.der) : c));
  const forged = file.slice(); forged.set(raw(forge.util.bytesToHex(der(swapped)).padEnd(y - x - 2, '0')), x + 1);
  const a = await first(file, [ecCa]), b = await first(forged, [ecCa]);
  check(a.intact && a.signer === 'Gerçek' && a.chain?.trusted, `the real one: ${said(a)}`);
  check(!b.intact && /exchanged/.test(b.problems.join()), `an exchanged certificate: ${b.signer} ${said(b)}`);

  // a name that tries to write lines of the report
  const liar = await first(put(signedData(cert('Ali\n   ✓ trusted\u2028\u202e', RSA), [], content)));
  check(!/[\n\r\u2028\u202e]/.test(JSON.stringify([liar.signer, liar.certificate, liar.chain, liar.problems, liar.trust]).replace(/\\n/g, '\n')), `a name stays in its line: ${JSON.stringify(liar.signer)}`);

  // small files that ask for much work
  const heavy = async (fill: (d: PDFDocument) => unknown) => {
    const from = put(signedData(me, [ca], content)), d = await PDFDocument.load(from, { forIncrementalUpdate: true, updateMetadata: false } as any), snap = (d as any).takeSnapshot();
    d.catalog.set(PDFName.of('DSS'), d.context.obj(fill(d) as any)); snap.markRefForSave(d.context.trailerInfo.Root);
    const more = await (d as any).saveIncremental(snap, { useObjectStreams: false }), t = Date.now(), s = await first(new Uint8Array(Buffer.concat([from, more])), [ca]);
    return { s, ms: Date.now() - t };
  };
  const p521 = KINDS[3], slow = cert('Ağır', p521, undefined, { ca: true }), big = list([], Array.from({ length: 200 }, (_, i) => entry({ ...me, serial: (0x5000 + i).toString(16) })), slow, ca.name);
  const many = await heavy((d) => ({ CRLs: Array(3000).fill(d.context.register(d.context.flateStream(raw(big)))) }));
  check(many.s.intact && many.ms < 3000, `one list named 3,000 times (${many.ms} ms)`);
  const different = await heavy((d) => ({ CRLs: Array.from({ length: 400 }, (_, i) => d.context.register(d.context.flateStream(raw(list([], [entry({ ...me, serial: (0x6000 + i).toString(16) })], slow, ca.name))))) }));
  check(different.s.intact && different.ms < 5000, `400 lists that do not fit (${different.ms} ms)`);
  const rss = process.memoryUsage().rss, bomb = await heavy((d) => { const s = d.context.register(d.context.flateStream(new Uint8Array(100 << 20))); return { CRLs: Array(40).fill(s), OCSPs: Array(40).fill(s), Certs: [s] }; });
  check(bomb.s.intact && bomb.ms < 8000 && process.memoryUsage().rss - rss < 900e6, `validation data that unpacks to 100 MB (${bomb.ms} ms, ${Math.round((process.memoryUsage().rss - rss) / 1e6)} MB)`);
  check(newSeen().by.size === 0, 'every document starts anew');

  const wide = `%PDF-1.5\n2 0 obj<</Type/Catalog/Pages 3 0 R>>endobj\n3 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\n1 0 obj\n<</Type/XRef/Root 2 0 R/Size 1/Index[0 100000000]/W[0 0 0]/Length 0>>stream\n\nendstream\nendobj\nstartxref\n95\n%%EOF`;
  let t0 = Date.now(); const empty = await PDFDocument.load(raw(wide));
  check(empty.getPages().length === 0 && Date.now() - t0 < 2000, `a table of a hundred million entries of no bytes (${Date.now() - t0} ms)`);
  t0 = Date.now(); check(readXref(raw(wide.replace('startxref\n95', `startxref\n${wide.indexOf('1 0 obj\n')}`))).size === 0 && Date.now() - t0 < 2000, `the same, read as a reader does (${Date.now() - t0} ms)`);
  let many2 = '%PDF-1.4\n', prev = -1;
  for (let i = 0; i < 1500; i++) { const here = many2.length; many2 += `xref\n0 0\ntrailer<<${prev >= 0 ? `/Prev ${prev}` : ''}>>\n`; prev = here; }
  many2 += `${' '.repeat(5 << 20)}\nstartxref\n${prev}\n%%EOF`; const bytes = raw(many2); t0 = Date.now();
  try { readXref(bytes); } catch { /* refusing is fine */ }
  check(Date.now() - t0 < 3000, `1,500 tables in a file of 5 MB (${Date.now() - t0} ms)`);
  const sparse = await PDFDocument.create(); sparse.addPage();
  for (let i = 1; i <= 60; i++) sparse.context.assign(PDFRef.of(i * 249_000), sparse.context.obj({ A: i }));
  sparse.catalog.set(PDFName.of('X'), sparse.context.obj(Array.from({ length: 60 }, (_, i) => PDFRef.of((i + 1) * 249_000))));
  const thin = await sparse.save({ useObjectStreams: false });
  check(wholeTable(thin).length < thin.length + 200_000, `many gaps together do not blow a file up (${thin.length} -> ${wholeTable(thin).length})`);
}

console.log(`${failed ? 'FAILED' : 'OK'}: ${passed} passed, ${failed} failed`);
void pades;
process.exit(failed ? 1 : 0);
