/**
 * Rendering / text engine built on Mozilla pdf.js. The pdf.js module and a canvas host are
 * injected so the same code runs in the browser (DOM canvas) and in Node (@napi-rs/canvas).
 * All coordinates returned are visual points, top-left origin (see util.pageFrame).
 */
import { PAGE_MS, PageLimit, tooSlow } from './pagelimit.js';
import { texText } from './util.js';
export { PAGE_MS, PageLimit, tooSlow };
export interface Rect { x: number; y: number; width: number; height: number }

export interface RenderOptions {
  /** resolution; 72 = 1px per point. Default 110 */
  dpi?: number;
  format?: 'png' | 'jpeg';
  quality?: number;
  /** draw a labelled coordinate grid (in points) every N points; true = 50 */
  grid?: boolean | number;
  /** black boxes painted after rendering (visual points) */
  redact?: Rect[];
  /** highlight boxes painted semi-transparently (visual points), e.g. to show search hits */
  marks?: Rect[];
  /** render form fields / annotations (default true) */
  annotations?: boolean;
  /** limit longest side in pixels (default 2400) */
  maxPixels?: number;
  /** render only this area of the page (visual points) — zoom in on details */
  region?: Rect;
}

export interface RenderedPage {
  data: Uint8Array;
  mimeType: 'image/png' | 'image/jpeg';
  widthPx: number;
  heightPx: number;
  /** pixels per point */
  scale: number;
  pageWidth: number;
  pageHeight: number;
  /** area rendered, when a region was requested */
  region?: Rect;
}

export interface TextItem extends Rect { str: string; fontSize: number; /** 'sans-serif' | 'serif' | 'monospace' (pdf.js guess) */ fontFamily?: string; /** font resource name when known, e.g. ABCDEF+Arial-BoldMT */ fontName?: string; /** baseline y (horizontal text only) */ baseline?: number; /** rotated text: degrees clockwise as displayed, the start of its baseline and its length along the text */ angle?: number; origin?: { x: number; y: number }; length?: number }

/** Raw RGBA pixels of a rendered page (or region). */
export interface PagePixels { width: number; height: number; data: Uint8ClampedArray; scale: number; pageWidth: number; pageHeight: number; region: Rect }

/** A horizontal or vertical line drawn on the page (x1 <= x2, y1 <= y2; origin top-left). */
export interface Rule { x1: number; y1: number; x2: number; y2: number; /** the roof of a root sign: a slanted stroke leads up to it */ root?: boolean }

export interface PageText {
  /** the lines drawn on the page (only when asked for) */
  rules?: Rule[];
  page: number;
  width: number;
  height: number;
  text: string;
  items: TextItem[];
}

export interface OcrWord { text: string; confidence: number; bbox: { x0: number; y0: number; x1: number; y1: number } }

/** within: give up after this many milliseconds (a look not worth more); a page is given up after a minute anyway */
export interface Within { within?: number }

export interface Engine {
  pageCount(bytes: Uint8Array): Promise<number>;
  renderPage(bytes: Uint8Array, page: number, opts?: RenderOptions): Promise<RenderedPage>;
  /** Render to raw RGBA pixels (for comparisons and colour sampling) */
  renderPixels?(bytes: Uint8Array, page: number, opts?: { dpi?: number; region?: Rect; annotations?: boolean; maxPixels?: number; /** false: the page without its text */ text?: boolean } & Within): Promise<PagePixels>;
  /** Encode raw RGBA pixels as PNG/JPEG */
  encodePixels?(px: { width: number; height: number; data: Uint8ClampedArray }, mime?: 'image/png' | 'image/jpeg' | 'image/webp', quality?: number): Promise<Uint8Array>;
  /** Decode an image file the host understands (WEBP, GIF, AVIF…) to RGBA pixels */
  decodeImage?(bytes: Uint8Array): Promise<{ width: number; height: number; data: Uint8ClampedArray }>;
  /** fonts=true also resolves real font names (bold/italic detection), at the cost of parsing the page */
  pageText(bytes: Uint8Array, page: number, opts?: { fonts?: boolean; /** also the horizontal and vertical lines drawn on the page */ rules?: boolean } & Within): Promise<PageText>;
  /** Relative advance width of a string (any unit); used to locate characters inside a text run */
  measureText?(s: string): number;
  /** Optional OCR (tesseract.js) on an image; bbox in image pixels */
  ocr?(image: Uint8Array, lang: string): Promise<OcrWord[]>;
  /** Let go of the documents kept open for the next call (happens by itself a minute after the last one); those in use stay. */
  release?(): void;
}

export interface CanvasHost {
  create(width: number, height: number): { canvas: any; context: any };
  encode(canvas: any, mime: 'image/png' | 'image/jpeg' | 'image/webp', quality?: number): Promise<Uint8Array>;
  /** decode an image file to RGBA (optional: WEBP, GIF, AVIF in images_to_pdf) */
  decode?(bytes: Uint8Array): Promise<{ width: number; height: number; data: Uint8ClampedArray }>;
  /** the canvas is not needed any more */
  free?(canvas: any): void;
}

export interface PdfjsEngineOptions {
  standardFontDataUrl?: string;
  cMapUrl?: string;
  wasmUrl?: string;
  iccUrl?: string;
  /** extra getDocument params (e.g. { isEvalSupported: false }) */
  docParams?: Record<string, unknown>;
  ocr?: Engine['ocr'];
  /** how long an unused document stays open, ms (default a minute) */
  idleMs?: number;
  /** how long one page may take, ms. Only where pdf.js has a worker of its own that can be ended (browsers); a host without one limits the whole engine. */
  pageMs?: number;
}

/** A function to call at every use: `run` happens once nothing was used for `ms`. */
export function whenIdle(ms: number, run: () => void): () => void {
  let timer: any;
  return () => {
    clearTimeout(timer);
    timer = setTimeout(run, ms);
    timer?.unref?.(); // never keeps a program running
  };
}

/** What stays open for the next call: at most this many documents, and this many bytes of files. */
const KEEP_DOCS = 6, KEEP_BYTES = 256 * 1024 * 1024;

/**
 * A picture has at most 16 bits a component. pdf.js takes the file's word for it, and with "4294967295" it never
 * comes back; such a number is replaced by 8 in the copy pdf.js is given.
 */
export function saneDepths(b: Uint8Array): Uint8Array {
  const key = [...'BitsPerComponent'].map((c) => c.charCodeAt(0));
  for (let i = b.indexOf(key[0]); i >= 0; i = b.indexOf(key[0], i + 1)) {
    if (!key.every((c, k) => b[i + k] === c)) continue;
    let j = i + key.length;
    while (b[j] === 32 || b[j] === 10 || b[j] === 13 || b[j] === 9) j++;
    const from = j;
    while ((b[j] >= 48 && b[j] <= 57) || b[j] === 46) j++;
    if (j - from > 40 || +String.fromCharCode(...b.subarray(from, j)) > 16) { b.fill(32, from, j); b[from] = 56; }
  }
  return b;
}

/**
 * Drop the spaces pdf.js invents inside words. pdf.js adds a space wherever the gap between two
 * text runs is large compared with the font size; fonts used at a tiny size with large glyphs
 * (mainframe Type3 fonts at 0.24 pt with 20-unit glyphs) then get a space between almost every
 * letter. A space-only run is kept only when the gap it covers is a real share of the letters
 * next to it.
 */
export function dropFakeSpaces<T extends { str: string; width: number; transform: number[]; hasEOL?: boolean }>(items: T[]): T[] {
  const out: T[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.str && !it.str.trim() && !it.hasEOL && it.transform?.[1] === 0) {
      const prev = out[out.length - 1], next = items[i + 1];
      if (prev?.str?.trim() && next?.str?.trim() && Math.abs(prev.transform[5] - next.transform[5]) < 0.5) {
        const char = Math.min(prev.width / [...prev.str].length, next.width / [...next.str].length);
        const gap = next.transform[4] - (prev.transform[4] + prev.width);
        if (char > 0 && gap < char * 0.15) continue;
      }
    }
    out.push(it);
  }
  return out;
}

/** The same engine for a quick look: no page gets more than `ms`, and after the first that wanted more the others get a second; after five none is read. */
export function quickLook(e: Engine, ms: number): Engine & { gaveUp: number[] } {
  const look = Object.create(e) as Engine & { gaveUp: number[] }, late = look.gaveUp = [] as number[];
  const one = async <T>(page: number, work: (o: Within) => Promise<T>): Promise<T> => {
    const within = late.length ? Math.min(ms, 1000) : ms;
    if (late.includes(page) || late.length >= 5) throw tooSlow(page, within);
    try { return await work({ within }); } catch (x: any) { if (x?.code === 'slow') late.push(page); throw x; }
  };
  look.pageText = (b, n, o) => one(n, (w) => e.pageText(b, n, { ...o, ...w }));
  if (e.renderPixels) look.renderPixels = (b, n, o) => one(n, (w) => e.renderPixels!(b, n, { ...o, ...w }));
  return look;
}

export function createPdfjsEngine(pdfjs: any, host: CanvasHost, opts: PdfjsEngineOptions = {}): Engine {
  interface Held { task: any; users: number; worker?: any }
  const cache = new Map<Uint8Array, Held>(); // the one used last comes last
  const drop = (bytes: Uint8Array, held: Held) => {
    if (cache.get(bytes) === held) cache.delete(bytes);
    const end = () => held.worker?.destroy();
    Promise.resolve(held.task.destroy()).then(end, end);
  };
  const limit = opts.pageMs ? new PageLimit((b) => {
    const held = cache.get(b as Uint8Array);
    if (!held) return;
    cache.delete(b as Uint8Array);
    held.worker?.destroy(); // at once: it is too busy to hear that it should stop
    Promise.resolve(held.task.destroy()).catch(() => {});
  }, opts.pageMs) : undefined;
  /** Close what is not in use: everything, or only what is over the limits. */
  const release = (all = true) => {
    let n = cache.size, size = 0;
    for (const b of cache.keys()) size += b.byteLength;
    for (const [b, held] of [...cache]) {
      if (!all && n <= KEEP_DOCS && (size <= KEEP_BYTES || n === 1)) break;
      if (held.users) continue;
      n--; size -= b.byteLength;
      drop(b, held);
    }
  };
  const used = whenIdle(opts.idleMs ?? 60_000, () => release());

  /** Work with a document; it is not closed while the work goes on. */
  const withDoc = async <T>(bytes: Uint8Array, fn: (doc: any) => Promise<T>): Promise<T> => {
    let held = cache.get(bytes);
    if (held) cache.delete(bytes);
    else {
      const worker = limit ? new pdfjs.PDFWorker() : undefined;
      held = {
        users: 0,
        worker,
        task: pdfjs.getDocument({
          data: saneDepths(bytes.slice()), // pdf.js transfers (detaches) the buffer it is given
          standardFontDataUrl: opts.standardFontDataUrl,
          cMapUrl: opts.cMapUrl,
          cMapPacked: true,
          wasmUrl: opts.wasmUrl,
          iccUrl: opts.iccUrl,
          isEvalSupported: false,
          fontExtraProperties: true,
          useSystemFonts: false,
          maxImageSize: 400e6, // pixels: a picture that claims billions keeps pdf.js busy for ever (400 million are 1.6 GB unpacked)
          verbosity: 0,
          ...(worker ? { worker } : {}),
          ...opts.docParams,
        }),
      };
    }
    cache.set(bytes, held);
    held.users++;
    try {
      let doc: any;
      try { doc = await held.task.promise; } catch (e) { drop(bytes, held); throw e; } // a file that cannot be read leaves no worker behind
      return await fn(doc);
    } finally {
      held.users--;
      release(false);
      used();
    }
  };

  const limited = <T>(bytes: Uint8Array, n: number, work: () => Promise<T>, within?: number) => (limit ? limit.run(bytes, n, work, within) : work());
  const withPage = <T>(bytes: Uint8Array, n: number, fn: (page: any) => Promise<T>, within?: number): Promise<T> => limited(bytes, n, () => withDoc(bytes, async (doc) => {
    if (!Number.isInteger(n) || n < 1 || n > doc.numPages) throw new Error(`Page ${n} is out of range (document has ${doc.numPages} pages)`);
    const page = await doc.getPage(n);
    try { return await fn(page); } finally { page.cleanup(); }
  }), within);

  const { showText, showSpacedText, nextLineShowText, nextLineSetSpacingShowText } = pdfjs.OPS, shows = new Set<number>([showText, showSpacedText, nextLineShowText, nextLineSetSpacingShowText]);
  let measureCtx: any;
  return {
    ocr: opts.ocr,
    release: () => release(),

    measureText(s: string) {
      if (!measureCtx) {
        measureCtx = host.create(8, 8).context;
        measureCtx.font = '100px sans-serif';
      }
      return measureCtx.measureText(s).width;
    },

    async pageCount(bytes) {
      return limited(bytes, 0, () => withDoc(bytes, async (doc) => doc.numPages));
    },

    renderPage(bytes, n, o = {}) {
      return withPage(bytes, n, async (page) => {
      const base = page.getViewport({ scale: 1 });
      const reg = o.region
        ? (() => {
            const x = Math.max(0, o.region.x), y = Math.max(0, o.region.y);
            return { x, y, width: Math.min(base.width - x, o.region.width), height: Math.min(base.height - y, o.region.height) };
          })()
        : { x: 0, y: 0, width: base.width, height: base.height };
      if (reg.width <= 0 || reg.height <= 0) throw new Error('Region is outside the page');
      let scale = (o.dpi ?? 110) / 72;
      const maxPx = o.maxPixels ?? 2400;
      scale = Math.min(scale, maxPx / Math.max(reg.width, reg.height));
      const vp = page.getViewport({ scale, offsetX: -reg.x * scale, offsetY: -reg.y * scale });
      const w = Math.max(1, Math.round(reg.width * scale));
      const h = Math.max(1, Math.round(reg.height * scale));
      const ox = reg.x * scale, oy = reg.y * scale;
      const { canvas, context } = host.create(w, h);
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, w, h);
      await page.render({
        canvas,
        canvasContext: context,
        viewport: vp,
        annotationMode: o.annotations === false ? pdfjs.AnnotationMode.DISABLE : pdfjs.AnnotationMode.ENABLE,
      }).promise;
      if (o.marks?.length) {
        context.fillStyle = 'rgba(255, 200, 0, 0.35)';
        context.strokeStyle = 'rgba(230, 81, 0, 0.9)';
        context.lineWidth = Math.max(1, scale);
        for (const r of o.marks) {
          context.fillRect(r.x * scale - ox, r.y * scale - oy, r.width * scale, r.height * scale);
          context.strokeRect(r.x * scale - ox, r.y * scale - oy, r.width * scale, r.height * scale);
        }
      }
      if (o.redact?.length) {
        context.fillStyle = '#000000';
        for (const r of o.redact) context.fillRect(Math.floor(r.x * scale - ox), Math.floor(r.y * scale - oy), Math.ceil(r.width * scale) + 1, Math.ceil(r.height * scale) + 1);
      }
      if (o.grid) {
        const step = typeof o.grid === 'number' ? o.grid : 50;
        context.save();
        context.lineWidth = 1;
        context.font = `${Math.max(9, Math.round(8 * scale))}px sans-serif`;
        context.translate(-ox, -oy);
        const gw = w + ox, gh = h + oy;
        for (let x = step; x < base.width; x += step) {
          context.strokeStyle = x % (step * 2) === 0 ? 'rgba(0,120,255,0.45)' : 'rgba(0,120,255,0.2)';
          context.beginPath(); context.moveTo(x * scale + 0.5, oy); context.lineTo(x * scale + 0.5, gh); context.stroke();
          if (x % (step * 2) === 0) { context.fillStyle = 'rgba(0,80,200,0.9)'; context.fillText(String(x), x * scale + 2, oy + 10 * scale); }
        }
        for (let y = step; y < base.height; y += step) {
          context.strokeStyle = y % (step * 2) === 0 ? 'rgba(255,60,0,0.45)' : 'rgba(255,60,0,0.2)';
          context.beginPath(); context.moveTo(ox, y * scale + 0.5); context.lineTo(gw, y * scale + 0.5); context.stroke();
          if (y % (step * 2) === 0) { context.fillStyle = 'rgba(200,40,0,0.9)'; context.fillText(String(y), ox + 2, y * scale - 2); }
        }
        context.restore();
      }
      const mimeType = o.format === 'jpeg' ? 'image/jpeg' : 'image/png';
      const data = await host.encode(canvas, mimeType, o.quality ?? 0.85);
      host.free?.(canvas);
      return { data, mimeType, widthPx: w, heightPx: h, scale, pageWidth: base.width, pageHeight: base.height, region: o.region ? reg : undefined };
      });
    },

    renderPixels(bytes, n, o = {}) {
      return withPage(bytes, n, async (page) => {
      const base = page.getViewport({ scale: 1 });
      const reg = o.region
        ? { x: Math.max(0, o.region.x), y: Math.max(0, o.region.y), width: Math.min(base.width - Math.max(0, o.region.x), o.region.width), height: Math.min(base.height - Math.max(0, o.region.y), o.region.height) }
        : { x: 0, y: 0, width: base.width, height: base.height };
      if (reg.width <= 0 || reg.height <= 0) throw new Error('Region is outside the page');
      const scale = Math.min((o.dpi ?? 72) / 72, (o.maxPixels ?? 3000) / Math.max(reg.width, reg.height));
      const vp = page.getViewport({ scale, offsetX: -reg.x * scale, offsetY: -reg.y * scale });
      const w = Math.max(1, Math.round(reg.width * scale)), h = Math.max(1, Math.round(reg.height * scale));
      const { canvas, context } = host.create(w, h);
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, w, h);
      await page.render({ canvas, canvasContext: context, viewport: vp, annotationMode: o.annotations === false ? pdfjs.AnnotationMode.DISABLE : pdfjs.AnnotationMode.ENABLE, ...(o.text === false ? { operationsFilter: (i: number, list: { fnArray: ArrayLike<number> }) => !shows.has(list.fnArray[i]) } : {}) }).promise;
      const img = context.getImageData(0, 0, w, h);
      host.free?.(canvas);
      return { width: w, height: h, data: img.data as Uint8ClampedArray, scale, pageWidth: base.width, pageHeight: base.height, region: reg };
      }, o.within);
    },

    async encodePixels(px, mime = 'image/png', quality = 0.88) {
      const { canvas, context } = host.create(px.width, px.height);
      const img = context.createImageData(px.width, px.height);
      img.data.set(px.data);
      context.putImageData(img, 0, 0);
      const data = await host.encode(canvas, mime, quality);
      host.free?.(canvas);
      return data;
    },
    ...(host.decode ? { decodeImage: (b: Uint8Array) => host.decode!(b) } : {}),

    pageText(bytes, n, po = {}) {
      return withPage(bytes, n, async (page) => {
      const drawing = po.fonts || po.rules ? await page.getOperatorList().catch(() => undefined) : undefined;
      const vp = page.getViewport({ scale: 1 });
      const content = await page.getTextContent({ includeMarkedContent: false });
      const items: TextItem[] = [];
      let text = '';
      for (const it of dropFakeSpaces((content.items as any[]).filter((i) => typeof i.str === 'string'))) {
        const tx = pdfjs.Util.transform(vp.transform, it.transform);
        const fontHeight = Math.hypot(tx[2], tx[3]) || Math.abs(it.height) || 10;
        const angle = Math.atan2(tx[1], tx[0]);
        const ascent = content.styles?.[it.fontName]?.ascent || 0.8;
        const width = it.width * (vp.scale ?? 1);
        let rect: Rect;
        if (Math.abs(angle) < 0.01) rect = { x: tx[4], y: tx[5] - fontHeight * ascent, width, height: fontHeight };
        else {
          // bounding box of the rotated text run
          const c = Math.cos(angle), s = Math.sin(angle);
          const pts = [[0, 0], [width, 0], [0, -fontHeight], [width, -fontHeight]].map(([dx, dy]) => [tx[4] + dx * c - dy * s, tx[5] + dx * s + dy * c]);
          const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
          rect = { x: Math.min(...xs), y: Math.min(...ys), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
        }
        if (it.str) {
          let fontName: string | undefined;
          try { fontName = page.commonObjs.has(it.fontName) ? page.commonObjs.get(it.fontName)?.name : undefined; } catch { /* font not loaded */ }
          it.str = texText(fontName, it.str);
          // right-to-left text: pdf.js puts the vowel sign that ends a word behind the space that follows the word
          if (it.dir === 'rtl') it.str = it.str.replace(/(\p{L}\p{Mn}*)( +)(\p{Mn}+)/gu, '$1$3$2');
          items.push({ str: it.str, fontSize: Math.round(fontHeight * 10) / 10, fontFamily: content.styles?.[it.fontName]?.fontFamily, fontName, ...roundRect(rect), ...(Math.abs(angle) < 0.01 ? { baseline: Math.round(tx[5] * 10) / 10 } : { angle: Math.round((angle * 180 / Math.PI) * 100) / 100, origin: { x: Math.round(tx[4] * 10) / 10, y: Math.round(tx[5] * 10) / 10 }, length: Math.round(width * 10) / 10 }) });
        }
        text += it.str + (it.hasEOL ? '\n' : '');
      }
      return { page: n, width: vp.width, height: vp.height, text: text.replace(/[ \t]+\n/g, '\n').trim(), items, ...(po.rules && drawing ? { rules: drawnRules(pdfjs, drawing, vp.transform) } : {}) };
      }, po.within);
    },
  };
}

/**
 * The horizontal and vertical lines among the drawing operations of a page: stroked lines and the sides of
 * stroked boxes, and filled boxes so thin that they are lines (word processors draw borders that way).
 */
const MAX_RULES = 20000; // of a page; a page of more lines is a drawing
function drawnRules(pdfjs: any, list: { fnArray: ArrayLike<number>; argsArray: any[] }, page: number[]): Rule[] {
  const O = pdfjs.OPS, mul = pdfjs.Util.transform as (a: number[], b: number[]) => number[];
  const strokes = new Set([O.stroke, O.closeStroke, O.fillStroke, O.eoFillStroke, O.closeFillStroke, O.closeEOFillStroke]), fills = new Set([O.fill, O.eoFill, O.fillStroke, O.eoFillStroke, O.closeFillStroke, O.closeEOFillStroke]);
  const out: Rule[] = [], stack: number[][] = [];
  let m = page;
  const add = (ax: number, ay: number, bx: number, by: number, root = false) => {
    const w = Math.abs(bx - ax), h = Math.abs(by - ay);
    if (Math.max(w, h) < 2 || Math.min(w, h) > 0.3 || out.length >= MAX_RULES) return; // (one path may hold any number of lines)
    out.push({ x1: Math.min(ax, bx), y1: Math.min(ay, by), x2: Math.max(ax, bx), y2: Math.max(ay, by), ...(root ? { root } : {}) });
  };
  for (let i = 0; i < list.fnArray.length && out.length < MAX_RULES; i++) {
    const f = list.fnArray[i], a = list.argsArray[i];
    if (f === O.save) stack.push(m);
    else if (f === O.restore) m = stack.pop() ?? m;
    else if (f === O.transform) m = mul(m, a);
    else if (f === O.paintFormXObjectBegin) { stack.push(m); if (a?.[0]) m = mul(m, a[0]); }
    else if (f === O.paintFormXObjectEnd) m = stack.pop() ?? m;
    // older programs draw their lines as a picture of one point, stretched
    else if (f === O.paintSolidColorImageMask && Math.abs(m[1]) + Math.abs(m[2]) < 0.01) {
      const w = Math.abs(m[0]), h = Math.abs(m[3]), x = Math.min(m[4], m[4] + m[0]), y = Math.min(m[5], m[5] + m[3]);
      if (Math.min(w, h) <= 2.5 && Math.max(w, h) > Math.min(w, h) * 3) { if (w > h) add(x, y + h / 2, x + w, y + h / 2); else add(x + w / 2, y, x + w / 2, y + h); }
    }
    else if (f === O.constructPath) {
      const op = a?.[0], d = a?.[1]?.[0] as ArrayLike<number> | null | undefined;
      const stroke = strokes.has(op), fill = fills.has(op);
      if (!d || (!stroke && !fill)) continue;
      const at = (x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
      let pts: [number, number][] = [], curved = false;
      const flush = (closed: boolean) => {
        if (pts.length >= 2) {
          let x1 = Infinity, x2 = -Infinity, y1 = Infinity, y2 = -Infinity;
          for (const [x, y] of pts) { if (x < x1) x1 = x; if (x > x2) x2 = x; if (y < y1) y1 = y; if (y > y2) y2 = y; }
          const w = x2 - x1, h = y2 - y1;
          if (fill && !curved && Math.min(w, h) <= 2.5 && Math.max(w, h) > Math.min(w, h) * 3) { if (w > h) add(x1, (y1 + y2) / 2, x2, (y1 + y2) / 2); else add((x1 + x2) / 2, y1, (x1 + x2) / 2, y2); }
          else if (stroke && !curved) {
            // the last stroke straight, the ones before it slanted: a root sign with its roof
            const flat = pts.slice(1).map((q, k) => Math.min(Math.abs(q[0] - pts[k][0]), Math.abs(q[1] - pts[k][1])) <= 0.3), n = flat.length;
            const roof = closed || n < 2 || n > 4 ? -1 : flat[n - 1] && !flat.slice(0, -1).some(Boolean) ? n : flat[0] && !flat.slice(1).some(Boolean) ? 1 : -1;
            for (let k = 1; k < pts.length + (closed ? 1 : 0); k++) { const p = pts[k - 1], q = pts[k % pts.length]; add(p[0], p[1], q[0], q[1], k === roof); }
          }
        }
        pts = []; curved = false;
      };
      for (let k = 0; k < d.length;) {
        const o = d[k++];
        if (o === 0) { flush(false); pts.push(at(d[k], d[k + 1])); k += 2; }
        else if (o === 1) { pts.push(at(d[k], d[k + 1])); k += 2; }
        else if (o === 2) { curved = true; pts.push(at(d[k + 4], d[k + 5])); k += 6; }
        else if (o === 3) { curved = true; pts.push(at(d[k + 2], d[k + 3])); k += 4; }
        else if (o === 4) { const s = pts[0]; flush(true); if (s) pts = [s]; }
        else break;
      }
      flush(false);
    }
  }
  return out;
}

function roundRect(r: Rect): Rect {
  const q = (n: number) => Math.round(n * 10) / 10;
  return { x: q(r.x), y: q(r.y), width: q(r.width), height: q(r.height) };
}
