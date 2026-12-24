import {
  PDFCheckBox, PDFDropdown, PDFOptionList, PDFRadioGroup, PDFTextField, PDFButton, PDFSignature, PDFField, PDFDocument, PDFForm, PDFFont, PDFHexString, PDFName, PDFString,
} from '@cantoo/pdf-lib';
import { FieldValueError, calculationOrder, describeScripts, displayValue, normalizeInput, readFieldScripts, runCalculations, type FieldScripts } from './formscript.js';
import { FontProvider, resolveFont } from '../fonts.js';
import { pageFrame, parseColor, parsePages, PdfToolError, round } from '../util.js';
import { load, save, loadToRead } from './common.js';

export interface FieldInfo {
  name: string;
  type: 'text' | 'checkbox' | 'radio' | 'dropdown' | 'listbox' | 'button' | 'signature' | 'unknown';
  value: string | boolean | string[] | null;
  options?: string[];
  readOnly: boolean;
  required: boolean;
  multiline?: boolean;
  maxLength?: number;
  /** Acrobat's built-in options in words: format, range, calculation ("number, 2 decimal(s), €; = SUM(a, b)") */
  rules?: string;
  /** the value as the field shows it, when a format changes it ("1.234,50 €" for 1234.5) */
  display?: string;
  /** filled in by a calculation: do not type into it */
  calculated?: boolean;
  /** the rules as data (format, range, calculation), for a properties window */
  scripts?: FieldScripts;
  /** the text shown when the pointer rests on the field */
  tooltip?: string;
  widgets: { page: number; x: number; y: number; width: number; height: number }[];
}

function fieldType(f: PDFField): FieldInfo['type'] {
  if (f instanceof PDFTextField) return 'text';
  if (f instanceof PDFCheckBox) return 'checkbox';
  if (f instanceof PDFRadioGroup) return 'radio';
  if (f instanceof PDFDropdown) return 'dropdown';
  if (f instanceof PDFOptionList) return 'listbox';
  if (f instanceof PDFButton) return 'button';
  if (f instanceof PDFSignature) return 'signature';
  return 'unknown';
}

function widgetsOf(doc: PDFDocument, f: PDFField) {
  const pages = doc.getPages();
  const out: FieldInfo['widgets'] = [];
  for (const w of f.acroField.getWidgets()) {
    const pRef = w.P();
    let pi = pRef ? pages.findIndex((p) => p.ref === pRef) : -1;
    if (pi < 0) {
      // fall back: find the page whose /Annots contains this widget
      pi = pages.findIndex((p) => {
        const annots = p.node.Annots();
        if (!annots) return false;
        return annots.asArray().some((a) => doc.context.lookup(a) === w.dict);
      });
    }
    const r = w.getRectangle();
    if (pi < 0) { out.push({ page: 0, x: r.x, y: r.y, width: r.width, height: r.height }); continue; }
    const fr = pageFrame(pages[pi]);
    const a = fr.toVisual(r.x, r.y), b = fr.toVisual(r.x + r.width, r.y + r.height);
    out.push({ page: pi + 1, x: round(Math.min(a.x, b.x)), y: round(Math.min(a.y, b.y)), width: round(Math.abs(b.x - a.x)), height: round(Math.abs(b.y - a.y)) });
  }
  return out;
}

function tooltipOf(f: PDFField): string | undefined {
  const tu = f.acroField.dict.lookup(PDFName.of('TU'));
  return tu instanceof PDFString || tu instanceof PDFHexString ? tu.decodeText() || undefined : undefined;
}

export async function listFields(bytes: Uint8Array): Promise<FieldInfo[]> {
  const doc = await loadToRead(bytes);
  let fields: PDFField[] = [];
  try { fields = doc.getForm().getFields(); } catch { return []; }
  const scripts = readFieldScripts(doc);
  return fields.map((f) => {
    const type = fieldType(f);
    let value: FieldInfo['value'] = null;
    let options: string[] | undefined;
    let multiline: boolean | undefined;
    let maxLength: number | undefined;
    try {
      if (f instanceof PDFTextField) { value = f.getText() ?? ''; multiline = f.isMultiline(); maxLength = f.getMaxLength(); }
      else if (f instanceof PDFCheckBox) value = f.isChecked();
      else if (f instanceof PDFRadioGroup) { value = f.getSelected() ?? null; options = f.getOptions(); }
      else if (f instanceof PDFDropdown) { value = f.getSelected(); options = f.getOptions(); }
      else if (f instanceof PDFOptionList) { value = f.getSelected(); options = f.getOptions(); }
    } catch { /* malformed field: keep null */ }
    const sc = scripts.get(f.getName());
    const display = sc && typeof value === 'string' ? displayValue(value, sc).text : undefined;
    return {
      name: f.getName(), type, value, options, readOnly: f.isReadOnly(), required: f.isRequired(), multiline, maxLength,
      rules: sc ? describeScripts(sc) : undefined, display: display !== undefined && display !== value ? display : undefined, calculated: sc?.calc ? true : undefined,
      scripts: sc, tooltip: tooltipOf(f),
      widgets: widgetsOf(doc, f),
    };
  });
}

/**
 * Fill fields by name. Values: string for text/radio/dropdown, boolean (or "yes"/"true"/"x") for checkbox,
 * string[] for multi-select list boxes. Unknown names are reported, not fatal.
 */
/** A field's value as calculations read it: text, a checked box's export value ("Off" when not), a selected option. */
function calcValue(f: PDFField): string {
  try {
    if (f instanceof PDFTextField) return f.getText() ?? '';
    if (f instanceof PDFCheckBox) return f.isChecked() ? (f.acroField.getOnValue()?.decodeText() ?? 'Yes') : 'Off';
    if (f instanceof PDFRadioGroup) return f.getSelected() ?? 'Off';
    if (f instanceof PDFDropdown || f instanceof PDFOptionList) return f.getSelected()[0] ?? '';
  } catch { /* malformed */ }
  return '';
}

const NOT_WIN_ANSI = /[^\x20-\x7e\xa0-\xff\n\r\t€]/;

/** Draw a formatted field: the appearance shows the display text ("1.234,50 €", red when negative), while the
 *  stored value stays the plain one ("1234.5"), as Acrobat does. */
function drawFormatted(form: PDFForm, f: PDFTextField, s: FieldScripts, font: PDFFont): boolean {
  const raw = f.getText() ?? '';
  const { text, red } = displayValue(raw, s);
  if (text === raw && !red) return false;
  const da = f.acroField.getDefaultAppearance();
  let drawn = false;
  try {
    if (red && da) f.acroField.setDefaultAppearance(`${da.replace(/(?:[\d.]+\s+){3}rg|[\d.]+\s+g|(?:[\d.]+\s+){4}k/g, '').trim()} 1 0 0 rg`);
    f.setText(text);
    f.updateAppearances(font);
    drawn = true;
  } catch {
    // e.g. longer than the field's character limit: the plain value is drawn instead (the field stays dirty,
    // so its appearance is redrawn from the stored value)
  } finally {
    if (red && da) f.acroField.setDefaultAppearance(da);
    f.acroField.setValue(PDFHexString.fromText(raw));
    if (drawn) form.markFieldAsClean(f.ref);
    else form.markFieldAsDirty(f.ref);
  }
  return drawn;
}

/**
 * Fill fields by name. Values: string for text/radio/dropdown, boolean (or "yes"/"true"/"x") for checkbox,
 * string[] for multi-select list boxes. Unknown names are reported, not fatal.
 * Acrobat's built-in field options are honoured without running scripts: typed text is checked against the field's
 * format and range (and stored as Acrobat stores it), calculations run in the form's order, formats are shown.
 */
export async function fillFields(bytes: Uint8Array, fonts: FontProvider, values: Record<string, unknown>, flatten = false): Promise<{ bytes: Uint8Array; filled: string[]; errors: string[]; calculated: string[] }> {
  const doc = await load(bytes);
  let form;
  try { form = doc.getForm(); } catch { throw new PdfToolError('This PDF has no form', { why: 'the document has no fillable fields (it may only look like a form)', next: 'write the values onto the page with add_text (find the spots with get_text_layout or render_page grid=true), or add real fields with create_form_field' }); }
  const scripts = readFieldScripts(doc);
  const filled: string[] = [];
  const errors: string[] = [];
  const calculated: string[] = [];
  const formatted = new Set<string>();
  let needsUnicode = false;
  for (const [name, v] of Object.entries(values)) {
    try {
      const f = form.getField(name);
      const sc = scripts.get(f.getName());
      if (f instanceof PDFTextField) {
        let s = v == null ? '' : String(v);
        if (sc) s = normalizeInput(s, sc);
        if (NOT_WIN_ANSI.test(s)) needsUnicode = true;
        f.setText(s);
        if (sc?.format) formatted.add(f.getName());
      } else if (f instanceof PDFCheckBox) {
        const on = v === true || /^(true|yes|evet|on|x|1|checked)$/i.test(String(v));
        on ? f.check() : f.uncheck();
      } else if (f instanceof PDFRadioGroup) f.select(String(v));
      else if (f instanceof PDFDropdown) f.select(String(v));
      else if (f instanceof PDFOptionList) f.select(Array.isArray(v) ? v.map(String) : String(v));
      else throw new Error(`field type "${fieldType(f)}" cannot be filled`);
      filled.push(name);
    } catch (e: any) {
      errors.push(`${name}: ${e instanceof FieldValueError ? e.message : e?.message ?? e}`);
    }
  }
  // calculations, in the form's calculation order
  const order = calculationOrder(doc, scripts);
  if (order.length) {
    const current = new Map(form.getFields().map((f) => [f.getName(), calcValue(f)]));
    for (const [name, v] of runCalculations(order, scripts, current)) {
      const f = form.getField(name);
      if (!(f instanceof PDFTextField)) continue;
      try { f.setText(v); } catch (e: any) { errors.push(`${name}: ${e?.message ?? e}`); continue; }
      calculated.push(name);
      if (scripts.get(name)?.format) formatted.add(name);
    }
  }
  for (const name of formatted) {
    const sc = scripts.get(name)!;
    const f = form.getField(name) as PDFTextField;
    if (NOT_WIN_ANSI.test(displayValue(f.getText() ?? '', sc).text)) needsUnicode = true;
  }
  const font = needsUnicode ? await resolveFont(doc, fonts, { family: 'Noto Sans' }, 'ğ') : undefined;
  for (const name of formatted) drawFormatted(form, form.getField(name) as PDFTextField, scripts.get(name)!, font ?? form.getDefaultFont());
  if (font) form.updateFieldAppearances(font);
  if (flatten) form.flatten();
  return { bytes: await save(doc), filled, errors, calculated };
}

export async function flattenForm(bytes: Uint8Array): Promise<Uint8Array> {
  const doc = await load(bytes);
  try { doc.getForm().flatten(); } catch (e: any) { throw new PdfToolError(`Could not flatten form: ${e?.message ?? e}`); }
  return save(doc);
}

export interface NewField {
  type: 'text' | 'checkbox' | 'dropdown' | 'listbox' | 'radio' | 'signature' | 'date' | 'button' | 'digital_signature';
  name: string; page: number; x: number; y: number; width: number; height: number;
  options?: string[]; value?: string | boolean; multiline?: boolean; required?: boolean; fontSize?: number;
  borderColor?: string; backgroundColor?: string;
  /** date: how the date is written, e.g. dd.mm.yyyy (default), yyyy-mm-dd, d mmmm yyyy */
  dateFormat?: string;
  /** button: the words on it, and what a click does */
  caption?: string; action?: 'reset' | 'print' | 'url'; url?: string;
  tooltip?: string;
}

export async function createField(bytes: Uint8Array, fonts: FontProvider, o: NewField): Promise<Uint8Array> {
  return createFields(bytes, fonts, [o]);
}

/** Add several fields in one pass (one load, one save). */
export async function createFields(bytes: Uint8Array, fonts: FontProvider, list: NewField[]): Promise<Uint8Array> {
  const doc = await load(bytes);
  const form = doc.getForm();
  const font = await resolveFont(doc, fonts, { family: 'Noto Sans' }, 'ğ');
  for (const o of list) placeField(doc, form, font, o);
  form.updateFieldAppearances(font);
  return save(doc);
}

function placeField(doc: PDFDocument, form: PDFForm, font: PDFFont, o: NewField) {
  placeOne(doc, form, font, o);
  if (o.tooltip) form.getFieldMaybe(o.name)?.acroField.dict.set(PDFName.of('TU'), PDFHexString.fromText(o.tooltip));
}

function placeOne(doc: PDFDocument, form: PDFForm, font: PDFFont, o: NewField) {
  const page = doc.getPage(parsePages(o.page, doc.getPageCount())[0]);
  const f = pageFrame(page);
  const [x1, y1, x2, y2] = f.rectToUser(o.x, o.y, o.width, o.height);
  const place = {
    x: x1, y: y1, width: x2 - x1, height: y2 - y1, font,
    // "none": the page already draws the box (fields found by detect_form_fields)
    borderColor: o.borderColor === 'none' ? undefined : parseColor(o.borderColor ?? '#7a8699'), backgroundColor: o.backgroundColor ? parseColor(o.backgroundColor) : undefined,
    borderWidth: o.borderColor === 'none' ? 0 : 1,
  };
  switch (o.type) {
    case 'text': {
      const t = form.createTextField(o.name);
      if (o.multiline) t.enableMultiline();
      t.addToPage(page, place);
      if (o.fontSize) t.setFontSize(o.fontSize);
      if (o.value !== undefined) t.setText(String(o.value));
      if (o.required) t.enableRequired();
      break;
    }
    case 'checkbox': {
      const c = form.createCheckBox(o.name);
      c.addToPage(page, place);
      if (o.value === true) c.check();
      break;
    }
    case 'dropdown': {
      const d = form.createDropdown(o.name);
      d.addOptions(o.options ?? []);
      d.addToPage(page, place);
      if (o.value) d.select(String(o.value));
      break;
    }
    case 'listbox': {
      const l = form.createOptionList(o.name);
      l.addOptions(o.options ?? []);
      l.addToPage(page, place);
      break;
    }
    case 'radio': {
      const opts = o.options?.length ? o.options : ['option1'];
      const r = form.createRadioGroup(o.name);
      // options stacked vertically inside the rect
      const h = (y2 - y1) / opts.length;
      opts.forEach((opt, k) => r.addOptionToPage(opt, page, { ...place, y: y2 - (k + 1) * h, height: Math.min(h, place.width), width: Math.min(h, place.width) }));
      if (o.value) r.select(String(o.value));
      break;
    }
    case 'date': {
      // a text field with Acrobat's own date format: readers check what is typed and show it that way
      const t = form.createTextField(o.name);
      t.addToPage(page, place);
      if (o.fontSize) t.setFontSize(o.fontSize);
      if (o.required) t.enableRequired();
      const fmt = JSON.stringify(o.dateFormat || 'dd.mm.yyyy');
      const js = (code: string) => doc.context.obj({ S: 'JavaScript', JS: PDFHexString.fromText(code) });
      t.acroField.dict.set(PDFName.of('AA'), doc.context.obj({ F: js(`AFDate_FormatEx(${fmt});`), K: js(`AFDate_KeystrokeEx(${fmt});`) }));
      if (o.value !== undefined && o.value !== '') t.setText(String(o.value));
      break;
    }
    case 'button': {
      const b = form.createButton(o.name);
      b.addToPage(o.caption || o.name, page, { ...place, backgroundColor: o.backgroundColor ? parseColor(o.backgroundColor) : parseColor('#e3e7ee') });
      if (o.fontSize) b.setFontSize(o.fontSize);
      const act = o.action === 'reset' ? { S: 'ResetForm' } : o.action === 'print' ? { S: 'Named', N: 'Print' } : o.action === 'url' && o.url ? { S: 'URI', URI: PDFString.of(o.url) } : undefined;
      if (o.action === 'url' && !o.url) throw new PdfToolError('A button that opens a web address needs url');
      if (act) for (const w of b.acroField.getWidgets()) w.dict.set(PDFName.of('A'), doc.context.obj(act));
      break;
    }
    case 'digital_signature': {
      // an empty signature field: Acrobat and other signing programs sign into it
      if (form.getFieldMaybe(o.name)) throw new PdfToolError(`There already is a field named "${o.name}"`);
      const border = o.borderColor === 'none' ? undefined : parseColor(o.borderColor ?? '#7a8699');
      const w = x2 - x1, h = y2 - y1;
      const ap = doc.context.register(doc.context.stream(border ? `${border.red} ${border.green} ${border.blue} RG 1 w 0.5 0.5 ${w - 1} ${h - 1} re S` : '', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, w, h] }));
      const ref = doc.context.register(doc.context.obj({ FT: 'Sig', T: PDFHexString.fromText(o.name), Type: 'Annot', Subtype: 'Widget', Rect: [x1, y1, x2, y2], F: 4, P: page.ref, AP: { N: ap } }));
      page.node.addAnnot(ref);
      form.acroForm.addField(ref);
      break;
    }
    case 'signature': {
      // a clearly labelled text field as the place to sign by hand or by typing a name (digital_signature makes a real signature field)
      const t = form.createTextField(o.name);
      t.addToPage(page, place);
      break;
    }
  }
}
