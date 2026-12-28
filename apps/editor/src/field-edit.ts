/*
 * Form fields as objects, while the field tool is on: every field of the page shows as a box; click one to pick it,
 * drag it to move it, drag a corner to resize it, Delete removes it, double click (or Enter) opens its properties.
 * Drawing on an empty spot still adds a new field.
 */
import { forms } from '@ustapdf/core';
import { app, activeDoc } from './app';
import { resizeBox, type Corner } from './annot-hit';
import { CALC_OPS, SEPARATORS, changeArgs, propsOf, type FieldProps } from './field-props';
import { files, ws } from './host';
import { lang, t } from './i18n';
import { fileBytes, h, menu, modal, pickFiles, run, said, toast, type MenuItem } from './ui';
import { eachView, fromView, toView, type PageView } from './viewer';

type Field = forms.FieldInfo;
const L = (tr: string, en: string) => (lang === 'tr' ? tr : en);

let cache: { key: string; list: Promise<Field[]> } | undefined;
function fieldsOf(): Promise<Field[]> {
  const d = activeDoc();
  if (!d) return Promise.resolve([]);
  const key = `${d.id}:${d.version}`;
  if (cache?.key !== key) cache = { key, list: forms.listFields(d.bytes).catch(() => []) };
  return cache.list;
}

/** the box that is picked: a field and which of its boxes (kept across the change just made) */
let want: { name: string; widget: number } | undefined;

const TYPE_NAMES: Record<string, [string, string]> = {
  text: ['Metin', 'Text'], checkbox: ['Onay kutusu', 'Check box'], radio: ['Seçenek düğmesi', 'Radio button'], dropdown: ['Açılır liste', 'Drop-down list'],
  listbox: ['Liste kutusu', 'List box'], button: ['Düğme', 'Button'], signature: ['İmza alanı', 'Signature field'], unknown: ['Alan', 'Field'],
};
export const fieldTypeName = (type: string) => L(...(TYPE_NAMES[type] ?? TYPE_NAMES.unknown));

function place(el: HTMLElement, v: PageView, r: { x: number; y: number; width: number; height: number }) {
  const b = toView(v, r);
  Object.assign(el.style, { left: `${(b.x / v.w) * 100}%`, top: `${(b.y / v.h) * 100}%`, width: `${(b.width / v.w) * 100}%`, height: `${(b.height / v.h) * 100}%` });
}

const removeField = (f: Field) => { want = undefined; return run('remove_form_fields', { names: [f.name] }, { quiet: true }); };

function fieldActions(f: Field): MenuItem[] {
  return [
    { label: `${L('Özellikler', 'Properties')}…`, hint: 'Enter', onClick: () => fieldProperties(f) },
    { label: t.del, hint: 'Delete', onClick: () => removeField(f) },
  ];
}

function box(v: PageView, f: Field, widget: number): HTMLElement {
  const w = f.widgets[widget];
  const picked = want?.name === f.name && want.widget === widget;
  const el = h('div', { class: `fldbox${picked ? ' sel' : ''}`, title: `${f.name} · ${fieldTypeName(f.type)}${f.rules ? ` · ${f.rules}` : ''}`, 'data-field': f.name },
    h('span', { class: 'fldname' }, f.name),
    ...(['nw', 'ne', 'sw', 'se'] as Corner[]).map((c) => h('i', { class: `annh ${c}`, 'data-corner': c })));
  place(el, v, w);
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    want = { name: f.name, widget };
    v.el.parentElement?.querySelectorAll('.fldbox.sel').forEach((x) => x.classList.remove('sel'));
    el.classList.add('sel');
    const corner = (e.target as HTMLElement).dataset.corner as Corner | undefined;
    el.setPointerCapture(e.pointerId);
    const start = toView(v, w), sx = e.clientX, sy = e.clientY;
    let next = start, moved = false;
    const move = (m: PointerEvent) => {
      const dx = (m.clientX - sx) / app.zoom, dy = (m.clientY - sy) / app.zoom;
      if (Math.hypot(m.clientX - sx, m.clientY - sy) > 3) moved = true;
      if (!moved) return;
      next = corner ? resizeBox(start, corner, dx, dy, m.shiftKey) : { ...start, x: start.x + dx, y: start.y + dy };
      if (!corner) next = { ...next, x: Math.min(Math.max(next.x, 0), Math.max(0, v.w - next.width)), y: Math.min(Math.max(next.y, 0), Math.max(0, v.h - next.height)) };
      place(el, v, fromView(v, next));
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      if (!moved) return;
      const r = fromView(v, next), n = (x: number) => Math.round(x * 100) / 100;
      void run('edit_form_field', { name: f.name, ...(widget ? { widget } : {}), x: n(r.x), y: n(r.y), ...(corner ? { width: n(r.width), height: n(r.height) } : {}) }, { quiet: true });
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  });
  el.addEventListener('click', (e) => e.stopPropagation());
  el.addEventListener('dblclick', (e) => { e.preventDefault(); e.stopPropagation(); void fieldProperties(f); });
  el.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); menu(e.clientX, e.clientY, fieldActions(f)); });
  return el;
}

let drawing = 0;
/** Show the boxes of the fields on the pages in view (field tool only); otherwise take them away. */
export async function refreshFieldBoxes() {
  const turn = ++drawing;
  const on = app.tool === 'field';
  const list = on ? await fieldsOf() : [];
  if (turn !== drawing) return;
  if (want && !list.some((f) => f.name === want!.name)) want = undefined;
  eachView((v) => {
    v.el.querySelectorAll('.fldbox').forEach((x) => x.remove());
    if (!on || !v.el.isConnected) return;
    for (const f of list) f.widgets.forEach((w, i) => { if (w.page === v.n) v.el.append(box(v, f, i)); });
  });
}

export function mountFieldEdit() {
  let timers: any[] = [];
  const soon = () => {
    timers.forEach(clearTimeout);
    // pages are drawn again after a change, a little later
    timers = [0, 120, 500, 1300].map((ms) => setTimeout(() => { void refreshFieldBoxes(); }, ms));
  };
  ws.on(soon);
  const setTool = app.setTool;
  app.setTool = (tl) => { const was = app.tool; setTool(tl); if (was === 'field' || tl === 'field') soon(); };
  document.addEventListener('keydown', (e) => {
    if (app.tool !== 'field' || !want || e.ctrlKey || e.metaKey || e.altKey) return;
    const el = document.activeElement as HTMLElement | null;
    if (el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable) || document.querySelector('.modal, .popmenu')) return;
    const step = e.shiftKey ? 10 : 1;
    const nudge: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    if (e.key !== 'Delete' && e.key !== 'Backspace' && e.key !== 'Enter' && !nudge[e.key]) return;
    e.preventDefault();
    e.stopPropagation();
    const w = want;
    void fieldsOf().then((list) => {
      const f = list.find((x) => x.name === w.name), r = f?.widgets[w.widget];
      if (!f || !r) return;
      if (e.key === 'Enter') return void fieldProperties(f);
      if (nudge[e.key]) return void run('edit_form_field', { name: f.name, ...(w.widget ? { widget: w.widget } : {}), x: r.x + nudge[e.key][0], y: r.y + nudge[e.key][1] }, { quiet: true });
      void removeField(f);
    });
  }, true);
}

/* ------------------------------------------------------------------ properties */

export async function fieldProperties(f: Field) {
  const before = propsOf(f);
  const text = f.type === 'text', choice = f.type === 'dropdown' || f.type === 'listbox';
  const inp = (value: string, o: Record<string, unknown> = {}) => h('input', { value, style: { width: '100%' }, ...o }) as HTMLInputElement;
  const chk = (on: boolean) => h('input', { type: 'checkbox', checked: on }) as HTMLInputElement;
  const sel = (value: string, opts: [string, string][]) => { const s = h('select', {}, ...opts.map(([k, label]) => h('option', { value: k }, label))) as HTMLSelectElement; s.value = value; return s; };
  const name = inp(before.name.split('.').pop() ?? before.name), tooltip = inp(before.tooltip);
  const required = chk(before.required), readOnly = chk(before.readOnly), multiline = chk(before.multiline);
  const maxLength = inp(before.maxLength, { type: 'number', min: '0', placeholder: L('sınırsız', 'no limit') });
  const options = h('textarea', { rows: 4, style: { width: '100%' } }, before.options) as HTMLTextAreaElement;
  const kind = sel(before.kind, [['none', L('Yok', 'None')], ['number', L('Sayı', 'Number')], ['percent', L('Yüzde', 'Percent')], ['date', L('Tarih', 'Date')], ['time', L('Saat', 'Time')],
    ...(before.kind === 'other' ? [['other', L('Özel (değiştirilmez)', 'Special (left as is)')] as [string, string]] : [])]);
  const decimals = inp(String(before.decimals), { type: 'number', min: '0', max: '10' });
  const separator = sel(before.separator, SEPARATORS.map((s) => [s, s]));
  const currency = inp(before.currency, { placeholder: '₺, €, $' }), currencyBefore = chk(before.currencyBefore);
  const pattern = inp(before.pattern, { placeholder: 'dd.mm.yyyy' });
  const min = inp(before.min, { type: 'number' }), max = inp(before.max, { type: 'number' });
  const calc = sel(before.calc, [['none', L('Hesaplanmaz', 'Not calculated')], ['SUM', L('Toplam', 'Sum')], ['PRD', L('Çarpım', 'Product')], ['AVG', L('Ortalama', 'Average')], ['MIN', L('En küçük', 'Minimum')], ['MAX', L('En büyük', 'Maximum')], ['expr', L('İfade', 'Expression')]]);
  const calcFields = inp(before.calcFields, { placeholder: L('alan adları, virgülle', 'field names, with commas') }), expr = inp(before.expr, { placeholder: L('fiyat * adet', 'price * qty') });
  const note = h('div', { class: 'muted', style: { fontSize: '12px' } });
  const row = (label: string, el: HTMLElement) => h('label', {}, label, el);
  const numRows = h('div', { class: 'field-sub' }, row(L('Ondalık', 'Decimals'), decimals), row(L('Ayırıcı', 'Separators'), separator));
  const curRows = h('div', { class: 'field-sub' }, row(L('Para birimi', 'Currency'), currency), h('label', { class: 'check' }, currencyBefore, L('Sayıdan önce', 'Before the number')));
  const patRow = row(L('Biçim', 'Pattern'), pattern);
  const rangeRows = h('div', { class: 'field-sub' }, row(L('En az', 'At least'), min), row(L('En çok', 'At most'), max));
  const fieldsRow = row(L('Alanlar', 'Fields'), calcFields), exprRow = row(L('İfade', 'Expression'), expr);
  const sync = () => {
    const k = kind.value;
    numRows.style.display = k === 'number' || k === 'percent' ? '' : 'none';
    curRows.style.display = k === 'number' ? '' : 'none';
    patRow.style.display = k === 'date' || k === 'time' ? '' : 'none';
    rangeRows.style.display = k === 'number' || k === 'percent' ? '' : 'none';
    if ((k === 'date' || k === 'time') && !pattern.value) pattern.value = k === 'date' ? 'dd.mm.yyyy' : 'HH:MM';
    pattern.placeholder = k === 'time' ? 'HH:MM' : 'dd.mm.yyyy';
    fieldsRow.style.display = (CALC_OPS as readonly string[]).includes(calc.value) ? '' : 'none';
    exprRow.style.display = calc.value === 'expr' ? '' : 'none';
  };
  kind.addEventListener('change', sync);
  calc.addEventListener('change', sync);
  sync();
  const body = h('div', { class: 'field-form' },
    h('div', { class: 'muted', style: { fontSize: '12px' } }, `${fieldTypeName(f.type)} · ${L('sayfa', 'page')} ${f.widgets[0]?.page ?? '?'}`),
    row(L('Alan adı', 'Field name'), name), row(L('İpucu', 'Tooltip'), tooltip),
    h('div', { class: 'field-sub' }, h('label', { class: 'check' }, required, L('Zorunlu', 'Required')), h('label', { class: 'check' }, readOnly, L('Salt okunur', 'Read only'))),
    ...(text ? [h('div', { class: 'field-sub' }, h('label', { class: 'check' }, multiline, L('Çok satırlı', 'Several lines')), row(L('Karakter sınırı', 'Character limit'), maxLength)),
      h('h5', {}, L('Biçim', 'Format')), row(L('Tür', 'Kind'), kind), numRows, curRows, patRow, rangeRows,
      h('h5', {}, L('Hesaplama', 'Calculation')), row(L('Değer', 'Value'), calc), fieldsRow, exprRow] : []),
    ...(choice ? [row(L('Seçenekler (her satıra bir tane)', 'Options (one per line)'), options)] : []),
    note);
  await modal(`${L('Alan özellikleri', 'Field properties')}: ${f.name}`, body, [
    { label: t.close },
    {
      label: L('Uygula', 'Apply'), primary: true, onClick: async () => {
        const after: FieldProps = {
          ...before, name: name.value, tooltip: tooltip.value, required: required.checked, readOnly: readOnly.checked, multiline: multiline.checked, maxLength: maxLength.value.trim(), options: options.value,
          kind: kind.value as FieldProps['kind'], decimals: Math.max(0, Math.min(10, parseInt(decimals.value, 10) || 0)), separator: separator.value as FieldProps['separator'], currency: currency.value, currencyBefore: currencyBefore.checked,
          pattern: pattern.value, min: min.value, max: max.value, calc: calc.value as FieldProps['calc'], calcFields: calcFields.value, expr: expr.value,
        };
        // the window shows the last part of a dotted name: an unchanged one is no rename
        if (after.name.trim() === (before.name.split('.').pop() ?? before.name)) after.name = before.name;
        const args = changeArgs(before, after);
        if (!Object.keys(args).length) return;
        const r = await run('edit_form_field', { name: f.name, ...args }, { quiet: true });
        if (r.isError) { note.textContent = said('edit_form_field', r); return false; }
        if (want?.name === f.name && typeof args.rename === 'string') want = undefined;
      },
    },
  ]);
}

/* ------------------------------------------------------------------ data in and out, tab order */

/** The row of buttons above the form in the side panel. */
export function formDataBar(hasFields: boolean): HTMLElement {
  const at = (e: MouseEvent, items: MenuItem[]) => { const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); menu(r.left, r.bottom, items); };
  const bringIn = async () => {
    const [f] = await pickFiles('.fdf,.xfdf,.xml,.json,.csv');
    if (!f) return;
    files.add(f.name, await fileBytes(f));
    const r = await run('import_form_data', { path: f.name }, { quiet: true });
    if (!r.isError) toast(said('import_form_data', r), false, 6000);
  };
  return h('div', { class: 'cbar' },
    hasFields ? h('button', { onclick: (e: MouseEvent) => at(e, (['xfdf', 'fdf', 'csv', 'json'] as const).map((format) => ({ label: format.toUpperCase(), onClick: () => run('export_form_data', { format }) }))) }, `${L('Veriyi dışa aktar', 'Export data')} ▾`) : null,
    hasFields ? h('button', { onclick: () => { void bringIn(); } }, L('Veriyi içe aktar', 'Import data')) : null,
    hasFields ? h('button', { title: L('Sekme tuşunun alanlar arasında ilerleme sırası', 'The order in which Tab moves through the fields'), onclick: (e: MouseEvent) => at(e, [
      { label: L('Satır satır (soldan sağa)', 'By rows (left to right)'), onClick: () => run('set_tab_order', { order: 'rows' }) },
      { label: L('Sütun sütun (yukarıdan aşağıya)', 'By columns (top to bottom)'), onClick: () => run('set_tab_order', { order: 'columns' }) },
    ]) }, `${L('Sekme sırası', 'Tab order')} ▾`) : null,
    h('button', { onclick: () => app.setTool('field') }, L('Alanları düzenle', 'Edit fields')));
}
