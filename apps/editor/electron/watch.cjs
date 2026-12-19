// Watched folders: every PDF that lands in a folder is handed to a processor once it has finished
// being written, then moved to "processed" or "failed" so it is never picked up twice.
// No Electron dependency, so it can be tested with plain Node.
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');

const DONE = 'processed';
const FAILED = 'failed';

/** Move a file into dir, renaming "a.pdf" to "a (2).pdf"… if the name is taken. */
async function moveInto(file, dir) {
  await fsp.mkdir(dir, { recursive: true });
  const ext = path.extname(file);
  const stem = path.basename(file, ext);
  let target = path.join(dir, path.basename(file));
  for (let k = 2; await fsp.access(target).then(() => true, () => false); k++) target = path.join(dir, `${stem} (${k})${ext}`);
  await fsp.rename(file, target);
  return target;
}

/**
 * Watch `folder` (top level only) for *.pdf files. A file is processed when its size and
 * modification time stayed the same for `settleMs` (so a copy in progress is not read half-way).
 * process(file) resolves to { ok, error? }; files are handled one at a time.
 */
/** Starts like a PDF but does not end like one yet. */
async function stillWriting(file, size) {
  let fh;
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

function createFolderWatcher({ folder, process, onEvent = () => {}, settleMs = 1500, pollMs = 2000 }) {
  const dir = path.resolve(folder);
  const seen = new Map(); // file -> { size, mtime, since }
  const skip = new Set(); // processed but could not be moved away: never again in this session
  let timer, fsWatcher, running = false, busy = false, stopped = false;

  async function scan() {
    if (busy || stopped) return;
    busy = true;
    try {
      let names;
      try { names = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { onEvent({ type: 'error', error: `Cannot read ${dir}: ${e.message}` }); return; }
      const now = Date.now();
      const present = new Set();
      for (const d of names) {
        if (!d.isFile() || !/\.pdf$/i.test(d.name) || d.name.startsWith('~$') || d.name.startsWith('.')) continue;
        const file = path.join(dir, d.name);
        if (skip.has(file)) continue;
        present.add(file);
        let st;
        try { st = await fsp.stat(file); } catch { continue; }
        const prev = seen.get(file);
        if (!prev || prev.size !== st.size || prev.mtime !== st.mtimeMs) { seen.set(file, { size: st.size, mtime: st.mtimeMs, since: now, first: prev?.first ?? now }); continue; }
        if (now - prev.since < settleMs || st.size === 0) continue;
        // a PDF still being copied (a slow network share pauses longer than settleMs) has no %%EOF
        // at its end yet: wait for it, up to a minute, before giving up and processing it anyway
        if (now - prev.first < 60_000 && await stillWriting(file, st.size)) continue;
        // settled: process it
        seen.delete(file);
        let res;
        try { res = await process(file); } catch (e) { res = { ok: false, error: e?.message ?? String(e) }; }
        if (stopped && !res) return;
        try {
          const moved = await moveInto(file, path.join(dir, res?.ok ? DONE : FAILED));
          onEvent({ type: res?.ok ? 'done' : 'failed', file, moved, ...res });
        } catch (e) {
          // the file could not be moved (locked?): do not process it again
          skip.add(file);
          onEvent({ type: 'failed', file, ok: false, error: `${res?.error ? `${res.error}; ` : ''}could not move the file: ${e.message}` });
        }
      }
      for (const f of [...seen.keys()]) if (!present.has(f)) seen.delete(f);
    } finally {
      busy = false;
    }
  }

  return {
    folder: dir,
    get running() { return running; },
    start() {
      if (running) return;
      running = true;
      stopped = false;
      timer = setInterval(scan, pollMs);
      try { fsWatcher = fs.watch(dir, () => setTimeout(scan, settleMs + 100)); } catch { /* polling still works */ }
      void scan();
    },
    stop() {
      running = false;
      stopped = true;
      clearInterval(timer);
      fsWatcher?.close();
    },
    scan,
  };
}

module.exports = { createFolderWatcher, moveInto };
