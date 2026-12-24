// Windows' own programs by their full path. A bare name ("powershell.exe", "reg") is looked for in the
// working folder first, and that folder is wherever the PDF was opened from: a download folder can hold
// a program of the same name.
const path = require('node:path');

const system32 = () => path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32');
const powershell = () => path.join(system32(), 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const reg = () => path.join(system32(), 'reg.exe');
/** A program of the system by name: on Windows from System32, elsewhere from /usr/bin when it is there. */
function systemProgram(name) {
  if (process.platform === 'win32') return name === 'powershell.exe' ? powershell() : path.join(system32(), /\.exe$/i.test(name) ? name : `${name}.exe`);
  const usr = path.join('/usr/bin', name);
  try { require('node:fs').accessSync(usr); return usr; } catch { return name; }
}

module.exports = { powershell, reg, systemProgram, system32 };
