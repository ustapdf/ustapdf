/*
 * Activity log (#40): every tool call from the user, the built-in AI assistant or Claude over MCP,
 * with its result, and the page before and after the change.
 */
import { toolMap, type ToolResult } from '@ustapdf/core';
import { ctx, ws } from './host';
import { lang, t, toolTitle } from './i18n';
import { h, picture } from './ui';
import { app } from './app';

export type Who = 'user' | 'ai' | 'claude';

export interface ActivityEntry {
  at: number;
  who: Who;
  tool?: string;
  label: string;
  args?: Record<string, unknown>;
  ok: boolean;
  text?: string;
  docId?: string;
  docName?: string;
  page?: number;
  before?: Uint8Array;
  after?: Uint8Array;
}

const MAX = 200;
/** entries keep their before/after bytes only while they are among the newest ones, and up to this many bytes in all */
const KEEP_BYTES = 30, KEEP_SIZE = 128 * 1024 * 1024;
const entries: ActivityEntry[] = [];
const listeners = new Set<() => void>();

export const activity = {
  get entries(): readonly ActivityEntry[] { return entries; },
  onChange(fn: () => void) { listeners.add(fn); return () => listeners.delete(fn); },
  clear() { entries.length = 0; notify(); },
};

function notify() { listeners.forEach((fn) => fn()); }

function push(e: ActivityEntry) {
  entries.unshift(e);
  if (entries.length > MAX) entries.length = MAX;
  const held = new Set<Uint8Array>();
  let size = 0;
  entries.forEach((x, i) => {
    for (const b of [x.before, x.after]) if (b && !held.has(b)) { held.add(b); size += b.byteLength; }
    if (i >= KEEP_BYTES || (i > 0 && size > KEEP_SIZE)) { x.before = undefined; x.after = undefined; }
  });
  notify();
}

// a closed document is not kept in memory by its log
ws.on((e) => { if (e.type === 'closed') for (const x of entries) if (x.docId === e.id) { x.before = undefined; x.after = undefined; } });

/** Record a tool call made in this window (the user or the built-in AI). */
export async function logged(who: Who, name: string, args: Record<string, unknown>, call: () => Promise<ToolResult>): Promise<ToolResult> {
  const d = ws.activeId ? ws.list().find((x) => x.id === ws.activeId) : undefined;
  const before = d && { id: d.id, version: d.version, bytes: d.bytes };
  let r: ToolResult;
  try {
    r = await call();
  } catch (e: any) {
    push({ at: Date.now(), who, tool: name, label: toolTitle(name, toolMap.get(name)?.title ?? name), args, ok: false, text: e?.message ?? String(e), docId: d?.id, docName: d?.name });
    throw e;
  }
  const after = before && ws.list().find((x) => x.id === before.id);
  const changed = !!after && after.version !== before!.version;
  // a tool that made or opened another document is about that one
  const now = ws.activeId ? ws.list().find((x) => x.id === ws.activeId) : undefined;
  const subject = !changed && now && now.id !== d?.id ? now : d;
  push({
    at: Date.now(), who, tool: name, label: toolTitle(name, toolMap.get(name)?.title ?? name), args, ok: !r.isError, text: r.text,
    docId: subject?.id, docName: subject?.name, page: pageOf(args),
    before: changed ? before!.bytes : undefined, after: changed ? after!.bytes : undefined,
  });
  return r;
}

const pageOf = (args?: Record<string, unknown>) => {
  const p = args?.page ?? (typeof args?.pages === 'string' && /^\d+/.test(args.pages) ? Number(/^\d+/.exec(args.pages)![0]) : undefined);
  return typeof p === 'number' && p >= 1 ? p : undefined;
};

/** Changes that arrive from the MCP server (Claude or another client) through the live bridge. */
export function watchBridge() {
  // the documents the server already had arrive together when the bridge connects: not news
  let quietUntil = 0;
  ws.on((e) => {
    if (e.origin !== 'bridge') return;
    if (e.type === 'opened' && Date.now() < quietUntil) { quietUntil = Date.now() + 1500; return; }
    if (e.type === 'changed') {
      const prev = e.doc.history.at(-1)?.bytes;
      push({ at: Date.now(), who: 'claude', label: e.label, ok: true, docId: e.doc.id, docName: e.doc.name, before: prev, after: e.doc.bytes });
    } else if (e.type === 'opened' && !quietUntil) {
      quietUntil = Date.now() + 1500;
    } else if (e.type === 'opened') {
      push({ at: Date.now(), who: 'claude', label: lang === 'tr' ? 'Belge açıldı' : 'Document opened', ok: true, docId: e.doc.id, docName: e.doc.name });
    } else if (e.type === 'saved') {
      push({ at: Date.now(), who: 'claude', label: lang === 'tr' ? 'Kaydedildi' : 'Saved', ok: true, docId: e.doc.id, docName: e.doc.name, text: e.path });
    }
  });
}

/* ------------------------------------------------------------------ panel */

const WHO: Record<Who, string> = lang === 'tr'
  ? { user: 'Siz', ai: 'AI asistan', claude: 'Claude (MCP)' }
  : { user: 'You', ai: 'AI assistant', claude: 'Claude (MCP)' };

const L = lang === 'tr'
  ? { empty: 'Henüz işlem yok. Siz, AI asistan ya da Claude bir araç çalıştırdıkça burada görünür.', clear: 'Temizle', before: 'Önce', after: 'Sonra', goto: 'Sayfaya git', noPreview: 'Önizleme yok (eski kayıt ya da belge değişmedi).', failed: 'başarısız' }
  : { empty: 'Nothing yet. Tool calls by you, the AI assistant or Claude appear here.', clear: 'Clear', before: 'Before', after: 'After', goto: 'Go to page', noPreview: 'No preview (older entry, or the document did not change).', failed: 'failed' };

export function activityPanel(): HTMLElement {
  const list = h('div', { class: 'activity' });
  const open = new Set<ActivityEntry>();
  const render = () => {
    if (!entries.length) { list.replaceChildren(h('p', { class: 'muted' }, L.empty)); return; }
    list.replaceChildren(
      h('div', { class: 'row', style: { justifyContent: 'flex-end', marginBottom: '6px' } }, h('button', { onclick: () => activity.clear() }, L.clear)),
      ...entries.map((e) => entryEl(e, open, render)),
    );
  };
  activity.onChange(() => { if (list.isConnected) render(); });
  (list as any).reload = render;
  render();
  return list;
}

function entryEl(e: ActivityEntry, open: Set<ActivityEntry>, render: () => void): HTMLElement {
  const time = new Date(e.at).toLocaleTimeString(lang === 'tr' ? 'tr-TR' : undefined);
  const head = h('div', { class: 'act-head', style: { cursor: 'pointer', display: 'flex', gap: '6px', alignItems: 'baseline' }, onclick: () => { open.has(e) ? open.delete(e) : open.add(e); render(); } },
    h('span', { style: { color: e.ok ? 'var(--muted)' : '#c62828', fontVariantNumeric: 'tabular-nums' } }, time),
    h('strong', {}, e.label),
    h('span', { class: 'muted', style: { fontSize: '12px' } }, `${WHO[e.who]}${e.docName ? ` · ${e.docName}` : ''}${e.ok ? '' : ` · ${L.failed}`}`));
  const box = h('div', { style: { padding: '6px 0 10px', borderBottom: '1px solid var(--line, #ddd)' } }, head);
  if (open.has(e)) {
    if (e.text) box.append(h('pre', { style: { whiteSpace: 'pre-wrap', fontSize: '12px', margin: '6px 0' } }, e.text));
    const args = e.args && Object.entries(e.args).filter(([k, v]) => k !== 'base64' && !/password/i.test(k) && v !== undefined);
    if (args?.length) box.append(h('div', { class: 'muted', style: { fontSize: '12px' } }, args.map(([k, v]) => `${k}: ${short(v)}`).join(' · ')));
    if (e.before && e.after) {
      const page = e.page ?? 1;
      const imgs = h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px', marginTop: '6px' } });
      box.append(imgs);
      void Promise.all([thumb(e.before, page, L.before), thumb(e.after, page, L.after)]).then((x) => imgs.replaceChildren(...x));
      if (e.docId === ws.activeId) box.append(h('button', { style: { marginTop: '6px' }, onclick: () => app.goto(page) }, `${L.goto} ${page}`));
    } else if (e.ok && e.tool) {
      box.append(h('div', { class: 'muted', style: { fontSize: '12px' } }, L.noPreview));
    }
  }
  return box;
}

const short = (v: unknown) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s.length > 80 ? `${s.slice(0, 77)}…` : s; };

async function thumb(bytes: Uint8Array, page: number, label: string): Promise<HTMLElement> {
  try {
    const r = await ctx.engine!.renderPage(bytes, page, { dpi: 40, format: 'png' });
    return h('figure', { style: { margin: '0' } }, picture(r, { style: { width: '100%', border: '1px solid #ccc' } }), h('figcaption', { class: 'muted', style: { fontSize: '11px' } }, `${label} · ${t.page} ${page}`));
  } catch {
    return h('div', { class: 'muted', style: { fontSize: '11px' } }, `${label}: –`);
  }
}
