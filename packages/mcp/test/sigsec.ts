/*
 * Security tests for signature verification. Each attack file is built here and must be refused;
 * the ordinary cases next to it (a second signature, a time-stamp, validation data) must still pass.
 * Called from run.ts with its call/check helpers.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import forge from 'node-forge';
import { PDFArray, PDFDict, PDFDocument, PDFRef, PDFName } from '@cantoo/pdf-lib';
import { pades } from '@ustapdf/core';
import type { ToolContext, ToolResult } from '@ustapdf/core';
import { validateChain } from '../../core/src/ops/trust.js';

type Call = (name: string, args?: Record<string, unknown>, expectError?: boolean) => Promise<ToolResult>;
type Check = (cond: boolean, msg: string) => void;
type Made = { cert: forge.pki.Certificate; key: forge.pki.rsa.PrivateKey };

const A = forge.asn1, U = A.Class.UNIVERSAL, T = A.Type;
const lat = (b: Uint8Array) => Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('latin1');
const raw = (s: string) => new Uint8Array(Buffer.from(s, 'latin1'));
const SHA256_RSA = '1.2.840.113549.1.1.11';

/** A certificate. `ca`: basicConstraints cA; `pathLen`; `certSign`: keyUsage keyCertSign (default: as `ca`). */
function mk(cn: string, issuer: Made | undefined, o: { ca?: boolean; pathLen?: number; certSign?: boolean; serial: string; extra?: any[]; e?: number; from?: Date; to?: Date }): Made {
  const keys = forge.pki.rsa.generateKeyPair({ bits: 2048, e: o.e ?? 0x10001 });
  const c = forge.pki.createCertificate();
  c.publicKey = keys.publicKey;
  c.serialNumber = o.serial;
  c.validity.notBefore = o.from ?? new Date(Date.now() - 86400e3);
  c.validity.notAfter = o.to ?? new Date(Date.now() + 365 * 86400e3);
  c.setSubject([{ name: 'commonName', value: forge.util.encodeUtf8(cn) }, { name: 'countryName', value: 'TR' }]);
  c.setIssuer((issuer?.cert ?? c).subject.attributes);
  const certSign = o.certSign ?? !!o.ca;
  c.setExtensions([
    { name: 'basicConstraints', cA: !!o.ca, ...(o.pathLen !== undefined ? { pathLenConstraint: o.pathLen } : {}) },
    { name: 'keyUsage', keyCertSign: certSign, cRLSign: certSign, digitalSignature: true, nonRepudiation: !o.ca },
    { name: 'subjectKeyIdentifier' }, ...(o.extra ?? []),
  ]);
  c.sign(issuer?.key ?? keys.privateKey, forge.md.sha256.create());
  return { cert: c, key: keys.privateKey };
}
const p12 = (who: Made, chain: Made[] = []) => Buffer.from(forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(who.key, [who.cert, ...chain.map((c) => c.cert)], 'pw', { algorithm: '3des' })).getBytes(), 'binary').toString('base64');
const gt = (d: Date) => A.create(U, T.GENERALIZEDTIME, false, A.dateToGeneralizedTime(d));
const utc = (d: Date) => A.create(U, T.UTCTIME, false, A.dateToUtcTime(d));
const signDer = (key: forge.pki.rsa.PrivateKey, tbs: forge.asn1.Asn1) => { const md = forge.md.sha256.create(); md.update(pades.der(tbs)); return A.create(U, T.BITSTRING, false, '\x00' + key.sign(md)); };

/** RFC 3161 time-stamp authority with the given certificate (as run.ts's mockTsa). */
function tsaHttp(tsa: Made) {
  let n = 0;
  return async (body: Uint8Array) => {
    const k = pades.fromDer(lat(body)).value as forge.asn1.Asn1[];
    const nonce = k.find((x, i) => i > 1 && x.type === T.INTEGER);
    const tst = pades.seq(pades.int(1), pades.oid('1.2.3.4.1'), k[1], pades.int(++n), gt(new Date()), ...(nonce ? [nonce] : []));
    const tok = pades.buildSignedData({ key: tsa.key, cert: tsa.cert, eContent: { type: pades.OID.tstInfo, der: pades.der(tst) } } as any);
    return raw(pades.der(pades.seq(pades.seq(pades.int(0)), pades.fromDer(tok.der))));
  };
}

/** A CRL of `issuer` that lists `serial` as revoked at `when`. */
function crlOf(issuer: Made, serial: string, when: Date): Uint8Array {
  const tbs = pades.seq(
    pades.int(1), pades.algId(SHA256_RSA), forge.pki.distinguishedNameToAsn1(issuer.cert.subject), utc(new Date(Date.now() - 3600e3)), utc(new Date(Date.now() + 86400e3)),
    pades.seq(pades.seq(pades.intBytes(forge.util.hexToBytes(serial)), utc(when))),
  );
  return raw(pades.der(pades.seq(tbs, pades.algId(SHA256_RSA), signDer(issuer.key, tbs))));
}

/** The same signed structure, the length of its signed part written with a byte too many: read alike, other bytes. */
function reEncoded(derStr: string): string {
  const at = derStr.charCodeAt(1) & 0x80 ? 2 + (derStr.charCodeAt(1) & 0x7f) : 2, l = derStr.charCodeAt(at + 1), n = l & 0x80 ? l & 0x7f : 0;
  const len = n ? derStr.slice(at + 2, at + 2 + n) : String.fromCharCode(l);
  const body = `\x30${String.fromCharCode(0x80 | (len.length + 1))}\x00${len}${derStr.slice(at + 2 + n)}`;
  return `\x30\x82${String.fromCharCode(body.length >> 8, body.length & 255)}${body}`;
}

/** An OCSP response "good" for `cert`, signed by `responder` (whose certificate is included). */
function ocspOf(cert: forge.pki.Certificate, issuer: Made, responder: Made, thisUpdate: Date, nextUpdate?: Date): Uint8Array {
  const sha1 = (s: string) => forge.md.sha1.create().update(s).digest().getBytes();
  const keyHash = (c: forge.pki.Certificate) => sha1(pades.der(forge.pki.publicKeyToRSAPublicKey(c.publicKey as forge.pki.rsa.PublicKey)));
  const certId = pades.seq(pades.algId(pades.OID.sha1), pades.octets(sha1(pades.der(forge.pki.distinguishedNameToAsn1(cert.issuer)))), pades.octets(keyHash(issuer.cert)), pades.intBytes(forge.util.hexToBytes(cert.serialNumber)));
  const single = pades.seq(certId, pades.ctx(0, '', false), gt(thisUpdate), ...(nextUpdate ? [pades.ctx(0, [gt(nextUpdate)])] : []));
  const tbs = pades.seq(pades.ctx(2, [pades.octets(keyHash(responder.cert))]), gt(thisUpdate), pades.seq(single));
  const basic = pades.seq(tbs, pades.algId(SHA256_RSA), signDer(responder.key, tbs), pades.ctx(0, [pades.seq(forge.pki.certificateToAsn1(responder.cert))]));
  return raw(pades.der(pades.seq(A.create(U, T.ENUMERATED, false, '\x00'), pades.ctx(0, [pades.seq(pades.oid(pades.OID.ocspBasic), pades.octets(pades.der(basic)))]))));
}

/** The one /ByteRange [0 a b c] of a file signed once. */
function byteRange(bytes: Uint8Array) {
  const s = lat(bytes);
  const at = s.lastIndexOf('/ByteRange');
  const m = /\/ByteRange\s*\[\s*0\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(s.slice(at, at + 100))!;
  return { at, text: m[0], a: Number(m[1]), b: Number(m[2]), c: Number(m[3]) };
}

/** Put another signature value into a signed file's /Contents (it is the part the signature does not cover). */
function withContents(bytes: Uint8Array, derStr: string): Uint8Array {
  const { a, b } = byteRange(bytes);
  const hex = forge.util.bytesToHex(derStr);
  if (hex.length > b - a - 2) throw new Error('signature value does not fit');
  const out = bytes.slice();
  out.set(raw(hex.padEnd(b - a - 2, '0')), a + 1);
  return out;
}

/**
 * Signature wrapping: P1 | <Contents> | P2 becomes P1 | <Contents> + a second /ByteRange + new objects | P2.
 * The second /ByteRange (the last key wins) names the moved P2, so the same bytes are hashed and the
 * range still ends at the end of the file; what sits between is unsigned.
 */
function wrap(bytes: Uint8Array, range: (a: number, b: number, c: number) => string, evil: string, free: number): Uint8Array {
  const { a, b, c } = byteRange(bytes);
  const p1 = bytes.subarray(0, a), contents = bytes.subarray(a, b), p2 = bytes.subarray(b);
  let insert = '', nb = b;
  for (let i = 0; i < 8; i++) {
    insert = ` /ByteRange ${range(a, nb, c)}\n>>\nendobj\n${evil}${free} 0 obj\n<< /Wrapped <00>`;
    if (b + insert.length === nb) break;
    nb = b + insert.length;
  }
  return new Uint8Array(Buffer.concat([p1, contents, raw(insert), p2]));
}

/** Append an incremental update: the objects, a cross-reference section and a trailer with /Prev. */
function update(bytes: Uint8Array, root: PDFRef, objects: [number, string][]): Uint8Array {
  const prev = Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(lat(bytes.subarray(bytes.length - 64)))![1]);
  let body = '\n';
  const rows: string[] = [];
  for (const [num, text] of objects) {
    rows.push(`${num} 1\n${String(bytes.length + body.length).padStart(10, '0')} 00000 n \n`);
    body += `${num} 0 obj\n${text}\nendobj\n`;
  }
  const xref = bytes.length + body.length;
  body += `xref\n0 1\n0000000000 65535 f \n${rows.join('')}trailer\n<< /Size ${Math.max(...objects.map((o) => o[0])) + 1} /Root ${root} /Prev ${prev} >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.concat([bytes, raw(body)]));
}
/** The (first) content stream of a page. */
const contentOf = (d: PDFDocument): PDFRef => { const c = d.getPage(0).node.get(PDFName.of('Contents')); return (c instanceof PDFRef && !(d.context.lookup(c) instanceof PDFArray) ? c : (d.getPage(0).node.lookup(PDFName.of('Contents'), PDFArray).get(0))) as PDFRef; };
const stream = (dict: string, data: string) => `<< ${dict} /Length ${data.length} >>\nstream\n${data}\nendstream`;
/** A dictionary written again with some entries replaced or added. */
const redefine = (d: PDFDict, set: Record<string, string>) => `<< ${[...d.entries().filter(([k]) => !(k.decodeText() in set)).map(([k, v]) => `${k} ${v}`), ...Object.entries(set).map(([k, v]) => `/${k} ${v}`)].join(' ')} >>`;

/** Integer cube root, rounded up. */
function cbrtUp(n: bigint): bigint {
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / 3) + 1);
  for (;;) { const y = (2n * x + n / (x * x)) / 3n; if (y >= x) break; x = y; }
  while (x * x * x < n) x++;
  return x;
}

export async function sigSecTests(call: Call, check: Check, ctx: ToolContext, out: string) {
  const http0 = ctx.http;
  const tsa0 = ctx.tsa;
  const file = async (name: string, bytes: Uint8Array) => { const p = path.join(out, name); await fs.writeFile(p, bytes); return p; };
  const verify = async (name: string, bytes: Uint8Array, roots?: string[]) => {
    const r = await call('verify_signatures', { doc: await file(name, bytes), ...(roots ? { trustedRoots: roots } : {}) });
    return { text: r.text, sigs: ((r.data as any)?.signatures ?? []) as any[], summary: String((r.data as any)?.summary ?? '') };
  };
  const signed = async (name: string, who: string, args: Record<string, unknown> = {}) => {
    await call('text_to_pdf', { text: 'Sözleşme bedeli 1.000 TL', name });
    await call('sign_pdf', { certificateBase64: who, password: 'pw', ...args });
    return ctx.ws.get().bytes.slice();
  };

  // ---------------------------------------------------------------- certificates
  const aia = { id: '1.3.6.1.5.5.7.1.1', value: pades.der(pades.seq(pades.seq(pades.oid(pades.OID.ocsp), pades.ctx(6, 'http://ocsp.test/', false)))) };
  const crlDp = { name: 'cRLDistributionPoints', altNames: [{ type: 6, value: 'http://crl.test/ara.crl' }] };
  const root = mk('Sec Kök', undefined, { ca: true, serial: '01' });
  const inter = mk('Sec Ara', root, { ca: true, serial: '02' });
  const leaf = mk('Sec İmzacı', inter, { serial: '0c01', extra: [crlDp] });
  const leafOcsp = mk('Sec OCSP İmzacı', inter, { serial: '0c02', extra: [aia] });
  const rootPem = await file('sec-kok.pem', raw(forge.pki.certificateToPem(root.cert)));
  const goodTsa = mk('Sec TSA', root, { serial: '0d01', extra: [{ name: 'extKeyUsage', timeStamping: true, critical: true }] });
  const strangerTsa = mk('Yabancı TSA', undefined, { serial: '0d02', extra: [{ name: 'extKeyUsage', timeStamping: true, critical: true }] });
  const noEkuTsa = mk('Sec TSA (yetkisiz)', root, { serial: '0d03' });
  const leafP12 = p12(leaf, [inter]);
  let stamp = tsaHttp(goodTsa);
  let crl: Uint8Array | undefined, ocsp: Uint8Array | undefined;
  ctx.http = async (url: string, body?: Uint8Array, type?: string) => {
    if (type === 'application/timestamp-query' && body) return stamp(body);
    if (type === 'application/ocsp-request' && ocsp) return ocsp;
    if (!body && url === 'http://crl.test/ara.crl' && crl) return crl;
    throw new Error(`offline test: ${url}`);
  };

  try {
    // ---------------------------------------------------------------- 1. signature wrapping, /ByteRange
    {
      const base = await signed('sec-sarma.pdf', leafP12);
      await call('close_document');
      const d = await PDFDocument.load(base, { updateMetadata: false });
      const free = d.context.largestObjectNumber + 1;
      const contentRef = contentOf(d);
      const evil = `${contentRef.objectNumber} 0 obj\n${stream('', 'BT /F1 24 Tf 50 700 Td (Bedel 9.000.000 TL) Tj ET')}\nendobj\n`;
      const ok = await verify('sec-sarma-0.pdf', base, [rootPem]);
      check(ok.sigs.length === 1 && ok.sigs[0].intact && ok.sigs[0].coversWholeDocument && ok.sigs[0].chain?.trusted, `the untouched signed file verifies and chains to the root${ok.sigs[0]?.intact ? '' : `: ${ok.text}`}`);

      const w = await verify('sec-sarma-1.pdf', wrap(base, (a, b, c) => `[0 ${a} ${b} ${c}]`, evil, free));
      check(w.sigs.length === 1 && !w.sigs[0].intact && !w.sigs[0].coversWholeDocument && /byte range.*not exactly the signature value/.test(w.text), `signature wrapping (objects in the gap, the signed bytes unchanged) is refused: ${w.sigs[0]?.problems?.[0]}`);
      const six = await verify('sec-sarma-2.pdf', wrap(base, (a, b, c) => `[0 ${a} ${b} 10 ${b + 10} ${c - 10}]`, evil, free));
      check(six.sigs.length === 1 && !six.sigs[0].intact && /names 3 part/.test(six.text), 'a /ByteRange of six numbers is refused');
      const off = await verify('sec-sarma-3.pdf', wrap(base, (a, b, c) => `[1 ${a - 1} ${b} ${c}]`, evil, free));
      check(off.sigs.length === 1 && !off.sigs[0].intact && /does not start at the beginning/.test(off.text), 'a /ByteRange that does not start at 0 is refused');
      // the gap is longer than the /Contents string (the file itself is untouched but for the number)
      const br = byteRange(base);
      const longer = base.slice();
      longer.set(raw(`[0 ${br.a} ${br.b + 1} ${br.c - 1}]`.padEnd(br.text.length - '/ByteRange '.length, ' ')), br.at + '/ByteRange '.length);
      const gap = await verify('sec-sarma-4.pdf', longer);
      check(gap.sigs.length === 1 && !gap.sigs[0].intact && /not exactly the signature value/.test(gap.text), 'a gap that is more than the /Contents string is refused');
    }

    // ---------------------------------------------------------------- 2. incremental updates after signing
    {
      const base = await signed('sec-ek.pdf', leafP12);
      const d = await PDFDocument.load(base, { updateMetadata: false });
      const rootRef = d.context.trailerInfo.Root as PDFRef;
      const pagesRef = d.catalog.get(PDFName.of('Pages')) as PDFRef;
      const page = d.getPage(0);
      const next = d.context.largestObjectNumber + 1;
      const { width, height } = page.getSize();
      const text = (s: string) => stream('', `BT /F1 24 Tf 50 700 Td (${s}) Tj ET`);
      const changed = (v: { sigs: any[]; text: string }) => v.sigs.length === 1 && v.sigs[0].laterChangesAreValidationData === false && !v.sigs[0].coversWholeDocument && /document changed after signing/.test(v.text);

      // (i) the page list gets other pages; an empty /VRI key used to make the verifier skip the object
      const v1 = await verify('sec-ek-1.pdf', update(base, rootRef, [
        [next, text('Bedel 9.000.000 TL')],
        [next + 1, `<< /Type /Page /Parent ${pagesRef} /MediaBox [0 0 ${width} ${height}] /Contents ${next} 0 R >>`],
        [pagesRef.objectNumber, `<< /Type /Pages /Kids [${next + 1} 0 R] /Count 1 /VRI << >> >>`],
      ]));
      check(changed(v1) && /page list \(object \d+\) was modified/.test(v1.text), `a replaced page list (with a /VRI key) is reported as a change: ${v1.sigs[0]?.problems?.join(' | ')}`);

      // (ii) a "signature field" whose appearance covers the whole page
      const annots = page.node.lookup(PDFName.of('Annots')) as any;
      const overlay = update(base, rootRef, [
        [next, stream(`/Type /XObject /Subtype /Form /BBox [0 0 ${width} ${height}]`, `1 1 1 rg 0 0 ${width} ${height} re f BT /F1 24 Tf 50 700 Td (Bedel 9.000.000 TL) Tj ET`)],
        [next + 1, `<< /Type /Annot /Subtype /Widget /FT /Sig /T (Onay) /F 4 /Rect [0 0 ${width} ${height}] /P ${page.ref} /AP << /N ${next} 0 R >> >>`],
        [page.ref.objectNumber, redefine(page.node, { Annots: `[${[...annots.asArray().map(String), `${next + 1} 0 R`].join(' ')}]` })],
      ]);
      const v2 = await verify('sec-ek-2.pdf', overlay);
      check(changed(v2) && /visible appearance on page 1 .*covers 100% of the page/.test(v2.text), `a signature widget that covers the page is reported as a change: ${v2.sigs[0]?.problems?.join(' | ')}`);
      // the same widget with an action, and one that is not a signature field at all
      const v2b = await verify('sec-ek-2b.pdf', update(base, rootRef, [
        [next, `<< /Type /Annot /Subtype /Widget /FT /Sig /T (Onay) /F 4 /Rect [0 0 0 0] /P ${page.ref} /AA << /PO << /S /JavaScript /JS (app.alert(1)) >> >> >>`],
        [page.ref.objectNumber, redefine(page.node, { Annots: `[${[...annots.asArray().map(String), `${next} 0 R`].join(' ')}]` })],
      ]));
      check(changed(v2b) && /carries \/AA/.test(v2b.text), 'an added signature field with an action is reported as a change');
      const v2c = await verify('sec-ek-2c.pdf', update(base, rootRef, [
        [next, `<< /Type /Annot /Subtype /FreeText /Rect [40 690 400 730] /Contents (Bedel 9.000.000 TL) /DA (/Helv 20 Tf 0 g) >>`],
        [page.ref.objectNumber, redefine(page.node, { Annots: `[${[...annots.asArray().map(String), `${next} 0 R`].join(' ')}]` })],
      ]));
      check(changed(v2c) && /annotation was added \(FreeText\)/.test(v2c.text), 'an added annotation that is not a signature is reported as a change');

      // (iii) the form is swapped for a new one without the signature field
      const v3 = await verify('sec-ek-3.pdf', update(base, rootRef, [
        [next, '<< /Fields [] >>'],
        [rootRef.objectNumber, redefine(d.catalog, { AcroForm: `${next} 0 R` })],
      ]));
      check(v3.sigs.length === 1 && v3.sigs[0].removed === true && v3.sigs[0].laterChangesAreValidationData === false && /took this signature out/.test(v3.text) && /removed a signature/.test(v3.summary), `a form swapped for one without the signature field is reported, the signature is still shown: ${v3.text.split('\n')[0]}`);
      // … and one that keeps the field but is another object with something added
      const acro = d.catalog.lookup(PDFName.of('AcroForm'), PDFDict);
      const v3b = await verify('sec-ek-3b.pdf', update(base, rootRef, [
        [next, redefine(acro, { XFA: '(x)' })],
        [rootRef.objectNumber, redefine(d.catalog, { AcroForm: `${next} 0 R` })],
      ]));
      check(changed(v3b) && /the form: \/XFA changed/.test(v3b.text), 'a swapped form with other entries is reported as a change');

      // (iv) the page's content is replaced: by a new /Contents, and by redefining the stream it had
      const v4 = await verify('sec-ek-4.pdf', update(base, rootRef, [
        [next, text('Bedel 9.000.000 TL')],
        [page.ref.objectNumber, redefine(page.node, { Contents: `${next} 0 R` })],
      ]));
      check(changed(v4) && /page 1: \/Contents changed/.test(v4.text), `a page with other content is reported as a change: ${v4.sigs[0]?.problems?.join(' | ')}`);
      const contentRef = contentOf(d);
      const v4b = await verify('sec-ek-4b.pdf', update(base, rootRef, [[contentRef.objectNumber, text('Bedel 9.000.000 TL')]]));
      check(changed(v4b) && new RegExp(`object ${contentRef.objectNumber} was modified and is used by page 1`).test(v4b.text), 'a redefined content stream is reported as a change');
      // the signature dictionary itself gets another /Reason in a later revision
      const sigRef = (d.getForm().getFields()[0].acroField.dict.get(PDFName.of('V'))) as PDFRef;
      const sigDict = d.context.lookup(sigRef, PDFDict);
      const v5 = await verify('sec-ek-5.pdf', update(base, rootRef, [[sigRef.objectNumber, redefine(sigDict, { Reason: '(Bedel 9.000.000 TL olarak onaylandi)' })]]));
      check(v5.sigs.length === 1 && !v5.sigs[0].intact && /not the one that was signed/.test(v5.text), 'a signature dictionary redefined after signing is not evaluated as the signed one');

      // what a reader is shown is decided by the cross-reference table, not by the order in the file:
      // (a) two definitions of the content stream — the table points to the forged one, the original comes last
      const original = new RegExp(`[\\r\\n]${contentRef.objectNumber} 0 obj\\s([\\s\\S]*?endstream)\\s*endobj`).exec(lat(base))?.[1];
      check(!!original, 'the signed content stream is found in the file');
      const prevX = Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(lat(base.subarray(base.length - 64)))![1]);
      const tail = (rows: string, size: number, at: number) => `xref\n0 1\n0000000000 65535 f \n${rows}trailer\n<< /Size ${size} /Root ${rootRef} /Prev ${prevX} >>\nstartxref\n${at}\n%%EOF\n`;
      const forged = `\n${contentRef.objectNumber} 0 obj\n${text('Bedel 9.000.000 TL')}\nendobj\n`;
      const twice = `${forged}${contentRef.objectNumber} 0 obj\n${original}\nendobj\n`;
      const v6 = await verify('sec-ek-6.pdf', new Uint8Array(Buffer.concat([base, raw(twice + tail(`${contentRef.objectNumber} 1\n${String(base.length + 1).padStart(10, '0')} 00000 n \n`, next, base.length + twice.length))])));
      check(changed(v6) && /two definitions after signing/.test(v6.text), `a forged object that only the cross-reference table points to is reported as a change: ${v6.sigs[0]?.problems?.join(' | ')}`);
      // (b) the content stream is marked as deleted
      const v7 = await verify('sec-ek-7.pdf', new Uint8Array(Buffer.concat([base, raw('\n' + tail(`${contentRef.objectNumber} 1\n0000000000 00001 f \n`, next, base.length + 1))])));
      check(changed(v7) && /marked as deleted/.test(v7.text), `an object deleted through the cross-reference table is reported as a change: ${v7.sigs[0]?.problems?.join(' | ')}`);

      // what PAdES allows: a document time-stamp, validation data, a second signature
      crl = crlOf(inter, 'ffff', new Date());
      await call('timestamp_pdf', { tsaUrl: 'http://tsa.invalid/' });
      await call('add_ltv');
      await call('sign_pdf', { certificateBase64: leafP12, password: 'pw', reason: 'İkinci imza' });
      const la = await verify('sec-ek-6.pdf', ctx.ws.get().bytes, [rootPem]);
      const first = la.sigs[0];
      check(la.sigs.length === 3 && la.sigs.every((s) => s.intact) && first.laterChangesAreValidationData === true && !first.coversWholeDocument && !first.problems.length && la.sigs[2].coversWholeDocument, `sign → time-stamp → LTV → second signature: the first stays intact with only signatures / validation data added${first?.problems?.length ? `: ${first.problems.join(' | ')}` : ''}`);
      check(la.sigs[1].kind === 'timestamp' && la.sigs[1].laterChangesAreValidationData === true && la.sigs[1].timestamp?.trusted === true, 'the document time-stamp in between is intact too, its authority trusted');
      check(first.chain?.trusted && first.chain.chain[0].revocation === 'good' && first.timeSource === 'trusted document time-stamp', `a trusted document time-stamp gives the first signature its time (${first.timeSource}, ${first.chain?.chain[0].revocation})`);
      // a third, visible signature: allowed, and its box is named
      await call('sign_pdf', { certificateBase64: leafP12, password: 'pw', page: 1, x: 340, y: 740, width: 200, height: 60 });
      const vis = await verify('sec-ek-7.pdf', ctx.ws.get().bytes);
      check(vis.sigs.length === 4 && vis.sigs.every((s) => s.intact) && vis.sigs[0].laterChangesAreValidationData === true && /a later signature added a visible appearance on page 1 .*200 × 60 pt/.test(vis.sigs[0].problems.join(' ')) && !vis.sigs[3].problems.length, `a later visible signature keeps the earlier ones intact and its box is reported: ${vis.sigs[0]?.problems?.join(' | ')}`);
      await call('close_document');
    }

    // ---------------------------------------------------------------- 3. the chain: who may issue certificates
    {
      const chainOf = async (name: string, who: Made, chain: Made[]) => {
        const b = await signed(name, p12(who, chain));
        await call('close_document');
        return (await verify(name.replace('.pdf', '-v.pdf'), b, [rootPem])).sigs[0];
      };
      // an ordinary certificate under the trusted root "issues" one in another name
      const mallory = mk('Mallory', root, { serial: '0e01' });
      const forgedName = mk('T.C. Cumhurbaşkanlığı', mallory, { serial: '0e02' });
      const s1 = await chainOf('sec-zincir-1.pdf', forgedName, [mallory]);
      check(s1.intact && s1.chain && !s1.chain.trusted && /"Mallory" is not a certificate authority/.test(s1.chain.problems.join(' ')) && /NOT trusted/.test(s1.trust), `a certificate issued by an end-entity certificate is not trusted: ${s1.chain?.problems?.[0]}`);
      const s2 = await chainOf('sec-zincir-2.pdf', leaf, [inter]);
      check(s2.intact && s2.chain?.trusted && s2.chain.chain.length === 3 && s2.chain.root === 'Sec Kök', `a chain through a real certificate authority is trusted${s2.chain?.trusted ? '' : `: ${s2.chain?.problems?.join(' | ')}`}`);
      // pathLenConstraint 0: no further certificate authority below
      const tight = mk('Sec Ara (pathLen 0)', root, { ca: true, pathLen: 0, serial: '0e03' });
      const sub = mk('Sec Alt Ara', tight, { ca: true, serial: '0e04' });
      const under = mk('Sec Alt İmzacı', sub, { serial: '0e05' });
      const s3 = await chainOf('sec-zincir-3.pdf', under, [sub, tight]);
      check(s3.intact && s3.chain && !s3.chain.trusted && /pathLenConstraint/.test(s3.chain.problems.join(' ')), `a chain longer than pathLenConstraint allows is not trusted: ${s3.chain?.problems?.[0]}`);
      const direct = mk('Sec Doğrudan İmzacı', tight, { serial: '0e06' });
      const s3b = await chainOf('sec-zincir-3b.pdf', direct, [tight]);
      check(!!s3b.chain?.trusted, 'the same authority may still issue end-entity certificates');
      // cA is set but keyUsage does not allow signing certificates
      const noSign = mk('Sec Ara (keyCertSign yok)', root, { ca: true, certSign: false, serial: '0e07' });
      const s4 = await chainOf('sec-zincir-4.pdf', mk('Sec İmzacı 4', noSign, { serial: '0e08' }), [noSign]);
      check(!!s4.chain && !s4.chain.trusted && /keyCertSign/.test(s4.chain.problems.join(' ')), 'an issuer whose keyUsage lacks keyCertSign is not trusted');

      // what is signed are the received bytes: the same content in another encoding is not what was signed
      const real = pades.certDer(leaf.cert), other = pades.certFromDer(reEncoded(real));
      check(other.serialNumber === leaf.cert.serialNumber && pades.issuedBy(pades.certFromDer(real), inter.cert) && !pades.issuedBy(other, inter.cert), 'a certificate in another encoding than the signed one is refused');
      const list = lat(crlOf(inter, leaf.cert.serialNumber, new Date(Date.now() - 1800e3)));
      const said = (crl: string) => validateChain(leaf.cert, [inter.cert], [root.cert], { ocsps: [], crls: [crl] } as any, new Date(), false).chain[0].revocation;
      check(said(list) === 'revoked' && said(reEncoded(list)) === 'not checked', `a revocation list in another encoding than the signed one does not count (${said(list)}, ${said(reEncoded(list))})`);

      // OCSP: a delegated responder needs the OCSP-signing usage, and the answer must be current
      const responder = mk('Sec OCSP', inter, { serial: '0e09', from: new Date(Date.now() - 60 * 86400e3), extra: [{ name: 'extKeyUsage', '1.3.6.1.5.5.7.3.9': true }] });
      const anyCert = mk('Sec Herhangi', inter, { serial: '0e0a' });
      const withOcsp = async (name: string, answer: Uint8Array) => {
        ocsp = answer;
        await signed(name, p12(leafOcsp, [inter]));
        await call('add_ltv');
        const b = ctx.ws.get().bytes.slice();
        await call('close_document');
        return (await verify(name.replace('.pdf', '-v.pdf'), b, [rootPem])).sigs[0].chain;
      };
      const soon = new Date(Date.now() + 60e3), old = new Date(Date.now() - 30 * 86400e3);
      const o1 = await withOcsp('sec-ocsp-1.pdf', ocspOf(leafOcsp.cert, inter, responder, soon, new Date(Date.now() + 86400e3)));
      check(o1?.trusted && o1.chain[0].revocation === 'good' && /^OCSP/.test(o1.chain[0].source ?? ''), `an answer from the authority's OCSP responder counts (${o1?.chain[0].revocation})`);
      const o2 = await withOcsp('sec-ocsp-2.pdf', ocspOf(leafOcsp.cert, inter, anyCert, soon, new Date(Date.now() + 86400e3)));
      check(o2?.chain[0].revocation === 'not checked', `an answer signed by a certificate without the OCSP-signing usage does not count (${o2?.chain[0].revocation})`);
      const o3 = await withOcsp('sec-ocsp-3.pdf', ocspOf(leafOcsp.cert, inter, responder, old, new Date(old.getTime() + 86400e3)));
      check(o3?.chain[0].revocation === 'not checked' && /out of date/.test(o3.chain[0].source ?? ''), `an answer that ran out before the validation time does not count (${o3?.chain[0].source})`);
      const o4 = await withOcsp('sec-ocsp-4.pdf', ocspOf(leaf.cert, inter, responder, soon, new Date(Date.now() + 86400e3)));
      check(o4?.chain[0].revocation === 'not checked', 'an answer about another certificate does not count');
      ocsp = undefined;
    }

    // ---------------------------------------------------------------- 4. signature mathematics, digests, time
    {
      // a key with public exponent 3: a block that only starts like a signature can be made without the private key
      const weakKey = mk('Üs Üç', undefined, { serial: '0f01', e: 3 });
      const base = await signed('sec-us3.pdf', p12(weakKey));
      await call('close_document');
      const good = await verify('sec-us3-0.pdf', base);
      check(good.sigs[0]?.intact === true, 'a real signature from the exponent-3 key verifies');
      const { a, b, c } = byteRange(base);
      const digestOf = async (oid: string) => pades.digestBytes(oid, [base.subarray(0, a), base.subarray(b, b + c)]);
      const pub = weakKey.cert.publicKey as forge.pki.rsa.PublicKey;
      const k = Math.ceil(pub.n.bitLength() / 8);
      let block = '';
      const forged = pades.buildSignedData({
        cert: weakKey.cert, pades: true, contentDigest: await digestOf(pades.OID.sha256),
        key: { sign: (md: forge.md.MessageDigest) => {
          // 00 01 FF×8 00 DigestInfo, then anything: the cube root of a number that starts like this
          const head = '\x00\x01' + '\xff'.repeat(8) + '\x00' + pades.der(pades.seq(pades.algId(pades.OID.sha256), pades.octets(md.digest().getBytes())));
          const s = cbrtUp(BigInt('0x' + forge.util.bytesToHex(head)) << BigInt(8 * (k - head.length)));
          block = forge.util.hexToBytes((s * s * s).toString(16).padStart(2 * k, '0'));
          check(block.startsWith(head) && block.length === k, 'the forged block carries the right DigestInfo, followed by other bytes');
          return forge.util.hexToBytes(s.toString(16).padStart(2 * k, '0'));
        } } as any,
      });
      const bad = await verify('sec-us3-1.pdf', withContents(base, forged.der));
      check(bad.sigs.length === 1 && !bad.sigs[0].intact && /cryptographic signature is invalid/.test(bad.text), `a forged signature with bytes after the DigestInfo is rejected: ${bad.sigs[0]?.problems?.join(' | ')}`);
      const tbs = forge.md.sha256.create().update('x').digest().getBytes();
      const real = weakKey.key.sign(forge.md.sha256.create().update('x'));
      check(pades.pkcs1v15Verify(pub, pades.OID.sha256, tbs, real) && !pades.pkcs1v15Verify(pub, pades.OID.sha256, tbs, real.slice(1)) && !pades.pkcs1v15Verify(pub, pades.OID.sha384, tbs, real), 'the strict comparison accepts the exact block only');

      // SHA-1
      const sha1Sig = pades.buildSignedData({ cert: weakKey.cert, key: weakKey.key, pades: true, digestOid: pades.OID.sha1, contentDigest: await digestOf(pades.OID.sha1) });
      const weak = await verify('sec-sha1.pdf', withContents(base, sha1Sig.der));
      check(weak.sigs.length === 1 && /weak digest algorithm SHA-1/.test(weak.sigs[0].problems.join(' ')), `a SHA-1 signature is flagged as weak: ${weak.sigs[0]?.problems?.[0]}`);

      // the time of signing: only a time-stamp from a trusted authority moves the validation time
      const stamped = async (name: string, who: Made, revokedAt?: Date) => {
        stamp = tsaHttp(who);
        crl = revokedAt ? crlOf(inter, leaf.cert.serialNumber, revokedAt) : crlOf(inter, 'ffff', new Date());
        await signed(name, leafP12, { timestamp: true, tsaUrl: 'http://tsa.invalid/' });
        await call('add_ltv');
        const bytes = ctx.ws.get().bytes.slice();
        await call('close_document');
        return bytes;
      };
      const later = new Date(Date.now() + 3600e3); // revoked an hour after the signature
      const t1 = (await verify('sec-zaman-1.pdf', await stamped('sec-zaman-a.pdf', goodTsa, later), [rootPem])).sigs[0];
      check(t1.timeSource === 'trusted time-stamp' && t1.timestamp?.trusted === true && t1.chain?.trusted && t1.chain.chain[0].revocation === 'revoked after signing', `a time-stamp from a trusted authority proves the signing time (${t1.timeSource}, ${t1.chain?.chain[0].revocation})`);
      const strangerBytes = await stamped('sec-zaman-b.pdf', strangerTsa, later);
      const t2 = (await verify('sec-zaman-2.pdf', strangerBytes, [rootPem])).sigs[0];
      check(t2.intact && t2.timestamp?.valid && t2.timestamp.trusted === false && t2.timeSource === 'now' && !t2.chain?.trusted && t2.chain.chain[0].revocation === 'revoked' && /not from a trusted authority/.test(t2.trust), `a time-stamp from an unknown authority does not turn a revocation into "after signing" (${t2.timeSource}, ${t2.chain?.chain[0].revocation})`);
      const t3 = (await verify('sec-zaman-3.pdf', await stamped('sec-zaman-c.pdf', noEkuTsa, later), [rootPem])).sigs[0];
      check(t3.timestamp?.trusted === false && t3.timeSource === 'now' && /not issued for time-stamping/.test(t3.trust), 'a certificate without the time-stamping usage is not a time-stamp authority');
      const t4 = (await verify('sec-zaman-4.pdf', strangerBytes)).sigs[0];
      check(t4.timeSource === 'time-stamp (authority not checked)' && /not a trusted source/.test(t4.trust), 'without a trust list the report says the time is not from a trusted source');
      // an expired certificate with a signing time of its own choosing (adbe.pkcs7.detached carries signingTime)
      const expired = mk('Sec Süresi Dolmuş', inter, { serial: '0f02', from: new Date(Date.now() - 800 * 86400e3), to: new Date(Date.now() - 400 * 86400e3) });
      const plain = await signed('sec-zaman-d.pdf', leafP12, { format: 'pkcs7' });
      await call('close_document');
      const r = byteRange(plain);
      const backdated = pades.buildSignedData({ cert: expired.cert, chain: [inter.cert], key: expired.key, signingTime: new Date(Date.now() - 500 * 86400e3), contentDigest: await pades.digestBytes(pades.OID.sha256, [plain.subarray(0, r.a), plain.subarray(r.b, r.b + r.c)]) });
      const t5 = (await verify('sec-zaman-5.pdf', withContents(plain, backdated.der), [rootPem])).sigs[0];
      check(t5.intact && t5.timeSource === 'now' && t5.certificateValidAtSigning === false && !t5.chain?.trusted && /not valid now/.test(t5.problems.join(' ')), `a signing time claimed by the signer does not make an expired certificate valid (${t5.timeSource})`);
    }
  } finally {
    ctx.http = http0;
    ctx.tsa = tsa0;
  }
}
