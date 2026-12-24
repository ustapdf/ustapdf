// Network access for digital-signature time-stamps and certificate revocation data (OCSP/CRL/CA certificates).
// The page cannot do this itself because these servers do not allow cross-origin requests.
// Restricted to http(s), the two PKI request types, small responses that are PKI data, and addresses that are
// not this machine (nethttp.cjs): the page cannot use it to read or reach anything else.
const TYPES = new Set(['application/timestamp-query', 'application/ocsp-request']);
const MAX = 10 * 1024 * 1024;

const fs = require('node:fs/promises');
const { pkiFetch, hostKind } = require('./nethttp.cjs');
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
      if (typeof o.url !== 'string' || !/^https?:\/\//i.test(o.url)) throw new Error('only http(s) URLs are allowed');
      const password = o.password === undefined && tsa && sameServer(tsa.url, o.url) ? tsa.password : o.password || undefined;
      if (password && !safeStorage.isEncryptionAvailable()) throw new Error('this system offers no secure storage for the password');
      // a password over plain http can be read on the way (a server on this machine or the local network aside)
      if (password && /^http:/i.test(o.url) && !(await hostKind(new URL(o.url).hostname))) throw new Error('a time-stamp server with a password needs an https address');
      tsa = { url: o.url, username: o.username || undefined, password };
      await fs.writeFile(tsaFile, JSON.stringify({ url: tsa.url, username: tsa.username, password: password ? safeStorage.encryptString(password).toString('base64') : undefined }, null, 2));
      return { url: tsa.url, username: tsa.username, hasPassword: !!password };
    });
  }
  ipcMain.handle('ustapdf:pki-http', async (_e, url, body, contentType) => {
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new Error('only http(s) URLs are allowed');
    if (body && !TYPES.has(contentType)) throw new Error('only time-stamp and OCSP requests may be sent');
    // credentials: from the URL (given by the call), else the stored login for this server
    const u = new URL(url);
    let user = decodeURIComponent(u.username), pw = decodeURIComponent(u.password);
    u.username = ''; u.password = '';
    url = u.toString();
    const mine = !!tsa && sameServer(tsa.url, url); // the server the user set up: allowed wherever it is, and it gets the stored login
    if (!user && mine && tsa.username) { user = tsa.username; pw = tsa.password ?? ''; }
    return pkiFetch(url, body, contentType, {
      maxBytes: MAX,
      trusted: (x) => !!tsa && sameServer(tsa.url, x),
      headers: (_x, hop) => (user && hop === 0 ? { Authorization: `Basic ${Buffer.from(`${user}:${pw}`).toString('base64')}` } : {}),
    });
  });
}

module.exports = { register };
