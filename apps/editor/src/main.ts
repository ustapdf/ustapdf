import 'pdfjs-dist/web/pdf_viewer.css';
import './style.css';
import { callTool, toBase64, isPdf } from '@ustapdf/core';
import { app, activeDoc, desktop, dropPdf, ToolName } from './app';
import { ctx, download, files, ws } from './host';
import { lang, t } from './i18n';
import { ask, fileBytes, h, icon, pickFiles, run, toast } from './ui';
import { clearMarks, fitWidth, flash, mountViewer, setZoom, updateOverlays } from './viewer';
import { deleteSelected, markCurrent, mountThumbs, renderThumbs } from './thumbs';
import { mountPanels } from './panels';
import { bridge, startBridge } from './bridge';
import { editorValidator } from './validator';

ctx.validator = editorValidator;
if (desktop?.pkiHttp) ctx.http = (url, body, type) => desktop!.pkiHttp!(url, body, type);

/* ------------------------------------------------------------------ layout */

const root = document.getElementById('app')!;
const pageInd = h('input', { class: 'pageind', title: t.page, style: { width: '74px', textAlign: 'center' } }) as HTMLInputElement;
const zoomInd = h('button', { title: t.fitWidth, onclick: () => fitWidth(), style: { minWidth: '58px' } });
const undoBtn = h('button', { title: `${t.undo} (Ctrl+Z)`, onclick: () => undo() }, '↶') as HTMLButtonElement;
const redoBtn = h('button', { title: `${t.redo} (Ctrl+Y)`, onclick: () => redo() }, '↷') as HTMLButtonElement;
const searchInput = h('input', { class: 'search', type: 'search', placeholder: t.search }) as HTMLInputElement;
const bridgePill = h('span', { class: 'pill', title: t.bridgeTip }, h('span', { class: 'dot' }), t.bridgeOff);
const tabs = h('div', { class: 'tabs' });
const thumbs = h('div', { class: 'thumbs' });
const toolbox = h('div', { class: 'toolbox' });
const viewer = h('div', { class: 'viewer' });
const right = h('div', { class: 'rightpanel' });
const main = h('div', { class: `main${localStorage.getItem('ustapdf.side') === '0' ? ' noside' : ''}` }, thumbs, toolbox, viewer, right);

const topbar = h('div', { class: 'topbar' },
  h('div', { class: 'brand', html: `<svg viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#1e63d6"/><path d="M9 7h9l6 6v12H9z" fill="white"/><path d="M18 7v6h6" fill="#b9cdf5"/></svg>UstaPDF` }),
  h('button', { title: `${t.open} (Ctrl+O)`, onclick: () => openDialog() }, `📂 ${t.open}`),
  h('button', { title: t.newDoc, onclick: () => run('create_pdf', { pages: 1 }, { quiet: true }) }, `＋ ${t.newDoc}`),
  h('button', { title: `${t.save} (Ctrl+S)`, onclick: () => app.save() }, `💾 ${t.save}`),
  h('button', { title: t.saveAs, onclick: () => app.save(true) }, '⋯'),
  h('span', { class: 'sep' }),
  undoBtn, redoBtn,
  h('span', { class: 'sep' }),
  h('button', { title: t.zoomOut, onclick: () => setZoom(app.zoom / 1.2) }, '−'),
  zoomInd,
  h('button', { title: t.zoomIn, onclick: () => setZoom(app.zoom * 1.2) }, '+'),
  h('span', { class: 'sep' }),
  pageInd,
  h('span', { class: 'spacer' }),
  searchInput,
  bridgePill,
  h('button', { title: 'TR / EN', onclick: () => { localStorage.setItem('ustapdf.lang', lang === 'tr' ? 'en' : 'tr'); location.reload(); } }, lang.toUpperCase()),
  h('button', {
    title: t.ai, onclick: () => {
      main.classList.toggle('noside');
      localStorage.setItem('ustapdf.side', main.classList.contains('noside') ? '0' : '1');
    },
  }, '☰'));

root.replaceChildren(topbar, tabs, main);
mountViewer(viewer);
mountThumbs(thumbs);
mountPanels(right);

/* ------------------------------------------------------------------ toolbox */

const TOOLS: ToolName[] = ['select', 'text', 'edittext', 'highlight', 'underline', 'strike', 'note', 'pen', 'rect', 'ellipse', 'arrow', 'line', 'image', 'signature', 'whiteout', 'redact', 'link', 'stamp', 'model3d', 'eraser'];
const colorInput = h('input', { type: 'color', value: app.color, title: t.color }) as HTMLInputElement;
colorInput.addEventListener('input', () => { app.color = colorInput.value; });
const widthInput = h('input', { type: 'number', min: 0.5, max: 20, step: 0.5, value: app.strokeWidth, title: t.width, style: { width: '36px', padding: '2px' } }) as HTMLInputElement;
widthInput.addEventListener('change', () => { app.strokeWidth = Number(widthInput.value) || 2; });
const sizeInput = h('input', { type: 'number', min: 4, max: 200, value: app.fontSize, title: t.size, style: { width: '36px', padding: '2px' } }) as HTMLInputElement;
sizeInput.addEventListener('change', () => { app.fontSize = Number(sizeInput.value) || 14; });

function renderToolbox() {
  toolbox.replaceChildren(
    ...TOOLS.map((tl) => {
      const b = h('button', { class: app.tool === tl ? 'active' : '', title: (t as any)[`t_${tl}`] ?? tl, onclick: () => app.setTool(tl) });
      b.append(icon(tl));
      return b;
    }),
    h('span', { class: 'sep', style: { width: '24px', height: '1px', margin: '4px 0' } }),
    colorInput, h('span', { class: 'small' }, 'pt'), widthInput, h('span', { class: 'small' }, 'Aa'), sizeInput);
}
app.setTool = (tl) => {
  app.tool = tl;
  renderToolbox();
  updateOverlays();
  app.viewChanged();
  document.body.classList.toggle('mode-edittext', tl === 'edittext');
  if (['highlight', 'underline', 'strike'].includes(tl)) toast(lang === 'tr' ? 'İşaretlemek için metni seçin.' : 'Select text to mark it.');
  if (tl === 'edittext') toast(t.editTextHint);
};
renderToolbox();

/* ------------------------------------------------------------------ document tabs & status */

function renderTabs() {
  const list = ws.list();
  tabs.replaceChildren(...list.map((d) => h('div', {
    class: `tab${d.id === ws.activeId ? ' active' : ''}`, title: d.path ?? d.name,
    onclick: () => { if (d.id !== ws.activeId) ws.activate(d.id, 'ui'); },
  },
  d.dirty ? h('span', { class: 'dirty', title: t.unsaved }, '●') : null,
  d.name,
  h('button', { class: 'x', title: t.close, onclick: (e: Event) => { e.stopPropagation(); closeDoc(d.id); } }, '✕'))));
  const d = activeDoc();
  undoBtn.disabled = !d?.history.length;
  redoBtn.disabled = !d?.future.length;
  document.title = d ? `${d.dirty ? '• ' : ''}${d.name} — UstaPDF` : 'UstaPDF';
}

function updateStatus() {
  const d = activeDoc();
  if (document.activeElement !== pageInd) pageInd.value = d ? `${app.page} / ${d.pageCount}` : '';
  zoomInd.textContent = `${Math.round(app.zoom * 100)}%`;
  markCurrent();
}

pageInd.addEventListener('focus', () => { pageInd.value = String(app.page); pageInd.select(); });
pageInd.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { app.goto(Number(pageInd.value) || 1); pageInd.blur(); }
  e.stopPropagation();
});
pageInd.addEventListener('blur', updateStatus);

const prevView = app.viewChanged;
app.viewChanged = () => { prevView(); updateStatus(); };

let raf = 0;
function scheduleRefresh() {
  cancelAnimationFrame(raf);
  raf = requestAnimationFrame(() => {
    renderTabs();
    app.refreshViewer();
    void renderThumbs();
    app.refreshPanels();
    updateStatus();
  });
}

ws.on((e) => {
  if (e.type === 'closed') dropPdf(e.id);
  if (e.type !== 'saved') lastQuery = ''; // positions may have changed: search again on Enter
  if ((e.type === 'opened' && e.doc.id === ws.activeId) || e.type === 'activated') { app.page = 1; app.selPages.clear(); app.selection = undefined; clearMarks(); }
  scheduleRefresh();
});

function closeDoc(id: string) {
  const d = ws.get(id);
  if (d.dirty && !confirm(t.confirmClose)) return;
  ws.close(id, 'ui');
}

/* ------------------------------------------------------------------ open / save */

async function openBytes(bytes: Uint8Array, name: string, path?: string) {
  if (!isPdf(bytes)) {
    files.add(name, bytes);
    toast(`📎 ${name}`);
    return;
  }
  files.add(name, bytes);
  let r = await callTool('open_pdf', { base64: toBase64(bytes), name }, ctx);
  while (r.isError && /password/i.test(r.text)) {
    const pw = await ask(`${name}: ${t.password}`);
    if (pw === null) return;
    r = await callTool('open_pdf', { base64: toBase64(bytes), name, password: pw }, ctx);
  }
  if (r.isError) return toast(r.text, true);
  if (path) {
    const d = activeDoc();
    if (d) { d.path = path; d.dirty = false; renderTabs(); }
  }
}

async function openDialog() {
  if (desktop) {
    for (const f of await desktop.openFiles()) await openBytes(f.data, f.name, f.path);
    return;
  }
  for (const f of await pickFiles('application/pdf,.pdf', true)) await openBytes(await fileBytes(f), f.name);
}
document.addEventListener('ustapdf:open', () => void openDialog());

app.save = async (saveAs = false) => {
  const d = activeDoc();
  if (!d) return;
  if (desktop) {
    const p = await desktop.saveFile({ name: d.name, path: saveAs ? undefined : d.path, data: d.bytes, saveAs: saveAs || !d.path });
    if (p) { ws.markSaved(d, p, 'ui'); toast(`${t.saved}: ${p}`); }
    return;
  }
  if (!saveAs && d.path && bridge.connected && bridge.save(d.id)) return; // written by the MCP server to the original file
  let name = d.name;
  if (saveAs) {
    const n = await ask(t.saveAs, 'belge.pdf', d.name);
    if (!n) return;
    name = /\.pdf$/i.test(n) ? n : `${n}.pdf`;
  }
  download(name, d.bytes);
  ws.markSaved(d, undefined, 'ui');
};

desktop?.onOpenFile((f) => void openBytes(f.data, f.name, f.path));

/* ------------------------------------------------------------------ undo / redo / search */

function undo() {
  const d = activeDoc();
  if (d?.history.length) { ws.undo(d.id, 1, 'ui'); toast(`${t.undo}`); }
}
function redo() {
  const d = activeDoc();
  if (d?.future.length) { ws.redo(d.id, 1, 'ui'); toast(`${t.redo}`); }
}

let hits: { page: number; rects: any[] }[] = [];
let hitIdx = -1;
let lastQuery = '';
searchInput.addEventListener('keydown', async (e) => {
  e.stopPropagation();
  if (e.key === 'Escape') { searchInput.value = ''; clearMarks(); hits = []; lastQuery = ''; return; }
  if (e.key !== 'Enter') return;
  const q = searchInput.value.trim();
  if (!q || !activeDoc()) return;
  if (q !== lastQuery) {
    lastQuery = q;
    clearMarks();
    const r = await callTool('search_text', { query: q, limit: 2000 }, ctx);
    hits = ((r.data as any)?.hits ?? []) as any[];
    hitIdx = -1;
    if (!hits.length) return toast(lang === 'tr' ? 'Bulunamadı' : 'No matches');
    toast(`${hits.length} ${lang === 'tr' ? 'sonuç' : 'matches'}`);
  }
  if (!hits.length) return;
  hitIdx = (hitIdx + (e.shiftKey ? -1 : 1) + hits.length) % hits.length;
  const hit = hits[hitIdx];
  app.goto(hit.page, hit.rects);
  setTimeout(() => {
    clearMarks();
    for (const x of hits) flash(x.page, x.rects, true);
  }, 400);
});

/* ------------------------------------------------------------------ keyboard */

document.addEventListener('keydown', (e) => {
  const tag = (e.target as HTMLElement).tagName;
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target as HTMLElement).isContentEditable;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); void app.save(e.shiftKey); return; }
  if (mod && e.key.toLowerCase() === 'o') { e.preventDefault(); void openDialog(); return; }
  if (typing) return;
  if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
  if (mod && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) { e.preventDefault(); redo(); return; }
  if (mod && e.key.toLowerCase() === 'f') { e.preventDefault(); searchInput.focus(); return; }
  if (mod && (e.key === '+' || e.key === '=')) { e.preventDefault(); setZoom(app.zoom * 1.2); return; }
  if (mod && e.key === '-') { e.preventDefault(); setZoom(app.zoom / 1.2); return; }
  if (e.key === 'Delete' && app.selPages.size) { void deleteSelected(); return; }
  if (e.key === 'Escape') { app.setTool('select'); return; }
  if (e.key === 'PageDown' || (e.key === 'ArrowRight' && !mod)) { const d = activeDoc(); if (d && app.page < d.pageCount) app.goto(app.page + 1); return; }
  if (e.key === 'PageUp' || (e.key === 'ArrowLeft' && !mod)) { if (app.page > 1) app.goto(app.page - 1); return; }
});

/* ------------------------------------------------------------------ drag & drop files */

document.addEventListener('dragover', (e) => {
  if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
});
document.addEventListener('drop', async (e) => {
  if (!e.dataTransfer?.files.length) return;
  e.preventDefault();
  for (const f of e.dataTransfer.files) await openBytes(await fileBytes(f), f.name, (f as any).path || undefined);
});

window.addEventListener('beforeunload', (e) => {
  if (ws.list().some((d) => d.dirty) && !desktop) e.preventDefault();
});

/* ------------------------------------------------------------------ start */

startBridge((on) => {
  bridgePill.classList.toggle('on', on);
  bridgePill.lastChild!.textContent = on ? t.bridgeOn : t.bridgeOff;
});
// ?open=<url> opens a PDF from the same origin (used by the MCP server's open_editor link)
const openParam = new URLSearchParams(location.search).get('open');
if (openParam) fetch(openParam).then(async (r) => r.ok && openBytes(new Uint8Array(await r.arrayBuffer()), decodeURIComponent(openParam.split('/').pop() ?? 'document.pdf'))).catch(() => {});

scheduleRefresh();
