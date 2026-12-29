// Runs the bundled veraPDF (vendor/verapdf/cli.jar on vendor/jre) for the editor window.
const { execFile } = require('node:child_process');
const { existsSync, readdirSync } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { track } = require('./leftovers.cjs');

const PROFILES = new Set(['auto', '1a', '1b', '2a', '2b', '2u', '3a', '3b', '3u', '4', '4f', '4e', 'ua1', 'ua2']);

function vendorDir(app) {
  const dirs = [process.env.USTAPDF_VENDOR_DIR, app.isPackaged ? path.join(process.resourcesPath, 'vendor') : path.join(__dirname, '..', 'vendor')];
  return dirs.find((d) => d && existsSync(path.join(d, 'verapdf', 'cli.jar')));
}

function javaIn(dir) {
  const bin = process.platform === 'win32' ? 'java.exe' : 'java';
  const direct = [path.join(dir, 'bin', bin), path.join(dir, 'Contents', 'Home', 'bin', bin)];
  for (const c of direct) if (existsSync(c)) return c;
  for (const e of existsSync(dir) ? readdirSync(dir) : []) {
    for (const c of [path.join(dir, e, 'bin', bin), path.join(dir, e, 'Contents', 'Home', 'bin', bin)]) if (existsSync(c)) return c;
  }
  return undefined;
}

let queue = Promise.resolve();

function register(ipcMain, app) {
  ipcMain.handle('ustapdf:validator-available', () => {
    const v = vendorDir(app);
    return !!(v && javaIn(path.join(v, 'jre')));
  });
  ipcMain.handle('ustapdf:validate', (_e, data, profile) => {
    const job = async () => {
      if (!PROFILES.has(profile)) throw new Error(`unknown profile ${profile}`);
      const v = vendorDir(app);
      const java = v && javaIn(path.join(v, 'jre'));
      if (!v || !java) throw new Error('veraPDF is not bundled with this build');
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ustapdf-vera-'));
      try {
        const file = path.join(dir, 'document.pdf');
        await fs.writeFile(file, Buffer.from(data));
        const args = ['-Xss16m', '-Djava.awt.headless=true', '-Dfile.encoding=UTF-8', '-jar', path.join(v, 'verapdf', 'cli.jar'), '--format', 'json', '--maxfailuresdisplayed', '5', '--flavour', profile === 'auto' ? '0' : profile];
        if (profile === 'auto') args.push('--defaultflavour', '2b');
        args.push(file);
        // veraPDF exits non-zero for non-compliant files: the JSON report is still on stdout
        const stdout = await new Promise((resolve, reject) => {
          track(execFile(java, args, { timeout: 600000, maxBuffer: 256 * 1024 * 1024, windowsHide: true }, (err, out, errOut) => {
            const s = String(out);
            if (s.includes('{')) resolve(s.slice(s.indexOf('{')));
            else reject(new Error(String(errOut || (err && err.message) || 'veraPDF failed').trim().split('\n').slice(-3).join(' ')));
          }));
        });
        return stdout;
      } finally {
        fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }).catch(() => {});
      }
    };
    const p = queue.then(job, job);
    queue = p.catch(() => {});
    return p;
  });
}

module.exports = { register };
