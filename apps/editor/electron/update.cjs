// Update check (#7): asks GitHub for the list of releases (nothing about the user is sent) and
// reports a newer one with its notes. The page asks the user before the first check and shows
// the result; installing is a download the user starts. Silent installation waits for signed
// installers (#8).
const fs = require('node:fs');
const path = require('node:path');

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
    if (compare(v, current) > 0 && (!best || compare(v, best.version) > 0)) best = { version: v, name: r.name || r.tag_name, notes: r.body || '', url: r.html_url, date: r.published_at };
  }
  return { current, latest: best };
}

function register(ipcMain, app) {
  // the Microsoft Store updates its own builds
  ipcMain.handle('ustapdf:update-check', () => (process.windowsStore ? { current: currentVersion(app), latest: null } : check(app)));
}

module.exports = { register, compare, currentVersion };
