/*
 * Changing a form after it was made: a field's place, name, options and rules (format, range,
 * calculation, written as Acrobat's own built-in options), removing fields, the tab order, and
 * the form's data out and in (FDF, XFDF, CSV, JSON).
 */
import {
  PDFArray, PDFButton, PDFRawStream, decodePDFRawStream, PDFCheckBox, PDFDict, PDFDocument, PDFDropdown, PDFField, PDFHexString, PDFName, PDFOptionList, PDFRadioGroup, PDFRef, PDFSignature, PDFString, PDFTextField,
} from '@cantoo/pdf-lib';
import { FontProvider, resolveFont } from '../fonts.js';
import { pageFrame, parsePages, PdfToolError, uniqueSorted } from '../util.js';
import { load, save } from './common.js';
import { fillFields, listFields } from './forms.js';
import type { FieldCalc, FieldFormat } from './formscript.js';
import { findNode, parseXml, plainText, type XNode } from './markup.js';

const N = (k: string) => PDFName.of(k);
const q = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/* ------------------------------------------------------------------ rules as Acrobat writes them */

export const SEPARATORS = ['1,234.56', '1234.56', '1.234,56', '1234,56'] as const;

/** The format and keystroke scripts of one of Acrobat's built-in formats. */
export function formatScripts(f: FieldFormat): { F: string; K: string } {
  switch (f.kind) {
    case 'number': { const a = `${f.decimals}, ${f.sep}, ${f.neg}, 0, ${q(f.currency)}, ${f.prepend}`; return { F: `AFNumber_Format(${a});`, K: `AFNumber_Keystroke(${a});` }; }
    case 'percent': return { F: `AFPercent_Format(${f.decimals}, ${f.sep});`, K: `AFPercent_Keystroke(${f.decimals}, ${f.sep});` };
    case 'date': return { F: `AFDate_FormatEx(${q(f.format)});`, K: `AFDate_KeystrokeEx(${q(f.format)});` };
    case 'time': return { F: `AFTime_FormatEx(${q(f.format)});`, K: `AFTime_KeystrokeEx(${q(f.format)});` };
    case 'special': return { F: `AFSpecial_Format(${f.type});`, K: `AFSpecial_Keystroke(${f.type});` };
    case 'mask': return { F: '', K: `AFSpecial_KeystrokeEx(${q(f.mask)});` };
  }
}

export const rangeScript = (r: { min?: number; max?: number }) => `AFRange_Validate(${r.min !== undefined}, ${r.min ?? 0}, ${r.max !== undefined}, ${r.max ?? 0});`;

/** A calculation: one of the built-in ones, or simplified field notation ("price * qty + 5") with the script Acrobat runs for it. */
export function calcScript(c: FieldCalc): string {
  if ('op' in c) return `AFSimple_Calculate("${c.op}", new Array(${c.fields.map(q).join(', ')}));`;
  let js = '', i = 0;
  const e = c.expr;
  while (i < e.length) {
    const ch = e[i];
    if (/\s/.test(ch) || '+-*/()'.includes(ch)) { js += ch; i++; continue; }
    const m = /^\d*\.?\d+(?:[eE][-+]?\d+)?/.exec(e.slice(i));
    if (m && !/[\p{L}_\\]/u.test(e[i + m[0].length] ?? '')) { js += m[0]; i += m[0].length; continue; }
    let name = '';
    while (i < e.length && !/[\s+\-*/()]/.test(e[i])) { if (e[i] === '\\' && i + 1 < e.length) { name += e[i + 1]; i += 2; } else name += e[i++]; }
    js += `AFMakeNumber(getField(${q(name)}).value)`;
  }
  return `/** BVCALC ${e} EVCALC **/\nevent.value = ${js};`;
}

const action = (doc: PDFDocument, js: string) => doc.context.obj({ S: 'JavaScript', JS: PDFHexString.fromText(js) });

function setScripts(doc: PDFDocument, f: PDFField, keys: string[], scripts: Record<string, string> | undefined) {
  const dicts = [f.acroField.dict, ...f.acroField.getWidgets().map((w) => w.dict)];
  for (const d of dicts) {
    const aa = d.lookup(N('AA'));
    if (!(aa instanceof PDFDict)) continue;
    for (const k of keys) aa.delete(N(k));
    if (!aa.keys().length) d.delete(N('AA'));
  }
  if (!scripts) return;
  let aa = f.acroField.dict.lookup(N('AA'));
  if (!(aa instanceof PDFDict)) { aa = doc.context.obj({}); f.acroField.dict.set(N('AA'), aa); }
  for (const [k, js] of Object.entries(scripts)) if (js) (aa as PDFDict).set(N(k), action(doc, js));
}

function setCalcOrder(doc: PDFDocument, f: PDFField, on: boolean) {
  const acro = doc.getForm().acroForm.dict;
  let co = acro.lookup(N('CO'));
  if (!(co instanceof PDFArray)) { if (!on) return; co = doc.context.obj([]); acro.set(N('CO'), co); }
  const arr = co as PDFArray;
  for (let i = arr.size() - 1; i >= 0; i--) if (arr.get(i) === f.ref) arr.remove(i);
  if (on) arr.push(f.ref);
  if (!arr.size()) acro.delete(N('CO'));
}

/* ------------------------------------------------------------------ one field */

export interface FieldChange {
  name: string; rename?: string;
  /** which of the field's boxes to move (a radio group has one per option); default the first */
  widget?: number; page?: number; x?: number; y?: number; width?: number; height?: number;
  required?: boolean; readOnly?: boolean; multiline?: boolean; maxLength?: number; options?: string[]; tooltip?: string; fontSize?: number;
  format?: { kind: 'none' | 'number' | 'percent' | 'date' | 'time'; decimals?: number; separator?: typeof SEPARATORS[number]; currency?: string; currencyBefore?: boolean; pattern?: string };
  range?: { min?: number; max?: number };
  calc?: { op?: 'SUM' | 'PRD' | 'AVG' | 'MIN' | 'MAX'; fields?: string[]; expr?: string };
}

function field(doc: PDFDocument, name: string): PDFField {
  let form;
  try { form = doc.getForm(); } catch { throw new PdfToolError('This PDF has no form'); }
  const f = form.getFieldMaybe(name);
  if (!f) throw new PdfToolError(`No field named "${name}"`, { next: 'list_form_fields shows the names' });
  return f;
}

function widgetPage(doc: PDFDocument, dict: PDFDict): number {
  const pages = doc.getPages();
  const p = dict.get(N('P'));
  let i = p ? pages.findIndex((pg) => pg.ref === p) : -1;
  if (i < 0) i = pages.findIndex((pg) => pg.node.Annots()?.asArray().some((a) => doc.context.lookup(a) === dict));
  return i;
}

/** Move, resize, rename a field, or change its options and rules. */
export async function editField(bytes: Uint8Array, fonts: FontProvider, o: FieldChange): Promise<{ bytes: Uint8Array; name: string; type: string }> {
  const doc = await load(bytes);
  const form = doc.getForm();
  const f = field(doc, o.name);
  const type = f.constructor.name.replace(/^PDF/, '').toLowerCase();
  const isText = f instanceof PDFTextField;
  if ([o.x, o.y, o.width, o.height, o.page].some((v) => v !== undefined)) {
    const widgets = f.acroField.getWidgets();
    const w = widgets[o.widget ?? 0];
    if (!w) throw new PdfToolError(`The field has ${widgets.length} box(es); there is no box ${o.widget}`);
    const from = widgetPage(doc, w.dict);
    const to = o.page !== undefined ? parsePages(o.page, doc.getPageCount())[0] : from;
    if (to < 0) throw new PdfToolError('That field is not on any page: give the page to put it on');
    const r = w.getRectangle();
    let cur = { x: o.x ?? 0, y: o.y ?? 0, width: r.width, height: r.height };
    if (from >= 0) {
      const fr = pageFrame(doc.getPage(from)), a = fr.toVisual(r.x, r.y), b = fr.toVisual(r.x + r.width, r.y + r.height);
      cur = { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(b.x - a.x), height: Math.abs(b.y - a.y) };
    }
    const next = { x: o.x ?? cur.x, y: o.y ?? cur.y, width: o.width ?? cur.width, height: o.height ?? cur.height };
    if (next.width <= 0 || next.height <= 0) throw new PdfToolError('Width and height must be positive');
    const [x1, y1, x2, y2] = pageFrame(doc.getPage(to)).rectToUser(next.x, next.y, next.width, next.height);
    w.setRectangle({ x: x1, y: y1, width: x2 - x1, height: y2 - y1 });
    if (to !== from) {
      let ref: PDFRef | undefined;
      if (from >= 0) {
        const arr = doc.getPage(from).node.Annots();
        for (let i = (arr?.size() ?? 0) - 1; i >= 0; i--) if (doc.context.lookup(arr!.get(i)) === w.dict) { ref = arr!.get(i) as PDFRef; arr!.remove(i); }
      }
      ref ??= widgets.length === 1 && f.acroField.dict === w.dict ? f.ref : doc.context.register(w.dict);
      doc.getPage(to).node.addAnnot(ref);
      w.dict.set(N('P'), doc.getPage(to).ref);
    }
    // the box is drawn again at its new size (a signature keeps the appearance it has)
    if (!(f instanceof PDFSignature)) { for (const k of ['AP']) if (o.width !== undefined || o.height !== undefined) w.dict.delete(N(k)); form.markFieldAsDirty(f.ref); }
  }
  if (o.required !== undefined) o.required ? f.enableRequired() : f.disableRequired();
  if (o.readOnly !== undefined) o.readOnly ? f.enableReadOnly() : f.disableReadOnly();
  if (o.tooltip !== undefined) { if (o.tooltip) f.acroField.dict.set(N('TU'), PDFHexString.fromText(o.tooltip)); else f.acroField.dict.delete(N('TU')); }
  if (o.multiline !== undefined) { if (!isText) throw new PdfToolError('Only a text field can have several lines'); o.multiline ? f.enableMultiline() : f.disableMultiline(); form.markFieldAsDirty(f.ref); }
  if (o.maxLength !== undefined) { if (!isText) throw new PdfToolError('Only a text field has a character limit'); f.setMaxLength(o.maxLength > 0 ? o.maxLength : undefined); }
  if (o.fontSize !== undefined) {
    if (!(isText || f instanceof PDFDropdown || f instanceof PDFOptionList || f instanceof PDFButton)) throw new PdfToolError('That kind of field has no text size');
    f.setFontSize(o.fontSize);
  }
  if (o.options) {
    if (f instanceof PDFDropdown || f instanceof PDFOptionList) { const sel = f.getSelected().filter((s) => o.options!.includes(s)); f.setOptions(o.options); if (sel.length) f.select(sel); else f.clear(); }
    else throw new PdfToolError('Only a drop-down or a list box has a list of options to replace');
  }
  const rules = o.format || o.range || o.calc;
  if (rules && !isText) throw new PdfToolError('Formats, ranges and calculations belong to text fields');
  if (o.format) {
    const k = o.format, sep = Math.max(0, SEPARATORS.indexOf(k.separator ?? '1,234.56'));
    const fmt: FieldFormat | undefined = k.kind === 'number' ? { kind: 'number', decimals: k.decimals ?? 2, sep, neg: 0, currency: k.currency ?? '', prepend: k.currencyBefore ?? false }
      : k.kind === 'percent' ? { kind: 'percent', decimals: k.decimals ?? 0, sep, prepend: false }
        : k.kind === 'date' ? { kind: 'date', format: k.pattern || 'dd.mm.yyyy' } : k.kind === 'time' ? { kind: 'time', format: k.pattern || 'HH:MM' } : undefined;
    setScripts(doc, f, ['F', 'K'], fmt && formatScripts(fmt));
  }
  if (o.range) setScripts(doc, f, ['V'], o.range.min === undefined && o.range.max === undefined ? undefined : { V: rangeScript(o.range) });
  if (o.calc) {
    const c: FieldCalc | undefined = o.calc.expr?.trim() ? { expr: o.calc.expr.trim() } : o.calc.op && o.calc.fields?.length ? { op: o.calc.op, fields: o.calc.fields } : undefined;
    if (!c && (o.calc.op || o.calc.fields?.length)) throw new PdfToolError('A calculation needs op and fields, or expr');
    if (c && 'op' in c) for (const n of c.fields) if (!form.getFieldMaybe(n)) throw new PdfToolError(`The calculation names a field that does not exist: "${n}"`);
    setScripts(doc, f, ['C'], c && { C: calcScript(c) });
    setCalcOrder(doc, f, !!c);
  }
  let name = f.getName();
  if (o.rename !== undefined && o.rename !== f.acroField.getPartialName()) {
    const part = o.rename.trim();
    if (!part || part.includes('.')) throw new PdfToolError('A field name cannot be empty or contain a dot');
    const full = name.includes('.') ? `${name.slice(0, name.lastIndexOf('.'))}.${part}` : part;
    if (form.getFieldMaybe(full)) throw new PdfToolError(`There already is a field named "${full}"`);
    f.acroField.dict.set(N('T'), PDFHexString.fromText(part));
    renameInScripts(doc, name, full);
    name = full;
  }
  const font = await resolveFont(doc, fonts, { family: 'Noto Sans' }, 'ğ');
  form.updateFieldAppearances(font);
  let out = await save(doc);
  // a text field is drawn the way its rules say (format, calculation)
  if (isText) {
    const now = (await listFields(out)).find((x) => x.name === name);
    if (now && (rules || now.rules) && typeof now.value === 'string' && (now.value || now.calculated)) out = (await fillFields(out, fonts, now.calculated ? {} : { [name]: now.value })).bytes;
  }
  return { bytes: out, name, type };
}

/** Calculations name the fields they read: they follow a field to its new name. */
function renameInScripts(doc: PDFDocument, from: string, to: string) {
  const esc = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // a name stands alone in quotes, with a field below it after a dot, or in a list with commas
  const lit = new RegExp(`(["'])((?:[^"'\\\\\\n]*,\\s*)?)${esc}(?=\\1|\\.|\\s*,)`, 'g');
  const safe = JSON.stringify(to).slice(1, -1);
  const change = (js: string) => js.replace(/(getField\s*\(|AFSimple_Calculate\s*\()([^;]{0,4000}?\))/g, (_, call: string, args: string) => call + args.replace(lit, (_m, q: string, before: string) => `${q}${before}${q === "'" ? safe.replace(/\\"/g, '"').replace(/'/g, "\\'") : safe}`));
  // the notation an expression was typed in stands before its script: "a * b", with a backslash before a special character
  const noted = (js: string) => js.replace(/^([\s\S]{0,200}?BVCALC )([\s\S]{0,20000}?)( EVCALC)/, (_, a: string, expr: string, z: string) => a + expr.replace(/(?:\\.|[^\s+\-*/()\\])+/g, (tok) => {
    const name = tok.replace(/\\(.)/g, '$1');
    return name === from || name.startsWith(`${from}.`) ? `${to.replace(/[^\p{L}\p{N}_.]/gu, '\\$&')}${name.slice(from.length)}` : tok;
  }) + z);
  const seen = new Set<unknown>();
  for (const [, o] of doc.context.enumerateIndirectObjects()) {
    if (!(o instanceof PDFDict) || !(o.has(N('T')) || o.get(N('Subtype')) === N('Widget'))) continue;
    const aa = o.lookup(N('AA'));
    if (!(aa instanceof PDFDict)) continue;
    for (const [k] of aa.entries()) {
      const act = aa.lookup(k);
      if (!(act instanceof PDFDict) || seen.has(act)) continue;
      seen.add(act);
      const js = act.lookup(N('JS'));
      let was: string | undefined;
      try { was = js instanceof PDFString || js instanceof PDFHexString ? js.decodeText() : js instanceof PDFRawStream ? new TextDecoder('latin1').decode(decodePDFRawStream(js).decode()) : undefined; } catch { continue; } // unreadable: it stays as it is
      if (was === undefined || !was.includes(from)) continue;
      const now = noted(change(was));
      if (now !== was) act.set(N('JS'), PDFHexString.fromText(now));
    }
  }
}

/** Remove fields (with their boxes on the pages). */
export async function removeFields(bytes: Uint8Array, names: string[]): Promise<{ bytes: Uint8Array; removed: string[]; missing: string[] }> {
  const doc = await load(bytes);
  let form;
  try { form = doc.getForm(); } catch { throw new PdfToolError('This PDF has no form'); }
  const removed: string[] = [], missing: string[] = [];
  for (const n of names) {
    const f = form.getFieldMaybe(n);
    if (!f) { missing.push(n); continue; }
    setCalcOrder(doc, f, false);
    form.removeField(f);
    removed.push(n);
  }
  return { bytes: await save(doc), removed, missing };
}

/** The order Tab moves through the fields of a page: by rows, by columns, or the order given. */
export async function setTabOrder(bytes: Uint8Array, o: { pages?: string; order: 'rows' | 'columns' | 'names'; names?: string[] }): Promise<{ bytes: Uint8Array; pages: number; fields: number }> {
  const doc = await load(bytes);
  let form;
  try { form = doc.getForm(); } catch { throw new PdfToolError('This PDF has no form'); }
  if (o.order === 'names' && !o.names?.length) throw new PdfToolError('Give the field names in the order wanted');
  const nameOf = new Map<PDFDict, string>();
  for (const f of form.getFields()) for (const w of f.acroField.getWidgets()) nameOf.set(w.dict, f.getName());
  let pagesDone = 0, fields = 0;
  for (const i of uniqueSorted(parsePages(o.pages, doc.getPageCount()))) {
    const page = doc.getPage(i), arr = page.node.Annots();
    if (!arr) continue;
    const fr = pageFrame(page);
    const items = arr.asArray().map((raw, k) => {
      const d = doc.context.lookup(raw);
      const name = d instanceof PDFDict ? nameOf.get(d) : undefined;
      let x = 0, y = 0, h = 0;
      if (name && d instanceof PDFDict) {
        const r = (d.lookup(N('Rect')) as PDFArray).asArray().map((v: any) => v.asNumber());
        const a = fr.toVisual(r[0], r[1]), b = fr.toVisual(r[2], r[3]);
        x = Math.min(a.x, b.x); y = Math.min(a.y, b.y); h = Math.abs(b.y - a.y);
      }
      return { raw, k, name, x, y, h };
    });
    const widgets = items.filter((it) => it.name);
    if (!widgets.length) continue;
    if (o.order === 'names') {
      const rank = (n: string) => { const r = o.names!.indexOf(n); return r < 0 ? o.names!.length : r; };
      widgets.sort((a, b) => rank(a.name!) - rank(b.name!) || a.k - b.k);
      page.node.delete(N('Tabs'));
    } else {
      // boxes whose tops are within half a box height stand in one row
      if (o.order === 'rows') widgets.sort((a, b) => (Math.abs(a.y - b.y) <= Math.min(a.h, b.h) / 2 ? a.x - b.x : a.y - b.y));
      else widgets.sort((a, b) => (Math.abs(a.x - b.x) <= 4 ? a.y - b.y : a.x - b.x));
      page.node.set(N('Tabs'), N(o.order === 'rows' ? 'R' : 'C'));
    }
    // other annotations keep their places; the fields follow them in the new order
    const rest = items.filter((it) => !it.name);
    page.node.set(N('Annots'), doc.context.obj([...rest.map((it) => it.raw), ...widgets.map((it) => it.raw)]));
    pagesDone++; fields += widgets.length;
  }
  if (!pagesDone) throw new PdfToolError('No form fields on those pages');
  return { bytes: await save(doc), pages: pagesDone, fields };
}

/* ------------------------------------------------------------------ data out and in */

type Value = string | boolean | string[] | null;
const asText = (v: Value): string[] => (v === null ? [''] : typeof v === 'boolean' ? [v ? 'Yes' : 'Off'] : Array.isArray(v) ? v : [v]);
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

interface Tree { kids: Map<string, Tree>; value?: Value }
function tree(values: [string, Value][]): Tree {
  const root: Tree = { kids: new Map() };
  for (const [name, v] of values) {
    let at = root;
    for (const part of name.split('.')) { if (!at.kids.has(part)) at.kids.set(part, { kids: new Map() }); at = at.kids.get(part)!; }
    at.value = v;
  }
  return root;
}

const pdfString = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? `(${s.replace(/([\\()])/g, '\\$1')})` : `<FEFF${[...s].flatMap((c) => { const cp = c.codePointAt(0)!; if (cp < 0x10000) return [cp]; const v = cp - 0x10000; return [0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff)]; }).map((u) => u.toString(16).toUpperCase().padStart(4, '0')).join('')}>`);

/** The values of the form's fields as FDF, XFDF, CSV (one row) or JSON. Buttons and signatures are left out. */
export async function exportFormData(bytes: Uint8Array, format: 'fdf' | 'xfdf' | 'csv' | 'json', fileName?: string): Promise<{ text: string; count: number }> {
  const fields = (await listFields(bytes)).filter((f) => f.type !== 'button' && f.type !== 'signature' && f.type !== 'unknown');
  if (!fields.length) throw new PdfToolError('This PDF has no form fields with values to export');
  const values = fields.map((f) => [f.name, f.value] as [string, Value]);
  if (format === 'json') return { text: `${JSON.stringify(Object.fromEntries(values), null, 2)}\n`, count: values.length };
  if (format === 'csv') {
    const cell = (s: string) => `"${s.replace(/"/g, '""')}"`;
    return { text: `\ufeff${values.map(([n]) => cell(n)).join(',')}\r\n${values.map(([, v]) => cell(asText(v).join('; '))).join(',')}\r\n`, count: values.length };
  }
  const t = tree(values);
  if (format === 'xfdf') {
    const walk = (n: Tree, pad: string): string => [...n.kids].map(([name, k]) => `${pad}<field name="${esc(name)}">${k.value !== undefined ? asText(k.value).map((v) => `<value>${esc(v)}</value>`).join('') : ''}${k.kids.size ? `\n${walk(k, `${pad}  `)}\n${pad}` : ''}</field>`).join('\n');
    return { text: `<?xml version="1.0" encoding="UTF-8"?>\n<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve">\n<fields>\n${walk(t, '  ')}\n</fields>\n${fileName ? `<f href="${esc(fileName)}"/>\n` : ''}</xfdf>\n`, count: values.length };
  }
  const walk = (n: Tree): string => [...n.kids].map(([name, k]) => {
    const v = k.value;
    const val = v === undefined ? '' : typeof v === 'boolean' ? ` /V /${v ? 'Yes' : 'Off'}` : Array.isArray(v) ? (v.length === 1 ? ` /V ${pdfString(v[0])}` : ` /V [${v.map(pdfString).join(' ')}]`) : ` /V ${pdfString(v ?? '')}`;
    return `<< /T ${pdfString(name)}${val}${k.kids.size ? ` /Kids [${walk(k)}]` : ''} >>`;
  }).join('\n');
  return { text: `%FDF-1.2\n%\u00e2\u00e3\u00cf\u00d3\n1 0 obj\n<< /FDF << /Fields [\n${walk(t)}\n]${fileName ? ` /F ${pdfString(fileName)}` : ''} >> >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n`, count: values.length };
}

/* a small reader of PDF objects: enough for the body of an FDF file */
type Obj = null | boolean | number | string | { name: string } | Obj[] | { [key: string]: Obj };
function fdfObjects(src: string): Obj {
  let i = 0;
  const ws = () => { for (;;) { while (i < src.length && /\s/.test(src[i])) i++; if (src[i] === '%') { while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i++; } else break; } };
  const decode = (raw: string) => {
    if (raw.charCodeAt(0) === 0xfe && raw.charCodeAt(1) === 0xff) { let out = ''; for (let k = 2; k + 1 < raw.length; k += 2) out += String.fromCharCode((raw.charCodeAt(k) << 8) | raw.charCodeAt(k + 1)); return out; }
    if (raw.charCodeAt(0) === 0xef && raw.charCodeAt(1) === 0xbb && raw.charCodeAt(2) === 0xbf) return new TextDecoder().decode(Uint8Array.from(raw.slice(3), (c) => c.charCodeAt(0)));
    return raw;
  };
  const value = (): Obj => {
    ws();
    const c = src[i];
    if (c === '<' && src[i + 1] === '<') {
      i += 2;
      const d: { [key: string]: Obj } = {};
      for (;;) { ws(); if (src[i] === '>' && src[i + 1] === '>') { i += 2; break; } if (src[i] !== '/' || i >= src.length) throw new Error('bad dictionary'); const k = value() as { name: string }; d[k.name] = value(); }
      return d;
    }
    if (c === '[') { i++; const a: Obj[] = []; for (;;) { ws(); if (src[i] === ']') { i++; break; } if (i >= src.length) throw new Error('bad array'); a.push(value()); } return a; }
    if (c === '/') { i++; let n = ''; while (i < src.length && !/[\s/<>[\]()%]/.test(src[i])) n += src[i++]; return { name: n.replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))) }; }
    if (c === '(') {
      i++;
      let depth = 1, out = '';
      while (i < src.length) {
        const ch = src[i++];
        if (ch === '\\') {
          const e = src[i++];
          const oct = /^[0-7]{1,3}/.exec(src.slice(i - 1, i + 2));
          if (oct) { out += String.fromCharCode(parseInt(oct[0], 8)); i += oct[0].length - 1; } else out += ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' } as Record<string, string>)[e] ?? (e === '\n' || e === '\r' ? '' : e);
        } else if (ch === '(') { depth++; out += ch; } else if (ch === ')') { if (--depth === 0) break; out += ch; } else out += ch;
      }
      return decode(out);
    }
    if (c === '<') { const end = src.indexOf('>', i); const hex = src.slice(i + 1, end).replace(/\s/g, ''); i = end + 1; let raw = ''; for (let k = 0; k < hex.length; k += 2) raw += String.fromCharCode(parseInt(hex.slice(k, k + 2).padEnd(2, '0'), 16)); return decode(raw); }
    const m = /^(true|false|null|[-+]?\d*\.?\d+)/.exec(src.slice(i));
    if (!m) throw new Error('unreadable FDF');
    i += m[0].length;
    if (m[0] === 'true' || m[0] === 'false') return m[0] === 'true';
    if (m[0] === 'null') return null;
    // an indirect reference "n g R" stands for an object not followed here
    const ref = /^\s+\d+\s+R\b/.exec(src.slice(i));
    if (ref) { i += ref[0].length; return null; }
    return Number(m[0]);
  };
  const start = src.search(/<<\s*\/FDF\b|<<[^>]*\/FDF\b/);
  if (start < 0) throw new Error('no /FDF dictionary');
  i = start;
  return value();
}

/** The field values in a data file: FDF, XFDF, JSON or CSV (a row of names, a row of values). */
export function parseFormData(data: Uint8Array): { values: Record<string, string | string[]>; format: string } {
  const latin = Array.from(data.subarray(0, Math.min(data.length, 1 << 24)), (b) => String.fromCharCode(b)).join('');
  const values: Record<string, string | string[]> = {};
  const put = (name: string, v: string | string[]) => { if (name) values[name] = v; };
  if (latin.startsWith('%FDF')) {
    let root: Obj;
    try { root = fdfObjects(latin); } catch (e) { throw new PdfToolError(`The FDF file could not be read: ${(e as Error).message}`); }
    const text = (v: Obj): string | string[] | undefined => (typeof v === 'string' ? v : v && typeof v === 'object' && 'name' in v ? String((v as { name: string }).name) : Array.isArray(v) ? v.map((x) => String(text(x) ?? '')) : typeof v === 'number' ? String(v) : undefined);
    const walk = (list: Obj, prefix: string) => {
      if (!Array.isArray(list)) return;
      for (const f of list) {
        if (!f || typeof f !== 'object' || Array.isArray(f) || 'name' in f) continue;
        const d = f as { [key: string]: Obj };
        const name = prefix + (typeof d.T === 'string' ? d.T : '');
        const v = text(d.V);
        if (v !== undefined) put(name, v);
        walk(d.Kids, `${name}.`);
      }
    };
    const fdf = (root as { [key: string]: Obj }).FDF as { [key: string]: Obj } | undefined;
    walk(fdf?.Fields ?? [], '');
    return { values, format: 'FDF' };
  }
  const text = new TextDecoder().decode(data).replace(/^\ufeff/, '');
  const head = text.trimStart();
  if (head.startsWith('<')) {
    const fields = findNode(parseXml(text), 'fields');
    if (!fields) throw new PdfToolError('That XFDF file has no form data (no <fields> part)');
    const walk = (n: XNode, prefix: string) => {
      for (const k of n.kids.filter((x) => x.tag === 'field')) {
        const name = prefix + (k.at.name ?? '');
        const vals = k.kids.filter((x) => x.tag === 'value').map(plainText);
        if (vals.length) put(name, vals.length === 1 ? vals[0] : vals);
        walk(k, `${name}.`);
      }
    };
    walk(fields, '');
    return { values, format: 'XFDF' };
  }
  if (head.startsWith('{')) {
    let o: unknown;
    try { o = JSON.parse(text); } catch { throw new PdfToolError('The JSON file could not be read'); }
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) put(k, Array.isArray(v) ? v.map(String) : v === null || v === undefined ? '' : typeof v === 'boolean' ? (v ? 'Yes' : 'Off') : String(v));
    return { values, format: 'JSON' };
  }
  // CSV: the delimiter is the one the first line uses most
  const first = text.split(/\r?\n/, 1)[0] ?? '';
  const delim = [',', ';', '\t'].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false;
  for (let k = 0; k < text.length; k++) {
    const c = text[k];
    if (quoted) { if (c === '"' && text[k + 1] === '"') { cell += '"'; k++; } else if (c === '"') quoted = false; else cell += c; }
    else if (c === '"') quoted = true;
    else if (c === delim) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[k + 1] === '\n') k++; row.push(cell); cell = ''; if (row.some((x) => x !== '')) rows.push(row); row = []; }
    else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x !== '')) rows.push(row);
  if (rows.length < 2) throw new PdfToolError('That file is not FDF, XFDF or JSON, and as CSV it needs a row of field names and a row of values');
  rows[0].forEach((name, k) => put(name.trim(), rows[1][k] ?? ''));
  return { values, format: 'CSV' };
}

/** Fill the form from a data file. Check boxes take Yes/Off (or true/false); unknown names are reported. */
export async function importFormData(bytes: Uint8Array, fonts: FontProvider, data: Uint8Array): Promise<{ bytes: Uint8Array; format: string; filled: string[]; errors: string[]; unknown: string[] }> {
  const { values, format } = parseFormData(data);
  const fields = new Map((await listFields(bytes)).map((f) => [f.name, f]));
  if (!fields.size) throw new PdfToolError('This PDF has no form to fill');
  const take: Record<string, unknown> = {};
  const unknown: string[] = [];
  for (const [name, v] of Object.entries(values)) {
    const f = fields.get(name);
    if (!f) { unknown.push(name); continue; }
    if (f.type === 'button' || f.type === 'signature' || f.calculated) continue;
    const one = Array.isArray(v) ? v[0] ?? '' : v;
    if (f.type === 'checkbox') take[name] = !/^(off|no|false|0|hayır|)$/i.test(one.trim());
    else if (f.type === 'listbox') take[name] = Array.isArray(v) ? v : v.includes('; ') ? v.split('; ') : v;
    else if ((f.type === 'radio' || f.type === 'dropdown') && (one === '' || one === 'Off')) continue;
    else take[name] = one;
  }
  if (!Object.keys(take).length) throw new PdfToolError(`None of the ${Object.keys(values).length} name(s) in the ${format} file is a field of this form`, { why: unknown.slice(0, 8).join(', ') });
  const r = await fillFields(bytes, fonts, take);
  return { bytes: r.bytes, format, filled: r.filled, errors: r.errors, unknown };
}
