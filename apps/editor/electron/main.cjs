// UstaPDF desktop app (Electron): the web editor plus native open/save dialogs and .pdf file association.
const { app, BrowserWindow, dialog, ipcMain, shell, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');

let win;
const pendingFiles = [];

function pdfArgs(argv) {
  return argv.slice(1).filter((a) => /\.pdf$/i.test(a) && !a.startsWith('-'));
}

async function sendFile(p) {
  try {
    const data = await fs.readFile(p);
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
    },
  });
  win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  win.webContents.on('did-finish-load', () => {
    for (const p of pendingFiles.splice(0)) sendFile(p);
  });
  // open external links in the system browser, never inside the app
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith('file:')) {
      e.preventDefault();
      if (/^https?:/.test(url)) shell.openExternal(url);
    }
  });
}

const single = app.requestSingleInstanceLock();
if (!single) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
    for (const p of pdfArgs(argv)) sendFile(p);
  });
  // macOS: files opened from Finder
  app.on('open-file', (e, p) => {
    e.preventDefault();
    if (win && !win.webContents.isLoading()) sendFile(p);
    else pendingFiles.push(p);
  });
  app.whenReady().then(() => {
    pendingFiles.push(...pdfArgs(process.argv));
    Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' }]) : null);
    createWindow();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}

ipcMain.handle('ustapdf:open-files', async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openFile', 'multiSelections'], filters: [{ name: 'PDF', extensions: ['pdf'] }, { name: '*', extensions: ['*'] }] });
  if (r.canceled) return [];
  return Promise.all(r.filePaths.map(async (p) => ({ name: path.basename(p), path: p, data: new Uint8Array(await fs.readFile(p)) })));
});

ipcMain.handle('ustapdf:save-file', async (_e, o) => {
  let target = o.path;
  if (o.saveAs || !target) {
    const r = await dialog.showSaveDialog(win, { defaultPath: o.path ?? o.name, filters: [{ name: 'PDF', extensions: ['pdf'] }] });
    if (r.canceled || !r.filePath) return null;
    target = r.filePath;
  }
  // write atomically so a crash never leaves a half-written PDF
  const tmp = `${target}.ustapdf-tmp`;
  await fs.writeFile(tmp, Buffer.from(o.data));
  await fs.rename(tmp, target);
  return target;
});

require('./verapdf.cjs').register(ipcMain, app);
require('./pkihttp.cjs').register(ipcMain);

ipcMain.handle('ustapdf:read-file', async (_e, p) => new Uint8Array(await fs.readFile(p)));

// Folders the user picked (or watches): the page may write output files only inside these.
const allowedFolders = new Set();
const allowed = (folder) => typeof folder === 'string' && allowedFolders.has(path.resolve(folder));
ipcMain.handle('ustapdf:pick-folder', async (_e, title) => {
  const r = await dialog.showOpenDialog(win, { title: typeof title === 'string' ? title : undefined, properties: ['openDirectory', 'createDirectory'] });
  if (r.canceled || !r.filePaths[0]) return null;
  const f = path.resolve(r.filePaths[0]);
  allowedFolders.add(f);
  return f;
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
