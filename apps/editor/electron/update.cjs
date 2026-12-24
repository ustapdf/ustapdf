// Updates (#7): asks GitHub for the list of releases (nothing about the user is sent) and reports a
// newer one with its notes. The page asks the user before the first check. When the user agrees to
// an update, the file for this kind of installation is downloaded from the release, its SHA-256 is
// compared with the one GitHub publishes for it, and only then is it installed:
//   Windows, installed    the installer runs without questions and starts the new version
//   Windows, portable     the new .exe is put next to the running one and started (the old file stays)
//   Linux AppImage        the file is replaced in place and started again
//   Linux .deb, Mac .dmg  the file is downloaded and opened: the system installs it and asks for the password
//   Microsoft Store       the Store updates its own builds
// The installers are not signed yet (#8), so the checksum is what stands between the download and
// running it: a file without a published checksum, or with another one, is not installed.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const REPO = 'ustapdf/ustapdf';

/** The release tag this build came from (written by the release workflow), else the app version. */
function currentVersion(app) {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'release.json'), 'utf8')).tag.replace(/^v/, ''); } catch { return app.getVersion(); }
}

/** semver compare with pre-releases: 0.1.0-beta.2 < 0.1.0-beta.10 < 0.1.0 < 0.1.1 */
function compare(a, b) {
  const [ma, pa] = a.split('-', 2), [mb, pb] = b.split('-', 2);
  const na = ma.split('.').map(Number), nb = mb.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((na[i] || 0) !== (nb[i] || 0)) return (na[i] || 0) - (nb[i] || 0);
  if (!pa && !pb) return 0;
  if (!pa) return 1;
  if (!pb) return -1;
  const xa = pa.split('.'), xb = pb.split('.');
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    if (xa[i] === undefined) return -1;
    if (xb[i] === undefined) return 1;
    const da = /^\d+$/.test(xa[i]), db = /^\d+$/.test(xb[i]);
    if (da && db && Number(xa[i]) !== Number(xb[i])) return Number(xa[i]) - Number(xb[i]);
    if (da !== db) return da ? -1 : 1;
    if (!da && xa[i] !== xb[i]) return xa[i] < xb[i] ? -1 : 1;
  }
  return 0;
}

async function check(app) {
  const current = currentVersion(app);
  const res = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=20`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'UstaPDF' } });
  if (!res.ok) throw new Error(`GitHub: HTTP ${res.status}`);
  const releases = (await res.json()).filter((r) => !r.draft);
  // a pre-release build is offered newer pre-releases too; a stable build only stable releases
  const wantPre = current.includes('-');
  let best = null;
  for (const r of releases) {
    if (r.prerelease && !wantPre) continue;
    const v = r.tag_name.replace(/^v/, '');
    if (compare(v, current) > 0 && (!best || compare(v, best.version) > 0)) best = { version: v, name: r.name || r.tag_name, notes: r.body || '', url: r.html_url, date: r.published_at, assets: r.assets || [] };
  }
  return { current, latest: best };
}

/** How this copy was installed, which decides the file an update needs and what is done with it. */
function installKind(app, env = process.env, platform = process.platform) {
  if (!app.isPackaged) return 'dev';
  if (platform === 'win32') return process.windowsStore ? 'store' : env.PORTABLE_EXECUTABLE_FILE ? 'win-portable' : 'win-setup';
  if (platform === 'linux') return env.APPIMAGE ? 'appimage' : 'deb';
  return platform === 'darwin' ? 'mac' : 'dev';
}

/** The release file for this kind of installation and processor; undefined when the release has none. */
function pickAsset(assets, kind, arch = process.arch) {
  const names = assets.filter((a) => a && typeof a.name === 'string');
  const deb = arch === 'arm64' ? 'arm64' : 'amd64';
  const want = {
    'win-setup': (n) => /setup.*\.exe$/i.test(n),
    'win-portable': (n) => /\.exe$/i.test(n) && !/setup/i.test(n),
    appimage: (n) => /\.AppImage$/.test(n) && (arch === 'arm64') === /arm64|aarch64/i.test(n),
    deb: (n) => n.endsWith(`_${deb}.deb`),
    mac: (n) => /\.dmg$/i.test(n) && (arch === 'arm64') === /arm64/i.test(n),
  }[kind];
  return want ? names.find((a) => want(a.name)) : undefined;
}

/** The SHA-256 GitHub publishes for a release file ("sha256:…" in the release list). */
const digestOf = (asset) => { const m = /^sha256:([0-9a-f]{64})$/i.exec(asset.digest || ''); return m ? m[1].toLowerCase() : undefined; };
/** Only files of this project's releases are fetched, whatever a release list says. */
const fromRelease = (url) => typeof url === 'string' && url.startsWith(`https://github.com/${REPO}/releases/download/`);

/** Download to `file`, counting bytes and hashing on the way; the file is removed when the hash is not the expected one. */
async function download(url, file, sha256, onProgress = () => {}, signal) {
  const res = await fetch(url, { headers: { 'User-Agent': 'UstaPDF' }, signal });
  if (!res.ok || !res.body) throw new Error(`Download: HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const hash = crypto.createHash('sha256');
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const out = fs.createWriteStream(file);
  let received = 0;
  try {
    for await (const chunk of res.body) {
      hash.update(chunk);
      received += chunk.length;
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      onProgress(received, total);
    }
    await new Promise((r, j) => out.end((e) => (e ? j(e) : r())));
  } catch (e) {
    out.destroy();
    await fs.promises.rm(file, { force: true });
    throw e;
  }
  const got = hash.digest('hex');
  if (got !== sha256) {
    await fs.promises.rm(file, { force: true });
    throw new Error(`The downloaded file is not the published one (SHA-256 ${got.slice(0, 12)}…, expected ${sha256.slice(0, 12)}…). Nothing was installed.`);
  }
  return file;
}

/** SHA-256 of a file on disk. */
const sha256Of = (file) => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(file).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
});

/** Where the downloaded file goes. */
async function targetFor(app, kind, name, env = process.env) {
  name = path.basename(String(name)); // a name from the release list is a name, never a path
  if (kind === 'win-setup') return path.join(app.getPath('temp'), 'UstaPDF-update', name);
  if (kind === 'appimage') return `${env.APPIMAGE}.new`;
  if (kind === 'win-portable') {
    // next to the running file, where the user keeps it; the downloads folder when that place cannot be written to
    const dir = path.dirname(env.PORTABLE_EXECUTABLE_FILE);
    try { await fs.promises.access(dir, fs.constants.W_OK); if (path.join(dir, name) !== env.PORTABLE_EXECUTABLE_FILE) return path.join(dir, name); } catch { /* not writable */ }
  }
  return path.join(app.getPath('downloads'), name);
}

/** Put the downloaded file to use. Returns what happened; `restart` means the app must quit now. */
async function install(kind, file, o = {}) {
  const env = o.env || process.env, run = o.spawn || spawn;
  const start = (cmd, args) => run(cmd, args, { detached: true, stdio: 'ignore' }).unref();
  if (kind === 'win-setup') { start(file, ['--updated', '/S', '--force-run']); return { restart: true }; }
  if (kind === 'win-portable') { start(file, []); return { restart: true, file }; }
  if (kind === 'appimage') {
    await fs.promises.chmod(file, 0o755);
    await fs.promises.rename(file, env.APPIMAGE); // the running program keeps its old file open; the name now leads to the new one
    start(env.APPIMAGE, []);
    return { restart: true };
  }
  // .deb and .dmg: the system's installer takes over and asks for what it needs
  const err = await o.shell.openPath(file);
  if (err) throw new Error(err);
  return { restart: false, file };
}

function register(ipcMain, app, shell) {
  let offer; // the release found by the last check: the page never names a file or an address itself
  let ready; // { kind, file } once downloaded and verified
  let abort;
  ipcMain.handle('ustapdf:update-check', async () => {
    const kind = installKind(app);
    // the Microsoft Store updates its own builds
    if (kind === 'store') return { current: currentVersion(app), latest: null };
    const r = await check(app);
    offer = undefined;
    if (!r.latest) { ready = undefined; return r; }
    const { assets, ...latest } = r.latest;
    const asset = pickAsset(assets, kind);
    const sha256 = asset && digestOf(asset);
    if (asset && sha256 && fromRelease(asset.browser_download_url)) offer = { kind, name: asset.name, url: asset.browser_download_url, size: asset.size, sha256 };
    // a file already downloaded and checked in this session is kept (the user saved their work and came back)
    if (!(ready && offer && ready.sha256 === offer.sha256)) ready = undefined;
    // install: what "update" will do here; absent when this release has no file for this installation
    return { current: r.current, latest: { ...latest, install: offer ? { kind, name: offer.name, size: offer.size, restarts: kind === 'win-setup' || kind === 'win-portable' || kind === 'appimage' } : undefined } };
  });
  ipcMain.handle('ustapdf:update-download', async (e) => {
    if (!offer) throw new Error('No update to download');
    if (ready && ready.sha256 === offer.sha256 && fs.existsSync(ready.file)) return { file: ready.file };
    abort = new AbortController();
    const file = await targetFor(app, offer.kind, offer.name);
    let last = 0;
    await download(offer.url, file, offer.sha256, (received, total) => {
      if (Date.now() - last < 200 && received !== total) return;
      last = Date.now();
      if (!e.sender.isDestroyed()) e.sender.send('ustapdf:update-progress', { received, total: total || offer.size });
    }, abort.signal);
    ready = { kind: offer.kind, file, sha256: offer.sha256 };
    return { file };
  });
  ipcMain.handle('ustapdf:update-cancel', () => { abort?.abort(); });
  ipcMain.handle('ustapdf:update-install', async () => {
    if (!ready) throw new Error('No downloaded update');
    // checked again at the moment it is run: the file has been lying in a folder since the download
    const now = await sha256Of(ready.file).catch(() => '');
    if (now !== ready.sha256) { await fs.promises.rm(ready.file, { force: true }).catch(() => {}); ready = undefined; throw new Error('The downloaded file was changed after it was checked. Nothing was installed; download it again.'); }
    const r = await install(ready.kind, ready.file, { shell });
    ready = undefined;
    if (r.restart) setTimeout(() => app.quit(), 300);
    return r;
  });
}

module.exports = { register, compare, currentVersion, installKind, pickAsset, digestOf, fromRelease, download, targetFor, install, sha256Of };
