// Is UstaPDF the program that opens PDF files, and how to make it so.
// Windows does not let a program make itself the default: the user chooses in Settings, which we open.
// On Linux (the .deb, which installs ustapdf.desktop) xdg-mime sets it. A portable copy and an AppImage
// are not registered with the system, and the Store copy cannot be looked up: nothing is offered there.
const { execFile } = require('node:child_process');
const { installKind } = require('./update.cjs');

const DESKTOP_FILE = 'ustapdf.desktop';
const { systemProgram } = require('./sysexe.cjs');
// the system's own reg / xdg-mime, by full path (sysexe.cjs says why)
const exec = (cmd, args) => new Promise((resolve) => execFile(systemProgram(cmd), args, { windowsHide: true, timeout: 8000 }, (err, out) => resolve(err ? '' : String(out))));
/** The value of a `reg query` answer: "    Name    REG_SZ    value". */
const regValue = (out) => (/REG_(?:EXPAND_)?SZ\s+(.*?)\s*$/m.exec(out) || [])[1] || '';
const samePath = (a, b) => a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase();

/** Does this open command start our program? `"C:\x\UstaPDF.exe" "%1"` or `C:\x\UstaPDF.exe "%1"`. */
function commandRuns(command, exe) {
  const c = command.trim();
  const first = c.startsWith('"') ? c.slice(1, c.indexOf('"', 1)) : c.slice(0, (c.toLowerCase().indexOf('.exe') + 4) || c.length);
  return !!first && samePath(first, exe);
}

/** { kind, supported, isDefault (null: could not tell), how: 'settings' | 'direct' } */
async function status(app, o = {}) {
  const run = o.run || exec, kind = o.kind || installKind(app), exe = o.exe || process.execPath;
  if (kind === 'win-setup') {
    // what the user chose in Settings wins; without a choice, the class registered for .pdf
    const progId = regValue(await run('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.pdf\\UserChoice', '/v', 'ProgId']))
      || regValue(await run('reg', ['query', 'HKCR\\.pdf', '/ve']));
    if (!progId) return { kind, supported: true, isDefault: false, how: 'settings' };
    const command = regValue(await run('reg', ['query', `HKCR\\${progId}\\shell\\open\\command`, '/ve']));
    // a Store program has no command to read: it is not ours
    return { kind, supported: true, isDefault: commandRuns(command, exe), how: 'settings' };
  }
  if (kind === 'deb') {
    const now = (await run('xdg-mime', ['query', 'default', 'application/pdf'])).trim();
    return { kind, supported: true, isDefault: now ? now === DESKTOP_FILE : null, how: 'direct' };
  }
  return { kind, supported: false, isDefault: null, how: 'settings' };
}

/** Make it the default (Linux), or open the page where the user does (Windows). { done } says which happened. */
async function make(app, shell, o = {}) {
  const run = o.run || exec, s = await status(app, o);
  if (!s.supported) return { done: false, opened: false };
  if (s.how === 'direct') {
    await run('xdg-mime', ['default', DESKTOP_FILE, 'application/pdf']);
    return { done: (await status(app, o)).isDefault === true, opened: false };
  }
  await shell.openExternal('ms-settings:defaultapps');
  return { done: false, opened: true };
}

function register(ipcMain, app, shell) {
  ipcMain.handle('ustapdf:default-status', () => status(app));
  ipcMain.handle('ustapdf:default-make', () => make(app, shell));
}

module.exports = { register, status, make, regValue, commandRuns };
