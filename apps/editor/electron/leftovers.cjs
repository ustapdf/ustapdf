// Nothing is left behind: programs started for a task end with the app, working folders of an app that was
// ended by force are removed at a later start, and so are the installers of versions already installed.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const running = new Set();
/** A program that must not outlive the app. */
function track(child) {
  running.add(child);
  const done = () => running.delete(child);
  child.once('exit', done);
  child.once('error', done);
  return child;
}
function endPrograms() {
  for (const c of running) {
    if (!c.pid || c.exitCode !== null) continue;
    try {
      if (process.platform === 'win32') execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(c.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000, windowsHide: true });
      else c.kill('SIGKILL');
    } catch { /* it has just ended */ }
  }
  running.clear();
}

/** Working folders of ours, by name, older than any work takes. They hold copies of documents. */
async function sweepTemp(dir = os.tmpdir(), now = Date.now(), age = 24 * 3600e3) {
  const gone = [];
  for (const e of await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory() || !/^ustapdf-(office|vera|verapdf|jre|p11|scan)-[A-Za-z0-9]{6}$/.test(e.name)) continue;
    const p = path.join(dir, e.name);
    const s = await fs.promises.lstat(p).catch(() => undefined);
    if (!s || !s.isDirectory() || now - s.mtimeMs < age) continue;
    // in a temporary folder shared by several users, only what is ours: another one could swap a folder for a link while it is emptied
    if (process.getuid && s.uid !== process.getuid()) continue;
    await fs.promises.rm(p, { recursive: true, force: true }).then(() => gone.push(e.name), () => {});
  }
  return gone;
}

const INSTALLER = /^UstaPDF-Setup-(\d+\.\d+\.\d+(?:-[\w.]+)?)\.exe$/;
/** Installers downloaded by the app into its own folder: those of this version and older ones have done their work. */
async function sweepInstallers(dir, current, compare) {
  const gone = [];
  for (const name of await fs.promises.readdir(dir).catch(() => [])) {
    const m = INSTALLER.exec(name);
    if (!m || compare(m[1], current) > 0) continue;
    // one still running cannot be removed: it goes next time
    await fs.promises.rm(path.join(dir, name), { force: true }).then(() => gone.push(name), () => {});
  }
  return gone;
}

module.exports = { track, endPrograms, sweepTemp, sweepInstallers };
