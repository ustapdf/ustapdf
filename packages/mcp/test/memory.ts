/* Nothing is left behind: documents, undo steps, programs, folders and servers go when they are not needed any more. */
import { spawn } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createPdfjsEngine, ocrchoice, type OcrWord, quickLook, fromBase64, toBase64, Workspace } from '@ustapdf/core';
import { PDFDocument } from '@cantoo/pdf-lib';
import { lazyEngine } from '../src/host.js';
import { endPrograms, inTempFolder, runProgram, sweepKeys, sweepTemp } from '../src/leftovers.js';

let failed = 0;
const check = (ok: unknown, what: string) => { console.log(`${ok ? 'PASS' : 'FAIL'} memory: ${what}`); if (!ok) failed++; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (fn: () => boolean, ms = 6000) => { for (let i = 0; i < ms / 100 && !fn(); i++) await sleep(100); return fn(); };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const out = await fs.mkdtemp(path.join(os.tmpdir(), 'ustapdf-memtest-'));

// ---- the documents pdf.js holds
{
  let open = 0, most = 0, hold: Promise<void> | undefined;
  const pdfjs = {
    OPS: {}, AnnotationMode: {},
    getDocument: ({ data }: { data: Uint8Array }) => {
      open++; most = Math.max(most, open);
      let gone = false;
      return { promise: data[0] === 9 ? Promise.reject(new Error('unreadable')) : (hold ?? Promise.resolve()).then(() => ({ get numPages() { if (gone) throw new Error('closed while in use'); return data[0]; } })), destroy: async () => { if (!gone) { gone = true; open--; } } };
    },
  };
  const e = createPdfjsEngine(pdfjs, {} as any, { idleMs: 300 });
  for (let i = 1; i <= 8; i++) await e.pageCount(new Uint8Array([i % 8]));
  check(open === 6 && most <= 7, `at most six documents stay open for the next call (${open})`);
  check(await until(() => open === 0, 2000), 'none is open a while after the last call');
  await e.pageCount(new Uint8Array([9])).catch(() => {});
  check(open === 0, 'a file that cannot be read leaves nothing open');
  let go!: () => void;
  hold = new Promise((r) => { go = r; });
  const n = e.pageCount(new Uint8Array([5]));
  e.release!();
  go();
  check(await n === 5, 'a document in use is not closed under the work');
  e.release!();
  check(open === 0, 'release closes the rest at once');
}

// ---- undo steps of all documents share one limit
{
  const ws = new Workspace();
  const pdf = await PDFDocument.create(); pdf.addPage();
  const plain = await pdf.save();
  const bytes = new Uint8Array(plain.length + 100_000).fill(32); bytes.set(plain);
  ws.maxHistoryBytes = bytes.length * 4;
  const a = await ws.add(bytes.slice(), 'a.pdf'), b = await ws.add(bytes.slice(), 'b.pdf');
  for (let i = 0; i < 4; i++) { await ws.commit(a, bytes.slice(), 'a'); await sleep(2); }
  for (let i = 0; i < 4; i++) { await ws.commit(b, bytes.slice(), 'b'); await sleep(2); }
  check(ws.historyBytes(a) + ws.historyBytes(b) <= ws.maxHistoryBytes && a.history.length === 1 && b.history.length === 3, `the oldest steps go first, whichever document they belong to (${a.history.length} + ${b.history.length})`);
}

// ---- programs and their folders
{
  const pidFile = path.join(out, 'pid.txt');
  const child = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
  // a program that starts the real one, as LibreOffice does
  const parent = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: 'inherit' }); setInterval(() => {}, 1000)`;
  const e = await runProgram(process.execPath, ['-e', process.platform === 'win32' ? parent : child], { timeout: 2500 }).then(() => undefined, (x) => x);
  const pid = Number(await fs.readFile(pidFile, 'utf8'));
  check(/timed out/.test(e?.message) && await until(() => !alive(pid)), 'a program that takes too long is ended, with the one it started');
  await fs.rm(pidFile);
  let dir = '';
  const work = inTempFolder('office', async (d) => { dir = d; await fs.writeFile(path.join(d, 'document.pdf'), 'x'); await runProgram(process.execPath, ['-e', child], { timeout: 60_000 }); }).catch(() => {});
  await until(() => existsSync(pidFile));
  const second = Number(await fs.readFile(pidFile, 'utf8'));
  endPrograms();
  check(await until(() => !alive(second)) && !existsSync(dir), 'at the end of UstaPDF the program and the copy of the document go');
  await work;
  const ok = await inTempFolder('vera', async (d) => { dir = d; return runProgram(process.execPath, ['-e', 'console.log(1); process.exit(3)'], { timeout: 20_000 }); });
  check(ok.code === 3 && ok.stdout.trim() === '1' && await until(() => !existsSync(dir)), 'a folder goes when its work is done');
}

// ---- what a UstaPDF ended by force left
{
  const t = path.join(out, 'temp');
  for (const n of ['ustapdf-vera-Ab12Cd', 'ustapdf-office-Zz99Yy', 'ustapdf-vera-notours', 'my-ustapdf-vera-Ab12Cd', 'ustapdf-letters-Ab12Cd']) { await fs.mkdir(path.join(t, n), { recursive: true }); await fs.writeFile(path.join(t, n, 'f'), 'x'); }
  check(!(await sweepTemp(t)).length, 'fresh folders may be in use and stay');
  const gone = (await sweepTemp(t, Date.now() + 48 * 3600e3)).sort();
  check(gone.join() === 'ustapdf-office-Zz99Yy,ustapdf-vera-Ab12Cd' && (await fs.readdir(t)).length === 3, 'old ones of ours go, everything else stays');
  const srv = net.createServer().listen(0, '127.0.0.1'); await new Promise((r) => srv.once('listening', r));
  const used = (srv.address() as net.AddressInfo).port;
  const other = net.createServer().listen(0, '127.0.0.1'); await new Promise((r) => other.once('listening', r));
  const free = (other.address() as net.AddressInfo).port; await new Promise((r) => other.close(r));
  const keys = path.join(out, 'keys'); await fs.mkdir(keys);
  const old = new Date(Date.now() - 3600e3);
  for (const n of [`bridge-${used}.key`, `bridge-${free}.key`, 'api-keys.json']) { await fs.writeFile(path.join(keys, n), 'k'); await fs.utimes(path.join(keys, n), old, old); }
  check((await sweepKeys(keys)).join() === `bridge-${free}.key` && (await fs.readdir(keys)).length === 2, 'the key of a server that is gone is removed, the key of a running one stays');
  srv.close();
}

// ---- bytes as text where there is no Buffer (the editor)
{
  const B = globalThis.Buffer, own = [(Uint8Array.prototype as any).toBase64, (Uint8Array as any).fromBase64];
  const big = new Uint8Array(20_000_001).map((_, i) => (i * 7 + (i >> 9)) & 255), want = B.from(big).toString('base64');
  let ok = true, ms = 0;
  try {
    (globalThis as any).Buffer = undefined;
    for (const native of [true, false]) {
      if (!native) { delete (Uint8Array.prototype as any).toBase64; delete (Uint8Array as any).fromBase64; }
      const t = Date.now();
      ok &&= toBase64(big) === want;
      ms = Math.max(ms, Date.now() - t);
      for (const n of [0, 1, 2, 3, 24575, 24576, 24577]) { const s = toBase64(big.subarray(5, 5 + n)), r = fromBase64(`data:x;base64,${s.slice(0, 40)}\n${s.slice(40)}`); ok &&= r.length === n && r.every((v, i) => v === big[5 + i]); }
    }
  } finally { globalThis.Buffer = B; if (own[0]) { (Uint8Array.prototype as any).toBase64 = own[0]; (Uint8Array as any).fromBase64 = own[1]; } }
  check(ok && ms < 15000, `20 MB are written as text quickly, and read back the same (${ms} ms)`);
}

// ---- the engine is loaded when it is needed
{
  const e = lazyEngine();
  const d = await PDFDocument.create(); d.addPage(); d.addPage();
  check(e.measureText === undefined && await e.pageCount(await d.save()) === 2 && e.measureText!('abc') > 0, 'the engine is loaded at its first use');
  e.release!();
}

// ---- a page that never ends is given up; the rest goes on
{
  const d = await PDFDocument.create();
  for (let i = 0; i < 3; i++) d.addPage([300, 300]).drawText(`Page ${i + 1}`, { x: 20, y: 200 });
  d.getPage(1).node.addContentStream(d.context.register(d.context.flateStream('q '.repeat(600_000))));
  const bytes = await d.save(), e = lazyEngine({ pageMs: 5000 });
  await e.pageText(bytes, 1);
  let held = 0, last = Date.now();
  const tick = setInterval(() => { held = Math.max(held, Date.now() - last); last = Date.now(); }, 20);
  const t = Date.now(), slow = await e.pageText(bytes, 2).catch((x) => x), took = Date.now() - t;
  check(slow?.code === 'slow' && /Page 2 takes too long/.test(slow.message) && took < 8000, `a page that never ends is given up (${took} ms)`);
  clearInterval(tick);
  check(held < 2000, `meanwhile the server answers others (${held} ms)`);
  const t2 = Date.now(), again = await e.renderPage(bytes, 2).catch((x) => x);
  check(again?.code === 'slow' && Date.now() - t2 < 1000, 'the next time it is refused at once');
  const [a, c] = await Promise.all([e.pageText(bytes, 1), e.pageText(bytes, 3)]); // (in a new thread, whose start is not counted)
  check(/Page 1/.test(a.text) && /Page 3/.test(c.text), 'the other pages are read');
  const px = await e.renderPixels!(bytes, 1, { dpi: 36 });
  check(px.data.length === px.width * px.height * 4 && px.data.some((v) => v < 100), 'pixels come back whole');
  const look = quickLook(e, 3000);
  await look.pageText(bytes.slice(), 2).catch(() => {});
  check(look.gaveUp.join() === '2', 'a quick look says which page it gave up');
  const gone = await e.pageText(new Uint8Array([1, 2, 3]), 1).catch((x) => x);
  check(gone instanceof Error && /PDF/i.test(gone.message), `an error keeps its words (${gone?.message})`);
  e.release!();
}

// ---- two languages: a word goes to the one that has its letters
{
  const words = (...l: [string, number][]): OcrWord[] => l.map(([text, confidence], i) => ({ text, confidence, bbox: { x0: i * 50, x1: i * 50 + 40, y0: 10, y1: 30 } }));
  const read = async (by: Record<string, OcrWord[]>) => { const asked: string[] = []; const r = await ocrchoice.readWords({ ocr: async (_: Uint8Array, l: string) => { asked.push(l); return by[l] ?? []; } } as any, new Uint8Array(), 'tur+eng'); return `${r.map((w) => w.text).join(' ')} (${asked.join()})`; };
  const a = await read({ 'tur+eng': words(['Kis', 93], ['ayında', 95], ['dağ', 95], ['ag.', 96], ['Igdir', 93]), tur: words(['Kış', 96], ['ayında', 95], ['dağ', 95], ['ağ.', 95], ['Iğdır', 92]) });
  check(a === 'Kış ayında dağ ağ. Iğdır (tur+eng,tur)', `Turkish words keep their letters beside English: ${a}`);
  const b = await read({ 'tur+eng': words(['the', 95], ['bag', 96], ['is', 95], ['with', 96], ['guarterly', 89], ['müdür', 93]), tur: words(['the', 80], ['bağ', 96], ['İs', 95], ['with', 70], ['guarterly', 89], ['müdür', 93]), eng: words(['the', 95], ['bag', 96], ['is', 95], ['with', 96], ['quarterly', 95], ['mudur', 50]) });
  check(b === 'the bag is with quarterly müdür (tur+eng,tur,eng)', `English words get no Turkish letters, and their q: ${b}`);
  const c = await read({ 'tur+eng': words(['plain', 95], ['words', 95]) });
  check(c === 'plain words (tur+eng)', `a page without such letters is read once: ${c}`);
}

// ---- a server ends with the program that started it
{
  const p = spawn(process.execPath, [path.resolve(import.meta.dirname, '../dist/cli.js'), '--stdio', '--no-bridge'], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, USTAPDF_CACHE: path.join(out, 'cache') } });
  let said = '';
  p.stdout.on('data', (x) => { said += x; });
  p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } })}\n`);
  await until(() => said.includes('\n'), 30_000);
  p.stdin.destroy();
  check(await until(() => p.exitCode !== null, 8000), 'the server ends when its client is gone');
  p.kill();
}
await fs.rm(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
console.log(failed ? `${failed} FAILED` : 'memory: ALL PASSED');
process.exit(failed ? 1 : 0);
