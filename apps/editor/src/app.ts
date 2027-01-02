/* Shared editor state, so the viewer, panels, AI assistant and MCP bridge stay in step. */
import { type DocEntry, PAGE_MS, type Rect, tooSlow } from '@ustapdf/core';
import { pdfjs, ws, ASSET_BASE } from './host';

export type ToolName =
  | 'select' | 'hand' | 'text' | 'edittext' | 'highlight' | 'underline' | 'strike' | 'note' | 'pen' | 'rect' | 'ellipse' | 'arrow' | 'line'
  | 'squiggly' | 'cloud' | 'polygon' | 'caret' | 'textbox' | 'image' | 'signature' | 'initials' | 'check' | 'cross' | 'dot' | 'whiteout' | 'redact' | 'link' | 'stamp' | 'model3d' | 'eraser' | 'field' | 'crop' | 'measure' | 'area' | 'callout';

export interface Selection { page: number; text: string; rects: Rect[] }

/** How the pages are laid out: one or two side by side, all in one scroll or a row at a time. */
export type Layout = 'continuous' | 'single' | 'two' | 'twoContinuous';
const oneOf = <T extends string>(v: string | null, ...all: T[]) => all.find((x) => x === v);

export const app = {
  layout: (oneOf(localStorage.getItem('ustapdf.layout'), 'continuous', 'single', 'two', 'twoContinuous') ?? 'continuous') as Layout,
  /** the zoom follows the window: kept while the user does not pick a zoom */
  fit: oneOf(localStorage.getItem('ustapdf.fit'), 'width', 'page') as 'width' | 'page' | undefined,
  /** the view turned clockwise, without changing the document (0, 90, 180, 270) */
  viewRot: 0,
  zoom: Number(localStorage.getItem('ustapdf.zoom')) || 1.25,
  tool: 'select' as ToolName,
  color: '#e53935',
  strokeWidth: 2,
  fontSize: 14,
  /** current page of the active document (1-based) */
  page: 1,
  /** pages selected in the thumbnail strip */
  selPages: new Set<number>(),
  selection: undefined as Selection | undefined,
  /* hooks filled in by the modules that own them */
  goto: (_page: number, _rects?: Rect[], _message?: string) => {},
  refreshViewer: (_force?: boolean) => {},
  refreshPanels: () => {},
  /** the pages and their small pictures anew, the document unchanged */
  redraw: () => {},
  setTool: (_t: ToolName) => {},
  viewChanged: () => {},
  save: async (_saveAs?: boolean) => {},
};

export function activeDoc(): DocEntry | undefined {
  try {
    return ws.list().length ? ws.get() : undefined;
  } catch {
    return undefined;
  }
}

/** pdf.js documents for the viewer, one per open document, reloaded when the version changes. */
interface Shown { version: number; doc: Promise<any>; task: any; worker: any; now?: Job; queue: Job[]; /** a drawing was called off while the worker was at it, and it has finished nothing since */ calledOff?: boolean; timer?: number }
interface Job { page: number; order: number; begin(): void; fail(why: Error): void }
const pdfCache = new Map<string, Shown>();
const calledOff = () => Object.assign(new Error('called off'), { name: 'RenderingCancelledException' });

/** Pages given up because drawing them does not end (see core's pagelimit.ts): document id → its version then, and the pages. */
const given = new Map<string, { version: number; pages: Set<number>; ms: number }>();
export const gaveUp = (d: DocEntry, page: number) => { const g = given.get(d.id); return !!g && g.version === d.version && g.pages.has(page); };
/** Pages that took too long when the document was opened: they come last and get a quarter of the time. */
const suspects = new Map<string, Set<number>>();
export const suspectPages = (id: string, pages: number[]) => { suspects.set(id, new Set(pages)); };
/** A document that had such a page gets less time for the others, and after an edit. */
const timeFor = (id: string, page: number) => { const g = given.get(id), ms = g ? Math.max(PAGE_MS / 12, PAGE_MS / 2 ** g.pages.size) : PAGE_MS; return suspects.get(id)?.has(page) ? Math.min(ms, PAGE_MS / 4) : ms; };

/** A piece of drawing that can be called off, before it begins as well. */
export interface Drawing<T> { promise: Promise<T>; cancel(): void }
/**
 * Draw a page of the open document, or read its text, within the time a page may take. When it is over, the worker is ended
 * (nothing less stops it), the page is marked and the others are drawn again with a new worker. One page at a time: the
 * worker does no more at once, and so it is known which page it does not finish. The text of a page on the screen goes first, then pages, then small pictures.
 */
export function drawing<T>(d: DocEntry, page: number, start: () => { promise: Promise<T>; cancel?(): void }, kind: 'text' | 'page' | 'small' = 'page'): Drawing<T> {
  const c = pdfCache.get(d.id);
  let begun: { promise: Promise<T>; cancel?(): void } | undefined, job!: Job, cancel = () => {};
  const promise = new Promise<T>((resolve, reject) => {
    if (gaveUp(d, page)) return reject(tooSlow(page, given.get(d.id)!.ms));
    if (!c || c.version !== d.version) return reject(new Error('the document has changed'));
    const over = (ok: boolean) => {
      if (c.now !== job) return;
      c.now = undefined;
      c.calledOff = !ok;
      clearTimeout(c.timer);
      setTimeout(() => next(d, c)); // (who waited for this one may ask for more of the same page)
    };
    job = {
      page, order: suspects.get(d.id)?.has(page) ? 3 : { text: 0, page: 1, small: 2 }[kind],
      begin: () => {
        try { begun = start(); } catch (e) { reject(e); return over(true); }
        begun.promise.then((v) => { resolve(v); over(true); }, (e) => { reject(e); over(e?.name !== 'RenderingCancelledException'); });
      },
      fail: (why) => { begun?.cancel?.(); reject(why); },
    };
    cancel = () => {
      if (begun) return begun.cancel?.();
      c.queue = c.queue.filter((x) => x !== job);
      reject(calledOff());
    };
    const at = c.queue.findIndex((x) => x.order > job.order);
    if (at < 0) c.queue.push(job); else c.queue.splice(at, 0, job);
    next(d, c);
  });
  return { promise, cancel: () => cancel() };
}
function next(d: DocEntry, c: Shown) {
  if (c.now || !(c.now = c.queue.shift())) return;
  // where a page was called off the worker may still be at it: then this one need not wait long for a new worker
  const job = c.now, ms = timeFor(d.id, job.page), version = c.version;
  c.timer = window.setTimeout(() => {
    // (then this page is not to blame)
    const blame = !c.calledOff;
    if (blame) {
      const g = given.get(d.id), pages = g?.version === version ? g.pages : new Set<number>();
      given.set(d.id, { version, pages: pages.add(job.page), ms });
    }
    if (pdfCache.get(d.id) === c) pdfCache.delete(d.id);
    stop(c, blame ? tooSlow(job.page, ms) : undefined);
    if (activeDoc()?.id === d.id) app.redraw();
  }, c.calledOff ? Math.min(ms, PAGE_MS / 6) : ms);
  job.begin();
}
/** End the worker at once, whatever it is at. */
function stop(c: Shown, why?: Error) {
  clearTimeout(c.timer);
  const now = c.now, rest = c.queue.splice(0);
  c.now = undefined;
  c.worker.destroy();
  now?.fail(why ?? calledOff());
  for (const x of rest) x.fail(calledOff());
  void Promise.resolve(c.task.destroy()).catch(() => {});
}

/** Close it once it has finished loading (whoever waits for it gets it); one that could not be read has a worker to end too. */
const end = (c: Shown) => { if (c.now) return stop(c); const off = () => { void c.task.destroy().catch(() => {}).then(() => c.worker.destroy()); }; c.doc.then(off, off); };

export function getPdf(d: DocEntry): Promise<any> {
  const c = pdfCache.get(d.id);
  if (c && c.version === d.version) return c.doc;
  if (c) end(c);
  const worker = new pdfjs.PDFWorker();
  const task = pdfjs.getDocument({
    worker,
    data: d.bytes.slice(),
    standardFontDataUrl: `${ASSET_BASE}pdfjs/standard_fonts/`,
    cMapUrl: `${ASSET_BASE}pdfjs/cmaps/`,
    cMapPacked: true,
    wasmUrl: `${ASSET_BASE}pdfjs/wasm/`,
    iccUrl: `${ASSET_BASE}pdfjs/iccs/`,
  });
  pdfCache.set(d.id, { version: d.version, doc: task.promise, task, worker, queue: [] });
  return task.promise;
}

export function dropPdf(id: string) {
  const c = pdfCache.get(id);
  if (c) end(c);
  pdfCache.delete(id);
  given.delete(id);
  suspects.delete(id);
}

/** Desktop (Electron) bridge from preload.cjs, when running as the desktop app. */
export interface DesktopApi {
  openFiles(): Promise<{ name: string; path: string; data: Uint8Array }[]>;
  saveFile(o: { name: string; path?: string; data: Uint8Array; saveAs?: boolean; backup?: boolean; withBackup?: boolean }): Promise<string | { path: string; backup?: string } | null>;
  onOpenFile(fn: (f: { name: string; path: string; data: Uint8Array }) => void): void;
  /** a file to turn into a PDF (Explorer's right-click entry) */
  onConvertFile?(fn: (f: { name: string; path: string; data: Uint8Array }) => void): void;
  readFile(path: string): Promise<Uint8Array>;
  /** path on disk of a dropped File (Electron removed File.path) */
  pathForFile?(file: File): string | undefined;
  /** bundled veraPDF (desktop builds that include vendor/) */
  validatorAvailable?(): Promise<boolean>;
  validate?(data: Uint8Array, profile: string): Promise<string>;
  /** network access for signature time-stamps and revocation data (desktop app) */
  pkiHttp?(url: string, body?: Uint8Array, contentType?: string): Promise<Uint8Array>;
  /** the user's time-stamp server; the password stays in the main process */
  tsaGet?(): Promise<TsaInfo | null>;
  /** Claude Desktop installed? extension bundled with this app? */
  claudeStatus?(): Promise<{ claudeDesktop: boolean; bundled: boolean; /** this version's server is laid out for the installed extension */ serverReady?: boolean; /** already in Claude Desktop's settings file: with the newest server at every start, or another one */ configured?: 'latest' | 'other'; /** the extension is installed */ extension?: boolean }>;
  /** is UstaPDF the program that opens PDF files? make: sets it (Linux) or opens the system's page for it (Windows) */
  defaultStatus?(): Promise<{ kind: string; supported: boolean; isDefault: boolean | null; how: 'settings' | 'direct' }>;
  defaultMake?(): Promise<{ done: boolean; opened: boolean }>;
  /** Windows certificate store / smart cards (#9) */
  certStoreList?(): Promise<{ id: string; subject: string; issuer: string; notAfter: string; der: string }[]>;
  certStoreChain?(id: string): Promise<string[]>;
  certStoreSign?(id: string, digestB64: string): Promise<string>;
  /** the system's own list of recent documents (Windows jump list, macOS Dock) */
  recentAdd?(path: string): Promise<void>;
  recentClear?(): Promise<void>;
  /** installed printers, and printing the page as it is laid out for print straight to one of them (no system window) */
  printers?(): Promise<{ name: string; label: string; isDefault: boolean }[]>;
  print?(o: { printer: string; copies: number; collate: boolean; duplex: 'simplex' | 'long' | 'short'; gray: boolean; paper: string | { width: number; height: number } }): Promise<{ ok: boolean; reason?: string }>;
  /** the scanners Windows knows, and a scan from one of them: one page from the glass, or every sheet in the feeder */
  scanners?(): Promise<{ supported: boolean; scanners: { id: string; name: string }[]; error?: string }>;
  scan?(o: { device: string; dpi: number; color: 'color' | 'gray' | 'bw'; source: 'flatbed' | 'feeder' }): Promise<{ ok: boolean; pages?: { name: string; data: Uint8Array }[]; error?: string }>;
  /** a web page as a PDF, loaded in a hidden window of its own */
  webToPdf?(o: { url: string; paper?: string; landscape?: boolean; background?: boolean; margin?: number }): Promise<{ ok: boolean; data?: Uint8Array; name?: string; title?: string; error?: string }>;
  /** newest release after this build, from GitHub */
  updateCheck?(): Promise<{ current: string; latest: { version: string; name: string; notes: string; url: string; date: string; /** what updating does on this installation; absent: the release has no file for it */ install?: { kind: 'win-setup' | 'win-portable' | 'appimage' | 'deb' | 'mac'; name: string; size: number; restarts: boolean } } | null }>;
  /** download the update found by updateCheck and compare its checksum; then install it (the app quits when the result says restart) */
  updateDownload?(): Promise<{ file: string }>;
  updateCancel?(): Promise<void>;
  updateInstall?(): Promise<{ restart: boolean; file?: string }>;
  onUpdateProgress?(fn: (p: { received: number; total: number }) => void): void;
  /** open the UstaPDF .mcpb in Claude Desktop (downloads it from the release when not bundled and allowed) */
  claudeInstall?(allowDownload: boolean): Promise<{ ok?: boolean; needsDownload?: boolean; source?: string; file?: string; /** manual: Claude could not be opened, the file's folder is shown */ how?: 'opened' | 'manual' }>;
  tsaSet?(o: { url: string; username?: string; password?: string } | null): Promise<TsaInfo | null>;
  /** saved workflows file, shared with the MCP server */
  readWorkflows?(): Promise<string | null>;
  writeWorkflows?(text: string): Promise<void>;
  /** choose a folder (it becomes writable for writeInFolder) */
  pickFolder?(title?: string): Promise<string | null>;
  /** write a file into a chosen folder; returns the path written (unique name unless overwrite) */
  writeInFolder?(folder: string, name: string, data: Uint8Array, overwrite?: boolean): Promise<string>;
  showFolder?(folder: string): Promise<void>;
  /** open a file this program wrote in this session, or show it in its folder; false: not possible */
  openWritten?(file: string, how: 'open' | 'show'): Promise<boolean>;
  /** native save dialog for an output file; the path it returns becomes writable for writePath */
  pickSavePath?(o: { name?: string; ext?: string; title?: string }): Promise<string | null>;
  writePath?(file: string, data: Uint8Array): Promise<string>;
  /** watched folders (desktop): the page runs the workflow for each new file */
  watchReady?(): Promise<WatchInfo[]>;
  watchList?(): Promise<WatchInfo[]>;
  watchAdd?(cfg: { folder: string; output?: string; workflow: string; params?: Record<string, unknown>; naming?: string }): Promise<WatchInfo[]>;
  watchRemove?(id: string): Promise<WatchInfo[]>;
  watchEnable?(id: string, on: boolean): Promise<WatchInfo[]>;
  watchJobDone?(jobId: string, res: { ok: boolean; name?: string; data?: Uint8Array; error?: string }): Promise<void>;
  onWatchJob?(fn: (job: { jobId: string; watchId: string; workflow: string; params?: Record<string, unknown>; naming?: string; name: string; data: Uint8Array }) => void): void;
  onWatchEvent?(fn: (ev: WatchEvent) => void): void;
}
export interface WatchInfo { id: string; folder: string; output: string; workflow: string; params?: Record<string, unknown>; naming?: string; enabled: boolean; running: boolean; processed: number; failed: number; last: WatchEvent | null }
export interface WatchEvent { watchId?: string; type: 'done' | 'failed' | 'error'; file?: string; output?: string; error?: string; at: number }
export const desktop: DesktopApi | undefined = (window as any).ustapdfDesktop;

export interface TsaInfo { url: string; username?: string; hasPassword: boolean }
