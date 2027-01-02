/* Page thumbnails: navigation, multi-select, drag to reorder, page operations. */
import { app, activeDoc, drawing, getPdf } from './app';
import { t } from './i18n';
import { fileBytes, h, icon, pickFiles, run } from './ui';

let root: HTMLElement;
let list: HTMLElement;
let shown = '';
let io: IntersectionObserver | undefined;
let anchor = 0;

export function mountThumbs(el: HTMLElement) {
  root = el;
  const sel = () => pagesArg();
  const bar = h('div', { class: 'thumbbar' },
    h('button', { title: t.rotateL, onclick: () => run('rotate_pages', { pages: sel(), angle: -90 }, { quiet: true }) }, icon('rotl'), t.rotateL),
    h('button', { title: t.rotateR, onclick: () => run('rotate_pages', { pages: sel(), angle: 90 }, { quiet: true }) }, icon('rotr'), t.rotateR),
    h('button', { title: t.duplicate, onclick: () => run('duplicate_pages', { pages: sel() }, { quiet: true }) }, icon('copy'), t.duplicate),
    h('button', { title: t.del, onclick: () => deleteSelected() }, icon('trash'), t.del),
    h('button', { title: t.extract, onclick: () => run('extract_pages', { pages: sel() }) }, icon('extract'), t.extract),
    h('button', { title: t.insertBlank, onclick: () => run('insert_blank_pages', { after: app.page }, { quiet: true }) }, icon('plus'), t.insertBlank),
    h('button', {
      title: t.insertPdf, onclick: async () => {
        const [f] = await pickFiles('application/pdf,.pdf');
        if (!f) return;
        const { files } = await import('./host');
        files.add(f.name, await fileBytes(f));
        await run('insert_pdf', { source: f.name, after: app.page });
        files.drop(f.name);
      },
    }, icon('insert'), t.insertPdf));
  list = h('div', {});
  const menu = h('details', { class: 'thumb-actions' }, h('summary', {}, t.pageActions), bar);
  bar.addEventListener('click', (e) => { if ((e.target as Element).closest('button')) menu.open = false; });
  root.replaceChildren(h('div', { class: 'thumb-heading' }, t.pages), menu, list);
}

/** Selected pages as a page-range string, or the current page. */
export function pagesArg(): string {
  const s = [...app.selPages].sort((a, b) => a - b);
  return s.length ? s.join(',') : String(app.page);
}

export async function deleteSelected() {
  const d = activeDoc();
  if (!d) return;
  const p = pagesArg();
  if (p.split(',').length >= d.pageCount) return;
  await run('delete_pages', { pages: p }, { quiet: true });
  app.selPages.clear();
}

export async function renderThumbs(force = false) {
  const d = activeDoc();
  if (!d) {
    list.replaceChildren();
    shown = '';
    return;
  }
  const key = `${d.id}:${d.version}`;
  if (!force && key === shown) return markCurrent();
  shown = key;
  for (const p of [...app.selPages]) if (p > d.pageCount) app.selPages.delete(p);
  const pdf = await getPdf(d);
  if (shown !== key) return;
  io?.disconnect();
  drawn.clear();
  io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const item = e.target as HTMLElement;
      item.classList.toggle('near', e.isIntersecting);
      if (e.isIntersecting) void paintThumb(pdf, item, key);
      else drawn.add(item);
    }
    // small pictures far from the list's window go, oldest first
    for (const item of drawn) {
      if (drawn.size <= KEEP) break;
      drawn.delete(item);
      if (!item.classList.contains('near')) empty(item);
    }
  }, { root, rootMargin: '400px 0px' });
  const items: HTMLElement[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const item = h('div', { class: 'thumb', 'data-page': i, draggable: true, tabindex: 0, role: 'button', 'aria-label': `${t.pages} ${i}` },
      h('div', { class: 'img' }),
      h('div', { class: 'num' }, String(i)));
    item.addEventListener('click', (e) => onClick(e, i));
    item.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      e.stopPropagation();
      onClick(new MouseEvent('click', { shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey }), i);
    });
    item.addEventListener('dragstart', (e) => {
      if (!app.selPages.has(i)) { app.selPages.clear(); app.selPages.add(i); markCurrent(); }
      e.dataTransfer!.setData('application/x-ustapdf-pages', pagesArg());
      e.dataTransfer!.effectAllowed = 'move';
    });
    item.addEventListener('dragover', (e) => {
      if (!e.dataTransfer?.types.includes('application/x-ustapdf-pages')) return;
      e.preventDefault();
      item.classList.add('dragover');
    });
    item.addEventListener('dragleave', () => item.classList.remove('dragover'));
    item.addEventListener('drop', async (e) => {
      item.classList.remove('dragover');
      const pages = e.dataTransfer?.getData('application/x-ustapdf-pages');
      if (!pages) return;
      e.preventDefault();
      e.stopPropagation();
      const moving = pages.split(',').map(Number);
      // target position counted in the result: pages before i that are not moving
      const before = Array.from({ length: i - 1 }, (_, k) => k + 1).filter((p) => !moving.includes(p)).length;
      await run('move_pages', { pages, to: before + 1 }, { quiet: true });
      app.selPages.clear();
    });
    // keep the previous image while the new one renders
    items.push(item);
    io.observe(item);
  }
  list.replaceChildren(...items);
  markCurrent();
}

/** Thumbnails out of sight that stay drawn. */
const KEEP = 60;
const drawn = new Set<HTMLElement>();
function empty(item: HTMLElement) {
  const c = item.querySelector('canvas');
  if (!c) return;
  c.width = c.height = 0;
  c.remove();
}

async function paintThumb(pdf: any, item: HTMLElement, key: string) {
  if (item.querySelector('canvas') || item.dataset.busy) return;
  item.dataset.busy = '1';
  const n = Number(item.dataset.page);
  try {
    const page = await pdf.getPage(n);
    const vp1 = page.getViewport({ scale: 1 });
    const scale = Math.min(130 / vp1.width, 170 / vp1.height) * Math.min(2, window.devicePixelRatio || 1);
    const vp = page.getViewport({ scale });
    const c = document.createElement('canvas');
    c.width = Math.ceil(vp.width);
    c.height = Math.ceil(vp.height);
    c.style.width = `${vp.width / Math.min(2, window.devicePixelRatio || 1)}px`;
    const d = activeDoc();
    if (!d || shown !== key) return;
    await drawing(d, n, () => page.render({ canvas: c, canvasContext: c.getContext('2d', { alpha: false, willReadFrequently: true })!, viewport: vp }), 'small').promise;
    if (shown !== key) return;
    item.querySelector('.img')!.replaceChildren(c);
  } catch { /* document replaced while rendering */ } finally { delete item.dataset.busy; }
}

function onClick(e: MouseEvent, i: number) {
  if (e.shiftKey && anchor) {
    const [a, b] = [Math.min(anchor, i), Math.max(anchor, i)];
    if (!e.ctrlKey && !e.metaKey) app.selPages.clear();
    for (let p = a; p <= b; p++) app.selPages.add(p);
  } else if (e.ctrlKey || e.metaKey) {
    if (app.selPages.has(i)) app.selPages.delete(i);
    else app.selPages.add(i);
    anchor = i;
  } else {
    app.selPages.clear();
    anchor = i;
    app.goto(i);
  }
  markCurrent();
}

export function markCurrent() {
  list?.querySelectorAll<HTMLElement>('.thumb').forEach((el) => {
    const n = Number(el.dataset.page);
    el.classList.toggle('cur', n === app.page);
    if (n === app.page) el.setAttribute('aria-current', 'page'); else el.removeAttribute('aria-current');
    el.classList.toggle('sel', app.selPages.has(n));
  });
  const cur = list?.querySelector<HTMLElement>('.thumb.cur');
  if (cur) {
    const r = cur.getBoundingClientRect(), pr = root.getBoundingClientRect();
    if (r.top < pr.top + 30 || r.bottom > pr.bottom) cur.scrollIntoView({ block: 'nearest' });
  }
}

