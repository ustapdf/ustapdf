/*
 * Repair damaged PDFs (#18): broken xref offsets, truncated files, missing trailer or catalog.
 * The file is scanned from the start for "n g obj … endobj" (the xref table is not trusted at
 * all), compressed object streams are unpacked, the newest definition of each object wins
 * (incremental updates), and a fresh file with a new xref and trailer is written. When the
 * catalog or page tree is lost, a new one is built from the page objects found.
 */
import { PDFDocument } from '@cantoo/pdf-lib';
import { unzlibSync } from 'fflate';
import { PdfToolError } from '../util.js';

export interface RepairReport {
  objects: number;
  pages: number;
  /** objects that were cut off (truncated file) and kept as far as they go */
  truncated: number[];
  /** objects that could not be recovered at all */
  dropped: number[];
  /** what was rebuilt: xref, trailer, catalog, page tree */
  rebuilt: string[];
  notes: string[];
}

const latin1 = (b: Uint8Array) => { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return s; };
const bytesOf = (s: string) => { const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 255; return b; };

interface Obj { num: number; gen: number; body: Uint8Array; truncated?: boolean }

/** Bytes of a whole dictionary starting at "<<" (nested dicts, strings and comments skipped). */
function dictEnd(s: string, start: number): number {
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (c === '(') { let d = 1; for (i++; i < s.length && d; i++) { if (s[i] === '\\') i++; else if (s[i] === '(') d++; else if (s[i] === ')') d--; } i--; }
    else if (c === '%') { while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i++; }
    else if (c === '<' && s[i + 1] === '<') { depth++; i++; }
    else if (c === '>' && s[i + 1] === '>') { depth--; i++; if (!depth) return i + 1; }
  }
  return -1;
}

export async function repairPdf(bytes: Uint8Array): Promise<{ bytes: Uint8Array; report: RepairReport }> {
  const s = latin1(bytes);
  if (!/%PDF-\d/.test(s.slice(0, 1024)) && !/\d+\s+\d+\s+obj\b/.test(s.slice(0, 1 << 20))) throw new PdfToolError('This is not a PDF file', { next: 'check the file type' });
  const report: RepairReport = { objects: 0, pages: 0, truncated: [], dropped: [], rebuilt: ['xref', 'trailer'], notes: [] };
  const objs = new Map<number, Obj>();
  const re = /(?:^|[\s>\]])(\d{1,7})\s+(\d{1,5})\s+obj\b/g;
  const starts: { num: number; gen: number; at: number; bodyAt: number }[] = [];
  for (let m; (m = re.exec(s)); ) starts.push({ num: +m[1], gen: +m[2], at: m.index + m[0].search(/\d/), bodyAt: m.index + m[0].length });
  for (let k = 0; k < starts.length; k++) {
    const { num, gen, bodyAt } = starts[k];
    const limit = k + 1 < starts.length ? starts[k + 1].at : s.length;
    let i = bodyAt;
    while (i < limit && /\s/.test(s[i])) i++;
    let end = -1, truncated = false;
    if (s.startsWith('<<', i)) {
      const de = dictEnd(s, i);
      let j = de;
      if (de > 0) { while (j < limit && /\s/.test(s[j])) j++; }
      if (de > 0 && s.startsWith('stream', j)) {
        let data = j + 6;
        if (s[data] === '\r') data++;
        if (s[data] === '\n') data++;
        const dict = s.slice(i, de);
        const len = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dict);
        let dataEnd = -1;
        if (len && data + +len[1] <= s.length && /^\s*endstream/.test(s.slice(data + +len[1], data + +len[1] + 20))) dataEnd = data + +len[1];
        else {
          const es = s.indexOf('endstream', data);
          if (es >= 0 && es <= limit + 9) { dataEnd = es; while (dataEnd > data && (s[dataEnd - 1] === '\n' || s[dataEnd - 1] === '\r')) dataEnd--; }
          else { dataEnd = Math.min(limit, s.length); truncated = true; }
        }
        // rebuild the stream with a correct /Length
        const fixed = dict.replace(/\/Length\s+\d+(\s+\d+\s+R)?/, '').replace(/>>\s*$/, `/Length ${dataEnd - data}>>`);
        const head = bytesOf(`${fixed}\nstream\n`), tail = bytesOf('\nendstream');
        const body = new Uint8Array(head.length + (dataEnd - data) + tail.length);
        body.set(head); body.set(bytes.subarray(data, dataEnd), head.length); body.set(tail, head.length + dataEnd - data);
        objs.set(num, { num, gen, body, truncated });
        continue;
      }
      end = de;
    }
    if (end < 0) {
      const eo = s.indexOf('endobj', i);
      if (eo >= 0 && eo <= limit) end = eo;
      else { end = limit; truncated = true; }
    }
    const text = s.slice(i, end).trim();
    if (!text) { report.dropped.push(num); continue; }
    if (truncated && /^<</.test(text) && dictEnd(text, 0) < 0) { report.dropped.push(num); continue; } // half a dictionary is not an object
    objs.set(num, { num, gen, body: bytesOf(text), truncated });
  }
  // compressed object streams: unpack their objects (unless defined again later as plain objects)
  for (const o of [...objs.values()]) {
    const t = latin1(o.body.subarray(0, 512));
    if (!/\/Type\s*\/ObjStm/.test(t)) continue;
    try {
      const head = latin1(o.body.subarray(0, Math.min(o.body.length, 2048)));
      const n = +(/\/N\s+(\d+)/.exec(head)?.[1] ?? 0), first = +(/\/First\s+(\d+)/.exec(head)?.[1] ?? 0);
      const data = o.body.subarray(head.indexOf('stream\n') + 7, o.body.length - 10);
      const raw = /\/FlateDecode/.test(head) ? latin1(unzlibSync(data)) : latin1(data);
      const nums = raw.slice(0, first).trim().split(/\s+/).map(Number);
      for (let k = 0; k < n; k++) {
        const num = nums[k * 2], off = first + nums[k * 2 + 1];
        const next = k + 1 < n ? first + nums[k * 2 + 3] : raw.length;
        if (!objs.has(num) || objs.get(num)!.truncated) objs.set(num, { num, gen: 0, body: bytesOf(raw.slice(off, next).trim()) });
      }
      objs.delete(o.num);
    } catch {
      report.notes.push(`compressed object stream ${o.num} could not be read; the objects inside are lost`);
      objs.delete(o.num);
    }
  }
  // cross-reference streams describe the old layout: not needed any more
  for (const o of [...objs.values()]) if (/\/Type\s*\/XRef\b/.test(latin1(o.body.subarray(0, 512)))) objs.delete(o.num);
  for (const o of objs.values()) if (o.truncated) report.truncated.push(o.num);
  if (!objs.size) throw new PdfToolError('No objects could be recovered from this file');

  // trailer: Root / Info / Encrypt / ID from the last trailer or xref stream found
  const trailers = [...s.matchAll(/trailer\s*(<<)/g)].map((m) => { const st = m.index! + m[0].length - 2; const e = dictEnd(s, st); return e > 0 ? s.slice(st, e) : ''; }).filter(Boolean);
  const xrefDicts = [...s.matchAll(/\/Type\s*\/XRef\b/g)].map((m) => s.slice(Math.max(0, m.index! - 1500), m.index! + 1500));
  const lastTrailer = [...trailers, ...xrefDicts].reverse();
  const ref = (key: string) => { for (const t of lastTrailer) { const m = new RegExp(`/${key}\\s+(\\d+)\\s+(\\d+)\\s+R`).exec(t); if (m && objs.has(+m[1])) return +m[1]; } return undefined; };
  const idEntry = (() => { for (const t of lastTrailer) { const m = /\/ID\s*(\[[^\]]*\])/.exec(t); if (m) return m[1]; } return undefined; })();
  const text = (n: number) => latin1(objs.get(n)!.body.subarray(0, 4096));
  const isType = (n: number, t: string) => new RegExp(`/Type\\s*/${t}\\b`).test(text(n));
  let root = ref('Root');
  if (root === undefined || !isType(root, 'Catalog')) {
    root = [...objs.keys()].reverse().find((n) => isType(n, 'Catalog'));
    if (root !== undefined) report.rebuilt.push('catalog reference');
  }
  let next = Math.max(...objs.keys()) + 1;
  const pageObjs = [...objs.keys()].filter((n) => isType(n, 'Page')).sort((a, b) => a - b);
  // the page tree: keep it if it reaches pages, else build a flat one in object order
  const pagesRef = root !== undefined ? /\/Pages\s+(\d+)\s+\d+\s+R/.exec(text(root))?.[1] : undefined;
  const treeOk = pagesRef !== undefined && objs.has(+pagesRef) && /\/Kids\s*\[\s*\d+/.test(text(+pagesRef));
  if (!treeOk) {
    if (!pageObjs.length) throw new PdfToolError('No pages could be recovered from this file');
    const tree = next++;
    objs.set(tree, { num: tree, gen: 0, body: bytesOf(`<< /Type /Pages /Kids [${pageObjs.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageObjs.length} >>`) });
    for (const n of pageObjs) {
      const o = objs.get(n)!;
      const t = latin1(o.body);
      const fixed = /\/Parent\s+\d+\s+\d+\s+R/.test(t) ? t.replace(/\/Parent\s+\d+\s+\d+\s+R/, `/Parent ${tree} 0 R`) : t.replace(/^<</, `<< /Parent ${tree} 0 R `);
      // a page without MediaBox would have inherited one from the lost tree
      objs.set(n, { ...o, body: bytesOf(/\/MediaBox/.test(fixed) ? fixed : fixed.replace(/^<</, '<< /MediaBox [0 0 595 842] ')) });
    }
    if (root === undefined) {
      root = next++;
      objs.set(root, { num: root, gen: 0, body: bytesOf(`<< /Type /Catalog /Pages ${tree} 0 R >>`) });
      report.rebuilt.push('catalog');
    } else {
      const t = latin1(objs.get(root)!.body);
      objs.set(root, { ...objs.get(root)!, body: bytesOf(/\/Pages\s+\d+\s+\d+\s+R/.test(t) ? t.replace(/\/Pages\s+\d+\s+\d+\s+R/, `/Pages ${tree} 0 R`) : t.replace(/^<</, `<< /Pages ${tree} 0 R `)) });
    }
    report.rebuilt.push('page tree');
  }
  // write a clean file
  const parts: Uint8Array[] = [bytesOf('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n')];
  let pos = parts[0].length;
  const offsets = new Map<number, [number, number]>();
  for (const n of [...objs.keys()].sort((a, b) => a - b)) {
    const o = objs.get(n)!;
    const head = bytesOf(`${n} ${o.gen} obj\n`), tail = bytesOf('\nendobj\n');
    offsets.set(n, [pos, o.gen]);
    parts.push(head, o.body, tail);
    pos += head.length + o.body.length + tail.length;
  }
  const size = Math.max(...objs.keys()) + 1;
  let xref = `xref\n0 ${size}\n0000000000 65535 f \n`;
  for (let n = 1; n < size; n++) { const e = offsets.get(n); xref += e ? `${String(e[0]).padStart(10, '0')} ${String(e[1]).padStart(5, '0')} n \n` : '0000000000 65535 f \n'; }
  const info = ref('Info'), enc = ref('Encrypt');
  xref += `trailer\n<< /Size ${size} /Root ${root} 0 R${info !== undefined ? ` /Info ${info} 0 R` : ''}${enc !== undefined ? ` /Encrypt ${enc} 0 R` : ''}${idEntry ? ` /ID ${idEntry}` : ''} >>\nstartxref\n${pos}\n%%EOF\n`;
  parts.push(bytesOf(xref));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  report.objects = objs.size;
  // the result must load; unencrypted files are also re-saved through pdf-lib for a tidy layout
  let doc: PDFDocument;
  try { doc = await PDFDocument.load(out, { ignoreEncryption: true, updateMetadata: false, parseSpeed: 5000, throwOnInvalidObject: false } as any); } catch (e: any) { throw new PdfToolError(`The file could not be repaired: ${e?.message ?? e}`); }
  report.pages = doc.getPageCount();
  if (enc !== undefined) return { bytes: out, report };
  return { bytes: await doc.save({ useObjectStreams: true , objectsPerTick: 5000}), report };
}
