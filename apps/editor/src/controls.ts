/* Page and zoom controls, used by the View tab, the status bar and (on phones) the tab row. */
import { app, activeDoc } from './app';
import { t } from './i18n';
import { applyFit, setZoom } from './viewer';
import { h } from './ui';

/** 100% is the real size: a point is 1/72 inch, a CSS pixel 1/96. */
const REAL = 96 / 72;
export const percent = () => Math.round((app.zoom / REAL) * 100);
export const setPercent = (p: number) => setZoom((p / 100) * REAL);

const syncs = new Set<() => void>();
export const syncControls = () => syncs.forEach((f) => f());

/** "3 / 14": type a page number and press Enter. */
export function pageBox(): HTMLElement {
  const inp = h('input', { class: 'pageind', title: t.page, 'aria-label': t.page, inputMode: 'numeric' }) as HTMLInputElement;
  const sync = () => {
    const d = activeDoc();
    if (document.activeElement !== inp) inp.value = d ? `${app.page} / ${d.pageCount}` : '';
    inp.disabled = !d;
  };
  inp.addEventListener('focus', () => { inp.value = String(app.page); inp.select(); });
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { const n = parseInt(inp.value, 10); inp.blur(); if (n) app.goto(Math.min(Math.max(1, n), activeDoc()?.pageCount ?? 1)); }
    if (e.key === 'Escape') inp.blur();
    e.stopPropagation();
  });
  inp.addEventListener('blur', sync);
  syncs.add(sync);
  sync();
  return inp;
}

export function zoomSelect(): HTMLElement {
  const now = h('option', { value: '', hidden: true });
  const el = h('select', { class: 'zoomsel', title: t.zoom, 'aria-label': t.zoom }, now,
    h('option', { value: 'width' }, t.fitWidth), h('option', { value: 'page' }, t.fitPage),
    ...[25, 50, 75, 100, 125, 150, 200, 300, 400].map((p) => h('option', { value: p }, `${p}%`))) as HTMLSelectElement;
  const sync = () => { now.textContent = `${percent()}%`; el.value = ''; };
  el.addEventListener('change', () => {
    if (el.value === 'width' || el.value === 'page') applyFit(el.value); else setPercent(Number(el.value));
    el.blur();
    sync();
  });
  syncs.add(sync);
  sync();
  return el;
}

/** Slider with equal steps for equal zoom ratios. */
export function zoomSlider(): HTMLElement {
  const el = h('input', { type: 'range', class: 'zoomslider', min: Math.log(20), max: Math.log(400), step: 0.01, title: t.zoom, 'aria-label': t.zoom }) as HTMLInputElement;
  const sync = () => { if (document.activeElement !== el) el.value = String(Math.log(percent())); };
  el.addEventListener('change', () => { setPercent(Math.exp(Number(el.value))); el.blur(); });
  syncs.add(sync);
  sync();
  return el;
}
