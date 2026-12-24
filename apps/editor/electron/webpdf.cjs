// A web page as a PDF. The page is loaded in a hidden window of its own that shares nothing with the
// editor: its own throw-away session (no cookies kept), no permissions, no downloads, no new windows.
const PAPERS = new Set(['A3', 'A4', 'A5', 'Letter', 'Legal']);
const { hostKind } = require('./nethttp.cjs');

/** What the editor may ask for, checked. Throws when the address is not a web address. */
function webOptions(o) {
  o = o && typeof o === 'object' ? o : {};
  let url;
  try { url = new URL(String(o.url || '').trim()); } catch { throw new Error('not a web address'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('only http and https addresses can be turned into a PDF');
  if (url.username || url.password) throw new Error('addresses with a user name or password in them are not opened');
  const margin = Math.min(50, Math.max(0, Number.isFinite(Number(o.margin)) ? Number(o.margin) : 10)) / 25.4;
  return {
    url: url.href,
    // time for late content (pictures, fonts) after the page says it is loaded
    wait: Math.min(15000, Math.max(0, Math.round(Number(o.wait)) || 1500)),
    pdf: {
      printBackground: o.background !== false, landscape: o.landscape === true,
      pageSize: typeof o.paper === 'string' && PAPERS.has(o.paper) ? o.paper : 'A4',
      margins: { top: margin, bottom: margin, left: margin, right: margin },
      generateTaggedPDF: true, generateDocumentOutline: true,
    },
  };
}

/** A file name from the page's title: without the characters a file name cannot hold. */
function fileName(title, url) {
  let host = 'web';
  try { host = new URL(url).hostname.replace(/^www\./, '') || 'web'; } catch { /* keeps "web" */ }
  const clean = String(title || '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return `${clean || host}.pdf`;
}

function register(ipcMain) {
  ipcMain.handle('ustapdf:web-to-pdf', async (_e, o) => {
    let opts;
    try { opts = webOptions(o); } catch (e) { return { ok: false, error: e.message }; }
    const { BrowserWindow, session } = require('electron');
    // not "persist:": kept in memory only and gone with the window
    const ses = session.fromPartition(`webpdf-${Date.now()}-${Math.random().toString(36).slice(2)}`, { cache: false });
    ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
    ses.setPermissionCheckHandler(() => false);
    ses.on('will-download', (ev) => ev.preventDefault());
    const w = new BrowserWindow({ show: false, width: 1280, height: 1600, skipTaskbar: true, focusable: false, webPreferences: { session: ses, sandbox: true, contextIsolation: true, disableDialogs: true, nodeIntegration: false } });
    w.webContents.setAudioMuted(true);
    w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    w.webContents.on('will-navigate', (ev, to) => { if (!/^https?:/i.test(to)) ev.preventDefault(); });
    // a page on the internet may not make this window fetch from this machine or the local network (the editor's
    // own bridge, a router, an intranet): only a page that is itself there may, because the user asked for it
    const kinds = new Map();
    const kindOf = (host) => { if (!kinds.has(host)) kinds.set(host, hostKind(host)); return kinds.get(host); };
    const startsLocal = !!(await kindOf(new URL(opts.url).hostname));
    ses.webRequest.onBeforeRequest(async (d, cb) => {
      let u;
      try { u = new URL(d.url); } catch { return cb({ cancel: true }); }
      if (!/^(https?|wss?):$/.test(u.protocol)) return cb({ cancel: !/^(data|blob|about):$/.test(u.protocol) });
      cb({ cancel: !startsLocal && !!(await kindOf(u.hostname)) });
    });
    let timer;
    try {
      await Promise.race([w.loadURL(opts.url), new Promise((_r, rej) => { timer = setTimeout(() => rej(new Error('the page took too long to load')), 60000); })]);
      clearTimeout(timer);
      await new Promise((r) => setTimeout(r, opts.wait));
      const title = w.webContents.getTitle();
      const data = await Promise.race([w.webContents.printToPDF(opts.pdf), new Promise((_r, rej) => { timer = setTimeout(() => rej(new Error('the page took too long to turn into a PDF')), 120000); })]);
      if (data.length > 300 * 1024 * 1024) throw new Error('the page is too large');
      return { ok: true, data: new Uint8Array(data), name: fileName(title, opts.url), title };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    } finally {
      clearTimeout(timer);
      if (!w.isDestroyed()) w.destroy();
      ses.clearStorageData().catch(() => {});
    }
  });
}

module.exports = { register, webOptions, fileName };
