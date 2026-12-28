// "Connect to Claude" (#36): install the UstaPDF extension (.mcpb) into Claude Desktop.
// The installer ships the extension in resources/vendor/mcpb when it was built with it;
// otherwise the matching file is downloaded from the GitHub release. Claude Desktop opens
// .mcpb files itself and asks the user to confirm the installation.
const fs = require('node:fs/promises');
const fss = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const REPO = 'ustapdf/ustapdf';

function claudeConfigDir() {
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Claude');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Claude');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'Claude');
}

function bundled(app) {
  const dirs = [path.join(process.resourcesPath || '', 'vendor', 'mcpb'), path.join(app.getAppPath(), 'vendor', 'mcpb')];
  for (const d of dirs) {
    try { const f = fss.readdirSync(d).find((n) => n.endsWith('.mcpb')); if (f) return path.join(d, f); } catch { /* none */ }
  }
  return null;
}

const serverfiles = require('./serverfiles.cjs');
const { digestOf, fromRelease, download: fetchChecked } = require('./update.cjs');

async function download(app) {
  const want = `-${process.platform}-${process.arch}.mcpb`;
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=20`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'UstaPDF' } });
  if (!res.ok) throw new Error(`GitHub: HTTP ${res.status}`);
  const releases = await res.json();
  const version = app.getVersion();
  // prefer a release of this version, else the newest one with a bundle for this platform
  const ordered = [...releases.filter((r) => r.tag_name.replace(/^v/, '').split('-')[0] === version), ...releases];
  for (const r of ordered) {
    if (r.draft) continue;
    const a = (r.assets || []).find((x) => typeof x.name === 'string' && x.name.endsWith(want));
    // only a file of this project's releases, with the checksum GitHub publishes for it (as for updates)
    const sha256 = a && digestOf(a);
    if (!a || !sha256 || !fromRelease(a.browser_download_url)) continue;
    const file = path.join(app.getPath('userData'), path.basename(a.name));
    await fetchChecked(a.browser_download_url, file, sha256);
    return file;
  }
  throw new Error(`no UstaPDF extension for ${process.platform}-${process.arch} on the releases page`);
}

/** The server of this version, ready for an extension that was installed earlier. */
let ready = false;
async function prepareServer(app) {
  const file = bundled(app);
  if (!file || !await serverfiles.extensionInstalled(claudeConfigDir())) return false;
  return serverfiles.layOut(file, app.getVersion());
}

function register(ipcMain, app, shell) {
  // after the window is there: this writes some thousand small files after an update
  app.whenReady().then(() => new Promise((r) => setTimeout(r, 8000))).then(() => prepareServer(app)).then((r) => { ready = r; }).catch((e) => console.warn('claude server:', e?.message ?? e));
  ipcMain.handle('ustapdf:claude-status', async () => ({
    claudeDesktop: fss.existsSync(claudeConfigDir()),
    bundled: !!bundled(app),
    serverReady: ready,
  }));
  ipcMain.handle('ustapdf:claude-install', async (_e, allowDownload) => {
    let file = bundled(app);
    let source = 'bundled';
    if (!file) {
      if (!allowDownload) return { needsDownload: true };
      file = await download(app);
      source = 'download';
    }
    const err = await shell.openPath(file);
    if (err) throw new Error(`${err} (is Claude Desktop installed?)`);
    return { ok: true, source, file };
  });
}

module.exports = { register, claudeConfigDir };
