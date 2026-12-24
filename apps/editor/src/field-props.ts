/* What the field properties window shows and what a change of it asks of edit_form_field. No DOM here. */
import type { forms } from '@ustapdf/core';

export const SEPARATORS = ['1,234.56', '1234.56', '1.234,56', '1234,56'] as const;
export const CALC_OPS = ['SUM', 'PRD', 'AVG', 'MIN', 'MAX'] as const;

export interface FieldProps {
  name: string; tooltip: string; required: boolean; readOnly: boolean; multiline: boolean;
  /** '' = no limit */
  maxLength: string;
  /** one per line */
  options: string;
  /** other = a format this window does not edit (a mask, a zip code…): left as it is */
  kind: 'none' | 'number' | 'percent' | 'date' | 'time' | 'other';
  decimals: number; separator: typeof SEPARATORS[number]; currency: string; currencyBefore: boolean; pattern: string;
  min: string; max: string;
  calc: 'none' | typeof CALC_OPS[number] | 'expr';
  /** names, separated by commas */
  calcFields: string; expr: string;
}

export function propsOf(f: forms.FieldInfo): FieldProps {
  const s = f.scripts, fmt = s?.format ?? s?.keystroke;
  const p: FieldProps = {
    name: f.name, tooltip: f.tooltip ?? '', required: f.required, readOnly: f.readOnly, multiline: !!f.multiline, maxLength: f.maxLength ? String(f.maxLength) : '',
    options: (f.options ?? []).join('\n'), kind: 'none', decimals: 2, separator: SEPARATORS[0], currency: '', currencyBefore: false, pattern: '',
    min: s?.range?.min !== undefined ? String(s.range.min) : '', max: s?.range?.max !== undefined ? String(s.range.max) : '', calc: 'none', calcFields: '', expr: '',
  };
  if (fmt?.kind === 'number' || fmt?.kind === 'percent') {
    p.kind = fmt.kind; p.decimals = fmt.decimals; p.separator = SEPARATORS[fmt.sep] ?? SEPARATORS[0];
    if (fmt.kind === 'number') { p.currency = fmt.currency; p.currencyBefore = fmt.prepend; }
  } else if (fmt?.kind === 'date' || fmt?.kind === 'time') { p.kind = fmt.kind; p.pattern = fmt.format; } else if (fmt) p.kind = 'other';
  if (s?.calc) { if ('expr' in s.calc) { p.calc = 'expr'; p.expr = s.calc.expr; } else { p.calc = s.calc.op; p.calcFields = s.calc.fields.join(', '); } }
  return p;
}

const num = (s: string) => { const v = parseFloat(s.replace(',', '.')); return Number.isFinite(v) ? v : undefined; };
const lines = (s: string) => s.split('\n').map((x) => x.trim()).filter(Boolean);
/** Field names of a calculation: separated by commas (a name may hold spaces). */
export const namesOf = (s: string) => s.split(/[,;\n]/).map((x) => x.trim()).filter(Boolean);

/** Only what the user changed, as arguments of edit_form_field (without the field's name). Empty: nothing to do. */
export function changeArgs(a: FieldProps, b: FieldProps): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const leaf = (n: string) => n.split('.').pop() ?? n;
  if (b.name.trim() && b.name.trim() !== a.name && b.name.trim() !== leaf(a.name)) out.rename = b.name.trim().replace(/\./g, '');
  if (b.tooltip !== a.tooltip) out.tooltip = b.tooltip;
  for (const k of ['required', 'readOnly', 'multiline'] as const) if (b[k] !== a[k]) out[k] = b[k];
  if (b.maxLength.trim() !== a.maxLength) out.maxLength = Math.max(0, Math.floor(num(b.maxLength) ?? 0));
  if (lines(b.options).join('\n') !== lines(a.options).join('\n')) out.options = lines(b.options);
  const fmt = (p: FieldProps) => (p.kind === 'none' ? { kind: 'none' } : p.kind === 'number' ? { kind: 'number', decimals: p.decimals, separator: p.separator, currency: p.currency, currencyBefore: p.currencyBefore }
    : p.kind === 'percent' ? { kind: 'percent', decimals: p.decimals, separator: p.separator } : p.kind === 'other' ? { kind: 'other' } : { kind: p.kind, pattern: p.pattern.trim() || (p.kind === 'date' ? 'dd.mm.yyyy' : 'HH:MM') });
  if (b.kind !== 'other' && JSON.stringify(fmt(a)) !== JSON.stringify(fmt(b))) out.format = fmt(b);
  const range = (p: FieldProps) => ({ ...(num(p.min) !== undefined ? { min: num(p.min) } : {}), ...(num(p.max) !== undefined ? { max: num(p.max) } : {}) });
  if (JSON.stringify(range(a)) !== JSON.stringify(range(b))) out.range = range(b);
  const calc = (p: FieldProps) => (p.calc === 'none' ? {} : p.calc === 'expr' ? (p.expr.trim() ? { expr: p.expr.trim() } : {}) : namesOf(p.calcFields).length ? { op: p.calc, fields: namesOf(p.calcFields) } : {});
  if (JSON.stringify(calc(a)) !== JSON.stringify(calc(b))) out.calc = calc(b);
  return out;
}
