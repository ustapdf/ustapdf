/*
 * Unsaved work survives a crash: documents with unsaved changes are copied to the browser's own
 * storage on this computer every few seconds, and offered again at the next start if the program
 * did not close properly. Also: reopening the files of the last session (a preference, desktop).
 */
import { document as docOps } from '@ustapdf/core';
import { desktop } from './app';
import { ws } from './host';
import { t } from './i18n';
import { recoverable, type Unsaved } from './recent-list';
import { h, modal } from './ui';

const DB = 'ustapdf-recovery', STORE = 'docs', CLEAN = 'ustapdf.cleanExit', ALIVE = 'ustapdf.alive', SESSION = 'ustapdf.session';
const session = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' });
    r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error);
  });
}
async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const d = await db();
  try { return await new Promise<T>((resolve, reject) => { const r = fn(d.transaction(STORE, mode).objectStore(STORE)); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); }); } finally { d.close(); }
}
const alive = (): Record<string, number> => { try { return JSON.parse(localStorage.getItem(ALIVE) ?? '{}') ?? {}; } catch { return {}; } };

export interface RecoveryHooks { open(bytes: Uint8Array, name: string, path?: string, o?: { offers?: boolean; unsaved?: boolean }): Promise<unknown>; openPath(path: string): Promise<unknown> }

export function initRecovery(hooks: RecoveryHooks) {
  if (typeof indexedDB === 'undefined') return;
  const clean = localStorage.getItem(CLEAN) === '1';
  localStorage.removeItem(CLEAN);
  const kept = new Map<string, number>(); // document id → version already copied
  const key = (id: string) => `${session}:${id}`;
  const beat = () => { const now = Date.now(), a = alive(); for (const k of Object.keys(a)) if (now - a[k] > 120000) delete a[k]; a[session] = now; try { localStorage.setItem(ALIVE, JSON.stringify(a)); } catch { /* full */ } };
  const drop = (id: string) => { if (kept.delete(id)) void tx('readwrite', (s) => s.delete(key(id))).catch(() => {}); };
  const copy = () => {
    beat();
    for (const d of ws.list()) {
      if (!d.dirty) { drop(d.id); continue; }
      if (kept.get(d.id) === d.version) continue;
      kept.set(d.id, d.version);
      // a document opened with a password is kept under that password
      void docOps.savedBytes(d).then((x) => tx('readwrite', (s) => s.put({ id: key(d.id), session, name: d.name, path: d.path, at: Date.now(), bytes: x.bytes } satisfies Unsaved))).catch(() => { kept.delete(d.id); });
    }
  };
  ws.on((e) => { if (e.type === 'closed') drop(e.id); else if (e.type === 'saved') drop(e.doc.id); });
  setInterval(copy, 15000);
  beat();
  // closing the window properly (also after "do not save") is not a crash: nothing is offered next time
  window.addEventListener('pagehide', () => {
    try {
      localStorage.setItem(CLEAN, '1');
      const a = alive(); delete a[session]; localStorage.setItem(ALIVE, JSON.stringify(a));
      localStorage.setItem(SESSION, JSON.stringify(ws.list().map((d) => d.path).filter((p): p is string => !!p && !/^content:/.test(p))));
    } catch { /* full */ }
  });

  void (async () => {
    const all = (await tx<Unsaved[]>('readonly', (s) => s.getAll()).catch(() => [])) as Unsaved[];
    const offer = recoverable(all, { clean, alive: alive(), now: Date.now(), session });
    // what is not offered and belongs to no running window is of no use any more
    const running = alive(), now = Date.now();
    for (const e of all) if (!offer.includes(e) && e.session !== session && !(now - (running[e.session] ?? 0) < 45000)) void tx('readwrite', (s) => s.delete(e.id)).catch(() => {});
    const forget = () => { for (const e of offer) void tx('readwrite', (s) => s.delete(e.id)).catch(() => {}); };
    if (offer.length) {
      const when = (at: number) => new Date(at).toLocaleString();
      await modal(t.recoverTitle, h('div', { style: { maxWidth: '460px' } }, h('p', {}, t.recoverText), h('ul', {}, ...offer.map((e) => h('li', {}, `${e.name} (${when(e.at)})`)))), [
        { label: t.recoverDiscard, onClick: forget },
        { label: t.recoverOpen, primary: true, onClick: async () => { for (const e of offer) await hooks.open(new Uint8Array(e.bytes), e.name, e.path, { offers: false, unsaved: true }); forget(); } },
      ]);
      return;
    }
    // the files of the last session, when the user asked for that
    if (!desktop?.readFile || localStorage.getItem('ustapdf.restore') !== '1' || ws.list().length) return;
    let paths: unknown; try { paths = JSON.parse(localStorage.getItem(SESSION) ?? '[]'); } catch { paths = []; }
    if (Array.isArray(paths)) for (const p of paths.slice(0, 12)) if (typeof p === 'string') await hooks.openPath(p).catch(() => {});
  })();
}
