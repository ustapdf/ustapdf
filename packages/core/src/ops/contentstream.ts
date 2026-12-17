/*
 * PDF content stream tokenizer: splits a content stream into operations while keeping the
 * exact source bytes of every operation, so a stream can be rewritten with operators inserted
 * between existing ones without re-serialising (and possibly altering) anything.
 */

export interface Operand { kind: 'number' | 'name' | 'string' | 'hex' | 'array' | 'dict' | 'bool' | 'null' | 'other'; text: string }
export interface Operation { op: string; operands: Operand[]; /** exact source text (latin1) incl. operands */ raw: string }

const WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIM = new Set(['(', ')', '<', '>', '[', ']', '{', '}', '/', '%']);

/** Tokenize a content stream (latin1 string). */
export function parseContent(src: string): Operation[] {
  const ops: Operation[] = [];
  let i = 0;
  const n = src.length;
  let operands: Operand[] = [];
  let start = -1;
  const isWs = (c: string) => WS.has(c.charCodeAt(0));
  const skipWs = () => {
    while (i < n) {
      const c = src[i];
      if (isWs(c)) i++;
      else if (c === '%') { while (i < n && src[i] !== '\n' && src[i] !== '\r') i++; }
      else break;
    }
  };
  const readString = () => {
    // literal string with balanced parentheses and escapes
    let depth = 0;
    const s = i;
    do {
      const c = src[i];
      if (c === '\\') i += 2;
      else { if (c === '(') depth++; else if (c === ')') depth--; i++; }
    } while (i < n && depth > 0);
    return src.slice(s, i);
  };
  const readHex = () => { const s = i; i = src.indexOf('>', i) + 1 || n; return src.slice(s, i); };
  const readRegular = () => { const s = i; while (i < n && !isWs(src[i]) && !DELIM.has(src[i])) i++; return src.slice(s, i); };
  const readName = () => { const s = i; i++; while (i < n && !isWs(src[i]) && !DELIM.has(src[i])) i++; return src.slice(s, i); };
  const readComposite = (open: string, close: string): string => {
    // arrays and dictionaries, with nested strings
    const s = i;
    let depth = 0;
    while (i < n) {
      if (src.startsWith(open, i)) { depth++; i += open.length; continue; }
      if (src.startsWith(close, i)) { depth--; i += close.length; if (depth === 0) break; continue; }
      const c = src[i];
      if (c === '(') { readString(); continue; }
      if (c === '<' && open === '[') { readHex(); continue; }
      if (c === '<' && src[i + 1] !== '<') { readHex(); continue; }
      if (c === '%') { while (i < n && src[i] !== '\n' && src[i] !== '\r') i++; continue; }
      i++;
    }
    return src.slice(s, i);
  };
  while (i < n) {
    skipWs();
    if (i >= n) break;
    const tokStart = i;
    const c = src[i];
    let operand: Operand | undefined;
    if (c === '(') operand = { kind: 'string', text: readString() };
    else if (c === '<' && src[i + 1] === '<') operand = { kind: 'dict', text: readComposite('<<', '>>') };
    else if (c === '<') operand = { kind: 'hex', text: readHex() };
    else if (c === '[') operand = { kind: 'array', text: readComposite('[', ']') };
    else if (c === '/') operand = { kind: 'name', text: readName() };
    else if (c === ')' || c === '>' || c === ']' || c === '}' || c === '{') { i++; continue; } // stray delimiter
    else {
      const w = readRegular();
      if (!w) { i++; continue; }
      if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(w)) operand = { kind: 'number', text: w };
      else if (w === 'true' || w === 'false') operand = { kind: 'bool', text: w };
      else if (w === 'null') operand = { kind: 'null', text: w };
      else {
        // operator
        if (start < 0) start = tokStart;
        if (w === 'BI') {
          // inline image: dictionary up to ID, binary data up to EI
          const idAt = src.slice(i).search(/\sID[\s]/);
          const dataStart = idAt < 0 ? n : i + idAt + 4;
          const rest = src.slice(dataStart);
          const ei = rest.search(/\sEI(?=[\s]|$)/);
          i = ei < 0 ? n : dataStart + ei + 3;
          ops.push({ op: 'BI', operands, raw: src.slice(start, i) });
        } else {
          ops.push({ op: w, operands, raw: src.slice(start, i) });
        }
        operands = [];
        start = -1;
        continue;
      }
    }
    if (start < 0) start = tokStart;
    operands.push(operand);
  }
  if (operands.length && start >= 0) ops.push({ op: '', operands, raw: src.slice(start) });
  return ops;
}

export const num = (o: Operand | undefined, d = 0) => (o && o.kind === 'number' ? parseFloat(o.text) : d);

export type Matrix = [number, number, number, number, number, number];
export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
/** m1 × m2 (PDF row-vector convention: a point is transformed by m1 first). */
export function mul(m1: Matrix, m2: Matrix): Matrix {
  return [
    m1[0] * m2[0] + m1[1] * m2[2], m1[0] * m2[1] + m1[1] * m2[3],
    m1[2] * m2[0] + m1[3] * m2[2], m1[2] * m2[1] + m1[3] * m2[3],
    m1[4] * m2[0] + m1[5] * m2[2] + m2[4], m1[4] * m2[1] + m1[5] * m2[3] + m2[5],
  ];
}
export const apply = (m: Matrix, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

export const TEXT_SHOW = new Set(['Tj', 'TJ', "'", '"']);
export const PATH_CONSTRUCT = new Set(['m', 'l', 'c', 'v', 'y', 'h', 're']);
export const PATH_PAINT = new Set(['S', 's', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'n']);
export const MARKED = new Set(['BMC', 'BDC', 'EMC', 'MP', 'DP']);
