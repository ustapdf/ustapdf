// Network access for digital-signature time-stamps and certificate revocation data (OCSP/CRL/CA certificates).
// The page cannot do this itself because these servers do not allow cross-origin requests.
// Restricted to http(s), the two PKI request types, and small responses.
const TYPES = new Set(['application/timestamp-query', 'application/ocsp-request']);
const MAX = 10 * 1024 * 1024;

function register(ipcMain) {
  ipcMain.handle('ustapdf:pki-http', async (_e, url, body, contentType) => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new Error('only http(s) URLs are allowed');
    if (body && !TYPES.has(contentType)) throw new Error('only time-stamp and OCSP requests may be sent');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20000);
    try {
      const res = await fetch(url, { method: body ? 'POST' : 'GET', body: body ? Buffer.from(body) : undefined, headers: body ? { 'Content-Type': contentType } : undefined, signal: ctl.signal, redirect: 'follow' });
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.length > MAX) throw new Error(`${url}: response too large`);
      return buf;
    } finally {
      clearTimeout(timer);
    }
  });
}

module.exports = { register };
