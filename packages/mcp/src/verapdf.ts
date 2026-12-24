/**
 * veraPDF — the reference PDF/A and PDF/UA validator (PDF Association / Open Preservation Foundation,
 * MPL-2.0 / GPL-3.0). It is a Java program, so UstaPDF needs a Java runtime (17+) beside it.
 *
 * Where it comes from, in order:
 *   1. USTAPDF_VERAPDF (path to the veraPDF CLI jar) and USTAPDF_JAVA (path to java)
 *   2. a bundled copy: <USTAPDF_VENDOR_DIR or packages/mcp/vendor>/verapdf/cli.jar and …/jre
 *      (the desktop app ships both; `ustapdf-mcp --setup` creates them)
 *   3. the user cache ~/.ustapdf (installed automatically on first use)
 * The automatic install downloads the official veraPDF release from Maven Central (pinned version,
 * SHA-256 checked) and, only when no Java 17+ is installed, an Eclipse Temurin JRE from Adoptium
 * (checksum from the Adoptium API). Set USTAPDF_OFFLINE=1 to never download.
 */
import { promises as fsp, existsSync, createWriteStream } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { binary, validation, ValidationProfile, PdfValidator } from '@ustapdf/core';

export const VERAPDF_VERSION = '1.30.4';
const VERAPDF_URL = `https://repo1.maven.org/maven2/org/verapdf/apps/installer/${VERAPDF_VERSION}/installer-${VERAPDF_VERSION}-installer.zip`;
const VERAPDF_SHA256 = '3365a20890e042ec1b89553e9685b68e1707fcde3f3aa520a581a698f4a6980e';
const JAVA_FEATURE = 21;

type Log = (msg: string) => void;
interface Runtime { java: string; jar: string }

const exe = (n: string) => (process.platform === 'win32' ? `${n}.exe` : n);
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1'));

export function cacheDir(): string {
  return process.env.USTAPDF_CACHE ?? path.join(os.homedir(), '.ustapdf');
}

/** Folders that may hold a bundled verapdf/ and jre/ */
function vendorDirs(): string[] {
  return [process.env.USTAPDF_VENDOR_DIR, path.resolve(here, '../vendor'), cacheDir()].filter(Boolean) as string[];
}

function run(file: string, args: string[], o: { timeout?: number; cwd?: string } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: o.timeout ?? 300_000, maxBuffer: 256 * 1024 * 1024, windowsHide: true, cwd: o.cwd }, (err: any, stdout, stderr) => {
      if (err && (err.code === 'ENOENT' || err.killed || err.signal)) reject(err.killed || err.signal ? new Error(`${path.basename(file)} timed out`) : err);
      else resolve({ code: err ? Number(err.code) || 1 : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** Major Java version of an executable, or 0 when it is not runnable. */
async function javaVersion(java: string): Promise<number> {
  try {
    const r = await run(java, ['-version'], { timeout: 20_000 });
    const m = /version "(\d+)(?:\.(\d+))?/.exec(r.stderr + r.stdout);
    if (!m) return 0;
    return m[1] === '1' ? Number(m[2]) : Number(m[1]);
  } catch {
    return 0;
  }
}

async function findJavaIn(dir: string): Promise<string | undefined> {
  if (!existsSync(dir)) return undefined;
  for (const c of [path.join(dir, 'bin', exe('java')), path.join(dir, 'Contents', 'Home', 'bin', 'java')]) if (existsSync(c)) return c;
  // an extracted JRE archive: jre/<jdk-21.x-jre>/bin/java
  for (const e of await fsp.readdir(dir).catch(() => [] as string[])) {
    for (const c of [path.join(dir, e, 'bin', exe('java')), path.join(dir, e, 'Contents', 'Home', 'bin', 'java')]) if (existsSync(c)) return c;
  }
  return undefined;
}

async function locateJava(): Promise<string | undefined> {
  const cands: (string | undefined)[] = [process.env.USTAPDF_JAVA];
  for (const d of vendorDirs()) cands.push(await findJavaIn(path.join(d, 'jre')));
  if (process.env.JAVA_HOME) cands.push(path.join(process.env.JAVA_HOME, 'bin', exe('java')));
  for (const d of (process.env.PATH ?? '').split(path.delimiter)) if (d) cands.push(path.join(d, exe('java')));
  if (process.platform === 'win32') {
    for (const base of [process.env.ProgramFiles, 'C:\\Program Files'].filter(Boolean) as string[]) {
      for (const vendor of ['Eclipse Adoptium', 'Java', 'Microsoft', 'Zulu', 'Amazon Corretto', 'BellSoft']) {
        const root = path.join(base, vendor);
        for (const e of await fsp.readdir(root).catch(() => [] as string[])) cands.push(path.join(root, e, 'bin', 'java.exe'));
      }
    }
  }
  for (const c of cands) if (c && existsSync(c) && (await javaVersion(c)) >= 17) return c;
  return undefined;
}

function locateJar(): string | undefined {
  const cands = [process.env.USTAPDF_VERAPDF, ...vendorDirs().map((d) => path.join(d, 'verapdf', 'cli.jar'))];
  return cands.find((c) => c && existsSync(c));
}

/* ------------------------------------------------------------------ installation */

async function download(url: string, dest: string, log: Log): Promise<string> {
  const res = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'ustapdf' } });
  if (!res.ok || !res.body) throw new Error(`download failed (${res.status}) ${url}`);
  const total = Number(res.headers.get('content-length') ?? 0);
  log(`downloading ${path.basename(dest)}${total ? ` (${(total / 1048576).toFixed(0)} MB)` : ''}…`);
  const hash = crypto.createHash('sha256');
  const src = Readable.fromWeb(res.body as any);
  src.on('data', (c: Buffer) => hash.update(c));
  await pipeline(src, createWriteStream(dest));
  return hash.digest('hex');
}

async function extract(archive: string, dir: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true });
  if (archive.endsWith('.zip')) {
    // in-process: no dependence on which tar/unzip is on PATH (Git's GNU tar breaks on "C:\\")
    const files = binary.unzip(new Uint8Array(await fsp.readFile(archive)));
    const root = path.resolve(dir);
    for (const [name, data] of files) {
      const out = path.resolve(root, name);
      if (!out.startsWith(root + path.sep)) throw new Error(`unsafe path in archive: ${name}`);
      if (name.endsWith('/')) { await fsp.mkdir(out, { recursive: true }); continue; }
      await fsp.mkdir(path.dirname(out), { recursive: true });
      await fsp.writeFile(out, data, { mode: /\/bin\/|\.(sh|dylib|so)$/.test(name) ? 0o755 : 0o644 });
    }
    return;
  }
  // .tar.gz (macOS / Linux JREs): the system tar
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  const r = await run(tar, ['-xzf', archive, '-C', dir]);
  if (r.code) throw new Error(`tar failed: ${r.stderr}`);
}

function adoptiumOs(p: NodeJS.Platform | string): string {
  return p === 'win32' ? 'windows' : p === 'darwin' ? 'mac' : 'linux';
}
function adoptiumArch(a: string): string {
  return a === 'arm64' ? 'aarch64' : a === 'x64' ? 'x64' : a;
}

/** Download an Eclipse Temurin JRE into <dir>/jre (checksum verified). Returns the java path. */
export async function installJre(dir: string, log: Log, platform: string = process.platform, arch: string = process.arch): Promise<string> {
  const api = `https://api.adoptium.net/v3/assets/latest/${JAVA_FEATURE}/hotspot?architecture=${adoptiumArch(arch)}&image_type=jre&os=${adoptiumOs(platform)}&vendor=eclipse`;
  const res = await fetch(api, { headers: { 'user-agent': 'ustapdf' } });
  if (!res.ok) throw new Error(`Adoptium API: ${res.status}`);
  const list: any[] = await res.json();
  const pkg = list.find((x) => x.binary?.package?.link)?.binary.package;
  if (!pkg) throw new Error(`no Temurin JRE for ${platform}/${arch}`);
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ustapdf-jre-'));
  try {
    if (!/^https:\/\/(github\.com|objects\.githubusercontent\.com|api\.adoptium\.net)\//.test(String(pkg.link))) throw new Error('unexpected Java download address');
    if (!/^[0-9a-f]{64}$/i.test(String(pkg.checksum ?? ''))) throw new Error('the Java download has no checksum to verify it with');
    const file = path.join(tmp, path.basename(String(pkg.name)));
    const sum = await download(pkg.link, file, log);
    if (sum !== String(pkg.checksum).toLowerCase()) throw new Error('Java download is corrupt (checksum mismatch)');
    const target = path.join(dir, 'jre');
    await fsp.rm(target, { recursive: true, force: true });
    await extract(file, target);
    const java = await findJavaIn(target);
    if (platform === process.platform && (!java || (await javaVersion(java)) < 17)) throw new Error('the downloaded Java does not run');
    return java ?? target;
  } finally {
    fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/** Download the official veraPDF release and install its CLI as <dir>/verapdf/cli.jar. */
export async function installVeraPdf(dir: string, java: string, log: Log): Promise<string> {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ustapdf-verapdf-'));
  try {
    const zip = path.join(tmp, 'verapdf.zip');
    const sum = await download(VERAPDF_URL, zip, log);
    if (sum !== VERAPDF_SHA256) throw new Error('veraPDF download is corrupt (checksum mismatch)');
    await extract(zip, path.join(tmp, 'x'));
    const instDir = path.join(tmp, 'x', `verapdf-greenfield-${VERAPDF_VERSION}`);
    const installer = (await fsp.readdir(instDir)).find((f) => /izpack-installer.*\.jar$/.test(f));
    if (!installer) throw new Error('veraPDF installer not found in the archive');
    const target = path.join(tmp, 'app').replace(/\\/g, '/');
    const auto = path.join(tmp, 'auto.xml');
    await fsp.writeFile(auto, `<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<AutomatedInstallation langpack="eng">
  <com.izforge.izpack.panels.htmlhello.HTMLHelloPanel id="welcome"/>
  <com.izforge.izpack.panels.target.TargetPanel id="install_dir"><installpath>${target}</installpath></com.izforge.izpack.panels.target.TargetPanel>
  <com.izforge.izpack.panels.packs.PacksPanel id="sdk_pack_select">
    <pack index="0" name="veraPDF GUI" selected="true"/>
    <pack index="1" name="veraPDF Batch files" selected="true"/>
    <pack index="2" name="veraPDF Validation model" selected="false"/>
    <pack index="3" name="veraPDF Documentation" selected="false"/>
    <pack index="4" name="veraPDF Sample Plugins" selected="false"/>
  </com.izforge.izpack.panels.packs.PacksPanel>
  <com.izforge.izpack.panels.install.InstallPanel id="install"/>
  <com.izforge.izpack.panels.finish.FinishPanel id="finish"/>
</AutomatedInstallation>
`);
    log('installing veraPDF…');
    const r = await run(java, ['-Djava.awt.headless=true', '-jar', path.join(instDir, installer), auto], { timeout: 300_000, cwd: tmp });
    const cli = (await fsp.readdir(path.join(target, 'bin')).catch(() => [] as string[])).find((f) => /^cli-.*\.jar$/.test(f));
    if (!cli) throw new Error(`veraPDF installation failed: ${(r.stderr || r.stdout).slice(-400)}`);
    const out = path.join(dir, 'verapdf');
    await fsp.mkdir(out, { recursive: true });
    await fsp.copyFile(path.join(target, 'bin', cli), path.join(out, 'cli.jar'));
    await fsp.writeFile(path.join(out, 'VERSION'), `veraPDF ${VERAPDF_VERSION}\n${VERAPDF_URL}\nsha256 ${VERAPDF_SHA256}\n`);
    return path.join(out, 'cli.jar');
  } finally {
    fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

/* ------------------------------------------------------------------ validator */

export interface VeraPdfOptions {
  /** install veraPDF (and Java if needed) on first use; default true unless USTAPDF_OFFLINE=1 */
  autoInstall?: boolean;
  log?: Log;
}

export function veraPdfValidator(o: VeraPdfOptions = {}): PdfValidator & { locate(): Promise<Runtime | undefined>; ensure(): Promise<Runtime> } {
  const log = o.log ?? ((m: string) => process.stderr.write(`[ustapdf] ${m}\n`));
  const autoInstall = o.autoInstall ?? !/^(1|true)$/i.test(process.env.USTAPDF_OFFLINE ?? '');
  let found: Runtime | undefined;
  let installing: Promise<Runtime> | undefined;

  async function locate(): Promise<Runtime | undefined> {
    if (found && existsSync(found.java) && existsSync(found.jar)) return found;
    const jar = locateJar();
    const java = jar ? await locateJava() : undefined;
    found = jar && java ? { jar, java } : undefined;
    return found;
  }

  async function ensure(): Promise<Runtime> {
    const have = await locate();
    if (have) return have;
    if (!autoInstall) throw new Error('veraPDF is not installed (run "ustapdf-mcp --setup", or set USTAPDF_VERAPDF and USTAPDF_JAVA)');
    installing ??= (async () => {
      const dir = cacheDir();
      await fsp.mkdir(dir, { recursive: true });
      let java = await locateJava();
      if (!java) {
        log('Java 17+ not found: installing Eclipse Temurin JRE into ' + dir);
        java = await installJre(dir, log);
      }
      if (!locateJar()) await installVeraPdf(dir, java, log);
      const r = await locate();
      if (!r) throw new Error('veraPDF installation did not complete');
      log(`veraPDF ready (${r.jar})`);
      return r;
    })().finally(() => { installing = undefined; });
    return installing;
  }

  let queue: Promise<unknown> = Promise.resolve();

  return {
    locate,
    ensure,
    async available() { return !!(await locate()); },
    validate(bytes: Uint8Array, profile: ValidationProfile) {
      const job = async () => {
        const rt = await ensure();
        const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ustapdf-vera-'));
        try {
          const file = path.join(dir, 'document.pdf');
          await fsp.writeFile(file, bytes);
          const flavour = profile === 'auto' ? '0' : profile;
          const args = ['-Xss16m', '-Djava.awt.headless=true', '-Dfile.encoding=UTF-8', '-jar', rt.jar, '--format', 'json', '--maxfailuresdisplayed', '5', '--flavour', flavour];
          if (profile === 'auto') args.push('--defaultflavour', '2b');
          args.push(file);
          const r = await run(rt.java, args, { timeout: 600_000 });
          const start = r.stdout.indexOf('{');
          if (start < 0) throw new Error(`veraPDF failed: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ').slice(0, 400)}`);
          return validation.parseVeraPdfReport(r.stdout.slice(start));
        } finally {
          fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
        }
      };
      // one JVM at a time keeps memory bounded
      const p = queue.then(job, job);
      queue = p.catch(() => {});
      return p;
    },
  };
}
