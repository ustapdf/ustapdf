/* Status bar: page size and pointer position on the left, page navigation in the middle, layout and zoom on the right. */
import { app, activeDoc, type Layout } from './app';
import { pageBox, syncControls, zoomSelect, zoomSlider } from './controls';
import { t } from './i18n';
import { h, icon } from './ui';
import { unit } from './prefs';
import { lengthText, UNITS } from './units';
import { applyFit, canGo, goView, pageAtPoint, setLayout, setZoom, stepPage, viewSize } from './viewer';

/** A length in points, in the unit chosen in Preferences. */
export const mm = (pt: number) => lengthText(pt, unit(), document.documentElement.lang);

export const LAYOUTS: [Layout, string, string][] = [
  ['single', 'lSingle', t.lSingle], ['continuous', 'lCont', t.lCont], ['two', 'lTwo', t.lTwo], ['twoContinuous', 'lTwoCont', t.lTwoCont],
];

let sync: () => void = () => {};
export const syncStatus = () => { sync(); syncControls(); };

export function mountStatus(el: HTMLElement, viewer: HTMLElement) {
  const size = h('span', { class: 'ssize', title: t.pageSize });
  const pos = h('span', { class: 'spos', title: t.cursorPos });
  const btn = (ic: string, title: string, fn: () => void) => h('button', { class: 'sbtn', title, 'aria-label': title, onclick: fn }, icon(ic));
  const first = btn('first', t.firstPage, () => app.goto(1)), prev = btn('prev', t.prevPage, () => stepPage(-1));
  const next = btn('next', t.nextPage, () => stepPage(1)), last = btn('last', t.lastPage, () => app.goto(activeDoc()?.pageCount ?? 1));
  const back = btn('back', `${t.prevView} (Alt+←)`, () => void goView(-1)), fwd = btn('fwd', `${t.nextView} (Alt+→)`, () => void goView(1));
  const layouts = LAYOUTS.map(([k, ic, title]) => ({ k, b: btn(ic, title, () => setLayout(k)) }));
  const fitW = btn('fitWidth', t.fitWidth, () => applyFit('width')), fitP = btn('fitPage', t.fitPage, () => applyFit('page'));
  el.replaceChildren(
    h('div', { class: 'sleft' }, size, pos),
    h('div', { class: 'smid' }, first, prev, pageBox(), next, last, h('span', { class: 'sep' }), back, fwd),
    h('div', { class: 'sright' }, ...layouts.map((l) => l.b), h('span', { class: 'sep' }), fitW, fitP, zoomSelect(),
      btn('zoomOut', t.zoomOut, () => setZoom(app.zoom / 1.2)), zoomSlider(), btn('zoomIn', t.zoomIn, () => setZoom(app.zoom * 1.2))));
  viewer.addEventListener('pointermove', (e) => {
    const p = pageAtPoint(e.clientX, e.clientY);
    pos.textContent = p ? `X ${mm(p.x)}  Y ${mm(p.y)} ${UNITS[unit()].label}` : '';
  }, { passive: true });
  viewer.addEventListener('pointerleave', () => { pos.textContent = ''; });
  sync = () => {
    const d = activeDoc(), s = d && viewSize();
    size.textContent = s ? `${mm(s.w)} × ${mm(s.h)} ${UNITS[unit()].label}` : '';
    if (!d) pos.textContent = '';
    const off = (b: HTMLElement, v: boolean) => { (b as HTMLButtonElement).disabled = v; };
    const n = d?.pageCount ?? 0;
    off(first, !d || app.page <= 1); off(prev, !d || app.page <= 1); off(next, !d || app.page >= n); off(last, !d || app.page >= n);
    off(back, !canGo(-1)); off(fwd, !canGo(1));
    for (const l of layouts) l.b.setAttribute('aria-pressed', String(l.k === app.layout));
    fitW.setAttribute('aria-pressed', String(app.fit === 'width'));
    fitP.setAttribute('aria-pressed', String(app.fit === 'page'));
  };
  sync();
}
