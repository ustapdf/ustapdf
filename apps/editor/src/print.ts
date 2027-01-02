/*
 * Print the open document: every page is drawn as it looks (comments and filled fields included).
 * In the desktop app UstaPDF's own print window (print-dialog.ts) chooses the printer, the pages and
 * the layout and shows what will come out; the sheets then go straight to the printer. In a browser
 * the pages are handed to the browser's print window, which has its own preview.
 */
import { annotations, convert, markup, restrictionsOf, type DocEntry } from '@ustapdf/core';
import { activeDoc, desktop, drawing, getPdf } from './app';
import { fonts, pdfjs } from './host';
import { lang, t } from './i18n';
import { annotationName } from './panels';
import { DEFAULT_SETTINGS, layoutSheets, localSummary, sheetCss, sheetScale, type PrintPage, type PrintSettings, type Sheet } from './print-plan';
import { h, toast } from './ui';

export const canPrint = typeof window.print === 'function' && !/; wv\)/.test(navigator.userAgent);
/** Pixels one page may take when it is drawn for a sheet. */
const MAX_PIXELS = 16e6;
let busy = false;

function clear() {
  const root = document.getElementById('printroot');
  root?.querySelectorAll('img').forEach((i) => URL.revokeObjectURL(i.src));
  root?.remove();
  document.getElementById('printstyle')?.remove();
}
window.addEventListener('afterprint', clear);

export interface PrintJob { doc: DocEntry; pdf: any; sizes: PrintPage[]; /** pages after the document's own (the comment summary): numbered on from the last page */ tail?: { pdf: any; sizes: PrintPage[]; close(): void } }

/** The document's comments typeset as pages of their own, to print after it; nothing when it has none. */
export async function commentPages(job: PrintJob): Promise<PrintJob['tail']> {
  const rows = (await annotations.listAnnotations(job.doc.bytes)).filter((x) => !['Widget', 'Popup', 'Link'].includes(x.type));
  if (!rows.some((x) => x.replyTo === undefined)) return undefined;
  const md = localSummary(markup.commentSummary(rows, 'md', job.doc.name), lang === 'tr', annotationName);
  const bytes = await convert.textToPdf(fonts, md, { size: 'A4', fontSize: 11 });
  const task = pdfjs.getDocument({ data: bytes }), pdf = await task.promise;
  const sizes: PrintPage[] = [];
  for (let p = 1; p <= pdf.numPages; p++) { const v = (await pdf.getPage(p)).getViewport({ scale: 1 }); sizes.push({ width: v.width, height: v.height }); }
  return { pdf, sizes, close: () => { void task.destroy().catch(() => {}); } };
}
/** Every page the job can print: the document's, then the summary's. */
export const jobSizes = (job: PrintJob): PrintPage[] => (job.tail ? [...job.sizes, ...job.tail.sizes] : job.sizes);

/** The open document, ready to be laid out; says why not when it cannot be printed. */
export async function openJob(): Promise<PrintJob | undefined> {
  const d = activeDoc();
  if (!d) return void toast(t.printNoDoc, true);
  if (!canPrint) return void toast(t.printUnsupported, true, 7000);
  // the author of a restricted document may have forbidden printing: that is kept, as every other limit is
  if (restrictionsOf(d.bytes)?.printing === false) return void toast(`🔒 ${t.printForbidden}`, true, 8000);
  const pdf = await getPdf(d);
  const sizes: PrintPage[] = [];
  for (let p = 1; p <= pdf.numPages; p++) { const v = (await pdf.getPage(p)).getViewport({ scale: 1 }); sizes.push({ width: v.width, height: v.height }); }
  return { doc: d, pdf, sizes };
}

/** One sheet as a picture, `scale` pixels per point. `upright`: a sheet read sideways is turned onto upright paper. */
export async function drawSheet(job: PrintJob, sheet: Sheet, scale: number, gray: boolean, upright: boolean): Promise<HTMLCanvasElement> {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(sheet.width * scale)); canvas.height = Math.max(1, Math.floor(sheet.height * scale));
  const g = canvas.getContext('2d')!;
  g.fillStyle = '#fff'; g.fillRect(0, 0, canvas.width, canvas.height);
  for (const it of sheet.items) {
    const own = it.page <= job.sizes.length;
    const page = await (own ? (await getPdf(job.doc)).getPage(it.page) : job.tail!.pdf.getPage(it.page - job.sizes.length)), size = own ? job.sizes[it.page - 1] : job.tail!.sizes[it.page - job.sizes.length - 1];
    // only the part that lands on the sheet matters, but a page enlarged far past the paper must not exhaust memory
    const k = Math.min((it.width / size.width) * scale, Math.sqrt(MAX_PIXELS / Math.max(1, size.width * size.height)));
    const vp = page.getViewport({ scale: k });
    const tmp = document.createElement('canvas');
    tmp.width = Math.max(1, Math.floor(vp.width)); tmp.height = Math.max(1, Math.floor(vp.height));
    const tg = tmp.getContext('2d')!;
    tg.fillStyle = '#fff'; tg.fillRect(0, 0, tmp.width, tmp.height);
    // intent print: comments and form fields are drawn as the document has them, not left to the screen's inputs
    const start = () => page.render({ canvas: tmp, canvasContext: tg, viewport: vp, intent: 'print', annotationMode: pdfjs.AnnotationMode.ENABLE });
    try { await (own ? drawing(job.doc, it.page, start) : start()).promise; } catch (e: any) { throw e?.code === 'slow' ? new Error(`${t.page} ${it.page}: ${t.slowPage}`) : e; }
    g.save();
    if (gray) g.filter = 'grayscale(1)';
    g.drawImage(tmp, it.x * scale, it.y * scale, it.width * scale, it.height * scale);
    g.restore();
    page.cleanup();
    tmp.width = tmp.height = 0;
  }
  if (!upright || !sheet.turned) return canvas;
  const turned = document.createElement('canvas');
  turned.width = canvas.height; turned.height = canvas.width;
  const r = turned.getContext('2d')!;
  r.translate(turned.width, 0); r.rotate(Math.PI / 2); r.drawImage(canvas, 0, 0);
  canvas.width = canvas.height = 0;
  return turned;
}

/**
 * Draw the sheets and print them: `printer` straight to the chosen printer (desktop), `system`
 * through the system's or the browser's print window. True when the job was handed over.
 */
export async function printSheets(job: PrintJob, sheets: Sheet[], s: PrintSettings, how: 'printer' | 'system'): Promise<boolean> {
  if (busy || !sheets.length) return false;
  busy = true;
  const { id, version } = job.doc;
  try {
    clear();
    const jpeg = sheets.length > 60, { css, cls } = sheetCss(sheets);
    const root = h('div', { id: 'printroot' });
    const drop = () => root.querySelectorAll('img').forEach((x) => URL.revokeObjectURL(x.src));
    for (let i = 0; i < sheets.length; i++) {
      toast(t.printPreparing.replace('{page}', String(i + 1)).replace('{total}', String(sheets.length)), false, 60000);
      const canvas = await drawSheet(job, sheets[i], sheetScale(sheets[i], s.quality, sheets.length), s.gray, true);
      const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, jpeg ? 'image/jpeg' : 'image/png', 0.92));
      canvas.width = canvas.height = 0;
      if (!blob) { drop(); throw new Error(t.printFailed); }
      const img = h('img', { src: URL.createObjectURL(blob), alt: '' }) as HTMLImageElement;
      root.append(h('div', { class: cls[i] }, img));
      await img.decode().catch(() => {});
      const now = activeDoc();
      if (!now || now.id !== id || now.version !== version) { drop(); toast(t.printChanged, true); return false; }
    }
    document.head.append(h('style', { id: 'printstyle' }, css));
    document.body.append(root);
    document.querySelector('.toast')?.remove();
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    if (how === 'system' || !desktop?.print) { window.print(); return true; }
    try {
      const r = await desktop.print({ printer: s.printer, copies: s.copies, collate: s.collate, duplex: s.duplex, gray: s.gray, paper: s.paper === 'own' ? { width: sheets[0].paperWidth, height: sheets[0].paperHeight } : s.paper });
      if (!r.ok) { toast(`${t.printFailed} ${r.reason ?? ''}`.trim(), true, 8000); return false; }
      return true;
    } finally { clear(); }
  } catch (e: any) {
    clear();
    toast(`${t.printFailed} ${e?.message ?? ''}`.trim(), true, 8000);
    return false;
  } finally {
    busy = false;
  }
}

export async function printDocument(): Promise<void> {
  if (busy || document.querySelector('.printdlg')) return;
  let job: PrintJob | undefined;
  try { job = await openJob(); } catch (e: any) { return toast(`${t.printFailed} ${e?.message ?? ''}`.trim(), true, 8000); }
  if (!job) return;
  if (desktop?.printers && desktop.print) { const { printDialog } = await import('./print-dialog'); return printDialog(job); }
  // a browser: its own print window has the preview and the settings; every page goes on paper of its own size
  const s: PrintSettings = { ...DEFAULT_SETTINGS, paper: 'own' };
  await printSheets(job, layoutSheets(job.sizes, job.sizes.map((_, i) => i + 1), s), s, 'system');
}
