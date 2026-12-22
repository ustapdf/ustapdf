/* Acrobat's built-in field options, without running JavaScript.
 *
 * Acrobat stores every choice made in a field's Format / Validate / Calculate tabs as a call to one of its AF*
 * functions (AFNumber_Format(2, 0, 0, 0, "€", true), AFSimple_Calculate("SUM", ["a", "b"]), a simplified field
 * notation /** BVCALC a*b EVCALC **∕ …). These are recognised here and carried out by our own code, so forms with
 * totals, number/date formats and ranges behave as in Acrobat while scripts in the file never run. A custom script
 * (anything else) is reported, not run. */
import { PDFArray, PDFDict, PDFDocument, PDFForm, PDFHexString, PDFName, PDFRawStream, PDFRef, PDFStream, PDFString, decodePDFRawStream } from '@cantoo/pdf-lib';

/* ------------------------------------------------------------------ what a field asks for */

export type FieldFormat =
  | { kind: 'number'; decimals: number; sep: number; neg: number; currency: string; prepend: boolean }
  | { kind: 'percent'; decimals: number; sep: number; prepend: boolean }
  | { kind: 'date'; format: string }
  | { kind: 'time'; format: string }
  | { kind: 'special'; type: number }
  | { kind: 'mask'; mask: string };

export type FieldCalc = { op: 'SUM' | 'PRD' | 'AVG' | 'MIN' | 'MAX'; fields: string[] } | { expr: string };

export interface FieldScripts {
  format?: FieldFormat;
  /** keystroke rule: what may be typed */
  keystroke?: FieldFormat;
  range?: { min?: number; max?: number };
  calc?: FieldCalc;
  /** scripts that are not one of Acrobat's built-in options: kept in the file, not run */
  custom?: ('format' | 'keystroke' | 'validate' | 'calculate')[];
}

function jsOf(action: unknown, doc: PDFDocument): string | undefined {
  const a = action instanceof PDFRef ? doc.context.lookup(action) : action;
  if (!(a instanceof PDFDict)) return undefined;
  const js = a.lookup(PDFName.of('JS'));
  if (js instanceof PDFString || js instanceof PDFHexString) return js.decodeText();
  if (js instanceof PDFRawStream) {
    try { return new TextDecoder('latin1').decode(decodePDFRawStream(js).decode()); } catch { return undefined; } // unreadable stream
  }
  if (js instanceof PDFStream) return undefined;
  return undefined;
}

const str = (s: string) => s.replace(/\\(.)/g, '$1');
const DATE_FORMATS = ['m/d', 'm/d/yy', 'mm/dd/yy', 'mm/yy', 'd-mmm', 'd-mmm-yy', 'dd-mmm-yy', 'yy-mm-dd', 'mmm-yy', 'mmmm-yy', 'mmm d, yyyy', 'mmmm d, yyyy', 'm/d/yy h:MM tt', 'm/d/yy HH:MM'];
const TIME_FORMATS = ['HH:MM', 'h:MM tt', 'HH:MM:ss', 'h:MM:ss tt'];

/** One of Acrobat's format or keystroke calls, or undefined for a custom script. */
export function parseFormat(js: string): FieldFormat | undefined {
  let m: RegExpExecArray | null;
  if ((m = /AFNumber_(?:Format|Keystroke)\(\s*(-?\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*"((?:[^"\\]|\\.)*)"\s*,\s*(true|false)/.exec(js)))
    return { kind: 'number', decimals: Math.max(0, +m[1]), sep: +m[2], neg: +m[3], currency: str(m[5]), prepend: m[6] === 'true' };
  if ((m = /AFPercent_(?:Format|Keystroke)\(\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*(true|false))?/.exec(js)))
    return { kind: 'percent', decimals: +m[1], sep: +m[2], prepend: m[3] === 'true' };
  if ((m = /AFDate_(?:Format|Keystroke)Ex\(\s*"((?:[^"\\]|\\.)*)"/.exec(js))) return { kind: 'date', format: str(m[1]) };
  if ((m = /AFDate_(?:Format|Keystroke)\(\s*(\d+)/.exec(js))) return { kind: 'date', format: DATE_FORMATS[+m[1]] ?? 'm/d/yy' };
  if ((m = /AFTime_(?:Format|Keystroke)Ex\(\s*"((?:[^"\\]|\\.)*)"/.exec(js))) return { kind: 'time', format: str(m[1]) };
  if ((m = /AFTime_(?:Format|Keystroke)\(\s*(\d+)/.exec(js))) return { kind: 'time', format: TIME_FORMATS[+m[1]] ?? 'HH:MM' };
  if ((m = /AFSpecial_KeystrokeEx\(\s*"((?:[^"\\]|\\.)*)"/.exec(js))) return { kind: 'mask', mask: str(m[1]) };
  if ((m = /AFSpecial_(?:Format|Keystroke)\(\s*(\d+)/.exec(js))) return { kind: 'special', type: +m[1] };
  return undefined;
}

/** Field names in AFSimple_Calculate: new Array("a", "b"), ["a", "b"] or "a, b". */
function calcFields(arg: string): string[] {
  const quoted = [...arg.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g)].map((x) => str(x[1] ?? x[2]));
  if (/^\s*["']/.test(arg) && quoted.length === 1 && !/new\s+Array|\[/.test(arg)) return quoted[0].split(',').map((s) => s.trim()).filter(Boolean);
  return quoted;
}

export function parseCalc(js: string): FieldCalc | undefined {
  const sfn = /\/\*\*\s*BVCALC\s+([\s\S]*?)\s+EVCALC\s*\*\*\//.exec(js);
  if (sfn) return { expr: sfn[1].trim() };
  const m = /AFSimple_Calculate\(\s*["'](SUM|PRD|AVG|MIN|MAX)["']\s*,\s*([\s\S]*?)\)\s*;?\s*$/.exec(js.trim());
  if (m) return { op: m[1] as any, fields: calcFields(m[2]) };
  return undefined;
}

export function parseRange(js: string): FieldScripts['range'] | undefined {
  const m = /AFRange_Validate\(\s*(true|false)\s*,\s*(-?[\d.]+)\s*,\s*(true|false)\s*,\s*(-?[\d.]+)\s*\)/.exec(js);
  if (!m) return undefined;
  return { min: m[1] === 'true' ? +m[2] : undefined, max: m[3] === 'true' ? +m[4] : undefined };
}

/** Each field's built-in options, by fully qualified field name. */
export function readFieldScripts(doc: PDFDocument): Map<string, FieldScripts> {
  const out = new Map<string, FieldScripts>();
  let fields;
  try { fields = doc.getForm().getFields(); } catch { return out; }
  for (const f of fields) {
    try { readOne(f); } catch { /* a malformed field: no rules, still fillable */ }
  }
  return out;

  function readOne(f: ReturnType<PDFForm['getFields']>[number]) {
    // the field dictionary, or (for a field merged with its widget, or with one kid) the widget
    const dicts: PDFDict[] = [f.acroField.dict, ...f.acroField.getWidgets().map((w) => w.dict)];
    const aa = dicts.map((d) => d.lookup(PDFName.of('AA'))).find((x): x is PDFDict => x instanceof PDFDict);
    if (!aa) return;
    const s: FieldScripts = {};
    const custom = new Set<NonNullable<FieldScripts['custom']>[number]>();
    const F = jsOf(aa.get(PDFName.of('F')), doc), K = jsOf(aa.get(PDFName.of('K')), doc);
    const V = jsOf(aa.get(PDFName.of('V')), doc), C = jsOf(aa.get(PDFName.of('C')), doc);
    if (F?.trim()) { s.format = parseFormat(F); if (!s.format) custom.add('format'); }
    if (K?.trim()) { s.keystroke = parseFormat(K); if (!s.keystroke) custom.add('keystroke'); }
    if (V?.trim()) { s.range = parseRange(V); if (!s.range) custom.add('validate'); }
    if (C?.trim()) { s.calc = parseCalc(C); if (!s.calc) custom.add('calculate'); }
    if (custom.size) s.custom = [...custom];
    if (s.format || s.keystroke || s.range || s.calc || s.custom) out.set(f.getName(), s);
  }
}

/** Field names in the order the form says calculations run (/CO), then any other calculated field. */
export function calculationOrder(doc: PDFDocument, scripts: Map<string, FieldScripts>): string[] {
  const order: string[] = [];
  try {
    const form = doc.getForm();
    const co = form.acroForm.dict.lookupMaybe(PDFName.of('CO'), PDFArray);
    if (co) for (let i = 0; i < co.size(); i++) {
      const ref = co.get(i);
      const f = form.getFields().find((x) => x.ref === ref);
      if (f && scripts.get(f.getName())?.calc) order.push(f.getName());
    }
  } catch { /* no form */ }
  for (const [name, s] of scripts) if (s.calc && !order.includes(name)) order.push(name);
  return order;
}

/** A short description for people and AI: "number, 2 decimals, €", "= SUM(a, b)", "between 0 and 100". */
export function describeScripts(s: FieldScripts): string | undefined {
  const parts: string[] = [];
  const fmt = s.format ?? s.keystroke;
  if (fmt) parts.push(
    fmt.kind === 'number' ? `number, ${fmt.decimals} decimal(s)${fmt.currency ? `, ${fmt.currency.trim()}` : ''}`
      : fmt.kind === 'percent' ? `percent, ${fmt.decimals} decimal(s)`
        : fmt.kind === 'date' ? `date ${fmt.format}` : fmt.kind === 'time' ? `time ${fmt.format}`
          : fmt.kind === 'special' ? ['zip code', 'zip+4', 'phone number', 'social security number'][fmt.type] ?? 'special'
            : `mask ${fmt.mask}`);
  if (s.range) parts.push(s.range.min !== undefined && s.range.max !== undefined ? `between ${s.range.min} and ${s.range.max}` : s.range.min !== undefined ? `≥ ${s.range.min}` : `≤ ${s.range.max}`);
  if (s.calc) parts.push('expr' in s.calc ? `= ${s.calc.expr}` : `= ${s.calc.op}(${s.calc.fields.join(', ')})`);
  if (s.custom?.length) parts.push(`custom script (${s.custom.join(', ')}; not run)`);
  return parts.length ? parts.join('; ') : undefined;
}

/* ------------------------------------------------------------------ numbers */

const SEPS: Record<number, [string, string]> = { 0: [',', '.'], 1: ['', '.'], 2: ['.', ','], 3: ['', ','], 4: ["'", '.'] };

/** Text → number, as Acrobat's AFMakeNumber, tolerant of formatted input ("1.234,50 TL", "(12)", "%15"). */
export function makeNumber(v: unknown, sep?: number): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'boolean' || v == null) return undefined;
  const t = String(v).trim();
  if (!t) return undefined;
  if (/^[-+]?(\d+\.?\d*|\.\d+)e[-+]?\d+$/i.test(t)) return Number(t); // a stored value such as 1e+21
  // currency or other text may come before and after, the sign before or after it, or parentheses around;
  // the number itself is one run of digits and separators ("12-15" or "0532 123 45 67" is not a number)
  const m = /^(\()?\s*([-−+])?\s*([^\d\s()+\-−.,']*)\s*([-−+])?\s*((?:\d|[.,]\d)[\d.,']*)\s*([^\d()]*?)\s*(\))?$/u.exec(t);
  if (!m || !!m[1] !== !!m[7] || /[\d]/.test(m[6])) return undefined;
  const neg = !!m[1] || m[2] === '-' || m[2] === '−' || m[4] === '-' || m[4] === '−';
  let s = m[5];
  s = s.replace(/'/g, '');
  const comma = s.lastIndexOf(','), dot = s.lastIndexOf('.');
  const commas = s.split(',').length - 1, dots = s.split('.').length - 1;
  // one separator followed by exactly three digits reads as thousands ("1,234"), otherwise as the decimal point
  const single = (c: string, n: number) => n === 1 && !new RegExp(`\\${c}\\d{3}$`).test(s);
  let dec: string | undefined;
  if (comma >= 0 && dot >= 0) dec = comma > dot ? ',' : '.';
  else if (sep === 2 || sep === 3) dec = commas ? ',' : dots === 1 && !/\.\d{3}$/.test(s) ? '.' : undefined;
  else if (sep !== undefined) dec = dots ? (dots === 1 ? '.' : undefined) : single(',', commas) ? ',' : undefined;
  else dec = commas ? (single(',', commas) ? ',' : undefined) : dots === 1 ? '.' : undefined;
  const [int, frac = ''] = dec ? [s.slice(0, s.lastIndexOf(dec)), s.slice(s.lastIndexOf(dec) + 1)] : [s, ''];
  const n = Number(`${int.replace(/[.,]/g, '') || '0'}.${frac.replace(/[.,]/g, '') || '0'}`);
  return Number.isFinite(n) ? (neg ? -n : n) : undefined;
}

function groupDigits(n: number, decimals: number, sep: number): string {
  const [th, dp] = SEPS[sep] ?? SEPS[0];
  const fixed = Math.abs(n).toFixed(decimals);
  const [int, frac] = fixed.split('.');
  const g = th ? int.replace(/\B(?=(\d{3})+(?!\d))/g, th) : int;
  return frac ? `${g}${dp}${frac}` : g;
}

/** The stored value of a number: plain, rounded away from float noise ("0.30000000000000004" → "0.3"). */
export function numberValue(n: number): string {
  let x = Number(n.toPrecision(15));
  if (Math.abs(x) < 1e-10) x = 0; // 0.3 - 0.1 - 0.2
  if (Math.abs(x) >= 1e21) return String(x);
  const s = x.toFixed(10).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  return s === '-0' ? '0' : s;
}

/* ------------------------------------------------------------------ dates and times */

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const TR_MONTHS = ['ocak', 'şubat', 'mart', 'nisan', 'mayıs', 'haziran', 'temmuz', 'ağustos', 'eylül', 'ekim', 'kasım', 'aralık'];

/** util.printd: d dd ddd dddd m mm mmm mmmm yy yyyy H HH h hh M MM s ss t tt, and literal text. */
export function printDate(format: string, dt: Date): string {
  const p2 = (n: number) => String(n).padStart(2, '0');
  const h12 = dt.getHours() % 12 || 12;
  const tokens: Record<string, () => string> = {
    dddd: () => DAYS[dt.getDay()], ddd: () => DAYS[dt.getDay()].slice(0, 3), dd: () => p2(dt.getDate()), d: () => String(dt.getDate()),
    mmmm: () => MONTHS[dt.getMonth()], mmm: () => MONTHS[dt.getMonth()].slice(0, 3), mm: () => p2(dt.getMonth() + 1), m: () => String(dt.getMonth() + 1),
    yyyy: () => String(dt.getFullYear()), yy: () => p2(dt.getFullYear() % 100),
    HH: () => p2(dt.getHours()), H: () => String(dt.getHours()), hh: () => p2(h12), h: () => String(h12),
    MM: () => p2(dt.getMinutes()), M: () => String(dt.getMinutes()), ss: () => p2(dt.getSeconds()), s: () => String(dt.getSeconds()),
    tt: () => (dt.getHours() < 12 ? 'am' : 'pm'), t: () => (dt.getHours() < 12 ? 'a' : 'p'),
  };
  return format.replace(/dddd|ddd|dd|d|mmmm|mmm|mm|m|yyyy|yy|HH|H|hh|h|MM|M|ss|s|tt|t|\\./g, (k) => (k.startsWith('\\') ? k[1] : tokens[k]()));
}

/** Read a typed date the way Acrobat's AFDate parsing does: numbers in the order the format gives day, month and
 *  year (month names allowed), or ISO yyyy-mm-dd; a missing year is this year, a two-digit one 19xx/20xx. */
export function parseDate(input: string, format: string): Date | undefined {
  const s = input.trim();
  if (!s) return undefined;
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (iso) return valid(+iso[1], +iso[2], +iso[3], +(iso[4] ?? 0), +(iso[5] ?? 0), +(iso[6] ?? 0));
  // day, month and year in the order the format writes them (a weekday name is not a number: no harm)
  const order: string[] = [];
  for (const x of format.replace(/\\./g, '').matchAll(/y+|m+|d+/g)) if (!order.includes(x[0][0])) order.push(x[0][0]);
  // a month by name, only when the format writes one ("mmm"), and only as a whole word ("Mart", "Mar", "march")
  let month: number | undefined;
  if (/mmm/.test(format)) {
    for (const w of s.toLocaleLowerCase('tr').match(/\p{L}+/gu) ?? []) {
      if (w.length < 3) continue;
      const i = MONTHS.findIndex((n) => n.toLowerCase().startsWith(w));
      const j = TR_MONTHS.findIndex((n) => n.startsWith(w));
      if (i >= 0 || j >= 0) { month = (i >= 0 ? i : j) + 1; break; }
    }
  }
  const time = /(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]\.?m?\.?)?/i.exec(s);
  const datePart = time ? s.slice(0, time.index) + s.slice(time.index + time[0].length) : s;
  let nums = [...datePart.matchAll(/\d+/g)].map((x) => +x[0]);
  // no separators ("20240305" for yyyymmdd): cut the digits by the widths the format gives
  const widths = [...format.replace(/\\./g, '').matchAll(/y+|m+|d+/g)].map((x) => x[0]).filter((k) => !/^m{3,}$/.test(k));
  const digits = datePart.match(/\d+/g);
  if (digits?.length === 1 && widths.length > 1 && widths.every((k) => k.length === 2 || k === 'yyyy')) {
    const total = widths.reduce((a, k) => a + k.length, 0);
    if (digits[0].length === total) {
      let at = 0;
      nums = widths.map((k) => { const v = +digits[0].slice(at, at + k.length); at += k.length; return v; });
    }
  }
  let d: number | undefined, m: number | undefined = month, y: number | undefined;
  const fields = order.filter((c) => !(c === 'm' && month));
  fields.forEach((c, i) => { const v = nums[i]; if (v === undefined) return; if (c === 'd') d = v; else if (c === 'm') m = v; else y = v; });
  if (d === undefined && !format.includes('d')) d = 1;
  if (y === undefined) y = new Date().getFullYear();
  else if (y < 100) y += y < 50 ? 2000 : 1900;
  let hh = time ? +time[1] : 0;
  if (time?.[4]) { const pm = /^p/i.test(time[4]); if (pm && hh < 12) hh += 12; if (!pm && hh === 12) hh = 0; }
  if (d === undefined || m === undefined) return undefined;
  return valid(y, m, d, hh, time ? +time[2] : 0, time?.[3] ? +time[3] : 0);
}

function valid(y: number, m: number, d: number, hh = 0, mm = 0, ss = 0): Date | undefined {
  const dt = new Date(y, m - 1, d, hh, mm, ss);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d && hh < 24 && mm < 60 && ss < 60 ? dt : undefined;
}

export function parseTime(input: string): Date | undefined {
  const t = /^\s*(\d{1,2})(?::(\d{2}))?(?::(\d{2}))?\s*([ap])?\.?m?\.?\s*$/i.exec(input);
  if (!t) return undefined;
  let h = +t[1];
  if (t[4]) { const pm = /p/i.test(t[4]); if (h > 12) return undefined; if (pm && h < 12) h += 12; if (!pm && h === 12) h = 0; }
  return valid(2000, 1, 1, h, +(t[2] ?? 0), +(t[3] ?? 0));
}

/* ------------------------------------------------------------------ special formats */

const SPECIAL_MASKS = ['99999', '99999-9999', '(999) 999-9999', '999-99-9999'];

/** Does typed text fit an arbitrary mask (9 digit, A letter, O letter or digit, X any character, other literal)? */
export function fitsMask(v: string, mask: string): boolean {
  if (v.length > mask.length) return false;
  for (let i = 0; i < v.length; i++) {
    const c = v[i], k = mask[i];
    const ok = k === '9' ? /\d/.test(c) : k === 'A' ? /\p{L}/u.test(c) : k === 'O' ? /[\p{L}\d]/u.test(c) : k === 'X' ? true : c === k;
    if (!ok) return false;
  }
  return v.length === mask.length;
}

/* ------------------------------------------------------------------ input → stored value → display */

export class FieldValueError extends Error {}

/** Check typed text against a field's options and return the value to store (numbers plain, dates and special
 *  formats as Acrobat stores them). Throws FieldValueError with the message Acrobat would show. */
export function normalizeInput(raw: string, s: FieldScripts): string {
  const v = raw.trim();
  const fmt = s.keystroke ?? s.format;
  let out = raw;
  if (v && fmt) {
    if (fmt.kind === 'number' || fmt.kind === 'percent') {
      let n = makeNumber(v, fmt.sep);
      if (n === undefined) throw new FieldValueError('The value entered does not match the format of the field: a number is expected');
      if (fmt.kind === 'percent' && /%/.test(v)) n /= 100;
      out = numberValue(n);
    } else if (fmt.kind === 'date') {
      const d = parseDate(v, fmt.format);
      if (!d) throw new FieldValueError(`Invalid date/time: please ensure that the date/time exists and matches the format ${fmt.format}`);
      out = printDate(fmt.format, d);
    } else if (fmt.kind === 'time') {
      const d = parseTime(v);
      if (!d) throw new FieldValueError(`Invalid time: the format is ${fmt.format}`);
      out = printDate(fmt.format, d);
    } else if (fmt.kind === 'special') {
      const digits = v.replace(/\D/g, '');
      const need = [5, 9, 10, 9][fmt.type];
      if (fmt.type === 2 && digits.length === 7) out = digits;
      else if (need === undefined || digits.length !== need) throw new FieldValueError(`The value entered does not match the format of the field (${SPECIAL_MASKS[fmt.type] ?? ''})`);
      else out = digits;
    } else if (fmt.kind === 'mask' && !fitsMask(v, fmt.mask)) {
      throw new FieldValueError(`The value entered does not match the format of the field (${fmt.mask})`);
    }
  }
  if (v && s.range) {
    const n = makeNumber(out);
    const { min, max } = s.range;
    if (n === undefined || (min !== undefined && n < min) || (max !== undefined && n > max))
      throw new FieldValueError(min !== undefined && max !== undefined ? `Invalid value: must be greater than or equal to ${min} and less than or equal to ${max}`
        : min !== undefined ? `Invalid value: must be greater than or equal to ${min}` : `Invalid value: must be less than or equal to ${max}`);
  }
  return out;
}

/** What the field shows for a stored value; red = Acrobat's red negative styles. */
export function displayValue(value: string, s: FieldScripts): { text: string; red?: boolean } {
  const fmt = s.format;
  if (!fmt || value.trim() === '') return { text: value };
  if (fmt.kind === 'number') {
    const n = makeNumber(value);
    if (n === undefined) return { text: value };
    const body = groupDigits(n, fmt.decimals, fmt.sep);
    const withCur = fmt.currency ? (fmt.prepend ? `${fmt.currency}${body}` : `${body}${fmt.currency}`) : body;
    const negative = n < 0 && Number(Math.abs(n).toFixed(fmt.decimals)) !== 0;
    if (!negative) return { text: withCur };
    // 0 "-1,234.56"  1 red "1,234.56"  2 "(1,234.56)"  3 red "(1,234.56)"
    const text = fmt.neg === 2 || fmt.neg === 3 ? `(${withCur})` : fmt.neg === 1 ? withCur : fmt.prepend && fmt.currency ? `-${withCur}` : `-${withCur}`;
    return { text, red: fmt.neg === 1 || fmt.neg === 3 };
  }
  if (fmt.kind === 'percent') {
    const n = makeNumber(value);
    if (n === undefined) return { text: value };
    const body = `${n < 0 ? '-' : ''}${groupDigits(n * 100, fmt.decimals, fmt.sep)}`;
    return { text: fmt.prepend ? `%${body}` : `${body}%` };
  }
  if (fmt.kind === 'date') { const d = parseDate(value, fmt.format); return { text: d ? printDate(fmt.format, d) : value }; }
  if (fmt.kind === 'time') { const d = parseTime(value) ?? parseDate(value, fmt.format); return { text: d ? printDate(fmt.format, d) : value }; }
  if (fmt.kind === 'special') {
    const digits = value.replace(/\D/g, '');
    const mask = fmt.type === 2 && digits.length === 7 ? '999-9999' : SPECIAL_MASKS[fmt.type];
    if (!mask || digits.length !== (mask.match(/9/g)?.length ?? 0)) return { text: value };
    let i = 0;
    return { text: mask.replace(/9/g, () => digits[i++]) };
  }
  return { text: value };
}

/* ------------------------------------------------------------------ calculations */

/** Simplified field notation: + - * / ( ), numbers and field names (backslash escapes a character in a name). */
export function evalExpression(expr: string, valueOf: (name: string) => number): number {
  const toks: (string | number)[] = [];
  let i = 0;
  while (i < expr.length) {
    const c = expr[i];
    if (/\s/.test(c)) { i++; continue; }
    if ('+-*/()'.includes(c)) { toks.push(c); i++; continue; }
    if (/[\d.]/.test(c) && !/[\p{L}_\\]/u.test(expr[i + 1] ?? '') && /^\d*\.?\d+(?:[eE][-+]?\d+)?/.test(expr.slice(i))) {
      const m = /^\d*\.?\d+(?:[eE][-+]?\d+)?/.exec(expr.slice(i))!;
      // a number, unless it continues into a name ("1a")
      if (!/[\p{L}_\\]/u.test(expr[i + m[0].length] ?? '')) { toks.push(Number(m[0])); i += m[0].length; continue; }
    }
    let name = '';
    while (i < expr.length && !/[\s+\-*/()]/.test(expr[i])) {
      if (expr[i] === '\\' && i + 1 < expr.length) { name += expr[i + 1]; i += 2; } else name += expr[i++];
    }
    toks.push(`@${name}`);
  }
  let p = 0;
  const peek = () => toks[p];
  const primary = (): number => {
    const t = toks[p++];
    if (t === '(') { const v = sum(); if (toks[p++] !== ')') throw new Error('missing )'); return v; }
    if (t === '-') return -primary();
    if (t === '+') return primary();
    if (typeof t === 'number') return t;
    if (typeof t === 'string' && t.startsWith('@')) return valueOf(t.slice(1));
    throw new Error('unexpected end');
  };
  const product = (): number => { let v = primary(); while (peek() === '*' || peek() === '/') { const op = toks[p++]; const r = primary(); v = op === '*' ? v * r : v / r; } return v; };
  const sum = (): number => { let v = product(); while (peek() === '+' || peek() === '-') { const op = toks[p++]; const r = product(); v = op === '+' ? v + r : v - r; } return v; };
  const v = sum();
  if (p < toks.length) throw new Error('unexpected text');
  return v;
}

/** Run the calculations in order on a map of stored values (name → text); returns the fields whose value changed. */
export function runCalculations(order: string[], scripts: Map<string, FieldScripts>, values: Map<string, string>): Map<string, string> {
  const changed = new Map<string, string>();
  // a name may be a parent ("price") standing for all its fields ("price.0", "price.1"…)
  const terminals = (name: string) => [...values.keys()].filter((k) => k === name || k.startsWith(`${name}.`));
  const num = (name: string) => {
    const keys = terminals(name);
    return keys.length ? keys.map((k) => makeNumber(values.get(k)) ?? 0) : [0];
  };
  for (const name of order) {
    const c = scripts.get(name)?.calc;
    if (!c) continue;
    let r: number;
    try {
      if ('expr' in c) r = evalExpression(c.expr, (n) => num(n).reduce((a, b) => a + b, 0));
      else {
        const all = c.fields.flatMap(num);
        r = c.op === 'SUM' ? all.reduce((a, b) => a + b, 0)
          : c.op === 'PRD' ? all.reduce((a, b) => a * b, 1)
            : c.op === 'AVG' ? all.reduce((a, b) => a + b, 0) / (all.length || 1)
              : c.op === 'MIN' ? Math.min(...all) : Math.max(...all);
      }
    } catch { continue; }
    const v = Number.isFinite(r) ? numberValue(r) : '';
    if (values.get(name) !== v) { values.set(name, v); changed.set(name, v); }
  }
  return changed;
}
