/*
 * Suggest a file name from the document itself (#21): document type and date found on the first
 * page, the title in the metadata, or the largest heading, e.g. "2026-12-19 Kira Sözleşmesi.pdf".
 * Works without the AI; an agent can still pick another name with rename_document.
 */
import type { Engine, TextItem } from '../engine.js';
import { load, loadToRead } from './common.js';

/** Document types, strongest phrases first; Turkish and English. */
const TYPES: { name: [string, string]; re: RegExp }[] = [
  { name: ['Kira Sözleşmesi', 'Lease Agreement'], re: /kira\s+sözleşmesi|kira\s+kontratı|lease\s+agreement|tenancy\s+agreement/i },
  { name: ['İş Sözleşmesi', 'Employment Contract'], re: /iş\s+sözleşmesi|hizmet\s+sözleşmesi|employment\s+(contract|agreement)/i },
  { name: ['Gizlilik Sözleşmesi', 'NDA'], re: /gizlilik\s+sözleşmesi|non-?disclosure\s+agreement|\bNDA\b/i },
  { name: ['e-Fatura', 'e-Invoice'], re: /e-?fatura|e-?arşiv\s+fatura/i },
  { name: ['Fatura', 'Invoice'], re: /\bfatura\b|\binvoice\b/i },
  { name: ['İrsaliye', 'Delivery Note'], re: /irsaliye|delivery\s+note|packing\s+slip/i },
  { name: ['Proforma', 'Proforma Invoice'], re: /proforma/i },
  { name: ['Teklif', 'Quotation'], re: /\bteklif\b|fiyat\s+teklifi|\bquotation\b|\bquote\b/i },
  { name: ['Sipariş', 'Purchase Order'], re: /sipariş\s+formu|satın\s+alma\s+siparişi|purchase\s+order/i },
  { name: ['Dekont', 'Bank Receipt'], re: /\bdekont\b|transfer\s+receipt/i },
  { name: ['Hesap Özeti', 'Bank Statement'], re: /hesap\s+özeti|hesap\s+ekstresi|kredi\s+kartı\s+ekstresi|bank\s+statement|account\s+statement/i },
  { name: ['Makbuz', 'Receipt'], re: /\bmakbuz\b|\breceipt\b/i },
  { name: ['Bordro', 'Payslip'], re: /\bbordro\b|maaş\s+pusulası|payslip|pay\s+stub/i },
  { name: ['Poliçe', 'Insurance Policy'], re: /\bpoliçe\b|insurance\s+policy/i },
  { name: ['Vekaletname', 'Power of Attorney'], re: /vekaletname|power\s+of\s+attorney/i },
  { name: ['Dilekçe', 'Petition'], re: /\bdilekçe\b|\bpetition\b/i },
  { name: ['Tutanak', 'Minutes'], re: /\btutanak\b|meeting\s+minutes/i },
  { name: ['Özgeçmiş', 'CV'], re: /özgeçmiş|curriculum\s+vitae|\brésumé\b|\bresume\b/i },
  { name: ['Sertifika', 'Certificate'], re: /\bsertifika\b|\bcertificate\b/i },
  { name: ['Rapor', 'Report'], re: /\brapor\b|\breport\b/i },
  { name: ['Sözleşme', 'Agreement'], re: /sözleşme|\bcontract\b|\bagreement\b/i },
];

const MONTHS: Record<string, number> = {
  ocak: 1, şubat: 2, subat: 2, mart: 3, nisan: 4, mayıs: 5, mayis: 5, haziran: 6, temmuz: 7, ağustos: 8, agustos: 8, eylül: 9, eylul: 9, ekim: 10, kasım: 11, kasim: 11, aralık: 12, aralik: 12,
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

const pad = (n: number) => String(n).padStart(2, '0');
const valid = (y: number, m: number, d: number) => y >= 1900 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31;

/** Dates in a text, with their position; labelled ones ("Tarih:", "Date:") first. */
export function findDates(text: string): { iso: string; index: number; labelled: boolean }[] {
  const out: { iso: string; index: number; labelled: boolean }[] = [];
  const push = (y: number, m: number, d: number, index: number) => {
    if (!valid(y, m, d)) return;
    const before = text.slice(Math.max(0, index - 30), index).toLowerCase();
    out.push({ iso: `${y}-${pad(m)}-${pad(d)}`, index, labelled: /(tarih|tarihi|date|dated|düzenleme|issue)\s*[:.]?\s*$/.test(before) });
  };
  for (const m of text.matchAll(/\b(\d{1,2})[./-](\d{1,2})[./-](\d{4})\b/g)) push(+m[3], +m[2], +m[1], m.index!); // 19.12.2026 (day first, as in Turkey and Europe)
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) push(+m[1], +m[2], +m[3], m.index!);
  for (const m of text.matchAll(/\b(\d{1,2})\s+([A-Za-zÇĞİÖŞÜçğıöşü]+)\s+(\d{4})\b/g)) { const mo = MONTHS[m[2].toLocaleLowerCase('tr')]; if (mo) push(+m[3], mo, +m[1], m.index!); }
  for (const m of text.matchAll(/\b([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})\b/g)) { const mo = MONTHS[m[1].toLowerCase()]; if (mo) push(+m[3], mo, +m[2], m.index!); }
  return out.sort((a, b) => Number(b.labelled) - Number(a.labelled) || a.index - b.index);
}

/** Characters Windows, macOS and Linux all accept; Turkish letters are kept. */
export function safeFileName(s: string, ascii = false): string {
  let r = s.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
  if (ascii) r = r.replace(/[çÇğĞıİöÖşŞüÜ]/g, (c) => ({ ç: 'c', Ç: 'C', ğ: 'g', Ğ: 'G', ı: 'i', İ: 'I', ö: 'o', Ö: 'O', ş: 's', Ş: 'S', ü: 'u', Ü: 'U' } as Record<string, string>)[c]).normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(r)) r = `_${r}`;
  return r.slice(0, 90).trim();
}

/** Title-case a heading written in capitals ("KİRA SÖZLEŞMESİ" → "Kira Sözleşmesi"). */
function tidy(s: string): string {
  const t = s.replace(/\s+/g, ' ').trim();
  if (t === t.toLocaleUpperCase('tr') && /[A-ZÇĞİÖŞÜ]{3}/.test(t)) return t.toLocaleLowerCase('tr').replace(/(^|\s)(\S)/g, (_, a, b) => a + b.toLocaleUpperCase('tr'));
  return t;
}

/** The largest text near the top of the page, as one line. */
function heading(items: TextItem[], pageHeight: number): string | undefined {
  const top = items.filter((i) => i.str.trim() && i.y < pageHeight * 0.45);
  if (!top.length) return undefined;
  const sizes = top.map((i) => i.fontSize).sort((a, b) => a - b);
  const body = sizes[Math.floor(sizes.length / 2)];
  const max = sizes[sizes.length - 1];
  if (max < body * 1.2 && top.length > 3) return undefined; // no heading stands out
  const big = top.filter((i) => i.fontSize >= max * 0.92).sort((a, b) => a.y - b.y || a.x - b.x);
  const firstLine = big.filter((i) => Math.abs(i.y - big[0].y) < max * 0.6);
  const text = firstLine.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim();
  return text.length >= 3 && text.length <= 80 ? text : undefined;
}

export interface NameSuggestion { name: string; type?: string; date?: string; title?: string; source: string }

export async function suggestFileName(engine: Engine | undefined, bytes: Uint8Array, o: { lang?: 'tr' | 'en'; ascii?: boolean } = {}): Promise<NameSuggestion[]> {
  const doc = await loadToRead(bytes).catch(() => undefined);
  let metaTitle = '';
  let created: Date | undefined;
  try { metaTitle = doc?.getTitle() ?? ''; created = doc?.getCreationDate(); } catch { /* unreadable metadata */ }
  // "Microsoft Word - teklif.docx", "Untitled", file names: not real titles
  metaTitle = metaTitle.replace(/^microsoft\s+\w+\s+-\s+/i, '').replace(/\.(docx?|xlsx?|pptx?|odt|pdf|txt|rtf)$/i, '').trim();
  if (/^(untitled|adsız|başlıksız|document\d*|belge\d*|new|scan\w*|img[_-]?\d+)$/i.test(metaTitle) || /^[\w-]+$/.test(metaTitle) && /\d{4,}|_/.test(metaTitle)) metaTitle = '';
  let text = '', head: string | undefined;
  if (engine) {
    const pt = await engine.pageText(bytes, 1).catch(() => undefined);
    if (pt) { text = pt.text; head = heading(pt.items, pt.height); }
  }
  const sample = text.slice(0, 4000);
  // /i does not match İ with i: compare in Turkish lower case
  const low = sample.toLocaleLowerCase('tr'), headLow = (head ?? '').toLocaleLowerCase('tr');
  const li = o.lang === 'en' ? 1 : 0;
  // the heading decides; otherwise the type named earliest on the page (a contract may mention invoices later)
  const firstAt = (t: (typeof TYPES)[number]) => { const m = t.re.exec(low); return m ? m.index : Infinity; };
  const type = TYPES.find((t) => t.re.test(headLow)) ?? [...TYPES].sort((a, b) => firstAt(a) - firstAt(b)).find((t) => firstAt(t) < Infinity);
  const dates = findDates(sample);
  const date = dates[0]?.iso;
  const out: NameSuggestion[] = [];
  const add = (parts: (string | undefined)[], source: string, extra: Partial<NameSuggestion>) => {
    const name = safeFileName(parts.filter(Boolean).join(' '), o.ascii);
    if (name && !out.some((s) => s.name === `${name}.pdf`)) out.push({ name: `${name}.pdf`, source, ...extra });
  };
  const title = metaTitle || (head ? tidy(head) : undefined);
  if (type) add([date, type.name[li]], date ? 'document type and date on page 1' : 'document type on page 1', { type: type.name[li], date });
  if (title) add([date, title], metaTitle ? 'title in the metadata' : 'largest heading on page 1', { title, date });
  if (!out.length && created && !Number.isNaN(created.getTime())) add([`${created.getFullYear()}-${pad(created.getMonth() + 1)}-${pad(created.getDate())}`, li ? 'Document' : 'Belge'], 'creation date in the metadata', { date: created.toISOString().slice(0, 10) });
  return out;
}
