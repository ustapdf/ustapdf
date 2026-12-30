import { PDFArray, PDFDict, PDFDropdown, PDFHexString, PDFName, PDFOptionList, PDFRef, PDFString, PDFTextField, type PDFDocument, type PDFPage } from '@cantoo/pdf-lib';
import { pageFrame, parsePages, uniqueSorted } from '../util.js';
import { collectGarbage, load, loadToRead, save } from './common.js';
import type { Range } from './finders.js';
import { pageContent, pageGlyphs } from './glyphs.js';

/* What a document says beside the text of its pages: comments, form fields, bookmarks, link targets, names of
 * attached files. A search through the pages does not see them, so what is redacted there would stay here. */

const N = PDFName.of;
const text = (v: unknown) => { if (!(v instanceof PDFString || v instanceof PDFHexString)) return undefined; try { return v.decodeText(); } catch { return v.asString(); } };

export interface Elsewhere { where: 'comment' | 'field' | 'bookmark' | 'link'; page?: number; text: string }
export interface ElsewhereResult { found: Elsewhere[]; /** attached files whose name matches: they stay, their content is not searched */ files: string[]; attachments: number }

/** Black out the ranges of a text. */
const mask = (s: string, rs: Range[]) => { let out = '', at = 0; for (const r of [...rs].sort((a, b) => a.start - b.start)) { if (r.end <= at) continue; const from = Math.max(at, r.start); out += s.slice(at, from) + '█'.repeat(Math.min(12, r.end - from)); at = r.end; } return out + s.slice(at); };
const readable = (url: string) => { let s = url; try { s = decodeURIComponent(url); } catch { /* as written */ } return s; };

function walk(doc: PDFDocument, find: (s: string) => Range[], pages: string | undefined, change: boolean): ElsewhereResult {
  const found: Elsewhere[] = [];
  const idx = uniqueSorted(parsePages(pages, doc.getPageCount()));
  const maskIn = (d: PDFDict, key: string): string | undefined => {
    const s = text(d.lookup(N(key)));
    const rs = s ? find(s) : [];
    if (!rs.length) return undefined;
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
        if (uri && (find(readable(uri)).length || find(readable(uri).replace(/[-_+.]/g, ' ')).length)) { found.push({ where: 'link', page: i + 1, text: uri }); if (change) list.remove(k); }
        continue;
      }
      const hits = ['Contents', 'Subj', 'T'].map((key) => maskIn(d, key)).filter((s): s is string => s !== undefined);
      if (!hits.length) continue;
      found.push({ where: 'comment', page: i + 1, text: hits[0] });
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
        found.push({ where: 'field', ...(p !== undefined ? { page: p + 1 } : {}), text: `${f.getName()} = ${value || old}` });
        if (change) {
          if (f instanceof PDFTextField) f.setText(''); else if (f instanceof PDFDropdown || f instanceof PDFOptionList) f.clear();
          for (const key of ['DV', 'RV']) f.acroField.dict.delete(N(key));
          cleared = true;
        }
      }
      if (change) maskIn(f.acroField.dict, 'TU');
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
  }
  return { found, files: [], attachments: 0 };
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

export interface Unseen { /** something is drawn there, but no text can be read: a scan or picture */ scans: number[]; /** text lies outside the visible part */ cropped: number[] }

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

/** The pages whose content a search through the text misses, whole or in part. empty: the pages without text. */
export async function unseenPages(bytes: Uint8Array, pages: string | undefined, empty: (page: number) => Promise<boolean>): Promise<Unseen> {
  const doc = await loadToRead(bytes);
  const out: Unseen = { scans: [], cropped: [] };
  for (const i of uniqueSorted(parsePages(pages, doc.getPageCount()))) {
    const page = doc.getPage(i);
    const outside = textOutside(doc, page);
    if (outside) out.cropped.push(i + 1);
    if (!await empty(i + 1)) continue;
    let draws = true;
    try { draws = DRAWS.test(pageContent(doc, page)); } catch { /* cannot be read: say so */ }
    if (draws && !outside) out.scans.push(i + 1);
  }
  return out;
}
