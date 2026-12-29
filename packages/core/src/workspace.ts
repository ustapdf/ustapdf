import { PDFDocument } from '@cantoo/pdf-lib';
import { PdfToolError, knownPageCount } from './util.js';
import { findRestrictions, restrictionsOf, type Restrictions } from './restrict.js';

export interface HistoryEntry { label: string; at: number; bytes: Uint8Array; pageCount: number }

export interface DocEntry {
  id: string;
  name: string;
  /** file path on disk, when known */
  path?: string;
  bytes: Uint8Array;
  pageCount: number;
  /** version counter, increases on every change */
  version: number;
  dirty: boolean;
  history: HistoryEntry[];
  future: HistoryEntry[];
  createdAt: number;
  updatedAt: number;
  /** undo steps the last change dropped to stay under Workspace.maxHistoryBytes */
  trimmedForSize?: number;
  /** it was opened with a password and is saved with it again (no password here: another program opened it) */
  protection?: { password?: string };
}

export type WorkspaceEvent =
  | { type: 'opened'; doc: DocEntry; origin?: string }
  | { type: 'changed'; doc: DocEntry; label: string; origin?: string }
  | { type: 'closed'; id: string; origin?: string }
  | { type: 'activated'; id: string; origin?: string }
  | { type: 'saved'; doc: DocEntry; path?: string; origin?: string };

export interface DocSummary { id: string; name: string; path?: string; pages: number; version: number; unsaved: boolean; active: boolean; canUndo: boolean; canRedo: boolean; sizeKB: number; /** a restricted PDF that has not been unlocked: what it allows */ restricted?: Restrictions }

async function countPages(bytes: Uint8Array): Promise<number> {
  // bytes written by ops/common save() carry their page count: no second full parse
  const known = knownPageCount(bytes);
  if (known !== undefined) return known;
  try {
    const d = await PDFDocument.load(bytes, { ...(await findRestrictions(bytes) ? { password: '' } : { ignoreEncryption: true }), updateMetadata: false, parseSpeed: 5000 });
    return d.getPageCount();
  } catch {
    return 0;
  }
}

function defaultUndoBytes(): number {
  const mb = Number((globalThis as any).process?.env?.USTAPDF_UNDO_MB);
  return (Number.isFinite(mb) && mb > 0 ? mb : 512) * 1024 * 1024;
}

/**
 * In-memory set of open documents with per-document undo/redo.
 * Shared by the MCP server, the editor UI and the in-app AI agent, and observable so that
 * a live bridge can keep several views in sync.
 */
export class Workspace {
  private docs = new Map<string, DocEntry>();
  private seq = 0;
  activeId?: string;
  maxHistory = 40;
  /**
   * Undo memory limit of all open documents together, in bytes (default 512 MB, or USTAPDF_UNDO_MB). Every
   * undo step is a full copy of the file, so on large files the oldest steps are dropped first, whichever
   * document they belong to; the most recent step of each document is always kept.
   */
  maxHistoryBytes = defaultUndoBytes();
  private listeners = new Set<(e: WorkspaceEvent) => void>();

  on(fn: (e: WorkspaceEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(e: WorkspaceEvent) {
    for (const fn of this.listeners) {
      try { fn(e); } catch { /* listener errors never break editing */ }
    }
  }

  list(): DocEntry[] {
    return [...this.docs.values()];
  }

  summary(d: DocEntry): DocSummary {
    return {
      id: d.id, name: d.name, path: d.path, pages: d.pageCount, version: d.version, unsaved: d.dirty,
      active: d.id === this.activeId, canUndo: d.history.length > 0, canRedo: d.future.length > 0,
      sizeKB: Math.round(d.bytes.byteLength / 102.4) / 10,
      ...(restrictionsOf(d.bytes) ? { restricted: restrictionsOf(d.bytes) } : {}),
    };
  }

  private uniqueName(name: string): string {
    const names = new Set(this.list().map((d) => d.name));
    if (!names.has(name)) return name;
    const m = /^(.*?)(\.pdf)?$/i.exec(name)!;
    for (let i = 2; ; i++) {
      const n = `${m[1]} (${i})${m[2] ?? ''}`;
      if (!names.has(n)) return n;
    }
  }

  /** `pageCount`: when the caller already parsed the file, so it is not parsed again. */
  async add(bytes: Uint8Array, name: string, o: { path?: string; activate?: boolean; dirty?: boolean; id?: string; origin?: string; pageCount?: number; protection?: { password?: string } } = {}): Promise<DocEntry> {
    const id = o.id ?? `d${++this.seq}`;
    const now = Date.now();
    await findRestrictions(bytes); // restrictionsOf() answers from now on
    const entry: DocEntry = {
      id, name: this.uniqueName(name.endsWith('.pdf') || name.endsWith('.PDF') ? name : `${name}.pdf`), path: o.path, bytes,
      pageCount: o.pageCount ?? await countPages(bytes), version: 1, dirty: o.dirty ?? !o.path, history: [], future: [], createdAt: now, updatedAt: now, ...(o.protection ? { protection: o.protection } : {}),
    };
    this.docs.set(id, entry);
    if (o.activate !== false || !this.activeId) this.activeId = id;
    this.emit({ type: 'opened', doc: entry, origin: o.origin });
    return entry;
  }

  /** Find by id, exact name, or case-insensitive name/prefix. Default: active document. */
  get(ref?: string): DocEntry {
    if (!ref) {
      if (this.activeId && this.docs.has(this.activeId)) return this.docs.get(this.activeId)!;
      const first = this.list()[0];
      if (!first) throw new PdfToolError('No document is open. Use open_pdf (or create_pdf) first.');
      return first;
    }
    const direct = this.docs.get(ref);
    if (direct) return direct;
    const low = ref.toLowerCase();
    const all = this.list();
    const match = all.find((d) => d.name === ref) ?? all.find((d) => d.name.toLowerCase() === low)
      ?? all.find((d) => d.path && d.path.replace(/\\/g, '/').toLowerCase().endsWith(low.replace(/\\/g, '/')))
      ?? all.find((d) => d.name.toLowerCase().startsWith(low));
    if (!match) throw new PdfToolError(`No open document "${ref}". Open: ${all.map((d) => `${d.name} [${d.id}]`).join(', ') || 'none'}`);
    return match;
  }

  activate(ref: string, origin?: string): DocEntry {
    const d = this.get(ref);
    this.activeId = d.id;
    this.emit({ type: 'activated', id: d.id, origin });
    return d;
  }

  /** Apply a change, recording an undo step. */
  async mutate(ref: string | undefined, label: string, fn: (bytes: Uint8Array) => Promise<Uint8Array>, origin?: string): Promise<DocEntry> {
    const d = this.get(ref);
    const next = await fn(d.bytes);
    if (next === d.bytes) return d; // nothing was there to change: no undo step, no unsaved mark
    return this.commit(d, next, label, origin);
  }

  async commit(d: DocEntry, next: Uint8Array, label: string, origin?: string, o: { /** the owner password was given: the protection is taken off */ unlock?: boolean } = {}): Promise<DocEntry> {
    const now = await findRestrictions(next), was = restrictionsOf(d.bytes);
    // A restricted document stays as restricted as it was, whatever changed it: a version without its
    // protection, or with another one, is never taken (only unlocking with the owner password takes it off).
    if (was && !o.unlock && JSON.stringify(now) !== JSON.stringify(was)) throw new PdfToolError(`"${d.name}" is restricted and this change would have taken its protection off; nothing was changed`, { code: 'restricted', next: 'unlock it with its owner password first (decrypt_pdf)' });
    d.history.push({ label, at: Date.now(), bytes: d.bytes, pageCount: d.pageCount });
    if (d.history.length > this.maxHistory) d.history.shift();
    d.future = [];
    this.trimHistory();
    d.bytes = next;
    d.pageCount = await countPages(next);
    d.version++;
    d.dirty = true;
    d.updatedAt = Date.now();
    this.emit({ type: 'changed', doc: d, label, origin });
    return d;
  }

  /** Bytes held by a document's undo and redo steps. */
  historyBytes(d: DocEntry): number {
    let n = 0;
    for (const h of d.history) n += h.bytes.byteLength;
    for (const f of d.future) n += f.bytes.byteLength;
    return n;
  }

  /** Drop the oldest undo steps while all documents together hold more than maxHistoryBytes (keeps the last one of each). */
  private trimHistory() {
    const docs = [...this.docs.values()];
    let total = 0;
    for (const d of docs) total += this.historyBytes(d);
    while (total > this.maxHistoryBytes) {
      let oldest: DocEntry | undefined;
      for (const d of docs) if (d.history.length > 1 && (!oldest || d.history[0].at < oldest.history[0].at)) oldest = d;
      if (!oldest) return;
      total -= oldest.history.shift()!.bytes.byteLength;
      oldest.trimmedForSize = (oldest.trimmedForSize ?? 0) + 1;
    }
  }

  undo(ref?: string, steps = 1, origin?: string): { doc: DocEntry; undone: string[] } {
    const d = this.get(ref);
    const undone: string[] = [];
    for (let i = 0; i < steps && d.history.length; i++) {
      const h = d.history.pop()!;
      d.future.push({ label: h.label, at: Date.now(), bytes: d.bytes, pageCount: d.pageCount });
      d.bytes = h.bytes;
      d.pageCount = h.pageCount;
      undone.push(h.label);
    }
    if (!undone.length) throw new PdfToolError('Nothing to undo', { why: 'the document has no earlier state in this session (history starts when it is opened)', next: 'if a saved file must be restored, open its <name>.bak.pdf backup' });
    d.version++;
    d.dirty = true;
    this.emit({ type: 'changed', doc: d, label: `undo: ${undone.join(', ')}`, origin });
    return { doc: d, undone };
  }

  redo(ref?: string, steps = 1, origin?: string): { doc: DocEntry; redone: string[] } {
    const d = this.get(ref);
    const redone: string[] = [];
    for (let i = 0; i < steps && d.future.length; i++) {
      const f = d.future.pop()!;
      d.history.push({ label: f.label, at: Date.now(), bytes: d.bytes, pageCount: d.pageCount });
      d.bytes = f.bytes;
      d.pageCount = f.pageCount;
      redone.push(f.label);
    }
    if (!redone.length) throw new PdfToolError('Nothing to redo');
    d.version++;
    d.dirty = true;
    this.emit({ type: 'changed', doc: d, label: `redo: ${redone.join(', ')}`, origin });
    return { doc: d, redone };
  }

  /** Restore a snapshot without recording history (used to roll back a failed pipeline). */
  async restore(d: DocEntry, snapshot: { bytes: Uint8Array; history: HistoryEntry[]; future: HistoryEntry[] }, origin?: string) {
    d.bytes = snapshot.bytes;
    d.history = snapshot.history;
    d.future = snapshot.future;
    d.pageCount = await countPages(d.bytes);
    d.version++;
    this.emit({ type: 'changed', doc: d, label: 'rollback', origin });
  }

  markSaved(d: DocEntry, path?: string, origin?: string) {
    if (path) d.path = path;
    d.dirty = false;
    this.emit({ type: 'saved', doc: d, path, origin });
  }

  rename(ref: string | undefined, name: string): DocEntry {
    const d = this.get(ref);
    d.name = this.uniqueName(name.toLowerCase().endsWith('.pdf') ? name : `${name}.pdf`);
    return d;
  }

  close(ref?: string, origin?: string): DocEntry {
    const d = this.get(ref);
    this.docs.delete(d.id);
    if (this.activeId === d.id) this.activeId = this.list().at(-1)?.id;
    this.emit({ type: 'closed', id: d.id, origin });
    return d;
  }
}
