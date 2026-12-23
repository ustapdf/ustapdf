import { promises as fsp, existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { veraPdfValidator } from './verapdf.js';
import { windowsCertStore } from './certstore.js';
import { pkcs11CertStore } from './pkcs11.js';
import {
  createPdfjsEngine, Engine, FileHost, FontProvider, OcrWord, OfficeConverter, PdfToolError, textWorkflowStore, ToolContext, UnicodeFontKey, Workspace, WorkflowStore,
} from '@ustapdf/core';

const require = createRequire(import.meta.url);

function pkgDir(name: string): string {
  const tries = [require];
  try { tries.push(createRequire(require.resolve('@ustapdf/core'))); } catch { /* ignore */ }
  for (const r of tries) {
    try { return path.dirname(r.resolve(`${name}/package.json`)); } catch { /* next */ }
  }
  throw new Error(`Cannot locate package ${name}`);
}

/* ------------------------------------------------------------------ fonts */

const FONT_FILES: Record<UnicodeFontKey, string> = {
  regular: '400Regular/NotoSans_400Regular.ttf',
  bold: '700Bold/NotoSans_700Bold.ttf',
  italic: '400Regular_Italic/NotoSans_400Regular_Italic.ttf',
  boldItalic: '700Bold_Italic/NotoSans_700Bold_Italic.ttf',
};

const SERIF_FILES: Record<UnicodeFontKey, string> = {
  regular: '400Regular/NotoSerif_400Regular.ttf',
  bold: '700Bold/NotoSerif_700Bold.ttf',
  italic: '400Regular_Italic/NotoSerif_400Regular_Italic.ttf',
  boldItalic: '700Bold_Italic/NotoSerif_700Bold_Italic.ttf',
};
// Noto Sans Mono has no italics: upright is used
const MONO_FILES: Record<UnicodeFontKey, string> = {
  regular: '400Regular/NotoSansMono_400Regular.ttf',
  bold: '700Bold/NotoSansMono_700Bold.ttf',
  italic: '400Regular/NotoSansMono_400Regular.ttf',
  boldItalic: '700Bold/NotoSansMono_700Bold.ttf',
};

export function nodeFonts(files?: FileHost): FontProvider {
  const dir = pkgDir('@expo-google-fonts/noto-sans');
  const cache = new Map<string, Promise<Uint8Array>>();
  const load = (p: string) => {
    if (!cache.has(p)) cache.set(p, fsp.readFile(p).then((b) => new Uint8Array(b)));
    return cache.get(p)!;
  };
  return {
    alwaysEmbed: /^(1|true|yes)$/i.test(process.env.USTAPDF_EMBED_FONTS ?? ''),
    unicode: (key, style) => {
      if (style === 'serif') return load(path.join(pkgDir('@expo-google-fonts/noto-serif'), SERIF_FILES[key]));
      if (style === 'mono') return load(path.join(pkgDir('@expo-google-fonts/noto-sans-mono'), MONO_FILES[key]));
      return load(path.join(dir, FONT_FILES[key]));
    },
    standard: (file) => {
      if (!/^[\w-]+\.(ttf|pfb)$/.test(file)) throw new PdfToolError(`Unknown standard font ${file}`);
      return load(path.join(pkgDir('pdfjs-dist'), 'standard_fonts', file));
    },
    file: async (p) => {
      if (files) return files.read(p);
      return load(p);
    },
  };
}

/* ------------------------------------------------------------------ files */

export interface FileHostOptions {
  /** working folder for relative paths */
  root: string;
  /** refuse paths outside root */
  sandbox?: boolean;
}

export function nodeFiles(o: FileHostOptions): FileHost & { root: string } {
  const root = path.resolve(o.root);
  const resolve = (p: string) => {
    if (!p) throw new PdfToolError('Empty path');
    let r = p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p;
    r = path.resolve(root, r);
    if (o.sandbox) {
      const rel = path.relative(root, r);
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw new PdfToolError(`Path "${p}" is outside the allowed folder ${root}`);
    }
    return r;
  };
  return {
    root,
    resolve,
    basename: (p) => path.basename(p),
    async read(p) {
      const r = resolve(p);
      try {
        return new Uint8Array(await fsp.readFile(r));
      } catch (e: any) {
        if (e?.code === 'ENOENT') throw new PdfToolError(`File not found: ${r}`, { next: `relative paths start at the working folder ${root}; give an absolute path or check the name` });
        throw new PdfToolError(`Cannot read ${r}: ${e?.message ?? e}`);
      }
    },
    async write(p, bytes) {
      const r = resolve(p);
      await fsp.mkdir(path.dirname(r), { recursive: true });
      // atomic-ish write: temp file then rename, so a crash never leaves a half-written PDF
      const tmp = `${r}.${process.pid}.tmp`;
      await fsp.writeFile(tmp, bytes);
      await fsp.rename(tmp, r);
      return r;
    },
    async list(dir, pattern) {
      const r = resolve(dir || '.');
      const entries = await fsp.readdir(r, { withFileTypes: true });
      return entries.filter((e) => e.isFile() && (!pattern || pattern.test(e.name))).map((e) => path.join(r, e.name));
    },
  };
}

/* ------------------------------------------------------------------ engine */

let tesseract: any;
const workers = new Map<string, Promise<any>>();

async function nodeOcr(image: Uint8Array, lang: string): Promise<OcrWord[]> {
  if (!tesseract) {
    try {
      tesseract = await import('tesseract.js');
    } catch {
      throw new PdfToolError('OCR needs the optional package "tesseract.js" (npm i tesseract.js)');
    }
  }
  const T = tesseract.default ?? tesseract;
  if (!workers.has(lang)) {
    // USTAPDF_TESSDATA: language data shipped with the install (Docker image); else the cache
    const cachePath = process.env.USTAPDF_TESSDATA ?? path.join(process.env.USTAPDF_CACHE ?? path.join(os.homedir(), '.ustapdf'), 'tessdata');
    await fsp.mkdir(cachePath, { recursive: true });
    workers.set(lang, T.createWorker(lang.split('+'), 1, { cachePath, logger: () => {} }));
  }
  const worker = await workers.get(lang)!;
  const { data } = await worker.recognize(Buffer.from(image), {}, { blocks: true, text: false });
  const words: OcrWord[] = [];
  const pushWord = (w: any) => words.push({ text: w.text, confidence: w.confidence, bbox: w.bbox });
  if (Array.isArray(data.words) && data.words.length) data.words.forEach(pushWord);
  else for (const b of data.blocks ?? []) for (const p of b.paragraphs ?? []) for (const l of p.lines ?? []) for (const w of l.words ?? []) pushWord(w);
  return words;
}

export async function terminateOcr() {
  for (const w of workers.values()) (await w).terminate?.();
  workers.clear();
}

export async function nodeEngine(): Promise<Engine> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const canvasMod: any = await import('@napi-rs/canvas');
  const dir = pkgDir('pdfjs-dist');
  const slash = (p: string) => p.split(path.sep).join('/') + '/';
  return createPdfjsEngine(pdfjs, {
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
      const canvas = canvasMod.createCanvas(img.width, img.height);
      const c = canvas.getContext('2d');
      c.drawImage(img, 0, 0);
      return c.getImageData(0, 0, img.width, img.height);
    },
  }, {
    standardFontDataUrl: slash(path.join(dir, 'standard_fonts')),
    cMapUrl: slash(path.join(dir, 'cmaps')),
    wasmUrl: slash(path.join(dir, 'wasm')),
    iccUrl: slash(path.join(dir, 'iccs')),
    ocr: nodeOcr,
  });
}

/* ------------------------------------------------------------------ LibreOffice */

function findSoffice(): string | undefined {
  const env = process.env.USTAPDF_SOFFICE;
  if (env && existsSync(env)) return env;
  const candidates = process.platform === 'win32'
    ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], 'C:\\Program Files', 'C:\\Program Files (x86)'].filter(Boolean).map((d) => path.join(d!, 'LibreOffice', 'program', 'soffice.exe'))
    : process.platform === 'darwin' ? ['/Applications/LibreOffice.app/Contents/MacOS/soffice']
      : ['/usr/bin/soffice', '/usr/bin/libreoffice', '/usr/local/bin/soffice', '/opt/libreoffice/program/soffice', '/snap/bin/libreoffice'];
  const found = candidates.find((c) => existsSync(c));
  if (found) return found;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    for (const n of process.platform === 'win32' ? ['soffice.exe'] : ['soffice', 'libreoffice']) if (dir && existsSync(path.join(dir, n))) return path.join(dir, n);
  }
  return undefined;
}

/** Office → PDF with a local LibreOffice (exact layout, charts, .doc/.odt/.rtf…). */
export function libreOfficeConverter(): OfficeConverter {
  let exe: string | undefined | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  const locate = () => (exe === null ? (exe = findSoffice()) : exe);
  return {
    async available() { return !!locate(); },
    convert(bytes, name) {
      const run = async () => {
        const soffice = locate();
        if (!soffice) throw new PdfToolError('LibreOffice is not installed (set USTAPDF_SOFFICE to soffice)');
        const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ustapdf-office-'));
        try {
          const safe = name.replace(/[^\w.-]+/g, '_').replace(/^\.+/, '') || 'document';
          const input = path.join(dir, safe);
          await fsp.writeFile(input, bytes);
          const profile = pathToFileURL(path.join(dir, 'profile')).href;
          await new Promise<void>((resolve, reject) => {
            execFile(soffice, ['--headless', '--norestore', '--nologo', '--nolockcheck', `-env:UserInstallation=${profile}`, '--convert-to', 'pdf', '--outdir', dir, input],
              { timeout: 180_000, windowsHide: true }, (err, _out, stderr) => (err ? reject(new Error(stderr?.trim() || err.message)) : resolve()));
          });
          const out = path.join(dir, safe.replace(/\.[^.]+$/, '') + '.pdf');
          if (!existsSync(out)) throw new Error('LibreOffice produced no PDF');
          return new Uint8Array(await fsp.readFile(out));
        } finally {
          fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
        }
      };
      // one conversion at a time: LibreOffice instances share state
      const p = queue.then(run, run);
      queue = p.catch(() => {});
      return p;
    },
  };
}

/** Saved workflows file, shared with the UstaPDF desktop app (Electron's appData/UstaPDF). */
export function workflowsPath(): string {
  if (process.env.USTAPDF_WORKFLOWS) return path.resolve(process.env.USTAPDF_WORKFLOWS);
  const base = process.platform === 'win32' ? process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
    : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support')
    : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'UstaPDF', 'workflows.json');
}

export function nodeWorkflows(file = workflowsPath()): WorkflowStore {
  return textWorkflowStore({
    async read() {
      try { return await fsp.readFile(file, 'utf8'); } catch (e: any) { if (e?.code === 'ENOENT') return null; throw e; }
    },
    async write(text) {
      await fsp.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await fsp.writeFile(tmp, text, 'utf8');
      await fsp.rename(tmp, file);
    },
  });
}

export interface NodeContextOptions extends Partial<FileHostOptions> { origin?: string; workflows?: WorkflowStore }

export async function createNodeContext(o: NodeContextOptions = {}): Promise<ToolContext> {
  const files = nodeFiles({ root: o.root ?? process.cwd(), sandbox: o.sandbox });
  return {
    ws: new Workspace(),
    fonts: nodeFonts(files),
    engine: await nodeEngine(),
    files,
    office: libreOfficeConverter(),
    validator: veraPdfValidator(),
    backups: !/^(0|false|no)$/i.test(process.env.USTAPDF_BACKUP ?? ''),
    // smart cards / Windows certificate store for sign_pdf (#9)
    // a card through its maker's PKCS#11 library when one is named (every system); otherwise the Windows certificate store
    certStore: /^(0|false|no)$/i.test(process.env.USTAPDF_CERTSTORE ?? '') ? undefined
      : process.env.USTAPDF_PKCS11_MODULE ? pkcs11CertStore({ module: process.env.USTAPDF_PKCS11_MODULE, tool: process.env.USTAPDF_PKCS11_TOOL, slot: process.env.USTAPDF_PKCS11_SLOT })
        : process.platform === 'win32' ? windowsCertStore() : undefined,
    // trusted roots for verify_signatures (#10): every .pem/.crt/.cer in the trust folder, and the
    // operating system's web roots with USTAPDF_TRUST_SYSTEM=1
    trustRoots: async () => {
      const dir = process.env.USTAPDF_TRUST_DIR ?? path.join(process.env.USTAPDF_CACHE ?? path.join(os.homedir(), '.ustapdf'), 'trust');
      const out: (Uint8Array | string)[] = [];
      for (const f of await fsp.readdir(dir).catch(() => [] as string[])) {
        if (/\.(pem|crt|cer|der)$/i.test(f)) out.push(new Uint8Array(await fsp.readFile(path.join(dir, f))));
      }
      if (/^(1|true)$/i.test(process.env.USTAPDF_TRUST_SYSTEM ?? '')) out.push(...(await import('node:tls')).rootCertificates);
      return out;
    },
    // what the AI client may read (#12)
    readScope: process.env.USTAPDF_READ_PAGES || process.env.USTAPDF_READ_IMAGES || process.env.USTAPDF_READ_MAX_PAGES ? {
      pages: process.env.USTAPDF_READ_PAGES || undefined,
      images: !/^(0|false|no)$/i.test(process.env.USTAPDF_READ_IMAGES ?? ''),
      maxPages: Number(process.env.USTAPDF_READ_MAX_PAGES) || undefined,
    } : undefined,
    tsa: process.env.USTAPDF_TSA_URL ? { url: process.env.USTAPDF_TSA_URL, username: process.env.USTAPDF_TSA_USER || undefined, password: process.env.USTAPDF_TSA_PASSWORD || undefined } : undefined,
    workflows: o.workflows ?? nodeWorkflows(),
    origin: o.origin ?? 'mcp',
  };
}

export function editorDistDir(): string | undefined {
  const candidates = [
    process.env.USTAPDF_EDITOR_DIR,
    path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '../editor'),
    path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '../../../apps/editor/dist'),
  ].filter(Boolean) as string[];
  return candidates.find((c) => existsSync(path.join(c, 'index.html')));
}

export { pathToFileURL };
