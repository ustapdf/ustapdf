/*
 * E-mail (.eml, Outlook .msg) and EPUB → HTML for the built-in converter (#32).
 * No dependencies: a MIME parser, a small Compound File (CFB) reader for .msg, and the EPUB
 * container (a zip of XHTML files in spine order).
 */
import { PdfToolError } from '../util.js';
import { parseXml, findAll, attr, root, unzip } from './binary.js';

export interface MailAttachment { name: string; mime: string; data: Uint8Array; cid?: string }
export interface Mail { subject: string; from: string; to: string; cc: string; date: string; html?: string; text?: string; attachments: MailAttachment[] }

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const latin1 = (b: Uint8Array) => { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return s; };
const bytesOf = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

function decodeCharset(b: Uint8Array, charset = 'utf-8'): string {
  try { return new TextDecoder(charset.trim().toLowerCase().replace(/^"|"$/g, '') || 'utf-8').decode(b); } catch { return new TextDecoder('utf-8').decode(b); }
}

function b64(s: string): Uint8Array {
  const clean = s.replace(/[^A-Za-z0-9+/=]/g, '');
  try { return bytesOf(atob(clean)); } catch { return bytesOf(atob(clean.replace(/=+$/, '').slice(0, Math.floor(clean.replace(/=+$/, '').length / 4) * 4))); }
}

function qp(s: string, header = false): Uint8Array {
  if (header) s = s.replace(/_/g, ' ');
  s = s.replace(/=\r?\n/g, '');
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(s.slice(i + 1, i + 3))) { out.push(parseInt(s.slice(i + 1, i + 3), 16)); i += 2; }
    else out.push(s.charCodeAt(i) & 0xff);
  }
  return Uint8Array.from(out);
}

/** RFC 2047 encoded words: =?utf-8?B?...?= / =?iso-8859-9?Q?...?= */
export function decodeWords(s: string): string {
  return s.replace(/(=\?[^?]+\?[bBqQ]\?[^?]*\?=)\s+(?==\?)/g, '$1')
    .replace(/=\?([^?*]+)(?:\*[^?]*)?\?([bBqQ])\?([^?]*)\?=/g, (_, cs, enc, txt) => decodeCharset(enc.toUpperCase() === 'B' ? b64(txt) : qp(txt, true), cs));
}

interface Part { headers: Map<string, string>; body: string /* latin1 bytes */ }

function splitPart(raw: string): Part {
  const m = /\r?\n\r?\n/.exec(raw);
  const head = m ? raw.slice(0, m.index) : raw;
  const body = m ? raw.slice(m.index + m[0].length) : '';
  const headers = new Map<string, string>();
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) { const k = line.slice(0, i).trim().toLowerCase(); if (!headers.has(k)) headers.set(k, line.slice(i + 1).trim()); }
  }
  return { headers, body };
}

function param(h: string | undefined, name: string): string | undefined {
  if (!h) return undefined;
  const ext = new RegExp(`(?:^|;)\\s*${name}\\*=([^;]+)`, 'i').exec(h); // RFC 2231: utf-8''na%C3%AFve.pdf
  if (ext) { const [, cs, , v] = /^([^']*)'([^']*)'(.*)$/.exec(ext[1].trim().replace(/^"|"$/g, '')) ?? [, 'utf-8', '', ext[1]]; try { return decodeCharset(bytesOf(unescape(v!)), cs || 'utf-8'); } catch { return v; } }
  const m = new RegExp(`(?:^|;)\\s*${name}=("([^"]*)"|[^;]+)`, 'i').exec(h);
  return m ? decodeWords((m[2] ?? m[1]).trim()) : undefined;
}

function partBytes(p: Part): Uint8Array {
  const enc = (p.headers.get('content-transfer-encoding') ?? '').toLowerCase();
  return enc === 'base64' ? b64(p.body) : enc === 'quoted-printable' ? qp(p.body) : bytesOf(p.body);
}

/** Parse an RFC 822 / MIME message (.eml). */
export function parseEml(bytes: Uint8Array): Mail {
  const top = splitPart(latin1(bytes));
  const mail: Mail = {
    subject: decodeWords(top.headers.get('subject') ?? ''), from: decodeWords(top.headers.get('from') ?? ''),
    to: decodeWords(top.headers.get('to') ?? ''), cc: decodeWords(top.headers.get('cc') ?? ''), date: top.headers.get('date') ?? '', attachments: [],
  };
  const walk = (p: Part, depth = 0) => {
    const ct = p.headers.get('content-type') ?? 'text/plain';
    const type = ct.split(';')[0].trim().toLowerCase();
    const disp = p.headers.get('content-disposition') ?? '';
    const name = param(disp, 'filename') ?? param(ct, 'name');
    if (type.startsWith('multipart/') && depth < 20) {
      const boundary = param(ct, 'boundary');
      if (!boundary) return;
      const parts = p.body.split(new RegExp(`\\r?\\n?--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?[ \\t]*(?:\\r?\\n|$)`));
      for (const raw of parts.slice(1)) if (raw.trim()) walk(splitPart(raw), depth + 1);
      return;
    }
    const attached = /^attachment/i.test(disp) || (name && !/^text\/(plain|html)$/.test(type));
    if (!attached && type === 'text/html' && mail.html === undefined) { mail.html = decodeCharset(partBytes(p), param(ct, 'charset')); return; }
    if (!attached && type === 'text/plain' && mail.text === undefined) { mail.text = decodeCharset(partBytes(p), param(ct, 'charset')); return; }
    if (type === 'message/rfc822' && !name) { mail.attachments.push({ name: 'message.eml', mime: type, data: partBytes(p) }); return; }
    const cid = p.headers.get('content-id')?.replace(/^<|>$/g, '');
    mail.attachments.push({ name: name ?? `attachment-${mail.attachments.length + 1}${type.startsWith('image/') ? `.${type.slice(6)}` : ''}`, mime: type, data: partBytes(p), cid });
  };
  walk(top);
  return mail;
}

/* ------------------------------------------------------------------ Outlook .msg (CFB) */

/** Read every stream of a Compound File Binary, by path ("storage/stream"). */
export function readCfb(b: Uint8Array): Map<string, Uint8Array> {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (dv.getUint32(0, true) !== 0xe011cfd0 || dv.getUint32(4, true) !== 0xe11ab1a1) throw new PdfToolError('Not an Outlook .msg file (no compound file header)');
  const ss = 1 << dv.getUint16(0x1e, true);
  const mss = 1 << dv.getUint16(0x20, true);
  const cutoff = dv.getUint32(0x38, true);
  const sector = (id: number) => (id + 1) * ss;
  const END = 0xfffffffa;
  // FAT sector ids: 109 in the header, then the DIFAT chain
  const fatIds: number[] = [];
  for (let i = 0; i < 109; i++) { const v = dv.getUint32(0x4c + i * 4, true); if (v < END) fatIds.push(v); }
  for (let d = dv.getUint32(0x44, true), n = 0; d < END && n < 1e5; n++) {
    const o = sector(d);
    for (let i = 0; i < ss / 4 - 1; i++) { const v = dv.getUint32(o + i * 4, true); if (v < END) fatIds.push(v); }
    d = dv.getUint32(o + ss - 4, true);
  }
  const fat = new Uint32Array(fatIds.length * (ss / 4));
  fatIds.forEach((id, k) => { for (let i = 0; i < ss / 4; i++) fat[k * (ss / 4) + i] = dv.getUint32(sector(id) + i * 4, true); });
  const chain = (start: number, table: Uint32Array) => { const out: number[] = []; for (let s = start; s < END && out.length < table.length; s = table[s]) out.push(s); return out; };
  const readChain = (start: number) => { const ids = chain(start, fat); const out = new Uint8Array(ids.length * ss); ids.forEach((id, i) => out.set(b.subarray(sector(id), sector(id) + ss), i * ss)); return out; };
  const dir = readChain(dv.getUint32(0x30, true));
  const ddv = new DataView(dir.buffer);
  interface Entry { name: string; type: number; left: number; right: number; child: number; start: number; size: number }
  const entries: Entry[] = [];
  for (let o = 0; o + 128 <= dir.length; o += 128) {
    const nl = ddv.getUint16(o + 0x40, true);
    entries.push({
      name: new TextDecoder('utf-16le').decode(dir.subarray(o, o + Math.max(0, nl - 2))), type: dir[o + 0x42],
      left: ddv.getUint32(o + 0x44, true), right: ddv.getUint32(o + 0x48, true), child: ddv.getUint32(o + 0x4c, true),
      start: ddv.getUint32(o + 0x74, true), size: ddv.getUint32(o + 0x78, true),
    });
  }
  const root = entries[0];
  const ministream = root ? readChain(root.start) : new Uint8Array();
  const mfStart = dv.getUint32(0x3c, true);
  const mfBytes = mfStart < END ? readChain(mfStart) : new Uint8Array();
  const minifat = new Uint32Array(mfBytes.buffer, 0, Math.floor(mfBytes.length / 4));
  const streamOf = (e: Entry) => {
    if (e.size < cutoff) {
      const ids = chain(e.start, minifat);
      const out = new Uint8Array(ids.length * mss);
      ids.forEach((id, i) => out.set(ministream.subarray(id * mss, id * mss + mss), i * mss));
      return out.subarray(0, e.size);
    }
    return readChain(e.start).subarray(0, e.size);
  };
  const files = new Map<string, Uint8Array>();
  const visit = (id: number, prefix: string, depth: number) => {
    if (id >= entries.length || depth > 64) return;
    const e = entries[id];
    visit(e.left, prefix, depth + 1);
    const p = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.type === 2) files.set(p, streamOf(e));
    else if (e.type === 1) visit(e.child, p, depth + 1);
    visit(e.right, prefix, depth + 1);
  };
  if (root) visit(root.child, '', 0);
  return files;
}

/** Parse an Outlook .msg message. */
export function parseMsg(bytes: Uint8Array): Mail {
  const f = readCfb(bytes);
  const prop = (dir: string, tag: string): string | Uint8Array | undefined => {
    const pre = `${dir ? `${dir}/` : ''}__substg1.0_${tag}`;
    const u = f.get(`${pre}001F`);
    if (u) return new TextDecoder('utf-16le').decode(u).replace(/\0+$/, '');
    const a = f.get(`${pre}001E`);
    if (a) return decodeCharset(a, 'windows-1252').replace(/\0+$/, '');
    return f.get(`${pre}0102`);
  };
  const str = (dir: string, tag: string) => { const v = prop(dir, tag); return typeof v === 'string' ? v : v ? new TextDecoder().decode(v) : ''; };
  // the sent / delivered time is a PT_SYSTIME in the fixed-size property stream
  let date = '';
  const headers = str('', '007D');
  const hd = /^Date:\s*(.+)$/im.exec(headers);
  if (hd) date = hd[1].trim();
  const ps = f.get('__properties_version1.0');
  if (!date && ps) {
    const pv = new DataView(ps.buffer, ps.byteOffset, ps.byteLength);
    for (let o = 32; o + 16 <= ps.length; o += 16) {
      const tag = pv.getUint32(o, true);
      if (tag === 0x00390040 || tag === 0x0e060040) {
        const ft = Number(pv.getBigUint64(o + 8, true));
        if (ft) { date = new Date(ft / 1e4 - 11644473600000).toUTCString(); break; }
      }
    }
  }
  const fromName = str('', '0C1A');
  const fromMail = str('', '5D01') || str('', '0C1F') || str('', '0065');
  const html = prop('', '1013');
  const mail: Mail = {
    subject: str('', '0037'), from: fromName && fromMail && !fromName.includes(fromMail) ? `${fromName} <${fromMail}>` : fromName || fromMail,
    to: str('', '0E04'), cc: str('', '0E03'), date,
    html: html ? (typeof html === 'string' ? html : decodeCharset(html, /charset=["']?([\w-]+)/i.exec(latin1(html.subarray(0, 2000)))?.[1] ?? 'utf-8')) : undefined,
    text: str('', '1000') || undefined, attachments: [],
  };
  const dirs = [...new Set([...f.keys()].map((k) => /^(__attach_version1\.0_#[0-9A-F]{8})\//i.exec(k)?.[1]).filter(Boolean) as string[])].sort();
  for (const d of dirs) {
    const data = prop(d, '3701');
    if (!(data instanceof Uint8Array)) continue; // embedded messages / OLE objects are skipped
    mail.attachments.push({ name: str(d, '3707') || str(d, '3704') || `attachment-${mail.attachments.length + 1}`, mime: str(d, '370E') || 'application/octet-stream', data, cid: str(d, '3712') || undefined });
  }
  return mail;
}

/* ------------------------------------------------------------------ to HTML */

const imgMime = (a: MailAttachment) => (/^image\/(png|jpe?g)$/i.test(a.mime) ? a.mime : /\.png$/i.test(a.name) ? 'image/png' : /\.jpe?g$/i.test(a.name) ? 'image/jpeg' : undefined);
const dataUri = (mime: string, d: Uint8Array) => `data:${mime};base64,${btoa(latin1(d))}`;

/** One HTML page for a mail: a header table, then the body; inline (cid:) images resolved. */
export function mailToHtml(m: Mail): { html: string; attachments: MailAttachment[] } {
  const used = new Set<MailAttachment>();
  let body: string;
  if (m.html) {
    body = (/<body[^>]*>([\s\S]*)<\/body>/i.exec(m.html)?.[1] ?? m.html)
      .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
      .replace(/src=["']cid:([^"']+)["']/gi, (all, cid) => {
        const a = m.attachments.find((x) => x.cid === cid || x.name === cid);
        const mime = a && imgMime(a);
        if (!a || !mime) return all;
        used.add(a);
        return `src="${dataUri(mime, a.data)}"`;
      });
  } else {
    body = (m.text ?? '').split(/\r?\n\r?\n/).map((p) => `<p>${esc(p).replace(/\r?\n/g, '<br>')}</p>`).join('\n');
  }
  const rest = m.attachments.filter((a) => !used.has(a));
  const row = (k: string, v: string) => (v ? `<tr><td><b>${k}</b></td><td>${esc(v)}</td></tr>` : '');
  const html = `<html><head><title>${esc(m.subject || 'E-mail')}</title></head><body>
<h2>${esc(m.subject || '(no subject)')}</h2>
<table>${row('From', m.from)}${row('To', m.to)}${row('Cc', m.cc)}${row('Date', m.date)}${row('Attachments', rest.map((a) => a.name).join(', '))}</table>
<hr>
${body}
</body></html>`;
  return { html, attachments: rest };
}

/** An EPUB as one HTML document (chapters in spine order, each on a new page) and its images. */
export function epubToHtml(bytes: Uint8Array): { html: string; title: string; images: (src: string) => Uint8Array | undefined } {
  const files = unzip(bytes);
  const text = (p: string) => { const f = files.get(p); return f ? new TextDecoder().decode(f) : undefined; };
  const container = text('META-INF/container.xml');
  const opfPath = container && /full-path=["']([^"']+)["']/.exec(container)?.[1];
  const opfSrc = opfPath && text(opfPath);
  if (!opfPath || !opfSrc) throw new PdfToolError('Not an EPUB (META-INF/container.xml or the package file is missing)');
  const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const opf = root(parseXml(opfSrc));
  const manifest = new Map<string, { href: string; type: string }>();
  for (const it of findAll(opf, 'item')) manifest.set(attr(it, 'id') ?? '', { href: decodeURIComponent(attr(it, 'href') ?? ''), type: attr(it, 'media-type') ?? '' });
  const title = /<dc:title[^>]*>([\s\S]*?)<\/dc:title>/i.exec(opfSrc)?.[1]?.trim() ?? 'EPUB';
  const author = /<dc:creator[^>]*>([\s\S]*?)<\/dc:creator>/i.exec(opfSrc)?.[1]?.trim();
  const resolve = (from: string, href: string) => {
    const parts = (from.slice(0, from.lastIndexOf('/') + 1) + href.split('#')[0]).split('/');
    const out: string[] = [];
    for (const p of parts) { if (p === '..') out.pop(); else if (p && p !== '.') out.push(p); }
    return out.join('/');
  };
  const chapters: string[] = [];
  for (const ref of findAll(opf, 'itemref')) {
    const item = manifest.get(attr(ref, 'idref') ?? '');
    if (!item || !/x?html/.test(item.type)) continue;
    const p = base + item.href;
    const src = text(p);
    if (!src) continue;
    const inner = (/<body[^>]*>([\s\S]*)<\/body>/i.exec(src)?.[1] ?? src)
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
      .replace(/<svg[\s\S]*?<image[^>]*(?:xlink:)?href=["']([^"']+)["'][\s\S]*?<\/svg>/gi, (_, h) => `<img src="${h}">`)
      .replace(/(<img[^>]*\ssrc=["'])([^"']+)(["'])/gi, (_, a, s, c) => `${a}${/^data:/.test(s) ? s : `epub:${resolve(p, decodeURIComponent(s))}`}${c}`);
    chapters.push(`<div style="page-break-before: always">${inner}</div>`);
  }
  if (!chapters.length) throw new PdfToolError('The EPUB has no readable chapters');
  const html = `<html><head><title>${esc(title)}</title></head><body><h1>${esc(title)}</h1>${author ? `<p>${esc(author)}</p>` : ''}${chapters.join('\n')}</body></html>`;
  return { html, title, images: (s) => (s.startsWith('epub:') ? files.get(s.slice(5)) : undefined) };
}
