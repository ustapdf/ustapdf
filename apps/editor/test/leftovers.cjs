// What the desktop app leaves behind: nothing it does not need any more, and nobody else's files are touched.
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { spawn } = require('node:child_process');
const { track, endPrograms, sweepInstallers, sweepTemp } = require('../electron/leftovers.cjs');
const { compare } = require('../electron/update.cjs');
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'PASS' : 'FAIL'} leftovers: ${what}`); if (!ok) failed++; };
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ustapdf-lefttest-'));
  const put = (n) => fs.writeFileSync(path.join(dir, n), 'x');
  ['UstaPDF-Setup-0.6.9.exe', 'UstaPDF-Setup-0.6.12.exe', 'UstaPDF-Setup-0.6.13.exe', 'Other-Setup-0.1.0.exe', 'UstaPDF-Setup-0.6.1.exe.txt'].forEach(put);
  const gone = (await sweepInstallers(dir, '0.6.12', compare)).sort();
  check(gone.join() === 'UstaPDF-Setup-0.6.12.exe,UstaPDF-Setup-0.6.9.exe' && fs.readdirSync(dir).length === 3, 'installers of installed versions go; a newer one and other files stay');
  check((await sweepInstallers(path.join(dir, 'none'), '1.0.0', compare)).length === 0, 'no folder, nothing to do');
  fs.mkdirSync(path.join(dir, 'ustapdf-vera-Ab12Cd')); fs.mkdirSync(path.join(dir, 'ustapdf-other'));
  const early = await sweepTemp(dir), late = await sweepTemp(dir, Date.now() + 48 * 3600e3);
  check(!early.length && late.join() === 'ustapdf-vera-Ab12Cd' && fs.existsSync(path.join(dir, 'ustapdf-other')), 'old working folders of ours go');
  const c = track(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }));
  await new Promise((r) => c.once('spawn', r));
  const ended = new Promise((r) => { c.once('exit', () => r(true)); setTimeout(() => r(false), 6000); });
  endPrograms();
  check(await ended, 'a program started for a task ends with the app');
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})();
