/*
 * What a PDF reader is shown, checked against what the signature check looked at.
 *
 * The signature check reads a file front to back and takes the last definition of every object. A reader
 * does not: it follows the cross-reference tables from the end of the file, and those say where each object
 * is. Bytes added after a signature can make the two disagree — a second definition that only the table
 * points to, an object marked as deleted, a table that points back to an older version — so that the check
 * sees an untouched document while the reader shows another one. Here the tables are followed the way a
 * reader does, and every object must be the very one the check compared.
 */
import { decodePDFRawStream, PDFContext, PDFObjectParser, PDFObjectStreamParser, PDFRawStream, PDFRef, PDFXRefStreamParser, PDFDict, PDFName, PDFNumber } from '@cantoo/pdf-lib';

export interface XrefEntry { kind: 'free' | 'at' | 'in'; /** byte offset ('at') or the number of the object stream ('in') */ where: number; gen: number }

const latin1 = (b: Uint8Array) => { let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return s; };
const HEADER = /^\s*(\d{1,10})\s+(\d{1,5})\s+obj\b/;

function indexOfTrailer(b: Uint8Array, from: number): number {
  for (let i = b.indexOf(0x74, from); i >= 0; i = b.indexOf(0x74, i + 1)) if (b[i + 1] === 0x72 && latin1(b.subarray(i, i + 7)) === 'trailer') return i;
  return -1;
}

/*
 * A cross-reference stream says how many bytes an entry has. With none at all its entries cost nothing, and a file
 * of 200 bytes could announce a hundred million of them: each was read into memory.
 */
const readEntries = PDFXRefStreamParser.prototype.parseIntoContext;
PDFXRefStreamParser.prototype.parseIntoContext = function (this: PDFXRefStreamParser) {
  const own = this as unknown as { byteWidths: number[]; subsections: unknown[] };
  if (!own.byteWidths.some((w) => w > 0)) own.subsections.length = 0;
  return readEntries.call(this);
};

/** The object that starts at this offset ("N G obj …"), parsed by itself. */
function objectAt(bytes: Uint8Array, offset: number, context: PDFContext): { num: number; gen: number; object: unknown } | undefined {
  if (!(offset >= 0 && offset < bytes.length)) return undefined;
  const m = HEADER.exec(latin1(bytes.subarray(offset, offset + 40)));
  if (!m) return undefined;
  try {
    const ref = PDFRef.of(Number(m[1]), Number(m[2]));
    return { num: ref.objectNumber, gen: ref.generationNumber, object: PDFObjectParser.forBytes(bytes.subarray(offset + m[0].length), context).parseObject(ref) };
  } catch { return undefined; }
}

/**
 * The cross-reference tables of the file that ends at `end`, newest first, as a reader follows them:
 * object number → where it is. Throws when they cannot be followed.
 */
export function readXref(bytes: Uint8Array, end = bytes.length): Map<number, XrefEntry> {
  const file = bytes.subarray(0, end);
  const tail = latin1(file.subarray(Math.max(0, file.length - 2048)));
  const sx = tail.lastIndexOf('startxref');
  const first = sx < 0 ? undefined : /^startxref\s+(\d+)/.exec(tail.slice(sx));
  if (!first) throw new Error('no startxref');
  const out = new Map<number, XrefEntry>();
  const put = (n: number, e: XrefEntry) => { if (!out.has(n)) out.set(n, e); };
  const seen = new Set<number>();
  const queue = [Number(first[1])];
  const fromStream = (offset: number): number | undefined => {
    const context = PDFContext.create();
    const o = objectAt(file, offset, context);
    if (!o || !(o.object instanceof PDFRawStream)) throw new Error('a cross-reference section is missing');
    for (const e of PDFXRefStreamParser.forStream(o.object).parseIntoContext()) {
      put(e.ref.objectNumber, { kind: e.deleted ? 'free' : e.inObjectStream ? 'in' : 'at', where: e.offset, gen: e.ref.generationNumber });
    }
    const prev = o.object.dict.get(PDFName.of('Prev'));
    return prev instanceof PDFNumber ? prev.asNumber() : undefined;
  };
  while (queue.length) {
    const offset = queue.shift()!;
    if (seen.has(offset)) continue;
    if (seen.size > 2000) throw new Error('too many cross-reference sections');
    seen.add(offset);
    if (!(offset >= 0 && offset < file.length)) throw new Error('a cross-reference section lies outside the file');
    if (!/^\s*xref\b/.test(latin1(file.subarray(offset, offset + 12)))) {
      const prev = fromStream(offset);
      if (prev !== undefined) queue.push(prev);
      continue;
    }
    // a table: "xref", then sections "first count" with one 20-byte line per object, then "trailer << … >>"
    // up to its own trailer only: every section would otherwise copy the rest of the file
    const close = indexOfTrailer(file, offset);
    if (close < 0) throw new Error('a cross-reference table has no trailer');
    const text = latin1(file.subarray(offset, close + 7));
    const line = /[^\r\n]*(?:\r\n|\r|\n)?/y;
    line.lastIndex = text.indexOf('xref') + 4;
    let trailerAt = -1;
    for (;;) {
      const at = line.lastIndex;
      const l = line.exec(text);
      if (!l || !l[0]) break;
      const s = l[0].trim();
      if (!s) continue;
      if (s.startsWith('trailer')) { trailerAt = at; break; }
      const head = /^(\d+)\s+(\d+)$/.exec(s);
      if (!head) throw new Error('a cross-reference table could not be read');
      for (let i = 0, n = Number(head[1]); i < Number(head[2]); i++, n++) {
        const el = line.exec(text);
        const e = el && /^(\d{10})\s+(\d{5})\s+([nf])\s*$/.exec(el[0]);
        if (!e) throw new Error('a cross-reference table could not be read');
        put(n, { kind: e[3] === 'n' ? 'at' : 'free', where: Number(e[1]), gen: Number(e[2]) });
      }
    }
    if (trailerAt < 0) throw new Error('a cross-reference table has no trailer');
    let trailer: unknown;
    try { trailer = PDFObjectParser.forBytes(file.subarray(close + 7), PDFContext.create()).parseObject(); } catch { /* below */ }
    if (!(trailer instanceof PDFDict)) throw new Error('a trailer could not be read');
    const hybrid = trailer.get(PDFName.of('XRefStm')), prev = trailer.get(PDFName.of('Prev'));
    // objects kept in object streams of a file that also has a table: listed in a stream of their own, read next
    if (hybrid instanceof PDFNumber && !seen.has(hybrid.asNumber())) { seen.add(hybrid.asNumber()); fromStream(hybrid.asNumber()); }
    if (prev instanceof PDFNumber) queue.push(prev.asNumber());
  }
  return out;
}

const same = (a: unknown, b: unknown): boolean => {
  if (a === undefined || b === undefined || a === null || b === null) return false;
  if (a instanceof PDFRawStream || b instanceof PDFRawStream) {
    if (!(a instanceof PDFRawStream) || !(b instanceof PDFRawStream) || a.dict.toString() !== b.dict.toString() || a.contents.length !== b.contents.length) return false;
    for (let i = 0; i < a.contents.length; i++) if (a.contents[i] !== b.contents[i]) return false;
    return true;
  }
  return String(a) === String(b);
};

/**
 * Does a reader, following the cross-reference tables, get the objects the check compared (`seen`: the whole
 * file as the check loaded it)? `signedEnd`: where the signed revision ends. Returns what is wrong, in words.
 */
export async function xrefProblems(bytes: Uint8Array, signedEnd: number, seen: PDFContext): Promise<string[]> {
  let final: Map<number, XrefEntry>, signed: Map<number, XrefEntry>;
  try { final = readXref(bytes); } catch (e: any) { return [`the cross-reference tables added after signing could not be followed (${e?.message ?? e})`]; }
  // tables that lead past the signed ones to a readable list, although those cannot be read: nothing to compare with
  try { signed = readXref(bytes, signedEnd); } catch (e: any) { return [`the cross-reference tables of the signed revision could not be read (${e?.message ?? e})`]; }
  const out: string[] = [];
  const say = (s: string) => { if (out.length < 8) out.push(s); };
  const streams = new Map<number, PDFContext | undefined>();
  const objectsOf = async (stream: number): Promise<PDFContext | undefined> => {
    if (streams.has(stream)) return streams.get(stream);
    let context: PDFContext | undefined;
    const e = final.get(stream);
    if (e?.kind === 'at') {
      const scratch = PDFContext.create();
      const o = objectAt(bytes, e.where, scratch);
      // the object stream itself must be the one the check loaded, when the check still has it
      if (o?.object instanceof PDFRawStream && o.num === stream) {
        try { decodePDFRawStream(o.object); await PDFObjectStreamParser.forStream(o.object).parseIntoContext(); context = scratch; } catch { context = undefined; }
      }
    }
    streams.set(stream, context);
    return context;
  };
  for (const [n, was] of signed) {
    if (n === 0 || was.kind === 'free') continue;
    const now = final.get(n);
    if (!now || now.kind === 'free') say(`object ${n} is marked as deleted in a cross-reference table added after signing`);
  }
  for (const [n, e] of final) {
    if (n === 0 || e.kind === 'free') continue;
    const was = signed.get(n);
    const unchanged = !!was && was.kind === e.kind && was.where === e.where && was.gen === e.gen;
    if (e.kind === 'at') {
      if (e.where < signedEnd) {
        if (!unchanged) say(`a cross-reference table added after signing points object ${n} to another place in the signed part`);
        continue;
      }
      const o = objectAt(bytes, e.where, PDFContext.create());
      if (!o || o.num !== n) { say(`a cross-reference table added after signing points object ${n} to something that is not that object`); continue; }
      if (!same(o.object, seen.lookup(PDFRef.of(n, o.gen)))) say(`object ${n} has two definitions after signing: a reader is shown one, another was compared`);
      continue;
    }
    // kept in an object stream
    const holder = final.get(e.where), heldBefore = signed.get(e.where);
    if (unchanged && holder && heldBefore && holder.kind === heldBefore.kind && holder.where === heldBefore.where) continue;
    const inside = await objectsOf(e.where);
    if (!inside || !same(inside.lookup(PDFRef.of(n, 0)), seen.lookup(PDFRef.of(n, 0)))) say(`object ${n} (in an object stream added after signing) is not the one that was compared`);
  }
  return out;
}

/** Free lines cost 20 bytes each and the numbers come from the file: a few thousand, or some for every object there is. */
const freeAllowed = (objects: number) => Math.min(250_000, Math.max(5_000, 4 * objects));

/**
 * A file that was written whole must have a table in one piece, from object 0 to the last one (ISO 32000
 * 7.5.4); the library leaves the unused numbers out and splits the table instead. Readers open that, but once
 * something is added after a signature (a second signature, the validation data of a long-term one) Acrobat
 * calls the first signature broken. So the unused numbers are listed as free, never to be used again.
 * Nothing else moves: the table comes after every object. Anything but such a table is returned as it is.
 */
export function wholeTable(bytes: Uint8Array): Uint8Array {
  const tail = latin1(bytes.subarray(Math.max(0, bytes.length - 2048)));
  const sx = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(tail);
  if (!sx) return bytes;
  const at = Number(sx[1]);
  const text = at < bytes.length ? latin1(bytes.subarray(at)) : '';
  if (!text.startsWith('xref\n')) return bytes;
  // line by line: one expression over a table of some 100,000 objects runs out of stack
  const sections: [number, string[]][] = [];
  const head = /(\d+) (\d+)\n/y, entry = /\d{10} \d{5} [nf] \n/y;
  let pos = 5;
  for (;;) {
    head.lastIndex = pos;
    const h = head.exec(text);
    if (!h) break;
    pos = head.lastIndex;
    const entries: string[] = [];
    for (let i = 0; i < Number(h[2]); i++, pos += 20) {
      entry.lastIndex = pos;
      if (!entry.test(text)) return bytes;
      entries.push(text.slice(pos, pos + 20));
    }
    sections.push([Number(h[1]), entries]);
  }
  const rest = text.slice(pos);
  if (!/^\n?trailer\b/.test(rest) || /\/Prev\b/.test(rest) || sections.length < 2 || sections[0][0] !== 0) return bytes;
  const used = sections.reduce((n, [, e]) => n + e.length, 0), last = sections[sections.length - 1];
  if (last[0] + last[1].length - used > freeAllowed(used)) return bytes;
  const lines: string[] = [];
  for (const [first, entries] of sections) {
    if (first < lines.length) return bytes;
    while (lines.length < first) lines.push('0000000000 65535 f \n');
    for (const e of entries) lines.push(e);
  }
  const table = `xref\n0 ${lines.length}\n${lines.join('')}`;
  const out = new Uint8Array(at + table.length + rest.length);
  out.set(bytes.subarray(0, at));
  for (let i = 0, s = table + rest; i < s.length; i++) out[at + i] = s.charCodeAt(i);
  return out;
}
