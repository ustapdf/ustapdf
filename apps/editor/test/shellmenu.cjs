// Explorer's "Make a PDF with UstaPDF": reading the files from the command line, and the installer script that writes the entry.
const fs = require('node:fs');
const path = require('node:path');
const m = require('../electron/shellmenu.cjs');
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'PASS' : 'FAIL'} shell menu: ${what}`); if (!ok) failed++; };
const abs = (n) => path.resolve(__dirname, n);

const a = m.convertArgs(['UstaPDF.exe', '--to-pdf', abs('foto.JPG'), '--to-pdf', abs('rapor.docx'), abs('belge.pdf')]);
check(a.length === 2 && a[0] === abs('foto.JPG') && a[1] === abs('rapor.docx'), 'the files after each --to-pdf are taken, whatever the case of their ending');
check(m.convertArgs(['UstaPDF.exe', '--to-pdf', abs('x.exe'), '--to-pdf', 'relative.png', '--to-pdf', '--other', '--to-pdf']).length === 0 && m.convertArgs(undefined).length === 0 && m.convertArgs(['UstaPDF.exe', abs('x.png')]).length === 0, 'other file types, relative paths, options and a missing name are left out');
check(m.convertArgs(['--to-pdf', abs('a.png')]).length === 0, 'the program itself is not an argument');
check(m.isImage('a.TIFF') && m.isImage(abs('b.webp')) && !m.isImage('c.docx') && !m.isImage('d'), 'pictures are told from documents');
const nsh = fs.readFileSync(path.join(__dirname, '..', 'build', 'installer.nsh'), 'utf8');
const added = [...nsh.matchAll(/!insertmacro ustaMenuAdd "\.([a-z0-9]+)"/g)].map((x) => x[1]);
const removed = [...nsh.matchAll(/!insertmacro ustaMenuRemove "\.([a-z0-9]+)"/g)].map((x) => x[1]);
check(added.join() === m.CONVERT_EXTS.join() && removed.join() === m.CONVERT_EXTS.join(), 'the installer adds the entry for exactly the file types the program accepts, and the uninstaller removes them all');
check(/--to-pdf "%1"/.test(nsh) && /!macro customInstall/.test(nsh) && /!macro customUnInstall/.test(nsh) && nsh.charCodeAt(0) === 0xfeff && !/HKLM|HKCU/.test(nsh), 'the entry starts the program with --to-pdf, in the context the installer was run for');
const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
check(pkg.build.nsis.include === 'build/installer.nsh', 'the installer is told to use the script');

console.log(failed ? `\n${failed} FAILED` : '\nSHELL MENU TEST PASSED');
process.exit(failed ? 1 : 0);
