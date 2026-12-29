/* Rulers, grid and guides over the page view. Guides are dragged out of a ruler and belong to a page; they and the
 * grid are drawing aids only: nothing of them is written to the PDF. */
import { app, activeDoc } from './app';
import { t } from './i18n';
import { ws } from './host';
import { h, toast } from './ui';
import { currentView, eachView, fromView, pageAtPoint, toView } from './viewer';
import { unit } from './prefs';
import { rulerSteps, UNITS } from './units';
let corner: HTMLElement | undefined;

type Aid = 'ruler' | 'grid' | 'guides' | 'snap';
const PT = 72 / 25.4; // points per millimetre
const GRID = 5 * PT;
const SIZE = 20;

const saved = (k: Aid, def: boolean) => { const v = localStorage.getItem(`ustapdf.${k}`); return v === null ? def : v === '1'; };
export const aids: Record<Aid, boolean> = { ruler: saved('ruler', false), grid: saved('grid', false), guides: saved('guides', true), snap: saved('snap', true) };

/** pos: distance in points from the page's left (axis v) or top (axis h), in the unrotated view */
interface Guide { page: number; axis: 'h' | 'v'; pos: number }
const guides = new Map<string, Guide[]>();
ws.on((e) => { if (e.type === 'closed') guides.delete(e.id); });
const ofDoc = () => { const d = activeDoc(); return (d && guides.get(d.id)) || []; };
export const hasGuides = () => ofDoc().length > 0;

let wrap: HTMLElement;
let viewer: HTMLElement;
let top: HTMLCanvasElement;
let left: HTMLCanvasElement;
let pointer: [number, number] | undefined;
let raf = 0;

export function mountRulers(wrapEl: HTMLElement, viewerEl: HTMLElement) {
  wrap = wrapEl; viewer = viewerEl;
  top = h('canvas', { class: 'ruler top', title: t.rulerTip }) as HTMLCanvasElement;
  left = h('canvas', { class: 'ruler left', title: t.rulerTip }) as HTMLCanvasElement;
  wrap.append(top, left, corner = h('div', { class: 'rulercorner' }, UNITS[unit()].label));
  top.addEventListener('pointerdown', (e) => dragGuide(e, 'h'));
  left.addEventListener('pointerdown', (e) => dragGuide(e, 'v'));
  viewer.addEventListener('scroll', redraw, { passive: true });
  viewer.addEventListener('pointermove', (e) => { pointer = [e.clientX, e.clientY]; if (aids.ruler) redraw(); }, { passive: true });
  viewer.addEventListener('pointerleave', () => { pointer = undefined; redraw(); });
  new ResizeObserver(redraw).observe(wrap);
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', redraw);
  apply();
}

function apply() {
  wrap.classList.toggle('rulers', aids.ruler);
  wrap.classList.toggle('showgrid', aids.grid);
  wrap.classList.toggle('noguides', !aids.guides);
  redraw();
}

export function toggleAid(k: Aid, on = !aids[k]) {
  aids[k] = on;
  localStorage.setItem(`ustapdf.${k}`, on ? '1' : '0');
  apply();
  app.viewChanged();
}

export function clearGuides() {
  const d = activeDoc();
  if (d) guides.delete(d.id);
  drawGuides();
  app.viewChanged();
}

/* ------------------------------------------------------------------ rulers */

export function redraw() {
  if (!aids.ruler || raf) return;
  raf = requestAnimationFrame(() => { raf = 0; draw(top, true); draw(left, false); });
}

function draw(c: HTMLCanvasElement, horizontal: boolean) {
  const box = c.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  if (!box.width || !box.height) return;
  c.width = Math.round(box.width * dpr); c.height = Math.round(box.height * dpr);
  const g = c.getContext('2d')!;
  const css = getComputedStyle(wrap), col = (n: string) => css.getPropertyValue(n).trim();
  g.scale(dpr, dpr);
  const len = horizontal ? box.width : box.height;
  g.fillStyle = col('--bg'); g.fillRect(0, 0, box.width, box.height);
  // the long axis is always x: the vertical ruler is drawn turned
  if (!horizontal) { g.translate(0, box.height); g.rotate(-Math.PI / 2); }
  const at = (px: number) => (horizontal ? px : len - px);
  const v = currentView();
  if (v) {
    const p = v.el.getBoundingClientRect();
    const o = horizontal ? p.left - box.left : p.top - box.top;
    const size = horizontal ? p.width : p.height;
    g.fillStyle = col('--panel');
    g.fillRect(Math.min(at(o), at(o + size)), 0, size, SIZE);
    const u = unit();
    if (corner && corner.textContent !== UNITS[u].label) corner.textContent = UNITS[u].label;
    const px = (app.zoom * PT * 25.4) / 72 / UNITS[u].perPoint; // pixels per unit
    const { major, parts } = rulerSteps(u, px);
    g.strokeStyle = g.fillStyle = col('--muted');
    g.font = '9px "Segoe UI", system-ui, sans-serif';
    g.beginPath();
    const step = major / parts;
    for (let i = Math.floor(-o / px / step); i <= (len - o) / px / step; i++) {
      const x = Math.round(at(o + i * step * px)) + 0.5;
      const big = i % parts === 0;
      g.moveTo(x, SIZE); g.lineTo(x, big ? 4 : i % (parts / 2) === 0 ? 12 : 15);
      if (big) g.fillText(String(Math.round(i * step * 1000) / 1000), x + 2, 10);
    }
    g.stroke();
  }
  if (pointer) {
    const x = at(horizontal ? pointer[0] - box.left : pointer[1] - box.top);
    g.strokeStyle = col('--accent'); g.beginPath(); g.moveTo(x, 0); g.lineTo(x, SIZE); g.stroke();
  }
}

/* ------------------------------------------------------------------ guides */

/** (Re)draw the guides on the pages; called after the pages were rebuilt. */
export function drawGuides() {
  const list = ofDoc();
  eachView((v) => {
    v.el.querySelectorAll('.guide').forEach((e) => e.remove());
    for (const g of list) {
      if (g.page !== v.n) continue;
      const r = toView(v, g.axis === 'h' ? { x: 0, y: g.pos, width: v.bw, height: 0 } : { x: g.pos, y: 0, width: 0, height: v.bh });
      const axis = r.height === 0 ? 'h' : 'v';
      const el = h('div', { class: `guide ${axis}`, title: t.guideTip, style: axis === 'h' ? { top: `${r.y * app.zoom}px` } : { left: `${r.x * app.zoom}px` } });
      el.addEventListener('pointerdown', (e) => dragGuide(e, axis, g));
      v.el.append(el);
    }
  });
  redraw();
}

/** Drag a new guide out of a ruler, or an existing one; dropping it outside the pages removes it. */
function dragGuide(e: PointerEvent, axis: 'h' | 'v', moving?: Guide) {
  const d = activeDoc();
  if (e.button !== 0 || !d) return;
  e.preventDefault(); e.stopPropagation();
  if (!aids.guides) toggleAid('guides', true);
  const line = h('div', { class: `guidedrag ${axis}` });
  wrap.append(line);
  const move = (m: PointerEvent) => {
    const b = wrap.getBoundingClientRect();
    pointer = [m.clientX, m.clientY];
    if (axis === 'h') line.style.top = `${m.clientY - b.top}px`; else line.style.left = `${m.clientX - b.left}px`;
    redraw();
  };
  const stop = () => {
    line.remove();
    window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', stop);
  };
  const up = (m: PointerEvent) => {
    stop();
    if (moving && Math.hypot(m.clientX - e.clientX, m.clientY - e.clientY) < 2) return;
    const list = ofDoc().filter((g) => g !== moving);
    const b = viewer.getBoundingClientRect();
    const inside = m.clientX >= b.left && m.clientX <= b.right && m.clientY >= b.top && m.clientY <= b.bottom;
    const p = inside ? pageAtPoint(m.clientX, m.clientY) : undefined;
    if (p) {
      const r = fromView(p.view, axis === 'h' ? { x: 0, y: p.y, width: p.view.w, height: 0 } : { x: p.x, y: 0, width: 0, height: p.view.h });
      list.push(r.height === 0 ? { page: p.view.n, axis: 'h', pos: r.y } : { page: p.view.n, axis: 'v', pos: r.x });
    } else if (!moving) toast(t.guideMiss);
    guides.set(d.id, list);
    drawGuides();
    app.viewChanged();
  };
  move(e);
  window.addEventListener('pointermove', move); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', stop);
}

/** A drawn point pulled to a guide within 6 pixels, else to the visible grid. */
export function snapPoint(page: number, x: number, y: number): [number, number] {
  if (!aids.snap) return [x, y];
  const near = 6 / app.zoom;
  const pull = (val: number, axis: 'h' | 'v') => {
    if (aids.guides) {
      const g = ofDoc().filter((k) => k.page === page && k.axis === axis).sort((a, b) => Math.abs(a.pos - val) - Math.abs(b.pos - val))[0];
      if (g && Math.abs(g.pos - val) <= near) return g.pos;
    }
    return aids.grid ? Math.round(val / GRID) * GRID : val;
  };
  return [Math.round(pull(x, 'v') * 100) / 100, Math.round(pull(y, 'h') * 100) / 100];
}
