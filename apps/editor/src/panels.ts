/* Right-hand panel: AI assistant, every tool as a form, document properties, form filling. */
import { choiceName } from './choices';
import { availableTools, document as docOps, forms, annotations, model3d as m3d, restrictionsOf, toolJsonSchema, type DocEntry, ToolDef, ToolResult } from '@ustapdf/core';
import { app, activeDoc, desktop } from './app';
import { ctx, download, files, ws } from './host';
import { categoryTitles, lang, paramDescription, paramLabel, t, toolDescription, toolTitle } from './i18n';
import { toolHelp } from './toolhelp';
import { ask, fileBytes, h, menu, pickFiles, run, said, toast, type MenuItem } from './ui';
import { sayDone, saySignatures } from './say';
import { formDataBar } from './field-edit';
import { commentFacets, commentThreads, commentView, DEFAULT_VIEW, type Comment, type CommentView } from './comment-list';
import { commentActions, commentsOf, dateText, pickComment, removeComment, replyTo, stateName } from './annot-select';
import { markAdd, markAt, markCount, markIndent, markMove, markOutdent, markRemove, markRename, markStep, type Mark, type Path } from './outline-edit';
import { mountAi } from './ai';
import { pagesArg } from './thumbs';
import { workflowsPanel, workflowsTabTitle } from './workflows';
import { recorder } from './recorder';
import { conversionReport, conversionResult, effectsBox } from './tasks';
import { reportProblem } from './report';
import { activityPanel } from './activity';

type Tab = 'ai' | 'tools' | 'flows' | 'log' | 'doc' | 'form';
let current: Tab = (localStorage.getItem('ustapdf.panel') as Tab) || 'ai';
let body: HTMLElement;
let tabsEl: HTMLElement;
let aiEl: HTMLElement | undefined;
let toolsEl: HTMLElement | undefined;
let flowsEl: HTMLElement | undefined;
let logEl: HTMLElement | undefined;
let shownKey = '';

export function mountPanels(el: HTMLElement) {
  tabsEl = h('div', { class: 'ptabs' });
  body = h('div', { class: 'pbody' });
  el.replaceChildren(tabsEl, body);
  app.refreshPanels = () => refresh();
  renderTabs();
  refresh(true);
  recorder.onChange(() => renderTabs());
}

function renderTabs() {
  const tabs: [Tab, string][] = [['ai', t.ai], ['tools', t.tools], ['flows', workflowsTabTitle()], ['log', t.activity], ['doc', t.props], ['form', t.forms]];
  tabsEl.replaceChildren(...tabs.map(([k, label]) => h('button', {
    class: k === current ? 'active' : '',
    'aria-pressed': String(k === current),
    onclick: () => { current = k; localStorage.setItem('ustapdf.panel', k); renderTabs(); refresh(true); },
  }, label)));
}

export function showPanel(tab: Tab) {
  current = tab;
  renderTabs();
  refresh(true);
}

function refresh(force = false) {
  const d = activeDoc();
  const key = `${current}:${d?.id}:${d?.version}`;
  if (!force && key === shownKey) return;
  shownKey = key;
  body.className = `pbody${current === 'ai' ? ' ai' : ''}`;
  if (current === 'ai') {
    aiEl ??= mountAi();
    if (body.firstChild !== aiEl) body.replaceChildren(aiEl);
  } else if (current === 'tools') {
    toolsEl ??= toolForms();
    if (body.firstChild !== toolsEl) body.replaceChildren(toolsEl);
  } else if (current === 'flows') {
    const fresh = !flowsEl;
    flowsEl ??= workflowsPanel();
    if (body.firstChild !== flowsEl) body.replaceChildren(flowsEl);
    if (force && !fresh) (flowsEl as any).reload?.();
  } else if (current === 'log') {
    logEl ??= activityPanel();
    if (body.firstChild !== logEl) body.replaceChildren(logEl);
    else (logEl as any).reload?.();
  } else if (current === 'doc') {
    void docPanel();
  } else {
    void formPanel();
  }
}

/* ------------------------------------------------------------------ Tools tab: a form for every tool */

const HIDDEN = new Set(['doc', 'base64']);

function toolForms(): HTMLElement {
  const list = availableTools({ files: true, engine: true, ocr: true });
  const filter = h('input', { class: 'filter', placeholder: lang === 'tr' ? 'Araç ara…' : 'Find a tool…', 'aria-label': lang === 'tr' ? 'Araç ara' : 'Find a tool', type: 'search' }) as HTMLInputElement;
  const groups = new Map<string, ToolDef[]>();
  for (const tl of list) groups.set(tl.category, [...(groups.get(tl.category) ?? []), tl]);
  const wrap = h('div', {}, filter, h('div', { class: 'desc', style: { fontSize: '12px', color: 'var(--muted)', marginBottom: '8px' } }, t.filesHint));
  const order = ['pages', 'content', 'annotate', 'forms', 'inspect', 'security', 'convert', 'document', 'model3d', 'automation'];
  for (const cat of order) {
    const items = groups.get(cat);
    if (!items) continue;
    const sec = h('div', { class: 'cat' }, h('h4', {}, categoryTitles[cat] ?? cat));
    for (const tl of items) sec.append(toolForm(tl));
    wrap.append(sec);
  }
  filter.addEventListener('input', () => {
    const q = filter.value.trim().toLocaleLowerCase(lang);
    wrap.querySelectorAll<HTMLElement>('details.tool').forEach((d) => {
      d.style.display = !q || d.dataset.search!.includes(q) ? '' : 'none';
    });
    wrap.querySelectorAll<HTMLElement>('.cat').forEach((c) => {
      c.style.display = [...c.querySelectorAll<HTMLElement>('details.tool')].some((d) => d.style.display !== 'none') ? '' : 'none';
    });
  });
  return wrap;
}

function toolForm(tl: ToolDef): HTMLElement {
  const title = toolTitle(tl.name, tl.title);
  const det = h('details', { class: 'tool', 'data-search': `${title} ${tl.title} ${tl.name} ${toolDescription(tl.name, tl.description)} ${tl.description}`.toLocaleLowerCase(lang) }) as HTMLDetailsElement;
  det.append(h('summary', {}, title));
  det.addEventListener('toggle', () => {
    if (!det.open || det.querySelector('.tform')) return;
    // comparing has its own guided result instead of a form that asks for document ids
    if (tl.name === 'compare_documents' || tl.name === 'compare_visual') {
      det.append(h('div', { class: 'tform' }, h('div', { class: 'desc' }, t.taskCompareSub), h('button', { class: 'primary', onclick: () => document.dispatchEvent(new CustomEvent('ustapdf:task', { detail: 'compare' })) }, `${t.taskCompare}…`)));
      return;
    }
    det.append(buildForm(tl));
  }, { once: false });
  return det;
}


/** onChanged: called instead of showing the result when the tool changed the active document. */
export function buildForm(tl: ToolDef, opts: { onChanged?: (r: ToolResult) => void } = {}): HTMLElement {
  const schema = toolJsonSchema(tl) as any;
  const props: Record<string, any> = schema.properties ?? {};
  const required = new Set<string>(schema.required ?? []);
  const form = h('form', { class: 'tform' }) as HTMLFormElement;
  form.append(h('div', { class: 'desc' }, toolHelp(tl.name, toolDescription(tl.name, tl.description), lang)));
  // people place fields with the mouse; coordinates are for the AI and workflows
  if (tl.name === 'create_form_field') form.append(h('div', { class: 'hint' }, lang === 'tr'
    ? 'İpucu: Alanı fareyle sayfaya çizmek için Form › Alan çiz; formun tüm boş kutularını bir kerede doldurulabilir yapmak için Form › Alanları bul.'
    : 'Tip: to draw the field on the page with the mouse use Form › Draw field; to make every empty box of the form fillable at once use Form › Find fields.'));
  const getters: Record<string, () => unknown> = {};
  /** run after any change: default file names follow the chosen format */
  const formRefresh: (() => void)[] = [];
  // files still being read: Apply waits for them
  const reading = new Set<Promise<void>>();
  const track = (p: Promise<void>) => { reading.add(p); void p.finally(() => reading.delete(p)); };
  for (const [key, p] of Object.entries(props)) {
    if (HIDDEN.has(key)) continue;
    const shown = paramLabel(key);
    const label = `${shown}${required.has(key) ? ' *' : ''}`;
    const desc = paramDescription(p.description as string | undefined);
    // the hint also names the parameter when the label is translated (what the AI and workflows use)
    const tip = [desc, shown !== key ? key : ''].filter(Boolean).join('\n');
    const type = p.type ?? (p.anyOf ? 'union' : undefined);
    if (key === 'storeCertificate') {
      // smart cards / Windows store: pick from the list (desktop app on Windows)
      if (!ctx.certStore) continue;
      const sel = h('select', {}, h('option', { value: '' }, lang === 'tr' ? '— .p12/.pfx dosyası kullan —' : '— use a .p12/.pfx file —')) as HTMLSelectElement;
      const fill = () => ctx.certStore!.list().then((list) => {
        sel.replaceChildren(sel.options[0]);
        for (const c of list) sel.append(h('option', { value: c.id }, `${c.subject} — ${c.issuer} — ${c.notAfter.slice(0, 10)}`));
      }, () => {});
      void fill();
      getters[key] = () => sel.value || undefined;
      form.append(h('label', { title: tip }, lang === 'tr' ? 'Akıllı kart / sistem sertifikası (e-imza)' : 'Smart card / system certificate', sel,
        h('button', { type: 'button', onclick: () => void fill() }, lang === 'tr' ? 'Yenile' : 'Refresh')));
      continue;
    }
    if (p.enum) {
      const sel = h('select', {}, h('option', { value: '' }, '—'), ...p.enum.map((v: string) => h('option', { value: v }, choiceName(tl.name, v, lang === 'tr')))) as HTMLSelectElement;
      getters[key] = () => sel.value || undefined;
      form.append(h('label', { title: tip, 'data-key': key }, label, sel));
    } else if (type === 'boolean') {
      const cb = h('input', { type: 'checkbox' }) as HTMLInputElement;
      getters[key] = () => (cb.checked ? true : undefined);
      form.append(h('label', { class: 'check', title: tip, 'data-key': key }, cb, label));
    } else if (type === 'number' || type === 'integer') {
      const inp = h('input', { type: 'number', step: type === 'integer' ? '1' : 'any', placeholder: desc ?? '' }) as HTMLInputElement;
      if (key === 'page') inp.value = String(app.page);
      getters[key] = () => (inp.value === '' ? undefined : Number(inp.value));
      form.append(h('label', { title: tip, 'data-key': key }, label, inp));
    } else if (type === 'string' && tl.output?.param === key) {
      // the file the tool writes: named after the open document, with the right extension; Browse… on the desktop
      const o = tl.output;
      const inp = h('input', { placeholder: desc ?? '' }) as HTMLInputElement;
      let typed = false;
      inp.addEventListener('input', () => { typed = inp.value !== ''; });
      const ext = () => (o.extFrom ? String(getters[o.extFrom]?.() ?? '') : o.ext ?? '');
      const suggest = () => {
        if (typed) return;
        const base = (activeDoc()?.name ?? '').replace(/\.pdf$/i, '');
        const e = ext();
        const dir = /[\\/]/.test(inp.value) ? inp.value.replace(/[^\\/]*$/, '') : ''; // keep a folder picked with Browse…
        inp.value = base && e ? `${dir}${base}.${e}` : dir;
      };
      formRefresh.push(suggest);
      getters[key] = () => (inp.value === '' ? undefined : inp.value);
      const browse = desktop?.pickSavePath && h('button', {
        type: 'button',
        onclick: async () => {
          const e = ext();
          const name = inp.value || `${(activeDoc()?.name ?? 'output').replace(/\.pdf$/i, '')}${e ? `.${e}` : ''}`;
          const p = await desktop!.pickSavePath!({ name, ext: e || undefined, title: shown });
          if (p) { inp.value = p; typed = true; }
        },
      }, lang === 'tr' ? 'Gözat…' : 'Browse…');
      form.append(h('label', { title: tip, 'data-key': key }, label, h('div', { class: 'row' }, inp, browse || null)));
    } else if (type === 'string' && /path$/i.test(key) && !(key === 'path' && /^(save_pdf|extract_|export_|split_)/.test(tl.name))) {
      // input files come from the user's computer
      const fi = h('input', { type: 'file' }) as HTMLInputElement;
      let name = '';
      fi.addEventListener('change', () => track((async () => {
        const f = fi.files?.[0];
        if (!f) return;
        files.add(f.name, await fileBytes(f));
        name = f.name;
      })()));
      getters[key] = () => name || undefined;
      form.append(h('label', { title: tip, 'data-key': key }, label, fi));
    } else if (type === 'array' && p.items?.type === 'string' && /path/i.test(key)) {
      const fi = h('input', { type: 'file', multiple: true }) as HTMLInputElement;
      let names: string[] = [];
      fi.addEventListener('change', () => track((async () => {
        names = [];
        for (const f of fi.files ?? []) { files.add(f.name, await fileBytes(f)); names.push(f.name); }
      })()));
      getters[key] = () => (names.length ? names : undefined);
      form.append(h('label', { title: tip, 'data-key': key }, label, fi));
    } else if (type === 'string') {
      const long = /text|content|markdown|description/i.test(key);
      // a password is typed unseen and is not kept by the browser's form memory
      const inp = (long ? h('textarea', { rows: 3, placeholder: desc ?? '' }) : h('input', /password|passphrase/i.test(key) ? { type: 'password', autocomplete: 'new-password', placeholder: desc ?? '' } : { placeholder: desc ?? '' })) as HTMLInputElement;
      if (key === 'pages' && tl.category === 'pages') inp.value = pagesArg();
      getters[key] = () => (inp.value === '' ? undefined : inp.value);
      form.append(h('label', { title: tip, 'data-key': key }, label, inp));
    } else {
      // arrays, objects, unions: JSON (or plain text for string unions)
      const ta = h('textarea', { rows: 2, placeholder: `JSON${desc ? ` — ${desc}` : ''}` }) as HTMLTextAreaElement;
      getters[key] = () => {
        const v = ta.value.trim();
        if (!v) return undefined;
        try { return JSON.parse(v); } catch { return v; }
      };
      form.append(h('label', { title: tip, 'data-key': key }, label, ta));
    }
  }
  // show only what applies to the choices made (tool.when): e.g. slide options only for PowerPoint
  const applies = (key: string) => Object.entries(tl.when?.[key] ?? {}).every(([other, values]) => values.includes(getters[other]?.()));
  formRefresh.push(() => {
    for (const key of Object.keys(tl.when ?? {})) {
      const el = form.querySelector(`label[data-key="${CSS.escape(key)}"]`) as HTMLElement | null;
      if (el) el.hidden = !applies(key);
    }
  });
  const refresh = () => { for (const f of formRefresh) f(); };
  form.addEventListener('change', refresh);
  refresh();
  const out = h('div', {});
  const btn = h('button', { class: 'primary', type: 'submit' }, t.run);
  // tools that can show what they would do: a Preview button instead of a check box
  let previewing = false;
  const previewBtn = 'preview' in getters && h('button', { type: 'button', onclick: () => { previewing = true; form.requestSubmit(); } }, t.previewBtn);
  if (previewBtn) (form.querySelector('label[data-key="preview"]') as HTMLElement).style.display = 'none';
  form.append(previewBtn ? h('div', { class: 'row' }, previewBtn, btn) : btn, out);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const preview = previewing;
    previewing = false;
    await Promise.all([...reading]);
    const args: Record<string, unknown> = {};
    for (const [k, g] of Object.entries(getters)) {
      if (tl.when?.[k] && !applies(k)) continue; // hidden: does not apply to this choice
      const v = g();
      if (v !== undefined) args[k] = v;
    }
    if (previewBtn) { if (preview) args.preview = true; else delete args.preview; }
    // check here, with the form's own labels, instead of sending the tool an incomplete call
    for (const el of form.querySelectorAll('label.bad')) el.classList.remove('bad');
    const problems = formProblems(tl, args, Object.keys(getters));
    if (problems.length) {
      for (const p of problems) form.querySelector(`label[data-key="${CSS.escape(p.key)}"]`)?.classList.add('bad');
      (form.querySelector('label.bad input, label.bad select, label.bad textarea') as HTMLElement | null)?.focus();
      showResult(out, { isError: true, text: `${lang === 'tr' ? 'Lütfen düzeltin:' : 'Please fix:'}\n${problems.map((p) => `• ${p.text}`).join('\n')}` } as ToolResult);
      return;
    }
    btn.disabled = true;
    btn.textContent = t.running;
    try {
      const before = activeDoc();
      const v0 = before ? `${before.id}:${before.version}` : '';
      const r = await run(tl.name, args, { quiet: true });
      const after = activeDoc();
      const changed = !r.isError && (after ? `${after.id}:${after.version}` : '') !== v0;
      if (changed && opts.onChanged) { opts.onChanged(r); conversionReport(r); }
      else showResult(out, r, tl.name);
    } finally {
      btn.disabled = false;
      btn.textContent = t.run;
    }
  });
  return form;
}

/** What is wrong with a form's values, in the form's own words (labels, not parameter names). */
function formProblems(tl: ToolDef, args: Record<string, unknown>, shown: string[]): { key: string; text: string }[] {
  const tr = lang === 'tr';
  const input = (tl as any).input;
  if (!input?.safeParse) return [];
  const r = input.safeParse({ doc: activeDoc()?.id, ...args });
  if (r.success) return [];
  const out: { key: string; text: string }[] = [];
  const missing: string[] = [];
  for (const i of r.error.issues as { path: (string | number)[]; code: string; message: string; expected?: string; values?: unknown[]; options?: unknown[] }[]) {
    const key = String(i.path[0] ?? '');
    if (!shown.includes(key) || out.some((o) => o.key === key) || missing.includes(key)) continue;
    const name = paramLabel(key);
    if (args[key] === undefined) { missing.push(key); continue; }
    let text: string;
    const opts = i.values ?? i.options;
    if (opts?.length) text = tr ? `${name}: şunlardan biri olmalı: ${opts.join(', ')}` : `${name}: must be one of ${opts.join(', ')}`;
    else if (i.code === 'invalid_type' && typeof args[key] === 'string' && /array|object|record/.test(i.expected ?? i.message)) text = tr ? `${name}: geçerli JSON yazın (ör. ["a","b"])` : `${name}: enter valid JSON (e.g. ["a","b"])`;
    else if (i.code === 'invalid_type') text = tr ? `${name}: geçersiz değer (${typeName(i.expected ?? '', tr)} bekleniyor)` : `${name}: invalid value (${typeName(i.expected ?? '', tr)} expected)`;
    else if (i.code === 'too_small') text = tr ? `${name}: değer çok küçük` : `${name}: too small`;
    else if (i.code === 'too_big') text = tr ? `${name}: değer çok büyük` : `${name}: too large`;
    else text = `${name}: ${i.message}`;
    out.push({ key, text });
  }
  if (missing.length) out.unshift(...missing.map((key) => ({ key, text: tr ? `${paramLabel(key)} gerekli` : `${paramLabel(key)} is required` })));
  return out;
}
function typeName(t: string, tr: boolean): string {
  const m: Record<string, [string, string]> = { number: ['sayı', 'a number'], string: ['metin', 'text'], boolean: ['evet/hayır', 'yes/no'], array: ['liste', 'a list'], object: ['JSON nesnesi', 'a JSON object'], integer: ['tam sayı', 'a whole number'] };
  return (m[t] ?? [t, t])[tr ? 0 : 1];
}

export function showResult(out: HTMLElement, r: ToolResult, tool?: string) {
  // a conversion says it in the user's language, with what can be done with the file
  const c = r.images?.length ? undefined : conversionResult(r);
  if (c) {
    out.replaceChildren(h('strong', {}, c.title), c.body, h('div', { class: 'row' }, ...c.actions.map((a) => h('button', { type: 'button', class: a.primary ? 'primary' : '', onclick: () => void a.onClick() }, a.label))));
    out.scrollIntoView({ block: 'start' });
    return;
  }
  // a preview is shown in the user's language; the tool's own words are for the AI and the log
  const fx = effectsBox(r);
  const plain = fx ? undefined : r.isError ? said(tool ?? '', r) : tool ? saySignatures(r.data, lang === 'tr') ?? sayDone(tool, r, lang === 'tr') : undefined;
  const box = h('div', { class: `result${r.isError ? ' err' : ''}` }, fx ? '' : plain ?? r.text);
  if (plain && tool) box.append(h('details', {}, h('summary', {}, lang === 'tr' ? 'Ayrıntılar' : 'Details'), r.text));
  for (const img of r.images ?? []) {
    const url = URL.createObjectURL(new Blob([img.data as BlobPart], { type: img.mimeType }));
    box.append(h('img', { src: url }));
  }
  out.replaceChildren(...[fx, box, r.isError && tool ? h('button', { type: 'button', onclick: () => reportProblem({ tool, message: r.text, names: ws.list().map((d) => d.name) }) }, t.repButton) : null].filter((x): x is HTMLElement => !!x));
  out.scrollIntoView({ block: 'start' });
}

/* ------------------------------------------------------------------ Document tab */

async function docPanel() {
  const d = activeDoc();
  if (!d) return body.replaceChildren(h('div', { class: 'desc' }, '—'));
  const key = shownKey;
  const info = await docOps.getInfo(d.bytes);
  if (key !== shownKey) return;
  const wrap = h('div', { style: { display: 'grid', gap: '14px' } });

  // info
  const sizes = [...new Set(info.pages.map((p) => p.sizeName ?? `${Math.round(p.width)}×${Math.round(p.height)} pt`))].join(', ');
  wrap.append(h('section', {}, h('h4', {}, t.info), h('dl', { class: 'kv' },
    h('dt', {}, lang === 'tr' ? 'Dosya' : 'File'), h('dd', {}, d.name),
    h('dt', {}, t.pages), h('dd', {}, `${info.pageCount} (${sizes})`),
    h('dt', {}, 'PDF'), h('dd', {}, `${info.pdfVersion ?? '?'} · ${Math.round(d.bytes.byteLength / 1024)} KB`),
    h('dt', {}, t.forms), h('dd', {}, String(info.fieldCount)),
    h('dt', {}, t.annotations), h('dd', {}, String(info.annotationCount)))));

  // metadata
  const meta: Record<string, HTMLInputElement> = {};
  const metaForm = h('form', { class: 'tform', style: { padding: '0' } }) as HTMLFormElement;
  for (const k of ['title', 'author', 'subject', 'keywords', 'language']) {
    meta[k] = h('input', { value: info.metadata[k] ?? '' }) as HTMLInputElement;
    metaForm.append(h('label', {}, k, meta[k]));
  }
  metaForm.append(h('button', { type: 'submit' }, t.run));
  metaForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const a: Record<string, string> = {};
    for (const [k, inp] of Object.entries(meta)) if (inp.value !== (info.metadata[k] ?? '')) a[k] = inp.value;
    if (Object.keys(a).length) void run('set_metadata', a);
  });
  wrap.append(h('section', {}, h('h4', {}, t.metadata), metaForm));

  // bookmarks, comments, attachments and 3D models are in the left panel; a phone has no room for its icon bar
  if (matchMedia('(max-width: 760px)').matches) wrap.append(...await Promise.all((['outline', 'annotations', 'attachments', 'models'] as DocSection[]).map((k) => docSection(k, d))));
  if (key !== shownKey) return;
  body.replaceChildren(wrap);
}

/** Annotation types as people call them. */
const ANNOTATION_NAMES: Record<string, [string, string]> = {
  Text: ['Note', 'Not'], Highlight: ['Highlight', 'Vurgu'], Underline: ['Underline', 'Altı çizili'], StrikeOut: ['Strikethrough', 'Üstü çizili'], Squiggly: ['Squiggly underline', 'Dalgalı alt çizgi'],
  FreeText: ['Text box', 'Metin kutusu'], Link: ['Link', 'Bağlantı'], Stamp: ['Stamp', 'Damga'], Ink: ['Drawing', 'Çizim'], Square: ['Rectangle', 'Dikdörtgen'], Circle: ['Ellipse', 'Elips'], Line: ['Line', 'Çizgi'],
  Polygon: ['Polygon', 'Çokgen'], PolyLine: ['Polyline', 'Çoklu çizgi'], Caret: ['Insertion mark', 'Ekleme işareti'], FileAttachment: ['Attached file', 'Dosya eki'], Redact: ['Redaction mark', 'Karartma işareti'], '3D': ['3D model', '3B model'],
};
export const annotationName = (type: string) => ANNOTATION_NAMES[type]?.[lang === 'tr' ? 1 : 0] ?? type;
function commentPrefs(): CommentView {
  try { const o = JSON.parse(localStorage.getItem('ustapdf.comments') ?? '{}'); return { ...DEFAULT_VIEW, sort: ['page', 'date', 'author', 'type'].includes(o.sort) ? o.sort : 'page' }; } catch { return { ...DEFAULT_VIEW }; }
}

export type DocSection = 'outline' | 'annotations' | 'attachments' | 'models';

/** One list of the document: bookmarks, comments, attachments or 3D models. */
export async function docSection(kind: DocSection, d: DocEntry): Promise<HTMLElement> {
  const section = (title: string, n: number, list: () => HTMLElement, id?: string) =>
    h('section', id ? { id } : {}, h('h4', {}, `${title} (${n})`), n ? list() : h('div', { class: 'desc' }, '—'));
  const link = (text: string, fn: () => unknown) => h('a', { href: '#', onclick: (e: Event) => { e.preventDefault(); void fn(); } }, text);
  if (kind === 'outline') {
    const outline = await docOps.getOutline(d.bytes).catch(() => []) as Mark[];
    const save = (items: Mark[]) => { if (items !== outline) void run('set_outline', { items }, { quiet: true }); };
    const selected = () => { const s = app.selection?.text.replace(/\s+/g, ' ').trim(); return s && s.length <= 80 ? s : ''; };
    const add = async (after?: Path) => {
      const title = await ask(t.markAdd, t.markTitle, selected() || `${t.page} ${app.page}`);
      if (title?.trim()) save(markAdd(outline, { title: title.trim(), page: app.page }, after));
    };
    const rename = async (p: Path) => { const m = markAt(outline, p); const title = m && await ask(t.markRename, t.markTitle, m.title); if (m && title?.trim()) save(markRename(outline, p, title)); };
    const actions = (p: Path, m: Mark): MenuItem[] => [
      { label: t.markRename, onClick: () => rename(p) },
      { label: t.markHere.replace('{page}', String(app.page)), disabled: m.page === app.page, onClick: () => { const out = markRename(outline, p, m.title); markAt(out, p)!.page = app.page; save(out); } },
      { label: t.markAddAfter, onClick: () => add(p) },
      { sep: true },
      { label: t.markUp, disabled: p[p.length - 1] === 0, onClick: () => save(markStep(outline, p, -1)) },
      { label: t.markDown, onClick: () => save(markStep(outline, p, 1)) },
      { label: t.markIndent, disabled: p[p.length - 1] === 0, onClick: () => save(markIndent(outline, p)) },
      { label: t.markOutdent, disabled: p.length < 2, onClick: () => save(markOutdent(outline, p)) },
      { sep: true },
      { label: t.del, onClick: () => save(markRemove(outline, p)) },
    ];
    let dragged: Path | undefined;
    const where = (e: DragEvent, row: HTMLElement) => { const r = row.getBoundingClientRect(), y = (e.clientY - r.top) / r.height; return y < 0.3 ? 'before' : y > 0.7 ? 'after' : 'child'; };
    const tree = (items: Mark[], at: Path): HTMLElement => h('ul', { class: 'tree marks' }, ...items.map((i, n) => {
      const p = [...at, n];
      const row = h('div', { class: 'markrow', draggable: 'true',
        ondragstart: (e: DragEvent) => { dragged = p; e.dataTransfer?.setData('text/plain', i.title); },
        ondragover: (e: DragEvent) => { if (!dragged) return; e.preventDefault(); row.dataset.drop = where(e, row); },
        ondragleave: () => { delete row.dataset.drop; },
        ondrop: (e: DragEvent) => { e.preventDefault(); const w = where(e, row); delete row.dataset.drop; if (dragged) save(markMove(outline, dragged, p, w)); dragged = undefined; },
        oncontextmenu: (e: MouseEvent) => { e.preventDefault(); menu(e.clientX, e.clientY, actions(p, i)); },
        ondblclick: () => { void rename(p); } },
      link(i.title, () => { if (i.page) app.goto(i.page); }),
      i.page ? h('small', {}, String(i.page)) : null,
      h('button', { class: 'link markmore', title: t.more, 'aria-label': t.more, onclick: (e: MouseEvent) => { const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); menu(r.left, r.bottom, actions(p, i)); } }, '⋯'));
      return h('li', {}, row, i.children?.length ? tree(i.children, p) : null);
    }));
    const n = markCount(outline);
    return h('section', {}, h('h4', {}, `${t.outline} (${n})`),
      h('button', { class: 'markadd', onclick: () => { void add(); } }, `+ ${t.markAdd}`),
      n ? tree(outline, []) : h('div', { class: 'desc' }, t.markNone));
  }
  if (kind === 'annotations') {
    const all = commentThreads((await commentsOf()).filter((a) => a.type !== 'Widget' && a.type !== 'Popup'));
    const { types, authors } = commentFacets(all, lang);
    const view = commentPrefs();
    if (view.type && !types.includes(view.type)) view.type = '';
    if (view.author && !authors.includes(view.author)) view.author = '';
    const listEl = h('ul', { class: 'tree comments' });
    const shown = h('span', { class: 'desc' });
    const who = (a: Comment) => [a.author, dateText(a.modified)].filter(Boolean).join(' · ');
    const draw = () => {
      localStorage.setItem('ustapdf.comments', JSON.stringify({ sort: view.sort }));
      const rows = commentView(all, view, lang);
      shown.textContent = rows.length === all.length ? '' : t.commentsShown.replace('{n}', String(rows.length)).replace('{total}', String(all.length));
      listEl.replaceChildren(...rows.slice(0, 2000).map((a) => h('li', { class: 'comment' },
        h('div', { class: 'chead' },
          link(`${t.page} ${a.page} · ${annotationName(a.type)}`, () => { app.goto(a.page, [a.rect]); if (a.type !== 'Link') { app.setTool('select'); void pickComment(a.page, a.index); } }),
          a.status ? h('span', { class: `cstatus st-${/^(accepted|completed|rejected|cancelled|none|marked|unmarked)$/i.test(a.status.state) ? a.status.state.toLowerCase() : 'other'}`, title: a.status.author ?? '' }, stateName(a.status.state)) : null,
          a.type !== 'Link' ? h('button', { class: 'link', title: t.cmReply, 'aria-label': t.cmReply, onclick: () => replyTo(a) }, '↩') : null,
          h('button', { class: 'link', title: t.more, 'aria-label': t.more, onclick: (e: MouseEvent) => { const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); menu(r.left, r.bottom, commentActions(a)); } }, '⋯'),
          h('button', { class: 'link', title: t.del, 'aria-label': t.del, onclick: () => removeComment(a) }, '✕')),
        who(a) ? h('small', {}, who(a)) : null,
        a.contents ? h('div', { class: 'ctext' }, a.contents.length > 300 ? `${a.contents.slice(0, 300)}…` : a.contents) : null,
        a.url ? h('div', { class: 'ctext' }, `→ ${a.url}`) : null,
        a.replies.length ? h('ul', { class: 'creplies' }, ...a.replies.map((r) => h('li', {},
          h('div', { class: 'chead' }, h('small', {}, who(r) || '—'), h('button', { class: 'link', title: t.del, 'aria-label': t.del, onclick: () => removeComment(r) }, '✕')),
          h('div', { class: 'ctext' }, r.contents ?? '')))) : null)));
      if (!rows.length) listEl.append(h('li', { class: 'desc' }, '—'));
    };
    const pick = <K extends 'sort' | 'type' | 'author'>(key: K, label: string, options: [string, string][]) => {
      const el = h('select', { title: label, 'aria-label': label, onchange: () => { (view as any)[key] = options[el.selectedIndex][0]; draw(); } }, ...options.map(([, text]) => h('option', {}, text)));
      el.selectedIndex = Math.max(0, options.findIndex(([v]) => v === view[key]));
      return el;
    };
    const filter = h('input', { type: 'search', placeholder: t.commentsFilter, 'aria-label': t.commentsFilter, oninput: () => { view.text = filter.value; draw(); } }) as HTMLInputElement;
    draw();
    const out = (format: string) => () => run('export_comments', { format });
    const bringIn = async () => {
      const [f] = await pickFiles('.xfdf,.xml,application/vnd.adobe.xfdf');
      if (!f) return;
      files.add(f.name, await fileBytes(f));
      await run('import_comments', { path: f.name });
    };
    return h('section', {}, h('h4', {}, `${t.annotations} (${all.length})`),
      h('div', { class: 'cbar' },
        all.length ? h('button', { onclick: (e: MouseEvent) => { const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); menu(r.left, r.bottom, [{ label: t.expSummaryMd, onClick: out('md') }, { label: t.expSummaryTxt, onClick: out('txt') }, { label: t.expCsv, onClick: out('csv') }, { sep: true }, { label: t.expXfdf, onClick: out('xfdf') }]); } }, `${t.commentsExport} ▾`) : null,
        h('button', { onclick: () => { void bringIn(); } }, t.commentsImport)),
      all.length ? h('div', { class: 'cfilters' },
        pick('sort', t.commentsSort, [['page', t.commentsByPage], ['date', t.commentsByDate], ['author', t.commentsByAuthor], ['type', t.commentsByType]]),
        types.length > 1 ? pick('type', t.commentsType, [['', t.commentsAllTypes], ...types.map((x) => [x, annotationName(x)] as [string, string])]) : null,
        authors.length > 1 ? pick('author', t.commentsAuthor, [['', t.commentsAllAuthors], ...authors.map((x) => [x, x] as [string, string])]) : null,
        filter, shown) : null,
      all.length ? listEl : h('div', { class: 'desc' }, '—'));
  }
  if (kind === 'attachments') {
    const atts = await docOps.listAttachments(d.bytes).catch(() => []);
    return section(t.attachments, atts.length, () => h('ul', { class: 'tree' }, ...atts.map((a) => h('li', {},
      link(`${a.name} (${Math.max(1, Math.round(a.size / 1024))} KB)`, async () => {
        if (restrictionsOf(d.bytes)?.copying === false) return toast(`🔒 ${t.noCopy}`, true);
        download(a.name, await docOps.getAttachment(d.bytes, a.name));
      })))), 'doc-attachments');
  }
  const models = await m3d.list3dModels(d.bytes).catch(() => []);
  return section(t.models3d, models.length, () => h('ul', { class: 'tree' }, ...models.map((m) => h('li', {},
    link(`p${m.page} ${m.name} (${m.format.toUpperCase()}, ${m.kind})`, () => app.goto(m.page, [m.rect])),
    ' ', h('button', { class: 'link', title: t.export, onclick: async () => {
      if (restrictionsOf(d.bytes)?.copying === false) return toast(`🔒 ${t.noCopy}`, true);
      const x = await m3d.get3dModel(d.bytes, m.page, m.index); download(m.name, x.bytes);
    } }, '⬇')))));
}

/* ------------------------------------------------------------------ Form tab */

async function formPanel() {
  const d = activeDoc();
  if (!d) return body.replaceChildren(h('div', { class: 'desc' }, '—'));
  const key = shownKey;
  const fields = await forms.listFields(d.bytes).catch(() => []);
  if (key !== shownKey) return;
  const usable = fields.filter((f) => f.type !== 'button' && f.type !== 'unknown' && f.type !== 'signature');
  if (!usable.length) return body.replaceChildren(formDataBar(fields.length > 0), h('div', { class: 'desc' }, t.noForm));
  const getters: Record<string, () => unknown> = {};
  const form = h('form', { class: 'tform', style: { padding: '0' } }) as HTMLFormElement;
  for (const f of usable) {
    const label = `${f.name}${f.required ? ' *' : ''}`;
    const goto = () => f.widgets[0] && app.goto(f.widgets[0].page, [f.widgets[0]]);
    let input: HTMLElement;
    if (f.type === 'checkbox') {
      const cb = h('input', { type: 'checkbox', checked: f.value === true, disabled: f.readOnly }) as HTMLInputElement;
      getters[f.name] = () => cb.checked;
      form.append(h('label', { class: 'check', onfocusin: goto }, cb, label));
      continue;
    } else if (f.type === 'radio' || f.type === 'dropdown') {
      const sel = h('select', { disabled: f.readOnly }, h('option', { value: '' }, '—'), ...(f.options ?? []).map((o) => h('option', { value: o, selected: f.value === o }, o))) as HTMLSelectElement;
      getters[f.name] = () => sel.value;
      input = sel;
    } else if (f.type === 'listbox') {
      const cur = Array.isArray(f.value) ? f.value : [];
      const sel = h('select', { multiple: true, disabled: f.readOnly }, ...(f.options ?? []).map((o) => h('option', { value: o, selected: cur.includes(o) }, o))) as HTMLSelectElement;
      getters[f.name] = () => [...sel.selectedOptions].map((o) => o.value);
      input = sel;
    } else {
      // a calculated field fills itself: shown as the form shows it, not typed into
      const shown = f.calculated ? String(f.display ?? f.value ?? '') : String(f.value ?? '');
      const inp = (f.multiline ? h('textarea', { rows: 3 }, shown) : h('input', { value: shown, maxLength: f.maxLength })) as HTMLInputElement;
      inp.disabled = f.readOnly || !!f.calculated;
      if (f.rules) inp.title = f.rules;
      getters[f.name] = () => inp.value;
      input = inp;
    }
    form.append(h('label', { onfocusin: goto }, label, input));
  }
  const flat = h('input', { type: 'checkbox' }) as HTMLInputElement;
  form.append(h('label', { class: 'check' }, flat, lang === 'tr' ? 'Düzleştir (artık düzenlenemez)' : 'Flatten (no longer editable)'));
  form.append(h('button', { class: 'primary', type: 'submit' }, t.fillApply));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const values: Record<string, unknown> = {};
    for (const f of usable) {
      if (f.readOnly || f.calculated) continue;
      const v = getters[f.name]();
      const before = f.value ?? (f.type === 'checkbox' ? false : '');
      if (JSON.stringify(v) !== JSON.stringify(before)) values[f.name] = v;
    }
    if (!Object.keys(values).length && !flat.checked) return;
    void run('fill_form', { values, flatten: flat.checked || undefined });
  });
  body.replaceChildren(formDataBar(true), form);
}
