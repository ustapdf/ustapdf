/**
 * The page engine in Node. pdf.js has no worker there: reading or drawing a page holds up the thread it runs in, and
 * nothing can interrupt it. So it runs in a thread of its own (engine-thread.ts), which is ended when a page takes too
 * long or needs more memory than there is; the server goes on and only that page is refused.
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { type CanvasHost, createPdfjsEngine, type Engine, PAGE_MS, PageLimit, whenIdle } from '@ustapdf/core/engine';

const require = createRequire(import.meta.url);

export function pkgDir(name: string): string {
  const tries = [require];
  try { tries.push(createRequire(require.resolve('@ustapdf/core'))); } catch { /* ignore */ }
  for (const r of tries) {
    try { return path.dirname(r.resolve(`${name}/package.json`)); } catch { /* next */ }
  }
  throw new Error(`Cannot locate package ${name}`);
}

async function canvasHost(): Promise<CanvasHost> {
  const canvasMod: any = await import('@napi-rs/canvas');
  return {
    create(w, h) {
      const canvas = canvasMod.createCanvas(w, h);
      return { canvas, context: canvas.getContext('2d') };
    },
    async encode(canvas, mime, quality) {
      const q = Math.round((quality ?? 0.85) * 100);
      const buf = mime === 'image/jpeg' ? await canvas.encode('jpeg', q) : mime === 'image/webp' ? await canvas.encode('webp', q) : await canvas.encode('png');
      return new Uint8Array(buf);
    },
    async decode(bytes) {
      const img = new canvasMod.Image();
      img.src = Buffer.from(bytes);
      if (!img.width) throw new Error('This image format cannot be read here');
      if (img.width * img.height > 200e6) throw new Error(`The picture is too large to open (${img.width} × ${img.height})`);
      const canvas = canvasMod.createCanvas(img.width, img.height);
      const c = canvas.getContext('2d');
      c.drawImage(img, 0, 0);
      return c.getImageData(0, 0, img.width, img.height);
    },
    free(canvas) { try { canvas.width = canvas.height = 1; } catch { /* freed later */ } },
  };
}

/** The engine in the thread that calls it, without a time limit. */
export async function pageEngine(ocr?: Engine['ocr']): Promise<Engine> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const dir = pkgDir('pdfjs-dist');
  const slash = (p: string) => p.split(path.sep).join('/') + '/';
  return createPdfjsEngine(pdfjs, await canvasHost(), {
    standardFontDataUrl: slash(path.join(dir, 'standard_fonts')),
    cMapUrl: slash(path.join(dir, 'cmaps')),
    wasmUrl: slash(path.join(dir, 'wasm')),
    iccUrl: slash(path.join(dir, 'iccs')),
    ocr,
  });
}

/** What of an engine the thread does: everything that reads a document. */
export type Job = 'pageCount' | 'renderPage' | 'renderPixels' | 'pageText';
export interface Ask { id: number; job: Job; doc: number; /** only when the thread does not have the document */ bytes?: Uint8Array; args: unknown[] }
export interface Answer { id: number; value?: any; /** the thread has let go of the document: ask again with its bytes */ missing?: boolean; error?: { name: string; message: string; more: Record<string, unknown> } }

/** The engine with its pages read and drawn in a thread, started at the first use and ended a minute after the last. */
export function threadEngine(o: { ocr?: Engine['ocr']; pageMs?: number; idleMs?: number } = {}): Engine {
  interface Thread { worker: Worker; /** it has loaded what it needs (or ended: then the question fails) */ ready: Promise<void>; has: Set<number>; waiting: Map<number, { resolve(a: Answer): void; reject(e: Error): void }> }
  let thread: Thread | undefined, lastId = 0, lastDoc = 0;
  const names = new WeakMap<Uint8Array, number>();
  const end = (why?: Error) => {
    const t = thread;
    thread = undefined;
    if (!t) return;
    for (const w of t.waiting.values()) w.reject(why ?? new Error('The page engine was stopped'));
    t.waiting.clear();
    void t.worker.terminate().catch(() => {});
  };
  const idle = whenIdle(o.idleMs ?? 60_000, () => { if (!thread?.waiting.size) end(); });
  const start = (): Thread => {
    if (thread) return thread;
    const ts = import.meta.url.endsWith('.ts');
    // what it prints must not reach the output of this process: that is the connection to the client
    const worker = new Worker(new URL(ts ? './engine-thread.ts' : './engine-thread.js', import.meta.url), { stdout: true });
    let loaded!: () => void;
    const t: Thread = { worker, ready: new Promise((r) => { loaded = r; }), has: new Set(), waiting: new Map() };
    worker.stdout.resume();
    worker.ref();
    worker.on('message', (a: Answer) => {
      if (!a.id) { loaded(); if (!t.waiting.size) worker.unref(); return; }
      const w = t.waiting.get(a.id);
      t.waiting.delete(a.id);
      if (!t.waiting.size) worker.unref();
      w?.resolve(a);
    });
    const gone = (e: Error) => { loaded(); if (thread === t) end(e); };
    worker.on('error', (e: any) => gone(e?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? new Error('The page needs more memory than there is') : e));
    worker.on('exit', () => gone(new Error('The page engine stopped unexpectedly')));
    return (thread = t);
  };
  const ask = async (job: Job, bytes: Uint8Array, args: unknown[]): Promise<any> => {
    let doc = names.get(bytes);
    if (!doc) names.set(bytes, doc = ++lastDoc);
    for (let again = false; ; again = true) {
      const t = start(), id = ++lastId, send = again || !t.has.has(doc);
      const a = await new Promise<Answer>((resolve, reject) => {
        t.waiting.set(id, { resolve, reject });
        t.worker.ref();
        t.worker.postMessage({ id, job, doc, args, ...(send ? { bytes } : {}) } satisfies Ask);
        t.has.add(doc!);
      });
      if (a.missing && !again) continue;
      if (a.error) throw Object.assign(new Error(a.error.message), { name: a.error.name }, a.error.more);
      return a.value;
    }
  };
  const limit = new PageLimit(() => end(), o.pageMs ?? PAGE_MS, { ready: () => start().ready, together: true });
  const run = (job: Job, bytes: Uint8Array, page: number, ...args: any[]) => limit.run(bytes, page, () => ask(job, bytes, args), args[1]?.within).finally(idle);

  // pictures and the measuring of text need no document: they are done here
  let host: CanvasHost | undefined, loading: Promise<CanvasHost> | undefined, measure: any;
  const canvas = () => (loading ??= canvasHost().then((h) => (host = h), (e) => { loading = undefined; throw e; }));
  const plain = async () => createPdfjsEngine({ OPS: {} }, await canvas());
  return {
    pageCount: async (b) => { await canvas(); return run('pageCount', b, 0); },
    renderPage: (b, n, x) => run('renderPage', b, n, n, x),
    renderPixels: (b, n, x) => run('renderPixels', b, n, n, x),
    pageText: async (b, n, x) => { await canvas(); return run('pageText', b, n, n, x); },
    encodePixels: async (...a) => (await plain()).encodePixels!(...a),
    decodeImage: async (...a) => (await plain()).decodeImage!(...a),
    // text is measured only after a page was read, so the canvas is there by then
    get measureText() {
      if (!host) return undefined;
      if (!measure) { measure = host.create(8, 8).context; measure.font = '100px sans-serif'; }
      return (s: string) => measure.measureText(s).width;
    },
    ocr: o.ocr,
    release: () => { if (!thread?.waiting.size) end(); },
  };
}
