// HTTP for time-stamp servers and certificate revocation data, for the page (which may not make such
// requests itself). The addresses come from documents and from what the page asks, so they are not trusted:
// no request to this machine or to link-local addresses, every redirect checked again, the answer read with
// a size limit, and only data of the kinds asked for here (DER or PEM) handed back. The same rules as
// packages/mcp/src/nethttp.ts.
const dns = require('node:dns/promises');
const net = require('node:net');

/** 'loopback', 'link-local', 'private', or undefined for a public address. */
function addressKind(ip) {
  let a = String(ip).toLowerCase().replace(/^\[|\]$/g, '');
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(a) || /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(a);
  if (m) a = m[2] === undefined ? m[1] : [parseInt(m[1], 16) >> 8, parseInt(m[1], 16) & 255, parseInt(m[2], 16) >> 8, parseInt(m[2], 16) & 255].join('.');
  if (net.isIPv4(a)) {
    const [x, y] = a.split('.').map(Number);
    if (x === 127 || x === 0) return 'loopback';
    if (x === 169 && y === 254) return 'link-local';
    if (x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 100 && y >= 64 && y <= 127)) return 'private';
    return x >= 224 ? 'link-local' : undefined;
  }
  if (a === '::1' || a === '::') return 'loopback';
  if (/^fe[89ab]/.test(a) || a.startsWith('ff')) return 'link-local';
  if (/^f[cd]/.test(a)) return 'private';
  return undefined;
}

/** The least public kind among the addresses a host name stands for ('unknown' when it has none). */
async function hostKind(hostname) {
  const host = String(hostname).replace(/^\[|\]$/g, '');
  const ips = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true }).catch(() => [])).map((x) => x.address);
  if (!ips.length) return 'unknown';
  const kinds = ips.map(addressKind);
  return kinds.find((k) => k === 'loopback') || kinds.find((k) => k === 'link-local') || kinds.find((k) => k === 'private');
}

/** DER (a SEQUENCE) or PEM: what a time-stamp, an OCSP answer, a CRL and a certificate are. */
const pkiData = (b) => b.length > 4 && (b[0] === 0x30 || Buffer.from(b.subarray(0, 11)).toString('latin1') === '-----BEGIN ');

/**
 * GET (or POST body) with the rules above. o.trusted(url): an address the user configured, allowed wherever it is.
 * o.headers(url, hop): extra headers for a hop (a login goes to the first server only).
 */
async function pkiFetch(start, body, contentType, o = {}) {
  const max = o.maxBytes || 10 * 1024 * 1024;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), o.timeoutMs || 20000);
  let u = new URL(start);
  const shown = u.toString();
  try {
    for (let hop = 0; hop < 5; hop++) {
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('only http(s) URLs are allowed');
      if (!(o.trusted && o.trusted(u.toString()))) {
        const kind = await hostKind(u.hostname);
        if (kind === 'unknown') throw new Error(`${u.host}: the address was not found`);
        if (kind === 'loopback' || kind === 'link-local') throw new Error(`${u.host}: requests to ${kind === 'loopback' ? 'this machine' : 'link-local addresses'} are not made`);
      }
      const headers = { ...(body ? { 'Content-Type': contentType } : {}), ...((o.headers && o.headers(u.toString(), hop)) || {}) };
      const res = await fetch(u, { method: body ? 'POST' : 'GET', body: body ? Buffer.from(body) : undefined, headers, signal: ctl.signal, redirect: 'manual' });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        u = new URL(res.headers.get('location'), u);
        if (res.body) await res.body.cancel().catch(() => {});
        continue;
      }
      if (res.status === 401 || res.status === 403) throw new Error(`${shown}: HTTP ${res.status} (the time-stamp server needs a login, or the user name / password is wrong)`);
      if (!res.ok) throw new Error(`${shown}: HTTP ${res.status}`);
      const chunks = [];
      let size = 0;
      for await (const c of res.body) {
        size += c.byteLength;
        if (size > max) { ctl.abort(); throw new Error(`${shown}: response too large`); }
        chunks.push(c);
      }
      const out = new Uint8Array(Buffer.concat(chunks));
      if (!pkiData(out)) throw new Error(`${shown}: the answer is not a time-stamp, a certificate or revocation data`);
      return out;
    }
    throw new Error(`${shown}: too many redirects`);
  } catch (e) {
    throw e && e.name === 'AbortError' ? new Error(`${shown}: timed out`) : e;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { addressKind, hostKind, pkiData, pkiFetch };
