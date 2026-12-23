/* Comments as objects on the page: click one with the Select tool to pick it, drag it to move it, drag a corner to resize it, Delete removes it. */
import { annotations } from '@ustapdf/core';
import { app, activeDoc } from './app';
import { ws } from './host';
import { lang, t } from './i18n';
import { hitAnnotation, keepsRatio, movable, resizable, resizeBox, type Box, type Corner } from './annot-hit';
import type { Comment } from './comment-list';
import { ask, h, menu, run, type MenuItem } from './ui';
import { eachView, fromView, pageAtPoint, toView, type PageView } from './viewer';

let cache: { key: string; list: Promise<Comment[]> } | undefined;
/** The annotations of the document in view (read once per version). */
export function commentsOf(): Promise<Comment[]> {
  const d = activeDoc();
  if (!d) return Promise.resolve([]);
  const key = `${d.id}:${d.version}`;
  if (cache?.key !== key) cache = { key, list: annotations.listAnnotations(d.bytes).then((l) => l as Comment[]).catch(() => []) };
  return cache.list;
}

export const STATES: [string, () => string][] = [['Accepted', () => t.stAccepted], ['Rejected', () => t.stRejected], ['Cancelled', () => t.stCancelled], ['Completed', () => t.stCompleted], ['None', () => t.stNone]];
export const stateName = (s: string) => STATES.find(([k]) => k === s)?.[1]() ?? s;

const at = (a: { page: number; index: number }) => ({ page: a.page, index: a.index });
export async function replyTo(a: Comment) {
  const text = await ask(t.cmReply, '', '', true);
  if (text?.trim()) await run('reply_to_annotation', { ...at(a), text: text.trim() }, { quiet: true });
}
export async function editText(a: Comment) {
  const text = await ask(t.cmEditText, '', a.contents ?? '', true);
  if (text !== null && text !== (a.contents ?? '')) await run('edit_annotation', { ...at(a), text }, { quiet: true });
}
export const removeComment = (a: Comment) => run('remove_annotations', { pages: String(a.page), indices: [a.index] }, { quiet: true });

/** What can be done with a comment: the same entries in the right-click menu on the page and in the comments list. */
export function commentActions(a: Comment): MenuItem[] {
  const link = a.type === 'Link';
  return [
    ...(link ? [] : [{ label: `${t.cmReply}…`, onClick: () => replyTo(a) }, { label: `${t.cmEditText}…`, hint: 'Enter', onClick: () => editText(a) }, { sep: true },
      ...STATES.map(([state, name]) => ({ label: `${t.cmStatus}: ${name()}`, onClick: () => run('reply_to_annotation', { ...at(a), state }, { quiet: true }) })), { sep: true },
      { label: t.cmRecolor, onClick: () => run('edit_annotation', { ...at(a), color: app.color }, { quiet: true }) }] as MenuItem[]),
    { label: t.del, hint: 'Delete', onClick: () => removeComment(a) },
  ];
}

let picked: { a: Comment; frame: HTMLElement; view: PageView } | undefined;
/** kept across the change the user just made, so that the object stays picked */
let want: { page: number; index: number; type: string } | undefined;

function drop() {
  picked?.frame.remove();
  picked = undefined;
}

function place(frame: HTMLElement, v: PageView, r: Box) {
  const b = toView(v, r);
  Object.assign(frame.style, { left: `${(b.x / v.w) * 100}%`, top: `${(b.y / v.h) * 100}%`, width: `${(b.width / v.w) * 100}%`, height: `${(b.height / v.h) * 100}%` });
}

function pick(a: Comment) {
  drop();
  let view: PageView | undefined;
  eachView((v) => { if (v.n === a.page) view = v; });
  if (!view || !view.el.isConnected) return;
  const v = view;
  const frame = h('div', { class: `annsel${movable(a.type) ? ' movable' : ''}`, title: [a.author, a.contents].filter(Boolean).join(': ') || undefined },
    ...(resizable(a.type) ? (['nw', 'ne', 'sw', 'se'] as Corner[]).map((c) => h('i', { class: `annh ${c}`, 'data-corner': c })) : []));
  place(frame, v, a.rect);
  v.el.append(frame);
  picked = { a, frame, view: v };
  want = { page: a.page, index: a.index, type: a.type };

  frame.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const corner = (e.target as HTMLElement).dataset.corner as Corner | undefined;
    if (!corner && !movable(a.type)) return;
    e.preventDefault();
    e.stopPropagation();
    frame.setPointerCapture(e.pointerId);
    const start = toView(v, a.rect), sx = e.clientX, sy = e.clientY;
    let next = start, moved = false;
    const move = (m: PointerEvent) => {
      const dx = (m.clientX - sx) / app.zoom, dy = (m.clientY - sy) / app.zoom;
      if (Math.hypot(m.clientX - sx, m.clientY - sy) > 3) moved = true;
      next = corner ? resizeBox(start, corner, dx, dy, keepsRatio(a.type) || m.shiftKey) : { ...start, x: start.x + dx, y: start.y + dy };
      // stays on the page
      if (!corner) next = { ...next, x: Math.min(Math.max(next.x, 0), Math.max(0, v.w - next.width)), y: Math.min(Math.max(next.y, 0), Math.max(0, v.h - next.height)) };
      place(frame, v, fromView(v, next));
    };
    const up = () => {
      frame.removeEventListener('pointermove', move);
      frame.removeEventListener('pointerup', up);
      frame.removeEventListener('pointercancel', up);
      if (!moved) return;
      const r = fromView(v, next), n = (x: number) => Math.round(x * 100) / 100;
      void run('edit_annotation', { ...at(a), x: n(r.x), y: n(r.y), ...(corner ? { width: n(r.width), height: n(r.height) } : {}) }, { quiet: true });
    };
    frame.addEventListener('pointermove', move);
    frame.addEventListener('pointerup', up);
    frame.addEventListener('pointercancel', up);
  });
  frame.addEventListener('dblclick', (e) => { e.preventDefault(); e.stopPropagation(); if (a.type !== 'Link') void editText(a); });
  frame.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); menu(e.clientX, e.clientY, commentActions(a)); });
}

/** The comment at a point of the window, picked; undefined when there is none there. */
export async function pickAt(cx: number, cy: number): Promise<Comment | undefined> {
  const p = pageAtPoint(cx, cy);
  if (!p) return undefined;
  const pt = fromView(p.view, { x: p.x, y: p.y, width: 0, height: 0 });
  const hit = hitAnnotation(await commentsOf(), p.view.n, pt.x, pt.y, 4 / app.zoom) as Comment | undefined;
  if (hit) pick(hit);
  return hit;
}

/** Show a comment as picked (from the comments list). */
export async function pickComment(page: number, index: number) {
  const a = (await commentsOf()).find((c) => c.page === page && c.index === index);
  if (a) pick(a);
}

export function mountAnnotSelect(viewer: HTMLElement) {
  viewer.addEventListener('click', (e) => {
    const el = e.target as HTMLElement;
    if (app.tool !== 'select' || e.button !== 0 || el.closest('.annsel')) return;
    // links, form fields and text being edited keep their own click; so does a selection of text just made
    if (el.closest('a, input, textarea, select, button, [contenteditable], .edit-text') || !document.getSelection()?.isCollapsed) return drop();
    const { clientX, clientY } = e;
    void pickAt(clientX, clientY).then((hit) => { if (!hit) { drop(); want = undefined; } });
  });
  document.addEventListener('pointerdown', () => { if (picked && (app.tool !== 'select' || !picked.frame.isConnected)) { drop(); want = undefined; } }, true);
  document.addEventListener('keydown', (e) => {
    if (!picked || !picked.frame.isConnected || e.ctrlKey || e.metaKey || e.altKey) return;
    const el = document.activeElement as HTMLElement | null;
    if (el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable) || document.querySelector('.modal, .popmenu')) return;
    const a = picked.a, step = e.shiftKey ? 10 : 1;
    const nudge: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    if (e.key === 'Delete' || e.key === 'Backspace') { want = undefined; void removeComment(a); }
    else if (e.key === 'Escape') { drop(); want = undefined; }
    else if (e.key === 'Enter' && a.type !== 'Link') void editText(a);
    else if (nudge[e.key] && movable(a.type)) {
      const b = toView(picked.view, a.rect), r = fromView(picked.view, { ...b, x: b.x + nudge[e.key][0], y: b.y + nudge[e.key][1] });
      void run('edit_annotation', { ...at(a), x: r.x, y: r.y }, { quiet: true });
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  // after a change the pages are drawn again: the same object is picked again
  let timers: any[] = [];
  ws.on(() => {
    timers.forEach(clearTimeout);
    if (!want) return drop();
    const again = async () => {
      const w = want;
      if (!w || app.tool !== 'select') return drop();
      const a = (await commentsOf()).find((c) => c.page === w.page && c.index === w.index && c.type === w.type);
      if (!a) { drop(); want = undefined; } else if (!picked?.frame.isConnected || picked.a !== a) pick(a);
    };
    timers = [80, 400, 1200].map((ms) => setTimeout(() => { void again(); }, ms));
  });
}

export const dateText = (iso?: string) => (iso ? new Date(iso).toLocaleString(lang, { dateStyle: 'short', timeStyle: 'short' }) : '');
