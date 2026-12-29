// UstaPDF desktop app (Electron): the web editor plus native open/save dialogs and .pdf file association.
const { app, BrowserWindow, dialog, ipcMain, shell, Menu, safeStorage, session } = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const { createKnownFiles } = require('./paths.cjs');
const { endPrograms, sweepInstallers, sweepTemp } = require('./leftovers.cjs');

// Where the program was started from is where the PDF lies, often a download folder. Nothing is looked for
// there: relative paths on the command line are settled now, then the working folder is the user's own.
const startDir = process.cwd();
try { process.chdir(os.homedir()); } catch { /* stays */ }

// Only the editor's own page, in its own window, may ask this side for anything.
const handle0 = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, fn) => handle0(channel, (e, ...args) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents || e.senderFrame !== win.webContents.mainFrame) throw new Error('not allowed');
  return fn(e, ...args);
});
const indexFile = path.join(__dirname, '..', 'dist', 'index.html');
const indexUrl = pathToFileURL(indexFile).href;
let known = createKnownFiles(); // replaced when the app is ready (it needs the user data folder)

let win;
let imported = false;
const pendingFiles = [];
// files to turn into a PDF (Explorer's "Make a PDF with UstaPDF"), waiting for the page
const pendingConverts = [];
const { convertArgs } = require('./shellmenu.cjs');

async function sendConvert(p) {
  try {
    const data = await fs.readFile(p);
    win.webContents.send('ustapdf:convert-file', { name: path.basename(p), path: p, data: new Uint8Array(data) });
  } catch (e) {
    dialog.showErrorBox('UstaPDF', `${p}\n${e.message}`);
  }
}

function pdfArgs(argv, cwd = startDir) {
  return argv.slice(1).filter((a) => /\.pdf$/i.test(a) && !a.startsWith('-')).map((a) => path.resolve(cwd, a));
}

async function sendFile(p) {
  try {
    const data = await fs.readFile(p);
    known.remember(p); // opened by the user (Explorer, the command line, the Dock)
    win.webContents.send('ustapdf:open-file', { name: path.basename(p), path: p, data: new Uint8Array(data) });
  } catch (e) {
    dialog.showErrorBox('UstaPDF', `${p}\n${e.message}`);
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 900,
    minHeight: 600,
    title: 'UstaPDF',
    backgroundColor: '#eef1f5',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // watched folders and long tools run in the page: they must not slow to a crawl while the window is minimised or covered
      backgroundThrottling: false,
    },
  });
  // the program ends with its window, also while a web page is being loaded in a hidden one; on a Mac it stays in the Dock
  win.on('closed', () => { if (process.platform !== 'darwin') app.quit(); });
  win.loadFile(indexFile);
  win.webContents.on('did-finish-load', async () => {
    // once, for a version that did not keep the list yet: the files of its recent list and last session are the user's own
    if (!known.existed() && !imported) {
      imported = true;
      try {
        const old = await win.webContents.executeJavaScript("[localStorage.getItem('ustapdf.recent'), localStorage.getItem('ustapdf.session')]", true);
        const found = [];
        JSON.stringify(old.map((x) => { try { return JSON.parse(x); } catch { return null; } }), (k, v) => { if (k === 'path' && typeof v === 'string') found.push(v); return v; });
        for (const p of found) if (/\.pdf$/i.test(p)) known.remember(p);
      } catch { /* nothing to bring over */ }
    }
    for (const p of pendingFiles.splice(0)) sendFile(p);
    for (const p of pendingConverts.splice(0)) sendConvert(p);
  });
  // right-click: Electron shows no menu by itself. Copy for selected page text, cut/paste in text boxes.
  win.webContents.on('context-menu', async (_e, p) => {
    const f = p.editFlags || {};
    const hasSel = !!(p.selectionText && p.selectionText.trim());
    if (!hasSel && !p.isEditable) return;
    let code = 'en';
    try { code = String(await win.webContents.executeJavaScript("localStorage.getItem('ustapdf.lang') || navigator.language", true)).toLowerCase(); } catch { /* keep English */ }
    const tr = code.startsWith('tr');
    const L = (a, b) => (tr ? a : b);
    const items = p.isEditable
      ? [
        { role: 'undo', label: L('Geri al', 'Undo'), enabled: !!f.canUndo },
        { role: 'redo', label: L('Yinele', 'Redo'), enabled: !!f.canRedo },
        { type: 'separator' },
        { role: 'cut', label: L('Kes', 'Cut'), enabled: !!f.canCut },
        { role: 'copy', label: L('Kopyala', 'Copy'), enabled: !!f.canCopy },
        { role: 'paste', label: L('Yapıştır', 'Paste'), enabled: !!f.canPaste },
        { type: 'separator' },
        { role: 'selectAll', label: L('Tümünü seç', 'Select all') },
      ]
      : [{ role: 'copy', label: L('Kopyala', 'Copy') }];
    Menu.buildFromTemplate(items).popup({ window: win });
  });
  // open external links in the system browser, never inside the app
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?|mailto):/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  // the window shows the editor and nothing else: no other page, local or remote, gets this window and its preload
  win.webContents.on('will-navigate', (e, url) => {
    if (url.split(/[?#]/)[0] === indexUrl) return;
    e.preventDefault();
    if (/^https?:/.test(url)) shell.openExternal(url);
  });
  win.webContents.on('will-attach-webview', (e) => e.preventDefault());
}

const single = app.requestSingleInstanceLock();
if (!single) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv, cwd) => {
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.focus();
    const converts = convertArgs(argv);
    for (const p of pdfArgs(argv, cwd || startDir)) if (!converts.includes(p)) sendFile(p);
    for (const p of converts) sendConvert(p);
  });
  // macOS: files opened from Finder
  app.on('open-file', (e, p) => {
    e.preventDefault();
    if (win && !win.webContents.isLoading()) sendFile(p);
    else pendingFiles.push(p);
  });
  // a site that asks for a client certificate gets none: the user's e-signature certificate is not for web pages
  app.on('select-client-certificate', (e, _wc, _url, _list, cb) => { e.preventDefault(); cb(); });
  app.whenReady().then(() => {
    known = createKnownFiles(path.join(app.getPath('userData'), 'known-files.json'));
    // the editor needs the clipboard and nothing else of what a page can ask for (camera, microphone, location…)
    const fine = (perm) => perm === 'clipboard-sanitized-write';
    session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(fine(perm)));
    session.defaultSession.setPermissionCheckHandler((_wc, perm) => fine(perm));
    pendingFiles.push(...pdfArgs(process.argv));
    pendingConverts.push(...convertArgs(process.argv));
    Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' }]) : null);
    createWindow();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('will-quit', endPrograms);
  // out of the way of starting: what an earlier run left in the temporary folder
  setTimeout(() => {
    void sweepTemp();
    const { compare, currentVersion } = require('./update.cjs');
    void sweepInstallers(path.join(app.getPath('temp'), 'UstaPDF-update'), currentVersion(app), compare);
  }, 20000).unref?.();
}

ipcMain.handle('ustapdf:open-files', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'], filters: [{ name: 'PDF', extensions: ['pdf'] }, { name: '*', extensions: ['*'] }] });
  if (r.canceled) return [];
  for (const p of r.filePaths) known.remember(p);
  return Promise.all(r.filePaths.map(async (p) => ({ name: path.basename(p), path: p, data: new Uint8Array(await fs.readFile(p)) })));
});

ipcMain.handle('ustapdf:save-file', async (_e, o) => {
  if (!o || typeof o !== 'object' || !(o.data instanceof Uint8Array || o.data instanceof ArrayBuffer || Array.isArray(o.data))) throw new Error('nothing to save');
  let target = typeof o.path === 'string' ? o.path : undefined;
  // without a dialog only over a file the user chose before; any other place is asked for
  if (o.saveAs || !target || !known.has(target)) {
    const r = await dialog.showSaveDialog(win, { defaultPath: target ?? (typeof o.name === 'string' ? o.name : undefined), filters: [{ name: 'PDF', extensions: ['pdf'] }] });
    if (r.canceled || !r.filePath) return null;
    target = r.filePath;
    known.remember(target);
  }
  // keep the replaced file as <name>.bak.pdf, once per file per session (#3)
  let backup;
  if (o.backup !== false && !backedUp.has(target)) {
    const old = await fs.readFile(target).catch(() => null);
    if (old && !old.equals(Buffer.from(o.data))) {
      backup = /\.pdf$/i.test(target) ? target.replace(/\.pdf$/i, (m) => `.bak${m}`) : `${target}.bak.pdf`;
      await fs.writeFile(backup, old);
      backedUp.add(target);
    }
  }
  // write atomically so a crash never leaves a half-written PDF
  const tmp = `${target}.ustapdf-tmp`;
  await fs.writeFile(tmp, Buffer.from(o.data));
  await fs.rename(tmp, target);
  return o.withBackup ? { path: target, backup } : target;
});
const backedUp = new Set();

require('./verapdf.cjs').register(ipcMain, app);
require('./pkihttp.cjs').register(ipcMain, app, safeStorage);
require('./claude.cjs').register(ipcMain, app, shell);
require('./update.cjs').register(ipcMain, app, shell);
require('./certstore.cjs').register(ipcMain, async (cert) => {
  // asked here, by the program itself, for every signature made with a certificate of this computer or a card
  const tr = String(app.getLocale() || '').toLowerCase().startsWith('tr');
  const r = await dialog.showMessageBox(win, {
    type: 'question', noLink: true, defaultId: 1, cancelId: 1,
    buttons: tr ? ['İmzala', 'Vazgeç'] : ['Sign', 'Cancel'],
    title: 'UstaPDF',
    message: tr ? 'Belge bu sertifikayla imzalansın mı?' : 'Sign the document with this certificate?',
    detail: `${cert.subject}\n${cert.id}`,
  });
  return r.response === 0;
});

// The key of the UstaPDF server this user runs (packages/mcp writes it at start, readable by this user only):
// the editor proves it holds it before the server sends or takes any document, and the server proves the same.
ipcMain.handle('ustapdf:bridge-key', async (_e, port) => {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  const dir = process.env.USTAPDF_CACHE || path.join(os.homedir(), '.ustapdf');
  try { const k = (await fs.readFile(path.join(dir, `bridge-${n}.key`), 'utf8')).trim(); return /^[\w-]{20,200}$/.test(k) ? k : null; } catch { return null; }
});
require('./defaultapp.cjs').register(ipcMain, app, shell);
require('./print.cjs').register(ipcMain);
require('./webpdf.cjs').register(ipcMain);
require('./scan.cjs').register(ipcMain);

ipcMain.handle('ustapdf:recent-add', async (_e, p) => { if (known.has(p)) app.addRecentDocument(p); });
ipcMain.handle('ustapdf:recent-clear', async () => { app.clearRecentDocuments(); });
ipcMain.handle('ustapdf:read-file', async (_e, p) => {
  // the recent list and the reopened session: files the user opened or saved here before, no others
  if (!known.has(p)) throw new Error('This file was not opened or saved here before; open it with the Open dialog');
  return new Uint8Array(await fs.readFile(p));
});
// a file dropped on the window: its path comes from the system (preload), never from the page
ipcMain.on('ustapdf:dropped', (e, p) => { if (win && e.sender === win.webContents && e.senderFrame === win.webContents.mainFrame) known.remember(p); });

// Folders the user picked (or watches): the page may write output files only inside these.
const allowedFolders = new Set();
const inside = (child, parent) => { const rel = path.relative(parent, child); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };
const allowed = (folder) => typeof folder === 'string' && [...allowedFolders].some((f) => inside(path.resolve(folder), f));
ipcMain.handle('ustapdf:pick-folder', async (_e, title) => {
  const r = await dialog.showOpenDialog(win, { title: typeof title === 'string' ? title : undefined, properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  const f = path.resolve(r.filePaths[0]);
  allowedFolders.add(f);
  return f;
});
// Output files the user named in a save dialog (tool forms: "Browse…"): only these paths may be written.
const allowedFiles = new Set();
ipcMain.handle('ustapdf:pick-save-path', async (_e, o = {}) => {
  const ext = typeof o.ext === 'string' && /^[a-z0-9]{1,8}$/i.test(o.ext) ? o.ext.toLowerCase() : '';
  const r = await dialog.showSaveDialog(win, {
    title: typeof o.title === 'string' ? o.title : undefined,
    defaultPath: typeof o.name === 'string' ? o.name : undefined,
    filters: ext ? [{ name: ext.toUpperCase(), extensions: [ext] }, { name: '*', extensions: ['*'] }] : [],
  });
  if (r.canceled || !r.filePath) return null;
  let f = path.resolve(r.filePath);
  // a name typed without an extension gets the one asked for (Windows does not always add it)
  if (ext && !path.extname(f)) f += `.${ext}`;
  allowedFiles.add(f);
  return f;
});
ipcMain.handle('ustapdf:write-path', async (_e, file, data) => {
  const target = path.resolve(String(file));
  if (!allowedFiles.has(target)) throw new Error('This file was not chosen in a save dialog in this session');
  const tmp = `${target}.ustapdf-tmp`;
  await fs.writeFile(tmp, Buffer.from(data));
  await fs.rename(tmp, target);
  written.add(target);
  return target;
});
// Open a result, or show it in its folder: only files written here in this session, and only kinds that hold no program.
const written = new Set();
const OPENS = new Set(['.docx', '.xlsx', '.pptx', '.pdf']);
ipcMain.handle('ustapdf:open-written', async (_e, file, how) => {
  const target = path.resolve(String(file));
  if (!written.has(target) || !await fs.access(target).then(() => true, () => false)) return false;
  if (how === 'show') { shell.showItemInFolder(target); return true; }
  return how === 'open' && OPENS.has(path.extname(target).toLowerCase()) && await shell.openPath(target) === '';
});
/** Write one file into a picked folder; an existing name gets " (2)", " (3)"… unless overwrite. */
ipcMain.handle('ustapdf:write-in-folder', async (_e, folder, name, data, overwrite) => {
  if (!allowed(folder)) throw new Error('This folder was not chosen in this session');
  const dir = path.resolve(folder);
  const base = path.basename(String(name)).replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_') || 'output.pdf';
  await fs.mkdir(dir, { recursive: true });
  let target = path.join(dir, base);
  if (!overwrite) {
    const ext = path.extname(base), stem = base.slice(0, base.length - ext.length);
    for (let k = 2; await fs.access(target).then(() => true, () => false); k++) target = path.join(dir, `${stem} (${k})${ext}`);
  }
  const tmp = `${target}.ustapdf-tmp`;
  await fs.writeFile(tmp, Buffer.from(data));
  await fs.rename(tmp, target);
  return target;
});
ipcMain.handle('ustapdf:show-folder', async (_e, folder) => { if (allowed(folder)) await shell.openPath(path.resolve(folder)); });

// Saved workflows: one JSON file shared with the UstaPDF MCP server (same path, see packages/mcp/src/host.ts)
const workflowsFile = () => process.env.USTAPDF_WORKFLOWS || path.join(app.getPath('appData'), 'UstaPDF', 'workflows.json');
ipcMain.handle('ustapdf:workflows-read', async () => {
  try { return await fs.readFile(workflowsFile(), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
});
ipcMain.handle('ustapdf:workflows-write', async (_e, text) => {
  if (typeof text !== 'string' || text.length > 5 * 1024 * 1024) throw new Error('invalid workflows file');
  const f = workflowsFile();
  await fs.mkdir(path.dirname(f), { recursive: true });
  const tmp = `${f}.tmp`;
  await fs.writeFile(tmp, text, 'utf8');
  await fs.rename(tmp, f);
});

/* ------------------------------------------------------------------ watched folders */
// The workflow itself runs in the page (same engine as everywhere); this side watches the folder,
// hands each new PDF to the page, writes the result and moves the original away.
const { createFolderWatcher } = require('./watch.cjs');
const watchesFile = () => path.join(app.getPath('userData'), 'watches.json');
let watches = []; // { id, folder, output, workflow, params, naming, enabled }
const running = new Map(); // id -> { watcher, processed, failed, last }
const jobs = new Map(); // jobId -> resolve
let jobSeq = 0;
let pageReady = false;

async function loadWatches() {
  try { watches = JSON.parse(await fs.readFile(watchesFile(), 'utf8')).watches ?? []; } catch { watches = []; }
  for (const w of watches) { allowedFolders.add(path.resolve(w.folder)); allowedFolders.add(path.resolve(w.output)); }
}
async function saveWatches() {
  await fs.mkdir(path.dirname(watchesFile()), { recursive: true });
  await fs.writeFile(watchesFile(), JSON.stringify({ version: 1, watches }, null, 2));
}
const watchesLoaded = app.whenReady().then(loadWatches);
const sendEvent = (e) => { if (win && !win.isDestroyed()) win.webContents.send('ustapdf:watch-event', { at: Date.now(), ...e }); };

function startWatch(w) {
  if (running.get(w.id)?.watcher.running) return;
  const state = running.get(w.id) ?? { processed: 0, failed: 0, last: null };
  state.watcher = createFolderWatcher({
    folder: w.folder,
    async process(file) {
      if (!win || win.isDestroyed()) return { ok: false, error: 'UstaPDF window is closed' };
      const data = new Uint8Array(await fs.readFile(file));
      const jobId = `j${++jobSeq}`;
      const res = await new Promise((resolve) => {
        const t = setTimeout(() => { jobs.delete(jobId); resolve({ ok: false, error: 'timed out after 10 minutes' }); }, 10 * 60 * 1000);
        jobs.set(jobId, (r) => { clearTimeout(t); resolve(r); });
        win.webContents.send('ustapdf:watch-job', { jobId, watchId: w.id, workflow: w.workflow, params: w.params, naming: w.naming, name: path.basename(file), data });
      });
      if (!res?.ok) return { ok: false, error: res?.error ?? 'failed' };
      const ext = path.extname(res.name), stem = path.basename(res.name, ext);
      await fs.mkdir(w.output, { recursive: true });
      let target = path.join(w.output, path.basename(res.name));
      for (let k = 2; await fs.access(target).then(() => true, () => false); k++) target = path.join(w.output, `${stem} (${k})${ext}`);
      const tmp = `${target}.ustapdf-tmp`;
      await fs.writeFile(tmp, Buffer.from(res.data));
      await fs.rename(tmp, target);
      return { ok: true, output: target };
    },
    onEvent(e) {
      if (e.type === 'done') state.processed++;
      if (e.type === 'failed') state.failed++;
      state.last = { ...e, at: Date.now() };
      sendEvent({ watchId: w.id, ...e });
    },
  });
  running.set(w.id, state);
  state.watcher.start();
}
function stopWatch(id) { running.get(id)?.watcher?.stop(); }
const listWatches = () => watches.map((w) => {
  const st = running.get(w.id);
  return { ...w, running: !!st?.watcher?.running, processed: st?.processed ?? 0, failed: st?.failed ?? 0, last: st?.last ?? null };
});

ipcMain.handle('ustapdf:watch-ready', async () => {
  await watchesLoaded;
  pageReady = true;
  for (const w of watches) if (w.enabled) startWatch(w);
  return listWatches();
});
ipcMain.handle('ustapdf:watch-list', async () => { await watchesLoaded; return listWatches(); });
ipcMain.handle('ustapdf:watch-add', async (_e, cfg) => {
  await watchesLoaded;
  const folder = path.resolve(String(cfg?.folder ?? ''));
  const output = path.resolve(String(cfg?.output || path.join(folder, 'ustapdf-out')));
  if (!allowed(folder) || !allowed(output)) throw new Error('Choose the folders with the folder picker first');
  if (!cfg?.workflow) throw new Error('Choose a workflow');
  if (watches.some((w) => path.resolve(w.folder) === folder)) throw new Error('This folder is already watched');
  if (inside(folder, output) && folder !== output) throw new Error('The watched folder cannot be inside the output folder');
  if (folder === output) throw new Error('Use a different output folder (or the default ustapdf-out subfolder)');
  const w = { id: `w${Date.now().toString(36)}`, folder, output, workflow: String(cfg.workflow), params: cfg.params && typeof cfg.params === 'object' ? cfg.params : undefined, naming: cfg.naming ? String(cfg.naming) : undefined, enabled: true };
  allowedFolders.add(output);
  watches.push(w);
  await saveWatches();
  if (pageReady) startWatch(w);
  return listWatches();
});
ipcMain.handle('ustapdf:watch-remove', async (_e, id) => {
  await watchesLoaded;
  stopWatch(id);
  running.delete(id);
  watches = watches.filter((w) => w.id !== id);
  await saveWatches();
  return listWatches();
});
ipcMain.handle('ustapdf:watch-enable', async (_e, id, on) => {
  await watchesLoaded;
  const w = watches.find((x) => x.id === id);
  if (!w) return listWatches();
  w.enabled = !!on;
  await saveWatches();
  if (on && pageReady) startWatch(w); else stopWatch(id);
  return listWatches();
});
ipcMain.handle('ustapdf:watch-job-done', async (_e, jobId, res) => { jobs.get(jobId)?.(res); jobs.delete(jobId); });

