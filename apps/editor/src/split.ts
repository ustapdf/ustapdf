/*
 * Split view: a second look at the open document under the page, with its own place and zoom, so that
 * two parts of a long document can be seen together. The lower view is for reading; editing happens above.
 */
import { activeDoc, drawing, getPdf } from './app';
import { pdfjs, ws } from './host';
import { lang } from './i18n';
import { h } from './ui';

const L = (tr: string, en: string) => (lang === 'tr' ? tr : en);
const KEY = 'ustapdf.split';
/** Pixels one page may take in the lower view. */
const MAX_PIXELS = 8e6;

let wrap: HTMLElement | undefined;
let pane: HTMLElement | undefined, body: HTMLElement | undefined, pageBox: HTMLInputElement | undefined, total: HTMLElement | undefined;
let io: IntersectionObserver | undefined;
let shown: { id: string; version: number; zoom: number; width: number } | undefined;
/** 0: fit the width of the view; otherwise the chosen scale */
let zoom = 0;
let token = 0, timer = 0;
let off: (() => void) | undefined;

export const splitOn = () => !!pane;

export function mountSplit(viewwrap: HTMLElement) {
  wrap = viewwrap;
  if (localStorage.getItem(KEY)) toggleSplit(true);
}

/** The scale that fits the widest page into the view. */
export const fitScale = (viewWidth: number, pageWidth: number) => Math.max(0.1, (viewWidth - 28) / Math.max(1, pageWidth));

async function render(keepPlace = true) {
  const d = activeDoc();
  if (!pane || !body) return;
  const mine = ++token;
  if (!d) { io?.disconnect(); body.replaceChildren(); shown = undefined; if (total) total.textContent = ''; return; }
  const pdf = await getPdf(d).catch(() => undefined);
  if (!pdf || mine !== token || !body) return;
  // the widest page decides the scale that fits
  const base: { width: number; height: number }[] = [];
  for (let n = 1; n <= pdf.numPages; n++) { const v = (await pdf.getPage(n)).getViewport({ scale: 1 }); base.push({ width: v.width, height: v.height }); if (mine !== token || !body) return; }
  const k = zoom || fitScale(body.clientWidth, Math.max(...base.map((b) => b.width)));
  if (shown && shown.id === d.id && shown.version === d.version && shown.zoom === k && shown.width === body.clientWidth) return;
  const sameDoc = shown?.id === d.id;
  const at = sameDoc && keepPlace && body.scrollHeight ? body.scrollTop / body.scrollHeight : 0;
  io?.disconnect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const els: HTMLElement[] = [];
  base.forEach((b, i) => els.push(h('div', { class: 'spage', 'data-page': String(i + 1), style: { width: `${Math.floor(b.width * k)}px`, height: `${Math.floor(b.height * k)}px` } })));
  io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const el = e.target as HTMLElement;
      if (!e.isIntersecting || el.dataset.done) continue;
      el.dataset.done = '1';
      void (async () => {
        const page = await (await getPdf(d)).getPage(Number(el.dataset.page)); // (a page given up takes the document's worker with it)
        const vp1 = page.getViewport({ scale: k });
        const s = Math.min(dpr, Math.sqrt(MAX_PIXELS / Math.max(1, vp1.width * vp1.height)));
        const vp = page.getViewport({ scale: k * s });
        const canvas = h('canvas', {}) as HTMLCanvasElement;
        canvas.width = Math.max(1, Math.floor(vp.width)); canvas.height = Math.max(1, Math.floor(vp.height));
        try { await drawing(d, page.pageNumber, () => page.render({ canvas, canvasContext: canvas.getContext('2d')!, viewport: vp, annotationMode: pdfjs.AnnotationMode.ENABLE })).promise; } catch { delete el.dataset.done; return; }
        if (mine === token) el.replaceChildren(canvas);
      })();
    }
  }, { root: body, rootMargin: '400px 0px' });
  body.replaceChildren(...els);
  for (const el of els) io.observe(el);
  shown = { id: d.id, version: d.version, zoom: k, width: body.clientWidth };
  body.scrollTop = at * body.scrollHeight;
  if (total) total.textContent = `/ ${pdf.numPages}`;
  track();
}

/** The page at the top of the lower view. */
function track() {
  if (!body || !pageBox || document.activeElement === pageBox) return;
  const top = body.scrollTop + 8;
  let n = 1;
  for (const el of body.children as unknown as HTMLElement[]) { if (el.offsetTop - body.offsetTop <= top) n = Number(el.dataset.page); else break; }
  pageBox.value = String(n);
}

function go(n: number) {
  const el = body?.querySelector(`[data-page="${n}"]`) as HTMLElement | null;
  if (el && body) body.scrollTop = el.offsetTop - body.offsetTop - 6;
}

const later = () => { clearTimeout(timer); timer = window.setTimeout(() => void render(), 150); };

export function toggleSplit(on = !pane) {
  if (!wrap || on === !!pane) return;
  if (!on) {
    token++; io?.disconnect(); off?.(); off = undefined;
    wrap.querySelectorAll('.splitbar, .splitpane').forEach((x) => x.remove());
    wrap.classList.remove('split');
    pane = body = pageBox = total = undefined; shown = undefined;
    window.removeEventListener('resize', later);
    localStorage.removeItem(KEY);
    return;
  }
  const w = wrap;
  const saved = Number(localStorage.getItem(KEY));
  w.style.setProperty('--split', `${saved >= 80 ? saved : Math.round(w.clientHeight * 0.4) || 260}px`);
  const bar = h('div', { class: 'splitbar', role: 'separator', 'aria-orientation': 'horizontal', title: L('Sürükleyerek boyutlandırın', 'Drag to resize') });
  bar.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    bar.setPointerCapture?.(e.pointerId);
    const y0 = e.clientY, h0 = pane!.getBoundingClientRect().height;
    const move = (m: PointerEvent) => { const v = Math.round(Math.min(w.clientHeight - 120, Math.max(80, h0 - (m.clientY - y0)))); w.style.setProperty('--split', `${v}px`); localStorage.setItem(KEY, String(v)); };
    const up = () => { bar.removeEventListener('pointermove', move); bar.removeEventListener('pointerup', up); later(); };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', up);
  });
  pageBox = h('input', { type: 'text', inputmode: 'numeric', 'aria-label': L('Sayfa', 'Page'), onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') { const n = parseInt(pageBox!.value, 10); pageBox!.blur(); if (n) go(n); } e.stopPropagation(); } }) as HTMLInputElement;
  total = h('span', {});
  const scale = (by: number) => () => { zoom = Math.min(6, Math.max(0.2, (shown?.zoom ?? 1) * by)); void render(); };
  body = h('div', { class: 'splitbody', tabindex: '0', onscroll: track });
  pane = h('div', { class: 'splitpane', 'aria-label': L('İkinci görünüm', 'Second view') },
    h('div', { class: 'splithead' },
      h('strong', {}, L('İkinci görünüm', 'Second view')), pageBox, total,
      h('button', { title: L('Uzaklaştır', 'Zoom out'), 'aria-label': L('Uzaklaştır', 'Zoom out'), onclick: scale(1 / 1.2) }, '−'),
      h('button', { title: L('Yakınlaştır', 'Zoom in'), 'aria-label': L('Yakınlaştır', 'Zoom in'), onclick: scale(1.2) }, '+'),
      h('button', { title: L('Genişliğe sığdır', 'Fit width'), onclick: () => { zoom = 0; void render(); } }, L('Sığdır', 'Fit')),
      h('span', { style: { flex: '1' } }),
      h('button', { title: L('Bölünmüş görünümü kapat', 'Close the split view'), 'aria-label': L('Kapat', 'Close'), onclick: () => toggleSplit(false) }, '×')),
    body);
  w.classList.add('split');
  w.append(bar, pane);
  if (!localStorage.getItem(KEY)) localStorage.setItem(KEY, String(parseInt(w.style.getPropertyValue('--split'), 10) || 260));
  off = ws.on(later);
  window.addEventListener('resize', later);
  void render(false);
}
