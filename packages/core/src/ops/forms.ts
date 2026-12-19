import {
  PDFCheckBox, PDFDropdown, PDFOptionList, PDFRadioGroup, PDFTextField, PDFButton, PDFSignature, PDFField, PDFDocument,
} from '@cantoo/pdf-lib';
import { FontProvider, resolveFont } from '../fonts.js';
import { pageFrame, parseColor, parsePages, PdfToolError, round } from '../util.js';
import { load, save } from './common.js';

export interface FieldInfo {
  name: string;
  type: 'text' | 'checkbox' | 'radio' | 'dropdown' | 'listbox' | 'button' | 'signature' | 'unknown';
  value: string | boolean | string[] | null;
  options?: string[];
  readOnly: boolean;
  required: boolean;
  multiline?: boolean;
  maxLength?: number;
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

export async function listFields(bytes: Uint8Array): Promise<FieldInfo[]> {
  const doc = await load(bytes);
  let fields: PDFField[] = [];
  try { fields = doc.getForm().getFields(); } catch { return []; }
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
    return { name: f.getName(), type, value, options, readOnly: f.isReadOnly(), required: f.isRequired(), multiline, maxLength, widgets: widgetsOf(doc, f) };
  });
}

/**
 * Fill fields by name. Values: string for text/radio/dropdown, boolean (or "yes"/"true"/"x") for checkbox,
 * string[] for multi-select list boxes. Unknown names are reported, not fatal.
 */
export async function fillFields(bytes: Uint8Array, fonts: FontProvider, values: Record<string, unknown>, flatten = false): Promise<{ bytes: Uint8Array; filled: string[]; errors: string[] }> {
  const doc = await load(bytes);
  let form;
  try { form = doc.getForm(); } catch { throw new PdfToolError('This PDF has no form', { why: 'the document has no fillable fields (it may only look like a form)', next: 'write the values onto the page with add_text (find the spots with get_text_layout or render_page grid=true), or add real fields with create_form_field' }); }
  const filled: string[] = [];
  const errors: string[] = [];
  let needsUnicode = false;
  for (const [name, v] of Object.entries(values)) {
    try {
      const f = form.getField(name);
      if (f instanceof PDFTextField) {
        const s = v == null ? '' : String(v);
        if (/[^\x20-\x7e\xa0-\xff\n\r\t]/.test(s)) needsUnicode = true;
        f.setText(s);
      } else if (f instanceof PDFCheckBox) {
        const on = v === true || /^(true|yes|evet|on|x|1|checked)$/i.test(String(v));
        on ? f.check() : f.uncheck();
      } else if (f instanceof PDFRadioGroup) f.select(String(v));
      else if (f instanceof PDFDropdown) f.select(String(v));
      else if (f instanceof PDFOptionList) f.select(Array.isArray(v) ? v.map(String) : String(v));
      else throw new Error(`field type "${fieldType(f)}" cannot be filled`);
      filled.push(name);
    } catch (e: any) {
      errors.push(`${name}: ${e?.message ?? e}`);
    }
  }
  if (needsUnicode) {
    const font = await resolveFont(doc, fonts, { family: 'Noto Sans' }, 'ğ');
    form.updateFieldAppearances(font);
  }
  if (flatten) form.flatten();
  return { bytes: await save(doc), filled, errors };
}

export async function flattenForm(bytes: Uint8Array): Promise<Uint8Array> {
  const doc = await load(bytes);
  try { doc.getForm().flatten(); } catch (e: any) { throw new PdfToolError(`Could not flatten form: ${e?.message ?? e}`); }
  return save(doc);
}

export async function createField(bytes: Uint8Array, fonts: FontProvider, o: {
  type: 'text' | 'checkbox' | 'dropdown' | 'listbox' | 'radio' | 'signature';
  name: string; page: number; x: number; y: number; width: number; height: number;
  options?: string[]; value?: string | boolean; multiline?: boolean; required?: boolean; fontSize?: number;
  borderColor?: string; backgroundColor?: string;
}): Promise<Uint8Array> {
  const doc = await load(bytes);
  const form = doc.getForm();
  const page = doc.getPage(parsePages(o.page, doc.getPageCount())[0]);
  const f = pageFrame(page);
  const [x1, y1, x2, y2] = f.rectToUser(o.x, o.y, o.width, o.height);
  const font = await resolveFont(doc, fonts, { family: 'Noto Sans' }, 'ğ');
  const place = {
    x: x1, y: y1, width: x2 - x1, height: y2 - y1, font,
    borderColor: parseColor(o.borderColor ?? '#7a8699'), backgroundColor: o.backgroundColor ? parseColor(o.backgroundColor) : undefined,
    borderWidth: 1,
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
    case 'signature': {
      // pdf-lib cannot create signature widgets; use a clearly labelled text field as signing area
      const t = form.createTextField(o.name);
      t.addToPage(page, place);
      break;
    }
  }
  form.updateFieldAppearances(font);
  return save(doc);
}
