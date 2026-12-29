import { promises as fsp, existsSync } from 'node:fs';
import { nodeHttp } from './nethttp.js';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { veraPdfValidator } from './verapdf.js';
import { inTempFolder, runProgram } from './leftovers.js';
import { windowsCertStore } from './certstore.js';
import { pkcs11CertStore } from './pkcs11.js';
import {
  createPdfjsEngine, Engine, FileHost, FontProvider, OcrWord, OfficeConverter, PdfToolError, textWorkflowStore, ToolContext, UnicodeFontKey, Workspace, WorkflowStore, whenIdle,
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

/**
 * pdf.js leaves some failures of its own unanswered when the cross-reference table of a file is damaged, and Node
 * ends a process for that. One bad file must not stop a server others are using: the failure is noted and the
 * call that met it reports its own error.
 */
export function surviveDamagedFiles() {
  process.on('unhandledRejection', (e: any) => console.error(`UstaPDF: ${String(e?.name ?? 'Error').slice(0, 60)}: ${String(e?.message ?? e).slice(0, 300)}`));
}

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

/** File names the system can run or load on its own. */
const RUNNABLE = /\.(exe|com|scr|pif|bat|cmd|ps1|psm1|psd1|vbs|vbe|js|jse|mjs|cjs|wsf|wsh|hta|msi|msp|dll|sys|cpl|lnk|url|reg|inf|jar|sh|bash|zsh|fish|command|py|pl|rb|php|desktop|service|plist|app|scf|appref-ms|application|gadget|chm)$/i;
/** Folders whose files run when the user logs in. */
const AUTOSTART = /[\\/](Start Menu[\\/]Programs[\\/]Startup|LaunchAgents|LaunchDaemons|autostart|systemd[\\/]user)[\\/]/i;

export function nodeFiles(o: FileHostOptions): FileHost & { root: string } {
  const root = path.resolve(o.root);
  const outside = (r: string) => { const rel = path.relative(root, r); return rel.startsWith('..') || path.isAbsolute(rel); };
  const resolve = (p: string) => {
    if (!p || p.includes('\0')) throw new PdfToolError('Empty path');
    // a network share or a device path makes Windows log in to another machine with the user's account
    if (/^[\\/]{2}/.test(p)) throw new PdfToolError(`Network and device paths are not opened: ${p}`, { next: 'copy the file to a local folder, or map the share to a drive letter' });
    // "~" alone or "~/…" is the home folder; a name that merely begins with "~" is a name
    let r = p === '~' || /^~[\\/]/.test(p) ? path.join(os.homedir(), p.slice(1)) : p;
    r = path.resolve(root, r);
    if (/^[\\/]{2}/.test(r)) throw new PdfToolError(`Network and device paths are not opened: ${p}`);
    if (o.sandbox && outside(r)) throw new PdfToolError(`Path "${p}" is outside the allowed folder ${root}`);
    return r;
  };
  /** With the sandbox on: the real place a path leads to (links and junctions followed) must be inside the folder too. */
  const confined = async (r: string, p: string) => {
    if (!o.sandbox) return;
    const realRoot = await fsp.realpath(root).catch(() => root);
    let cur = r;
    for (;;) {
      const real = await fsp.realpath(cur).catch(() => undefined);
      if (real) {
        const rel = path.relative(realRoot, path.join(real, path.relative(cur, r)));
        if (rel.startsWith('..') || path.isAbsolute(rel)) throw new PdfToolError(`Path "${p}" leads outside the allowed folder ${root}`);
        return;
      }
      const up = path.dirname(cur);
      if (up === cur) return;
      cur = up;
    }
  };
  /**
   * UstaPDF's own folder (keys, trusted certificates, the server the Claude extension runs) and installed program
   * packages are not for documents: a file planted there would be trusted or run, whatever its name ends in.
   */
  const notOwn = async (r: string, p: string) => {
    let cur = r, real = r;
    for (;;) {
      const at = await fsp.realpath(cur).catch(() => undefined);
      if (at) { real = path.join(at, path.relative(cur, r)); break; }
      const up = path.dirname(cur);
      if (up === cur) break;
      cur = up;
    }
    const own = [process.env.USTAPDF_CACHE, path.join(os.homedir(), '.ustapdf')].filter((d): d is string => !!d).map((d) => path.resolve(d));
    const folders = [...own, ...await Promise.all(own.map((d) => fsp.realpath(d).catch(() => d)))];
    // (Windows: names in either case, and without the dots and blanks at their end)
    const plain = (q: string) => path.resolve(q).split(/[\\/]/).map((x) => (/^\.+$/.test(x) ? x : x.replace(/[. ]+$/, ''))).join('/').toLowerCase();
    for (const q of [plain(r), plain(real)]) {
      if (folders.some((d) => q === plain(d) || q.startsWith(`${plain(d)}/`)) || q.split('/').includes('node_modules')) throw new PdfToolError(`UstaPDF's own files and program folders are not opened for documents: ${p}`, { next: 'choose a folder for documents' });
    }
  };
  return {
    root,
    resolve,
    basename: (p) => path.basename(p),
    async read(p) {
      const r = resolve(p);
      await confined(r, p);
      await notOwn(r, p);
      try {
        return new Uint8Array(await fsp.readFile(r));
      } catch (e: any) {
        if (e?.code === 'ENOENT') throw new PdfToolError(`File not found: ${r}`, { next: `relative paths start at the working folder ${root}; give an absolute path or check the name` });
        throw new PdfToolError(`Cannot read ${r}: ${e?.message ?? e}`);
      }
    },
    async write(p, bytes) {
      const r = resolve(p);
      await confined(r, p);
      await notOwn(r, p);
      // UstaPDF writes documents, pictures and data: never a program, a script or a settings file that the system runs
      // (Windows leaves out dots and blanks at the end of a name, and what follows a colon is a hidden part of the file)
      const name = path.basename(r).replace(/[. ]+$/, '');
      if (process.platform === 'win32' && name.includes(':')) throw new PdfToolError(`Not a file name: ${path.basename(r)}`);
      if (RUNNABLE.test(name) || name.startsWith('.') || AUTOSTART.test(r)) {
        throw new PdfToolError(`UstaPDF does not write this kind of file: ${name}`, { why: 'programs, scripts, shortcuts and hidden settings files can run on their own; a document must not be able to plant one', next: 'give a document, picture or data file name' });
      }
      await fsp.mkdir(path.dirname(r), { recursive: true });
      // atomic-ish write: a new temp file (never one that is already there) then rename, so a crash never leaves a half-written PDF
      const tmp = `${r}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      await fsp.writeFile(tmp, bytes, { flag: 'wx' });
      await fsp.rename(tmp, r).catch(async (e) => { await fsp.rm(tmp, { force: true }); throw e; });
      return r;
    },
    async list(dir, pattern) {
      const r = resolve(dir || '.');
      await confined(r, dir || '.');
      const entries = await fsp.readdir(r, { withFileTypes: true });
      return entries.filter((e) => e.isFile() && (!pattern || pattern.test(e.name))).map((e) => path.join(r, e.name));
    },
  };
}

/* ------------------------------------------------------------------ engine */

let tesseract: any;
/** a worker for each choice of languages; it takes 100 MB and more, so it goes a minute after its last page */
const workers = new Map<string, { ready: Promise<any>; users: number }>();
const endWorker = (lang: string) => {
  const w = workers.get(lang);
  if (!w || w.users) return;
  workers.delete(lang);
  void w.ready.then((x: any) => x.terminate()).catch(() => {});
};
const ocrUsed = whenIdle(60_000, () => { for (const lang of [...workers.keys()]) endWorker(lang); });

async function nodeOcr(image: Uint8Array, lang: string): Promise<OcrWord[]> {
  if (!tesseract) {
    try {
      tesseract = await import('tesseract.js');
    } catch {
      throw new PdfToolError('OCR needs the optional package "tesseract.js" (npm i tesseract.js)');
    }
  }
  const T = tesseract.default ?? tesseract;
  // the language names a download and a file: only language codes, a few of them, in one order
  if (!/^[a-z]{3}(_[a-z]{3,8})?(\+[a-z]{3}(_[a-z]{3,8})?){0,5}$/i.test(lang)) throw new PdfToolError(`Unknown OCR language "${lang}"`, { next: 'give language codes such as tur, eng or tur+eng' });
  lang = [...new Set(lang.toLowerCase().split('+'))].sort().join('+');
  let w = workers.get(lang);
  if (!w) {
    const spare = workers.size >= 4 && [...workers].find(([, x]) => !x.users);
    if (spare) endWorker(spare[0]);
    // USTAPDF_TESSDATA: language data shipped with the install (Docker image); else the cache
    const cachePath = process.env.USTAPDF_TESSDATA ?? path.join(process.env.USTAPDF_CACHE ?? path.join(os.homedir(), '.ustapdf'), 'tessdata');
    await fsp.mkdir(cachePath, { recursive: true });
    w = workers.get(lang) ?? { ready: T.createWorker(lang.split('+'), 1, { cachePath, logger: () => {} }), users: 0 };
    workers.set(lang, w);
  }
  w.users++;
  try {
    let worker: any;
    try { worker = await w.ready; } catch (e) { if (workers.get(lang) === w) workers.delete(lang); throw e; } // e.g. no connection the first time: tried again at the next page
    const { data } = await worker.recognize(Buffer.from(image), {}, { blocks: true, text: false });
    const words: OcrWord[] = [];
    const pushWord = (x: any) => words.push({ text: x.text, confidence: x.confidence, bbox: x.bbox });
    if (Array.isArray(data.words) && data.words.length) data.words.forEach(pushWord);
    else for (const b of data.blocks ?? []) for (const p of b.paragraphs ?? []) for (const l of p.lines ?? []) for (const x of l.words ?? []) pushWord(x);
    return words;
  } finally {
    w.users--;
    ocrUsed();
  }
}

export async function terminateOcr() {
  const all = [...workers.values()];
  workers.clear();
  // a worker still fetching its language data is not waited for
  await Promise.race([Promise.allSettled(all.map(async (w) => (await w.ready).terminate())), new Promise((r) => { setTimeout(r, 2000).unref(); })]);
}

/** The engine, loaded at its first use: many servers are started by an AI app and never asked for anything. */
export function lazyEngine(): Engine {
  let real: Engine | undefined, loading: Promise<Engine> | undefined;
  const load = () => (loading ??= nodeEngine().then((e) => (real = e), (e) => { loading = undefined; throw e; }));
  return {
    pageCount: async (...a) => (await load()).pageCount(...a),
    renderPage: async (...a) => (await load()).renderPage(...a),
    renderPixels: async (...a) => (await load()).renderPixels!(...a),
    encodePixels: async (...a) => (await load()).encodePixels!(...a),
    decodeImage: async (...a) => (await load()).decodeImage!(...a),
    pageText: async (...a) => (await load()).pageText(...a),
    // text is measured only after a page was read, so the engine is there by then
    get measureText() { return real?.measureText?.bind(real); },
    ocr: nodeOcr,
    release: () => real?.release?.(),
  };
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
      if (img.width * img.height > 200e6) throw new PdfToolError(`The picture is too large to open (${img.width} × ${img.height})`);
      const canvas = canvasMod.createCanvas(img.width, img.height);
      const c = canvas.getContext('2d');
      c.drawImage(img, 0, 0);
      return c.getImageData(0, 0, img.width, img.height);
    },
    free(canvas) { try { canvas.width = canvas.height = 1; } catch { /* freed later */ } },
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
/** File kinds handed to LibreOffice. */
const OFFICE_EXT = /\.(docx?|docm|dotx?|rtf|odt|ott|xlsx?|xlsm|xltx?|ods|ots|csv|pptx?|pptm|ppsx?|potx?|odp|otp|txt)$/i;
/** The environment for a helper program: what it needs to start, none of UstaPDF's settings, keys or PINs. */
export function plainEnv(): NodeJS.ProcessEnv {
  const keep = /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|COMMONPROGRAMFILES|LANG|LC_[A-Z]+|TZ|USER|USERNAME|LOGNAME|SHELL|XDG_[A-Z_]+|JAVA_HOME|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|OS)$/i;
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => keep.test(k)));
}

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
        return inTempFolder('office', async (dir) => {
          const safe = name.replace(/[^\w.-]+/g, '_').replace(/^\.+/, '') || 'document';
          if (!OFFICE_EXT.test(safe)) throw new PdfToolError(`LibreOffice is not used for this kind of file: ${safe}`);
          const input = path.join(dir, safe);
          await fsp.writeFile(input, bytes);
          const profile = pathToFileURL(path.join(dir, 'profile')).href;
          const r = await runProgram(soffice, ['--headless', '--norestore', '--nologo', '--nolockcheck', `-env:UserInstallation=${profile}`, '--convert-to', 'pdf', '--outdir', dir, input],
            { timeout: 180_000, cwd: dir, env: plainEnv() });
          if (r.code) throw new Error(r.stderr.trim() || `LibreOffice ended with code ${r.code}`);
          const out = path.join(dir, safe.replace(/\.[^.]+$/, '') + '.pdf');
          if (!existsSync(out)) throw new Error('LibreOffice produced no PDF');
          return new Uint8Array(await fsp.readFile(out));
        });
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

/** Two addresses of the same service (scheme, host, port and path), whatever login or query they carry. */
export function sameServer(a: string, b: string): boolean {
  try { const x = new URL(a), y = new URL(b); return x.protocol === y.protocol && x.host === y.host && x.pathname === y.pathname; } catch { return false; }
}

export interface NodeContextOptions extends Partial<FileHostOptions> { origin?: string; workflows?: WorkflowStore }

export async function createNodeContext(o: NodeContextOptions = {}): Promise<ToolContext> {
  const files = nodeFiles({ root: o.root ?? process.cwd(), sandbox: o.sandbox });
  return {
    ws: new Workspace(),
    fonts: nodeFonts(files),
    engine: lazyEngine(),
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
    // time-stamp servers and revocation data: no request to this machine or to link-local addresses, also after a redirect
    http: nodeHttp({ trusted: (u) => !!process.env.USTAPDF_TSA_URL && sameServer(u, process.env.USTAPDF_TSA_URL) }),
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
