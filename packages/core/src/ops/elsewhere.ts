import { PDFArray, PDFButton, PDFDict, PDFDropdown, PDFHexString, PDFInvalidObject, PDFName, PDFNull, PDFNumber, PDFOptionList, PDFRawStream, PDFRef, PDFStream, PDFString, PDFTextField, decodePDFRawStream, type PDFDocument, type PDFPage } from '@cantoo/pdf-lib';
import { pageFrame, parsePages, uniqueSorted } from '../util.js';
import { collectGarbage, load, loadToRead, save, rawOf } from './common.js';
import { IDENTITY, apply, mul, num, parseContent, type Matrix, type Operation } from './contentstream.js';
import type { Range } from './finders.js';
import { pageContent, pageGlyphs } from './glyphs.js';

/* What a document says beside the text of its pages: comments, form fields, bookmarks, link targets, names of
 * attached files. A search through the pages does not see them, so what is redacted there would stay here. */

const N = PDFName.of;
const text = (v: unknown) => { if (!(v instanceof PDFString || v instanceof PDFHexString)) return undefined; try { return v.decodeText(); } catch { return v.asString(); } };

/** where: comment, field, bookmark, link, field name, field option, layer, page label, link target, script, alternate text, damaged object, other */
export interface Elsewhere { where: string; page?: number; text: string }
export interface ElsewhereResult { found: Elsewhere[]; /** attached files whose name matches: they stay, their content is not searched */ files: string[]; attachments: number }

/** Black out the ranges of a text. */
const mask = (s: string, rs: Range[], sign = '█') => { let out = '', at = 0; for (const r of [...rs].sort((a, b) => a.start - b.start)) { if (r.end <= at) continue; const from = Math.max(at, r.start); out += s.slice(at, from) + sign.repeat(Math.min(12, r.end - from)); at = r.end; } return out + s.slice(at); };
const readable = (url: string) => { let s = url; try { s = decodeURIComponent(url); } catch { /* as written */ } return s; };

function walk(doc: PDFDocument, find: (s: string) => Range[], pages: string | undefined, change: boolean): ElsewhereResult {
  const found: Elsewhere[] = [];
  const idx = uniqueSorted(parsePages(pages, doc.getPageCount()));
  /** strings that are reported already: the sweep at the end is for the others */
  const known = new Set<unknown>();
  const know = (d: unknown, ...keys: string[]) => { if (d instanceof PDFDict) for (const k of keys) known.add(d.lookup(N(k))); };
  const maskIn = (d: PDFDict, key: string): string | undefined => {
    const s = text(d.lookup(N(key)));
    const rs = s ? find(s) : [];
    if (!rs.length) return undefined;
    know(d, key);
    if (change) d.set(N(key), PDFHexString.fromText(mask(s!, rs)));
    return s;
  };
  for (const i of idx) {
    const list = doc.getPage(i).node.Annots();
    if (!list) continue;
    for (let k = list.size() - 1; k >= 0; k--) {
      const d = list.lookup(k);
      if (!(d instanceof PDFDict)) continue;
      const type = d.lookup(N('Subtype'));
      if (type === N('Widget')) continue; // with the fields, below
      if (type === N('Link')) {
        const a = d.lookup(N('A'));
        const uri = a instanceof PDFDict ? text(a.lookup(N('URI'))) : undefined;
        // an address writes a name with other signs between its words
        if (uri && (find(readable(uri)).length || find(readable(uri).replace(/[-_+.]/g, ' ')).length)) { found.push({ where: 'link', page: i + 1, text: uri }); know(a, 'URI'); know(d, 'Contents'); if (change) list.remove(k); }
        continue;
      }
      const hits = ['Contents', 'Subj', 'T'].map((key) => maskIn(d, key)).filter((s): s is string => s !== undefined);
      if (!hits.length) continue;
      found.push({ where: 'comment', page: i + 1, text: hits[0] });
      know(d, 'RC');
      if (!change) continue;
      d.delete(N('RC')); // the same words again, with formatting
      // a text box or stamp shows its words on the page: its picture would keep them
      if (type !== N('Popup') && d.has(N('AP')) && (type === N('FreeText') || type === N('Stamp'))) list.remove(k);
    }
  }
  try {
    const pageOf = new Map(doc.getPages().map((p, i) => [p.ref.toString(), i]));
    const on = new Set(idx);
    let cleared = false;
    if (doc.catalog.has(N('AcroForm'))) for (const f of doc.getForm().getFields()) {
      const at = f.acroField.getWidgets().map((w) => pageOf.get(String(w.P() ?? '')));
      if (pages && at.every((p) => p !== undefined && !on.has(p))) continue;
      let value = '';
      try { value = f instanceof PDFTextField ? f.getText() ?? '' : f instanceof PDFDropdown || f instanceof PDFOptionList ? f.getSelected().join('\n') : ''; } catch { value = text(f.acroField.dict.lookup(N('V'))) ?? ''; }
      const old = text(f.acroField.dict.lookup(N('DV'))) ?? '';
      if ((value && find(value).length) || (old && find(old).length)) {
        const p = at.find((x) => x !== undefined);
        know(f.acroField.dict, 'V', 'DV', 'RV');
        found.push({ where: 'field', ...(p !== undefined ? { page: p + 1 } : {}), text: `${f.getName()} = ${value || old}` });
        if (change) {
          if (f instanceof PDFTextField) f.setText(''); else if (f instanceof PDFDropdown || f instanceof PDFOptionList) f.clear();
          for (const key of ['DV', 'RV']) f.acroField.dict.delete(N(key));
          cleared = true;
        }
      }
      const tip = maskIn(f.acroField.dict, 'TU');
      if (tip) found.push({ where: 'field', text: `${f.getName()}: ${tip}` });
    }
    // the same form once more as XML: it would keep the values
    if (cleared) { const form = doc.catalog.lookup(N('AcroForm')); if (form instanceof PDFDict) form.delete(N('XFA')); }
  } catch { /* a broken form has no fields that can be read */ }
  if (!pages) {
    const seen = new Set<PDFDict>();
    const down = (d: unknown, depth: number) => {
      while (d instanceof PDFDict && !seen.has(d) && depth < 64) {
        seen.add(d);
        const s = maskIn(d, 'Title');
        if (s) found.push({ where: 'bookmark', text: s });
        down(d.lookup(N('First')), depth + 1);
        d = d.lookup(N('Next'));
      }
    };
    const root = doc.catalog.lookup(N('Outlines'));
    if (root instanceof PDFDict) down(root.lookup(N('First')), 0);
    sweep(doc, find, known, found, change);
  }
  return { found, files: [], attachments: 0 };
}

/** What a stream unpacks to, or nothing past a size no honest file has: a small file can hold hundreds of megabytes of blanks. */
const MOST = 16 * 1024 * 1024;
/** One letter per byte, whatever the byte. */
function latin1(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192));
  return s;
}
function unpack(s: PDFRawStream): Uint8Array | undefined {
  const b = decodePDFRawStream(s).getBytes(MOST + 1) as Uint8Array;
  return b.length > MOST ? undefined : b;
}

/** Not words for a reader (times, marks, looks), or looked after elsewhere (attached files, what is drawn, metadata). */
const NOT_WORDS = new Set(['P', 'Pg', 'Resources', 'AP', 'Metadata', 'Thumb', 'PieceInfo', 'EmbeddedFiles', 'EF', 'AF', 'ID', 'M', 'CreationDate', 'ModDate', 'LastModified', 'NM', 'DA', 'DR', 'DS', 'Lang', 'Perms', 'DSS', 'XFA', 'OutputIntents', 'Version']);
const PLACES: Record<string, string> = { OCProperties: 'layer', PageLabels: 'page label', Dests: 'link target', JavaScript: 'script', JS: 'script', StructTreeRoot: 'alternate text', Opt: 'field option', MK: 'field', Outlines: 'bookmark', AcroForm: 'field' };

/**
 * Every other text a file can hold: names of fields, layers and link targets, choices of a list, labels of pages,
 * scripts, what a screen reader says. All that hangs on the document is walked, so a place nobody thought of
 * is found as well. A name that others refer to is changed the same way everywhere.
 */
function sweep(doc: PDFDocument, find: (s: string) => Range[], known: Set<unknown>, found: Elsewhere[], change: boolean) {
  const look = (v: unknown) => (v instanceof PDFRef ? doc.context.lookup(v) : v);
  const ranges = (s: string) => { const r = find(s); return r.length || s.length > 200 || !/[-_.+]/.test(s) ? r : find(s.replace(/[-_.+]/g, ' ')); };
  const renamed = new Map<string, string>(), taken = new Set<string>();
  /** the new name for something others refer to; two of them must not fall together */
  const rename = (s: string, rs: Range[]) => {
    let to = renamed.get(s);
    if (to === undefined) { const base = mask(s, rs, '*'); to = base; for (let n = 2; taken.has(to); n++) to = `${base} ${n}`; taken.add(to); renamed.set(s, to); }
    return to;
  };
  const said = new Set<string>();
  const report = (where: string, s: string) => { if (!said.has(`${where}\0${s}`)) { said.add(`${where}\0${s}`); found.push({ where, text: s }); } };
  const redraw = new Set<PDFDict>();
  let form = false;
  const seen = new Set<unknown>();
  const todo: { v: unknown; key: string; place: string; put: (x: PDFHexString | PDFName | PDFRef | typeof PDFNull) => void; field?: PDFDict }[] = [{ v: doc.catalog, key: '', place: 'other', put: () => {} }];
  while (todo.length) {
    const { v: raw, key, place, put, field } = todo.pop()!;
    const v = look(raw);
    if (v instanceof PDFString || v instanceof PDFHexString) {
      const s = known.has(v) ? undefined : text(v);
      const rs = s ? ranges(s) : [];
      if (!s || !rs.length) continue;
      const isName = key === 'T' && place === 'field', isDest = key === 'Dest' || key === 'D' || place === 'link target';
      report(isName ? 'field name' : isDest ? 'link target' : place, s);
      if (place.startsWith('field')) form = true;
      if (field && !isName) redraw.add(field);
      if (change) put(PDFHexString.fromText(isName || isDest ? rename(s, rs) : mask(s, rs, '*')));
      continue;
    }
    if (v instanceof PDFName) {
      if (key !== 'Dest' && key !== 'D') continue;
      const s = v.decodeText(), rs = ranges(s);
      if (rs.length) { report('link target', s); if (change) put(N(rename(s, rs))); }
      continue;
    }
    if (v instanceof PDFInvalidObject) {
      // damaged, so no reader can use it, yet its words can still be read in the file
      if (seen.has(v)) continue;
      seen.add(v);
      const s = [...rawOf(v).slice(0, MOST).matchAll(/<([0-9A-Fa-f\s]{4,})>|\(((?:[^()\\]|\\[^])*)\)/g)].map((m) => { try { return (m[1] ? PDFHexString.of(m[1].replace(/\s/g, '')) : PDFString.of(m[2])).decodeText(); } catch { return ''; } }).find((x) => ranges(x).length);
      if (s) { report('damaged object', s); if (change) put(PDFNull); }
      continue;
    }
    if (v instanceof PDFStream) {
      if (key !== 'JS' || seen.has(v)) continue;
      seen.add(v);
      let s = '';
      try {
        const b = v instanceof PDFRawStream ? unpack(v) : new Uint8Array();
        // too large to look through: said so, and taken out rather than kept unread
        if (!b) { report('script', '(too large to be searched)'); if (change) put(PDFHexString.fromText('')); continue; }
        s = scriptText(b);
      } catch { /* cannot be read */ }
      const rs = s ? find(s) : [];
      if (rs.length) { report('script', s); if (change) put(doc.context.register(doc.context.flateStream(mask(s, rs, '*')))); }
      continue;
    }
    if (v instanceof PDFArray) {
      if (seen.has(v)) continue;
      seen.add(v);
      v.asArray().forEach((x, i) => todo.push({ v: x, key: key === 'Names' || key === 'Limits' ? '' : key, place, field, put: (n) => v.set(i, n) }));
      continue;
    }
    if (!(v instanceof PDFDict) || seen.has(v)) continue;
    seen.add(v);
    if (v.has(N('EF')) || v.has(N('ByteRange')) || v.lookup(N('Type')) === N('Font')) continue;
    // a comment's own words are its page's business; a form field's are the form's
    const widget = v.lookup(N('Subtype')) === N('Widget') || v.has(N('FT'));
    for (const [k, x] of v.entries()) {
      const kn = k.decodeText();
      // (P is the page of a comment, and the words before a page's number)
      if (NOT_WORDS.has(kn) && !(kn === 'P' && place === 'page label')) continue;
      todo.push({ v: x, key: kn, place: PLACES[kn] ?? (widget ? 'field' : place), field: widget ? v : field, put: (n) => v.set(k, n) });
    }
  }
  // link targets of the old kind are the keys of a dictionary
  const old = look(doc.catalog.get(N('Dests')));
  if (old instanceof PDFDict) for (const [k, x] of old.entries()) {
    const s = k.decodeText(), rs = ranges(s);
    if (!rs.length) continue;
    report('link target', s);
    if (change) { old.delete(k); old.set(N(rename(s, rs)), x); }
  }
  if (!change) return;
  if (form) { const f = look(doc.catalog.get(N('AcroForm'))); if (f instanceof PDFDict) f.delete(N('XFA')); }
  // readers look names up by halving: the lists have to be in order again
  const names = renamed.size ? look(doc.catalog.get(N('Names'))) : undefined;
  if (names instanceof PDFDict) for (const kind of ['Dests', 'JavaScript']) {
    const pairs: [string, any, any][] = [], been = new Set<unknown>();
    const collect = (n: unknown) => {
      const d = look(n);
      if (!(d instanceof PDFDict) || been.has(d)) return;
      been.add(d);
      const a = d.lookup(N('Names')), kids = d.lookup(N('Kids'));
      if (a instanceof PDFArray) for (let i = 0; i + 1 < a.size(); i += 2) { const key = a.lookup(i); if (key instanceof PDFString || key instanceof PDFHexString) pairs.push([latin1(key.asBytes()), a.get(i), a.get(i + 1)]); }
      if (kids instanceof PDFArray) kids.asArray().forEach(collect);
    };
    if (!names.has(N(kind))) continue;
    collect(names.get(N(kind)));
    pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    names.set(N(kind), doc.context.obj({ Names: pairs.flatMap(([, k, x]) => [k, x]) }));
  }
  // buttons and lists show their words on the page: drawn anew, or left to the reader to draw
  if (redraw.size) try {
    const f = doc.getForm();
    for (const x of f.getFields()) {
      const ws = x.acroField.getWidgets().map((w) => w.dict);
      if (!redraw.has(x.acroField.dict) && !ws.some((w) => redraw.has(w))) continue;
      try { if (x instanceof PDFButton || x instanceof PDFOptionList || x instanceof PDFDropdown) x.updateAppearances(f.getDefaultFont()); } catch { for (const w of ws) w.delete(N('AP')); f.acroForm.dict.set(N('NeedAppearances'), doc.context.obj(true)); }
    }
  } catch { /* a broken form */ }
}
/** Bytes of a script as text: UTF-16 with its mark, else one byte per letter. */
function scriptText(b: Uint8Array): string {
  return b[0] === 0xfe && b[1] === 0xff ? new TextDecoder('utf-16be').decode(b.subarray(2)) : latin1(b);
}

/** Where the text or the data is found beside the pages. */
export async function findElsewhere(bytes: Uint8Array, find: (s: string) => Range[], pages?: string, attached: string[] = []): Promise<ElsewhereResult> {
  const r = walk(await loadToRead(bytes), find, pages, false);
  return { ...r, files: attached.filter((n) => find(n).length || find(n.replace(/[-_.]/g, ' ')).length), attachments: attached.length };
}

/** Take it out there: words of comments and bookmarks are blacked out, form fields emptied, links removed. */
export async function clearElsewhere(bytes: Uint8Array, find: (s: string) => Range[], pages?: string): Promise<Uint8Array> {
  const doc = await load(bytes);
  if (!walk(doc, find, pages, true).found.length) return bytes;
  collectGarbage(doc);
  return save(doc);
}

/* ------------------------------------------------------------------ pages a search cannot see */

const DRAWS = /(?:^|\s)(?:Do|sh|BI|f\*?|F|S|s|B\*?|b\*?|Tj|TJ|'|")(?=\s|$)/;

export interface Unseen { /** something is drawn there, but no text can be read: a scan or picture */ scans: number[]; /** text lies outside the visible part */ cropped: number[]; /** pictures large enough to hold writing (a copy of an identity card), on pages that also have text */ pictures: PictureBox[] }
export interface PictureBox { page: number; x: number; y: number; width: number; height: number }

export const nothingUnseen = (): Unseen => ({ scans: [], cropped: [], pictures: [] });

/** Letters outside the visible part of a cropped page: no reader shows them, and they are still in the file. */
function textOutside(doc: PDFDocument, page: PDFPage): boolean {
  const c = page.getCropBox(), m = page.getMediaBox();
  if (c.x <= m.x + 0.5 && c.y <= m.y + 0.5 && c.x + c.width >= m.x + m.width - 0.5 && c.y + c.height >= m.y + m.height - 0.5) return false;
  const f = pageFrame(page);
  try {
    const pg = pageGlyphs(doc, page);
    return pg.glyphs.some((g) => { const x = g.upright ? (g.x0 + g.x1) / 2 : g.ox, y = g.upright ? g.baseline : g.oy; return (x < -0.5 || x > f.width + 0.5 || y < -0.5 || y > f.height + 0.5) && /\S/.test(pg.shows.get(g.op)?.font.unicode?.(g.code) ?? 'x'); });
  } catch { return true; }
}

/** Pictures that may hold writing nobody has read. One with a text layer on it, or a ground under the text, is not. */
function picturesOn(doc: PDFDocument, page: PDFPage, pageNo: number): PictureBox[] {
  const f = pageFrame(page), sheet = f.width * f.height;
  const found: PictureBox[] = [];
  // forms can call forms: a small file could keep this busy for ever
  let steps = 300000;
  const forms = new Map<PDFRawStream, Operation[]>();
  const walkOps = (ops: Operation[], res: PDFDict | undefined, start: Matrix, depth: number) => {
    let m = start;
    const stack: Matrix[] = [];
    const box = (pw: number, ph: number) => {
      const p = ([[0, 0], [1, 0], [0, 1], [1, 1]] as const).map(([x, y]) => { const [ux, uy] = apply(m, x, y); return f.toVisual(ux, uy); });
      const x0 = Math.max(0, Math.min(...p.map((q) => q.x))), x1 = Math.min(f.width, Math.max(...p.map((q) => q.x))), y0 = Math.max(0, Math.min(...p.map((q) => q.y))), y1 = Math.min(f.height, Math.max(...p.map((q) => q.y)));
      const w = x1 - x0, h = y1 - y0;
      if (w >= 60 && h >= 40 && w * h >= sheet * 0.025 && Math.min(pw, ph) >= 80) found.push({ page: pageNo, x: Math.round(x0), y: Math.round(y0), width: Math.round(w), height: Math.round(h) });
    };
    for (const op of ops) {
      if (--steps < 0 || found.length >= 300) return;
      const a = op.operands;
      if (op.op === 'q') stack.push(m);
      else if (op.op === 'Q') m = stack.pop() ?? m;
      else if (op.op === 'cm') m = mul([num(a[0], 1), num(a[1]), num(a[2]), num(a[3], 1), num(a[4]), num(a[5])], m);
      else if (op.op === 'BI') box(999, 999);
      else if (op.op === 'Do' && a[0]?.kind === 'name') {
        const x = res?.lookupMaybe(N('XObject'), PDFDict)?.lookup(N(a[0].text.slice(1)));
        if (!(x instanceof PDFStream)) continue;
        const n = (k: string) => { const v = x.dict.lookup(N(k)); return v instanceof PDFNumber ? v.asNumber() : 0; };
        if (x.dict.lookup(N('Subtype')) === N('Image')) { box(n('Width'), n('Height')); continue; }
        if (depth >= 4 || !(x instanceof PDFRawStream)) continue;
        const fm = x.dict.lookup(N('Matrix'));
        const own = fm instanceof PDFArray && fm.size() === 6 ? fm.asArray().map((v) => Number(String(doc.context.lookup(v)))) as Matrix : IDENTITY;
        const inner = x.dict.lookup(N('Resources'));
        try { const inside = forms.get(x) ?? parseContent(latin1(unpack(x) ?? new Uint8Array())); forms.set(x, inside); walkOps(inside, inner instanceof PDFDict ? inner : res, mul(own, m), depth + 1); } catch { /* cannot be read */ }
      }
    }
  };
  walkOps(parseContent(pageContent(doc, page)), page.node.Resources(), IDENTITY, 0);
  if (!found.length) return [];
  let letters: { x: number; y: number; hidden: boolean }[] = [];
  try { const pg = pageGlyphs(doc, page); letters = pg.glyphs.map((g) => ({ x: g.upright ? (g.x0 + g.x1) / 2 : g.ox, y: g.upright ? g.baseline : g.oy, hidden: !!pg.shows.get(g.op)?.invisible })); } catch { /* then every picture counts */ }
  return found.filter((b, i) => {
    if (found.findIndex((c) => c.x === b.x && c.y === b.y && c.width === b.width && c.height === b.height) !== i) return false;
    const on = letters.filter((g) => g.x >= b.x && g.x <= b.x + b.width && g.y >= b.y && g.y <= b.y + b.height);
    // (a page number stamped on a scan does not make the scan a ground)
    const spread = on.length ? Math.max(...on.map((g) => g.y)) - Math.min(...on.map((g) => g.y)) : 0;
    return !on.some((g) => g.hidden) && !(b.width * b.height >= sheet * 0.6 && on.length >= 40 && spread >= b.height * 0.3);
  });
}

const kept = new WeakMap<Uint8Array, Map<string, Promise<Unseen>>>();
/** The pages whose content a search through the text misses, whole or in part. empty: the pages without text. */
export function unseenPages(bytes: Uint8Array, pages: string | undefined, empty: (page: number) => Promise<boolean>): Promise<Unseen> {
  // asked again at every search in the same document
  const m = kept.get(bytes) ?? kept.set(bytes, new Map()).get(bytes)!, key = pages ?? '';
  let r = m.get(key);
  if (!r) { r = findUnseen(bytes, pages, empty); m.set(key, r); r.catch(() => m.delete(key)); }
  return r;
}
async function findUnseen(bytes: Uint8Array, pages: string | undefined, empty: (page: number) => Promise<boolean>): Promise<Unseen> {
  const doc = await loadToRead(bytes);
  const out = nothingUnseen();
  for (const i of uniqueSorted(parsePages(pages, doc.getPageCount()))) {
    const page = doc.getPage(i);
    const outside = textOutside(doc, page);
    if (outside) out.cropped.push(i + 1);
    if (!await empty(i + 1)) { try { out.pictures.push(...picturesOn(doc, page, i + 1)); } catch { /* its content cannot be read */ } continue; }
    let draws = true;
    try { draws = DRAWS.test(pageContent(doc, page)); } catch { /* cannot be read: say so */ }
    if (draws && !outside) out.scans.push(i + 1);
  }
  return out;
}
