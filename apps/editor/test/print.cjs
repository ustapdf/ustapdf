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

// a web page as a PDF: what the editor may ask for
const w = require('../electron/webpdf.cjs');
let wo = w.webOptions({ url: ' https://example.com/a b?x=1 ', paper: 'A3', landscape: true, background: false, margin: 500, wait: 99999 });
check(wo.url === 'https://example.com/a%20b?x=1' && wo.pdf.pageSize === 'A3' && wo.pdf.landscape === true && wo.pdf.printBackground === false && Math.abs(wo.pdf.margins.top - 50 / 25.4) < 1e-9 && wo.wait === 15000, 'web page: the options are checked and limited');
wo = w.webOptions({ url: 'http://localhost:8080/', paper: 'Tabloid' });
check(wo.pdf.pageSize === 'A4' && wo.pdf.landscape === false && wo.pdf.printBackground === true && wo.wait === 1500, 'web page: what is not given has a safe default');
check(['file:///C:/Windows/win.ini', 'javascript:alert(1)', 'ftp://example.com', 'about:blank', '', 'https://user:pw@example.com/', 'chrome://settings'].every((u) => throws(() => w.webOptions({ url: u }))) && throws(() => w.webOptions(null)), 'web page: only plain http and https addresses are opened');
check(w.fileName('Haber: "Son dakika" / 2026', 'https://www.example.com/x') === 'Haber Son dakika 2026.pdf' && w.fileName('', 'https://www.example.com/x') === 'example.com.pdf' && w.fileName('x'.repeat(200), 'https://e.com').length === 84, 'web page: the file is named after the page');

// scanning: what the editor may ask for, and reading what the scan script answers
const sc = require('../electron/scan.cjs');
let so = sc.scanOptions({ device: ' {6BDD1FC6-810F-11D0-BEC7-08002BE2092F}\\0001 ', dpi: 601, color: 'purple', source: 'tray' });
check(so.device === '{6BDD1FC6-810F-11D0-BEC7-08002BE2092F}\\0001' && so.dpi === 300 && so.color === 'color' && so.source === 'flatbed', 'scan: unknown settings fall back to safe ones');
so = sc.scanOptions({ device: 'x', dpi: 150, color: 'bw', source: 'feeder' });
const env = sc.scanEnv(so, 'C:\\t');
check(env.USTA_SCAN_DPI === '150' && env.USTA_SCAN_INTENT === '4' && env.USTA_SCAN_SOURCE === 'feeder' && env.USTA_SCAN_DEVICE === 'x' && env.USTA_SCAN_DIR === 'C:\\t', 'scan: the settings reach the script as environment values');
check(throws(() => sc.scanOptions({})) && throws(() => sc.scanOptions({ device: 'a\nb' })) && throws(() => sc.scanOptions(null)), 'scan: a scanner must be named, on one line');
const devs = sc.parseDevices('DEVICE {A}\\0001\tHP LaserJet\r\nnoise\r\nDEVICE {B}\\0002\t\r\n');
check(devs.length === 2 && devs[0].id === '{A}\\0001' && devs[0].name === 'HP LaserJet' && devs[1].name === '{B}\\0002', 'scan: the list of scanners is read, a nameless one shown by its id');
const dir = require('node:path').resolve(__dirname, 'scan-dir');
const pj = require('node:path').join;
const pgs = sc.parsePages([pj(dir, 'page-0001.png'), pj(dir, '..', 'elsewhere', 'page-0002.png'), pj(dir, 'notes.txt'), pj(dir, 'page-0003.png')].map((f) => `PAGE ${f}`).join('\r\n'), dir);
check(pgs.length === 2 && /page-0001\.png$/.test(pgs[0]) && /page-0003\.png$/.test(pgs[1]), 'scan: only page files inside the folder given are read back');
check(/no paper/.test(sc.scanError('Exception from HRESULT: 0x80210003')) && /busy/.test(sc.scanError('0x80210006')) && sc.scanError('') === 'The scan failed.' && sc.scanError('Something odd\nmore').startsWith('Something odd'), 'scan: errors are put in words');
check(/switched off/.test(sc.scanError('HRESULT 80210005 WIA aygıtı çevrimiçi değil.')) && sc.scanError('HRESULT 80004005 Bir şey oldu.\nat line 3') === 'Bir şey oldu.', 'scan: a failure is known by its number, and its words arrive whole');

console.log(failed ? `\n${failed} FAILED` : '\nPRINT TEST PASSED');
process.exit(failed ? 1 : 0);
