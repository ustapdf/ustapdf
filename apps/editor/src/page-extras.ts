/*
 * Three things done on the page with the mouse:
 *  - areas marked for redaction first, looked over, then removed together (nothing is removed while marking),
 *  - cropping by drawing the part of the page to keep,
 *  - the pictures already on a page: replace, turn, save, delete (right-click menu).
 */
import { extras, pageimages } from '@ustapdf/core';
import { app, activeDoc } from './app';
import { download, files, ws } from './host';
import { lang, t } from './i18n';
import { cropPages, groupAreas, imageAt, type Box, type Mark } from './page-hit';
import { fileBytes, h, modal, pickFiles, run, said, saidError, toast, type MenuItem } from './ui';
import { eachView, toView, type PageView } from './viewer';

const L = (tr: string, en: string) => (lang === 'tr' ? tr : en);

/* ------------------------------------------------------------------ redaction: mark, look over, apply */

const marks = new Map<string, Mark[]>();
ws.on((e) => { if (e.type === 'closed') marks.delete(e.id); });
const mine = () => { const d = activeDoc(); return d ? marks.get(d.id) ?? [] : []; };
let bar: HTMLElement | undefined;

export function addRedactMark(page: number, rect: Box) {
  const d = activeDoc();
  if (!d) return;
  marks.set(d.id, [...mine(), { page, rect }]);
  drawRedactMarks();
}

function clearMarks() {
  const d = activeDoc();
  if (d) marks.delete(d.id);
  drawRedactMarks();
}

async function applyMarks() {
  const list = mine();
  if (!list.length) return;
  const pages = groupAreas(list).map((a) => a.page);
  let go = false;
  await modal(L('Karartmayı uygula', 'Apply redaction'), h('div', {},
    h('p', {}, L(`${list.length} alan, ${pages.length} sayfada (${pages.join(', ')}) kalıcı olarak silinecek.`, `${list.length} area(s) on ${pages.length} page(s) (${pages.join(', ')}) will be removed for good.`)),
    h('p', { class: 'muted' }, L('İşaretli alanların altındaki yazı ve resimler dosyadan çıkarılır; kaydettikten sonra geri alınamaz.', 'The text and pictures under the marked areas are taken out of the file; after saving this cannot be undone.'))),
  [{ label: t.close }, { label: L('Karart', 'Redact'), primary: true, onClick: () => { go = true; } }]);
  if (!go) return;
  const r = await run('redact', { areas: groupAreas(list) });
  if (!r.isError) clearMarks();
}

/** Draw the marked areas on the pages in view and show the bar that applies them. */
export function drawRedactMarks() {
  const d = activeDoc();
  let list = mine();
  // marks on pages that are gone go with them
  if (d && list.some((m) => m.page > d.pageCount)) { list = list.filter((m) => m.page <= d.pageCount); marks.set(d.id, list); }
  eachView((v) => {
    v.el.querySelectorAll('.redmark').forEach((x) => x.remove());
    if (!v.el.isConnected) return;
    list.forEach((m) => {
      if (m.page !== v.n) return;
      const b = toView(v, m.rect);
      const el = h('div', { class: 'redmark', title: L('Karartılacak alan: kaldırmak için tıklayın', 'Area to redact: click to unmark'), style: { left: `${(b.x / v.w) * 100}%`, top: `${(b.y / v.h) * 100}%`, width: `${(b.width / v.w) * 100}%`, height: `${(b.height / v.h) * 100}%` } });
      el.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); });
      el.addEventListener('click', (e) => { e.stopPropagation(); if (d) marks.set(d.id, mine().filter((x) => x !== m)); drawRedactMarks(); });
      v.el.append(el);
    });
  });
  bar?.remove();
  bar = undefined;
  if (!list.length) return;
  const pages = new Set(list.map((m) => m.page)).size;
  bar = h('div', { class: 'redbar', role: 'status' },
    h('span', {}, L(`${list.length} alan karartılmak üzere işaretlendi (${pages} sayfa). Henüz hiçbir şey silinmedi.`, `${list.length} area(s) marked for redaction (${pages} page(s)). Nothing has been removed yet.`)),
    h('button', { class: 'primary', onclick: () => { void applyMarks(); } }, L('Uygula', 'Apply')),
    h('button', { onclick: clearMarks }, L('İşaretleri temizle', 'Clear marks')));
  document.querySelector('.viewer')?.parentElement?.append(bar);
}

export function mountPageExtras() {
  let timers: any[] = [];
  ws.on(() => {
    timers.forEach(clearTimeout);
    timers = [0, 150, 600, 1400].map((ms) => setTimeout(drawRedactMarks, ms));
  });
}

/* ------------------------------------------------------------------ crop with the mouse */

export async function cropDialog(v: PageView, r: Box) {
  const d = activeDoc();
  if (!d) return;
  const b = toView(v, r);
  const mark = h('div', { class: 'cropmark', style: { left: `${(b.x / v.w) * 100}%`, top: `${(b.y / v.h) * 100}%`, width: `${(b.width / v.w) * 100}%`, height: `${(b.height / v.h) * 100}%` } });
  v.el.append(mark);
  const radio = (value: string, label: string, on = false) => { const i = h('input', { type: 'radio', name: 'cropwho', value, checked: on }) as HTMLInputElement; return [i, h('label', { class: 'check' }, i, label)] as const; };
  const [one, oneRow] = radio('this', L(`Yalnızca bu sayfa (${v.n})`, `This page only (${v.n})`), true);
  const [all, allRow] = radio('all', L(`Tüm sayfalar (${d.pageCount})`, `All pages (${d.pageCount})`));
  const [some, someRow] = radio('range', L('Şu sayfalar:', 'These pages:'));
  const range = h('input', { placeholder: '1-3,5', style: { width: '100%' } }) as HTMLInputElement;
  range.addEventListener('input', () => { some.checked = true; });
  const note = h('div', { class: 'muted', style: { fontSize: '12px' } }, L('Çizdiğiniz alan kalır, dışı kırpılır. Kırpılan kısım dosyadan silinmez; yalnızca gösterilmez.', 'The area you drew stays, the rest is cropped away. The cropped part is not removed from the file; it is only not shown.'));
  try {
    await modal(L('Sayfayı kırp', 'Crop page'), h('div', { class: 'field-form' },
      h('div', { class: 'muted', style: { fontSize: '12px' } }, `${Math.round(r.width)} × ${Math.round(r.height)} pt`), oneRow, allRow, someRow, range, note), [
      { label: t.close },
      {
        label: L('Kırp', 'Crop'), primary: true, onClick: async () => {
          const pages = cropPages(one.checked ? 'this' : all.checked ? 'all' : 'range', v.n, range.value);
          if (!pages) { note.textContent = L('Sayfaları 1-3,5 biçiminde yazın.', 'Write the pages like 1-3,5.'); range.focus(); return false; }
          const n = (x: number) => Math.round(x * 100) / 100;
          const res = await run('crop_pages', { pages, rect: { x: n(r.x), y: n(r.y), width: n(r.width), height: n(r.height) } }, { quiet: true });
          if (res.isError) { note.textContent = said('crop_pages', res); return false; }
          app.setTool('select');
        },
      },
    ]);
  } finally { mark.remove(); }
}

/* ------------------------------------------------------------------ pictures on the page */

let cache: { key: string; list: Promise<pageimages.PageImage[]> } | undefined;
function picturesOf(page: number): Promise<pageimages.PageImage[]> {
  const d = activeDoc();
  if (!d) return Promise.resolve([]);
  const key = `${d.id}:${d.version}:${page}`;
  if (cache?.key !== key) cache = { key, list: pageimages.listPageImages(d.bytes, String(page)).catch(() => []) };
  return cache.list;
}

/** Menu entries for the picture under a point of a page (tool coordinates); none when there is no picture there. */
export async function pictureActions(page: number, x: number, y: number): Promise<MenuItem[]> {
  const pic = imageAt(await picturesOf(page), page, x, y);
  if (!pic) return [];
  const at = { page, index: pic.index };
  const quiet = { quiet: true };
  return [
    { label: `${L('Resmi değiştir', 'Replace picture')}…`, onClick: async () => {
      const [f] = await pickFiles('image/png,image/jpeg');
      if (!f) return;
      files.add(f.name, await fileBytes(f));
      await run('edit_page_image', { ...at, action: 'replace', path: f.name }, quiet);
      files.drop(f.name);
    } },
    { label: L('Resmi sağa döndür', 'Turn picture right'), onClick: () => run('edit_page_image', { ...at, action: 'rotate', angle: 90 }, quiet) },
    { label: L('Resmi sola döndür', 'Turn picture left'), onClick: () => run('edit_page_image', { ...at, action: 'rotate', angle: 270 }, quiet) },
    { label: `${L('Resmi kaydet', 'Save picture')}…`, hint: `${pic.pixelWidth}×${pic.pixelHeight}`, onClick: async () => {
      const d = activeDoc();
      if (!d) return;
      try { const file = await pageimages.pageImageFile(d.bytes, page, pic.index); download(file.name, file.bytes); } catch (e) { toast(saidError(L('Resmi kaydet', 'Save picture'), e), true); }
    } },
    { label: L('Resmi sil', 'Delete picture'), onClick: () => run('edit_page_image', { ...at, action: 'delete' }, quiet) },
    { sep: true },
  ];
}

/* ------------------------------------------------------------------ layers */

/** The layers of the document with a tick each: what is ticked is shown, here and in every other reader. */
export async function layersDialog() {
  const d = activeDoc();
  if (!d) return;
  const layers = await extras.listLayers(d.bytes).catch(() => []);
  if (!layers.length) return toast(L('Bu belgede katman yok.', 'This document has no layers.'));
  // layers of the same name go together
  const names = [...new Set(layers.map((l) => l.name))];
  const boxes = names.map((name) => { const i = h('input', { type: 'checkbox', checked: layers.some((l) => l.name === name && l.visible) }) as HTMLInputElement; return { name, i }; });
  const all = (on: boolean) => () => boxes.forEach((b) => { b.i.checked = on; });
  const note = h('div', { class: 'muted', style: { fontSize: '12px' } }, L('Gizlenen katman dosyadan silinmez; yalnızca gösterilmez ve yazdırılmaz.', 'A hidden layer is not removed from the file; it is only not shown or printed.'));
  await modal(L('Katmanlar', 'Layers'), h('div', { class: 'field-form' },
    h('div', { class: 'cbar' }, h('button', { onclick: all(true) }, L('Tümünü göster', 'Show all')), h('button', { onclick: all(false) }, L('Tümünü gizle', 'Hide all'))),
    h('div', { class: 'layerlist' }, ...boxes.map((b) => h('label', { class: 'check' }, b.i, b.name))), note), [
    { label: t.close },
    {
      label: L('Uygula', 'Apply'), primary: true, onClick: async () => {
        const show = boxes.filter((b) => b.i.checked && !layers.some((l) => l.name === b.name && l.visible)).map((b) => b.name);
        const hide = boxes.filter((b) => !b.i.checked && layers.some((l) => l.name === b.name && l.visible)).map((b) => b.name);
        if (!show.length && !hide.length) return;
        const r = await run('set_layers', { ...(show.length ? { show } : {}), ...(hide.length ? { hide } : {}) }, { quiet: true });
        if (r.isError) { note.textContent = said('set_layers', r); return false; }
      },
    },
  ]);
}
