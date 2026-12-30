import { PdfToolError, userRegex } from '../util.js';

/* What to look for in a text: words, people's names, kinds of personal data. The same finders are used for the
 * text of pages and for what is written beside them (comments, form fields, bookmarks). */

export interface Range { start: number; end: number }
export type Finder = (text: string) => Range[];

/** Case-insensitive, and tolerant to Turkish dotted/dotless i. Keeps the length. */
export function fold(s: string): string {
  return s.replace(/[İIı]/g, 'i').toLowerCase();
}

/** "i" with a dot set on it: the same letter as "i" and "İ", and no single character stands for it. */
const DOTTED = /[iİıI]\u0307/g;
/**
 * Looks in a text as it is meant, not as it is stored: a file may hold "ş" as one character or as "s" and a
 * cedilla, "İ" as "I" and a dot. The finder sees whole letters (in lower case and with one kind of "i", unless
 * the case counts) and its places are put back on the text as it is.
 */
function onLetters(text: string, exact: boolean, find: Finder): Range[] {
  const same = (t: string) => (exact ? t : fold(t));
  if (!/\p{M}/u.test(text)) return find(same(text));
  let hay = '';
  const at: number[] = [];
  let last = 0;
  const put = (t: string, from: number, whole: boolean) => { for (let k = 0; k < t.length; k++) at.push(whole ? from : from + k); hay += t; };
  for (const m of text.matchAll(/\P{M}\p{M}+/gu)) {
    put(same(text.slice(last, m.index)), last, false);
    const one = m[0].normalize('NFC');
    put(same(exact ? one : one.replace(DOTTED, 'i')), m.index!, true);
    last = m.index! + m[0].length;
  }
  put(same(text.slice(last)), last, false);
  at.push(text.length);
  // a letter made of several characters is taken whole
  return find(hay).map((r) => { let e = r.end; while (e < at.length - 1 && at[e] === at[r.end - 1]) e++; return { start: at[r.start], end: at[e] }; });
}

/** For comparing words on the screen: every form of a letter alike ("ISPARTA", "ısparta", "Isparta"). */
export const foldText = (s: string): string => fold(s.normalize('NFC').replace(DOTTED, 'i'));

/** A space in a user's pattern also stands for the end of a line: a wrapped line breaks a phrase at any space. */
const looseSpaces = (re: string) => re.replace(/\\.|\[(?:\\.|[^\]\\])*\]| /g, (m) => (m === ' ' ? '\\s' : m));
/** The text is searched with every dotted and dotless i as "i" (see fold): the letters of a pattern must be the same. */
const foldPattern = (re: string) => re.replace(DOTTED, 'i').replace(/\\[pP]\{[^}]*\}|\\[^]|[A-Za-z]-[A-Za-z]|[İIı]/g, (m) => (m.length === 1 ? 'i' : m));

/** Finds a text or a pattern. builtIn: the pattern is one of UstaPDF's own, not checked for runaway repetition. */
export function textFinder(query: string, o: { regex?: boolean; caseSensitive?: boolean; wholeWord?: boolean; builtIn?: boolean } = {}): Finder {
  if (!query) throw new PdfToolError('Empty search query');
  query = query.normalize('NFC');
  const q = o.regex || o.caseSensitive ? query : fold(query.replace(DOTTED, 'i'));
  let source = o.regex ? (o.builtIn ? q : looseSpaces(o.caseSensitive ? q : foldPattern(q))) : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  if (o.wholeWord) source = `(?<![\\p{L}\\p{N}])(?:${source})(?![\\p{L}\\p{N}])`;
  const flags = o.caseSensitive ? 'gu' : 'giu';
  const re = o.regex && !o.builtIn ? userRegex(source, flags) : new RegExp(source, flags);
  return (text) => onLetters(text, !!o.caseSensitive, (hay) => [...hay.matchAll(re)].filter((m) => m[0]).map((m) => ({ start: m.index!, end: m.index! + m[0].length })));
}

/* ------------------------------------------------------------------ people's names */

/** Every letter without its accent, in lower case; one character for one, so places stay the same. */
const plain = (s: string) => [...Array(s.length).keys()].map((i) => { const c = s[i]; return /[İIı]/.test(c) ? 'i' : (c.normalize('NFD')[0] || c).toLowerCase()[0] ?? c; }).join('');

/**
 * Finds a person's name however it is written: with or without Turkish letters, in capitals, surname first
 * ("Yılmaz, Ayşe"), with up to two more names between, l e t t e r e d apart, or broken over a line.
 * Initials ("A. Yılmaz") and the surname alone can be anybody's: they are not taken.
 */
export function nameFinder(name: string): Finder {
  const parts = plain(name.normalize('NFC')).replace(/\p{M}/gu, '').split(/[^\p{L}]+/u).filter(Boolean);
  if (!parts.length || parts.join('').length < 2) throw new PdfToolError(`"${name}" is not a name to look for`);
  const M = '\\p{M}*';
  const word = (w: string) => { const c = [...w]; return c.length < 2 ? c[0] + M : `(?:${c.join(`${M}(?:[-\\u00ad]\\n?)?`)}${M}|${c.join(`${M}\\s`)}${M})`; };
  const more = '(?:\\p{L}[\\p{L}\\p{M}]*\\.?\\s{1,3}){0,2}?';
  const words = parts.map(word);
  const last = words[words.length - 1], first = words.slice(0, -1);
  const forms = words.length === 1 ? [words[0]] : [words.join(`(?:\\s{1,3}${more}|\\s?-\\s?)`), `${last}(?:\\s{0,2},\\s{0,3}|\\s{1,3})${first.join('(?:\\s{1,3}|\\s?-\\s?)')}`];
  const res = forms.map((f) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${f})(?![\\p{L}\\p{N}\\p{M}])`, 'gu'));
  const asked = new Set(parts), joined = parts.join('');
  return (text) => {
    const hay = plain(text), out: Range[] = [];
    for (const re of res) for (const m of hay.matchAll(re)) {
      const r = { start: m.index!, end: m.index! + m[0].length };
      // the words between must be names themselves: "Ayşe ile Mehmet Yılmaz" are two people
      const strange = [...text.slice(r.start, r.end).replace(/[-\u00ad]\n?/g, '').matchAll(/[\p{L}\p{M}]{2,}/gu)].some((w) => !asked.has(plain(w[0]).replace(/\p{M}/gu, '')) && !joined.includes(plain(w[0]).replace(/\p{M}/gu, '')) && !/^\p{Lu}/u.test(w[0]) && !/^\p{L}(?:\s\p{L})+$/u.test(w[0]));
      if (!strange) out.push(r);
    }
    // two spellings that share a word ("Ayşe Yılmaz, Ayşe") are taken together
    const all: Range[] = [];
    for (const r of out.sort((a, b) => a.start - b.start)) { const last = all[all.length - 1]; if (last && r.start < last.end) last.end = Math.max(last.end, r.end); else all.push(r); }
    return all;
  };
}

/* ------------------------------------------------------------------ kinds of personal data */

const digits = (s: string) => s.replace(/\D/g, '');
const luhn = (s: string) => {
  let sum = 0;
  for (let i = 0; i < s.length; i++) {
    let d = Number(s[s.length - 1 - i]);
    if (i % 2) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
};
const tckn = (s: string) => {
  if (!/^[1-9]\d{10}$/.test(s)) return false;
  const d = s.split('').map(Number);
  const d10 = ((d[0] + d[2] + d[4] + d[6] + d[8]) * 7 - (d[1] + d[3] + d[5] + d[7])) % 10;
  const d11 = d.slice(0, 10).reduce((a, b) => a + b, 0) % 10;
  return ((d10 + 10) % 10) === d[9] && d11 === d[10];
};
/** Turkish tax number: the tenth digit follows from the nine before it. */
const vkn = (s: string) => {
  if (!/^\d{10}$/.test(s) || /^(\d)\1+$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    const t = (Number(s[i]) + 9 - i) % 10;
    sum += t === 9 ? 9 : (t * 2 ** (9 - i)) % 9;
  }
  return (10 - (sum % 10)) % 10 === Number(s[9]);
};
const iban = (s: string) => {
  const t = s.replace(/\s+/g, '').toUpperCase();
  if (t.length < 15 || t.length > 34) return false;
  const r = (t.slice(4) + t.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let mod = 0;
  for (const ch of r) mod = (mod * 10 + Number(ch)) % 97;
  return mod === 1;
};

const PATTERNS: Record<string, { regex: string; validate?: (s: string) => boolean }> = {
  email: { regex: '(?<![\\p{L}\\p{N}._%+-])[\\p{L}\\p{N}._%+-]{1,64}@[\\p{L}\\p{N}.-]{1,253}\\.[a-z]{2,24}' },
  phone: { regex: '(?<!\\d)(?:\\+\\d{1,3}[ \\t.-]?)?(?:\\(?\\d{2,4}\\)?[ \\t.-]?){2,4}\\d{2,4}(?!\\d)', validate: (s) => digits(s).length >= 10 && digits(s).length <= 13 },
  tckn: { regex: '(?<!\\d)[1-9](?:[ \\t.-]?\\d){10}(?!\\d)', validate: (s) => tckn(digits(s)) },
  // one number in ten passes the check: written in other groups it is more likely a row of amounts
  taxId: { regex: '(?<!\\d)(?:\\d{10}|\\d{3} \\d{3} \\d{4}|\\d{3} \\d{3} \\d{2} \\d{2})(?!\\d)', validate: (s) => vkn(digits(s)) },
  iban: { regex: '\\b[a-z]{2}\\d{2}(?:[ \\t]?[a-z0-9]{4}){2,7}(?:[ \\t]?[a-z0-9]{1,4})?\\b', validate: iban },
  creditCard: { regex: '(?<!\\d)(?:\\d[ -]?){13,19}(?!\\d)', validate: (s) => luhn(digits(s)) },
  passport: { regex: '(?<![\\p{L}\\p{N}])[a-z]\\d{8}(?![\\p{L}\\p{N}])' },
  idSerial: { regex: '(?<![\\p{L}\\p{N}])[a-z]\\d{2}[a-z]\\d{5}(?![\\p{L}\\p{N}])' },
  ipAddress: { regex: '\\b(?:(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)\\b' },
  date: { regex: '\\b\\d{1,2}[./-]\\d{1,2}[./-](?:19|20)\\d{2}\\b' },
};

/** The kinds find_sensitive_data and redact know. */
export const KINDS = ['name', 'address', 'birthDate', 'email', 'phone', 'tckn', 'taxId', 'passport', 'idSerial', 'iban', 'creditCard', 'plate', 'ipAddress', 'date'] as const;
export type Kind = (typeof KINDS)[number];
/** Looked for when a call names none: what says who somebody is, or how to reach and pay them. */
export const DEFAULT_KINDS: Kind[] = ['name', 'address', 'birthDate', 'email', 'phone', 'tckn', 'taxId', 'passport', 'idSerial', 'iban', 'creditCard'];

/**
 * Every valid value in a text, for a pattern that has a check (checksum, digit count). A pattern alone takes as
 * much as it can, so two numbers written one after the other come out as one invalid match and neither is found.
 * Here each place a value can begin is tried with every place it can end, longest first, and the first that
 * passes the check is taken.
 */
function validMatches(hay: string, pattern: string, validate: (s: string) => boolean): Range[] {
  const whole = new RegExp(`^(?:${pattern})$`, 'iu');
  const alnum = /[\p{L}\p{N}]/u;
  const starts: number[] = [], ends: number[] = [];
  for (let i = 0; i < hay.length; i++) {
    const c = hay[i], prev = hay[i - 1] ?? ' ', next = hay[i + 1] ?? ' ';
    if ((alnum.test(c) || c === '(' || c === '+') && !alnum.test(prev)) starts.push(i);
    if ((alnum.test(c) || c === ')') && !alnum.test(next)) ends.push(i + 1);
  }
  const out: Range[] = [];
  let from = 0, lo = 0;
  for (const s of starts) {
    if (s < from) continue;
    while (lo < ends.length && ends[lo] <= s) lo++;
    let hi = lo;
    while (hi < ends.length && ends[hi] - s <= 64 && !hay.slice(s, ends[hi]).includes('\n')) hi++;
    for (let k = hi - 1; k >= lo; k--) {
      const t = hay.slice(s, ends[k]);
      if (whole.test(t) && validate(t)) { out.push({ start: s, end: ends[k] }); from = ends[k]; break; }
    }
  }
  return out;
}

/* Names and addresses have no form of their own: they are taken where a label announces them ("Adı Soyadı: …",
 * or the label on one line and the value under it, as on identity cards). Labels are compared without accents. */
const WHOSE = 'musteri|hasta|ogrenci|veli|calisan|personel|yetkili|vekil|alici|gonderen|basvuran|sigortali|uye|anne|ana|baba|es|cocuk|kizlik';
/** "Adı:" alone names a person only where no other word stands before it ("Ürün Adı", "Company name" do not). */
const ALONE = '(?<!\\p{L}[ \\t])';
const NAME_LABELS = `(?:(?:${WHOSE})(?:nin)?\\s+)?(?:adi\\s*(?:ve|,|-|/|&)?\\s*soyadi|ad\\s*(?:ve|,|-|/|&)?\\s*soyad|soyadi|isim\\s*(?:ve\\s*)?soyisim|soyisim|adi\\s*/\\s*unvani)|(?:(?:${WHOSE})\\s+|${ALONE})(?:adi|isim)|(?:(?:full|first|last|given|family|middle|mother'?s|father'?s|maiden|patient|customer) |${ALONE})names?(?:\\(s\\))?|surname`;
const ADDRESS_LABELS = '(?:(?:ev|is|ikamet|ikametgah|yerlesim yeri|tebligat|teslimat|fatura|acik|home|work|postal|mailing|billing|delivery) )?(?:adresi?|address)|ikametgahi?';
const BIRTH_LABELS = 'dogum\\s+(?:tarihi|gunu|yeri\\s+ve\\s+tarihi)|d\\.\\s?tarihi|date\\s+of\\s+birth|birth\\s?date|dob';
/** Words other labels begin with: a value ends before them. */
const NEXT_LABEL = /(?:^|\s)(?:t\.?\s?c\.?(?=\s|$)|tckn|kimlik|vergi|vkn|pasaport|seri|dogum|cinsiyet|uyruk|uyrugu|medeni|anne|ana|baba|telefon|tel|gsm|cep|faks|fax|e-?\s?posta|e-?mail|iban|adresi?|plaka|tarih|tarihi|meslek|gorevi|unvan|imza|no|date|phone|address|nationality|sex|gender|passport|identity|signature|place|birth|adi|soyadi|surname|name)(?=[\s.:/]|$)/u;

const labelled = (labels: string, value: (text: string, hay: string, from: number, nextLine: boolean) => Range | undefined): Finder => {
  // "label:", "label / label in English:", or the label alone at the end of its line
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${labels})(?:[ \\t]*[/(][ \\t]*[a-z' ()]{2,30}?)?[ \\t]*(?:[:：][ \\t]*(\\n)?|(\\n))`, 'gu');
  return (whole) => onLetters(whole, true, (text) => {
    const hay = plain(text), out: Range[] = [];
    for (const m of hay.matchAll(re)) {
      const r = value(text, hay, m.index! + m[0].length, !!(m[1] ?? m[2]));
      if (r && r.end > r.start && !out.some((x) => x.start < r.end && r.start < x.end)) out.push(r);
    }
    return out;
  });
};
const lineEnd = (s: string, from: number) => { const e = s.indexOf('\n', from); return e < 0 ? s.length : e; };
const cutAtLabel = (hay: string, from: number, to: number, own?: RegExp) => {
  for (let at = from; at < to;) {
    const m = NEXT_LABEL.exec(hay.slice(at, to));
    if (!m) return to;
    if (!own?.test(m[0].trim())) return at + m.index;
    at += m.index + m[0].length;
  }
  return to;
};
/** "No: 5" is a part of an address. */
const IN_ADDRESS = /^no$/;
const trimmed = (text: string, start: number, end: number): Range => { while (end > start && /[\s,;:.]/.test(text[end - 1])) end--; while (start < end && /\s/.test(text[start])) start++; return { start, end }; };

const labelledName = labelled(NAME_LABELS, (text, hay, from, below) => {
  const to = cutAtLabel(hay, from, lineEnd(hay, from));
  // up to five words that begin with a capital (or are all capitals), nothing with digits
  const m = /^\s*(?:(?:\p{Lu}[\p{L}\p{M}'’.-]*)(?:[ \t]+|$)){1,5}/u.exec(text.slice(from, to));
  if (!m) return undefined;
  // under a label only a line that is the name and nothing else: a heading above a paragraph is no label
  if (below && text.slice(from + m[0].length, lineEnd(text, from)).trim()) return undefined;
  return trimmed(text, from, from + m[0].length);
});
const labelledAddress = labelled(ADDRESS_LABELS, (text, hay, from, below) => {
  const isAddress = (s: string) => /\b(?:mah|mahallesi|sok|sokak|sokagi|sk|cad|cadde|caddesi|cd|blv|bulvar\p{L}*|apt|daire|kat|site\p{L}*|street|st|avenue|ave|road|rd|no)\b|\/|\d{5}/u.test(s);
  let end = cutAtLabel(hay, from, lineEnd(hay, from), IN_ADDRESS);
  // an address goes on in the next lines while they look like one
  for (let k = 0; k < 3 && hay[end] === '\n'; k++) {
    const e = lineEnd(hay, end + 1), next = hay.slice(end + 1, e);
    const cut = cutAtLabel(hay, end + 1, e, IN_ADDRESS);
    if (!isAddress(next) || /[:：]/.test(hay.slice(end + 1, cut).replace(/\b(?:no|d|k|kat|daire|apt|blok)\s*[:：]/g, '')) || cut === end + 1) break;
    end = cut;
  }
  const r = trimmed(text, from, end);
  return (below && !isAddress(hay.slice(r.start, r.end))) || r.end - r.start < 5 ? undefined : r;
});
const labelledBirth = labelled(BIRTH_LABELS, (text, _hay, from) => {
  const m = /^\s*(?:[\p{L}/ ]{2,30}?[ ,/-]+)?(\d{1,2}[ ./-]+(?:\d{1,2}|\p{L}{3,9})[ ./-]+\d{4}|\d{4}[./-]\d{1,2}[./-]\d{1,2})/u.exec(text.slice(from, from + 60));
  return m ? { start: from + m[0].length - m[1].length, end: from + m[0].length } : undefined;
});
/** Turkish licence plates, in capitals as they are written: "34 ABC 123". */
const plate: Finder = (text) => [...text.matchAll(/(?<![\p{L}\p{N}])(?:0[1-9]|[1-7]\d|8[01]) ?(?:[A-PR-VYZ] ?\d{4,5}|[A-PR-VYZ]{2} ?\d{3,4}|[A-PR-VYZ]{3} ?\d{2,3})(?![\p{L}\p{N}])/gu)].map((m) => ({ start: m.index!, end: m.index! + m[0].length }));

/** A number written in groups ("100 000 001 46") can break over a line between them. */
const joinGroups = (text: string) => text.replace(/(?<=\d[ \t.-]\d{2,4}|\(\d{2,4}\)|\+\d{1,3})\n(?=\(?\d{2,4}(?!\d))|(?<=(?<!\d)\d{2,4})\n(?=\d{2,4}[ \t.-]\d)/g, ' ');

/** Finds one kind of personal data. */
export function kindFinder(kind: string): Finder {
  if (kind === 'tckn' || kind === 'creditCard') { const { regex, validate } = PATTERNS[kind]; return (text) => validMatches(joinGroups(text), regex, validate!); }
  if (kind === 'phone') {
    const { regex, validate } = PATTERNS.phone;
    // over a line only what begins as a phone number: rows of a table are numbers under numbers too
    return (text) => {
      const whole = joinGroups(text);
      const here = validMatches(text, regex, validate!);
      return whole === text ? here : [...here, ...validMatches(whole, regex, (s) => validate!(s) && /^[0+(]/.test(s)).filter((r) => text.slice(r.start, r.end).includes('\n'))];
    };
  }
  if (kind === 'name') return labelledName;
  if (kind === 'address') return labelledAddress;
  if (kind === 'birthDate') return labelledBirth;
  if (kind === 'plate') return plate;
  const p = Object.hasOwn(PATTERNS, kind) ? PATTERNS[kind] : undefined;
  if (!p) throw new PdfToolError(`Unknown kind "${kind}". Known: ${KINDS.join(', ')}`);
  const v = p.validate;
  // an IBAN is often broken over a line; its letters and its check keep other numbers out
  return v ? (text) => validMatches(kind === 'iban' ? fold(text).replace(/\n/g, ' ') : fold(text), p.regex, v) : textFinder(p.regex, { regex: true, builtIn: true });
}

/**
 * All the asked kinds in one text. A hit inside a longer one of another kind is the same place (a phone number
 * inside an IBAN), and digits that are an identity or tax number are not a phone number as well.
 */
export function findKinds(text: string, kinds: readonly string[]): (Range & { kind: string })[] {
  // what looks like a phone number may be a part of these, also when they are not asked for
  const all = kinds.includes('phone') ? [...new Set([...kinds, 'iban', 'creditCard'])] : [...kinds];
  const hits = all.flatMap((kind) => kindFinder(kind)(text).map((r) => ({ ...r, kind })));
  return hits
    .filter((h) => !hits.some((o) => o !== h && o.start <= h.start && o.end >= h.end && (o.end - o.start > h.end - h.start || (h.kind === 'phone' && o.kind !== 'phone') || (h.kind === 'date' && o.kind === 'birthDate') || (h.kind === 'creditCard' && o.kind === 'iban'))))
    .filter((h) => kinds.includes(h.kind));
}
