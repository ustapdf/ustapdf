/*
 * Guided work: the task cards of the start screen, the offer to read a scanned document, and the
 * reports that say what an edit or a conversion did. Each task runs the same tools as the ribbon,
 * in the order the job needs them.
 */
import type { ToolResult } from '@ustapdf/core';
import { app, activeDoc, desktop } from './app';
import { files } from './host';
import { t } from './i18n';
import { fileBytes, h, icon, modal, pickFiles, run, toast } from './ui';
import { showPanel, showResult } from './panels';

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

/* ------------------------------------------------------------------ scanned documents */

/** A scanned document was opened: offer to read its text. */
export function offerOcr() {
  void modal(t.scannedTitle, h('p', { style: { maxWidth: '460px' } }, t.scannedText), [
    { label: t.notNow },
    { label: t.makeEditable, onClick: () => { void readScan('editable'); } },
    { label: t.makeSearchable, primary: true, onClick: () => { void readScan('searchable'); } },
  ]);
}

async function readScan(mode: 'searchable' | 'editable') {
  toast(t.ocrWorking, false, 900000);
  const r = await run('ocr', mode === 'editable' ? { mode } : {}, { quiet: true });
  if (r.isError) return;
  const read = [...r.text.matchAll(/^p\d+: (\d+) words/gm)];
  const words = read.reduce((n, m) => n + Number(m[1]), 0);
  if (!words) return toast(t.ocrNothing, true, 6000);
  toast(fill(mode === 'editable' ? t.ocrDoneEditable : t.ocrDoneSearchable, { pages: read.length, words }), false, 10000);
  if (mode === 'editable') app.setTool('edittext');
}

/* ------------------------------------------------------------------ what a conversion kept */

const MARK: Record<string, string> = { kept: '✓', partly: '◐', 'not kept': '✕' };

/** The report of a conversion (looks, text, editing, what was left out), or nothing for other results. */
export function qualityBox(r: ToolResult): HTMLElement | null {
  const d = r.data as { quality?: { engine: string; looks: string; text: string; editing: string; lost: string[] }; warnings?: string[]; path?: string } | undefined;
  const q = d?.quality;
  if (!q) return null;
  const level = (v: string) => (v === 'kept' ? t.kept : v === 'partly' ? t.partly : t.notKept);
  const row = (label: string, v: string) => h('div', { class: `qrow q-${v.replace(' ', '')}` }, h('span', { class: 'qmark', 'aria-hidden': 'true' }, MARK[v] ?? ''), h('span', {}, label), h('strong', {}, level(v)));
  const lost = q.lost.map((k) => (t as Record<string, string>)[`lost_${k}`] ?? k);
  return h('div', { class: 'quality' },
    row(t.convLooks, q.looks), row(t.convText, q.text), row(t.convEditing, q.editing),
    lost.length ? h('div', { class: 'qlost' }, h('strong', {}, t.convLost), h('ul', {}, ...lost.map((x) => h('li', {}, x)))) : null,
    d?.warnings?.length ? h('details', {}, h('summary', {}, fill(t.convNotes, { n: d.warnings.length })), h('ul', {}, ...d.warnings.map((x) => h('li', {}, x)))) : null,
    h('div', { class: 'qengine' }, fill(t.convEngine, { engine: q.engine === 'LibreOffice' ? 'LibreOffice' : t.convBuiltIn })));
}

/** Show the report of a conversion that made a new document or file. */
export function conversionReport(r: ToolResult) {
  const box = qualityBox(r);
  if (box) void modal(t.convTitle, box, [{ label: t.close, primary: true }]);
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
  },
  async ocr() {
    const data = await openOne();
    if (!data) return;
    if (data.scanned) offerOcr();
    else toast(t.taskOcrHasText, false, 8000);
  },
  async form() {
    const data = await openOne();
    if (!data) return;
    const showForm = () => { showPanel('form'); host.showSide(); };
    if (data.info?.hasForm) { showForm(); return toast(t.taskFormHint, false, 8000); }
    void modal(t.taskFormNoneTitle, h('p', { style: { maxWidth: '460px' } }, t.taskFormNone), [
      { label: t.notNow },
      { label: t.taskFormFind, primary: true, onClick: () => { void run('detect_form_fields', {}).then((r) => { if (!r.isError) showForm(); }); } },
    ]);
  },
  async word() {
    if (!await openOne()) return;
    const r = await run('export_document', { format: 'docx' }, { quiet: true });
    if (!r.isError) conversionReport(r);
  },
  async compare() {
    const picked = await pick(true);
    if (!picked.length) return;
    if (picked.length !== 2) return toast(t.taskCompareNeed, true);
    const ids: string[] = [];
    for (const f of picked) {
      if (!await host.open(f.data, f.name, f.path, { offers: false })) return;
      ids.push(activeDoc()!.id);
    }
    const r = await run('compare_visual', { a: ids[0], b: ids[1] }, { quiet: true });
    if (r.isError) return;
    const out = h('div', { class: 'compare-out' });
    showResult(out, r);
    void modal(`${picked[0].name} ↔ ${picked[1].name}`, out, [{ label: t.close, primary: true }]);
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
