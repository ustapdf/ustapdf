import { PDFName, degrees } from '@cantoo/pdf-lib';
import type { Engine, PageText, Rect, RenderOptions } from '../engine.js';
import { FontProvider, resolveFont } from '../fonts.js';
import { pageFrame, parsePages, PdfToolError, uniqueSorted } from '../util.js';
import { load, save } from './common.js';

function needEngine(engine?: Engine): Engine {
  if (!engine) throw new PdfToolError('This operation needs the rendering engine, which is not available here');
  return engine;
}

/* ------------------------------------------------------------------ text */

export async function extractText(engine: Engine | undefined, bytes: Uint8Array, pages?: string): Promise<{ page: number; text: string }[]> {
  const e = needEngine(engine);
  const count = await e.pageCount(bytes);
  const out: { page: number; text: string }[] = [];
  for (const i of parsePages(pages, count)) out.push({ page: i + 1, text: (await e.pageText(bytes, i + 1)).text });
  return out;
}

interface Indexed { full: string; map: { item: number; offset: number }[] }

/** Join text items into one searchable string, remembering where each character came from. */
function indexPage(pt: PageText): Indexed {
  let full = '';
  const map: Indexed['map'] = [];
  pt.items.forEach((it, k) => {
    const prev = pt.items[k - 1];
    if (prev) {
      const newLine = Math.abs(it.y - prev.y) > Math.max(it.height, prev.height) * 0.5;
      const gap = it.x - (prev.x + prev.width);
      if (newLine) { full += '\n'; map.push({ item: -1, offset: 0 }); }
      else if (gap > it.fontSize * 0.2 && !prev.str.endsWith(' ') && !it.str.startsWith(' ')) { full += ' '; map.push({ item: -1, offset: 0 }); }
    }
    for (let c = 0; c < it.str.length; c++) { full += it.str[c]; map.push({ item: k, offset: c }); }
  });
  return { full, map };
}

function fold(s: string): string {
  // case-insensitive and tolerant to Turkish dotted/dotless i
  return s.replace(/[İIı]/g, 'i').toLowerCase();
}

function rectsFor(pt: PageText, idx: Indexed, start: number, end: number, measure?: (s: string) => number): Rect[] {
  const byItem = new Map<number, [number, number]>();
  for (let i = start; i < end; i++) {
    const m = idx.map[i];
    if (!m || m.item < 0) continue;
    const r = byItem.get(m.item);
    if (r) r[1] = m.offset + 1; else byItem.set(m.item, [m.offset, m.offset + 1]);
  }
  const rects: Rect[] = [];
  for (const [k, [a, b]] of byItem) {
    const it = pt.items[k];
    let x0: number, x1: number;
    const total = measure ? measure(it.str) : 0;
    if (measure && total > 0) {
      // locate characters by their measured advance, scaled to the run's real width
      x0 = (measure(it.str.slice(0, a)) / total) * it.width;
      x1 = (measure(it.str.slice(0, b)) / total) * it.width;
    } else {
      const len = it.str.length || 1;
      x0 = (it.width * a) / len;
      x1 = (it.width * b) / len;
    }
    rects.push({ x: Math.round((it.x + x0) * 10) / 10, y: it.y, width: Math.round((x1 - x0) * 10) / 10, height: it.height });
  }
  return rects;
}

export interface SearchHit { page: number; text: string; context: string; rects: Rect[] }

export async function searchText(engine: Engine | undefined, bytes: Uint8Array, query: string, o: { pages?: string; regex?: boolean; caseSensitive?: boolean; wholeWord?: boolean; limit?: number } = {}): Promise<SearchHit[]> {
  const e = needEngine(engine);
  if (!query) throw new PdfToolError('Empty search query');
  const count = await e.pageCount(bytes);
  const hits: SearchHit[] = [];
  const limit = o.limit ?? 500;
  const q = o.regex || o.caseSensitive ? query : fold(query);
  let source = o.regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  if (o.wholeWord) source = `(?<![\\p{L}\\p{N}])(?:${source})(?![\\p{L}\\p{N}])`;
  let re: RegExp;
  try { re = new RegExp(source, o.caseSensitive ? 'gu' : 'giu'); }
  catch (err: any) { throw new PdfToolError(`Invalid regular expression: ${err.message}`); }
  for (const i of parsePages(o.pages, count)) {
    const pt = await e.pageText(bytes, i + 1);
    const idx = indexPage(pt);
    const hay = o.caseSensitive ? idx.full : fold(idx.full);
    for (const m of hay.matchAll(re)) {
      if (!m[0]) continue;
      const s = m.index!, end = s + m[0].length;
      hits.push({
        page: i + 1,
        text: idx.full.slice(s, end),
        context: idx.full.slice(Math.max(0, s - 40), Math.min(idx.full.length, end + 40)).replace(/\s+/g, ' '),
        rects: rectsFor(pt, idx, s, end, e.measureText?.bind(e)),
      });
      if (hits.length >= limit) return hits;
    }
  }
  return hits;
}

/* ------------------------------------------------------------------ sensitive data */

const luhn = (digits: string) => {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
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
const iban = (s: string) => {
  const t = s.replace(/\s+/g, '').toUpperCase();
  if (t.length < 15 || t.length > 34) return false;
  const r = (t.slice(4) + t.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let mod = 0;
  for (const ch of r) mod = (mod * 10 + Number(ch)) % 97;
  return mod === 1;
};

export const SENSITIVE_PATTERNS: Record<string, { regex: string; validate?: (s: string) => boolean; label: string }> = {
  email: { regex: '[\\p{L}\\p{N}._%+-]+@[\\p{L}\\p{N}.-]+\\.[a-z]{2,}', label: 'E-mail address' },
  phone: { regex: '(?<!\\d)(?:\\+\\d{1,3}[\\s.-]?)?(?:\\(?\\d{2,4}\\)?[\\s.-]?){2,4}\\d{2,4}(?!\\d)', validate: (s) => s.replace(/\D/g, '').length >= 10 && s.replace(/\D/g, '').length <= 13, label: 'Phone number' },
  tckn: { regex: '(?<!\\d)[1-9]\\d{10}(?!\\d)', validate: tckn, label: 'T.C. Kimlik No' },
  iban: { regex: '\\b[a-z]{2}\\d{2}(?:\\s?[a-z0-9]{4}){2,7}(?:\\s?[a-z0-9]{1,4})?\\b', validate: iban, label: 'IBAN' },
  creditCard: { regex: '(?<!\\d)(?:\\d[ -]?){13,19}(?!\\d)', validate: (s) => luhn(s.replace(/\D/g, '')), label: 'Payment card number' },
  ipAddress: { regex: '\\b(?:(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1?\\d?\\d)\\b', label: 'IP address' },
  date: { regex: '\\b\\d{1,2}[./-]\\d{1,2}[./-](?:19|20)\\d{2}\\b', label: 'Date' },
};

export async function findSensitive(engine: Engine | undefined, bytes: Uint8Array, kinds: string[] = ['email', 'phone', 'tckn', 'iban', 'creditCard'], pages?: string): Promise<(SearchHit & { kind: string })[]> {
  const out: (SearchHit & { kind: string })[] = [];
  for (const k of kinds) {
    const p = SENSITIVE_PATTERNS[k];
    if (!p) throw new PdfToolError(`Unknown kind "${k}". Known: ${Object.keys(SENSITIVE_PATTERNS).join(', ')}`);
    const hits = await searchText(engine, bytes, p.regex, { regex: true, pages });
    for (const h of hits) if (!p.validate || p.validate(h.text)) out.push({ ...h, kind: k });
  }
  // drop hits fully covered by a longer hit of another kind (e.g. phone inside IBAN)
  return out.filter((h, i) => !out.some((o, j) => j !== i && o.page === h.page && o.text.length > h.text.length && o.text.includes(h.text)));
}

/* ------------------------------------------------------------------ raster replacement (redaction, compression) */

async function replaceWithRaster(bytes: Uint8Array, engine: Engine, pages: Map<number, RenderOptions>): Promise<Uint8Array> {
  const doc = await load(bytes);
  const ctx = doc.context;
  for (const [i, ro] of pages) {
    const r = await engine.renderPage(bytes, i + 1, { annotations: true, ...ro });
    const img = r.mimeType === 'image/jpeg' ? await doc.embedJpg(r.data) : await doc.embedPng(r.data);
    const page = doc.getPage(i);
    const f = pageFrame(page);
    const W = +f.width.toFixed(3), H = +f.height.toFixed(3);
    // Keep the page object (so bookmarks/links pointing to it stay valid) but replace everything drawn on it.
    const node = page.node;
    for (const k of ['Annots', 'CropBox', 'TrimBox', 'BleedBox', 'ArtBox', 'Rotate', 'Group', 'Thumb', 'PieceInfo', 'B']) node.delete(PDFName.of(k));
    node.set(PDFName.of('MediaBox'), ctx.obj([0, 0, W, H]));
    node.set(PDFName.of('Resources'), ctx.obj({ XObject: { Im0: img.ref } }));
    node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(`q ${W} 0 0 ${H} 0 0 cm /Im0 Do Q`)));
  }
  return save(doc);
}

/**
 * True redaction: the selected areas are painted black and the whole page is replaced by an image,
 * so the hidden text, vectors and images can no longer be extracted. Pages become image-only
 * (run OCR afterwards if they must stay searchable).
 */
export async function redact(engine: Engine | undefined, bytes: Uint8Array, areas: { page: number; rects: Rect[] }[], dpi = 200): Promise<{ bytes: Uint8Array; pages: number[] }> {
  const e = needEngine(engine);
  const byPage = new Map<number, Rect[]>();
  const count = await e.pageCount(bytes);
  for (const a of areas) {
    const i = parsePages(a.page, count)[0];
    byPage.set(i, [...(byPage.get(i) ?? []), ...a.rects.map((r) => ({ x: r.x - 1, y: r.y - 1, width: r.width + 2, height: r.height + 2 }))]);
  }
  if (!byPage.size) throw new PdfToolError('Nothing to redact');
  const map = new Map<number, RenderOptions>([...byPage].map(([i, rects]) => [i, { dpi, redact: rects, format: 'png' }]));
  return { bytes: await replaceWithRaster(bytes, e, map), pages: [...byPage.keys()].map((i) => i + 1).sort((a, b) => a - b) };
}

/** Rasterise pages to JPEG (shrinks scanned / image-heavy files, removes all vector content). */
export async function rasterize(engine: Engine | undefined, bytes: Uint8Array, pages?: string, dpi = 150, quality = 0.75): Promise<Uint8Array> {
  const e = needEngine(engine);
  const count = await e.pageCount(bytes);
  const map = new Map<number, RenderOptions>(uniqueSorted(parsePages(pages, count)).map((i) => [i, { dpi, format: 'jpeg', quality }]));
  return replaceWithRaster(bytes, e, map);
}

/* ------------------------------------------------------------------ OCR */

/** Adds an invisible, selectable/searchable text layer recognised by OCR (tesseract.js). */
export async function ocr(engine: Engine | undefined, fonts: FontProvider, bytes: Uint8Array, o: { pages?: string; lang?: string; dpi?: number; force?: boolean } = {}): Promise<{ bytes: Uint8Array; pages: { page: number; words: number; skipped?: string }[] }> {
  const e = needEngine(engine);
  if (!e.ocr) throw new PdfToolError('OCR is not available in this environment');
  const count = await e.pageCount(bytes);
  const doc = await load(bytes);
  const font = await resolveFont(doc, fonts, { family: 'Noto Sans' }, 'ğ');
  const report: { page: number; words: number; skipped?: string }[] = [];
  for (const i of uniqueSorted(parsePages(o.pages, count))) {
    if (!o.force) {
      const pt = await e.pageText(bytes, i + 1);
      if (pt.text.replace(/\s/g, '').length > 40) { report.push({ page: i + 1, words: 0, skipped: 'page already has text (use force)' }); continue; }
    }
    const r = await e.renderPage(bytes, i + 1, { dpi: o.dpi ?? 300, annotations: false, maxPixels: 5000 });
    const words = await e.ocr(r.data, o.lang ?? 'tur+eng');
    const page = doc.getPage(i);
    const f = pageFrame(page);
    let n = 0;
    for (const w of words) {
      const t = w.text.trim();
      if (!t || w.confidence < 30) continue;
      const x = w.bbox.x0 / r.scale, y0 = w.bbox.y0 / r.scale, y1 = w.bbox.y1 / r.scale;
      const wPts = (w.bbox.x1 - w.bbox.x0) / r.scale, hPts = y1 - y0;
      const unit = font.widthOfTextAtSize(t, 1) || 1;
      const size = Math.max(1, Math.min(wPts / unit, hPts * 1.3));
      const base = f.toUser(x, y1 - hPts * 0.15);
      page.drawText(t, { x: base.x, y: base.y, size, font, opacity: 0, rotate: degrees(f.rotation) });
      n++;
    }
    report.push({ page: i + 1, words: n });
  }
  return { bytes: await save(doc), pages: report };
}

/* ------------------------------------------------------------------ compare */

export interface DiffLine { op: '=' | '+' | '-'; text: string }

export function diffLines(a: string[], b: string[]): DiffLine[] {
  const n = a.length, m = b.length;
  if (n * m > 4_000_000) {
    // too big for LCS: fall back to set difference
    const sb = new Set(b), sa = new Set(a);
    return [...a.filter((l) => !sb.has(l)).map((text) => ({ op: '-' as const, text })), ...b.filter((l) => !sa.has(l)).map((text) => ({ op: '+' as const, text }))];
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ op: '=', text: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ op: '-', text: a[i++] });
    else out.push({ op: '+', text: b[j++] });
  }
  while (i < n) out.push({ op: '-', text: a[i++] });
  while (j < m) out.push({ op: '+', text: b[j++] });
  return out;
}

export async function compareText(engine: Engine | undefined, a: Uint8Array, b: Uint8Array): Promise<{ added: number; removed: number; unchanged: number; changes: { page?: string; op: '+' | '-'; text: string }[] }> {
  const ta = await extractText(engine, a);
  const tb = await extractText(engine, b);
  const lines = (pages: { page: number; text: string }[]) => pages.flatMap((p) => p.text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => ({ p: p.page, l })));
  const la = lines(ta), lb = lines(tb);
  const d = diffLines(la.map((x) => x.l), lb.map((x) => x.l));
  let ia = 0, ib = 0;
  const changes: { page?: string; op: '+' | '-'; text: string }[] = [];
  let added = 0, removed = 0, unchanged = 0;
  for (const x of d) {
    if (x.op === '=') { unchanged++; ia++; ib++; }
    else if (x.op === '-') { removed++; changes.push({ op: '-', text: x.text, page: `A:${la[ia]?.p}` }); ia++; }
    else { added++; changes.push({ op: '+', text: x.text, page: `B:${lb[ib]?.p}` }); ib++; }
  }
  return { added, removed, unchanged, changes: changes.slice(0, 400) };
}
