/*
 * Nothing is left behind: the programs UstaPDF starts (LibreOffice, Java) end with it or when they take too long,
 * with the programs those started in turn; their working folders, which hold a copy of the document, go too; and
 * memory that is not needed any more is given back to the system.
 */
import { execFile, execFileSync, type ChildProcess } from 'node:child_process';
import { promises as fsp, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';

const children = new Set<ChildProcess>();
const folders = new Set<string>();

/** End a program and everything it started (LibreOffice's soffice.exe only starts the real one). */
function killTree(c: ChildProcess, wait = false) {
  if (c.exitCode !== null || c.signalCode !== null || !c.pid) return;
  if (process.platform === 'win32') {
    const exe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), args = ['/PID', String(c.pid), '/T', '/F'];
    try { if (wait) execFileSync(exe, args, { stdio: 'ignore', timeout: 5000, windowsHide: true }); else execFile(exe, args, { windowsHide: true }, () => {}); return; } catch { /* below */ }
  }
  c.kill('SIGKILL');
}

export interface Ran { code: number; stdout: string; stderr: string }
/** Run a program to its end; it is ended when it takes longer than `timeout`, and when UstaPDF ends. */
export function runProgram(file: string, args: string[], o: { timeout: number; cwd?: string; env?: NodeJS.ProcessEnv }): Promise<Ran> {
  return new Promise((resolve, reject) => {
    let late = false;
    const c = execFile(file, args, { maxBuffer: 256 * 1024 * 1024, windowsHide: true, cwd: o.cwd, env: o.env }, (err: any, stdout, stderr) => {
      clearTimeout(timer);
      children.delete(c);
      if (late) reject(new Error(`${path.basename(file)} timed out`));
      else if (err && (typeof err.code === 'string' || err.signal)) reject(err);
      else resolve({ code: err ? Number(err.code) || 1 : 0, stdout: String(stdout), stderr: String(stderr) });
    });
    const timer = setTimeout(() => { late = true; killTree(c); }, o.timeout);
    children.add(c);
  });
}

/** A working folder of its own for `fn`, gone when it is done. */
export async function inTempFolder<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `ustapdf-${prefix}-`));
  folders.add(dir);
  try { return await fn(dir); } finally {
    // a program that has just ended may hold its files a moment longer (Windows)
    void fsp.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }).then(() => folders.delete(dir), () => {});
  }
}

/** At the end of the program. */
export function endPrograms() {
  for (const c of children) killTree(c, true);
  for (const dir of folders) try { rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* swept at a later start */ }
}

/** Working folders of a UstaPDF that was ended by force: ours by name, and older than any work takes. */
export async function sweepTemp(dir = os.tmpdir(), now = Date.now(), age = 24 * 3600e3): Promise<string[]> {
  const gone: string[] = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory() || !/^ustapdf-(office|vera|verapdf|jre|p11|scan)-[A-Za-z0-9]{6}$/.test(e.name)) continue;
    const p = path.join(dir, e.name);
    const s = await fsp.lstat(p).catch(() => undefined);
    if (!s?.isDirectory() || now - s.mtimeMs < age) continue;
    // in a temporary folder shared by several users, only what is ours: another one could swap a folder for a link while it is emptied
    if (process.getuid && s.uid !== process.getuid()) continue;
    await fsp.rm(p, { recursive: true, force: true }).then(() => gone.push(e.name), () => {});
  }
  return gone;
}

/** Bridge keys of servers that were ended by force: nobody listens on their port any more. */
export async function sweepKeys(dir: string, own?: string): Promise<string[]> {
  const gone: string[] = [];
  for (const name of await fsp.readdir(dir).catch(() => [] as string[])) {
    const port = Number(/^bridge-(\d{1,5})\.key$/.exec(name)?.[1]);
    if (!port || port > 65535 || name === own) continue;
    const p = path.join(dir, name);
    const s = await fsp.stat(p).catch(() => undefined);
    if (!s || Date.now() - s.mtimeMs < 60_000) continue; // a server that is just starting
    const free = await new Promise<boolean>((resolve) => {
      const c = net.connect({ port, host: '127.0.0.1' });
      const end = (v: boolean) => { c.destroy(); resolve(v); };
      c.setTimeout(1500, () => end(false));
      c.once('connect', () => end(false)).once('error', (e: any) => end(e.code === 'ECONNREFUSED'));
    });
    if (free) await fsp.rm(p, { force: true }).then(() => gone.push(name), () => {});
  }
  return gone;
}

let collect: ((o?: unknown) => void) | undefined;
/** Give memory that holds nothing any more back to the system: V8 does not do it while a program is idle. */
export function giveBackMemory() {
  try {
    if (!collect) { v8.setFlagsFromString('--expose-gc'); collect = vm.runInNewContext('gc') as typeof collect; }
    collect!({ type: 'major', flavor: 'last-resort' });
  } catch { /* only a saving */ }
}
