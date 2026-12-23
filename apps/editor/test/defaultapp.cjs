// "Is UstaPDF the default PDF program?" without Electron and without touching the registry:
// the real electron/defaultapp.cjs with the answers `reg` and `xdg-mime` give.
const d = require('../electron/defaultapp.cjs');
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'PASS' : 'FAIL'} default: ${what}`); if (!ok) failed++; };
const reg = (name, value) => `\r\nHKEY_X\\key\r\n    ${name}    REG_SZ    ${value}\r\n\r\n`;
const EXE = 'C:\\Program Files\\UstaPDF\\UstaPDF.exe';
const fake = (answers, calls = []) => async (cmd, args) => { calls.push([cmd, ...args].join(' ')); const k = Object.keys(answers).find((x) => [cmd, ...args].join(' ').includes(x)); return k ? answers[k] : ''; };

(async () => {
  check(d.regValue(reg('Progid', 'PXCEditor.PDF')) === 'PXCEditor.PDF' && d.regValue(reg('(Default)', `${EXE} "%1"`)) === `${EXE} "%1"` && d.regValue('ERROR: not found') === '', 'a registry answer is read');
  check(d.commandRuns(`${EXE} "%1"`, EXE) && d.commandRuns(`"${EXE}" "%1"`, EXE) && d.commandRuns(`"c:/program files/ustapdf/ustapdf.exe" "%1"`, EXE)
    && !d.commandRuns('"C:\\Program Files\\Other\\Editor.exe" "%1"', EXE) && !d.commandRuns('', EXE) && !d.commandRuns('"C:\\Program Files\\UstaPDF\\UstaPDF.exe.bak\\x.exe" "%1"', EXE), 'an open command is ours only when it starts this program');

  const other = { 'UserChoice': reg('Progid', 'PXCEditor.PDF'), 'HKCR\\PXCEditor.PDF\\shell': reg('(Default)', '"C:\\Program Files\\Tracker\\PDFXEdit.exe" "%1"') };
  let s = await d.status(null, { kind: 'win-setup', exe: EXE, run: fake(other) });
  check(s.supported && s.isDefault === false && s.how === 'settings', 'Windows: another program chosen by the user is seen');
  const ours = { 'UserChoice': reg('Progid', 'PDF Document'), 'HKCR\\PDF Document\\shell': reg('(Default)', `${EXE} "%1"`) };
  s = await d.status(null, { kind: 'win-setup', exe: EXE, run: fake(ours) });
  check(s.isDefault === true, 'Windows: UstaPDF chosen by the user is seen');
  s = await d.status(null, { kind: 'win-setup', exe: EXE, run: fake({ 'HKCR\\.pdf': reg('(Default)', 'PDF Document'), 'HKCR\\PDF Document\\shell': reg('(Default)', `${EXE} "%1"`) }) });
  check(s.isDefault === true, 'Windows: without a choice, the class registered for .pdf counts');
  s = await d.status(null, { kind: 'win-setup', exe: EXE, run: fake({ 'UserChoice': reg('Progid', 'AppXd4nrz8ff68srnhf9t5a8sbjyar1cr723') }) });
  check(s.isDefault === false, 'Windows: a Store program as the default is not UstaPDF');
  s = await d.status(null, { kind: 'win-setup', exe: EXE, run: fake({}) });
  check(s.supported && s.isDefault === false, 'Windows: nothing registered for .pdf is "not the default"');

  for (const kind of ['win-portable', 'appimage', 'store', 'dev', 'mac']) {
    const calls = [];
    s = await d.status(null, { kind, exe: EXE, run: fake(ours, calls) });
    check(!s.supported && calls.length === 0, `${kind}: nothing is offered and nothing is looked up`);
  }

  s = await d.status(null, { kind: 'deb', run: fake({ 'xdg-mime query': 'org.gnome.Evince.desktop\n' }) });
  check(s.supported && s.isDefault === false && s.how === 'direct', 'Linux: another default is seen');
  s = await d.status(null, { kind: 'deb', run: fake({ 'xdg-mime query': 'ustapdf.desktop\n' }) });
  check(s.isDefault === true, 'Linux: UstaPDF as the default is seen');
  s = await d.status(null, { kind: 'deb', run: fake({}) });
  check(s.isDefault === null, 'Linux: without xdg-mime the answer is "cannot tell", not "no"');

  // making it the default
  let calls = [], now = 'org.gnome.Evince.desktop\n';
  const linux = async (cmd, args) => { calls.push([cmd, ...args].join(' ')); if (args[0] === 'default') { now = `${args[1]}\n`; return ''; } return now; };
  let r = await d.make(null, { openExternal: async () => { throw new Error('no settings page on Linux'); } }, { kind: 'deb', run: linux });
  check(r.done === true && !r.opened && calls.includes('xdg-mime default ustapdf.desktop application/pdf'), 'Linux: xdg-mime sets it, and the result is read back');
  const opened = [];
  r = await d.make(null, { openExternal: async (u) => { opened.push(u); } }, { kind: 'win-setup', exe: EXE, run: fake(other) });
  check(r.done === false && r.opened === true && opened.join() === 'ms-settings:defaultapps', 'Windows: the Settings page is opened, and nothing is claimed as done');
  r = await d.make(null, { openExternal: async (u) => { opened.push(u); } }, { kind: 'win-portable', exe: EXE, run: fake(other) });
  check(!r.done && !r.opened && opened.length === 1, 'a portable copy opens nothing');

  console.log(failed ? `DEFAULT TEST FAILED (${failed})` : 'DEFAULT TEST PASSED');
  process.exit(failed ? 1 : 0);
})();
