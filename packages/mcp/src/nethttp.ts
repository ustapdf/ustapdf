/*
 * HTTP for time-stamp servers and certificate revocation data (CRL, OCSP, issuer certificates).
 *
 * The addresses come from tool arguments and from certificates inside documents, so they are not trusted:
 * a request must not reach this machine, link-local addresses (cloud metadata services live there) or,
 * for a server that works for other people (the REST API), the private network. Every redirect is checked
 * again, and the answer is read with a size limit instead of being buffered whole.
 */
import dns from 'node:dns/promises';
import net from 'node:net';
import { PdfToolError } from '@ustapdf/core';

export interface NetPolicy {
  /** also refuse private-network addresses (10/8, 172.16/12, 192.168/16, fc00::/7): for servers used by others */
  publicOnly?: boolean;
  /** addresses the operator configured, allowed whatever they resolve to (their own time-stamp server) */
  trusted?: (url: string) => boolean;
  maxBytes?: number;
  timeoutMs?: number;
}

/** What kind of address this is: 'loopback', 'link-local', 'private', or undefined for a public one. */
export function addressKind(ip: string): 'loopback' | 'link-local' | 'private' | undefined {
  let a = ip.toLowerCase().replace(/^\[|\]$/g, '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a) ?? /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(a);
  if (mapped) a = mapped[2] === undefined ? mapped[1] : [parseInt(mapped[1], 16) >> 8, parseInt(mapped[1], 16) & 255, parseInt(mapped[2], 16) >> 8, parseInt(mapped[2], 16) & 255].join('.');
  if (net.isIPv4(a)) {
    const [x, y] = a.split('.').map(Number);
    if (x === 127 || x === 0) return 'loopback';
    if (x === 169 && y === 254) return 'link-local';
    if (x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 100 && y >= 64 && y <= 127)) return 'private';
    return x >= 224 ? 'link-local' : undefined; // multicast and reserved: never a server
  }
  if (a === '::1' || a === '::') return 'loopback';
  if (/^fe[89ab]/.test(a) || a.startsWith('ff')) return 'link-local';
  if (/^f[cd]/.test(a)) return 'private';
  return undefined;
}

async function checkHost(url: URL, p: NetPolicy): Promise<void> {
  if (p.trusted?.(url.toString())) return;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const ips = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true }).catch(() => [])).map((x) => x.address);
  if (!ips.length) throw new PdfToolError(`${url.host}: the address was not found`);
  for (const ip of ips) {
    const kind = addressKind(ip);
    if (kind === 'loopback' || kind === 'link-local' || (kind === 'private' && p.publicOnly)) {
      throw new PdfToolError(`${url.host}: requests to ${kind === 'private' ? 'the private network' : kind === 'loopback' ? 'this machine' : 'link-local addresses'} are not made`, { why: 'the address came from a document or a tool call, not from the user\'s settings' });
    }
  }
}

export function nodeHttp(p: NetPolicy = {}): (url: string, body?: Uint8Array, contentType?: string) => Promise<Uint8Array> {
  const max = p.maxBytes ?? 20 * 1024 * 1024;
  return async (start, body, contentType) => {
    let u: URL;
    try { u = new URL(start); } catch { throw new PdfToolError(`not an address: ${start}`); }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), p.timeoutMs ?? 20000);
    // credentials in the address go as HTTP basic auth, to the first server only, and are never shown
    const auth = u.username ? `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}` : undefined;
    u.username = ''; u.password = '';
    const shown = u.toString();
    try {
      for (let hop = 0; hop < 5; hop++) {
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new PdfToolError(`only http(s) URLs are supported: ${shown}`);
        await checkHost(u, p);
        const headers: Record<string, string> = {};
        if (contentType) headers['Content-Type'] = contentType;
        if (auth && hop === 0) headers.Authorization = auth;
        const res = await fetch(u, { method: body ? 'POST' : 'GET', body: body as any, headers, signal: ctl.signal, redirect: 'manual' });
        if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
          u = new URL(res.headers.get('location')!, u);
          await res.body?.cancel().catch(() => {});
          continue;
        }
        if (res.status === 401 || res.status === 403) throw new PdfToolError(`${shown}: HTTP ${res.status} — the time-stamp server needs a login, or the user name / password is wrong`);
        if (!res.ok) throw new PdfToolError(`${shown}: HTTP ${res.status}`);
        if (Number(res.headers.get('content-length') ?? 0) > max) throw new PdfToolError(`${shown}: response too large`);
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const c of res.body as any as AsyncIterable<Uint8Array>) {
          size += c.byteLength;
          if (size > max) { ctl.abort(); throw new PdfToolError(`${shown}: response too large`); }
          chunks.push(c);
        }
        const out = new Uint8Array(size);
        let at = 0;
        for (const c of chunks) { out.set(c, at); at += c.byteLength; }
        return out;
      }
      throw new PdfToolError(`${shown}: too many redirects`);
    } catch (e: any) {
      if (e instanceof PdfToolError) throw e;
      throw new PdfToolError(`${shown}: ${e?.name === 'AbortError' ? 'timed out' : e?.message ?? e}`);
    } finally { clearTimeout(timer); }
  };
}
