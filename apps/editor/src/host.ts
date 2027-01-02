/* Browser host: the same Workspace / tools / engine as the MCP server, running locally in the page. */
import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { createPdfjsEngine, PAGE_MS, whenIdle, Engine, FileHost, FontProvider, PdfToolError, ToolContext, UnicodeFontKey, Workspace } from '@ustapdf/core';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
export { pdfjs };

export const ASSET_BASE = new URL('./', document.baseURI).href;

const FONT_FILES: Record<UnicodeFontKey, string> = {
  regular: 'NotoSans_400Regular.ttf', bold: 'NotoSans_700Bold.ttf',
  italic: 'NotoSans_400Regular_Italic.ttf', boldItalic: 'NotoSans_700Bold_Italic.ttf',
};

const SERIF_FILES: Record<UnicodeFontKey, string> = {
  regular: 'NotoSerif_400Regular.ttf', bold: 'NotoSerif_700Bold.ttf',
  italic: 'NotoSerif_400Regular_Italic.ttf', boldItalic: 'NotoSerif_700Bold_Italic.ttf',
};
const MONO_FILES: Record<UnicodeFontKey, string> = {
  regular: 'NotoSansMono_400Regular.ttf', bold: 'NotoSansMono_700Bold.ttf',
  italic: 'NotoSansMono_400Regular.ttf', boldItalic: 'NotoSansMono_700Bold.ttf',
};

const fontCache = new Map<string, Promise<Uint8Array>>();
const fetchBytes = (url: string) => {
  if (!fontCache.has(url)) fontCache.set(url, fetch(url).then(async (r) => {
    if (!r.ok) throw new Error(`Cannot load ${url}`);
    return new Uint8Array(await r.arrayBuffer());
  }));
  return fontCache.get(url)!;
};

/**
 * Files the user gave the app in this session (drag & drop, file pickers, chat attachments).
 * Tools that "read a path" read from here; tools that "write a path" trigger a download
 * (or a native save in the desktop app).
 */
export class BrowserFiles implements FileHost {
  files = new Map<string, Uint8Array>();
  onWrite?: (name: string, bytes: Uint8Array) => Promise<string>;

  add(name: string, bytes: Uint8Array) {
    this.files.set(name, bytes);
  }
  /** Files a tool needed once are not kept after it (only while they are still the same bytes). */
  drop(name: string, bytes?: Uint8Array) {
    if (!bytes || this.files.get(name) === bytes) this.files.delete(name);
  }
  basename(p: string) {
    return p.split(/[\\/]/).pop() ?? p;
  }
  async read(p: string) {
    const f = this.files.get(p) ?? this.files.get(this.basename(p));
    if (!f) throw new PdfToolError(`File "${p}" is not available. Attach it first (drag it into the window or the chat). Available: ${[...this.files.keys()].join(', ') || 'none'}`);
    return f;
  }
  async write(p: string, bytes: Uint8Array) {
    if (this.onWrite) return this.onWrite(p, bytes);
    download(this.basename(p), bytes);
    return `downloaded ${this.basename(p)}`;
  }
  async list() {
    return [...this.files.keys()];
  }
}

export function download(name: string, bytes: Uint8Array, mime = 'application/octet-stream') {
  // the Android WebView ignores <a download>: ask where to save instead (see android.ts)
  const native = (window as any).ustapdfDesktop?.downloadFile as ((n: string, b: Uint8Array, m: string) => Promise<unknown>) | undefined;
  if (native) return void native(name, bytes, name.endsWith('.pdf') ? 'application/pdf' : mime).catch((e: Error) => console.warn(e));
  const blob = new Blob([bytes as BlobPart], { type: name.endsWith('.pdf') ? 'application/pdf' : mime });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

export const fonts: FontProvider = {
  // localStorage ustapdf.embedFonts=1: always embed fonts for new text (#5)
  alwaysEmbed: localStorage.getItem('ustapdf.embedFonts') === '1',
  unicode: (k, style) => fetchBytes(`${ASSET_BASE}fonts/${(style === 'serif' ? SERIF_FILES : style === 'mono' ? MONO_FILES : FONT_FILES)[k]}`),
  standard: (f) => fetchBytes(`${ASSET_BASE}pdfjs/standard_fonts/${f}`),
};

// text recognition takes 100 MB and more: its worker goes a minute after the last page, or when another language is asked for
/** one recogniser for each choice of languages: a page is read by several of them (core's ocrchoice.ts) */
interface Ocr { ready: Promise<any>; users: number }
const ocr = new Map<string, Ocr>();
const endOcr = (lang: string) => {
  const w = ocr.get(lang);
  if (!w || w.users) return;
  ocr.delete(lang);
  void w.ready.then((x) => x.terminate()).catch(() => {});
};
const ocrUsed = whenIdle(60_000, () => { for (const lang of [...ocr.keys()]) endOcr(lang); });

export const engine: Engine = createPdfjsEngine(pdfjs, {
  create(w, h) {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    return { canvas, context: canvas.getContext('2d', { willReadFrequently: true })! };
  },
  encode(canvas: HTMLCanvasElement, mime, quality) {
    return new Promise((resolve, reject) => canvas.toBlob(async (b) => (b && b.type === mime ? resolve(new Uint8Array(await b.arrayBuffer())) : reject(new Error(`this browser cannot write ${mime}`))), mime, quality));
  },
  // a canvas keeps its picture until the browser gets round to it, unless it is made empty
  free(canvas: HTMLCanvasElement) { canvas.width = canvas.height = 0; },
  async decode(bytes) {
    const bmp = await createImageBitmap(new Blob([bytes as BlobPart]));
    const canvas = document.createElement('canvas');
    canvas.width = bmp.width;
    canvas.height = bmp.height;
    const c = canvas.getContext('2d')!;
    c.drawImage(bmp, 0, 0);
    bmp.close();
    const data = c.getImageData(0, 0, canvas.width, canvas.height);
    canvas.width = canvas.height = 0;
    return data;
  },
}, {
  standardFontDataUrl: `${ASSET_BASE}pdfjs/standard_fonts/`,
  cMapUrl: `${ASSET_BASE}pdfjs/cmaps/`,
  wasmUrl: `${ASSET_BASE}pdfjs/wasm/`,
  iccUrl: `${ASSET_BASE}pdfjs/iccs/`,
  pageMs: PAGE_MS,
  async ocr(image, lang) {
    // tesseract.js is loaded only when the user runs OCR (it fetches its language data once; data, not code)
    let held = ocr.get(lang);
    if (!held) {
      const mod: any = await import('tesseract.js');
      const T = mod.default ?? mod;
      const spare = ocr.size >= 3 && [...ocr].find(([, x]) => !x.users);
      if (spare) endOcr(spare[0]);
      held = ocr.get(lang);
      if (!held) {
        // the worker and the core are the app's own files (public/ocr); 1 = the LSTM engine, the only core shipped
        const mine: Ocr = held = { users: 0, ready: T.createWorker(lang.split('+'), 1, { workerPath: `${ASSET_BASE}ocr/worker.min.js`, corePath: `${ASSET_BASE}ocr`, workerBlobURL: false }) };
        ocr.set(lang, mine);
        // no connection the first time: try again at the next page, not only after a restart
        mine.ready.catch(() => { if (ocr.get(lang) === mine) ocr.delete(lang); });
      }
    }
    held.users++;
    try {
    const w = await held.ready;
    const { data } = await w.recognize(new Blob([image as BlobPart]), {}, { blocks: true });
    const words: any[] = [];
    for (const b of data.blocks ?? []) for (const p of b.paragraphs ?? []) for (const l of p.lines ?? []) for (const wd of l.words ?? []) words.push({ text: wd.text, confidence: wd.confidence, bbox: wd.bbox });
    return words;
    } finally {
      held.users--;
      ocrUsed();
    }
  },
});

export const files = new BrowserFiles();
export const ws = new Workspace();
// opening reads the first pages for scans, so a long document is on screen at once; tasks.ts reads the rest
export const ctx: ToolContext = { ws, fonts, engine, files, origin: 'ui', scanAtOpen: 300 };
