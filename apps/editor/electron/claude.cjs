// "Connect to Claude" (#36): install the UstaPDF extension (.mcpb) into Claude Desktop.
// The installer ships the extension in resources/vendor/mcpb when it was built with it;
// otherwise the matching file is downloaded from the GitHub release. Claude Desktop opens
// .mcpb files itself and asks the user to confirm the installation.
const fs = require('node:fs/promises');
const fss = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFile } = require('node:child_process');
const { reg } = require('./sysexe.cjs');

const REPO = 'ustapdf/ustapdf';

function claudeConfigDir() {
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Claude');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'Claude');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'Claude');
}

/**
 * Claude Desktop's own program on Windows. The one from the Store or the MSIX installer does not register .mcpb files:
 * Windows then asks which program to use, so the file is handed to Claude itself.
 */
function claudeProgram(local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')) {
  const places = [
    path.join(local, 'Microsoft', 'WindowsApps', 'Claude_pzs8sxrjxfjjc', 'claude-desktop.exe'), // the package's alias; the suffix stands for its publisher
    path.join(local, 'AnthropicClaude', 'claude.exe'),
  ];
  // lstat: an alias is a link of its own kind that existsSync does not see
  return places.find((p) => { try { return !fss.lstatSync(p).isDirectory(); } catch { return false; } });
}

/** Start a program that goes on by itself. */
const start = (program, args) => new Promise((resolve, reject) => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const c = spawn(program, args, { detached: true, stdio: 'ignore', env });
  c.once('error', reject);
  c.once('spawn', () => { c.unref(); resolve(); });
});

/** Does any program open .mcpb files? */
const associated = () => new Promise((resolve) => { execFile(reg(), ['query', 'HKCR\\.mcpb'], { windowsHide: true, timeout: 5000 }, (err) => resolve(!err)); });

/** Hand the extension to Claude Desktop: 'opened', or 'manual' when the user has to choose the file in Claude. */
async function handOver(file, shell, o = {}) {
  if ((o.platform ?? process.platform) === 'win32') {
    const program = (o.claudeProgram ?? claudeProgram)();
    if (program) {
      try { await (o.start ?? start)(program, [file]); return 'opened'; } catch (e) { console.warn('claude:', e?.message ?? e); }
    }
    // without a program for it Windows would ask with a list in which nothing is right
    if (!await (o.associated ?? associated)()) { shell.showItemInFolder(file); return 'manual'; }
  }
  const err = await shell.openPath(file);
  if (!err) return 'opened';
  shell.showItemInFolder(file);
  return 'manual';
}

/**
 * Is UstaPDF already in Claude Desktop's settings file (added by hand, not as an extension)?
 * 'latest': its command fetches the newest server at every start; 'other': another version or a program of the user's own.
 */
async function configured(dir = claudeConfigDir()) {
  try {
    const servers = JSON.parse((await fs.readFile(path.join(dir, 'claude_desktop_config.json'), 'utf8')).replace(/^\uFEFF/, '')).mcpServers;
    let found;
    for (const [name, s] of Object.entries(servers ?? {})) {
      const words = [s?.command, ...(Array.isArray(s?.args) ? s.args : [])].filter((w) => typeof w === 'string');
      if (words.includes('@ustapdf/mcp@latest')) return 'latest';
      if (/^ustapdf$/i.test(name) || words.some((w) => /^@ustapdf\/mcp(@|$)/.test(w))) found = 'other';
    }
    return found;
  } catch { return undefined; } // no such file, or not one that can be read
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
    configured: await configured(),
    extension: await serverfiles.extensionInstalled(claudeConfigDir()),
  }));
  ipcMain.handle('ustapdf:claude-install', async (_e, allowDownload) => {
    let file = bundled(app);
    let source = 'bundled';
    if (!file) {
      if (!allowDownload) return { needsDownload: true };
      file = await download(app);
      source = 'download';
    }
    if (process.windowsStore && source === 'bundled') {
      // the Store app's own folder is closed to other programs and to the user: a copy where both reach it
      const copy = path.join(app.getPath('downloads'), path.basename(file));
      await fs.copyFile(file, copy);
      file = copy;
    }
    return { ok: true, source, file, how: await handOver(file, shell) };
  });
}

module.exports = { register, claudeConfigDir, claudeProgram, handOver, configured };
