/*
 * Watched folder for the command line: every PDF that lands in a folder (top level) is processed
 * once its size and modification time have settled, one at a time, then moved to processed/ or
 * failed/. Same rules as the desktop app's apps/editor/electron/watch.cjs — keep the two in step.
 */
import fs, { promises as fsp } from 'node:fs';
import path from 'node:path';

export interface WatchEvent { type: 'done' | 'failed' | 'error'; file?: string; moved?: string; output?: string; error?: string }
export interface WatchResult { ok: boolean; error?: string; output?: string }

/** Move a file into dir, renaming "a.pdf" to "a (2).pdf"… if the name is taken. */
export async function moveInto(file: string, dir: string): Promise<string> {
  await fsp.mkdir(dir, { recursive: true });
  const ext = path.extname(file);
  const stem = path.basename(file, ext);
  let target = path.join(dir, path.basename(file));
  for (let k = 2; await fsp.access(target).then(() => true, () => false); k++) target = path.join(dir, `${stem} (${k})${ext}`);
  await fsp.rename(file, target);
  return target;
}

/** Starts like a PDF but does not end like one yet. */
async function stillWriting(file: string, size: number): Promise<boolean> {
  let fh: fs.promises.FileHandle | undefined;
  try {
    fh = await fsp.open(file, 'r');
    const head = Buffer.alloc(5);
    await fh.read(head, 0, 5, 0);
    if (head.toString('latin1') !== '%PDF-') return false;
    const n = Math.min(size, 2048);
    const tail = Buffer.alloc(n);
    await fh.read(tail, 0, n, size - n);
    return !tail.toString('latin1').includes('%%EOF');
  } catch { return false; } finally { await fh?.close().catch(() => {}); }
}

export function createFolderWatcher(o: { folder: string; process: (file: string) => Promise<WatchResult>; onEvent?: (e: WatchEvent) => void; settleMs?: number; pollMs?: number }) {
  const dir = path.resolve(o.folder);
  const settleMs = o.settleMs ?? 1500;
  const onEvent = o.onEvent ?? (() => {});
  const seen = new Map<string, { size: number; mtime: number; since: number; first: number }>();
  const skip = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  let fsWatcher: fs.FSWatcher | undefined;
  let busy = false;
  let stopped = true;

  async function scan() {
    if (busy || stopped) return;
    busy = true;
    try {
      let entries: fs.Dirent[];
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e: any) { onEvent({ type: 'error', error: `Cannot read ${dir}: ${e.message}` }); return; }
      const now = Date.now();
      const present = new Set<string>();
      for (const d of entries) {
        if (!d.isFile() || !/\.pdf$/i.test(d.name) || d.name.startsWith('~$') || d.name.startsWith('.')) continue;
        const file = path.join(dir, d.name);
        if (skip.has(file)) continue;
        present.add(file);
        let st: fs.Stats;
        try { st = await fsp.stat(file); } catch { continue; }
        const prev = seen.get(file);
        if (!prev || prev.size !== st.size || prev.mtime !== st.mtimeMs) { seen.set(file, { size: st.size, mtime: st.mtimeMs, since: now, first: prev?.first ?? now }); continue; }
        if (now - prev.since < settleMs || st.size === 0) continue;
        // a PDF still being copied has no %%EOF at its end yet: wait up to a minute
        if (now - prev.first < 60_000 && await stillWriting(file, st.size)) continue;
        seen.delete(file);
        let res: WatchResult;
        try { res = await o.process(file); } catch (e: any) { res = { ok: false, error: e?.message ?? String(e) }; }
        try {
          const moved = await moveInto(file, path.join(dir, res.ok ? 'processed' : 'failed'));
          onEvent({ type: res.ok ? 'done' : 'failed', file, moved, ...res });
        } catch (e: any) {
          skip.add(file);
          onEvent({ type: 'failed', file, error: `${res.error ? `${res.error}; ` : ''}could not move the file: ${e.message}` });
        }
      }
      for (const f of [...seen.keys()]) if (!present.has(f)) seen.delete(f);
    } finally {
      busy = false;
    }
  }

  return {
    folder: dir,
    start() {
      if (!stopped) return;
      stopped = false;
      timer = setInterval(scan, o.pollMs ?? 2000);
      try { fsWatcher = fs.watch(dir, () => setTimeout(scan, settleMs + 100)); } catch { /* polling still works */ }
      void scan();
    },
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      fsWatcher?.close();
    },
    scan,
  };
}
