/*
 * Fixture: a page whose font stores its text in IBM EBCDIC codes, like mainframe bank statements.
 * A Type3 font with code-only glyph names ("/Cc1") and no ToUnicode map; each glyph draws the real
 * letter with Courier (glyph advance = its width), so the page reads right while copied text is garbage. Code 0x01 is a
 * 10-unit blank "spacer" the generator puts between letters.
 */
import { PDFDocument, PDFName, StandardFonts } from '@cantoo/pdf-lib';

const LETTERS: Record<string, number> = { ' ': 0x40 };
'ABCDEFGHI'.split('').forEach((c, i) => (LETTERS[c] = 0xc1 + i));
'JKLMNOPQR'.split('').forEach((c, i) => (LETTERS[c] = 0xd1 + i));
'STUVWXYZ'.split('').forEach((c, i) => (LETTERS[c] = 0xe2 + i));
'0123456789'.split('').forEach((c, i) => (LETTERS[c] = 0xf0 + i));

export async function ebcdicDoc(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const helv = await doc.embedFont(StandardFonts.Courier);
  const ctx = doc.context;
  const procs: Record<string, any> = {};
  const codes = [0x01, ...Object.values(LETTERS)].sort((a, b) => a - b);
  const width = (c: number) => (c === 0x01 ? 10 : 600);
  const charOf = Object.fromEntries(Object.entries(LETTERS).map(([ch, c]) => [c, ch]));
  for (const c of codes) {
    const ch = charOf[c];
    const body = ch && ch !== ' ' ? `${width(c)} 0 d0 BT /F1 1000 Tf 0 0 Td (${ch}) Tj ET` : `${width(c)} 0 d0`;
    procs[`C${c.toString(16).padStart(2, '0')}`] = ctx.register(ctx.stream(body));
  }
  const diffs: any[] = [];
  for (const c of codes) diffs.push(c, PDFName.of(`C${c.toString(16).padStart(2, '0')}`));
  const first = codes[0], last = codes[codes.length - 1];
  const widths = Array.from({ length: last - first + 1 }, (_, i) => (codes.includes(first + i) ? width(first + i) : 0));
  const font = ctx.register(ctx.obj({
    Type: 'Font', Subtype: 'Type3', FontBBox: [0, -200, 1000, 900], FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
    CharProcs: ctx.obj(procs), Encoding: ctx.obj({ Type: 'Encoding', Differences: diffs }),
    FirstChar: first, LastChar: last, Widths: widths, Resources: ctx.obj({ Font: ctx.obj({ F1: helv.ref }) }),
  }));
  const page = doc.addPage([595, 842]);
  page.node.set(PDFName.of('Resources'), ctx.obj({ Font: ctx.obj({ T3: font }) }));
  const hex = (s: string) => [...s].map((ch) => (ch === '|' ? '01' : LETTERS[ch].toString(16))).join('');
  const lines = ['TA|LI|MAT BOSLUK 5990', 'ICIN SIZE MESAJ', 'HESAP OZETI DETAYLARI', 'TOPLAM BORC 4500'];
  let ops = '';
  lines.forEach((l, i) => (ops += `BT /T3 24 Tf 50 ${760 - i * 40} Td <${hex(l)}> Tj ET\n`));
  page.node.set(PDFName.of('Contents'), ctx.register(ctx.stream(ops)));
  return doc.save();
}
