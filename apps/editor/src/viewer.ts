/* Page viewer: lazy pdf.js rendering, selectable text layer, and the direct-manipulation tools. */
import type { DocEntry, Rect } from '@ustapdf/core';
import { annotations, content, dropFakeSpaces, formdetect, forms, model3d as m3d, restrictionsOf, textedit, toBase64 } from '@ustapdf/core';
import { EventBus, LinkTarget, PDFLinkService } from 'pdfjs-dist/web/pdf_viewer.mjs';
import { ASSET_BASE, engine, pdfjs, ws } from './host';
import { cancelPolygon, drawShapes, polygonClick, stampDialog } from './markup-tools';
import { addRedactMark, cropDialog } from './page-extras';
import { areaClick, cancelMeasure, measureLine } from './measure';
import { boxNear, calloutBox, markShapes, type Box } from './page-hit';
import { editSteps, FONT_CHOICES, nextTri, type TextFormat } from './text-format';
import { app, activeDoc, drawing, gaveUp, getPdf, type Layout } from './app';
import { lang, t } from './i18n';
import { ask, busy, fileBytes, h, modal, pickFiles, run, toast } from './ui';
import { recentList } from './recent';
import { open3dViewer } from './viewer3d';
import { drawGuides, snapPoint } from './rulers';
import { editWarning, taskCards } from './tasks';

export interface PageView {
  n: number;
  el: HTMLDivElement;
  /** size in points as shown (with the view turned) */
  w: number;
  h: number;
  /** size in points before the view is turned: what the tools' coordinates refer to */
  bw: number;
  bh: number;
  proxy: any;
  key?: string;
  textLayer?: any;
  /** the drawing going on */
  task?: { cancel(): void };
  /** on the screen or close to it */
  near?: boolean;
}

let viewerEl: HTMLElement;
let pagesEl: HTMLElement;
let views: PageView[] = [];
let rows: HTMLElement[] = [];
let shown: { id: string; version: number; zoom: number; look: string } | undefined;
let io: IntersectionObserver | undefined;
let buildSeq = 0;
let pendingFocus: { page: number; id: string; value?: string; start?: number; end?: number } | undefined;

/* pdf.js's own link handling (as in Firefox's viewer): the annotation layer makes every link clickable, and the link
 * service resolves its target: named and explicit destinations (table of contents, cross references), page actions,
 * web and mail addresses. The service drives this viewer through the small adapter below. */
const linkService = new PDFLinkService({ eventBus: new EventBus(), externalLinkTarget: LinkTarget.BLANK });
linkService.setViewer({
  get currentPageNumber() { return app.page; },
  set currentPageNumber(n: number) { goto(n); },
  pagesRotation: 0,
  isInPresentationMode: false,
  optionalContentConfigPromise: null,
  pageLabelToPageNumber: () => null,
  nextPage: () => { if (app.page < views.length) goto(app.page + 1); },
  previousPage: () => { if (app.page > 1) goto(app.page - 1); },
  scrollPageIntoView: ({ pageNumber, destArray }: { pageNumber: number; destArray?: any[] }) => scrollToDest(pageNumber, destArray),
});

export function mountViewer(el: HTMLElement) {
  viewerEl = el;
  viewerEl.addEventListener('scroll', onScroll, { passive: true });
  viewerEl.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return wheelPage(e);
    e.preventDefault();
    setZoom(app.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
  }, { passive: false });
  pinchZoom(viewerEl);
  document.addEventListener('selectionchange', () => {
    clearTimeout(selTimer);
    selTimer = setTimeout(readSelection, 250);
  });
  // hand tool (or Space held, or the middle button): drag to scroll
  viewerEl.addEventListener('pointerdown', (e) => {
    const pan = e.button === 1 || (e.button === 0 && (app.tool === 'hand' || document.body.classList.contains('space-pan')));
    if (!pan || (e.target as HTMLElement).closest('textarea,input,.edit-text,.guide')) return;
    e.preventDefault();
    e.stopPropagation();
    const sx = e.clientX, sy = e.clientY, l0 = viewerEl.scrollLeft, t0 = viewerEl.scrollTop;
    viewerEl.setPointerCapture(e.pointerId);
    document.body.classList.add('panning');
    const move = (m: PointerEvent) => { viewerEl.scrollLeft = l0 - (m.clientX - sx); viewerEl.scrollTop = t0 - (m.clientY - sy); };
    const up = () => {
      document.body.classList.remove('panning');
      viewerEl.removeEventListener('pointermove', move);
      viewerEl.removeEventListener('pointerup', up);
      viewerEl.removeEventListener('pointercancel', up);
    };
    viewerEl.addEventListener('pointermove', move);
    viewerEl.addEventListener('pointerup', up);
    viewerEl.addEventListener('pointercancel', up);
  }, { capture: true });
  // a fitted page follows the size of the window (scroll bars coming and going do not count)
  let size = '', timer: any;
  new ResizeObserver(() => {
    const s = `${viewerEl.offsetWidth}x${viewerEl.offsetHeight}`;
    if (s === size) return;
    const was = size;
    size = s;
    clearTimeout(timer);
    if (was) timer = setTimeout(() => { if (app.fit && views.length && !narrowScreen()) applyFit(app.fit); }, 120);
  }).observe(viewerEl);
  app.goto = goto;
  app.refreshViewer = (force) => void build(force);
}

/** Two-finger pinch: scales the rendered pages while the fingers move, re-renders at the new zoom on release. */
function pinchZoom(el: HTMLElement) {
  const pts = new Map<number, { x: number; y: number }>();
  let d0 = 0, ratio = 1;
  const dist = () => { const [a, b] = [...pts.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
  const pagesEl = () => el.querySelector<HTMLElement>('.pages');
  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch') return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) { d0 = dist(); ratio = 1; }
  });
  el.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size !== 2 || !d0) return;
    ratio = Math.min(MAX_ZOOM / app.zoom, Math.max(MIN_ZOOM / app.zoom, dist() / d0));
    const p = pagesEl();
    if (p) { p.style.transformOrigin = 'top center'; p.style.transform = `scale(${ratio})`; }
  });
  const end = (e: PointerEvent) => {
    if (!pts.delete(e.pointerId) || pts.size !== 1 || !d0) return;
    d0 = 0;
    const p = pagesEl();
    if (p) p.style.transform = '';
    if (Math.abs(ratio - 1) > 0.03) setZoom(app.zoom * ratio);
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

const MIN_ZOOM = 0.2, MAX_ZOOM = 16 / 3; // 15% … 400%

function storeZoom(z: number) {
  app.zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.floor(z * 1e4) / 1e4));
  localStorage.setItem('ustapdf.zoom', String(app.zoom));
}

function storeFit(fit: 'width' | 'page' | undefined) {
  app.fit = fit;
  localStorage.setItem('ustapdf.fit', fit ?? '');
}

export function setZoom(z: number) {
  storeFit(undefined);
  storeZoom(z);
  void build(true);
}

/* ------------------------------------------------------------------ layout, fit, turned view */

const paged = () => app.layout === 'single' || app.layout === 'two';
const perRow = () => (app.layout === 'two' || app.layout === 'twoContinuous' ? 2 : 1);
const rowOf = (page: number) => Math.floor((page - 1) / perRow());
const look = () => `${app.zoom}:${app.viewRot}:${app.layout}`;
const viewportOf = (proxy: any, scale: number) => proxy.getViewport({ scale, rotation: (proxy.rotate + app.viewRot) % 360 });
const GAP = 14;

/** When one row is shown at a time: show the one with this page. */
function showRow(page: number) {
  if (paged()) rows.forEach((r, i) => { r.hidden = i !== rowOf(page); });
}

function fitZoom(fit: 'width' | 'page'): number | undefined {
  const row = views.filter((v) => rowOf(v.n) === rowOf(app.page));
  if (!row.length) return undefined;
  const w = (viewerEl.clientWidth - (narrowScreen() ? 16 : 48) - GAP * (row.length - 1)) / row.reduce((a, v) => a + v.w, 0);
  return fit === 'width' ? w : Math.min(w, (viewerEl.clientHeight - 38) / Math.max(...row.map((v) => v.h)));
}

/** Fit the page (or its width) and keep it fitted when the window changes. */
export function applyFit(fit: 'width' | 'page') {
  const z = fitZoom(fit);
  storeFit(fit);
  if (!z) return app.viewChanged();
  centrePage = true;
  storeZoom(z);
  void build(true);
}

export function setLayout(l: Layout) {
  app.layout = l;
  localStorage.setItem('ustapdf.layout', l);
  if (app.fit) applyFit(app.fit); else void build(true);
}

/** Turn the view, not the document. Drawing tools work on the unturned page, so they go back to Select. */
export async function turnView(by: number) {
  if (!views.length) return;
  if (app.tool !== 'select' && app.tool !== 'hand') app.setTool('select');
  app.viewRot = (app.viewRot + by + 360) % 360;
  await build(true);
  if (app.fit) applyFit(app.fit);
}

/** A rectangle on the page → where it is in the (turned) view, both in points from the top left. */
export function toView(v: PageView, r: Rect): Rect {
  switch (app.viewRot) {
    case 90: return { x: v.bh - r.y - r.height, y: r.x, width: r.height, height: r.width };
    case 180: return { x: v.bw - r.x - r.width, y: v.bh - r.y - r.height, width: r.width, height: r.height };
    case 270: return { x: r.y, y: v.bw - r.x - r.width, width: r.height, height: r.width };
    default: return r;
  }
}

export function fromView(v: PageView, r: Rect): Rect {
  switch (app.viewRot) {
    case 90: return { x: r.y, y: v.bh - r.x - r.width, width: r.height, height: r.width };
    case 180: return { x: v.bw - r.x - r.width, y: v.bh - r.y - r.height, width: r.width, height: r.height };
    case 270: return { x: v.bw - r.y - r.height, y: r.x, width: r.height, height: r.width };
    default: return r;
  }
}

export const currentView = (): PageView | undefined => views[app.page - 1];
export const eachView = (fn: (v: PageView) => void) => views.forEach(fn);
export const viewSize = () => { const v = currentView(); return v && { w: v.w, h: v.h }; };

/** The page under a point of the window, and the place on it (points, as shown). */
export function pageAtPoint(cx: number, cy: number): { view: PageView; x: number; y: number } | undefined {
  for (const v of views) {
    const b = v.el.getBoundingClientRect();
    if (b.width && cx >= b.left && cx <= b.right && cy >= b.top && cy <= b.bottom) return { view: v, x: (cx - b.left) / app.zoom, y: (cy - b.top) / app.zoom };
  }
  return undefined;
}

/** Next / previous page (or pair of pages). */
export function stepPage(by: 1 | -1, atEnd = false) {
  const p = (rowOf(app.page) + by) * perRow() + 1;
  if (p < 1 || p > views.length) return;
  jump(p);
  if (atEnd) viewerEl.scrollTop = viewerEl.scrollHeight;
}

/** One row at a time: the wheel turns the page at its top and bottom edge. */
let turnedAt = 0;
function wheelPage(e: WheelEvent) {
  if (!paged() || !views.length || Math.abs(e.deltaY) < Math.abs(e.deltaX)) return;
  const down = e.deltaY > 0;
  if (down ? viewerEl.scrollTop + viewerEl.clientHeight < viewerEl.scrollHeight - 2 : viewerEl.scrollTop > 1) { turnedAt = e.timeStamp; return; }
  e.preventDefault();
  if (e.timeStamp - turnedAt < 250) return;
  turnedAt = e.timeStamp;
  stepPage(down ? 1 : -1, !down);
}

/* ------------------------------------------------------------------ previous / next view */

interface Spot { page: number; zoom: number; rot: number; x: number; y: number }
const trail = new Map<string, { back: Spot[]; fwd: Spot[] }>();
ws.on((e) => { if (e.type === 'closed') trail.delete(e.id); });
const trailOf = (id: string) => { let r = trail.get(id); if (!r) trail.set(id, r = { back: [], fwd: [] }); return r; };

function here(): Spot | undefined {
  const el = currentView()?.el;
  return el && { page: app.page, zoom: app.zoom, rot: app.viewRot, x: (viewerEl.scrollLeft - el.offsetLeft) / app.zoom, y: (viewerEl.scrollTop - el.offsetTop) / app.zoom };
}

/** Before a jump: keep the place to come back to. */
function remember() {
  const s = here();
  if (!s || !shown) return;
  const r = trailOf(shown.id);
  r.back.push(s);
  if (r.back.length > 50) r.back.shift();
  r.fwd = [];
}

export function canGo(dir: 1 | -1) {
  const r = shown && trail.get(shown.id);
  return !!r && (dir < 0 ? r.back : r.fwd).length > 0;
}

export async function goView(dir: 1 | -1) {
  if (!shown || !canGo(dir)) return;
  const r = trailOf(shown.id), now = here();
  const s = (dir < 0 ? r.back : r.fwd).pop()!;
  if (now) (dir < 0 ? r.fwd : r.back).push(now);
  app.page = Math.min(s.page, views.length);
  if (s.zoom !== app.zoom || s.rot !== app.viewRot) {
    if (s.zoom !== app.zoom) storeFit(undefined);
    storeZoom(s.zoom);
    app.viewRot = s.rot;
    await build(true);
  }
  showRow(app.page);
  const el = currentView()?.el;
  if (el) viewerEl.scrollTo({ left: el.offsetLeft + s.x * app.zoom, top: el.offsetTop + s.y * app.zoom });
  app.viewChanged();
}

const narrowScreen = () => matchMedia('(max-width: 760px)').matches;

/** the next build brings the current page into view sideways (a wider page elsewhere makes the column wider) */
let centrePage = false;

export const fitWidth = () => applyFit('width');

/* ------------------------------------------------------------------ build */

async function build(force = false) {
  const d = activeDoc();
  const seq = ++buildSeq;
  if (!d) {
    shown = undefined;
    views = [];
    rows = [];
    io?.disconnect();
    painted.clear();
    viewerEl.replaceChildren(welcome());
    app.viewChanged();
    return;
  }
  if (!force && shown && shown.id === d.id && shown.version === d.version && shown.look === look()) return;
  const sameDoc = shown?.id === d.id;
  if (!sameDoc) app.viewRot = 0;
  const anchorPage = sameDoc ? app.page : 1;
  const anchorOffset = sameDoc && views[anchorPage - 1] ? viewerEl.scrollTop - views[anchorPage - 1].el.offsetTop : 0;
  const lookChanged = sameDoc && shown!.look !== look();
  const onlyZoom = lookChanged && shown!.look.replace(/^[^:]*/, '') === look().replace(/^[^:]*/, '');
  const ratio = sameDoc ? app.zoom / shown!.zoom : 1;
  // a form field being typed in keeps its focus (and what is typed) across the rebuild that an edit causes
  const fe = document.activeElement as HTMLInputElement | null;
  const fid = fe && viewerEl.contains(fe) ? fe.closest('.annotationLayer [data-element-id]')?.getAttribute('data-element-id') : null;
  if (fe && fid && sameDoc) {
    const page = Number(fe.closest<HTMLElement>('.page')?.dataset.page);
    pendingFocus = { page, id: fid, value: 'value' in fe && fe.type !== 'checkbox' && fe.type !== 'radio' ? fe.value : undefined, start: fe.selectionStart ?? undefined, end: fe.selectionEnd ?? undefined };
    // a page that never repaints (scrolled away, closed) must not keep catching keys
    const pf = pendingFocus;
    setTimeout(() => { if (pendingFocus === pf) pendingFocus = undefined; }, 3000);
  } else pendingFocus = undefined;

  let pdf: any;
  try {
    pdf = await getPdf(d);
  } catch (e: any) {
    if (seq !== buildSeq) return; // about a version that is not shown any more
    viewerEl.replaceChildren(h('div', { class: 'welcome' }, h('h1', {}, t.error), String(e?.message ?? e)));
    return;
  }
  if (seq !== buildSeq) return;
  linkService.setDocument(pdf);
  const next: PageView[] = [];
  const container = h('div', { class: 'pages' });
  const nextRows: HTMLElement[] = [], carried: PageView[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const proxy = await pdf.getPage(i);
    if (seq !== buildSeq) return;
    const vp = viewportOf(proxy, 1);
    const el = h('div', { class: 'page', 'data-page': i, style: { width: `${vp.width * app.zoom}px`, height: `${vp.height * app.zoom}px` } }) as HTMLDivElement;
    el.style.setProperty('--scale-factor', String(app.zoom));
    el.style.setProperty('--total-scale-factor', String(app.zoom));
    el.style.setProperty('--user-unit', '1');
    el.style.setProperty('--scale-round-x', '1px');
    el.style.setProperty('--scale-round-y', '1px');
    // keep the old page image visible until the new one is painted (no flicker on edits)
    const old = sameDoc && !lookChanged ? views[i - 1]?.el.querySelector('canvas.pdf') : undefined;
    if (old) el.append(old);
    const kept = !!old;
    // and its form fields (shown, not usable) until the new layer is ready
    const oldLayer = old ? views[i - 1]?.el.querySelector<HTMLElement>('.annotationLayer') : undefined;
    if (oldLayer) { oldLayer.inert = true; el.append(oldLayer); }
    const turned = app.viewRot % 180 !== 0;
    const v: PageView = { n: i, el, w: vp.width, h: vp.height, bw: turned ? vp.height : vp.width, bh: turned ? vp.width : vp.height, proxy };
    attachOverlay(v);
    next.push(v);
    if (kept) carried.push(v);
    if (!nextRows[rowOf(i)]) container.append(nextRows[rowOf(i)] = h('div', { class: 'prow' }));
    nextRows[rowOf(i)].append(el);
  }
  io?.disconnect();
  io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const v = next[Number((e.target as HTMLElement).dataset.page) - 1];
      if (!v) continue;
      v.near = e.isIntersecting;
      if (v.near) void paint(v, d);
      else if (v.task) release(v); // scrolled past before it was drawn
    }
    releaseFar();
  }, { root: viewerEl, rootMargin: '600px 0px' });
  for (const v of views) v.task?.cancel();
  views = next;
  painted.clear();
  for (const v of carried) painted.add(v);
  rows = nextRows;
  if (app.page > views.length) app.page = Math.max(1, views.length);
  showRow(sameDoc ? app.page : 1);
  viewerEl.replaceChildren(container);
  for (const v of views) io.observe(v.el);
  shown = { id: d.id, version: d.version, zoom: app.zoom, look: look() };
  if (sameDoc && views[anchorPage - 1]) viewerEl.scrollTop = views[anchorPage - 1].el.offsetTop + (!lookChanged ? anchorOffset : onlyZoom && !centrePage ? anchorOffset * ratio : -GAP);
  else {
    app.page = 1;
    viewerEl.scrollTop = 0;
    // a newly shown document starts fitted when fitting is on, and on a phone always at the screen width
    const fit = narrowScreen() ? 'width' : app.fit;
    const z = fit && fitZoom(fit);
    if (z && z >= MIN_ZOOM && z <= MAX_ZOOM && Math.abs(z / app.zoom - 1) > 0.02) return applyFit(fit);
  }
  const cur = views[app.page - 1]?.el;
  if (cur && (centrePage || (!sameDoc && narrowScreen()))) viewerEl.scrollLeft = cur.offsetLeft - (viewerEl.clientWidth - cur.offsetWidth) / 2;
  centrePage = false;
  drawGuides();
  void show3dBadges(d, seq);
  app.viewChanged();
}

/** Drawn pages, the one drawn or seen last at the end. */
const painted = new Set<PageView>();
/** Pages away from the screen that stay drawn, so going back a little shows them at once: this many, and this many pixels. */
const KEEP_PAGES = 6, KEEP_PIXELS = 40e6;
/** One page is drawn with at most this many pixels (130 MB); beyond that it is drawn coarser and stretched. */
const MAX_PIXELS = 32e6;

/** Something of the user's is on the page (a field being typed in, a selection, a text being edited). */
function inHand(v: PageView): boolean {
  if (v.el.contains(document.activeElement) || pendingFocus?.page === v.n || v.el.querySelector('.edit-text')) return true;
  const s = document.getSelection();
  return !!s && !s.isCollapsed && s.rangeCount > 0 && s.getRangeAt(0).intersectsNode(v.el);
}

/** Give back what a page took to draw; it is drawn again when it comes near the screen. */
function release(v: PageView) {
  v.key = undefined;
  v.task?.cancel();
  v.task = undefined;
  for (const c of v.el.querySelectorAll('canvas')) c.width = c.height = 0;
  v.el.querySelectorAll('canvas.pdf, .textLayer, .annotationLayer').forEach((x) => x.remove());
  v.textLayer = undefined;
  try { v.proxy.cleanup(); } catch { /* the document is closed */ }
  painted.delete(v);
}

function releaseFar() {
  const far = [...painted].filter((v) => !v.near && !inHand(v)).reverse();
  let pixels = 0;
  far.forEach((v, i) => {
    const c = v.el.querySelector<HTMLCanvasElement>('canvas.pdf');
    pixels += c ? c.width * c.height : 0;
    if (i >= KEEP_PAGES || pixels > KEEP_PIXELS) release(v);
  });
}

/** In place of a page that was given up. */
function slowNote(v: PageView) {
  v.el.querySelectorAll('canvas.pdf, .textLayer, .annotationLayer, .slowpage').forEach((x) => x.remove());
  v.el.prepend(h('div', { class: 'slowpage', role: 'note' }, t.slowPage));
}

async function paint(v: PageView | undefined, d: DocEntry) {
  if (!v) return;
  const key = `${d.id}:${d.version}:${look()}`;
  painted.delete(v);
  painted.add(v);
  if (v.key === key) return;
  v.key = key;
  v.task?.cancel();
  if (gaveUp(d, v.n)) return slowNote(v);
  const vp = viewportOf(v.proxy, app.zoom);
  const dpr = Math.min(window.devicePixelRatio || 1, 3, Math.sqrt(MAX_PIXELS / (vp.width * vp.height)));
  const canvas = h('canvas', { class: 'pdf' }) as HTMLCanvasElement;
  canvas.width = Math.floor(vp.width * dpr);
  canvas.height = Math.floor(vp.height * dpr);
  // check boxes and radio buttons: their on/off looks are drawn here and shown by the annotation layer
  const annotationCanvasMap = new Map<string, HTMLCanvasElement>();
  let task: any;
  // released, or drawn anew, while this was going on
  const stale = () => v.key !== key || v.task !== task;
  try {
    task = v.task = drawing(d, v.n, () => v.proxy.render({
      // drawn in ordinary memory, as pdf.js does by default: on the graphics card a scan takes a gigabyte that is given back late
      canvas, canvasContext: canvas.getContext('2d', { alpha: false, willReadFrequently: true })!, viewport: vp,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
      // form fields are HTML inputs on the annotation layer: the canvas leaves them out
      annotationMode: pdfjs.AnnotationMode.ENABLE_FORMS,
      annotationCanvasMap,
    }));
    await task.promise;
  } catch (e: any) {
    if (e?.code !== 'slow' && e?.name !== 'RenderingCancelledException') console.warn(e);
    canvas.width = canvas.height = 0;
    return;
  }
  if (stale()) { canvas.width = canvas.height = 0; return; }
  const before = v.el.querySelector<HTMLCanvasElement>('canvas.pdf');
  if (before) { before.remove(); before.width = before.height = 0; }
  v.el.prepend(canvas);
  // selectable text
  v.el.querySelector('.textLayer')?.remove();
  const tl = h('div', { class: 'textLayer' });
  v.el.insertBefore(tl, v.el.querySelector('.overlay'));
  try {
    const tc: any = await drawing(d, v.n, () => ({ promise: v.proxy.getTextContent() }), 'text').promise;
    if (stale()) { tl.remove(); return; }
    tc.items = dropFakeSpaces(tc.items as any[]); // no spaces inside words when copied
    const layer = new pdfjs.TextLayer({ textContentSource: tc, container: tl, viewport: vp });
    await layer.render();
    v.textLayer = layer;
  } catch { /* text layer is optional */ }
  // links, comment pop-ups and form fields (filled right on the page)
  if (stale()) return;
  try {
    // replies and status notes belong to the comments list, not to the page
    const annotations = (await v.proxy.getAnnotations({ intent: 'display' })).filter((a: any) => !a.inReplyTo);
    if (stale() || !annotations.length) return;
    v.el.querySelector('.annotationLayer')?.remove();
    const div = h('div', { class: 'annotationLayer' });
    v.el.insertBefore(div, v.el.querySelector('.overlay'));
    const viewport = vp.clone({ dontFlip: true });
    const layer = new pdfjs.AnnotationLayer({ div, page: v.proxy, viewport, linkService, accessibilityManager: null, annotationCanvasMap, annotationEditorUIManager: null, structTreeLayer: null } as any);
    await layer.render({ annotations, viewport, div, page: v.proxy, linkService, renderForms: true, imageResourcesPath: `${ASSET_BASE}pdfjs/images/`, enableScripting: false, hasJSActions: false } as any);
    wireForm(div, annotations);
    if (pendingFocus?.page === v.n && views[v.n - 1] === v) {
      const el = div.querySelector<HTMLInputElement>(`[data-element-id="${CSS.escape(pendingFocus.id)}"]`);
      if (el) {
        el.focus({ preventScroll: true });
        if (pendingFocus.value !== undefined && 'value' in el) {
          el.value = pendingFocus.value;
          try { el.setSelectionRange(pendingFocus.start ?? el.value.length, pendingFocus.end ?? el.value.length); } catch { /* not a text input */ }
        }
      }
      pendingFocus = undefined;
    }
  } catch (e) { console.warn('annotation layer', e); }
  finally { if (!stale()) v.task = undefined; }
}

/** Keys typed while the page is redrawn after a field was filled (the field is briefly gone) go into that
 *  field when it comes back, not to the editor's shortcuts. */
document.addEventListener('keydown', (e) => {
  const p = pendingFocus;
  if (!p || p.value === undefined || e.ctrlKey || e.metaKey || e.altKey) return;
  const t = e.target as HTMLElement;
  if (t.closest?.('input, textarea, select, [contenteditable]')) return;
  const start = p.start ?? p.value.length, end = p.end ?? start;
  if (e.key.length === 1) p.value = p.value.slice(0, start) + e.key + p.value.slice(end), p.start = p.end = start + 1;
  else if (e.key === 'Backspace') { const s0 = start === end ? Math.max(0, start - 1) : start; p.value = p.value.slice(0, s0) + p.value.slice(end); p.start = p.end = s0; }
  else return;
  e.preventDefault();
  e.stopImmediatePropagation();
}, true);

/** Filling on the page: a changed field goes through fill_form, so the form's formats, ranges and calculations
 *  apply exactly as for the Form panel and the AI (the document is then redrawn with the results). */
function wireForm(div: HTMLElement, annotations: any[]) {
  const byId = new Map(annotations.map((a) => [a.id, a]));
  for (const el of div.querySelectorAll<HTMLInputElement>('input, textarea')) el.dataset.initial = el.value;
  // as in Acrobat, a formatted field shows its plain value while typed in ("1234.5" for "1.234,50 €")
  div.addEventListener('focusin', (e) => {
    const el = e.target;
    if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) || el.type === 'checkbox' || el.type === 'radio') return;
    const a = byId.get(el.getAttribute('data-element-id') ?? '');
    if (typeof a?.fieldValue !== 'string') return;
    setTimeout(() => {
      // only while it still shows the formatted text (not text being typed, e.g. kept across a redraw)
      if (document.activeElement !== el || el.value === a.fieldValue || el.value !== el.dataset.initial) return;
      el.dataset.shown = el.value;
      el.value = a.fieldValue;
    });
  });
  div.addEventListener('focusout', (e) => {
    const el = e.target as HTMLInputElement;
    const a = byId.get(el.getAttribute('data-element-id') ?? '');
    if (el.dataset.shown !== undefined && el.value === a?.fieldValue) el.value = el.dataset.shown;
    delete el.dataset.shown;
  });
  div.addEventListener('change', (e) => {
    const el = e.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
    const a = byId.get(el.getAttribute('data-element-id') ?? '');
    if (!a?.fieldName || a.readOnly) return;
    let value: unknown;
    if (el instanceof HTMLSelectElement) value = el.multiple ? [...el.selectedOptions].map((o) => o.textContent ?? '') : el.selectedOptions[0]?.textContent ?? '';
    else if (el instanceof HTMLInputElement && el.type === 'checkbox') value = el.checked;
    else if (el instanceof HTMLInputElement && el.type === 'radio') { if (!el.checked) return; value = a.buttonValue; }
    else value = el.value;
    // nothing really changed (e.g. focus showed the plain value, then left)
    const same = Array.isArray(a.fieldValue) ? Array.isArray(value) && value.join('\n') === a.fieldValue.join('\n') || (!Array.isArray(value) && a.fieldValue.length === 1 && a.fieldValue[0] === value) : typeof value === 'string' && value === (a.fieldValue ?? '');
    if (same) return;
    void run('fill_form', { values: { [a.fieldName]: value } }, { quiet: true }).then((r) => {
      // refused (format, range): back to the field's value, as Acrobat does
      if (!r.isError || !el.isConnected) return;
      if (el instanceof HTMLSelectElement) {
        const keep = new Set([a.fieldValue ?? []].flat().map(String));
        for (const o of el.options) o.selected = keep.has(o.textContent ?? '') || keep.has(o.value);
      } else if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) el.checked = !el.checked;
      else el.value = String(a.fieldValue ?? '');
    });
  });
}

/** Scroll to a link's target: a page, and on it the point a destination names (XYZ left top, FitH top, FitR …). */
function scrollToDest(page: number, dest?: any[]) {
  const v = views[page - 1];
  if (!v) return;
  const kind = dest?.[1]?.name;
  const num = (x: unknown) => (typeof x === 'number' ? x : undefined);
  const left = kind === 'XYZ' ? num(dest![2]) : kind === 'FitV' || kind === 'FitBV' || kind === 'FitR' ? num(dest![2]) : undefined;
  const top = kind === 'XYZ' ? num(dest![3]) : kind === 'FitH' || kind === 'FitBH' ? num(dest![2]) : kind === 'FitR' ? num(dest![5]) : undefined;
  const [x, y] = viewportOf(v.proxy, app.zoom).convertToViewportPoint(left ?? 0, top ?? v.proxy.view[3]);
  remember();
  app.page = page;
  showRow(page);
  viewerEl.scrollTo({ top: v.el.offsetTop + (top === undefined ? 0 : Math.max(0, y)) - 10, left: left === undefined ? viewerEl.scrollLeft : v.el.offsetLeft + Math.max(0, x) - 10 });
  app.viewChanged();
}

function welcome() {
  const art = h('div', { class: 'welcome-art', 'aria-hidden': 'true', html: `<svg viewBox="0 0 96 96" fill="none">
    <rect x="19" y="17" width="48" height="65" rx="6" transform="rotate(-9 19 17)" fill="currentColor" opacity=".13"/>
    <path d="M34 12h27l16 16v49a6 6 0 0 1-6 6H34a6 6 0 0 1-6-6V18a6 6 0 0 1 6-6Z" fill="white" stroke="currentColor" stroke-width="2.5"/>
    <path d="M60 12v16h17M38 42h28M38 51h28M38 60h19" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
    <circle cx="73" cy="72" r="12" fill="currentColor"/><path d="M68 72h10m-5-5v10" stroke="white" stroke-width="2" stroke-linecap="round"/>
  </svg>` });
  return h('div', { class: 'welcome' },
    h('div', { class: 'drop' },
      art,
      h('h1', {}, t.welcomeTitle),
      h('p', { class: 'welcome-hint' }, t.welcomeHint),
      h('div', { class: 'row' },
        h('button', { class: 'primary', onclick: () => document.dispatchEvent(new CustomEvent('ustapdf:open')) }, t.chooseFile),
        h('button', { onclick: () => run('create_pdf', { pages: 1 }) }, t.createBlank))),
    taskCards(),
    recentList(),
    h('small', { class: 'welcome-privacy' }, t.privacy));
}

/* ------------------------------------------------------------------ navigation */

function onScroll() {
  if (!views.length || paged()) return;
  const mid = viewerEl.scrollTop + viewerEl.clientHeight * 0.35;
  let p = 1;
  for (const v of views) if (v.el.offsetTop <= mid) p = v.n;
  p = rowOf(p) * perRow() + 1;
  if (rowOf(p) !== rowOf(app.page)) {
    app.page = p;
    app.viewChanged();
  }
}

function goto(page: number, rects?: Rect[], message?: string) {
  if (!views[page - 1]) return;
  if (page !== app.page || rects?.length) remember();
  jump(page, rects, message);
}

function jump(page: number, rects?: Rect[], message?: string) {
  const v = views[page - 1];
  app.page = page;
  showRow(page);
  const top = rects?.length ? Math.min(...rects.map((r) => toView(v, r).y)) * app.zoom - 80 : -10;
  viewerEl.scrollTo({ top: v.el.offsetTop + top, behavior: rects?.length || message ? 'smooth' : 'auto' });
  if (rects?.length) flash(page, rects);
  if (message) {
    const m = h('div', { class: 'msg', style: { left: '8px', top: '8px' } }, message);
    v.el.append(m);
    setTimeout(() => m.remove(), 4000);
  }
  app.viewChanged();
}

export function flash(page: number, rects: Rect[], keep = false) {
  const v = views[page - 1];
  if (!v) return;
  for (const b of rects) {
    const r = toView(v, b);
    const box = h('div', { class: `hl${keep ? ' search' : ' flash'}`, style: { left: `${r.x * app.zoom}px`, top: `${r.y * app.zoom}px`, width: `${r.width * app.zoom}px`, height: `${r.height * app.zoom}px` } });
    v.el.append(box);
    if (!keep) setTimeout(() => box.remove(), 3400);
  }
}

/** Mark what is being read aloud (speak.ts), bringing it into view; no rects: take the mark away. */
export function speakMark(page: number, rects: Rect[]) {
  viewerEl.querySelectorAll('.hl.speak').forEach((e) => e.remove());
  const v = views[page - 1];
  if (!v || !rects.length) return;
  if (page !== app.page) jump(page);
  const tops = rects.map((b) => toView(v, b)), top = v.el.offsetTop + Math.min(...tops.map((r) => r.y)) * app.zoom, bottom = v.el.offsetTop + Math.max(...tops.map((r) => r.y + r.height)) * app.zoom;
  if (top < viewerEl.scrollTop + 40 || bottom > viewerEl.scrollTop + viewerEl.clientHeight - 90) viewerEl.scrollTo({ top: top - 120, behavior: 'smooth' });
  for (const r of tops) v.el.append(h('div', { class: 'hl speak', style: { left: `${r.x * app.zoom}px`, top: `${r.y * app.zoom}px`, width: `${r.width * app.zoom}px`, height: `${r.height * app.zoom}px` } }));
}

export function clearMarks() {
  viewerEl.querySelectorAll('.hl.search').forEach((e) => e.remove());
}

/* ------------------------------------------------------------------ text selection */

// the author of a restricted PDF may not allow copying its text
document.addEventListener('copy', (e) => {
  const d = activeDoc();
  if (!d || restrictionsOf(d.bytes)?.copying !== false) return;
  const n = document.getSelection()?.anchorNode;
  if (!(n instanceof Element ? n : n?.parentElement)?.closest('.textLayer')) return;
  e.preventDefault();
  toast(`🔒 ${t.noCopy}`, true);
});

let selTimer: any;
function readSelection() {
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) {
    if (app.selection) { app.selection = undefined; app.viewChanged(); }
    return;
  }
  const range = sel.getRangeAt(0);
  const pageEl = (range.commonAncestorContainer instanceof Element ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement)?.closest('.page') as HTMLElement | null;
  if (!pageEl) return;
  const page = Number(pageEl.dataset.page);
  const rects = selectionRects(range, pageEl);
  app.selection = { page, text: sel.toString().slice(0, 4000), rects };
  app.viewChanged();
  if (['highlight', 'underline', 'strike', 'squiggly'].includes(app.tool) && rects.length) void markSelection();
  if (app.tool === 'edittext' && rects.length && !pageEl.querySelector('.edit-text')) {
    const v = views[page - 1];
    const lines = textLines(range, pageEl);
    if (v && lines.length) { sel.removeAllRanges(); editLines(v, lines); }
  }
}

/** Client rects of a range in page points, merged per line. */
function selectionRects(range: Range, pageEl: HTMLElement): Rect[] {
  const box = pageEl.getBoundingClientRect();
  const raw = [...range.getClientRects()]
    .filter((r) => r.width > 0.5 && r.height > 0.5)
    .map((r) => ({ x: (r.left - box.left) / app.zoom, y: (r.top - box.top) / app.zoom, width: r.width / app.zoom, height: r.height / app.zoom }))
    .filter((r) => r.x + r.width > 0 && r.y + r.height > 0 && r.x < box.width / app.zoom && r.y < box.height / app.zoom)
    .sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: Rect[] = [];
  for (const r of raw) {
    const l = lines.find((x) => Math.abs(x.y + x.height / 2 - (r.y + r.height / 2)) < Math.min(x.height, r.height) * 0.5);
    if (!l) { lines.push({ ...r }); continue; }
    const x1 = Math.min(l.x, r.x), y1 = Math.min(l.y, r.y);
    const x2 = Math.max(l.x + l.width, r.x + r.width), y2 = Math.max(l.y + l.height, r.y + r.height);
    Object.assign(l, { x: x1, y: y1, width: x2 - x1, height: y2 - y1 });
  }
  const v = views[Number(pageEl.dataset.page) - 1];
  return lines.map((r) => (v ? fromView(v, r) : r)).map((r) => ({ x: round(r.x), y: round(r.y), width: round(r.width), height: round(r.height) }));
}

const round = (n: number) => Math.round(n * 100) / 100;

let marking = false;
async function markSelection() {
  if (marking || !app.selection) return;
  marking = true;
  const kind = app.tool === 'underline' ? 'Underline' : app.tool === 'strike' ? 'StrikeOut' : app.tool === 'squiggly' ? 'Squiggly' : 'Highlight';
  const color = kind === 'Highlight' ? (app.color === '#e53935' ? '#ffd400' : app.color) : app.color;
  const { page, rects } = app.selection;
  document.getSelection()?.removeAllRanges();
  try {
    await run('highlight_text', { page, rects, kind, color }, { quiet: true });
  } finally {
    marking = false;
  }
}

/* ------------------------------------------------------------------ direct manipulation */

const DRAG_TOOLS = new Set(['rect', 'ellipse', 'arrow', 'line', 'whiteout', 'redact', 'link', 'model3d', 'image', 'signature', 'initials', 'pen', 'field', 'cloud', 'textbox', 'crop', 'measure', 'callout']);
const CLICK_TOOLS = new Set(['text', 'note', 'stamp', 'eraser', 'check', 'cross', 'dot', 'caret', 'polygon', 'area']);

export function updateOverlays() {
  // reading the page's boxes and labels takes a moment: start as soon as the field tool is picked
  if (app.tool === 'field') { const d = activeDoc(); if (d) void detectedOn(d, app.page); }
  if (app.tool === 'check' || app.tool === 'cross' || app.tool === 'dot') { const d = activeDoc(); if (d) void printedBoxes(d, app.page); }
  if (app.tool !== 'polygon') cancelPolygon();
  if (app.tool !== 'measure' && app.tool !== 'area') cancelMeasure();
  const passive = !DRAG_TOOLS.has(app.tool) && !CLICK_TOOLS.has(app.tool);
  document.body.classList.toggle('drawing', !passive);
  viewerEl?.querySelectorAll('.overlay').forEach((o) => {
    o.classList.toggle('passive', passive);
    (o as HTMLElement).style.cursor = app.tool === 'text' ? 'text' : app.tool === 'eraser' ? 'not-allowed' : passive ? '' : 'crosshair';
  });
}

function attachOverlay(v: PageView) {
  const ov = h('div', { class: 'overlay' }) as HTMLDivElement;
  v.el.append(ov);
  v.el.addEventListener('click', (e) => onEditClick(e, v));
  ov.addEventListener('pointerdown', (e) => onPointerDown(e, v, ov));
  // apply passive/active state
  queueMicrotask(updateOverlays);
}

function pt(e: PointerEvent | MouseEvent, v: PageView): [number, number] {
  const b = v.el.getBoundingClientRect();
  const p: [number, number] = [round(Math.max(0, Math.min(v.w, (e.clientX - b.left) / app.zoom))), round(Math.max(0, Math.min(v.h, (e.clientY - b.top) / app.zoom)))];
  return DRAG_TOOLS.has(app.tool) && app.tool !== 'pen' ? snapPoint(v.n, ...p) : p;
}

function onPointerDown(e: PointerEvent, v: PageView, ov: HTMLDivElement) {
  if (e.button !== 0) return;
  const tool = app.tool;
  const [x0, y0] = pt(e, v);
  if (CLICK_TOOLS.has(tool)) {
    // act on the click (after mouseup), so focus is not stolen from an inline editor we create
    e.preventDefault();
    ov.addEventListener('click', () => void clickTool(tool, v, x0, y0), { once: true });
    return;
  }
  if (!DRAG_TOOLS.has(tool)) return;
  e.preventDefault();
  ov.setPointerCapture(e.pointerId);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('style', 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:visible');
  svg.setAttribute('viewBox', `0 0 ${v.w} ${v.h}`);
  ov.append(svg);
  const stroke = tool === 'whiteout' ? '#888' : tool === 'redact' ? '#000' : app.color;
  const shape = document.createElementNS('http://www.w3.org/2000/svg', tool === 'ellipse' ? 'ellipse' : tool === 'pen' ? 'polyline' : tool === 'line' || tool === 'arrow' || tool === 'measure' || tool === 'callout' ? 'line' : 'rect');
  shape.setAttribute('fill', tool === 'redact' ? 'rgba(0,0,0,.6)' : tool === 'whiteout' ? 'rgba(255,255,255,.9)' : 'none');
  shape.setAttribute('stroke', stroke);
  shape.setAttribute('stroke-width', String(tool === 'pen' || tool === 'rect' || tool === 'ellipse' || tool === 'line' || tool === 'arrow' ? app.strokeWidth : 1));
  shape.setAttribute('stroke-linecap', 'round');
  shape.setAttribute('stroke-linejoin', 'round');
  if (!['pen', 'rect', 'ellipse', 'line', 'arrow', 'whiteout', 'redact'].includes(tool)) shape.setAttribute('stroke-dasharray', '4 3');
  svg.append(shape);
  const pts: [number, number][] = [[x0, y0]];
  let x1 = x0, y1 = y0;

  const move = (ev: PointerEvent) => {
    [x1, y1] = pt(ev, v);
    if (tool === 'pen') {
      pts.push([x1, y1]);
      shape.setAttribute('points', pts.map((p) => p.join(',')).join(' '));
    } else if (tool === 'line' || tool === 'arrow' || tool === 'measure' || tool === 'callout') {
      shape.setAttribute('x1', String(x0)); shape.setAttribute('y1', String(y0));
      shape.setAttribute('x2', String(x1)); shape.setAttribute('y2', String(y1));
    } else if (tool === 'ellipse') {
      shape.setAttribute('cx', String((x0 + x1) / 2)); shape.setAttribute('cy', String((y0 + y1) / 2));
      shape.setAttribute('rx', String(Math.abs(x1 - x0) / 2)); shape.setAttribute('ry', String(Math.abs(y1 - y0) / 2));
    } else {
      shape.setAttribute('x', String(Math.min(x0, x1))); shape.setAttribute('y', String(Math.min(y0, y1)));
      shape.setAttribute('width', String(Math.abs(x1 - x0))); shape.setAttribute('height', String(Math.abs(y1 - y0)));
    }
  };
  const up = async () => {
    ov.removeEventListener('pointermove', move);
    ov.removeEventListener('pointerup', up);
    ov.removeEventListener('pointercancel', up);
    const r: Rect = { x: Math.min(x0, x1), y: Math.min(y0, y1), width: Math.abs(x1 - x0), height: Math.abs(y1 - y0) };
    try {
      await dragTool(tool, v, r, pts, [x0, y0, x1, y1]);
    } finally {
      svg.remove();
    }
  };
  ov.addEventListener('pointermove', move);
  ov.addEventListener('pointerup', up);
  ov.addEventListener('pointercancel', up);
}

const tiny = (r: Rect) => r.width < 4 && r.height < 4;

async function dragTool(tool: string, v: PageView, r: Rect, pts: [number, number][], line: number[]) {
  const page = v.n;
  const pages = String(page);
  const stroke = app.color;
  switch (tool) {
    case 'pen':
      if (pts.length < 2) return;
      return void drawShapes(page, [{ type: 'ink', strokes: [simplify(pts)], stroke, strokeWidth: app.strokeWidth }]);
    case 'rect':
    case 'ellipse':
      if (tiny(r)) return;
      return void drawShapes(page, [{ type: tool === 'rect' ? 'rectangle' : 'ellipse', ...r, stroke, strokeWidth: app.strokeWidth }]);
    case 'cloud':
      if (tiny(r)) return;
      return void run('add_shape_annotation', { page, shapes: [{ type: 'cloud', ...r, stroke, strokeWidth: app.strokeWidth }] }, { quiet: true });
    case 'textbox': {
      const text = await ask(t.textBoxText, '', '', true);
      if (!text?.trim()) return;
      const box = tiny(r) ? { x: r.x, y: r.y, width: 180, height: 48 } : r;
      return void run('add_text_box_annotation', { page, ...box, text: text.trim(), size: app.fontSize, color: app.color === '#e53935' ? '#000000' : app.color, border: app.color }, { quiet: true });
    }
    case 'line':
    case 'arrow': {
      const [x1, y1, x2, y2] = line;
      if (Math.hypot(x2 - x1, y2 - y1) < 4) return;
      return void drawShapes(page, [{ type: tool, x1, y1, x2, y2, stroke, strokeWidth: app.strokeWidth }]);
    }
    case 'whiteout':
      if (tiny(r)) return;
      return void run('whiteout', { page, rects: [r] }, { quiet: true });
    case 'redact':
      if (tiny(r)) return;
      // only marked here: looked over and removed together from the bar above the page
      return addRedactMark(page, r);
    case 'callout': {
      // dragged from what is meant to where the words go: a bordered text box there, with an arrow back to the spot
      const [tx, ty, bx, by] = line;
      if (Math.hypot(bx - tx, by - ty) < 12) return;
      const text = await ask(t.textBoxText, '', '', true);
      if (!text?.trim()) return;
      const box = calloutBox(text.trim(), app.fontSize, tx, ty, bx, by, v.w, v.h);
      const ink = app.color === '#e53935' ? '#000000' : app.color;
      await run('add_shape_annotation', { page, shapes: [{ type: 'arrow', x1: box.from[0], y1: box.from[1], x2: tx, y2: ty, stroke: app.color, strokeWidth: Math.max(1, app.strokeWidth / 2) }] }, { quiet: true });
      return void run('add_text_box_annotation', { page, x: box.x, y: box.y, width: box.width, height: box.height, text: text.trim(), size: app.fontSize, color: ink, border: app.color, background: '#ffffff' }, { quiet: true });
    }
    case 'measure':
      return measureLine(page, v.el, v.w, v.h, line);
    case 'crop':
      if (r.width < 20 || r.height < 20) return;
      return void cropDialog(v, r);
    case 'link': {
      if (tiny(r)) return;
      const target = await ask(t.linkUrl, 'https://… / 3');
      if (!target) return;
      const n = Number(target.trim());
      return void run('add_link', { page, ...r, ...(Number.isInteger(n) && n > 0 ? { toPage: n } : { url: /^[a-z]+:/i.test(target) ? target.trim() : `https://${target.trim()}` }) });
    }
    case 'image': {
      const [f] = await pickFiles('image/png,image/jpeg');
      if (!f) return;
      const base64 = toBase64(await fileBytes(f));
      const size = tiny(r) ? { x: r.x, y: r.y, width: 150 } : { x: r.x, y: r.y, width: r.width, height: r.height };
      return void run('add_image', { pages, base64, ...size }, { quiet: true });
    }
    case 'signature':
    case 'initials': {
      const png = await signaturePad(tool);
      if (!png) return;
      const width = tiny(r) ? (tool === 'initials' ? 60 : 160) : r.width;
      return void run('add_image', { pages, base64: toBase64(png), x: r.x, y: r.y, width }, { quiet: true });
    }
    case 'model3d':
      return void place3dModel(page, tiny(r) ? undefined : r);
    case 'field':
      return void drawField(v, r);
  }
}

/* ------------------------------------------------------------------ form fields drawn by hand */

/** The empty check boxes printed on a page (not fields), for the marks put in them. */
let printed: { key: string; boxes: Promise<Box[]> } | undefined;
function printedBoxes(d: DocEntry, page: number): Promise<Box[]> {
  const key = `${d.id}:${d.version}:${page}`;
  if (printed?.key !== key) {
    printed = {
      key,
      // a field lies 1 pt inside its box
      boxes: formdetect.detectFields(engine, d.bytes, page, { ocr: false }).then((l) => l.filter((f) => f.type === 'checkbox').map((f) => ({ x: f.x - 1, y: f.y - 1, width: f.width + 2, height: f.height + 2 })), (e) => { console.warn('printed boxes', e); return []; }),
    };
  }
  return printed.boxes;
}

let detected: { key: string; fields: Promise<formdetect.DetectedField[]> } | undefined;

/** The boxes and labels found on a page (cached: adding fields does not change the page's drawing). */
function detectedOn(d: DocEntry, page: number): Promise<formdetect.DetectedField[]> {
  const key = `${d.id}:${d.version}:${page}`;
  if (detected?.key !== key) {
    const entry = { key, fields: formdetect.detectFields(engine, d.bytes, page).catch((e) => {
      console.warn('UstaPDF: field detection failed', e);
      if (detected === entry) detected = undefined; // try again next time
      return [] as formdetect.DetectedField[];
    }) };
    detected = entry;
  }
  return detected.fields;
}

const FIELD_TYPES: [string, string, string][] = [
  ['text', 'Metin', 'Text'], ['multiline', 'Çok satırlı metin', 'Multi-line text'], ['checkbox', 'Onay kutusu', 'Check box'],
  ['dropdown', 'Açılır liste', 'Drop-down list'], ['listbox', 'Liste kutusu', 'List box'], ['radio', 'Seçenek düğmeleri', 'Radio buttons'], ['date', 'Tarih', 'Date'], ['button', 'Düğme', 'Button'],
  ['signature', 'İmza alanı (çizim için)', 'Signature area (to draw in)'], ['digital_signature', 'Sayısal imza alanı', 'Digital signature field'],
];

async function drawField(v: PageView, drawnRect: Rect) {
  const d = activeDoc();
  if (!d) return;
  const tr = lang === 'tr';
  const page = v.n;
  // a click without a drag: a usual single-line box from there
  const r = tiny(drawnRect) ? { x: drawnRect.x, y: drawnRect.y - 8, width: 140, height: 16 } : drawnRect;
  const mark = h('div', { class: 'field-mark', style: { left: `${r.x * app.zoom}px`, top: `${r.y * app.zoom}px`, width: `${r.width * app.zoom}px`, height: `${r.height * app.zoom}px` } });
  v.el.append(mark);

  const type = h('select', {}, ...FIELD_TYPES.map(([k, a, b]) => h('option', { value: k }, tr ? a : b))) as HTMLSelectElement;
  const name = h('input', { placeholder: tr ? 'Etiket okunuyor…' : 'Reading the label…', style: { width: '100%' } }) as HTMLInputElement;
  const options = h('textarea', { rows: 3, placeholder: tr ? 'Her satıra bir seçenek' : 'One option per line', style: { width: '100%' } }) as HTMLTextAreaElement;
  const required = h('input', { type: 'checkbox' }) as HTMLInputElement;
  const note = h('div', { class: 'muted', style: { fontSize: '12px' } });
  const optRow = h('label', { style: { display: 'none' } }, tr ? 'Seçenekler' : 'Options', options);
  const caption = h('input', { style: { width: '100%' }, placeholder: tr ? 'Ör. Temizle' : 'e.g. Clear' }) as HTMLInputElement;
  const action = h('select', {}, h('option', { value: 'reset' }, tr ? 'Formu temizle' : 'Clear the form'), h('option', { value: 'print' }, tr ? 'Yazdır' : 'Print'), h('option', { value: 'url' }, tr ? 'Web adresi aç' : 'Open a web address')) as HTMLSelectElement;
  const url = h('input', { style: { width: '100%' }, placeholder: 'https://' }) as HTMLInputElement;
  const urlRow = h('label', { style: { display: 'none' } }, tr ? 'Adres' : 'Address', url);
  const btnRows = h('div', { style: { display: 'none' } }, h('label', {}, tr ? 'Düğme yazısı' : 'Words on the button', caption), h('label', {}, tr ? 'Tıklanınca' : 'On click', action), urlRow);
  action.addEventListener('change', () => { urlRow.style.display = action.value === 'url' ? '' : 'none'; });
  const showOpts = () => { optRow.style.display = ['dropdown', 'listbox', 'radio'].includes(type.value) ? '' : 'none'; btnRows.style.display = type.value === 'button' ? '' : 'none'; };
  type.addEventListener('change', showOpts);
  const body = h('div', { class: 'field-form' },
    h('label', {}, tr ? 'Tür' : 'Type', type),
    h('label', {}, tr ? 'Alan adı' : 'Field name', name),
    optRow, btnRows,
    h('label', { class: 'check' }, required, tr ? 'Zorunlu' : 'Required'),
    note);
  if (drawnRect.width <= 24 && drawnRect.height <= 24 && !tiny(drawnRect)) type.value = 'checkbox';

  let place = { ...r } as Rect & { fontSize?: number; borderColor?: string };
  let typed = false;
  name.addEventListener('input', () => { typed = true; });
  type.addEventListener('change', () => { typed = true; });
  // snap to the box under the drawing, named after its label (may take a moment the first time)
  void (async () => {
    const s = await formdetect.suggestField(engine, d.bytes, page, r, await detectedOn(d, page)).catch(() => undefined);
    if (!s || !mark.isConnected) return;
    if (s.snapped) {
      place = { x: s.x, y: s.y, width: s.width, height: s.height, fontSize: s.fontSize, borderColor: s.borderColor };
      Object.assign(mark.style, { left: `${s.x * app.zoom}px`, top: `${s.y * app.zoom}px`, width: `${s.width * app.zoom}px`, height: `${s.height * app.zoom}px` });
      note.textContent = tr ? 'Sayfadaki kutuya oturtuldu.' : 'Fitted to the box on the page.';
    }
    if (!typed) {
      if (s.name) name.value = s.name;
      type.value = s.type === 'text' && s.multiline ? 'multiline' : s.type;
      showOpts();
    }
    name.placeholder = tr ? 'Ör. Ad Soyad' : 'e.g. Full name';
  })();

  let ok = false;
  await modal(tr ? 'Form alanı ekle' : 'Add form field', body, [
    { label: t.close },
    {
      label: tr ? 'Ekle' : 'Add', primary: true, onClick: async () => {
        const base = name.value.trim().replace(/\./g, '');
        if (!base) { name.classList.add('bad'); name.focus(); note.textContent = tr ? 'Alana bir ad verin (doldururken bu adla bulunur).' : 'Give the field a name (it is filled by this name).'; return false; }
        const opts = options.value.split('\n').map((x) => x.trim()).filter(Boolean);
        if (['dropdown', 'listbox', 'radio'].includes(type.value) && !opts.length) { note.textContent = tr ? 'En az bir seçenek yazın.' : 'Enter at least one option.'; options.focus(); return false; }
        // a name already in use would make the new box share that field's value
        const used = new Set((await forms.listFields(activeDoc()!.bytes)).map((f) => f.name));
        let fieldName = base, k = 2;
        while (used.has(fieldName)) fieldName = `${base} ${k++}`;
        if (type.value === 'button' && action.value === 'url' && !/^https?:\/\/\S+$/.test(url.value.trim())) { note.textContent = tr ? 'https:// ile başlayan bir adres yazın.' : 'Enter an address that starts with https://.'; url.focus(); return false; }
        const multiline = type.value === 'multiline';
        const r2 = await run('create_form_field', {
          type: multiline ? 'text' : type.value, name: fieldName, page, x: place.x, y: place.y, width: place.width, height: place.height,
          ...(multiline ? { multiline: true } : {}), ...(opts.length ? { options: opts } : {}),
          ...(type.value === 'button' ? { caption: caption.value.trim() || base, action: action.value, ...(action.value === 'url' ? { url: url.value.trim() } : {}) } : {}), ...(required.checked ? { required: true } : {}),
          ...(place.fontSize ? { fontSize: multiline ? 10 : place.fontSize } : {}), ...(place.borderColor ? { borderColor: place.borderColor } : {}),
        }, { quiet: true });
        ok = !r2.isError;
        if (!ok) { note.textContent = r2.text; return false; }
        if (fieldName !== base) toast(tr ? `"${base}" adı kullanılıyordu; alan "${fieldName}" adıyla eklendi.` : `"${base}" was taken; the field was added as "${fieldName}".`);
      },
    },
  ]);
  mark.remove();
  // our own field does not change the page's boxes: keep what was found for the next one
  const now = activeDoc();
  if (ok && now && detected?.key === `${d.id}:${d.version}:${page}`) detected.key = `${now.id}:${now.version}:${page}`;
}

async function clickTool(tool: string, v: PageView, x: number, y: number) {
  const page = v.n;
  switch (tool) {
    case 'check':
    case 'cross':
    case 'dot': {
      const d = activeDoc();
      if (!d) return;
      // a fillable check box or radio button is ticked itself: a drawing on top of it would not be its value
      const field = boxNear([...v.el.querySelectorAll<HTMLInputElement>('.annotationLayer input[type=checkbox], .annotationLayer input[type=radio]')].map((el) => {
        const r = el.getBoundingClientRect(), p = v.el.getBoundingClientRect();
        return { el, x: (r.left - p.left) / app.zoom, y: (r.top - p.top) / app.zoom, width: r.width / app.zoom, height: r.height / app.zoom };
      }), x, y);
      if (field) { if (!field.el.disabled) field.el.click(); return; }
      // in a printed box the mark is centred and as big as the box; elsewhere it goes where the click was, text size
      const box = boxNear(await printedBoxes(d, page), x, y);
      const stroke = app.color === '#e53935' ? '#111111' : app.color;
      const shapes = box ? markShapes(tool, box.x + box.width / 2, box.y + box.height / 2, Math.min(box.width, box.height) * 0.8, stroke) : markShapes(tool, x, y, Math.max(6, app.fontSize * 0.75), stroke);
      const r = await run('add_shapes', { doc: d.id, pages: String(page), shapes }, { quiet: true });
      // the page's boxes are still where they were: no need to look for them again
      const now = activeDoc();
      if (!r.isError && now?.id === d.id && printed?.key === `${d.id}:${d.version}:${page}`) printed.key = `${now.id}:${now.version}:${page}`;
      return;
    }
    case 'text':
      return inlineText(v, x, y);
    case 'note': {
      const text = await ask(t.noteText, '', '', true);
      if (text) await run('add_note', { page, x, y, text, color: app.color === '#e53935' ? '#ffd400' : app.color }, { quiet: true });
      return;
    }
    case 'stamp':
      return stampDialog(page, x, y);
    case 'caret': {
      // an insertion mark under the line, its tip at the place clicked; what is to be inserted is its comment
      const text = await ask(t.caretText, '', '', true);
      if (text === null) return;
      await run('add_shape_annotation', { page, shapes: [{ type: 'caret', x: x - 5, y, width: 10, height: 11, stroke: app.color, text: text.trim() }] }, { quiet: true });
      return;
    }
    case 'polygon':
      return polygonClick(page, v.el, v.w, v.h, x, y);
    case 'area':
      return areaClick(page, v.el, v.w, v.h, x, y);
    case 'eraser': {
      const d = activeDoc();
      if (!d) return;
      const list = (await annotations.listAnnotations(d.bytes, String(page))).filter((a: any) => a.type !== 'Widget' && a.type !== 'Popup');
      const hit = list.reverse().find((a: any) => a.rect && x >= a.rect.x - 3 && x <= a.rect.x + a.rect.width + 3 && y >= a.rect.y - 3 && y <= a.rect.y + a.rect.height + 3);
      if (!hit) return toast(lang === 'tr' ? 'Burada silinecek açıklama yok (sayfa içeriği için Beyazlat / Karart kullanın).' : 'No annotation here (use White-out / Redact for page content).');
      await run('remove_annotations', { pages: String(page), indices: [hit.index] }, { quiet: true });
    }
  }
}

function inlineText(v: PageView, x: number, y: number) {
  const ta = h('textarea', {
    class: 'inline-text', placeholder: t.typeText,
    style: { left: `${x * app.zoom}px`, top: `${y * app.zoom}px`, fontSize: `${app.fontSize * app.zoom}px`, color: app.color, width: `${Math.min(320, (v.w - x) * app.zoom)}px`, height: `${app.fontSize * app.zoom * 1.6}px` },
  }) as HTMLTextAreaElement;
  v.el.append(ta);
  setTimeout(() => ta.focus());
  let done = false;
  const commit = async () => {
    if (done) return;
    done = true;
    const text = ta.value.replace(/\s+$/, '');
    const width = ta.offsetWidth / app.zoom;
    ta.remove();
    if (text) await run('add_text', { pages: String(v.n), text, x, y, size: app.fontSize, color: app.color, maxWidth: text.includes('\n') ? undefined : undefined, ...(width > 40 && /\s/.test(text) && text.length * app.fontSize * 0.5 > width ? { maxWidth: width } : {}) }, { quiet: true });
  };
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void commit(); }
    if (e.key === 'Escape') { done = true; ta.remove(); }
    e.stopPropagation();
  });
  ta.addEventListener('blur', () => void commit());
}

/* ------------------------------------------------------------------ edit existing text (edit mode only) */

interface TextLine { text: string; rect: Rect }

/** The selected text of a page's text layer, one entry per visual line (page points). */
function textLines(range: Range, pageEl: HTMLElement): TextLine[] {
  const layer = pageEl.querySelector('.textLayer');
  if (!layer) return [];
  const box = pageEl.getBoundingClientRect();
  const pieces: { text: string; x: number; y: number; w: number; h: number }[] = [];
  const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    if (!range.intersectsNode(n)) continue;
    const s = n === range.startContainer ? range.startOffset : 0;
    const e = n === range.endContainer ? range.endOffset : n.length;
    if (e <= s) continue;
    const sub = document.createRange();
    sub.setStart(n, s);
    sub.setEnd(n, e);
    const r = sub.getBoundingClientRect();
    if (r.width < 0.5 || r.height < 0.5) continue;
    pieces.push({ text: n.data.slice(s, e), x: (r.left - box.left) / app.zoom, y: (r.top - box.top) / app.zoom, w: r.width / app.zoom, h: r.height / app.zoom });
  }
  pieces.sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2));
  const rows: (typeof pieces)[] = [];
  for (const p of pieces) {
    const row = rows.find((r) => Math.abs(r[0].y + r[0].h / 2 - (p.y + p.h / 2)) < Math.min(r[0].h, p.h) * 0.5);
    if (row) row.push(p); else rows.push([p]);
  }
  return rows.map((row) => {
    row.sort((a, b) => a.x - b.x);
    let text = '', end = -Infinity;
    for (const p of row) {
      if (text && p.x - end > p.h * 0.2 && !/\s$/.test(text) && !/^\s/.test(p.text)) text += ' ';
      text += p.text;
      end = Math.max(end, p.x + p.w);
    }
    const x = Math.min(...row.map((p) => p.x)), y = Math.min(...row.map((p) => p.y));
    const rect = { x: round(x), y: round(y), width: round(end - x), height: round(Math.max(...row.map((p) => p.y + p.h)) - y) };
    return { text: text.replace(/\s+/g, ' ').trim(), rect };
  }).filter((l) => l.text).sort((a, b) => a.rect.y - b.rect.y);
}

/** Edit mode, plain click: edit the line (one column of it) under the pointer. */
function onEditClick(e: MouseEvent, v: PageView) {
  if (app.tool !== 'edittext' || e.button !== 0 || (e.target as HTMLElement).closest('.edit-text')) return;
  const sel = document.getSelection();
  if (sel && !sel.isCollapsed) return; // a drag selection: handled by readSelection
  const layer = v.el.querySelector('.textLayer');
  if (!layer) return;
  const all = document.createRange();
  all.selectNodeContents(layer);
  const [x, y] = pt(e, v);
  // every piece of text on the page as its own "line" of words, then the row under the pointer
  const words = textLines(all, v.el); // rows of the whole page
  const row = words.find((l) => y >= l.rect.y - 1 && y <= l.rect.y + l.rect.height + 1);
  if (!row) return;
  // a row may cross columns: keep only the segment under the pointer (split at wide gaps)
  const segs = rowSegments(layer, v, row.rect);
  const seg = segs.find((s) => x >= s.rect.x - 2 && x <= s.rect.x + s.rect.width + 2);
  if (!seg?.text) return;
  if (!seg.stacked) return editLines(v, [seg]);
  // pieces on top of each other: an earlier edit covered old text there; show only what can be seen
  const doc = activeDoc(), bytes = doc?.bytes;
  if (!bytes) return;
  void textedit.visibleText(bytes, v.n, seg.rect).catch(() => undefined).then((text) => { if (activeDoc() === doc && doc?.bytes === bytes && app.tool === 'edittext' && !v.el.querySelector('.edit-text')) editLines(v, [{ ...seg, text: text || seg.text }]); });
}

/** Split one visual row of the text layer into segments separated by column-sized gaps. */
function rowSegments(layer: Element, v: PageView, row: Rect): (TextLine & { stacked?: boolean })[] {
  const box = v.el.getBoundingClientRect();
  const pieces: { text: string; x: number; y: number; w: number; h: number }[] = [];
  const walker = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    const sub = document.createRange();
    sub.selectNodeContents(n);
    const r = sub.getBoundingClientRect();
    if (r.width < 0.5 || r.height < 0.5) continue;
    const p = { text: n.data, x: (r.left - box.left) / app.zoom, y: (r.top - box.top) / app.zoom, w: r.width / app.zoom, h: r.height / app.zoom };
    const cy = p.y + p.h / 2;
    if (cy >= row.y && cy <= row.y + row.height) pieces.push(p);
  }
  pieces.sort((a, b) => a.x - b.x);
  const segs: (TextLine & { stacked?: boolean })[] = [];
  let cur: typeof pieces = [];
  const flush = () => {
    if (!cur.length) return;
    let text = '', end = -Infinity, stacked = false;
    for (const p of cur) {
      if (p.text.trim() && end - p.x > p.h * 0.4) stacked = true;
      if (text && p.x - end > p.h * 0.2 && !/\s$/.test(text) && !/^\s/.test(p.text)) text += ' ';
      text += p.text;
      end = Math.max(end, p.x + p.w);
    }
    const x = cur[0].x, y = Math.min(...cur.map((p) => p.y));
    segs.push({ ...(stacked ? { stacked } : {}), text: text.replace(/\s+/g, ' ').trim(), rect: { x: round(x), y: round(y), width: round(end - x), height: round(Math.max(...cur.map((p) => p.y + p.h)) - y) } });
    cur = [];
  };
  // a drawn vertical line between two pieces (a table or title-block cell border) also ends a segment
  const canvas = v.el.querySelector('canvas.pdf') as HTMLCanvasElement | null;
  let px: Uint8ClampedArray | undefined, cw = 0, ch = 0, k = 1;
  try {
    const c2 = canvas?.getContext('2d', { willReadFrequently: true });
    if (canvas && c2) { cw = canvas.width; ch = canvas.height; k = cw / v.w; px = c2.getImageData(0, 0, cw, ch).data; }
  } catch { px = undefined; }
  const ruled = (x0: number, x1: number, y0: number, y1: number) => {
    if (!px) return false;
    const ya = Math.max(0, Math.round(y0 * k)), yb = Math.min(ch - 1, Math.round(y1 * k));
    for (let x = Math.max(0, Math.round(x0 * k)); x <= Math.min(cw - 1, Math.round(x1 * k)); x++) {
      let dark = 0;
      for (let y = ya; y <= yb; y++) {
        const i = (y * cw + x) * 4;
        if (px[i] * 0.3 + px[i + 1] * 0.59 + px[i + 2] * 0.11 < 140) dark++;
      }
      if (yb > ya && dark >= (yb - ya + 1) * 0.85) return true;
    }
    return false;
  };
  let end = -Infinity;
  for (const p of pieces) {
    const gap = p.x - end;
    if (cur.length && (gap > Math.max(p.h, 6) * 1.5 || (gap > 0.8 && ruled(end + 0.2, p.x - 0.2, row.y, row.y + row.height)))) flush();
    cur.push(p);
    end = Math.max(end, p.x + p.w);
  }
  flush();
  return segs;
}

/** An in-place editor over the given lines, with a format bar; Enter applies the changes with replace_text, Esc cancels. */
function editLines(v: PageView, lines: TextLine[]) {
  v.el.querySelectorAll('.edit-text, .fmtbar').forEach((x) => x.remove());
  const tr = lang === 'tr';
  const x = Math.min(...lines.map((l) => l.rect.x)), y = Math.min(...lines.map((l) => l.rect.y));
  const x2 = Math.max(...lines.map((l) => l.rect.x + l.rect.width)), y2 = Math.max(...lines.map((l) => l.rect.y + l.rect.height));
  const lh = (y2 - y) / lines.length;
  const fs = Math.max(6, Math.min(...lines.map((l) => l.rect.height)) * 0.82);
  const ta = h('textarea', {
    class: 'inline-text edit-text', spellcheck: false,
    style: { left: `${(x - 2) * app.zoom}px`, top: `${(y - 2) * app.zoom}px`, width: `${(x2 - x + 24) * app.zoom}px`, height: `${(y2 - y + 4) * app.zoom}px`, fontSize: `${fs * app.zoom}px`, lineHeight: `${lh * app.zoom}px` },
  }) as HTMLTextAreaElement;
  ta.value = lines.map((l) => l.text).join('\n');
  // the format bar: what is not chosen stays as the page has it
  const fmt: TextFormat = {};
  const same = tr ? 'Aynı' : 'Same';
  const font = h('select', { title: tr ? 'Yazı tipi' : 'Font', 'aria-label': tr ? 'Yazı tipi' : 'Font', onchange: () => { fmt.font = font.value || undefined; look(); } }, h('option', { value: '' }, same), ...FONT_CHOICES.map((f) => h('option', { value: f }, f))) as HTMLSelectElement;
  const size = h('input', { type: 'number', min: '2', max: '400', step: '0.5', placeholder: same, title: tr ? 'Boyut (pt)' : 'Size (pt)', 'aria-label': tr ? 'Boyut' : 'Size', oninput: () => { const n = Number(size.value); fmt.size = size.value && Number.isFinite(n) ? n : undefined; look(); } }) as HTMLInputElement;
  const tri = (label: string, name: string, key: 'bold' | 'italic') => {
    const b = h('button', { type: 'button', class: `fmt-${key}`, title: name, 'aria-label': name, 'aria-pressed': 'mixed', onmousedown: (e: Event) => e.preventDefault(), onclick: () => { fmt[key] = nextTri(fmt[key]); b.setAttribute('aria-pressed', fmt[key] === undefined ? 'mixed' : String(fmt[key])); look(); } }, label);
    return b;
  };
  const color = h('input', { type: 'color', value: '#000000', title: tr ? 'Renk' : 'Colour', 'aria-label': tr ? 'Renk' : 'Colour', oninput: () => { fmt.color = color.value; color.classList.add('set'); look(); } }) as HTMLInputElement;
  const aligns = (['left', 'center', 'right'] as const).map((a) => h('button', { type: 'button', class: 'fmt-align', 'data-align': a, title: tr ? { left: 'Sola hizala', center: 'Ortala', right: 'Sağa hizala' }[a] : { left: 'Align left', center: 'Centre', right: 'Align right' }[a], 'aria-pressed': String(a === 'left'), onmousedown: (e: Event) => e.preventDefault(), onclick: () => { fmt.align = a; look(); } }, { left: '⇤', center: '↔', right: '⇥' }[a]));
  aligns.forEach((b) => b.addEventListener('click', () => aligns.forEach((q) => q.setAttribute('aria-pressed', String(q === b)))));
  const bar = h('div', { class: 'fmtbar', role: 'toolbar', 'aria-label': tr ? 'Metin biçimi' : 'Text format', style: { left: `${(x - 2) * app.zoom}px`, top: `${Math.max(0, (y - 2) * app.zoom - 34)}px` } },
    font, size, tri('K', tr ? 'Kalın' : 'Bold', 'bold'), tri('İ', tr ? 'İtalik' : 'Italic', 'italic'), color, ...aligns,
    h('button', { type: 'button', class: 'fmt-ok', title: tr ? 'Uygula (Enter)' : 'Apply (Enter)', onmousedown: (e: Event) => e.preventDefault(), onclick: () => { void commit(); } }, '✓'));
  // the editor shows the chosen format as closely as the browser can
  function look() {
    ta.style.fontFamily = fmt.font === 'Times' ? 'serif' : fmt.font === 'Courier' ? 'monospace' : fmt.font ? 'sans-serif' : '';
    ta.style.fontWeight = fmt.bold === undefined ? '' : fmt.bold ? '700' : '400';
    ta.style.fontStyle = fmt.italic === undefined ? '' : fmt.italic ? 'italic' : 'normal';
    ta.style.color = fmt.color ?? '';
    ta.style.textAlign = fmt.align ?? '';
    if (fmt.size) { ta.style.fontSize = `${fmt.size * app.zoom}px`; ta.style.lineHeight = `${Math.max(lh, fmt.size * 1.2) * app.zoom}px`; }
    grow();
  }
  v.el.append(bar, ta);
  setTimeout(() => { ta.focus(); ta.select(); });
  const grow = () => { ta.style.height = 'auto'; ta.style.height = `${Math.max(ta.scrollHeight, (y2 - y + 4) * app.zoom)}px`; ta.style.width = `${Math.max(ta.scrollWidth + 4, (x2 - x + 24) * app.zoom)}px`; };
  ta.addEventListener('input', grow);
  let done = false;
  const close = () => { done = true; ta.remove(); bar.remove(); };
  const commit = async () => {
    if (done) return;
    const typed = ta.value;
    close();
    const steps = editSteps(lines, typed, v.n, fmt);
    if (!steps.length) return;
    const r = steps.length === 1 ? await run(steps[0].tool, steps[0].args, { quiet: true }) : await run('run_pipeline', { steps }, { quiet: true });
    // say so when the result is not simply the old line with new words
    if (!r.isError) editWarning(r);
  };
  const keys = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void commit(); }
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    e.stopPropagation();
  };
  ta.addEventListener('keydown', keys);
  bar.addEventListener('keydown', keys);
  // leaving the editor applies it; moving between the text and its format bar does not
  const left = (e: FocusEvent) => { const to = e.relatedTarget as Node | null; if (to && (to === ta || bar.contains(to))) return; void commit(); };
  ta.addEventListener('blur', left);
  bar.addEventListener('focusout', left);
  for (const ev of ['pointerdown', 'mousedown', 'click'] as const) bar.addEventListener(ev, (e) => e.stopPropagation());
}

/** Drop points closer than 0.8 pt to keep ink paths small. */
function simplify(pts: [number, number][]): [number, number][] {
  const out: [number, number][] = [pts[0]];
  for (const p of pts.slice(1)) {
    const l = out[out.length - 1];
    if (Math.hypot(p[0] - l[0], p[1] - l[1]) >= 0.8) out.push(p);
  }
  return out.length > 1 ? out : pts;
}

/* ------------------------------------------------------------------ signature pad */

export function signaturePad(kind: 'signature' | 'initials' = 'signature'): Promise<Uint8Array | null> {
  return new Promise((resolve) => {
    const W = 460, H = 180;
    const c = h('canvas', { class: 'sigpad', width: W * 2, height: H * 2, style: { width: `${W}px`, height: `${H}px` } }) as HTMLCanvasElement;
    const g = c.getContext('2d')!;
    g.scale(2, 2);
    g.lineWidth = 2.4;
    g.lineCap = 'round';
    g.lineJoin = 'round';
    g.strokeStyle = app.color === '#e53935' ? '#1a237e' : app.color;
    let drawing = false, any = false;
    let minX = W, minY = H, maxX = 0, maxY = 0;
    const p = (e: PointerEvent) => { const b = c.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; };
    c.addEventListener('pointerdown', (e) => { drawing = true; c.setPointerCapture(e.pointerId); const [x, y] = p(e); g.beginPath(); g.moveTo(x, y); });
    c.addEventListener('pointermove', (e) => {
      if (!drawing) return;
      const [x, y] = p(e);
      g.lineTo(x, y); g.stroke();
      any = true;
      minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
    });
    c.addEventListener('pointerup', () => { drawing = false; });
    let result: Uint8Array | null = null;
    const KEY = kind === 'initials' ? 'ustapdf.initials' : 'ustapdf.signature';
    const saved = localStorage.getItem(KEY);
    const wipe = () => { g.clearRect(0, 0, W, H); any = false; minX = W; minY = H; maxX = 0; maxY = 0; };
    const useAll = (x: number, y: number, w: number, hh: number) => { any = true; minX = Math.max(0, x); minY = Math.max(0, y); maxX = Math.min(W, x + w); maxY = Math.min(H, y + hh); };
    // a typed name, written in a handwriting face
    const typed = h('input', { type: 'text', placeholder: t.signType, 'aria-label': t.signType, style: { flex: '1', minWidth: '0' }, oninput: () => {
      wipe();
      const s = typed.value.trim();
      if (!s) return;
      let size = kind === 'initials' ? 96 : 64;
      const face = (px: number) => `italic ${px}px "Segoe Script", "Brush Script MT", "Lucida Handwriting", "Apple Chancery", cursive`;
      g.font = face(size);
      while (size > 18 && g.measureText(s).width > W - 30) { size -= 4; g.font = face(size); }
      const w = g.measureText(s).width;
      g.fillStyle = g.strokeStyle as string; g.textBaseline = 'middle';
      g.fillText(s, (W - w) / 2, H / 2);
      useAll((W - w) / 2 - 6, H / 2 - size * 0.8, w + 12, size * 1.6);
    } }) as HTMLInputElement;
    const fromImage = async () => {
      const [f] = await pickFiles('image/png,image/jpeg,.png,.jpg,.jpeg');
      if (!f) return;
      const img = new Image(), url = URL.createObjectURL(f);
      try {
        await new Promise((ok, bad) => { img.onload = ok; img.onerror = bad; img.src = url; });
        wipe(); typed.value = '';
        const k = Math.min((W - 20) / img.width, (H - 20) / img.height), w = img.width * k, hh = img.height * k;
        g.drawImage(img, (W - w) / 2, (H - hh) / 2, w, hh);
        useAll((W - w) / 2, (H - hh) / 2, w, hh);
      } catch { toast(t.signImageBad, true); } finally { URL.revokeObjectURL(url); }
    };
    const body = h('div', { style: { display: 'grid', gap: '8px' } }, h('span', {}, kind === 'initials' ? t.signInitialsHere : t.signHere), c,
      h('div', { class: 'row' }, typed, h('button', { onclick: () => { void fromImage(); } }, t.signFromImage)),
      h('div', { class: 'row' },
        h('button', { onclick: () => { wipe(); typed.value = ''; } }, t.clearPad),
        saved ? h('button', { onclick: async () => { result = Uint8Array.from(atob(saved), (ch) => ch.charCodeAt(0)); (body.closest('.modal')?.querySelector('.primary') as HTMLElement)?.click(); } }, kind === 'initials' ? t.signUseSavedInitials : t.signUseSaved) : null,
        saved ? h('button', { onclick: (e: Event) => { localStorage.removeItem(KEY); (e.currentTarget as HTMLElement).previousElementSibling?.remove(); (e.currentTarget as HTMLElement).remove(); } }, t.signForget) : null));
    void modal(kind === 'initials' ? t.t_initials : t.t_signature, body, [
      { label: t.close },
      {
        label: t.useSignature, primary: true,
        onClick: async () => {
          if (result) return;
          if (!any) return false;
          // crop to the ink
          const pad = 6;
          const sx = Math.max(0, minX - pad) * 2, sy = Math.max(0, minY - pad) * 2;
          const sw = Math.min(W * 2 - sx, (maxX - minX + pad * 2) * 2), sh = Math.min(H * 2 - sy, (maxY - minY + pad * 2) * 2);
          const out = document.createElement('canvas');
          out.width = sw; out.height = sh;
          out.getContext('2d')!.drawImage(c, sx, sy, sw, sh, 0, 0, sw, sh);
          const blob: Blob = await new Promise((r) => out.toBlob((b) => r(b!), 'image/png'));
          result = new Uint8Array(await blob.arrayBuffer());
          try { let bin = ''; for (const x of result) bin += String.fromCharCode(x); localStorage.setItem(KEY, btoa(bin)); } catch { /* quota */ }
        },
      },
    ]).then(() => resolve(result));
  });
}

/* ------------------------------------------------------------------ 3D */

async function place3dModel(page: number, r?: Rect) {
  const [f] = await pickFiles('.stl,.obj,.gltf,.glb,.ply,.u3d,.prc');
  if (!f) return;
  const bytes = await fileBytes(f);
  const res = await run('add_3d_model', { page, base64: toBase64(bytes), name: f.name, ...(r ?? {}) });
  if (res.isError) return;
  // render a real poster (what other PDF readers show) from the model with three.js
  const d = activeDoc();
  if (!d) return;
  try {
    const models = (await m3d.list3dModels(d.bytes, String(page))).filter((m) => m.kind === 'ustapdf');
    const m = models[models.length - 1];
    if (!m) return;
    const { renderPoster } = await import('./viewer3d');
    const png = await renderPoster(bytes, f.name, m.rect.width * 2, m.rect.height * 2);
    if (png) await ws.mutate(d.id, '3D poster', (b) => m3d.setModelPoster(b, page, m.index, png), 'ui');
  } catch (e) {
    console.warn('poster', e);
  }
}

const badgeCache = new Map<string, m3d.Model3DInfo[]>();

async function show3dBadges(d: DocEntry, seq: number) {
  const key = `${d.id}:${d.version}`;
  let list = badgeCache.get(key);
  if (!list) {
    try { list = await m3d.list3dModels(d.bytes); } catch { list = []; }
    badgeCache.clear();
    badgeCache.set(key, list);
  }
  if (seq !== buildSeq) return;
  for (const m of list) {
    const v = views[m.page - 1];
    if (!v) continue;
    const at = toView(v, m.rect);
    const badge = h('div', { class: 'model3d-badge', style: { left: `${at.x * app.zoom + 6}px`, top: `${at.y * app.zoom + 6}px` } },
      h('button', { title: `${m.name} (${m.format.toUpperCase()})`, onclick: () => void openModel(v, m) }, `⟳ ${t.view3d}`));
    v.el.append(badge);
  }
}

async function openModel(v: PageView, m: m3d.Model3DInfo) {
  const d = activeDoc();
  if (!d) return;
  if (m.format === 'prc') {
    toast(lang === 'tr' ? 'Bu, PDF içine gömülü PRC (CAD) 3B içerik: UstaPDF henüz gösteremiyor. Dışa aktarabilir veya Acrobat ile görüntüleyebilirsiniz.' : 'This is PRC (CAD) PDF 3D content, which UstaPDF cannot show yet. You can export it or view it in Acrobat.');
    return;
  }
  busy(true);
  let got: Awaited<ReturnType<typeof m3d.get3dModel>>;
  try { got = await m3d.get3dModel(d.bytes, m.page, m.index); } finally { busy(false); }
  v.el.querySelector('.model3d')?.remove();
  const at = toView(v, m.rect);
  const box = h('div', { class: 'model3d', style: { left: `${at.x * app.zoom}px`, top: `${at.y * app.zoom}px`, width: `${at.width * app.zoom}px`, height: `${at.height * app.zoom}px` } }) as HTMLDivElement;
  v.el.append(box);
  open3dViewer(box, got.bytes, m.name, {
    camera: m.camera, views: got.views, first: got.first, frame: m.rect,
    onClose: () => box.remove(),
    onPoster: m.kind === 'ustapdf' ? async (png, camera) => {
      await ws.mutate(d.id, '3D poster', (b) => m3d.setModelPoster(b, m.page, m.index, png, camera), 'ui');
      toast(t.done);
    } : undefined,
  });
}
