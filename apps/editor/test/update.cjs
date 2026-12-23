// Updates end to end, without Electron and without the network: the real electron/update.cjs with a fake app,
// a release list as GitHub gives it, and a local server in place of the download.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const up = require('../electron/update.cjs');

let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'PASS' : 'FAIL'} update: ${what}`); if (!ok) failed++; };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ustapdf-update-'));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

(async () => {
  // which file an installation needs: the names of 0.4.1 (as GitHub stored them) and the names from 0.5.0 on
  const names = ['ustapdf-0.5.0-win32-x64.mcpb', 'UstaPDF-0.5.0.AppImage', 'UstaPDF-0.5.0-arm64.AppImage', 'UstaPDF-Setup-0.5.0.exe', 'UstaPDF-0.5.0-portable.exe', 'ustapdf_0.5.0_amd64.deb', 'UstaPDF-0.5.0-arm64.dmg', 'SHA256SUMS.txt'];
  const assets = names.map((name) => ({ name }));
  const pick = (kind, arch, list = assets) => up.pickAsset(list, kind, arch)?.name;
  check(pick('win-setup', 'x64') === 'UstaPDF-Setup-0.5.0.exe' && pick('win-portable', 'x64') === 'UstaPDF-0.5.0-portable.exe', 'Windows: the installer for an installed copy, the portable file for a portable one');
  check(pick('appimage', 'x64') === 'UstaPDF-0.5.0.AppImage' && pick('appimage', 'arm64') === 'UstaPDF-0.5.0-arm64.AppImage' && pick('deb', 'x64') === 'ustapdf_0.5.0_amd64.deb' && pick('deb', 'arm64') === undefined, 'Linux: by package kind and processor; no file, no offer');
  check(pick('mac', 'arm64') === 'UstaPDF-0.5.0-arm64.dmg' && pick('mac', 'x64') === undefined && pick('store', 'x64') === undefined && pick('dev', 'x64') === undefined, 'Mac by processor; Store and development copies get no file');
  const old = ['UstaPDF.0.4.1.exe', 'UstaPDF.Setup.0.4.1.exe'].map((name) => ({ name }));
  check(pick('win-setup', 'x64', old) === 'UstaPDF.Setup.0.4.1.exe' && pick('win-portable', 'x64', old) === 'UstaPDF.0.4.1.exe', 'the file names of earlier releases are understood too');

  const app = (packaged) => ({ isPackaged: packaged, getPath: (k) => path.join(tmp, k), getVersion: () => '0.4.1', quit() { app.quits = (app.quits ?? 0) + 1; } });
  check(up.installKind(app(false), {}, 'win32') === 'dev' && up.installKind(app(true), {}, 'win32') === 'win-setup' && up.installKind(app(true), { PORTABLE_EXECUTABLE_FILE: 'x' }, 'win32') === 'win-portable'
    && up.installKind(app(true), { APPIMAGE: '/a' }, 'linux') === 'appimage' && up.installKind(app(true), {}, 'linux') === 'deb' && up.installKind(app(true), {}, 'darwin') === 'mac', 'the kind of installation is told from how the app runs');
  check(up.fromRelease('https://github.com/ustapdf/ustapdf/releases/download/v0.5.0/x.exe') && !up.fromRelease('https://example.com/x.exe') && !up.fromRelease('https://github.com/other/ustapdf/releases/download/v1/x.exe'), 'only files of this project\'s releases are fetched');
  check(up.digestOf({ digest: `sha256:${'a'.repeat(64)}` }) === 'a'.repeat(64) && up.digestOf({}) === undefined && up.digestOf({ digest: 'md5:abc' }) === undefined, 'the published SHA-256 is read; a file without one has none');

  // download and checksum
  const body = crypto.randomBytes(300000);
  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-length': body.length }); res.end(body); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/file`;
  let seen = 0;
  const good = await up.download(url, path.join(tmp, 'dl', 'good.bin'), sha(body), (n) => { seen = n; });
  check(fs.readFileSync(good).equals(body) && seen === body.length, 'a download is written whole and its progress reported');
  let msg = '';
  await up.download(url, path.join(tmp, 'dl', 'bad.bin'), 'f'.repeat(64)).catch((e) => { msg = e.message; });
  check(/not the published one/.test(msg) && !fs.existsSync(path.join(tmp, 'dl', 'bad.bin')), 'a file with another checksum is refused and removed');

  // what is done with the file
  const runs = [];
  const fakeSpawn = (cmd, args) => { runs.push([cmd, ...args]); return { unref() {} }; };
  check((await up.install('win-setup', 'C:/t/Setup.exe', { spawn: fakeSpawn })).restart && runs[0].join(' ') === 'C:/t/Setup.exe --updated /S --force-run', 'Windows installer: run without questions, the new version starts, the app closes');
  check((await up.install('win-portable', 'C:/t/new.exe', { spawn: fakeSpawn })).restart && runs[1].join(' ') === 'C:/t/new.exe', 'Windows portable: the new file is started');
  const image = path.join(tmp, 'UstaPDF.AppImage');
  fs.writeFileSync(image, 'old'); fs.writeFileSync(`${image}.new`, 'new');
  const ai = await up.install('appimage', `${image}.new`, { spawn: fakeSpawn, env: { APPIMAGE: image } });
  check(ai.restart && fs.readFileSync(image, 'utf8') === 'new' && !fs.existsSync(`${image}.new`) && runs[2][0] === image, 'AppImage: replaced in place and started again');
  const opened = [];
  const deb = await up.install('deb', '/d/ustapdf.deb', { shell: { openPath: async (f) => { opened.push(f); return ''; } } });
  check(!deb.restart && opened[0] === '/d/ustapdf.deb', '.deb and .dmg: handed to the system\'s installer, the app stays open');
  check((await up.targetFor(app(true), 'win-setup', 'S.exe')).startsWith(path.join(tmp, 'temp')) && await up.targetFor(app(true), 'win-portable', 'N.exe', { PORTABLE_EXECUTABLE_FILE: path.join(tmp, 'here', 'Old.exe') }) === path.join(tmp, 'downloads', 'N.exe')
    && await up.targetFor(app(true), 'win-portable', 'N.exe', { PORTABLE_EXECUTABLE_FILE: path.join(tmp, 'Old.exe') }) === path.join(tmp, 'N.exe'), 'a portable update goes next to the running file, or to the downloads folder when that cannot be written');

  // the whole way through the handlers the page calls
  const handlers = new Map();
  const a = app(true);
  const realFetch = global.fetch;
  const release = (digest) => [{ tag_name: 'v0.5.0', name: 'UstaPDF 0.5.0', body: 'notes', html_url: 'https://github.com/ustapdf/ustapdf/releases/tag/v0.5.0', published_at: '2026-12-23', assets: [
    { name: 'UstaPDF-Setup-0.5.0.exe', size: body.length, digest, browser_download_url: 'https://github.com/ustapdf/ustapdf/releases/download/v0.5.0/UstaPDF-Setup-0.5.0.exe' },
    { name: 'ustapdf_0.5.0_amd64.deb', size: body.length, digest, browser_download_url: 'https://github.com/ustapdf/ustapdf/releases/download/v0.5.0/ustapdf_0.5.0_amd64.deb' },
    { name: 'UstaPDF-0.5.0.AppImage', size: body.length, digest, browser_download_url: 'https://github.com/ustapdf/ustapdf/releases/download/v0.5.0/UstaPDF-0.5.0.AppImage' },
    { name: 'UstaPDF-0.5.0-arm64.dmg', size: body.length, digest, browser_download_url: 'https://github.com/ustapdf/ustapdf/releases/download/v0.5.0/UstaPDF-0.5.0-arm64.dmg' }] }];
  let list = release(`sha256:${sha(body)}`), fetched = 0;
  global.fetch = (u, o) => (String(u).startsWith('https://api.github.com/') ? Promise.resolve(new Response(JSON.stringify(list))) : (fetched++, realFetch(url, o)));
  up.register({ handle: (n, fn) => handlers.set(n, fn) }, a, { openPath: async (f) => { opened.push(f); return ''; } });
  const progress = [];
  const ev = { sender: { isDestroyed: () => false, send: (ch, p) => progress.push(p) } };
  const kind = up.installKind(a);
  const c = await handlers.get('ustapdf:update-check')(ev);
  check(c.latest?.version === '0.5.0' && c.latest.install?.kind === kind && !('assets' in c.latest), `a newer release is offered with the file for this installation (${kind}: ${c.latest?.install?.name})`);
  const d = await handlers.get('ustapdf:update-download')(ev);
  check(fs.readFileSync(d.file).equals(body) && progress.length > 0 && progress[progress.length - 1].received === body.length, 'the page asks for the download and gets its progress');
  await handlers.get('ustapdf:update-check')(ev);
  const again = await handlers.get('ustapdf:update-download')(ev);
  check(again.file === d.file && fetched === 1, 'a file already downloaded and checked is not downloaded again');
  list = release(undefined);
  const none = await handlers.get('ustapdf:update-check')(ev);
  check(none.latest?.version === '0.5.0' && none.latest.install === undefined, 'a release without a published checksum is pointed to, not installed');
  let refused = '';
  await handlers.get('ustapdf:update-download')(ev).catch((e) => { refused = e.message; });
  check(/No update/.test(refused), 'and its download is refused');
  global.fetch = realFetch;
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failed ? `UPDATE TEST FAILED (${failed})` : 'UPDATE TEST PASSED');
  process.exitCode = failed ? 1 : 0; // ends by itself: leaving at once trips over the handles still closing on Windows
})().catch((e) => { console.error(e); process.exitCode = 1; });
