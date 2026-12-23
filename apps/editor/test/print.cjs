// The options the print window may send to the printer, without Electron: the real electron/print.cjs.
const p = require('../electron/print.cjs');
let failed = 0;
const check = (ok, what) => { console.log(`${ok ? 'PASS' : 'FAIL'} print: ${what}`); if (!ok) failed++; };
const printers = [{ name: 'Office', displayName: 'Office laser', isDefault: true }, { name: 'PDF' }];
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

let o = p.printOptions({ printer: 'Office', copies: 3, collate: false, duplex: 'long', gray: true, paper: 'A3' }, printers);
check(o.silent === true && o.deviceName === 'Office' && o.copies === 3 && o.collate === false && o.duplexMode === 'longEdge' && o.color === false && o.pageSize === 'A3', 'the chosen printer and settings are passed on');
check(o.margins.marginType === 'none' && o.landscape === false && o.scaleFactor === 100 && o.pagesPerSheet === 1 && o.printBackground === true, 'the sheets are printed as they are: no margins, no scaling, upright');
o = p.printOptions({ printer: 'PDF' }, printers);
check(o.copies === 1 && o.collate === true && o.duplexMode === 'simplex' && o.color === true && o.pageSize === 'A4', 'what is not given has a safe default');
o = p.printOptions({ printer: 'PDF', copies: 100000, duplex: 'sideways', paper: { width: 595.28, height: 841.89 } }, printers);
check(o.copies === 999 && o.duplexMode === 'simplex' && o.pageSize.width === 210002 && o.pageSize.height === 297000, 'limits hold, and a size in points becomes microns');
check(p.printOptions({ printer: 'PDF', copies: -4, paper: { width: 0.1, height: 0.1 } }, printers).pageSize.width === 353 && p.printOptions({ printer: 'PDF', copies: 'x', paper: 'B5' }, printers).pageSize === 'A4', 'a nonsense size or count does not reach the printer');
check(throws(() => p.printOptions({ printer: 'Elsewhere' }, printers)) && throws(() => p.printOptions({}, printers)) && throws(() => p.printOptions(null, printers)) && throws(() => p.printOptions({ printer: 'PDF' }, [])), 'a printer that is not installed is refused');
const l = p.printerList(printers);
check(l.length === 2 && l[0].label === 'Office laser' && l[0].isDefault === true && l[1].label === 'PDF' && l[1].isDefault === false && p.printerList(undefined).length === 0, 'printers are listed with their shown name and the default marked');

console.log(failed ? `\n${failed} FAILED` : '\nPRINT TEST PASSED');
process.exit(failed ? 1 : 0);
