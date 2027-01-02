import { isAndroid } from './android'; // first: sets window.ustapdfDesktop before ./app reads it
import './raf'; // before anything draws: frames keep coming while the window is covered
import 'pdfjs-dist/web/pdf_viewer.css';
import './style.css';
import { BUILD, callTool, clientDisplayName, describeBuild, document as docOps, fromBase64, toBase64, isPdf, removedContent, restrictionsOf } from '@ustapdf/core';
import { app, activeDoc, desktop, dropPdf, ToolName, suspectPages } from './app';
import { ctx, download, files, ws } from './host';
import { lang, languages, setLanguage, t } from './i18n';
import { ask, fileBytes, h, icon, logoSvg, modal, onErrorOffer, pickFiles, run, said, saidError, toast, unlock } from './ui';
import { reportProblem } from './report';
import { mountSplit } from './split';
import { applyFit, clearMarks, fitWidth, goView, mountViewer, setZoom, stepPage, turnView, updateOverlays } from './viewer';
import { percent, pageBox, setPercent } from './controls';
import { mountLeft, refreshLeft, syncLeft } from './leftbar';
import { mountRulers, redraw as redrawRulers } from './rulers';
import { mountStatus, syncStatus } from './status';
import { deleteSelected, markCurrent, mountThumbs, renderThumbs } from './thumbs';
import { mountPanels } from './panels';
import { mountRibbon, renderRibbon, syncRibbon } from './ribbon';
import { bridge, startBridge } from './bridge';
import { editorValidator } from './validator';
import { showHelp } from './help';
import { recorder } from './recorder';
import { initWatchedFolders } from './workflows';
import { watchBridge } from './activity';
import { connectDialog } from './connect';
import { initUpdates } from './update';
import { initTasks, offerScan, convertFile } from './tasks';
import { canPrint, printDocument } from './print';
import { initDefaultApp } from './default-app';
import { canRecent, noteRecent, readRecent, recentMenu } from './recent';
import { initRecovery } from './recovery';
import { findNext, mountFind, openFind } from './find';
import { applyPrefs, showPrefs } from './prefs';
import { mountContextMenus } from './context';
import { mountAnnotSelect } from './annot-select';
import { mountFieldEdit } from './field-edit';
import { mountPageExtras } from './page-extras';
import type { Recent } from './recent-list';
import { textWorkflowStore } from '@ustapdf/core';

ctx.validator = editorValidator;
// an error message offers to report it; names of open documents stay out of the text
onErrorOffer((tool, message) => ({ label: t.repButton, run: () => reportProblem({ tool, message, names: ws.list().map((d) => d.name) }) }));
if (desktop?.pkiHttp) ctx.http = (url, body, type) => desktop!.pkiHttp!(url, body, type);
// the user's own time-stamp server: only its address is known here, the login is added by the main process
void desktop?.tsaGet?.().then((x) => { if (x) ctx.tsa = { url: x.url }; }).catch(() => {});
// smart cards / Windows certificate store for sign_pdf (desktop app on Windows)
if (desktop?.certStoreList) {
  const d = desktop;
  ctx.certStore = {
    name: 'Windows certificate store',
    list: async () => (await d.certStoreList!()).map((c) => ({ ...c, smartCard: false, certificate: fromBase64(c.der) })),
    chain: async (id) => (await d.certStoreChain!(id)).map(fromBase64),
    signHash: async (id, digest) => fromBase64(await d.certStoreSign!(id, toBase64(digest))),
  };
}
// saved workflows: the desktop app shares its file with the MCP server; the browser keeps them in localStorage
ctx.workflows = textWorkflowStore(desktop?.readWorkflows && desktop.writeWorkflows
  ? { read: () => desktop!.readWorkflows!(), write: (text) => desktop!.writeWorkflows!(text) }
  : { read: async () => localStorage.getItem('ustapdf.workflows'), write: async (text) => localStorage.setItem('ustapdf.workflows', text) });

/* ------------------------------------------------------------------ layout */

const root = document.getElementById('app')!;
const zoomInd = h('button', { title: t.fitWidth, onclick: () => fitWidth(), style: { minWidth: '58px' } });
const undoBtn = h('button', { title: `${t.undo} (Ctrl+Z)`, onclick: () => undo() }, '↶') as HTMLButtonElement;
const redoBtn = h('button', { title: `${t.redo} (Ctrl+Y)`, onclick: () => redo() }, '↷') as HTMLButtonElement;
const searchInput = h('input', { class: 'search', type: 'search', placeholder: t.search, 'aria-label': t.search }) as HTMLInputElement;
const bridgePill = h('button', { class: 'pill', title: t.bridgeTip, onclick: () => void connectDialog() }, h('span', { class: 'dot' }), t.bridgeOff);
const tabs = h('div', { class: 'tabs' });
const thumbs = h('div', { class: 'thumbs' });
const ribbon = h('div', { class: 'ribbon' });
const viewer = h('div', { class: 'viewer' });
const viewwrap = h('div', { class: 'viewwrap' }, viewer);
const leftbar = h('div', { class: 'leftbar' });
const lpane = h('div', { class: 'lpane' });
const status = h('div', { class: 'statusbar' });
const right = h('div', { class: 'rightpanel' });
const main = h('div', { class: `main${localStorage.getItem('ustapdf.side') !== '1' ? ' noside' : ''}${localStorage.getItem('ustapdf.thumbs') === '0' ? ' nothumbs' : ''}` }, leftbar, thumbs, lpane, viewwrap, right);
// on a phone the panels cover the page, so they start closed whatever was saved
const narrow = matchMedia('(max-width: 760px)');
if (narrow.matches) main.classList.add('noside', 'nothumbs');
/** Show or hide a side panel; the button shows whether it is open. */
function panelToggle(cls: string, key: string, tip: string, ic: string) {
  const b = h('button', { class: 'ptoggle', title: tip, 'aria-label': tip }, icon(ic)) as HTMLButtonElement;
  const sync = () => b.setAttribute('aria-pressed', String(!main.classList.contains(cls)));
  b.onclick = () => {
    main.classList.toggle(cls);
    if (narrow.matches) { // one panel at a time on a phone
      const other = cls === 'noside' ? 'nothumbs' : 'noside';
      if (!main.classList.contains(cls)) main.classList.add(other);
      thumbsBtn?.sync(); sideBtn?.sync();
    } else localStorage.setItem(key, main.classList.contains(cls) ? '0' : '1');
    sync();
    syncLeft();
  };
  sync();
  return Object.assign(b, { sync });
}
const thumbsBtn = panelToggle('nothumbs', 'ustapdf.thumbs', t.toggleThumbs, 'panelLeft');
const sideBtn = panelToggle('noside', 'ustapdf.side', t.toggleSide, 'panelRight');

const tr = lang === 'tr';
const topbar = h('div', { class: 'topbar' },
  h('div', { class: 'brand', html: `${logoSvg()}UstaPDF` }),
  h('button', { class: 'top-action open-action', title: `${t.open} (Ctrl+O)`, 'aria-label': t.open, onclick: () => openDialog() }, icon('folder'), h('span', {}, t.open)),
  ...(canRecent ? [h('button', { class: 'tbicon recent-action', title: t.recentTitle, 'aria-label': t.recentTitle, 'aria-haspopup': 'menu', onclick: (e: Event) => recentMenu(e.currentTarget as HTMLElement) }, '▾')] : []),
  h('button', { class: 'top-action new-action', title: t.newDoc, 'aria-label': t.newDoc, onclick: () => run('create_pdf', { pages: 1 }, { quiet: true }) }, icon('plus'), h('span', {}, t.newDoc)),
  h('button', { class: 'top-action save-action', title: `${t.save} (Ctrl+S)`, 'aria-label': t.save, onclick: () => app.save() }, icon('save'), h('span', {}, t.save)),
  h('button', { class: 'tbicon', title: t.saveAs, 'aria-label': t.saveAs, onclick: () => app.save(true) }, icon('saveAs'), h('span', { class: 'tblabel' }, t.saveAs)),
  ...(canPrint ? [h('button', { class: 'tbicon print-action', title: `${t.print} (Ctrl+P)`, 'aria-label': t.print, onclick: () => { void printDocument(); } }, icon('print'), h('span', { class: 'tblabel' }, t.print))] : []),
  ...(isAndroid ? [h('button', {
    title: lang === 'tr' ? 'Paylaş' : 'Share',
    onclick: () => { const d = activeDoc(); if (d) void docOps.savedBytes(d).then((x) => (window as any).ustapdfDesktop.share(d.name, x.bytes)).catch((e: Error) => toast(e.message, true)); },
  }, lang === 'tr' ? '📤 Paylaş' : '📤 Share')] : []),
  h('span', { class: 'sep' }),
  undoBtn, redoBtn,
  h('span', { class: 'spacer' }),
  searchInput,
  bridgePill,
  h('button', { class: 'prefs-action', title: `${t.prefTitle} (Ctrl+,)`, 'aria-label': t.prefTitle, onclick: () => showPrefs() }, '⚙'),
  h('button', { title: lang === 'tr' ? 'Yardım ve Hakkında (F1)' : 'Help and About (F1)', 'aria-label': lang === 'tr' ? 'Yardım' : 'Help', onclick: () => showHelp() }, '?'),
  h('select', { class: 'langsel', title: tr ? 'Dil' : 'Language', 'aria-label': tr ? 'Dil' : 'Language', onchange: (e: Event) => setLanguage((e.target as HTMLSelectElement).value) },
    ...Object.entries(languages).sort((a, b) => a[1].meta.name.localeCompare(b[1].meta.name)).map(([code, l]) => h('option', { value: code, selected: code === lang }, l.meta.name))),
  thumbsBtn, sideBtn);

root.replaceChildren(topbar, ribbon, tabs, main, status);
mountViewer(viewer);
mountRulers(viewwrap, viewer);
mountSplit(viewwrap);
mountStatus(status, viewer);
mountLeft(leftbar, lpane, main, (open) => {
  main.classList.toggle('nothumbs', !open);
  localStorage.setItem('ustapdf.thumbs', open ? '1' : '0');
  thumbsBtn.sync();
  syncLeft();
});
mountThumbs(thumbs);
mountPanels(right);
mountRibbon(ribbon, [
  pageBox(),
  h('span', { class: 'sep' }),
  h('button', { title: t.zoomOut, onclick: () => setZoom(app.zoom / 1.2) }, '−'),
  zoomInd,
  h('button', { title: t.zoomIn, onclick: () => setZoom(app.zoom * 1.2) }, '+'),
], () => {
  main.classList.remove('noside');
  if (narrow.matches) { main.classList.add('nothumbs'); thumbsBtn.sync(); } else localStorage.setItem('ustapdf.side', '1');
  sideBtn.sync();
});

/* ------------------------------------------------------------------ tools */

app.setTool = (tl) => {
  // the drawing tools work on the page as it is in the document
  if (tl !== 'select' && tl !== 'hand' && app.viewRot) { void turnView(-app.viewRot); toast(t.turnedBack); }
  app.tool = tl;
  renderRibbon();
  updateOverlays();
  app.viewChanged();
  document.body.classList.toggle('mode-edittext', tl === 'edittext');
  document.body.classList.toggle('mode-hand', tl === 'hand');
  if (['highlight', 'underline', 'strike', 'squiggly'].includes(tl)) toast(lang === 'tr' ? 'İşaretlemek için metni seçin.' : 'Select text to mark it.');
  if (tl === 'edittext') toast(t.editTextHint);
};

/* ------------------------------------------------------------------ document tabs & status */

function renderTabs() {
  const list = ws.list();
  main.classList.toggle('is-empty', !list.length);
  tabs.classList.toggle('is-empty', !list.length);
  tabs.replaceChildren(...list.map((d) => h('div', {
    class: `tab${d.id === ws.activeId ? ' active' : ''}`, title: d.path ?? d.name,
    onclick: () => { if (d.id !== ws.activeId) ws.activate(d.id, 'ui'); },
  },
  d.dirty ? h('span', { class: 'dirty', title: t.unsaved }, '●') : null,
  restrictionsOf(d.bytes) ? h('button', { class: 'lock', title: t.unlockTip, onclick: (e: Event) => { e.stopPropagation(); if (d.id !== ws.activeId) ws.activate(d.id, 'ui'); void unlock(); } }, '🔒') : null,
  d.name,
  h('button', { class: 'x', title: t.close, onclick: (e: Event) => { e.stopPropagation(); closeDoc(d.id); } }, '✕'))));
  const d = activeDoc();
  undoBtn.disabled = !d?.history.length;
  redoBtn.disabled = !d?.future.length;
  document.title = d ? `${d.dirty ? '• ' : ''}${d.name} — UstaPDF` : 'UstaPDF';
}

function updateStatus() {
  const d = activeDoc();
  zoomInd.textContent = d ? `${percent()}%` : '';
  syncStatus();
  syncRibbon();
  redrawRulers();
  markCurrent();
}

const prevView = app.viewChanged;
app.viewChanged = () => { prevView(); updateStatus(); };

app.redraw = () => { app.refreshViewer(true); void renderThumbs(true); };

let raf = 0;
function scheduleRefresh() {
  cancelAnimationFrame(raf);
  raf = requestAnimationFrame(() => {
    renderTabs();
    app.refreshViewer();
    void renderThumbs();
    app.refreshPanels();
    void refreshLeft();
    updateStatus();
  });
}

ws.on((e) => {
  if (e.type === 'closed') { dropPdf(e.id); const f = openedAs.get(e.id); openedAs.delete(e.id); if (f) files.drop(f.name, f.bytes); }
  if ((e.type === 'opened' && e.doc.id === ws.activeId) || e.type === 'activated') { app.page = 1; app.selPages.clear(); app.selection = undefined; clearMarks(); }
  scheduleRefresh();
});

/** the file each document was opened from, as tools may name it: kept while the document is open */
const openedAs = new Map<string, { name: string; bytes: Uint8Array }>();

function closeDoc(id: string) {
  const d = ws.get(id);
  if (d.dirty && !confirm(t.confirmClose)) return;
  ws.close(id, 'ui');
}

/* ------------------------------------------------------------------ open / save */

/** Opens a PDF as the active document; resolves to open_pdf's data. offers=false: the caller decides what to suggest. */
async function openBytes(bytes: Uint8Array, name: string, path?: string, o: { offers?: boolean; unsaved?: boolean } = {}): Promise<Record<string, any> | undefined> {
  if (!isPdf(bytes)) {
    files.add(name, bytes);
    // a Word file, a picture…: it can be made into a PDF right away
    if (/\.(docx?|xlsx?|pptx?|odt|ods|odp|rtf|html?|md|txt|csv|eml|msg|epub|jpe?g|png|tiff?|bmp|webp|gif)$/i.test(name)) toast(t.notPdf.replace('{name}', name), false, 12000, { label: t.makePdf, run: () => void convertFile(name, bytes) });
    else toast(t.notPdfOther.replace('{name}', name), true, 5000);
    return undefined;
  }
  files.add(name, bytes);
  // the tool gets the bytes themselves, not a copy written out as text
  const given: typeof ctx = { ...ctx, files: Object.assign(Object.create(files) as typeof files, { read: async () => bytes, resolve: () => path as string }) };
  let r = await callTool('open_pdf', { path: name, name }, given);
  for (let title = t.password; r.isError && /password/i.test(r.text); title = t.wrongPassword) {
    const pw = await ask(`${name}: ${title}`, '', '', false, true);
    if (pw === null) return undefined;
    r = await callTool('open_pdf', { path: name, name, password: pw }, given);
  }
  if (r.isError) { toast(said('open_pdf', r), true, 5000); return undefined; }
  if ((r.data as { damaged?: unknown } | undefined)?.damaged) void modal(t.damagedTitle, h('p', { style: { maxWidth: '460px' } }, t.damagedText), [{ label: 'OK', primary: true }]);
  const sigs = (r.data as { signatures?: number } | undefined)?.signatures;
  if (sigs) toast(`🔏 ${t.signedOpen.replace('{n}', String(sigs))}`, false, 7000);
  // opening a file is not a change: only edits make a document "unsaved"
  const d = activeDoc();
  if (d) {
    if (path) d.path = path;
    d.dirty = !!o.unsaved;
    openedAs.set(d.id, { name, bytes });
    const slow = (r.data as { slowPages?: number[] } | undefined)?.slowPages;
    if (slow) suspectPages(d.id, slow);
    renderTabs();
  }
  noteRecent(name, path);
  const lim = (r.data as { restricted?: Record<string, boolean> } | undefined)?.restricted;
  if (lim) {
    // what the author allows works without the owner password, and the document stays protected
    const may = [lim.fillingForms && t.mayFill, lim.annotating && t.mayComment, lim.documentAssembly && t.mayAssemble, lim.modifying && t.mayModify].filter(Boolean);
    toast(`🔒 ${t.restrictedOpen}${may.length ? ` ${t.restrictedAllows.replace('{list}', may.join(', '))}` : ''}`, false, may.length ? 10000 : 7000);
  }
  // text that copies as garbage (fonts without a character map): offer the OCR fix, it takes a while
  if ((r.data as { brokenText?: boolean } | undefined)?.brokenText) {
    void modal(t.brokenTextTitle, h('p', {}, t.brokenText), [
      { label: t.notNow },
      { label: t.fixText, primary: true, onClick: () => { void run('fix_text_encoding', {}); } },
    ]);
  }
  const data = (r.data ?? {}) as Record<string, any>;
  // a scan: offer to read its text (not for restricted or signed documents, which OCR would change)
  if (o.offers !== false && !data.restricted && !sigs) void offerScan(data);
  return data;
}
initTasks({
  open: openBytes,
  showSide: () => { main.classList.remove('noside'); if (narrow.matches) main.classList.add('nothumbs'); thumbsBtn.sync(); sideBtn.sync(); },
});

async function openDialog() {
  if (desktop) {
    for (const f of await desktop.openFiles()) await openBytes(f.data, f.name, f.path);
    return;
  }
  for (const f of await pickFiles('application/pdf,.pdf', true)) await openBytes(await fileBytes(f), f.name);
}
document.addEventListener('ustapdf:open', () => void openDialog());
/** Open a file by its place on disk (recent files, the last session); a file already open is shown instead. */
async function openPath(path: string, name = path.replace(/^.*[\\/]/, '')) {
  const have = ws.list().find((d) => d.path === path);
  if (have) return void ws.activate(have.id, 'ui');
  const bytes = await readRecent({ name, path, at: 0 });
  if (bytes) await openBytes(bytes, name, path);
}
document.addEventListener('ustapdf:open-recent', (e) => { const r = (e as CustomEvent<Recent>).detail; void openPath(r.path, r.name); });

app.save = async (saveAs = false) => {
  const d = activeDoc();
  if (!d) return;
  if (desktop) {
    let r: Awaited<ReturnType<typeof desktop.saveFile>>, out: Awaited<ReturnType<typeof docOps.savedBytes>>;
    try { out = await docOps.savedBytes(d); r = await desktop.saveFile({ name: d.name, path: saveAs ? undefined : d.path, data: out.bytes, saveAs: saveAs || !d.path, backup: localStorage.getItem('ustapdf.backup') !== '0' && !removedContent(d), withBackup: true }); }
    catch (e) { return toast(saidError(t.save, e), true, 6000, { label: t.saveAs, run: () => void app.save(true) }); }
    const p = typeof r === 'string' ? r : r?.path;
    const backup = typeof r === 'string' ? undefined : r?.backup;
    if (p) { ws.markSaved(d, p, 'ui'); noteRecent(d.name, p); toast(`${t.saved}: ${p.startsWith('content:') ? d.name : p}${out.password ? `\n${out.password === 'kept' ? t.savedLocked : t.savedUnlocked}` : ''}${backup ? `\n${t.backupMade}: ${backup}` : ''}`, out.password === 'lost', backup || out.password ? 6000 : 3200); }
    return;
  }
  if (!saveAs && d.path && bridge.connected && bridge.save(d.id)) return; // written by the MCP server to the original file
  let name = d.name;
  if (saveAs) {
    const n = await ask(t.saveAs, 'belge.pdf', d.name);
    if (!n) return;
    name = /\.pdf$/i.test(n) ? n : `${n}.pdf`;
  }
  download(name, (await docOps.savedBytes(d)).bytes);
  ws.markSaved(d, undefined, 'ui');
};

desktop?.onOpenFile((f) => void openBytes(f.data, f.name, f.path));
desktop?.onConvertFile?.((f) => void convertFile(f.name, new Uint8Array(f.data)));

/* ------------------------------------------------------------------ undo / redo / search */

function undo() {
  const d = activeDoc();
  if (d?.history.length) { ws.undo(d.id, 1, 'ui'); recorder.undo(); toast(`${t.undo}`); }
}
function redo() {
  const d = activeDoc();
  if (d?.future.length) { ws.redo(d.id, 1, 'ui'); toast(`${t.redo}`); }
}

mountFind(searchInput, viewwrap);
mountAnnotSelect(viewer);
mountFieldEdit();
mountPageExtras();
mountContextMenus(viewer, thumbs, { print: () => { void printDocument(); }, find: () => openFind() });

/* ------------------------------------------------------------------ keyboard */

const TOOL_KEYS: Record<string, ToolName> = { v: 'select', t: 'text', e: 'edittext', u: 'highlight', n: 'note', p: 'pen', r: 'rect', o: 'ellipse', a: 'arrow', l: 'line', i: 'image', s: 'signature', k: 'link', x: 'eraser' };

document.addEventListener('keydown', (e) => {
  const tag = (e.target as HTMLElement).tagName;
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target as HTMLElement).isContentEditable;
  const mod = e.ctrlKey || e.metaKey;
  if (e.key === 'F1') { e.preventDefault(); if (!document.querySelector('.modal-bg')) showHelp(); return; }
  if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); void app.save(e.shiftKey); return; }
  if (mod && e.key.toLowerCase() === 'o') { e.preventDefault(); void openDialog(); return; }
  if (mod && e.key.toLowerCase() === 'p') { e.preventDefault(); void printDocument(); return; }
  if (mod && e.key === ',') { e.preventDefault(); showPrefs(); return; }
  if (mod && e.key.toLowerCase() === 'w') { e.preventDefault(); if (ws.activeId) closeDoc(ws.activeId); return; }
  if (mod && e.key === 'Tab' && ws.list().length > 1) { e.preventDefault(); const l = ws.list(), i = l.findIndex((d) => d.id === ws.activeId); ws.activate(l[(i + (e.shiftKey ? -1 : 1) + l.length) % l.length].id, 'ui'); return; }
  if (typing) return;
  if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
  if (mod && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) { e.preventDefault(); redo(); return; }
  if (mod && e.key.toLowerCase() === 'f') { e.preventDefault(); openFind(); return; }
  if (mod && e.key.toLowerCase() === 'h') { e.preventDefault(); openFind(true); return; }
  if (e.key === 'F3') { e.preventDefault(); findNext(e.shiftKey); return; }
  if (mod && (e.key === '+' || e.key === '=')) { e.preventDefault(); setZoom(app.zoom * 1.2); return; }
  if (mod && e.key === '-') { e.preventDefault(); setZoom(app.zoom / 1.2); return; }
  if (mod && e.key === '0') { e.preventDefault(); applyFit('page'); return; }
  if (mod && e.key === '1') { e.preventDefault(); setPercent(100); return; }
  if (mod && e.key === '2') { e.preventDefault(); applyFit('width'); return; }
  if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) { e.preventDefault(); void goView(e.key === 'ArrowLeft' ? -1 : 1); return; }
  if (!mod && (e.key === 'Home' || e.key === 'End') && activeDoc()) { e.preventDefault(); app.goto(e.key === 'Home' ? 1 : activeDoc()!.pageCount); return; }
  if (e.key === 'Delete' && app.selPages.size) { void deleteSelected(); return; }
  if (e.key === 'Escape') { app.setTool('select'); return; }
  if (!mod && !e.altKey && e.key.toLowerCase() === 'h') { app.setTool(app.tool === 'hand' ? 'select' : 'hand'); return; }
  // one key for the tools used most; restricted documents refuse what their author does not allow, as with the buttons
  const quick = !mod && !e.altKey && !e.shiftKey && activeDoc() ? TOOL_KEYS[e.key.toLowerCase()] : undefined;
  if (quick) { e.preventDefault(); app.setTool(app.tool === quick ? 'select' : quick); return; }
  if (e.key === ' ' && !e.repeat) { e.preventDefault(); document.body.classList.add('space-pan'); return; }
  if (e.key === 'PageDown' || (e.key === 'ArrowRight' && !mod)) { e.preventDefault(); stepPage(1); return; }
  if (e.key === 'PageUp' || (e.key === 'ArrowLeft' && !mod)) { e.preventDefault(); stepPage(-1); return; }
});

document.addEventListener('keyup', (e) => { if (e.key === ' ') document.body.classList.remove('space-pan'); });
window.addEventListener('blur', () => document.body.classList.remove('space-pan'));

/* ------------------------------------------------------------------ files tools write (desktop) */
// A path chosen with Browse… is written as is; any other name opens the save dialog with that name.
if (desktop?.pickSavePath && desktop.writePath) {
  files.onWrite = async (p, bytes) => {
    if (/^([a-zA-Z]:[\\/]|\\\\|\/)/.test(p)) {
      try { return await desktop!.writePath!(p, bytes); } catch { /* not chosen in a dialog: ask */ }
    }
    const name = files.basename(p);
    const ext = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1];
    const chosen = await desktop!.pickSavePath!({ name, ext });
    if (!chosen) throw new Error(lang === 'tr' ? 'Kaydetme iptal edildi' : 'Saving was cancelled');
    return desktop!.writePath!(chosen, bytes);
  };
}

/* ------------------------------------------------------------------ drag & drop files */

document.addEventListener('dragover', (e) => {
  if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
});
document.addEventListener('drop', async (e) => {
  if (!e.dataTransfer?.files.length) return;
  e.preventDefault();
  for (const f of e.dataTransfer.files) await openBytes(await fileBytes(f), f.name, desktop?.pathForFile?.(f));
});

window.addEventListener('beforeunload', (e) => {
  if (ws.list().some((d) => d.dirty) && !desktop) e.preventDefault();
});

/* ------------------------------------------------------------------ start */

applyPrefs();
initWatchedFolders();
watchBridge();
initUpdates();
initDefaultApp();
initRecovery({ open: openBytes, openPath });
// the MCP bridge talks to a local UstaPDF MCP server; a phone has none
if (isAndroid) bridgePill.remove();
else startBridge((on, v) => {
  // after an update the AI app may still run the old MCP server (it starts it and keeps it until it restarts)
  const client = clientDisplayName(v?.client) ?? t.aiClient;
  const fill = (s: string) => s.replace(/\{client\}/g, client).replace('{server}', v?.server ? describeBuild(v.server) : t.bridgeUnknownBuild).replace('{editor}', describeBuild(BUILD));
  const warn = (on || v?.refused) && v && v.cmp !== 0 ? fill(v.cmp > 0 ? t.bridgeServerOld : t.bridgeEditorOld) : '';
  bridgePill.classList.toggle('on', on && !warn);
  bridgePill.classList.toggle('warn', !!warn);
  bridgePill.lastChild!.textContent = warn ? fill(t.bridgeOnOld) : on ? fill(t.bridgeOn) : t.bridgeOff;
  bridgePill.title = warn || t.bridgeTip;
  bridgePill.setAttribute('aria-label', warn || (on ? fill(t.bridgeOn) : t.bridgeTip));
});
// ?open=<url> opens a PDF from the same origin (used by the MCP server's open_editor link): never from another
// site, a data: address or another port, whatever the link that brought the user here says
const openAsked = new URLSearchParams(location.search).get('open');
const openParam = (() => {
  if (!openAsked || !/^https?:$/.test(location.protocol)) return null;
  try { const u = new URL(openAsked, location.href); return u.origin === location.origin ? u.href : null; } catch { return null; }
})();
if (openParam) fetch(openParam).then(async (r) => r.ok && openBytes(new Uint8Array(await r.arrayBuffer()), decodeURIComponent(openParam.split('/').pop() ?? 'document.pdf'))).catch(() => {});

scheduleRefresh();
