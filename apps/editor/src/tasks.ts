/*
 * Guided work: the task cards of the start screen, the offer to read a scanned document, and the
 * reports that say what an edit or a conversion did. Each task runs the same tools as the ribbon,
 * in the order the job needs them.
 */
import { quickLook, pagesToCheck, scan, type ConversionQuality, type ToolResult } from '@ustapdf/core';
import { app, activeDoc, desktop } from './app';
import { ctx, engine, files, ws } from './host';
import { lang, t } from './i18n';
import { fileBytes, h, icon, modal, pickFiles, run, said, toast } from './ui';
import { showPanel, showResult } from './panels';
import { reportProblem } from './report';
import { sayNote } from './say';
import { compareDocs, compareOpen } from './compare';
import { ocrOutcome, scanLanguages, scanOffer, type Scanned } from './scan-offer';
export type { Scanned } from './scan-offer';

export type TaskName = 'edit' | 'merge' | 'ocr' | 'form' | 'word' | 'compare';
interface Picked { name: string; data: Uint8Array; path?: string }
interface Host {
  /** opens a PDF as the active document; resolves to open_pdf's data, or nothing when it did not open */
  open(bytes: Uint8Array, name: string, path?: string, o?: { offers?: boolean }): Promise<Record<string, any> | undefined>;
  /** shows the right panel */
  showSide(): void;
}
let host: Host;
export function initTasks(h0: Host) {
  host = h0;
  document.addEventListener('ustapdf:task', (e) => void TASKS[(e as CustomEvent<TaskName>).detail]?.());
}

const fill = (s: string, v: Record<string, string | number>) => s.replace(/\{(\w+)\}/g, (m, k) => (k in v ? String(v[k]) : m));

async function pick(multiple: boolean): Promise<Picked[]> {
  if (desktop) return desktop.openFiles();
  const out: Picked[] = [];
  for (const f of await pickFiles('application/pdf,.pdf', multiple)) out.push({ name: f.name, data: await fileBytes(f) });
  return out;
}

/** Pick one PDF and open it; nothing when the user gave up. */
async function openOne(): Promise<Record<string, any> | undefined> {
  const [f] = await pick(false);
  return f && host.open(f.data, f.name, f.path, { offers: false });
}

/** The open document as a Word file: asks only how the lines should end. */
export async function exportWord() {
  const way = (value: string, name: string, sub: string, on = false) => { const i = h('input', { type: 'radio', name: 'wordway', value, checked: on }) as HTMLInputElement; return [i, h('label', { class: 'check wordway' }, i, h('span', {}, h('strong', {}, name), h('small', {}, sub)))] as const; };
  const [, flow] = way('flow', t.wordFlow, t.wordFlowSub, true), [exact, exactRow] = way('exact', t.wordExact, t.wordExactSub);
  let go = false;
  await modal(t.wordTitle, h('div', { class: 'field-form' }, flow, exactRow), [{ label: t.close }, { label: t.wordGo, primary: true, onClick: () => { go = true; } }]);
  if (!go) return;
  const r = await run('export_document', { format: 'docx', ...(exact.checked ? { lines: 'exact' } : {}) }, { quiet: true });
  if (!r.isError) conversionReport(r);
}

/* ------------------------------------------------------------------ scanned documents */

/** Scanned pages were found: offer to read their text. */
export function offerOcr(s: Scanned | undefined) {
  const offer = scanOffer(s);
  if (!s || offer.kind === 'none') return;
  const some = offer.some;
  const list = ranges(s.pages);
  if (offer.kind === 'note') return toast(fill(t.scannedOne, { pages: list }), false, 9000);
  // only the scanned pages are read
  const pages = some ? list : undefined;
  const lead = some ? fill(t.scannedSome, { n: s.pages.length, total: s.total, pages: list.length > 60 ? `${list.slice(0, 60)}…` : list }) : '';
  void modal(some ? t.scannedSomeTitle : t.scannedTitle, h('div', { style: { maxWidth: '460px' } }, lead ? h('p', {}, h('strong', {}, lead)) : null, h('p', {}, t.scannedText)), [
    { label: t.notNow },
    { label: t.makeEditable, onClick: () => { void readScan('editable', pages); } },
    { label: t.makeSearchable, primary: true, onClick: () => { void readScan('searchable', pages); } },
  ]);
}
/**
 * After open_pdf: offer to read the scanned pages. Opening reads the first pages only, so that a
 * long document is on screen at once; the others are read here, a part at a time, and the offer
 * comes when every page was read. A sample would miss a scanned page between two that were read.
 */
export async function offerScan(data: Record<string, any>): Promise<boolean> {
  const d = activeDoc(), first = data.scanned as Scanned | undefined;
  const total = d?.pageCount ?? 0, at = ctx.scanAtOpen ?? total;
  if (!d || total <= at) { offerOcr(first); return !!first?.pages.length; }
  const { id, bytes } = d, pages = [...(first?.pages ?? [])];
  const same = () => { try { return ws.get(id).bytes === bytes; } catch { return false; } };
  const look = quickLook(engine, 10_000);
  for (let from = at + 1; from <= total; from += SCAN_PART) {
    await new Promise((r) => setTimeout(r, 0)); // the window stays usable between parts
    if (!same()) return false; // closed or changed meanwhile: the page numbers no longer hold
    const part = await scan.scannedPages(look, bytes, total, { from, to: Math.min(total, from + SCAN_PART - 1) });
    if (part) pages.push(...part.pages);
  }
  if (!same()) return false;
  offerOcr({ pages, checked: total, total });
  return pages.length > 0;
}
const SCAN_PART = 100;
function ranges(p: number[]): string {
  const out: string[] = [];
  for (let i = 0; i < p.length; i++) { let j = i; while (p[j + 1] === p[j] + 1) j++; out.push(j > i ? `${p[i]}-${p[j]}` : String(p[i])); i = j; }
  return out.join(',');
}

/** The pages are in another alphabet than was read: ask for their language and read them again. */
function askScanLanguage(mode: 'searchable' | 'editable', pages: string) {
  const sel = h('select', {}, h('option', { value: '' }, '—'), ...scanLanguages(lang).map((l) => h('option', { value: l.code }, l.name))) as HTMLSelectElement;
  void modal(t.ocrOtherTitle, h('div', { style: { maxWidth: '460px' } }, h('p', {}, fill(t.ocrOtherText, { pages: pages.length > 60 ? `${pages.slice(0, 60)}…` : pages })), h('label', {}, t.ocrOtherLang, sel)), [
    { label: t.notNow },
    { label: t.ocrOtherRead, primary: true, onClick: () => { if (!sel.value) { sel.focus(); return false; } void readScan(mode, pages, sel.value); } },
  ]);
}

async function readScan(mode: 'searchable' | 'editable', pages?: string, language?: string) {
  toast(t.ocrWorking, false, 900000);
  const r = await run('ocr', { ...(mode === 'editable' ? { mode } : {}), ...(pages ? { pages } : {}), ...(language ? { lang: language } : {}) }, { quiet: true });
  if (r.isError) return;
  const o = ocrOutcome((r.data as { pages?: { page?: number; words: number; skipped?: string; unread?: boolean; unsure?: boolean; asImage?: number }[] } | undefined)?.pages);
  if (o.unread.length) askScanLanguage(mode, ranges(o.unread));
  if (!o.words) {
    if (o.unread.length) return toast(t.ocrOtherLeft, false, 9000);
    // an alphabet the bundled fonts do not have: the words can be searched, and stay in the picture
    if (o.hidden) return toast(fill(t.ocrDoneSearchable, { pages: o.read, words: o.hidden }) + ` ${t.ocrStayPicture}`, false, 12000);
    // pages that have their text already are not read again: that is not "nothing found"
    if (o.hadText && !o.read) { toast(t.ocrHasText, false, 9000); if (mode === 'editable') app.setTool('edittext'); return; }
    return toast(t.ocrNothing, true, 6000);
  }
  toast(fill(mode === 'editable' ? t.ocrDoneEditable : t.ocrDoneSearchable, { pages: o.read, words: o.words }) + (o.hadText ? ` ${fill(t.ocrSomeHadText, { n: o.hadText })}` : ''), false, 10000);
  if (mode === 'editable') app.setTool('edittext');
}

/* ------------------------------------------------------------------ what a conversion kept */

const MARK: Record<string, string> = { kept: '✓', partly: '◐', 'not kept': '–', unknown: '?' };

/** The report of a conversion (looks, text, editing, what was left out), or nothing for other results. */
export function qualityBox(r: ToolResult): HTMLElement | null {
  const d = r.data as { quality?: ConversionQuality; warnings?: string[]; path?: string } | undefined;
  const q = d?.quality;
  if (!q) return null;
  const level = (v: string) => (v === 'kept' ? t.kept : v === 'partly' ? t.partly : v === 'unknown' ? t.notKnown : t.notKept);
  const row = (label: string, v: string, value = level(v)) => h('div', { class: `qrow q-${v.replace(' ', '')}` }, h('span', { class: 'qmark', 'aria-hidden': 'true' }, MARK[v] ?? ''), h('span', {}, label), h('strong', {}, value));
  const m = q.measured;
  const lost = q.lost.map((k) => (t as Record<string, string>)[`lost_${k}`] ?? k);
  return h('div', { class: 'quality' },
    row(t.convText, q.text, m?.words ? fill(t.pctKept, { p: Math.floor(m.share * 100) }) : undefined),
    m?.words ? h('div', { class: 'qengine' }, fill(t.convMeasured, { kept: m.kept, words: m.words }), m.tablesFound ? ` ${fill(t.convTables, { found: m.tablesFound, written: m.tablesWritten ?? '?' })}` : '') : null,
    m && m.words > 20 && m.order !== undefined && m.order < 0.8 ? h('div', { class: 'qengine' }, fill(t.convOrder, { p: Math.floor(m.order * 100) })) : null,
    m?.parts ? h('div', { class: 'qengine' }, fill(t.convMoved, { n: m.parts, p: Math.max(1, Math.round((m.moved ?? 0) * 100)) })) : null,
    q.found ? h('div', { class: 'qengine' }, fill(t.convFound, { headings: q.found.headings, paragraphs: q.found.paragraphs, items: q.found.listItems, tables: q.found.tables })) : null,
    pagesBox(q),
    row(t.convLooks, q.looks), row(t.convEditing, q.editing),
    m ? h('div', { class: 'qengine' }, t.convNotMeasured) : null,
    lost.length ? h('div', { class: 'qlost' }, h('strong', {}, t.convLost), h('ul', {}, ...lost.map((x) => h('li', {}, x)))) : null,
    d?.warnings?.length ? h('details', {}, h('summary', {}, fill(t.convNotes, { n: d.warnings.length })), h('ul', {}, ...d.warnings.map((x) => h('li', {}, sayNote(x, lang === 'tr'))))) : null,
    h('div', { class: 'qengine' }, fill(t.convEngine, { engine: q.engine === 'LibreOffice' ? 'LibreOffice' : t.convBuiltIn })));
}

/** Page by page: either every page came through whole, or the pages to look at, each a button that goes there. */
function pagesBox(q: ConversionQuality): HTMLElement | null {
  if (!q.pages || q.pages.length < 2) return null;
  const check = pagesToCheck(q);
  if (!check.length) return h('div', { class: 'qrow q-kept' }, h('span', { class: 'qmark', 'aria-hidden': 'true' }, MARK.kept), h('span', {}, t.convPages), h('strong', {}, fill(t.convPagesAll, { n: q.pages.length })));
  // the window the report stands in is closed by its own Close button (the report window, or the form of the tool), then the page is shown
  const go = (page: number, e: MouseEvent) => { [...((e.currentTarget as HTMLElement).closest('.modal')?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === t.close)?.click(); app.goto(page); };
  return h('div', { class: 'qpages' },
    h('div', { class: 'qrow q-partly' }, h('span', { class: 'qmark', 'aria-hidden': 'true' }, MARK.partly), h('span', {}, t.convPages), h('strong', {}, fill(t.convPagesCheck, { n: check.length, total: q.pages.length }))),
    h('div', { class: 'qpagelist' }, ...check.slice(0, 40).map((p) => h('button', { type: 'button', title: t.convPageGo, onclick: (e: MouseEvent) => go(p.page, e) },
      `${t.page} ${p.page} · ${p.words ? fill(t.convPageShare, { p: Math.floor((p.kept / p.words) * 100) }) : t.convPageNoText}`)), check.length > 40 ? h('span', { class: 'qengine' }, '…') : null),
    h('div', { class: 'qengine' }, t.convPagesHint));
}

/** The one sentence a user needs after a conversion: all is there, or what to look at. */
export function conversionNote(q: ConversionQuality): { good: boolean; text: string } {
  const check = pagesToCheck(q), m = q.measured;
  if (q.lost.includes('noText')) return { good: false, text: t.lost_noText };
  if (q.text === 'not kept') return { good: true, text: t.convSayPicture };
  if (check.length) return { good: false, text: fill(t.convSayPages, { pages: ranges(check.map((p) => p.page)) }) };
  if (m?.words && m.share < 0.98) return { good: false, text: fill(t.convSayWords, { p: Math.floor(m.share * 100) }) };
  return { good: true, text: q.looks === 'not kept' ? t.convSayText : t.convSayGood };
}

/** What to show after a conversion: a title, one sentence, the details folded, and what can be done with the file. */
export function conversionResult(r: ToolResult): { title: string; body: HTMLElement; actions: { label: string; primary?: boolean; onClick: () => Promise<false> }[] } | undefined {
  const box = r.isError ? null : qualityBox(r);
  if (!box) return undefined;
  const d = r.data as { path?: string; quality: ConversionQuality; warnings?: string[] }, q = d.quality;
  const file = d.path ?? '', ext = /\.([a-z]+)$/i.exec(file)?.[1].toLowerCase() ?? '';
  const title = fill(t.convReady, { kind: ({ docx: 'Word', xlsx: 'Excel', pptx: 'PowerPoint' } as Record<string, string>)[ext] ?? (ext ? ext.toUpperCase() : 'PDF') });
  const said = conversionNote(q);
  // the report as text, for a note or a message: what the window says, in the user's language
  const copy = () => { void navigator.clipboard.writeText(`${t.convTitle}\n${box.innerText}`).then(() => toast(t.convCopied), () => toast(t.convCopyFailed, true)); return false; };
  // a file saved by the desktop program can be opened from here
  const saved = !!desktop?.openWritten && /[\\/]/.test(file);
  const open = async (how: 'open' | 'show') => { if (!await desktop!.openWritten!(file, how).catch(() => false)) { toast(t.convCannotOpen, true); } return false as const; }; // the window stays: the file may be opened and shown
  const body = h('div', { class: 'convdone' },
    file && saved ? h('div', { class: 'convfile' }, file.split(/[\\/]/).pop()!) : null,
    h('p', { class: said.good ? 'convgood' : 'convwarn' }, said.text),
    h('details', {}, h('summary', {}, t.convDetails), box, h('div', { class: 'row' }, h('button', { type: 'button', onclick: copy }, t.convCopy), h('button', { type: 'button', onclick: () => reportProblem({ tool: `export ${ext}`, message: said.text }) }, t.repButton))));
  const opens = ['docx', 'xlsx', 'pptx', 'pdf'].includes(ext);
  const actions = saved ? [{ label: t.convShow, primary: !opens, onClick: () => open('show') }, ...(opens ? [{ label: t.convOpen, primary: true, onClick: () => open('open') }] : [])] : [];
  return { title, body, actions };
}

/** Show the report of a conversion that made a new document or file. */
export function conversionReport(r: ToolResult) {
  const c = conversionResult(r);
  if (c) void modal(c.title, c.body, [{ label: t.close, primary: !c.actions.length }, ...c.actions]);
}

/* ------------------------------------------------------------------ what a text edit did */

/** A replace_text preview in the user's own language: how the text would change, or nothing for other results. */
export function effectsBox(r: ToolResult): HTMLElement | null {
  const d = r.data as { preview?: boolean; matches?: unknown[]; effects?: Record<string, number> } | undefined;
  const e = d?.effects;
  if (!d?.preview || !e) return null;
  const line = (cls: string, text: string, n?: number) => h('div', { class: `fx ${cls}` }, fill(text, { n: n ?? 0 }));
  return h('div', { class: 'effects' },
    h('strong', {}, fill(t.pvCount, { n: d.matches?.length ?? 0 })),
    e.direct ? line('ok', t.pvDirect, e.direct) : null,
    e.scanned ? line('warn', t.pvScanned, e.scanned) : null,
    e.covered ? line('warn', t.pvCovered, e.covered) : null,
    e.shrunk ? line('warn', t.pvSizeSmaller, e.shrunk) : line('ok', t.pvSizeSame),
    e.reflowLines ? line('note', t.pvLayoutMoves, e.reflowLines) : line('ok', t.pvLayoutNone),
    e.overflows ? line('bad', t.pvOverflow, e.overflows) : null,
    h('div', { class: 'qengine' }, t.pvApply));
}

/** After an edit made on the page: warn when the result is not what the page looked like before. */
export function editWarning(r: ToolResult) {
  const list = r.data && 'results' in (r.data as object) ? ((r.data as any).results as { data?: any }[]).map((x) => x.data) : [r.data];
  const sum = { overflows: 0, shrunk: 0, covered: 0 };
  for (const d of list) for (const k of Object.keys(sum) as (keyof typeof sum)[]) sum[k] += Number((d as any)?.effects?.[k] ?? 0);
  const msg = sum.overflows ? t.editOverflow : sum.shrunk ? t.editShrunk : sum.covered ? t.editCovered : '';
  if (msg) toast(`⚠ ${msg}`, false, 9000);
}

/* ------------------------------------------------------------------ tasks */

const TASKS: Record<TaskName, () => Promise<void>> = {
  async edit() {
    if (!await openOne()) return;
    app.setTool('edittext');
    toast(t.taskEditHint, false, 8000);
  },
  async merge() {
    const picked = await pick(true);
    if (!picked.length) return;
    if (picked.length < 2) return toast(t.taskMergeNeed, true);
    // files of the same name from different folders must not replace each other
    const names: string[] = [];
    for (const f of picked) {
      let name = f.name;
      for (let i = 2; names.includes(name); i++) name = f.name.replace(/(\.pdf)?$/i, ` (${i})$1`);
      names.push(name);
      files.add(name, f.data);
    }
    await run('merge_documents', { sources: names.map((doc) => ({ doc })) });
    for (const n of names) files.drop(n);
  },
  async ocr() {
    const data = await openOne();
    if (!data) return;
    if (!(await offerScan(data))) toast(t.taskOcrHasText, false, 8000);
  },
  async form() {
    const data = await openOne();
    if (!data) return;
    const showForm = () => { showPanel('form'); host.showSide(); };
    if (data.info?.hasForm) { showForm(); return toast(t.taskFormHint, false, 8000); }
    void modal(t.taskFormNoneTitle, h('p', { style: { maxWidth: '460px' } }, t.taskFormNone), [
      { label: t.notNow },
      { label: t.taskFormFind, primary: true, onClick: () => { void run('detect_form_fields', {}).then((r) => { if (!r.isError && !/^No empty/.test(r.text)) showForm(); }); } },
    ]);
  },
  async word() { if (await openOne()) await exportWord(); },
  async compare() {
    // the documents that are open are the ones meant
    if (await compareOpen()) return;
    const picked = await pick(true);
    if (!picked.length) return;
    if (picked.length !== 2) return toast(t.taskCompareNeed, true);
    const ids: string[] = [];
    for (const f of picked) {
      if (!await host.open(f.data, f.name, f.path, { offers: false })) return;
      ids.push(activeDoc()!.id);
    }
    await compareDocs(ids[0], ids[1]);
  },
};

const CARDS: [TaskName, string][] = [['edit', 'edittext'], ['merge', 'merge_documents'], ['ocr', 'ocr'], ['form', 'form'], ['word', 'export_document'], ['compare', 'lTwo']];

/** The task cards of the start screen. */
export function taskCards(): HTMLElement {
  const T = t as Record<string, string>;
  return h('div', { class: 'tasks' },
    h('div', { class: 'tasks-title' }, t.tasksTitle),
    h('div', { class: 'tasks-grid' }, ...CARDS.map(([name, ic]) => {
      const key = `task${name[0].toUpperCase()}${name.slice(1)}`;
      return h('button', { class: 'task', onclick: () => document.dispatchEvent(new CustomEvent('ustapdf:task', { detail: name })) },
        icon(ic), h('span', { class: 'task-text' }, h('strong', {}, T[key]), h('small', {}, T[`${key}Sub`])));
    })));
}

/* ------------------------------------------------------------------ a web page as a PDF (desktop) */

export async function webToPdfDialog() {
  if (!desktop?.webToPdf) return;
  const tr = lang === 'tr';
  const url = h('input', { type: 'url', placeholder: 'https://', style: { width: '100%' } }) as HTMLInputElement;
  const paper = h('select', {}, ...['A4', 'A3', 'A5', 'Letter', 'Legal'].map((p) => h('option', { value: p }, p))) as HTMLSelectElement;
  const landscape = h('input', { type: 'checkbox' }) as HTMLInputElement, background = h('input', { type: 'checkbox', checked: true }) as HTMLInputElement;
  const note = h('div', { class: 'muted', style: { fontSize: '12px' } }, tr ? 'Sayfa, düzenleyiciden ayrı gizli bir pencerede açılır; oturum açmanızı isteyen sayfalar oturumsuz hâliyle alınır.' : 'The page is opened in a hidden window apart from the editor; pages that need you to sign in are taken as they look signed out.');
  await modal(tr ? 'Web sayfasından PDF' : 'Web page to PDF', h('div', { class: 'field-form' },
    h('label', {}, tr ? 'Adres' : 'Address', url),
    h('div', { class: 'field-sub' }, h('label', {}, tr ? 'Kâğıt' : 'Paper', paper), h('label', { class: 'check' }, landscape, tr ? 'Yatay' : 'Landscape')),
    h('label', { class: 'check' }, background, tr ? 'Arka plan renkleri ve resimleri' : 'Background colours and pictures'), note), [
    { label: t.close },
    {
      label: tr ? 'PDF yap' : 'Make PDF', primary: true, onClick: async () => {
        const address = /^[a-z][a-z0-9+.-]*:/i.test(url.value.trim()) ? url.value.trim() : `https://${url.value.trim()}`;
        if (!/^https?:\/\/[^\s/]+/i.test(address)) { note.textContent = tr ? 'https:// ile başlayan bir web adresi yazın.' : 'Enter a web address that starts with https://.'; url.focus(); return false; }
        note.textContent = tr ? 'Sayfa yükleniyor…' : 'Loading the page…';
        const r = await desktop!.webToPdf!({ url: address, paper: paper.value, landscape: landscape.checked, background: background.checked });
        if (!r.ok || !r.data) { note.textContent = (tr ? 'Sayfa PDF yapılamadı: ' : 'The page could not be made into a PDF: ') + (r.error ?? ''); return false; }
        await host.open(new Uint8Array(r.data), r.name ?? 'web.pdf', undefined, { offers: false });
      },
    },
  ]);
}

/* ------------------------------------------------------------------ a file handed over to become a PDF (Explorer's right-click entry) */

const PICTURE = /\.(jpe?g|png|tiff?|bmp|webp|gif)$/i;
/** The tool and its arguments that turn this file into a PDF. */
export const convertCall = (name: string): { tool: 'images_to_pdf' | 'convert_to_pdf'; args: Record<string, unknown> } =>
  (PICTURE.test(name) ? { tool: 'images_to_pdf', args: { paths: [name], name: name.replace(/\.[^.]+$/, '.pdf') } } : { tool: 'convert_to_pdf', args: { path: name } });

export async function convertFile(name: string, bytes: Uint8Array) {
  files.add(name, bytes);
  const c = convertCall(name);
  toast(lang === 'tr' ? `${name} PDF yapılıyor…` : `Making a PDF of ${name}…`, false, 20000);
  const r = await run(c.tool, c.args, { quiet: true });
  document.querySelector('.toast')?.remove();
  if (r.isError) toast(said(c.tool, r), true, 8000);
  else files.drop(name, bytes);
}

/* ------------------------------------------------------------------ scanning from a scanner (desktop, Windows) */

export async function scanDialog() {
  if (!desktop?.scanners || !desktop.scan) return;
  const tr = lang === 'tr';
  const found = await desktop.scanners().catch(() => undefined);
  if (!found?.supported) return toast(tr ? 'Tarayıcıdan tarama Windows\'ta kullanılabilir.' : 'Scanning from a scanner is available on Windows.', true);
  if (!found.scanners.length) return toast(tr ? 'Windows\'a tanıtılmış bir tarayıcı bulunamadı. Tarayıcının açık ve bağlı olduğunu denetleyin.' : 'No scanner known to Windows was found. Check that the scanner is on and connected.', true, 8000);
  const device = h('select', {}, ...found.scanners.map((s) => h('option', { value: s.id }, s.name))) as HTMLSelectElement;
  const source = h('select', {}, h('option', { value: 'flatbed' }, tr ? 'Cam (tek sayfa)' : 'Glass (one page)'), h('option', { value: 'feeder' }, tr ? 'Besleyici (tüm sayfalar)' : 'Feeder (every sheet)')) as HTMLSelectElement;
  const color = h('select', {}, h('option', { value: 'color' }, tr ? 'Renkli' : 'Colour'), h('option', { value: 'gray' }, tr ? 'Gri tonlama' : 'Greyscale'), h('option', { value: 'bw' }, tr ? 'Siyah beyaz (metin)' : 'Black and white (text)')) as HTMLSelectElement;
  const dpi = h('select', {}, ...[150, 200, 300, 600].map((d) => h('option', { value: String(d), selected: d === 300 }, `${d} dpi`))) as HTMLSelectElement;
  const note = h('div', { class: 'muted', style: { fontSize: '12px' } }, tr ? 'Kâğıdı tarayıcıya yerleştirip "Tara"ya basın. Camdan birkaç sayfa için her sayfada yeniden basın.' : 'Put the paper in the scanner and press "Scan". For several pages from the glass, press it again for each page.');
  const pages: { name: string; data: Uint8Array }[] = [];
  let busy = false;
  const finish = async () => {
    if (!pages.length) return;
    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '-');
    const names = pages.map((p, i) => { const n = `scan-${stamp}-${String(i + 1).padStart(3, '0')}.png`; files.add(n, new Uint8Array(p.data)); return n; });
    await run('images_to_pdf', { paths: names, name: `${tr ? 'Tarama' : 'Scan'} ${stamp}.pdf` }, { quiet: true });
    for (const n of names) files.drop(n);
  };
  await modal(tr ? 'Tarayıcıdan tara' : 'Scan from a scanner', h('div', { class: 'field-form' },
    h('label', {}, tr ? 'Tarayıcı' : 'Scanner', device),
    h('div', { class: 'field-sub' }, h('label', {}, tr ? 'Kâğıt' : 'Paper', source), h('label', {}, tr ? 'Renk' : 'Colour', color), h('label', {}, tr ? 'Çözünürlük' : 'Resolution', dpi)),
    note), [
    { label: t.close },
    {
      label: tr ? 'Tara' : 'Scan', onClick: async () => {
        if (busy) return false;
        busy = true;
        note.textContent = tr ? 'Taranıyor…' : 'Scanning…';
        const r = await desktop!.scan!({ device: device.value, dpi: Number(dpi.value), color: color.value as 'color' | 'gray' | 'bw', source: source.value as 'flatbed' | 'feeder' }).catch((e) => ({ ok: false, error: String(e?.message ?? e), pages: undefined }));
        busy = false;
        if (!r.ok || !r.pages?.length) { note.textContent = (tr ? 'Taranamadı: ' : 'The scan failed: ') + (r.error ?? ''); return false; }
        pages.push(...r.pages);
        note.textContent = tr ? `${pages.length} sayfa tarandı. Başka sayfa için yeniden "Tara"ya, bitirmek için "PDF yap"a basın.` : `${pages.length} page(s) scanned. Press "Scan" again for another page, or "Make PDF" to finish.`;
        return false;
      },
    },
    { label: tr ? 'PDF yap' : 'Make PDF', primary: true, onClick: async () => { if (busy) return false; if (!pages.length) { note.textContent = tr ? 'Önce bir sayfa tarayın.' : 'Scan a page first.'; return false; } await finish(); } },
  ]);
}
