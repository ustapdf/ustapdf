/*
 * Measuring tools: a distance (drag a line) and an area (click the corners; Enter or a click on the first corner closes).
 * The result shows in a bar under the page in the user's unit, at a drawing scale that is kept (1:100 for plans);
 * it can be put on the page as a comment.
 */
import { app } from './app';
import { lang } from './i18n';
import { distance, lineAngle, parseScale, pathLength, polygonArea, realArea, realLength, scaleText, type Pt } from './measure-math';
import { polygonCloses } from './annot-hit';
import { unit } from './prefs';
import { ask, h, run } from './ui';

const L = (tr: string, en: string) => (lang === 'tr' ? tr : en);
const scale = () => parseScale(localStorage.getItem('ustapdf.scale') ?? '') ?? 1;

let bar: HTMLElement | undefined;
let mark: SVGSVGElement | undefined;
let area: { page: number; pts: Pt[]; line: SVGPolylineElement } | undefined;

function svgOn(el: HTMLElement, w: number, h_: number): SVGSVGElement {
  mark?.remove();
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'measmark');
  svg.setAttribute('viewBox', `0 0 ${w} ${h_}`);
  el.append(svg);
  mark = svg;
  return svg;
}
const node = (name: string, attrs: Record<string, string | number>) => { const n = document.createElementNS('http://www.w3.org/2000/svg', name); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v)); return n; };

function show(text: string, onAdd: () => unknown) {
  bar?.remove();
  const pickScale = async () => {
    const s = await ask(L('Çizim ölçeği (ör. 1:100)', 'Drawing scale (e.g. 1:100)'), '1:100', scaleText(scale()));
    if (s === null) return;
    const k = parseScale(s);
    if (!k) return;
    localStorage.setItem('ustapdf.scale', scaleText(k));
    again?.();
  };
  bar = h('div', { class: 'measbar', role: 'status' },
    h('strong', {}, text),
    h('button', { onclick: () => { void pickScale(); }, title: L('Çizim ölçeğini değiştir', 'Change the drawing scale') }, `${L('Ölçek', 'Scale')} ${scaleText(scale())}`),
    h('button', { onclick: () => { void onAdd(); } }, L('Sayfaya ekle', 'Put on the page')),
    h('button', { onclick: () => { void navigator.clipboard?.writeText(text); } }, L('Kopyala', 'Copy')),
    h('button', { 'aria-label': L('Kapat', 'Close'), onclick: cancelMeasure }, '×'));
  document.querySelector('.viewer')?.parentElement?.append(bar);
}
/** shows the last result again (after the scale changed) */
let again: (() => void) | undefined;

/** The distance tool: a line was dragged on a page. */
export function measureLine(page: number, el: HTMLElement, w: number, h_: number, line: number[]) {
  const a: Pt = [line[0], line[1]], b: Pt = [line[2], line[3]];
  if (distance(a, b) < 2) return;
  endArea();
  const svg = svgOn(el, w, h_);
  svg.append(node('line', { x1: a[0], y1: a[1], x2: b[0], y2: b[1] }), node('circle', { cx: a[0], cy: a[1], r: 2.5 }), node('circle', { cx: b[0], cy: b[1], r: 2.5 }));
  again = () => {
    const text = `${realLength(distance(a, b), unit(), scale(), lang)} · ${Math.round(lineAngle(a, b) * 10) / 10}°`;
    show(text, async () => {
      await run('add_shape_annotation', { page, shapes: [{ type: 'line', x1: a[0], y1: a[1], x2: b[0], y2: b[1], stroke: '#1565c0', strokeWidth: 1 }] }, { quiet: true });
      await run('add_text_box_annotation', { page, x: (a[0] + b[0]) / 2 + 4, y: (a[1] + b[1]) / 2 - 16, width: Math.max(60, text.length * 5.2), height: 14, text, size: 9, color: '#1565c0' }, { quiet: true });
      cancelMeasure();
    });
  };
  again();
}

function areaKeys(e: KeyboardEvent) {
  if (!area) return;
  if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); finishArea(); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelMeasure(); }
}
function endArea() {
  area = undefined;
  document.removeEventListener('keydown', areaKeys, true);
}
function finishArea() {
  const a = area;
  if (!a || a.pts.length < 3) return;
  endArea();
  const pts = a.pts;
  a.line.setAttribute('points', [...pts, pts[0]].map((p) => p.join(',')).join(' '));
  a.line.setAttribute('class', 'closed');
  again = () => {
    const text = `${realArea(polygonArea(pts), unit(), scale(), lang)} · ${L('çevre', 'perimeter')} ${realLength(pathLength(pts, true), unit(), scale(), lang)}`;
    show(text, async () => {
      const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
      await run('add_shape_annotation', { page: a.page, shapes: [{ type: 'polygon', points: pts, stroke: '#1565c0', strokeWidth: 1 }] }, { quiet: true });
      await run('add_text_box_annotation', { page: a.page, x: (Math.min(...xs) + Math.max(...xs)) / 2 - 40, y: (Math.min(...ys) + Math.max(...ys)) / 2 - 7, width: Math.max(80, text.length * 5.2), height: 14, text, size: 9, color: '#1565c0' }, { quiet: true });
      cancelMeasure();
    });
  };
  again();
}

/** The area tool: a click on a page adds a corner. */
export function areaClick(page: number, el: HTMLElement, w: number, h_: number, x: number, y: number) {
  if (area && (area.page !== page || !mark?.isConnected)) endArea();
  if (area && polygonCloses(area.pts, x, y, 8 / app.zoom)) return finishArea();
  if (!area) {
    bar?.remove();
    const svg = svgOn(el, w, h_);
    const line = node('polyline', {}) as SVGPolylineElement;
    svg.append(line);
    area = { page, pts: [], line };
    document.addEventListener('keydown', areaKeys, true);
  }
  area.pts.push([Math.round(x * 100) / 100, Math.round(y * 100) / 100]);
  area.line.setAttribute('points', area.pts.map((p) => p.join(',')).join(' '));
  mark?.append(node('circle', { cx: x, cy: y, r: 2.5 }));
  if (area.pts.length === 1) {
    bar = h('div', { class: 'measbar', role: 'status' }, L('Köşeleri tıklayın; Enter ya da ilk köşeye tıklamak alanı kapatır.', 'Click the corners; Enter or a click on the first corner closes the area.'));
    document.querySelector('.viewer')?.parentElement?.append(bar);
  }
}

/** Leaving the tools takes the measuring marks away. */
export function cancelMeasure() {
  endArea();
  mark?.remove(); mark = undefined;
  bar?.remove(); bar = undefined;
  again = undefined;
}
