/* Small shared helpers: zip (OOXML), XML, PNG. All isomorphic (Node + browser). */
import { strFromU8, strToU8, unzipSync, zipSync, zlibSync } from 'fflate';
import { XMLParser } from 'fast-xml-parser';

/* ------------------------------------------------------------------ zip */

/** Most a zip (an Office file, an e-book) may hold when opened: a small file must not unfold into gigabytes. */
const ZIP_MAX_BYTES = 1024 * 1024 * 1024, ZIP_MAX_FILES = 20000;

export function unzip(bytes: Uint8Array): Map<string, Uint8Array> {
  let total = 0, count = 0;
  const files = unzipSync(bytes, {
    filter(file) {
      total += file.originalSize;
      if (++count > ZIP_MAX_FILES || total > ZIP_MAX_BYTES) throw new Error('The file is too large when unpacked');
      return true;
    },
  });
  return new Map(Object.entries(files));
}

export function zip(files: Record<string, string | Uint8Array>): Uint8Array {
  const out: Record<string, Uint8Array> = {};
  for (const [k, v] of Object.entries(files)) out[k] = typeof v === 'string' ? strToU8(v) : v;
  return zipSync(out, { level: 6 });
}

export const text = (b: Uint8Array | undefined) => (b ? strFromU8(b) : '');

/* ------------------------------------------------------------------ XML (order-preserving) */

/** A parsed XML node: { tag, attrs, children, text } */
export interface XNode { tag: string; attrs: Record<string, string>; children: XNode[]; text?: string }

const parser = new XMLParser({
  preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '', trimValues: false,
  parseTagValue: false, parseAttributeValue: false, processEntities: true, htmlEntities: true,
});

export function parseXml(src: string): XNode[] {
  return convert(parser.parse(src));
}

function convert(arr: any[]): XNode[] {
  const out: XNode[] = [];
  for (const o of arr ?? []) {
    const attrs: Record<string, string> = o[':@'] ?? {};
    for (const k of Object.keys(o)) {
      if (k === ':@') continue;
      if (k === '#text') { out.push({ tag: '#text', attrs: {}, children: [], text: String(o[k]) }); continue; }
      out.push({ tag: k, attrs, children: convert(o[k]) });
    }
  }
  return out;
}

/** Local name without namespace prefix. */
export const local = (tag: string) => tag.slice(tag.indexOf(':') + 1);

export function kids(n: XNode | undefined, name?: string): XNode[] {
  if (!n) return [];
  return name ? n.children.filter((c) => local(c.tag) === name) : n.children.filter((c) => c.tag !== '#text');
}

export function kid(n: XNode | undefined, name: string): XNode | undefined {
  return n?.children.find((c) => local(c.tag) === name);
}

/** First descendant with this local name (depth-first). */
export function find(n: XNode | undefined, name: string): XNode | undefined {
  if (!n) return undefined;
  for (const c of n.children) {
    if (local(c.tag) === name) return c;
    const f = find(c, name);
    if (f) return f;
  }
  return undefined;
}

export function findAll(n: XNode | undefined, name: string, out: XNode[] = []): XNode[] {
  if (!n) return out;
  for (const c of n.children) {
    if (local(c.tag) === name) out.push(c);
    findAll(c, name, out);
  }
  return out;
}

export function attr(n: XNode | undefined, name: string): string | undefined {
  if (!n) return undefined;
  if (n.attrs[name] !== undefined) return n.attrs[name];
  for (const [k, v] of Object.entries(n.attrs)) if (local(k) === name) return v;
  return undefined;
}

export function textOf(n: XNode | undefined): string {
  if (!n) return '';
  if (n.tag === '#text') return n.text ?? '';
  return n.children.map(textOf).join('');
}

export function root(nodes: XNode[]): XNode | undefined {
  return nodes.find((n) => n.tag !== '#text' && !n.tag.startsWith('?'));
}

export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  // XML 1.0 forbids most control characters
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '');

/* ------------------------------------------------------------------ PNG */

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(parts: Uint8Array[]): number {
  let c = 0xffffffff;
  for (const p of parts) for (let i = 0; i < p.length; i++) c = CRC[(c ^ p[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  const t = strToU8(type);
  out.set(t, 4);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32([t, data]));
  return out;
}

/**
 * Encode raw pixels as PNG. channels: 1 gray, 2 gray+alpha, 3 RGB, 4 RGBA (8 bit),
 * or pass `palette` (RGB triples) with 8-bit indices.
 */
export function encodePng(width: number, height: number, pixels: Uint8Array, channels: 1 | 2 | 3 | 4, palette?: Uint8Array): Uint8Array {
  const colorType = palette ? 3 : channels === 1 ? 0 : channels === 2 ? 4 : channels === 3 ? 2 : 6;
  const stride = width * channels;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    raw.set(pixels.subarray(y * stride, y * stride + stride), y * (stride + 1) + 1);
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (palette) parts.push(chunk('PLTE', palette));
  parts.push(chunk('IDAT', zlibSync(raw, { level: 6 })), chunk('IEND', new Uint8Array(0)));
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

export { strToU8, strFromU8 };
