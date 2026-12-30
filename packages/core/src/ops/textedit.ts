/*
 * Visual text editing and visual comparison.
 *
 * replace_text: finds text, covers it with its own background colour and draws the new
 * text in a matching font, size and colour at the same baseline. With secure=true the
 * affected pages are first redacted (the old text is really removed); otherwise the old
 * glyphs stay in the file under the cover (fine for appearance, not for secrets).
 */
import { degrees, rgb } from '@cantoo/pdf-lib';
import type { Engine, PagePixels, PageText, Rect, TextItem } from '../engine.js';
import { FontProvider, resolveFont } from '../fonts.js';
import { faceStyle, pageFrame, parsePages, PdfToolError, userRegex } from '../util.js';
import { encodePng } from './binary.js';
import { load, loadToRead, save } from './common.js';
import { redact, searchText } from './engineOps.js';
import { coveredGlyphs, fillColor, glyphText, invert, openForms, pageGlyphs, rewriteGlyphs, setPageContent, type Glyph, type GlyphEdit } from './glyphs.js';
import { mul, type Matrix } from './contentstream.js';

function needPixels(engine?: Engine) {
  if (!engine?.renderPixels) throw new PdfToolError('This operation needs the rendering engine, which is not available here');
  return engine as Engine & Required<Pick<Engine, 'renderPixels'>>;
}

type RGB3 = [number, number, number];

/** Background = most frequent colour on the border of the region; ink = the pixel farthest from it inside. */
function sampleColours(px: PagePixels, inner: Rect): { bg: RGB3; ink: RGB3 } {
  const { width, height, data, scale, region } = px;
  const counts = new Map<number, number>();
  const at = (x: number, y: number): RGB3 => { const i = (y * width + x) * 4; return [data[i], data[i + 1], data[i + 2]]; };
  const key = (c: RGB3) => ((c[0] >> 3) << 10) | ((c[1] >> 3) << 5) | (c[2] >> 3);
  const add = (x: number, y: number) => { const k = key(at(x, y)); counts.set(k, (counts.get(k) ?? 0) + 1); };
  for (let x = 0; x < width; x++) { add(x, 0); add(x, height - 1); }
  for (let y = 0; y < height; y++) { add(0, y); add(width - 1, y); }
  let bestK = 0, best = -1;
  for (const [k, n] of counts) if (n > best) { best = n; bestK = k; }
  const bg: RGB3 = [((bestK >> 10) & 31) * 8 + 4, ((bestK >> 5) & 31) * 8 + 4, (bestK & 31) * 8 + 4];
  // refine to the mean of matching border pixels
  let sr = 0, sg = 0, sb = 0, n = 0;
  const visit = (x: number, y: number) => { const c = at(x, y); if (key(c) === bestK) { sr += c[0]; sg += c[1]; sb += c[2]; n++; } };
  for (let x = 0; x < width; x++) { visit(x, 0); visit(x, height - 1); }
  if (n) { bg[0] = sr / n; bg[1] = sg / n; bg[2] = sb / n; }
  const x0 = Math.max(0, Math.floor((inner.x - region.x) * scale)), x1 = Math.min(width, Math.ceil((inner.x + inner.width - region.x) * scale));
  const y0 = Math.max(0, Math.floor((inner.y - region.y) * scale)), y1 = Math.min(height, Math.ceil((inner.y + inner.height - region.y) * scale));
  let ink: RGB3 = [0, 0, 0], far = -1;
  // average of the darkest-contrast pixels gives a less noisy ink colour than a single pixel
  const cands: { d: number; c: RGB3 }[] = [];
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const c = at(x, y);
    const d = Math.abs(c[0] - bg[0]) + Math.abs(c[1] - bg[1]) + Math.abs(c[2] - bg[2]);
    cands.push({ d, c });
    if (d > far) { far = d; ink = c; }
  }
  if (cands.length > 10 && far > 60) {
    cands.sort((a, b) => b.d - a.d);
    const top = cands.slice(0, Math.max(3, Math.floor(cands.length * 0.05)));
    ink = [0, 1, 2].map((i) => top.reduce((s, x) => s + x.c[i], 0) / top.length) as RGB3;
  }
  return { bg, ink };
}

/** The ink of a word group in an image (a scan): its box, how heavy the strokes are and the free room to its right. */
interface InkBox { x0: number; x1: number; top: number; bottom: number; density: number; right: number }
function inkBox(px: PagePixels, r: Rect, bg: RGB3, size: number): InkBox | undefined {
  const { width, height, data, scale, region } = px;
  const isInk = (x: number, y: number) => { const i = (y * width + x) * 4; return Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]) > 120; };
  const toX = (v: number) => Math.round((v - region.x) * scale), toY = (v: number) => Math.round((v - region.y) * scale);
  // the text band: the estimated line, a little taller for accents and cedillas
  const by0 = Math.max(0, toY(r.y - size * 0.25)), by1 = Math.min(height, toY(r.y + r.height + size * 0.25));
  // table rules crossing the band are not text: skip rows that are mostly ink
  const rule = new Uint8Array(height);
  for (let y = by0; y < by1; y++) { let n = 0; for (let x = 0; x < width; x++) if (isInk(x, y)) n++; if (n > width * 0.5) { rule[y] = 1; if (y > by0) rule[y - 1] = 1; if (y + 1 < height) rule[y + 1] = 1; } }
  const cols = new Uint8Array(width);
  for (let x = 0; x < width; x++) for (let y = by0; y < by1; y++) if (!rule[y] && isInk(x, y)) { cols[x] = 1; break; }
  // glyph clusters joined across letter and word gaps, keep the ones overlapping the estimate
  const gap = Math.max(2, size * 0.6 * scale);
  const blobs: [number, number][] = [];
  for (let x = 0; x < width; x++) {
    if (!cols[x]) continue;
    const last = blobs[blobs.length - 1];
    if (last && x - last[1] <= gap) last[1] = x + 1; else blobs.push([x, x + 1]);
  }
  const ex0 = toX(r.x), ex1 = toX(r.x + r.width);
  const hit = blobs.filter(([a, b]) => Math.min(b, ex1) - Math.max(a, ex0) > 0);
  if (!hit.length) return undefined;
  const x0 = Math.min(...hit.map((b) => b[0])), x1 = Math.max(...hit.map((b) => b[1]));
  // a table rule or frame is not text: stop at blobs much longer than the estimate
  if ((x1 - x0) / scale > r.width * 1.8 + size * 2) return undefined;
  let top = by1, bottom = by0, n = 0;
  for (let y = by0; y < by1; y++) for (let x = x0; x < x1; x++) if (!rule[y] && isInk(x, y)) { n++; if (y < top) top = y; if (y > bottom) bottom = y; }
  if (!n) return undefined;
  const next = blobs.find(([a]) => a >= x1 + 1);
  return {
    x0: region.x + x0 / scale, x1: region.x + x1 / scale, top: region.y + top / scale, bottom: region.y + (bottom + 1) / scale,
    density: n / ((x1 - x0) * (bottom + 1 - top)), right: region.x + (next ? next[0] : width) / scale,
  };
}

/** Find the horizontal extent of the glyphs that make up `r` in the rendered pixels. */
function snapToInk(px: PagePixels, r: Rect, bg: RGB3, size: number): Rect {
  const { width, height, data, scale, region } = px;
  const y0 = Math.max(0, Math.floor((r.y - region.y) * scale)), y1 = Math.min(height, Math.ceil((r.y + r.height - region.y) * scale));
  const inkCol = new Uint8Array(width);
  for (let x = 0; x < width; x++) {
    for (let y = y0; y < y1; y++) {
      const i = (y * width + x) * 4;
      if (Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]) > 90) { inkCol[x] = 1; break; }
    }
  }
  // glyph clusters separated by word-sized gaps
  const gap = Math.max(2, size * 0.2 * scale);
  const blobs: [number, number][] = [];
  for (let x = 0; x < width; x++) {
    if (!inkCol[x]) continue;
    const last = blobs[blobs.length - 1];
    if (last && x - last[1] <= gap) last[1] = x + 1; else blobs.push([x, x + 1]);
  }
  const ex0 = (r.x - region.x) * scale, ex1 = (r.x + r.width - region.x) * scale;
  const hit = blobs.filter(([a, b]) => Math.min(b, ex1) - Math.max(a, ex0) >= (b - a) * 0.5);
  if (!hit.length) return r;
  const x0 = region.x + Math.min(...hit.map((b) => b[0])) / scale, x1 = region.x + Math.max(...hit.map((b) => b[1])) / scale;
  // trust the measurement only when it is close to the estimate
  if (Math.abs(x0 - r.x) > size * 0.8 || Math.abs(x1 - (r.x + r.width)) > size * 0.8) return r;
  return { x: x0 - 0.3, y: r.y, width: x1 - x0 + 0.6, height: r.height };
}

const hex = (c: RGB3) => `#${c.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')}`;

/** Map a PDF font name to the closest family we can draw with. */
export function matchFamily(item: Pick<TextItem, 'fontName' | 'fontFamily'>): { family: string; bold: boolean; italic: boolean } {
  const n = (item.fontName ?? '').replace(/^[A-Z]{6}\+/, '');
  const fam = /times|serif(?!.*sans)|georgia|garamond|cambria|minion|book ?antiqua|palatino|roman|nimbusrom|^(?:cm(?!ss|tt|itt|sltt|sy|ex)|sf(?!ss|tt|si|so|sx|it|st))[a-z]+\d+$/i.test(n) || (!n && item.fontFamily === 'serif') ? 'Times'
    : /courier|mono|consol|menlo|lucida ?console|nimbusmon|^(?:cm|sf)(?:tt|itt|sltt|it|st)\d+$/i.test(n) || (!n && item.fontFamily === 'monospace') ? 'Courier'
    // Noto / Open Sans / Segoe / Calibri-like humanist sans: the bundled Noto Sans is the closest match
    : /noto|open ?sans|segoe|calibri|verdana|tahoma|roboto|source ?sans|dejavu|liberation ?sans ?narrow/i.test(n) ? 'Noto Sans' : 'Helvetica';
  return { family: fam, ...faceStyle(n) };
}

function itemsUnder(pt: PageText, r: Rect): TextItem[] {
  return pt.items.filter((it) => it.x < r.x + r.width && it.x + it.width > r.x && it.y < r.y + r.height && it.y + it.height > r.y);
}

export interface ReplaceOptions {
  find: string;
  replace: string;
  pages?: string;
  regex?: boolean;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  /** only the first N matches (default all, max 500) */
  limit?: number;
  /** override detected properties */
  font?: string;
  /** bold / italic, whatever the old text was (default: as the old text, or as the name in font says) */
  bold?: boolean;
  italic?: boolean;
  size?: number;
  color?: string;
  /** where the new text sits in the place of the old: left (default; the rest of the line follows), center or right (the rest of the line stays) */
  align?: 'left' | 'center' | 'right';
  /**
   * reflow (default): the rest of the line moves to follow the new text (shrinking slightly if the line would overflow its column);
   * shrink: keep the original width when the new text is longer; overflow: keep the size, let it run over
   */
  fit?: 'reflow' | 'shrink' | 'overflow';
  /** really remove the old text first (rasterises the affected pages) */
  secure?: boolean;
  /** only matches whose first line overlaps this area (page points, top-left origin); the closest to its left edge first */
  area?: Rect;
}

/** How the matches were changed: what the user should know before trusting the page. */
export interface ReplaceEffects {
  /** changed in the page's own text (the old text is gone) */
  direct: number;
  /** covered with the background colour and written again on top (the old text stays underneath) */
  covered: number;
  /** on a scanned page: the picture is covered and the new text drawn on top */
  scanned: number;
  /** written smaller than the old text to fit its place */
  shrunk: number;
  /** lines whose remaining text moved to follow the new text */
  reflowLines: number;
  /** of those, lines condensed slightly to stay inside the column */
  squeezed: number;
  /** replacements that run past the edge of their column */
  overflows: number;
  /** matches in rotated text: no new text could be written there */
  rotated: number;
}

/** The text that can be seen in an area of the page: without letters lying under a colour painted over them later. */
export async function visibleText(bytes: Uint8Array, pageNo: number, area: Rect): Promise<string | undefined> {
  const doc = await loadToRead(bytes), page = doc.getPage(pageNo - 1), pg = pageGlyphs(doc, page), hidden = coveredGlyphs(doc, page, pg);
  const seen = pg.glyphs.filter((g) => !hidden.has(g) && inArea(g, area) && !pg.shows.get(g.op)?.invisible);
  return hidden.size && seen.length ? glyphText(pg, seen) : undefined;
}
const inArea = (g: Glyph, a: Rect) => g.upright && g.baseline > a.y && g.baseline < a.y + a.height * 1.1 && (g.x0 + g.x1) / 2 > a.x - 1 && (g.x0 + g.x1) / 2 < a.x + a.width + 1;

/** Every place on a line whose letters, left to right (or as written, for a word lying over its neighbour) and spaces apart, are those of a text. */
function sameLetters(pg: ReturnType<typeof pageGlyphs>, line: Glyph[], text: string): Glyph[][] {
  const placed = lettersIn(pg, [...line].sort((a, b) => a.x0 - b.x0), text);
  return placed.length ? placed : lettersIn(pg, [...line].sort((a, b) => a.op - b.op || a.idx - b.idx), text);
}
function lettersIn(pg: ReturnType<typeof pageGlyphs>, all: Glyph[], text: string): Glyph[][] {
  const norm = (t: string) => t.normalize('NFKC').replace(/[\s\u00ad]+/g, ''), target = norm(text), out: Glyph[][] = [];
  const chars = all.map((g) => norm(pg.shows.get(g.op)?.font.unicode?.(g.code) ?? '\uFFFD'));
  if (!target) return out;
  for (let i = 0; i < all.length; i++) {
    if (!chars[i]) continue;
    let t = '', k = i;
    while (k < all.length && t.length < target.length && target.startsWith(t)) t += chars[k++];
    if (t === target) out.push(all.slice(i, k));
  }
  return out;
}

/** The words of an area as they stand on the page, when reading the file in its own order does not give them (a word drawn later than its neighbours). */
async function placedHit(bytes: Uint8Array, pageIndex: number, area: Rect, find: string): Promise<Awaited<ReturnType<typeof searchText>>[number] | undefined> {
  const doc = await loadToRead(bytes), pg = pageGlyphs(doc, doc.getPage(pageIndex));
  const seen = pg.glyphs.filter((g) => inArea(g, area) && !pg.shows.get(g.op)?.invisible);
  const hits = seen.length ? sameLetters(pg, seen.filter((g) => Math.abs(g.baseline - seen[0].baseline) < g.size * 0.3), find) : [];
  if (!hits.length) return undefined;
  const m = hits[0], x = Math.min(...m.map((g) => g.x0)), x1 = Math.max(...m.map((g) => g.x1)), size = Math.max(...m.map((g) => g.size));
  const rect = { x, y: m[0].baseline - size * 0.85, width: x1 - x, height: size };
  return { page: pageIndex + 1, text: find, rects: [rect], runs: [rect], baselines: [m[0].baseline], exact: true, context: find } as Awaited<ReturnType<typeof searchText>>[number];
}

/** Take out the letters of an area that lie under a colour painted over them: what an earlier edit covered must not be found again. */
async function dropCovered(e: Engine & { renderPixels: NonNullable<Engine['renderPixels']> }, bytes: Uint8Array, n: number, area: Rect): Promise<Uint8Array> {
  const without = async (patches: boolean): Promise<Uint8Array | undefined> => {
    const doc = await load(bytes), page = doc.getPage(n), pg = pageGlyphs(doc, page), by = new Map<number, Glyph[]>(), edit: GlyphEdit = { remove: new Map(), shift: new Map() };
    for (const g of coveredGlyphs(doc, page, pg, by)) if (inArea(g, area)) { if (!edit.remove.has(g.op)) edit.remove.set(g.op, new Set()); edit.remove.get(g.op)!.add(g.idx); }
    if (!edit.remove.size) return undefined;
    // the colour put over them goes too: it would hide what moves there next
    if (patches) for (const [k, gs] of by) if (gs.every((g) => inArea(g, area))) pg.ops[k] = { op: 'n', operands: [], raw: 'n' };
    setPageContent(doc, page, rewriteGlyphs(pg, edit));
    return save(doc);
  };
  const clean = await without(true);
  if (!clean) return bytes;
  // only when the page looks the same without it (it may have hidden a line or a picture as well)
  const look = { dpi: 100, region: { x: area.x - 4, y: area.y - 4, width: area.width + 8, height: area.height + 8 }, annotations: false };
  const a = await e.renderPixels(bytes, n + 1, look), b = await e.renderPixels(clean, n + 1, look);
  let off = 0;
  for (let i = 0; i < a.data.length; i += 4) if (Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) + Math.abs(a.data[i + 2] - b.data[i + 2]) > 60) off++;
  return a.data.length === b.data.length && off <= 40 ? clean : (await without(false))!;
}

export async function replaceText(engine: Engine | undefined, fonts: FontProvider, bytes: Uint8Array, o: ReplaceOptions): Promise<{ bytes: Uint8Array; replaced: number; matches: { page: number; text: string; rect: Rect; font: string; size: number; color: string }[]; effects: ReplaceEffects; note: string }> {
  const e = needPixels(engine);
  let placed: Awaited<ReturnType<typeof placedHit>>;
  if (o.area && o.pages && !o.secure) {
    const list = parsePages(o.pages, (await loadToRead(bytes)).getPageCount());
    if (list.length === 1) {
      bytes = await dropCovered(e, bytes, list[0], o.area);
      if (!o.regex && !o.wholeWord) placed = await placedHit(bytes, list[0], o.area, o.find);
    }
  }
  let hits = await searchText(e, bytes, o.find, { pages: o.pages, regex: o.regex, caseSensitive: o.caseSensitive, wholeWord: o.wholeWord, columns: false, limit: o.area ? undefined : o.limit });
  if (o.area) {
    const a = o.area;
    const overlap = (r: Rect) => r.x < a.x + a.width && r.x + r.width > a.x && r.y < a.y + a.height && r.y + r.height > a.y;
    hits = hits.filter((h) => h.rects.length && overlap(h.rects[0]))
      .sort((p, q) => Math.abs(p.rects[0].y - a.y) - Math.abs(q.rects[0].y - a.y) || Math.abs(p.rects[0].x - a.x) - Math.abs(q.rects[0].x - a.x))
      .slice(0, o.limit ?? Infinity);
    if (!hits.length && placed) hits = [placed];
    if (!hits.length) throw new PdfToolError(`"${o.find}" was not found in the given area`, { next: 'check the area with get_text_layout, or call again without area' });
  }
  if (!hits.length) throw new PdfToolError(`"${o.find}" was not found`, { why: 'the text is spelled differently in the file (spaces, hyphenation, letter case), split over lines, or the page is a scan without a text layer', next: 'search_text with a shorter part of it, or get_text to see the exact text; on a scanned page run ocr first (mode editable to edit it)' });
  const re = o.regex ? userRegex(o.find, o.caseSensitive ? 'u' : 'iu') : undefined;
  // collect drawing jobs from the original rendering
  type Job = { page: number; rect: Rect; text: string; size: number; family: string; bold: boolean; italic: boolean; bg: RGB3; ink: RGB3; baseline: number; width: number; single?: boolean; line?: number; oldLen?: number; oldText?: string; box?: InkBox; scan?: boolean };
  const jobs: Job[] = [];
  // secure: what is removed for each match, measured (or its whole run); and the matches no new text can be drawn for
  const remove: { page: number; rects: Rect[] }[] = [];
  let rotated = 0;
  const ptCache = new Map<number, PageText>();
  const readDoc = await loadToRead(bytes);
  const glyphCache = new Map<number, ReturnType<typeof pageGlyphs>>();
  const inkOf = (pageNo: number, x: number, baseline: number, size: number): RGB3 | undefined => {
    const page = readDoc.getPage(pageNo - 1);
    let pg = glyphCache.get(pageNo);
    if (!pg) { pg = pageGlyphs(readDoc, page); glyphCache.set(pageNo, pg); }
    let best: Glyph | undefined, bd = size * 0.5;
    for (const g of pg.glyphs) { const d = Math.abs(g.x0 - x) + Math.abs(g.baseline - baseline); if (d < bd) { bd = d; best = g; } }
    const show = best && pg.shows.get(best.op);
    const c = show && !show.invisible ? fillColor(readDoc, page, show.fill) : undefined;
    return c ? [parseInt(c.slice(0, 2), 16), parseInt(c.slice(2, 4), 16), parseInt(c.slice(4, 6), 16)] : undefined;
  };
  for (const found of hits) {
    if (!found.rects.length) continue;
    // a match in pieces on one line (several spaces in a row, a change of font) is one place, not several
    const h = { ...found, rects: [] as Rect[], baselines: [] as (number | undefined)[] };
    for (const [k, r] of found.rects.entries()) {
      const u = h.rects[h.rects.length - 1], b = found.baselines[k];
      if (u && b !== undefined && h.baselines[h.baselines.length - 1] !== undefined && Math.abs(h.baselines[h.baselines.length - 1]! - b) < 1 && r.x >= u.x) {
        const x2 = Math.max(u.x + u.width, r.x + r.width), y = Math.min(u.y, r.y);
        h.rects[h.rects.length - 1] = { x: u.x, y, width: x2 - u.x, height: Math.max(u.y + u.height, r.y + r.height) - y };
      } else { h.rects.push(r); h.baselines.push(b); }
    }
    let pt = ptCache.get(h.page);
    if (!pt) { pt = await e.pageText(bytes, h.page, { fonts: true }); ptCache.set(h.page, pt); }
    // one match may span several runs / lines: draw it on the first line, cover all
    const rect = h.rects[0];
    const its = itemsUnder(pt, rect);
    const item = its[0];
    if (item && item.baseline === undefined) {
      // rotated text: the new text cannot be drawn. With secure the old text is still removed, and it is said.
      rotated++;
      if (o.secure) remove.push({ page: h.page, rects: h.runs });
      continue;
    }
    if (o.secure) remove.push({ page: h.page, rects: h.exact ? found.rects : h.runs });
    const size = o.size ?? item?.fontSize ?? rect.height;
    const det = matchFamily(item ?? {});
    // "Times Bold Italic" names a family and a style; a font file is taken as it is
    const named = o.font && !/\.(ttf|otf|ttc)$/i.test(o.font) ? o.font.replace(/[\s-]*\b(bold|italic|oblique)\b/gi, '').trim() || det.family : o.font;
    const fm = { family: named ?? det.family, bold: o.bold ?? (o.font ? /bold/i.test(o.font) : det.bold), italic: o.italic ?? (o.font ? /italic|oblique/i.test(o.font) : det.italic) };
    const all = h.rects;
    const union = all.reduce((u, r) => ({ x: Math.min(u.x, r.x), y: Math.min(u.y, r.y), x2: Math.max(u.x2, r.x + r.width), y2: Math.max(u.y2, r.y + r.height) }), { x: Infinity, y: Infinity, x2: -Infinity, y2: -Infinity });
    const padX = Math.max(2, size * 0.8), padY = Math.max(2, size * 0.4), roomX = size * 8;
    const px = await e.renderPixels(bytes, h.page, { dpi: 144, region: { x: union.x - padX, y: union.y - padY, width: union.x2 - union.x + padX + roomX, height: union.y2 - union.y + padY * 2 }, annotations: false });
    const sampled = sampleColours(px, rect);
    const bg = sampled.bg;
    // the colour of the old text is what the page content painted it with; only where that is not a plain
    // colour (a pattern, a spot ink) is it measured from the picture, where thin strokes look paler than they are
    const ink = inkOf(h.page, rect.x, item?.baseline ?? rect.y + rect.height * 0.8, size) ?? sampled.ink;
    const newText = re ? h.text.replace(re, o.replace) : o.replace;
    const baseline = item?.baseline ?? rect.y + rect.height * 0.8;
    // text positions from pdf.js are estimates: snap the first rect to the real ink
    const snapped = snapToInk(px, rect, bg, size);
    // a match over two lines: each part lies on its own line
    const lineOf = (r: Rect) => (r === rect ? baseline : h.baselines[all.indexOf(r)] ?? r.y + r.height * 0.8);
    const cover = (r: Rect): Rect => {
      // reach below the baseline far enough for descenders and cedillas (ç ş ğ)
      const bottom = Math.max(r.y + r.height, lineOf(r) + size * 0.3);
      return { x: r.x, y: r.y, width: r.width, height: bottom - r.y };
    };
    const inkB = inkBox(px, { x: union.x, y: union.y, width: union.x2 - union.x, height: union.y2 - union.y }, bg, size);
    for (const r of all) jobs.push({ box: r === rect ? inkB : undefined, page: h.page, rect: cover(r === rect ? snapped : r), text: r === rect ? newText : '', size, ...fm, bg, ink, baseline: lineOf(r), width: (r === rect ? snapped : r).width, single: all.length === 1, oldLen: all.length === 1 ? [...h.text].length : undefined, oldText: all.length === 1 ? h.text : undefined });
  }
  // centred or right-aligned text keeps to the place of the old text: nothing else on the line moves
  const side = o.align === 'center' ? 0.5 : o.align === 'right' ? 1 : 0;
  const fit = side ? 'overflow' : o.fit ?? 'reflow';
  if (!jobs.length && !(o.secure && remove.length)) throw new PdfToolError('Matches were found only in rotated text, which replace_text does not support', { next: 'cover the old text with whiteout and write the new text with add_text (rotate as needed)' });
  let src = bytes;
  if (o.secure) {
    src = (await redact(e, src, remove.map((x) => ({ ...x, text: true })), 200, { metadata: false })).bytes;
  }
  const doc = await load(src);
  const report: { page: number; text: string; rect: Rect; font: string; size: number; color: string }[] = [];
  const toRgb = (ink: string | RGB3) => {
    if (typeof ink !== 'string') return rgb(ink[0] / 255, ink[1] / 255, ink[2] / 255);
    const c = /^#([0-9a-f]{6})$/i.exec(ink);
    return c ? rgb(parseInt(c[1].slice(0, 2), 16) / 255, parseInt(c[1].slice(2, 4), 16) / 255, parseInt(c[1].slice(4, 6), 16) / 255) : rgb(0, 0, 0);
  };
  const drawNew = async (page: ReturnType<typeof doc.getPage>, j: Job, x: number, size: number) => {
    const f = pageFrame(page);
    const font = await resolveFont(doc, fonts, { family: j.family, bold: j.bold, italic: j.italic }, j.text);
    const ink = o.color ?? hex(j.ink);
    const p = f.toUser(x, j.baseline);
    page.drawText(j.text, { x: p.x, y: p.y, size, font, color: toRgb(ink), rotate: degrees(f.rotation) });
    report.push({ page: j.page, text: j.text, rect: j.rect, font: font.name, size: Math.round(size * 10) / 10, color: ink });
  };
  const handled = new Set<Job>();
  let removedGlyphs = 0, reflowLines = 0, squeezed = 0, scanned = 0, shrunk = 0;
  const overflows: string[] = [];
  if (!o.secure) {
    // edit the page content itself: remove the old glyphs, move the rest of the line
    const pagesWithJobs = [...new Set(jobs.map((j) => j.page))];
    for (const pn of pagesWithJobs) {
      const page = doc.getPage(pn - 1);
      const pageJobs = jobs.filter((j) => j.page === pn);
      const onJob = (g: Glyph) => g.upright && pageJobs.some((j) => Math.abs(g.baseline - j.baseline) < Math.max(1.5, j.size * 0.4) && (g.x0 + g.x1) / 2 > j.rect.x && (g.x0 + g.x1) / 2 < j.rect.x + j.rect.width);
      openForms(doc, page, onJob);
      const pg = pageGlyphs(doc, page);
      const edit: GlyphEdit = { remove: new Map(), shift: new Map() };
      // glyphs of each job (text-carrying and continuation rects alike)
      const found = new Map<Job, Glyph[]>(), taken = new Set<Glyph>();
      for (const j of pageJobs) {
        let gs = pg.glyphs.filter((g) => g.upright && Math.abs(g.baseline - j.baseline) < Math.max(1.5, j.size * 0.4) && (g.x0 + g.x1) / 2 > j.rect.x - j.size * 0.3 && (g.x0 + g.x1) / 2 < j.rect.x + j.rect.width + j.size * 0.3).sort((a, b) => a.x0 - b.x0);
        // positions from text extraction are estimates: find the matched characters themselves on the line
        if (j.oldText) {
          const line = pg.glyphs.filter((g) => g.upright && Math.abs(g.baseline - j.baseline) < Math.max(1.5, j.size * 0.4)).sort((a, b) => a.x0 - b.x0);
          const norm = (t: string) => t.normalize('NFKC').replace(/\s+/g, ' ');
          const chars = line.map((g) => norm(pg.shows.get(g.op)?.font.unicode?.(g.code) ?? '\uFFFD'));
          const target = norm(j.oldText);
          let best: Glyph[] | undefined, bestErr = Infinity;
          for (let i = 0; i < line.length; i++) {
            let t = '', k = i;
            // spaces in a row count as one, as in the text that is looked for
            while (k < line.length && (t.length < target.length || (chars[k] === ' ' && t.endsWith(' ')))) { if (!(chars[k] === ' ' && t.endsWith(' '))) t += chars[k]; k++; }
            if (t === target) {
              const err = Math.abs(line[i].x0 - j.rect.x);
              if (err < bestErr) { bestErr = err; best = line.slice(i, k); }
            }
          }
          if (!best) for (const m of sameLetters(pg, line, j.oldText)) { const err = Math.abs(m[0].x0 - j.rect.x); if (err < bestErr) { bestErr = err; best = m; } }
          if (best && bestErr < Math.max(40, j.width * 3)) gs = best;
          else if (j.oldLen && gs.length > j.oldLen) {
            let b0 = 0, e0 = Infinity;
            for (let i = 0; i + j.oldLen <= gs.length; i++) {
              const err = Math.abs(gs[i].x0 - j.rect.x) + Math.abs(gs[i + j.oldLen - 1].x1 - (j.rect.x + j.rect.width));
              if (err < e0) { e0 = err; b0 = i; }
            }
            gs = gs.slice(b0, b0 + j.oldLen);
          }
        }
        gs = gs.filter((g) => !taken.has(g)); // a letter belongs to one match
        const expected = Math.max(1, Math.round(j.width / Math.max(1, j.size * 0.5)) * 0.4);
        if (gs.length < expected) continue;
        if (gs.every((g) => pg.shows.get(g.op)?.invisible)) {
          // an invisible layer (OCR over a scan): what you see is the image. Drop the hidden words;
          // the fallback below covers the image text and draws the new text visibly.
          for (const g of gs) {
            if (!edit.remove.has(g.op)) edit.remove.set(g.op, new Set());
            edit.remove.get(g.op)!.add(g.idx);
            removedGlyphs++;
          }
          j.scan = true;
          if (j.text) scanned++;
          continue;
        }
        for (const g of gs) taken.add(g);
        found.set(j, gs);
      }
      // lines: group the jobs that carry new text by baseline
      const lineJobs = new Map<number, Job[]>();
      for (const j of pageJobs) if (found.has(j)) { const key = Math.round(j.baseline * 2); lineJobs.set(key, [...(lineJobs.get(key) ?? []), j]); }
      const draws: { job: Job; x: number; size: number }[] = [];
      for (const group of lineJobs.values()) {
        group.sort((a, b) => a.rect.x - b.rect.x);
        const size0 = group[0].size, base = group[0].baseline;
        const line = pg.glyphs.filter((g) => g.upright && Math.abs(g.baseline - base) < Math.max(1.5, size0 * 0.4)).sort((a, b) => a.x0 - b.x0);
        // match spans and their new widths
        const spans = await Promise.all(group.map(async (j) => {
          const gs = found.get(j)!;
          const x0 = Math.min(...gs.map((g) => g.x0)), x1 = Math.max(...gs.map((g) => g.x1));
          let w = 0;
          if (j.text) { const font = await resolveFont(doc, fonts, { family: j.family, bold: j.bold, italic: j.italic }, j.text); w = font.widthOfTextAtSize(j.text, j.size); }
          return { j, gs: new Set(gs), x0, x1, newW: w };
        }));
        // the text segment the matches live in (a column / table cell): no big gaps
        const firstX = spans[0].x0;
        let segEnd = Math.max(...spans.map((sp) => sp.x1));
        let prevX1 = segEnd;
        for (const g of line) {
          if (g.x0 < segEnd - 0.1) continue;
          if (g.x0 - prevX1 > Math.max(6, size0 * 1.2)) break;
          prevX1 = g.x1;
          segEnd = Math.max(segEnd, g.x1);
        }
        // a word written over the start of the next one (an earlier edit that did not move the line): make room for the space again
        const blank = (g: Glyph) => !!pg.shows.get(g.op)?.font.isSpace?.(g.code);
        const room = spans.map((sp) => {
          const after = line.filter((g) => !sp.gs.has(g) && (g.x0 + g.x1) / 2 >= sp.x1 - 0.1), word = after.find((g) => !blank(g));
          return word && word.x0 < sp.x1 - 0.1 && after.some((g) => blank(g) && g.x0 < word.x1) ? sp.x1 - word.x0 + size0 * 0.28 : 0;
        });
        let deltas = spans.map((sp, i) => sp.newW - (sp.x1 - sp.x0) + room[i]);
        let scale = 1;
        // word spaces after the first match that may be tightened (justified text keeps its edge)
        const spaceCut = new Map<Glyph, number>();
        if (fit === 'reflow') {
          const near = pg.glyphs.filter((g) => g.upright && Math.abs(g.baseline - base) < size0 * 8 && g.x0 < segEnd && g.x1 > firstX);
          let colRight = Math.max(segEnd, ...near.map((g) => g.x1));
          // the segment ends the line: it may grow up to the page's right margin (mirroring the left one)
          if (!line.some((g) => g.x0 > segEnd + 0.5)) {
            const left = Math.min(...pg.glyphs.filter((g) => g.upright).map((g) => g.x0));
            const pw = pageFrame(page).width;
            if (Number.isFinite(left) && left < pw / 3) colRight = Math.max(colRight, pw - left);
          }
          const total = deltas.reduce((a, b) => a + b, 0);
          const allowed = Math.max(0, colRight - segEnd);
          let deficit = total - allowed;
          if (deficit > 0.5) {
            const matched = new Set(spans.flatMap((sp) => [...sp.gs]));
            const spaces = line.filter((g) => g.x0 > firstX && g.x1 <= segEnd + 0.1 && !matched.has(g) && !!pg.shows.get(g.op)?.font.isSpace?.(g.code));
            const give = spaces.reduce((a, g) => a + (g.x1 - g.x0) * 0.45, 0);
            const take = Math.min(deficit, give);
            if (take > 0) for (const g of spaces) spaceCut.set(g, ((g.x1 - g.x0) * 0.45 * take) / give);
            deficit -= take;
          }
          if (deficit > 0.5) {
            const allowed2 = allowed + [...spaceCut.values()].reduce((a, b) => a + b, 0);
            const oldW = spans.reduce((a, sp) => a + (sp.x1 - sp.x0), 0), newW = spans.reduce((a, sp) => a + sp.newW, 0);
            scale = Math.max(0.85, (oldW + allowed2) / Math.max(1, newW));
            deltas = spans.map((sp, i) => sp.newW * scale - (sp.x1 - sp.x0) + room[i]);
          }
          if (scale < 0.999 || spaceCut.size) squeezed++;
          const over = deltas.reduce((a, b) => a + b, 0) - [...spaceCut.values()].reduce((a, b) => a + b, 0) - allowed;
          if (over > 1) overflows.push(`p${group[0].page} "${group.map((j) => j.text).join('", "')}" (${Math.round(over)} pt)`);
        } else {
          // no reflow: the new text keeps to the old width (shrink) or runs over (overflow)
          deltas = spans.map(() => 0);
        }
        // remove matched glyphs
        for (const sp of spans) for (const g of sp.gs) {
          if (!edit.remove.has(g.op)) edit.remove.set(g.op, new Set());
          edit.remove.get(g.op)!.add(g.idx);
          removedGlyphs++;
        }
        // desired shift of every glyph on the line: the sum of the deltas of matches before it, inside the segment
        const cutBefore = (x: number) => { let c = 0; for (const [g, v] of spaceCut) if (g.x1 <= x + 0.1) c += v; return c; };
        if (fit === 'reflow' && (deltas.some((d) => Math.abs(d) > 0.01) || spaceCut.size)) {
          reflowLines++;
          const want = new Map<Glyph, number>();
          for (const g of line) {
            if (g.x0 < firstX - 0.1 || g.x0 > segEnd + 0.1) continue;
            let d = 0;
            spans.forEach((sp, i) => { if (!sp.gs.has(g) && (g.x0 + g.x1) / 2 >= sp.x1 - 0.1) d += deltas[i]; });
            d -= cutBefore(g.x0);
            if (d) want.set(g, d);
          }
          // insert shifts op by op; a shift carries over to the next op only when no positioning operator intervenes
          let carry = 0;
          let lastShowOp = -1;
          const opsOrder = [...new Set(line.map((g) => g.op))].sort((a, b) => a - b);
          for (const k of opsOrder) {
            if (lastShowOp >= 0 && pg.ops.slice(lastShowOp + 1, k).some((x) => /^(Td|TD|Tm|T\*|BT|ET|'|")$/.test(x.op))) carry = 0;
            const info = pg.shows.get(k)!;
            for (const g of info.glyphs) {
              const onLine = line.includes(g);
              const d = onLine ? want.get(g) ?? 0 : carry;
              if (Math.abs(d - carry) > 0.01) {
                if (!edit.shift.has(k)) edit.shift.set(k, new Map());
                edit.shift.get(k)!.set(g.idx, d - carry);
                carry = d;
              }
            }
            lastShowOp = k;
          }
        }
        let acc = 0;
        spans.forEach((sp, i) => {
          if (sp.j.text) {
            let size = sp.j.size * scale;
            if (fit === 'shrink' && sp.newW > (sp.x1 - sp.x0) * 1.08 && sp.newW > 0) { size = Math.max(sp.j.size * 0.6, sp.j.size * (((sp.x1 - sp.x0) * 1.08) / sp.newW)); shrunk++; }
            draws.push({ job: sp.j, x: sp.x0 + acc - cutBefore(sp.x0) + side * (sp.x1 - sp.x0 - sp.newW * (size / sp.j.size)), size });
          }
          acc += deltas[i];
          handled.add(sp.j);
        });
      }
      if (edit.remove.size) {
        // the new text goes inside the text run it replaces, so text extraction keeps the reading order
        edit.insert = new Map();
        const f = pageFrame(page);
        for (const d of draws) {
          const gs = [...(found.get(d.job) ?? [])].sort((p, q) => p.op - q.op || p.idx - q.idx);
          // after anything painted between its letters, so that nothing lies over it
          let from = 0;
          for (let i = 1; i < gs.length; i++) if (gs[i].op > gs[i - 1].op + 1 && pg.ops.slice(gs[i - 1].op + 1, gs[i].op).some((x) => /^(f|F|f\*|B|B\*|b|b\*|Do|sh|BI|EI)$/.test(x.op))) from = i;
          const at = gs[from];
          const info = at ? pg.shows.get(at.op) : undefined;
          const font = await resolveFont(doc, fonts, { family: d.job.family, bold: d.job.bold, italic: d.job.italic }, d.job.text);
          const key = page.node.newFontDictionary('UstaR', font.ref);
          const ink = o.color ?? hex(d.job.ink);
          const c = toRgb(ink);
          const n = (v: number) => (Math.round(v * 10000) / 10000).toString();
          const p = f.toUser(d.x, d.job.baseline);
          const rad = (f.rotation * Math.PI) / 180;
          const userTm: Matrix = [Math.cos(rad), Math.sin(rad), -Math.sin(rad), Math.cos(rad), p.x, p.y];
          if (at && info && Number.isFinite(at.lineX)) {
            const tm = mul(userTm, invert(info.ctm));
            const ops = `/${key.decodeText()} ${n(d.size)} Tf ${n(c.red)} ${n(c.green)} ${n(c.blue)} rg 0 Tc 0 Tw 100 Tz 0 Ts ${tm.map(n).join(' ')} Tm ${font.encodeText(d.job.text).toString()} Tj`;
            if (!edit.insert.has(at.op)) edit.insert.set(at.op, new Map());
            edit.insert.get(at.op)!.set(at.idx, ops);
          } else {
            await drawNew(page, d.job, d.x, d.size);
            report.pop();
          }
          report.push({ page: d.job.page, text: d.job.text, rect: d.job.rect, font: font.name, size: Math.round(d.size * 10) / 10, color: ink });
        }
        setPageContent(doc, page, rewriteGlyphs(pg, edit));
      }
    }
  }
  // fallback (text in unusual fonts or see-through forms, secure mode…): cover and draw
  for (const j of jobs) {
    if (handled.has(j)) continue;
    const page = doc.getPage(j.page - 1);
    const f = pageFrame(page);
    if (j.scan) {
      // a scan: cover the word image itself and draw the new text at the size and weight seen in the image
      if (!j.text) continue; // continuation lines are inside the first one's ink box or left alone
      const ink = j.box;
      const box = ink ? { x: ink.x0 - 0.8, y: ink.top - 0.8, width: ink.x1 - ink.x0 + 1.6, height: ink.bottom - ink.top + 1.6 } : j.rect;
      const bold = j.bold || (ink ? ink.density > 0.3 : false);
      const font = await resolveFont(doc, fonts, { family: j.family, bold, italic: j.italic }, j.text);
      // the old capitals reach from the top of the ink to the baseline: match the new cap height to it
      const capH = font.heightAtSize(1, { descender: false }) || 0.72;
      let size = ink ? Math.max(4, (j.baseline - ink.top) / capH) : j.size;
      if (!Number.isFinite(size) || size > j.size * 2.5) size = j.size;
      const room = ink ? Math.max(ink.x1, ink.right - size * 0.4) - ink.x0 : j.width;
      const w = font.widthOfTextAtSize(j.text, size);
      if (fit !== 'overflow' && w > room && room > 0) { size = Math.max(size * 0.6, size * (room / w)); shrunk++; }
      const nw = font.widthOfTextAtSize(j.text, size);
      const cov = { ...box, width: Math.max(box.width, nw + 1.6) };
      const [ux1, uy1, ux2, uy2] = f.rectToUser(cov.x, cov.y, cov.width, cov.height);
      page.drawRectangle({ x: ux1, y: uy1, width: ux2 - ux1, height: uy2 - uy1, color: rgb(j.bg[0] / 255, j.bg[1] / 255, j.bg[2] / 255) });
      await drawNew(page, { ...j, bold }, ink ? ink.x0 : j.rect.x, size);
      continue;
    }
    // cover: a little larger than the glyph box so anti-aliased edges vanish
    const cover = { x: j.rect.x - 0.3, y: j.rect.y - 0.6, width: j.rect.width + 0.6, height: j.rect.height + 0.8 };
    const [ux1, uy1, ux2, uy2] = f.rectToUser(cover.x, cover.y, cover.width, cover.height);
    page.drawRectangle({ x: ux1, y: uy1, width: ux2 - ux1, height: uy2 - uy1, color: rgb(j.bg[0] / 255, j.bg[1] / 255, j.bg[2] / 255) });
    if (!j.text) continue;
    const font = await resolveFont(doc, fonts, { family: j.family, bold: j.bold, italic: j.italic }, j.text);
    let size = j.size;
    const w = font.widthOfTextAtSize(j.text, size);
    if (fit !== 'overflow' && w > j.width * 1.08 && j.width > 0) { size = Math.max(j.size * 0.6, size * ((j.width * 1.08) / w)); shrunk++; }
    await drawNew(page, j, j.rect.x + 0.3 + side * (j.width - font.widthOfTextAtSize(j.text, size)), size);
  }
  const covered = jobs.filter((j) => !handled.has(j) && j.text).length - scanned;
  return {
    bytes: await save(doc), replaced: report.length, matches: report,
    effects: { rotated, direct: jobs.filter((j) => handled.has(j) && j.text).length, covered: Math.max(0, covered), scanned, shrunk, reflowLines, squeezed, overflows: overflows.length },
    note: [
      o.secure ? 'The original text was removed (affected pages were redacted to an image, with the new text drawn on top).' : '',
      removedGlyphs ? `The old text was removed from the page content (${removedGlyphs} glyphs).` : '',
      reflowLines ? `The rest of ${reflowLines} line(s) moved to follow the new text${squeezed ? ` (${squeezed} condensed slightly to stay inside the column)` : ''}.` : '',
      overflows.length ? `Too long for its line, runs past the column edge: ${overflows.join('; ')} — use a shorter replacement or edit the paragraph with redact + add_text.` : '',
      rotated ? (o.secure ? `⚠ ${rotated} match(es) are in rotated text: the old text was removed with its whole run, but the new text was NOT written there (add it with add_text, rotated).` : `⚠ ${rotated} match(es) are in rotated text and were left as they are (replace_text cannot write rotated text): cover them with whiteout and write the new text with add_text.`) : '',
      scanned ? `${scanned} match(es) are on a scanned page (an invisible OCR layer over an image): the image text was covered with its background colour and the new text drawn on top.` : '',
      covered > 0 && !o.secure ? `${covered} match(es) are in text UstaPDF cannot edit directly (an unusual font, or a see-through or tagged form XObject): they were covered with their background colour; the old text is still in the file (secure=true removes it).` : '',
    ].filter(Boolean).join(' '),
  };
}

/* ------------------------------------------------------------------ visual compare */

export interface VisualDiffPage { page: number; changedPercent: number; regions: Rect[]; sizeDiffers?: boolean; onlyIn?: 'a' | 'b' }

export async function compareVisual(engine: Engine | undefined, a: Uint8Array, b: Uint8Array, o: { pages?: string; dpi?: number; threshold?: number; overlay?: boolean } = {}): Promise<{ identical: boolean; pages: VisualDiffPage[]; overlays: { page: number; png: Uint8Array }[] }> {
  const e = needPixels(engine);
  const na = await e.pageCount(a), nb = await e.pageCount(b);
  const dpi = o.dpi ?? 72;
  const thr = (o.threshold ?? 0.1) * 255 * 3;
  const pages: VisualDiffPage[] = [];
  const overlays: { page: number; png: Uint8Array }[] = [];
  for (const i of parsePages(o.pages, Math.max(na, nb))) {
    const p = i + 1;
    if (p > na || p > nb) { pages.push({ page: p, changedPercent: 100, regions: [], onlyIn: p > na ? 'b' : 'a' }); continue; }
    const pa = await e.renderPixels(a, p, { dpi, maxPixels: 3000 });
    const pb = await e.renderPixels(b, p, { dpi, maxPixels: 3000 });
    const W = Math.min(pa.width, pb.width), H = Math.min(pa.height, pb.height);
    const sizeDiffers = Math.abs(pa.pageWidth - pb.pageWidth) > 0.5 || Math.abs(pa.pageHeight - pb.pageHeight) > 0.5;
    // diff mask on a coarse grid of cells, then merge neighbouring cells into regions
    const cell = Math.max(4, Math.round(dpi / 9));
    const gw = Math.ceil(W / cell), gh = Math.ceil(H / cell);
    const grid = new Uint8Array(gw * gh);
    let changed = 0;
    const out = o.overlay ? new Uint8Array(W * H * 4) : undefined;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const ia = (y * pa.width + x) * 4, ib = (y * pb.width + x) * 4;
      const d = Math.abs(pa.data[ia] - pb.data[ib]) + Math.abs(pa.data[ia + 1] - pb.data[ib + 1]) + Math.abs(pa.data[ia + 2] - pb.data[ib + 2]);
      const o4 = (y * W + x) * 4;
      if (d > thr) {
        changed++;
        grid[Math.floor(y / cell) * gw + Math.floor(x / cell)] = 1;
        if (out) {
          // red = removed/changed in B (dark in A), green = added in B
          const darkA = pa.data[ia] + pa.data[ia + 1] + pa.data[ia + 2] < pb.data[ib] + pb.data[ib + 1] + pb.data[ib + 2];
          out[o4] = darkA ? 220 : 0; out[o4 + 1] = darkA ? 30 : 160; out[o4 + 2] = darkA ? 30 : 60; out[o4 + 3] = 255;
        }
      } else if (out) {
        // faded B as context
        const g = 255 - (255 - (pb.data[ib] + pb.data[ib + 1] + pb.data[ib + 2]) / 3) * 0.25;
        out[o4] = out[o4 + 1] = out[o4 + 2] = g; out[o4 + 3] = 255;
      }
    }
    const regions: Rect[] = [];
    const seen = new Uint8Array(gw * gh);
    for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
      const k = gy * gw + gx;
      if (!grid[k] || seen[k]) continue;
      let x0 = gx, x1 = gx, y0 = gy, y1 = gy;
      const stack = [k];
      seen[k] = 1;
      while (stack.length) {
        const c = stack.pop()!;
        const cx = c % gw, cy = Math.floor(c / gw);
        x0 = Math.min(x0, cx); x1 = Math.max(x1, cx); y0 = Math.min(y0, cy); y1 = Math.max(y1, cy);
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
          const nx = cx + dx, ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
          const nk = ny * gw + nx;
          if (grid[nk] && !seen[nk]) { seen[nk] = 1; stack.push(nk); }
        }
      }
      const s = pa.scale;
      regions.push({ x: Math.round((x0 * cell) / s), y: Math.round((y0 * cell) / s), width: Math.round(((x1 - x0 + 1) * cell) / s), height: Math.round(((y1 - y0 + 1) * cell) / s) });
    }
    const pct = Math.round((changed / (W * H)) * 10000) / 100;
    pages.push({ page: p, changedPercent: pct, regions: regions.slice(0, 50), ...(sizeDiffers ? { sizeDiffers } : {}) });
    if (out && (changed || sizeDiffers)) overlays.push({ page: p, png: encodePng(W, H, out, 4) });
  }
  return { identical: pages.every((p) => p.changedPercent === 0 && !p.sizeDiffers && !p.onlyIn), pages, overlays };
}
