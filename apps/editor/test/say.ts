// What a tool says must reach the person at the screen as one plain sentence in their language.
import { callTool, tools, Workspace } from '@ustapdf/core';
import { gaveUp, sayDone, sayError, sayNote, saySignatures, sayQuantum } from '../src/say';

let failed = 0;
const check = (ok: unknown, what: string) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`); if (!ok) failed++; };
const forPrograms = /\bWhy:|\bNext:|\b(?:undefined|null|NaN)\b|[a-z]+_[a-z]+|\$\d|HTTP \d|Error\b/;
const err = (text: string, tr = true) => sayError(tr ? 'Araç' : 'Tool', { text, isError: true }, tr);

for (const [text, says] of [
  ['"kira" was not found\nWhy: the text is spelled differently\nNext: search_text with a shorter part', /“kira” bulunamadı/],
  ['Page 5 is out of range (document has 2 pages)\nNext: …', /5\. sayfa yok; belge 2 sayfa/],
  ["open_pdf failed: Cannot read properties of undefined (reading 'Pages')", /hasarlı ya da eksik/],
  ["ocr failed: Error: NetworkError when attempting to fetch resource.", /Metin tanıma çalışmadı/],
  ["Error invoking remote method 'ustapdf:save': Error: EBUSY: resource busy or locked, open 'C:\\x.pdf'", /başka bir programda açık/],
  ['Could not open the certificate: wrong password or not a .p12/.pfx file', /parola yanlış/],
  ['some_tool failed: e.x is not a function\nWhy: an unexpected problem\nNext: optimize', /Araç: yapılamadı\. Belgeniz değişmedi\./],
] as [string, RegExp][]) {
  const s = err(text);
  check(says.test(s) && !forPrograms.test(s), `${text.split('\n')[0].slice(0, 60)} → ${s}`);
  check(!forPrograms.test(err(text, false)), `  in English → ${err(text, false)}`);
}
check(gaveUp({ text: 'export_document failed: Kaydetme iptal edildi' }), 'giving up a save window is not an error');

// real answers of the tools
const ctx: any = { ws: new Workspace(), fonts: { get: async () => { throw new Error('no fonts'); } } };
const call = (name: string, args: unknown = {}) => callTool(name, args, ctx);
await call('create_pdf', { pages: 3 });
const says = async (name: string, args: unknown, re: RegExp) => { const r = await call(name, args); const s = r.isError ? sayError('Araç', r, true) : sayDone(name, r, true) ?? ''; check(re.test(s) && !forPrograms.test(s), `${name} → ${s || r.text}`); return r; };
await says('delete_pages', { pages: 'all' }, /en az bir sayfa/);
await says('rotate_pages', { pages: '9', angle: 90 }, /9\. sayfa yok; belge 3 sayfa/);
await says('fill_form', { values: { a: 'b' } }, /doldurulabilir alan yok/i);
const before = ctx.ws.get().version;
await says('remove_annotations', {}, /Silinecek açıklama bulunamadı/);
await says('flatten', {}, /işlenecek bir öğe bulunamadı/);
check(ctx.ws.get().version === before, 'nothing to remove leaves no undo step');
await says('extract_pages', { pages: '1-2' }, /yeni sekmede ayrı bir belge/);
await says('encrypt_pdf', { userPassword: 'abc' }, /Parolalı kopya/);
await says('encrypt_pdf', {}, /En az bir parola/);
{ // what redaction could not look at must reach the person, not only the AI
  const r = { text: '✓ redact 2 area(s)', data: { redacted: 2, elsewhere: [{}, {}], unseen: { scans: [3, 4], cropped: [5] } } };
  const tr = sayDone('redact', r, true) ?? '', en = sayDone('redact', r, false) ?? '';
  check(/2 alan karartıldı.*2 yerden.*Sayfa 3, 4 taranmış.*Sayfa 5 kırpılmış/.test(tr) && !forPrograms.test(tr) && /3, 4 are scans/.test(en), `redaction names the pages it could not search: ${tr}`);
  const none = sayDone('redact', { text: 'Nothing matched — no changes made.', data: { redacted: 0, unseen: { scans: [1], cropped: [] } } }, true) ?? '';
  check(/değişmedi.*Sayfa 1 taranmış/.test(none), `also when nothing matched: ${none}`);
  const pic = sayDone('redact', { text: '✓ redact 1 area(s)', data: { redacted: 1, unseen: { scans: [], cropped: [], pictures: [{ page: 2 }, { page: 2 }] } } }, true) ?? '';
  check(/Sayfa 2 üzerinde resim var/.test(pic), `and the pictures: ${pic}`);
  await says('crop_pages', { top: 20 }, /yalnızca gizlidir/);
}
const sig = await call('verify_signatures');
check(/dijital imza yok/.test(saySignatures(sig.data, true) ?? ''), 'no signatures, in Turkish');
check(/GEÇERSİZ/.test(saySignatures({ signatures: [{ kind: 'signature', intact: false, signer: 'X' }] }, true)!) && /kimliği doğrulanamadı/.test(saySignatures({ signatures: [{ kind: 'signature', intact: true, signer: 'X', chain: { trusted: false } }] }, true)!), 'a broken signature and an unconfirmed signer are both told');
check(/^2 formül kesin okunamadığı için/.test(sayNote('2 formula(s) could not be read with certainty and were kept as pictures', true)) && /^1 figure/.test(sayNote('1 figure(s) are pictures with their own lettering in them', false)) && sayNote('something else', true) === 'something else', 'remarks on a conversion, in the user\'s language');
{ // a signature nobody could check is not a broken one
  const s = saySignatures({ signatures: [{ kind: 'signature', intact: false, uncheckable: 'x', signer: 'X' }] }, true)!;
  check(/denetlenemedi/.test(s) && !/GEÇERSİZ|değiştirilmiş/.test(s), `a signature that could not be checked: ${s}`);
  const none = sayQuantum((await call('check_quantum_readiness')).data, true) ?? '';
  check(/imza ya da şifreleme yok/.test(none), `quantum readiness of a plain document: ${none}`);
  const q = sayQuantum({ overall: 'not resistant', items: [{ what: 'signature', name: 'İmza1', method: 'ECDSA P-384', standing: 'not resistant' }, { what: 'encryption', method: 'AES-256, password', standing: 'resistant' }] }, true) ?? '';
  check(/İmza \(İmza1\): ECDSA P-384, dayanıklı değil/.test(q) && /AES-256, parola, dayanıklı/.test(q) && !forPrograms.test(q), `quantum readiness in Turkish: ${q}`);
}
check(tools.length > 100, 'tools loaded');
console.log(failed ? `${failed} FAILED` : 'ALL PASSED');
process.exit(failed ? 1 : 0);
