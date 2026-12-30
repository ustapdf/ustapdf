/* Shared editor state, so the viewer, panels, AI assistant and MCP bridge stay in step. */
import type { DocEntry, Rect } from '@ustapdf/core';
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
const pdfCache = new Map<string, { version: number; doc: Promise<any>; task: any }>();

/** Close it once it has finished loading (whoever waits for it gets it); one that could not be read has a worker to end too. */
const end = (c: { doc: Promise<any>; task: any }) => { const stop = () => { void c.task.destroy().catch(() => {}); }; c.doc.then(stop, stop); };

export function getPdf(d: DocEntry): Promise<any> {
  const c = pdfCache.get(d.id);
  if (c && c.version === d.version) return c.doc;
  if (c) end(c);
  const task = pdfjs.getDocument({
    data: d.bytes.slice(),
    standardFontDataUrl: `${ASSET_BASE}pdfjs/standard_fonts/`,
    cMapUrl: `${ASSET_BASE}pdfjs/cmaps/`,
    cMapPacked: true,
    wasmUrl: `${ASSET_BASE}pdfjs/wasm/`,
    iccUrl: `${ASSET_BASE}pdfjs/iccs/`,
  });
  pdfCache.set(d.id, { version: d.version, doc: task.promise, task });
  return task.promise;
}

export function dropPdf(id: string) {
  const c = pdfCache.get(id);
  if (c) end(c);
  pdfCache.delete(id);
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
