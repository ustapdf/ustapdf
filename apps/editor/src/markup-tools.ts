/* The comment tools that draw: shapes as comments (or into the page, as Preferences say), the stamp window, polygons corner by corner. */
import { content, toBase64 } from '@ustapdf/core';
import { app } from './app';
import { lang, t } from './i18n';
import { polygonCloses } from './annot-hit';
import { fileBytes, h, modal, pickFiles, run, toast } from './ui';

/** Drawings become part of the page (the old way) instead of comments that can be moved. */
export const drawsIntoPage = () => localStorage.getItem('ustapdf.drawAs') === 'page';

export function drawShapes(page: number, shapes: Record<string, unknown>[]) {
  return drawsIntoPage()
    ? run('add_shapes', { pages: String(page), shapes }, { quiet: true })
    : run('add_shape_annotation', { page, shapes }, { quiet: true });
}

/* ---- polygon: one corner per click */
let poly: { page: number; pts: [number, number][]; svg: SVGSVGElement; line: SVGPolylineElement } | undefined;
function endPolygon() {
  poly?.svg.remove();
  poly = undefined;
  document.removeEventListener('keydown', polyKeys, true);
}
function finishPolygon() {
  const p = poly;
  endPolygon();
  if (p && p.pts.length >= 3) void run('add_shape_annotation', { page: p.page, shapes: [{ type: 'polygon', points: p.pts, stroke: app.color, strokeWidth: app.strokeWidth }] }, { quiet: true });
}
function polyKeys(e: KeyboardEvent) {
  if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); finishPolygon(); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); endPolygon(); }
}
/** A click of the polygon tool on a page (el: the page element; w, h: its size in points). */
export function polygonClick(page: number, el: HTMLElement, w: number, h_: number, x: number, y: number) {
  if (poly && (poly.page !== page || !poly.svg.isConnected)) endPolygon();
  if (poly && polygonCloses(poly.pts, x, y, 8 / app.zoom)) return finishPolygon();
  if (!poly) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('style', 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:visible;z-index:5');
    svg.setAttribute('viewBox', `0 0 ${w} ${h_}`);
    const line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
    line.setAttribute('fill', 'none'); line.setAttribute('stroke', app.color); line.setAttribute('stroke-width', String(app.strokeWidth)); line.setAttribute('stroke-linejoin', 'round');
    svg.append(line);
    el.append(svg);
    poly = { page, pts: [], svg, line };
    document.addEventListener('keydown', polyKeys, true);
    toast(t.polygonHint);
  }
  poly.pts.push([Math.round(x * 100) / 100, Math.round(y * 100) / 100]);
  poly.line.setAttribute('points', poly.pts.map((p) => p.join(',')).join(' '));
  if (poly.pts.length === 1) { const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle'); dot.setAttribute('cx', String(x)); dot.setAttribute('cy', String(y)); dot.setAttribute('r', String(3 / app.zoom)); dot.setAttribute('fill', app.color); poly.svg.append(dot); }
}
/** Leaving the tool drops a polygon that was not finished. */
export const cancelPolygon = () => endPolygon();

/* ---- stamps */
interface SavedStamp { name: string; data: string }
const savedStamps = (): SavedStamp[] => { try { const l = JSON.parse(localStorage.getItem('ustapdf.stamps') ?? '[]'); return Array.isArray(l) ? l.filter((s) => s && typeof s.data === 'string').slice(0, 8) : []; } catch { return []; } };
const keepStamps = (l: SavedStamp[]) => { try { localStorage.setItem('ustapdf.stamps', JSON.stringify(l.slice(0, 8))); } catch { toast(t.stampTooBig, true); } };
const mime = (b64: string) => (b64.startsWith('/9j/') ? 'image/jpeg' : 'image/png');

/** The stamp window: a ready-made label, your own words (with name and date under them), or a picture kept for next time. */
export function stampDialog(page: number, x: number, y: number) {
  const tr = lang === 'tr';
  // the labels of this language first; the list keeps both
  const presets = content.stampPresets.filter((p) => (tr ? /^(onaylandi|taslak|gizli|reddedildi|odendi|kopya|alindi)$/ : /^(approved|draft|confidential|rejected|paid|copy|final|received)$/).test(p));
  const label = (p: string) => ({ onaylandi: 'ONAYLANDI', taslak: 'TASLAK', gizli: 'GİZLİ', reddedildi: 'REDDEDİLDİ', odendi: 'ÖDENDİ', kopya: 'KOPYA', alindi: 'ALINDI' } as Record<string, string>)[p] ?? p.toUpperCase();
  const name = (localStorage.getItem('ustapdf.author') ?? '').trim();
  const own = h('input', { type: 'text', placeholder: t.stampOwn, 'aria-label': t.stampOwn, maxLength: 40, style: { flex: '1', minWidth: '0' } }) as HTMLInputElement;
  const dated = h('input', { type: 'checkbox', checked: localStorage.getItem('ustapdf.stampDated') === '1' }) as HTMLInputElement;
  const sub = () => (dated.checked ? [name, new Date().toLocaleDateString(lang)].filter(Boolean).join(' · ') : undefined);
  const close = () => (body.closest('.modal-bg') as HTMLElement | null)?.click();
  const put = (args: Record<string, unknown>) => {
    try { localStorage.setItem('ustapdf.stampDated', dated.checked ? '1' : '0'); } catch { /* private */ }
    close();
    if (!drawsIntoPage()) return void run('add_stamp_annotation', { page, x, y, ...args }, { quiet: true });
    if (args.base64) return void run('add_image', { pages: String(page), base64: args.base64, x, y, width: args.width ?? 120 }, { quiet: true });
    const { subtext, ...rest } = args;
    void run('add_stamp', { pages: String(page), x, y, ...rest, ...(subtext ? { subtext } : {}) }, { quiet: true });
  };
  const pictures = h('div', { class: 'stamppics' });
  const drawPictures = () => pictures.replaceChildren(...savedStamps().map((s, i) => h('span', { class: 'stamppic' },
    h('button', { title: s.name, onclick: () => put({ base64: s.data, width: 120 }) }, h('img', { src: `data:${mime(s.data)};base64,${s.data}`, alt: s.name })),
    h('button', { class: 'link', title: t.del, 'aria-label': `${t.del}: ${s.name}`, onclick: () => { const l = savedStamps(); l.splice(i, 1); keepStamps(l); drawPictures(); } }, '✕'))));
  const addPicture = async () => {
    const [f] = await pickFiles('image/png,image/jpeg,.png,.jpg,.jpeg');
    if (!f) return;
    const bytes = await fileBytes(f);
    if (bytes.length > 400 * 1024) return toast(t.stampTooBig, true);
    if (!(bytes[0] === 0x89 && bytes[1] === 0x50) && !(bytes[0] === 0xff && bytes[1] === 0xd8)) return toast(t.signImageBad, true);
    keepStamps([{ name: f.name, data: toBase64(bytes) }, ...savedStamps()]);
    drawPictures();
  };
  drawPictures();
  const body = h('div', { class: 'stampdlg' },
    h('div', { class: 'stamplist' }, ...presets.map((p) => h('button', { onclick: () => put({ preset: p, subtext: sub() }) }, label(p)))),
    h('div', { class: 'row' }, own, h('button', { onclick: () => { const s = own.value.trim(); if (s) put({ text: s.toLocaleUpperCase(lang), color: app.color, subtext: sub() }); } }, t.stampPut)),
    h('label', { class: 'row' }, dated, h('span', {}, name ? t.stampDated.replace('{name}', name) : t.stampDatedNoName)),
    h('h4', {}, t.stampPictures), pictures,
    h('div', { class: 'row' }, h('button', { onclick: () => { void addPicture(); } }, t.signFromImage), h('small', { class: 'desc' }, t.stampPicturesHint)));
  own.addEventListener('keydown', (e) => { if (e.key === 'Enter' && own.value.trim()) { e.preventDefault(); e.stopPropagation(); put({ text: own.value.trim().toLocaleUpperCase(lang), color: app.color, subtext: sub() }); } });
  void modal(t.t_stamp, body, [{ label: t.close }]);
}
