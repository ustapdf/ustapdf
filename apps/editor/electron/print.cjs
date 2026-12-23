// Printing without the system's print window: the editor's own window (with a preview) chooses the
// printer and the settings, and the page that is already laid out for print goes straight to it.
const MICRON = 25400 / 72;
const PAPERS = new Set(['A3', 'A4', 'A5', 'Letter', 'Legal']);
const DUPLEX = { simplex: 'simplex', long: 'longEdge', short: 'shortEdge' };

/** What the page may ask for, turned into Electron's print options. Throws on a printer that is not installed. */
function printOptions(o, printers) {
  o = o && typeof o === 'object' ? o : {};
  const names = new Set((printers || []).map((p) => p.name));
  if (typeof o.printer !== 'string' || !names.has(o.printer)) throw new Error('unknown printer');
  const copies = Math.min(999, Math.max(1, Math.round(Number(o.copies)) || 1));
  let pageSize = 'A4';
  if (typeof o.paper === 'string' && PAPERS.has(o.paper)) pageSize = o.paper;
  else if (o.paper && Number(o.paper.width) > 0 && Number(o.paper.height) > 0) {
    // points → microns; Chromium refuses paper smaller than about a stamp
    pageSize = { width: Math.max(353, Math.round(Number(o.paper.width) * MICRON)), height: Math.max(353, Math.round(Number(o.paper.height) * MICRON)) };
  }
  return {
    silent: true, printBackground: true, deviceName: o.printer,
    color: o.gray !== true, copies, collate: o.collate !== false,
    duplexMode: DUPLEX[o.duplex] || 'simplex',
    // the sheets are complete pictures of the paper: no margins, no scaling, upright
    margins: { marginType: 'none' }, landscape: false, scaleFactor: 100, pagesPerSheet: 1, pageSize,
  };
}

/** Printers as the page shows them. */
const printerList = (list) => (list || []).map((p) => ({ name: p.name, label: p.displayName || p.name, isDefault: !!p.isDefault }));

function register(ipcMain) {
  ipcMain.handle('ustapdf:printers', async (e) => printerList(await e.sender.getPrintersAsync()));
  ipcMain.handle('ustapdf:print', async (e, o) => {
    const options = printOptions(o, await e.sender.getPrintersAsync());
    return new Promise((resolve) => e.sender.print(options, (ok, reason) => resolve({ ok: !!ok, reason: ok ? undefined : String(reason || '') })));
  });
}

module.exports = { register, printOptions, printerList };
