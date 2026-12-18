// Network access for digital-signature time-stamps and certificate revocation data (OCSP/CRL/CA certificates).
// The page cannot do this itself because these servers do not allow cross-origin requests.
// Restricted to http(s), the two PKI request types, and small responses.
const TYPES = new Set(['application/timestamp-query', 'application/ocsp-request']);
const MAX = 10 * 1024 * 1024;

const fs = require('node:fs/promises');
const path = require('node:path');

/*
 * The user's own time-stamp server (#4). The login is kept here in the main process, encrypted
 * with the operating system's key store (safeStorage), and added to requests for that server
 * only: the page never sees the password.
 */
let tsaFile;
let tsa = null; // { url, username, password }

async function loadTsa(safeStorage) {
  try {
    const j = JSON.parse(await fs.readFile(tsaFile, 'utf8'));
    tsa = { url: j.url, username: j.username, password: j.password && safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(Buffer.from(j.password, 'base64')) : undefined };
  } catch { tsa = null; }
}

function sameServer(a, b) {
  try { const x = new URL(a), y = new URL(b); return x.origin === y.origin && x.pathname === y.pathname; } catch { return false; }
}

function register(ipcMain, app, safeStorage) {
  if (app && safeStorage) {
    tsaFile = path.join(app.getPath('userData'), 'tsa.json');
    const ready = app.whenReady().then(() => loadTsa(safeStorage));
    ipcMain.handle('ustapdf:tsa-get', async () => { await ready; return tsa ? { url: tsa.url, username: tsa.username, hasPassword: !!tsa.password } : null; });
    ipcMain.handle('ustapdf:tsa-set', async (_e, o) => {
      await ready;
      if (!o || !o.url) { tsa = null; await fs.rm(tsaFile, { force: true }); return null; }
      if (!/^https?:\/\//i.test(o.url)) throw new Error('only http(s) URLs are allowed');
      const password = o.password === undefined && tsa && sameServer(tsa.url, o.url) ? tsa.password : o.password || undefined;
      if (password && !safeStorage.isEncryptionAvailable()) throw new Error('this system offers no secure storage for the password');
      tsa = { url: o.url, username: o.username || undefined, password };
      await fs.writeFile(tsaFile, JSON.stringify({ url: tsa.url, username: tsa.username, password: password ? safeStorage.encryptString(password).toString('base64') : undefined }, null, 2));
      return { url: tsa.url, username: tsa.username, hasPassword: !!password };
    });
  }
  ipcMain.handle('ustapdf:pki-http', async (_e, url, body, contentType) => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new Error('only http(s) URLs are allowed');
    if (body && !TYPES.has(contentType)) throw new Error('only time-stamp and OCSP requests may be sent');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20000);
    // credentials: from the URL (given by the call), else the stored login for this server
    const u = new URL(url);
    let user = decodeURIComponent(u.username), pw = decodeURIComponent(u.password);
    u.username = ''; u.password = '';
    url = u.toString();
    if (!user && tsa?.username && sameServer(tsa.url, url)) { user = tsa.username; pw = tsa.password ?? ''; }
    const headers = {};
    if (body) headers['Content-Type'] = contentType;
    if (user) headers.Authorization = `Basic ${Buffer.from(`${user}:${pw}`).toString('base64')}`;
    try {
      const res = await fetch(url, { method: body ? 'POST' : 'GET', body: body ? Buffer.from(body) : undefined, headers, signal: ctl.signal, redirect: 'follow' });
      if (res.status === 401 || res.status === 403) throw new Error(`${url}: HTTP ${res.status} (the time-stamp server needs a login, or the user name / password is wrong)`);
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
