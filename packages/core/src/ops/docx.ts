/*
 * PDF → Word that looks like the page and stays a document: paragraphs, headings, lists and tables that
 * flow and can be edited, in the type, size, colour and place they have on the page.
 *
 *  - Text flows. Each paragraph gets the space over it that brings it to its place on the page.
 *  - What is not text (pictures, drawings, coloured areas) is taken from the page drawn without its
 *    text, and stands where it stood: in the flow when nothing is beside it, behind the text otherwise.
 *  - Text that belongs to a picture (labels), runs sideways or stands beside the flow gets a text box.
 */
import type { Engine, PagePixels, PageText, Rect, Rule, TextItem } from '../engine.js';
import { faceStyle, PdfToolError } from '../util.js';
import { zipSync, strToU8 } from 'fflate';
import { PDFDict, PDFName, PDFNumber, type PDFDocument } from '@cantoo/pdf-lib';
import { loadToRead } from './common.js';
import { esc } from './binary.js';
import { fillColor, pageGlyphs, type PageGlyphs } from './glyphs.js';
import { findFigures, type Figure } from './figure.js';
import { findFormulas, findInline, mathInline, mathPara, readFormula, type FormulaRow, type FormulaZone, type InlineFormula } from './formula.js';
import { FONT_MEASURES, LETTERS } from './fontmeasures.js';
import { analysePages, buildLines, detectTables, joinLines, pageLayout, segmentsOf, vocabulary, type LayoutBlock, type Line, type PageAnalysis, type Table } from './structure.js';

/* ------------------------------------------------------------------ type */

/** Height of a line over and under the baseline, in font sizes, as Word sets it. */
const metrics = (font: string): [number, number] => { const m = FONT_MEASURES[font]; return m ? [m.up, m.down] : [0.93, 0.24]; };
/** Fonts that come with Windows or Office: they keep their name. Any other is written as the one Word would have to take instead, so that lines are measured in the type they are set in. */
const OFFICE = new Map([...Object.keys(FONT_MEASURES), 'Book Antiqua', 'Century', 'Century Schoolbook', 'Franklin Gothic Book', 'Franklin Gothic Medium', 'Franklin Gothic Demi', 'Lucida Sans', 'Lucida Sans Unicode', 'Lucida Console', 'Lucida Bright', 'Impact', 'Microsoft Sans Serif', 'Aptos Display', 'Aptos Narrow', 'Calibri Light', 'Segoe UI Light', 'Segoe UI Semibold', 'Perpetua', 'Rockwell', 'Baskerville Old Face', 'Tw Cen MT', 'Sylfaen', 'Bahnschrift', 'Cascadia Code', 'Cascadia Mono', 'MS Gothic', 'MS Mincho', 'Yu Gothic', 'Yu Mincho', 'SimSun', 'Microsoft YaHei', 'Malgun Gothic'].map((n) => [n.replace(/ /g, '').toLowerCase(), n]));
const KNOWN: [RegExp, string][] = [[/^times/i, 'Times New Roman'], [/^(helvetica|arial|liberationsans|nimbussans)(?!.*narrow)/i, 'Arial'], [/^(courier|liberationmono)/i, 'Courier New'], [/^(calibri|carlito)/i, 'Calibri'], [/^(cambria|caladea)/i, 'Cambria'],
  [/^liberationserif/i, 'Times New Roman'], [/^comicsans/i, 'Comic Sans MS'], [/^trebuchet/i, 'Trebuchet MS'], [/^segoeui/i, 'Segoe UI'], [/^(microsoftsansserif)/i, 'Microsoft Sans Serif'], [/^(symbol|wingdings|zapfdingbats)/i, '']];

interface Style { font: string; size: number; bold: boolean; italic: boolean; color: string; under: boolean; rise: 0 | 1 | -1; /** added after each letter, points */ space?: number }
interface Run { text: string; s: Style }

/** (the kind a PDF gives is often wrong; names say more) */
const SERIF = /(?<!sans ?-?)serif|roman|times|nimbus ?rom|georgia|garamond|palat|bookman|bodoni|minion|caslon|baskerville|century(?! gothic)|sabon|bembo|charter|utopia|goudy|didot|merriweather|playfair|libertin|stix|antiqua|^(CM(R|TI|BX|BXTI|SL|CSC|MI|B|SY|EX)|SF(RM|TI|BX|SL)|LM ?Roman)\d*$/i;
const kindOf = (it: TextItem, family: string): 'serif' | 'mono' | 'sans' => (/mono|courier|console|typewriter|^(CMTT|SFTT)\d*$/i.test(family) || it.fontFamily === 'monospace' ? 'mono' : SERIF.test(family) || (it.fontFamily === 'serif' && !/sans/i.test(family)) ? 'serif' : 'sans');

function fontOf(it: TextItem): { font: string; bold: boolean; italic: boolean; /** not a font Word can be counted on to have */ other?: string } {
  const raw = (it.fontName ?? '').replace(/^[A-Z]{6}\+/, '');
  const { bold, italic } = faceStyle(raw);
  const kind = kindOf(it, raw.split(/[-,]/)[0]), plain = { serif: 'Times New Roman', mono: 'Courier New', sans: 'Arial' }[kind];
  const bare = raw.replace(/[\s_]/g, '');
  for (const [re, name] of KNOWN) if (re.test(bare)) return { font: name || plain, bold, italic };
  // TeX faces, resource names and names of codes say nothing Word could look up
  let family = raw.split(/[-,]/)[0].replace(/(PSMT|PS|MT|Std|Pro)$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (family.length < 4 || /^(F\d+|T+\d+|Font ?\d*|g_d\d+.*|CM[A-Z]+\d*|SF[A-Z]{2}\d+|CID.*|Type ?3.*)$/i.test(family) || /\d{3,}/.test(family)) return { font: plain, bold, italic, other: raw.split(/[-,]/)[0] || plain };
  const key = family.replace(/ /g, '').toLowerCase();
  const own = OFFICE.get(key) ?? OFFICE.get(`${key}ms`) ?? OFFICE.get(`${key}mt`);
  return own ? { font: own, bold, italic } : { font: plain, bold, italic, other: family };
}

/** Names of the fonts that lean by their own account though the name does not show it. (The signs of TeX's symbol faces stand upright whatever the file says.) */
function slantedFonts(doc: PDFDocument): Set<string> {
  const out = new Set<string>();
  for (const [, o] of doc.context.enumerateIndirectObjects()) {
    if (!(o instanceof PDFDict)) continue;
    try {
      const name = o.get(PDFName.of('FontName')), angle = o.get(PDFName.of('ItalicAngle'));
      if (!(name instanceof PDFName) || !(angle instanceof PDFNumber) || Math.abs(angle.asNumber()) < 4 || Math.abs(angle.asNumber()) > 45) continue;
      const n = name.decodeText(), bare = n.replace(/^[A-Z]{6}\+/, '');
      if (!faceStyle(bare).italic && !/^(CM|MS|LM|EU)[A-Z]*(SY|EX|AM|BM)|sym|math/i.test(bare)) out.add(n);
    } catch { /* not a font */ }
  }
  return out;
}

/** Signs that many fonts do not have: Word takes them from another one, whose lines are higher. */
const SIGNS = /[\u0250-\u036f\u0370-\u03ff\u1d00-\u1dbf\u2070-\u209f\u2100-\u2bff\u{1d400}-\u{1d7ff}]/u;
const FOREIGN = /[\u0590-\u1cff\u2e80-\ud7ff\uf900-\uffef]/;
const LIKE = { serif: ['Times New Roman', 'Georgia', 'Palatino Linotype', 'Cambria', 'Garamond', 'Bookman Old Style'], sans: ['Arial', 'Calibri', 'Verdana', 'Tahoma', 'Segoe UI', 'Trebuchet MS', 'Arial Narrow'], mono: ['Courier New', 'Consolas'] };

/** Fonts Word is not likely to have are written as one of the same kind that it has, the one whose letters are most nearly as wide. */
function takeFonts(items: TextItem[]): void {
  const by = new Map<string, TextItem[]>();
  for (const i of items) { const f = fontOf(i); if (f.other) { const k = `${kindOf(i, f.other)} ${f.other}`, l = by.get(k); if (l) l.push(i); else by.set(k, [i]); } }
  for (const [k, l] of by) {
    const some = l.filter((i) => i.str.trim().length > 3 && !i.angle && !FOREIGN.test(i.str)).slice(0, 300);
    let best = '', least = Infinity;
    for (const [n, font] of LIKE[k.split(' ')[0] as keyof typeof LIKE].entries()) {
      // (lines are stretched to be justified, never pressed: the narrow ones are as the font is)
      const v = some.map((i) => { const f = fontOf(i); let w = 0; for (const c of i.str) w += advance(c, { ...f, font, size: i.fontSize, color: '', under: false, rise: 0 }) ?? i.width / i.str.length; return i.width / w; }).filter(Number.isFinite).sort((a, b) => a - b);
      const off = v.length ? Math.abs(Math.log(v[Math.floor(v.length * 0.3)])) + (n ? 0.02 : 0) : n;
      if (off < least) { least = off; best = font; }
    }
    for (const i of l) { const f = fontOf(i); i.fontName = `${best}-${f.bold ? 'Bold' : ''}${f.italic ? 'Italic' : ''}`; }
  }
}

/** Signs of the symbol fonts of Windows, which are written with codes of their own. */
const PI: Record<string, string> = { '\uf0b7': '•', '\uf0a7': '▪', '\uf0d8': '➢', '\uf0fc': '✓', '\uf06f': '□', '\uf0a8': '□', '\uf0fe': '☑', '\uf076': '❖', '\uf0e0': '→', '\uf02d': '−' };
const clean = (s: string) => s.replace(/[\uf000-\uf0ff]/g, (c) => PI[c] ?? c);

/* ------------------------------------------------------------------ the page without its text */

const hex = (r: number, g: number, b: number) => [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('').toUpperCase();
const rgbAt = (p: PagePixels, x: number, y: number) => { const i = (Math.max(0, Math.min(p.height - 1, y)) * p.width + Math.max(0, Math.min(p.width - 1, x))) * 4; return [p.data[i], p.data[i + 1], p.data[i + 2]]; };
const apart = (a: number[], b: number[]) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
const box = (p: PagePixels, r: Rect) => ({ x0: Math.max(0, Math.floor(r.x * p.scale)), y0: Math.max(0, Math.floor(r.y * p.scale)), x1: Math.min(p.width, Math.ceil((r.x + r.width) * p.scale)), y1: Math.min(p.height, Math.ceil((r.y + r.height) * p.scale)) });

/** A small sign drawn before a line, with nothing else beside it: a bullet. */
function drawnBullet(p: PagePixels, l: Line, items: TextItem[]): { x: number; sign: string; area: Rect } | undefined {
  const room: Rect = { x: l.x0 - Math.max(16, l.fontSize * 2), y: l.y, width: Math.max(16, l.fontSize * 2) - 1.2, height: l.height }, b = box(p, room);
  let x0 = Infinity, x1 = -1, y0 = Infinity, y1 = -1;
  for (let y = b.y0; y < b.y1; y++) for (let x = b.x0; x < b.x1; x++) { const c = rgbAt(p, x, y); if (c[0] + c[1] + c[2] < 600) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } }
  if (x1 < 0 || x0 <= b.x0 || y0 <= b.y0 || y1 >= b.y1 - 1 || x1 >= b.x1 - 1) return undefined;
  const w = (x1 - x0 + 1) / p.scale, h = (y1 - y0 + 1) / p.scale, most = Math.max(3, l.fontSize * 0.6);
  if (w > most || h > most || w < 0.8 || h < 0.8 || w / h > 1.8 || h / w > 1.8) return undefined;
  if (items.some((i) => i.str.trim() && i.x < l.x0 - 1 && right(i) > room.x && i.y < l.y + l.height && bottom(i) > l.y)) return undefined;
  const mid = rgbAt(p, (x0 + x1) >> 1, (y0 + y1) >> 1), corner = rgbAt(p, x0, y0), dark = (c: number[]) => c[0] + c[1] + c[2] < 600;
  return { x: x0 / p.scale, sign: !dark(mid) ? '◦' : dark(corner) && w > 2 ? '▪' : '•', area: { x: x0 / p.scale - 1, y: y0 / p.scale - 1, width: w + 2, height: h + 2 } };
}

/** The colour most of an area has, and which share of it has that colour. */
function mainColor(p: PagePixels, r: Rect): { rgb: number[]; share: number } {
  const b = box(p, r), n = new Map<number, number>();
  const step = Math.max(1, Math.floor(Math.sqrt(((b.x1 - b.x0) * (b.y1 - b.y0)) / 4000)));
  let all = 0, best = 0, most = 0xffffff;
  for (let y = b.y0; y < b.y1; y += step) for (let x = b.x0; x < b.x1; x += step) {
    const c = rgbAt(p, x, y), k = (c[0] << 16) | (c[1] << 8) | c[2], v = (n.get(k) ?? 0) + 1;
    n.set(k, v); all++;
    if (v > best) { best = v; most = k; }
  }
  return { rgb: [most >> 16, (most >> 8) & 255, most & 255], share: all ? best / all : 0 };
}
const WHITE = [255, 255, 255];
const pale = (c: number[]) => apart(c, WHITE) < 12;

/** Work a page may cost beyond reading it: a file made to hang the program gets a plainer result, not hours. */
class Limit {
  constructor(private left: number) {}
  take(n: number): boolean { if (!(this.left >= n)) return false; this.left -= n; return true; }
}

/** Rules by where they lie, so that an edge asks only those near it. */
class RuleIndex {
  private at = new Map<number, Rule[]>();
  constructor(rules: Rule[]) { for (const r of rules) { const f = r.y2 - r.y1 < r.x2 - r.x1, k = this.key(f, f ? r.y1 : r.x1), l = this.at.get(k); if (l) { if (l.length < 2000) l.push(r); } else this.at.set(k, [r]); } }
  private key(flat: boolean, v: number) { return Math.floor(v / 3) * 2 + (flat ? 1 : 0); }
  near(flat: boolean, v: number): Rule[] { const c = Math.floor(v / 3); return [c - 1, c, c + 1].flatMap((k) => this.at.get(k * 2 + (flat ? 1 : 0)) ?? []); }
}

/** Colour of a piece of text: the pixel its removal changed most; undefined when removing it changed nothing (it is not seen). */
function seenColor(full: PagePixels, bare: PagePixels, it: Rect): string | undefined {
  const b = box(full, it);
  let best = 60, at: number[] | undefined;
  for (let y = b.y0; y < b.y1; y++) for (let x = b.x0; x < b.x1; x++) {
    const c = rgbAt(full, x, y), d = apart(c, rgbAt(bare, x, y));
    if (d > best) { best = d; at = c; }
  }
  // (thin strokes never reach their full colour in the picture: nearly black is black)
  return at && (Math.max(...at) < 90 ? '000000' : hex(at[0], at[1], at[2]));
}

/** Is there anything of this text on the page? What a picture's frame cuts off, or what is under something else, leaves no trace. */
function leavesInk(full: PagePixels, bare: PagePixels, it: Rect, others: Rect[] = []): boolean {
  const b = box(full, { x: it.x - 1, y: it.y - 1, width: it.width + 2, height: it.height + 2 });
  // (where other lettering crosses it nothing can be told; if that is nearly everywhere, it stays)
  const over = others.map((o) => box(full, { x: o.x - 1, y: o.y - 1, width: o.width + 2, height: o.height + 2 }));
  let free = 0;
  for (let y = b.y0; y < b.y1; y++) for (let x = b.x0; x < b.x1; x++) {
    if (over.some((o) => x >= o.x0 && x < o.x1 && y >= o.y0 && y < o.y1)) continue;
    if (apart(rgbAt(full, x, y), rgbAt(bare, x, y)) > 10) return true;
    free++;
  }
  const h = b.y1 - b.y0;
  return free < Math.max(h * (b.x1 - b.x0) * 0.15, h * h * 1.5);
}

/** Nothing but fields of one colour, one over the other: the shading of rows. */
function fieldsOnly(p: PagePixels, r: Rect): boolean {
  const b = box(p, r);
  let plain = 0, n = 0;
  for (let y = b.y0 + 1; y < b.y1 - 1; y += Math.max(1, (b.y1 - b.y0) >> 7)) {
    const c = rgbAt(p, b.x0 + 2, y); let odd = 0, all = 0;
    for (let x = b.x0 + 2; x < b.x1 - 2; x += Math.max(1, (b.x1 - b.x0) >> 8)) { all++; if (apart(rgbAt(p, x, y), c) > 24) odd++; }
    n++; if (odd < all * 0.02) plain++;
  }
  return plain > n * 0.8;
}

/** Areas of the page, without its text, that are not empty: pictures, drawings, coloured fields, lines. */
export function inkAreas(p: PagePixels, skip: Rect[]): Rect[] {
  const cell = Math.max(2, Math.round(2.5 * p.scale)), W = Math.ceil(p.width / cell), H = Math.ceil(p.height / cell), on = new Uint8Array(W * H);
  const out: Rect[] = [];
  const no = new Uint8Array(p.width * p.height);
  for (const r of skip) { const b = box(p, r); for (let y = b.y0; y < b.y1; y++) no.fill(1, y * p.width + b.x0, y * p.width + Math.max(b.x0, b.x1)); }
  for (let y = 0; y < p.height; y++) for (let x = 0, i = y * p.width; x < p.width; x++, i++) if (!no[i] && p.data[i * 4] + p.data[i * 4 + 1] + p.data[i * 4 + 2] < 745) on[Math.floor(y / cell) * W + Math.floor(x / cell)] = 1;
  const reach = Math.max(1, Math.round((6 * p.scale) / cell)), seen = new Uint8Array(W * H);
  for (let s = 0; s < on.length; s++) {
    if (!on[s] || seen[s]) continue;
    let x0 = W, x1 = 0, y0 = H, y1 = 0;
    const todo = [s];
    seen[s] = 1;
    while (todo.length) {
      const k = todo.pop()!, cx = k % W, cy = (k - cx) / W;
      if (cx < x0) x0 = cx; if (cx > x1) x1 = cx; if (cy < y0) y0 = cy; if (cy > y1) y1 = cy;
      for (let y = Math.max(0, cy - reach); y <= Math.min(H - 1, cy + reach); y++) for (let x = Math.max(0, cx - reach); x <= Math.min(W - 1, cx + reach); x++) { const q = y * W + x; if (on[q] && !seen[q]) { seen[q] = 1; todo.push(q); } }
    }
    // exactly round the ink
    let ax = p.width, bx = 0, ay = p.height, by = 0;
    for (let y = y0 * cell; y < Math.min(p.height, (y1 + 1) * cell); y++) for (let x = x0 * cell; x < Math.min(p.width, (x1 + 1) * cell); x++) {
      const i = y * p.width + x;
      if (no[i] || p.data[i * 4] + p.data[i * 4 + 1] + p.data[i * 4 + 2] >= 745) continue;
      if (x < ax) ax = x; if (x >= bx) bx = x + 1; if (y < ay) ay = y; if (y >= by) by = y + 1;
    }
    if (bx > ax && by > ay) out.push({ x: ax / p.scale, y: ay / p.scale, width: (bx - ax) / p.scale, height: (by - ay) / p.scale });
  }
  // areas that lie in one another are one
  out.sort((a, b) => b.width * b.height - a.width * a.height);
  const kept: Rect[] = [];
  for (const r of out) if (Math.max(r.width, r.height) >= 4 && !kept.some((k) => r.x >= k.x - 1 && r.y >= k.y - 1 && r.x + r.width <= k.x + k.width + 1 && r.y + r.height <= k.y + k.height + 1)) kept.push(r);
  return kept;
}

/* ------------------------------------------------------------------ writing */

// (Word calls a file damaged when a measure is out of its range: 22 inches for sizes and places)
const within = (v: number, most: number) => (Number.isFinite(v) ? Math.max(-most, Math.min(most, Math.round(v))) : 0);
const tw = (pt: number) => within(pt * 20, 31680);
const emu = (pt: number) => within(pt * 12700, 31680 * 635);
const same = (a: Style, b: Style) => a.font === b.font && a.size === b.size && a.bold === b.bold && a.italic === b.italic && a.color === b.color && a.under === b.under && a.rise === b.rise && (a.space ?? 0) === (b.space ?? 0);

function rPr(s: Style, base: Style): string {
  const f = esc(s.font);
  return (s.font !== base.font ? `<w:rFonts w:ascii="${f}" w:hAnsi="${f}" w:eastAsia="${f}" w:cs="${f}"/>` : '')
    + (s.bold !== base.bold ? `<w:b${s.bold ? '' : ' w:val="0"'}/><w:bCs${s.bold ? '' : ' w:val="0"'}/>` : '') + (s.italic !== base.italic ? `<w:i${s.italic ? '' : ' w:val="0"'}/><w:iCs${s.italic ? '' : ' w:val="0"'}/>` : '')
    + (s.color !== base.color ? `<w:color w:val="${s.color}"/>` : '') + (s.space ? `<w:spacing w:val="${Math.round(s.space * 20)}"/>` : '') + (s.size !== base.size ? `<w:sz w:val="${Math.round(s.size * 2)}"/><w:szCs w:val="${Math.round(s.size * 2)}"/>` : '')
    + (s.under ? '<w:u w:val="single"/>' : '') + (s.rise ? `<w:vertAlign w:val="${s.rise > 0 ? 'superscript' : 'subscript'}"/>` : '');
}
/** Signs that stand for the formulas within the text of a page, each for one. */
const HELD = 0xe900, HELD_IN = /([\ue900-\uebff])/;
const runXml = (r: Run, base: Style, held?: Map<string, string>): string => {
  if (held?.size && HELD_IN.test(r.text)) return r.text.split(HELD_IN).filter(Boolean).map((t) => held.get(t) ?? runXml({ ...r, text: t }, base)).join('');
  const p = rPr(r.s, base);
  return `<w:r>${p ? `<w:rPr>${p}</w:rPr>` : ''}${clean(r.text).split(/([\t\n\u00ad])/).filter(Boolean).map((t) => (t === '\t' ? '<w:tab/>' : t === '\n' ? '<w:br/>' : t === '\u00ad' ? '<w:softHyphen/>' : `<w:t xml:space="preserve">${esc(t)}</w:t>`)).join('')}</w:r>`;
};

type Align = 'left' | 'center' | 'right' | 'both';
interface Tab { at: number; right?: boolean; dots?: boolean }
interface Para { runs: Run[]; align: Align; /** indents from the edges of the column, points */ left: number; right: number; first: number; before: number; /** distance of its lines as a multiple of the font's own */ line: number; /** distance of its lines in points, whatever font Word finds for them */ exact?: number; /** …or more, where a picture in it needs it */ least?: boolean; tabs?: Tab[]; heading?: number; bullet?: string; breakBefore?: boolean; shade?: string; keep?: string }

class Writer {
  media: { name: string; data: Uint8Array }[] = [];
  bullets: string[] = [];
  /** what the signs that stand for formulas are written as */
  held = new Map<string, string>();
  /** …and how high they are */
  highs = new Map<string, number>();
  id = 1;
  constructor(public base: Style, public headings: Map<number, Style>) {}

  para(p: Para, sect = ''): string {
    const base = p.heading ? this.headings.get(p.heading) ?? this.base : this.base;
    if (p.bullet && !this.bullets.includes(p.bullet)) this.bullets.push(p.bullet);
    const ind = [p.left ? ` w:left="${tw(p.left)}"` : '', p.right ? ` w:right="${tw(p.right)}"` : '', p.first > 0.2 ? ` w:firstLine="${tw(p.first)}"` : p.first < -0.2 ? ` w:hanging="${tw(-p.first)}"` : ''].join('');
    const line = Math.round(240 * p.line);
    return `<w:p><w:pPr>${p.heading ? `<w:pStyle w:val="Heading${p.heading}"/>` : ''}${p.breakBefore ? '<w:pageBreakBefore/>' : ''}`
      + (p.bullet ? `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${this.bullets.indexOf(p.bullet) + 1}"/></w:numPr>` : '')
      + (p.shade ? `<w:shd w:val="clear" w:color="auto" w:fill="${p.shade}"/>` : '')
      + (p.tabs?.length ? `<w:tabs>${p.tabs.map((t) => `<w:tab w:val="${t.right ? 'right' : 'left'}"${t.dots ? ' w:leader="dot"' : ''} w:pos="${tw(t.at)}"/>`).join('')}</w:tabs>` : '')
      + `<w:spacing w:before="${tw(Math.max(0, Math.min(1580, p.before)))}" w:after="0"${p.exact ? ` w:line="${tw(p.exact)}" w:lineRule="${p.least ? 'atLeast' : 'exact'}"` : line !== 240 ? ` w:line="${line}" w:lineRule="auto"` : ''}/>`
      + (ind ? `<w:ind${ind}/>` : '') + (p.align !== 'left' ? `<w:jc w:val="${p.align}"/>` : '') + sect + `</w:pPr>${p.keep ?? ''}${p.runs.map((r) => runXml(r, base, this.held)).join('')}</w:p>`;
  }
  /** An empty paragraph of a given height. */
  gap(pt: number, o: { sect?: string; keep?: string; breakBefore?: boolean } = {}): string {
    return `<w:p><w:pPr>${o.breakBefore ? '<w:pageBreakBefore/>' : ''}<w:spacing w:before="0" w:after="0" w:line="${Math.max(20, Math.min(31000, tw(pt)))}" w:lineRule="exact"/>${o.sect ?? ''}<w:rPr><w:sz w:val="2"/></w:rPr></w:pPr>${o.keep ?? ''}</w:p>`;
  }
  picture(data: Uint8Array, png: boolean): string {
    const name = `image${this.media.length + 1}.${png ? 'png' : 'jpeg'}`;
    this.media.push({ name, data });
    return `rIdM${this.media.length}`;
  }
  private blip(rel: string, r: Rect): [number, string] {
    const id = this.id++;
    return [id, `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${id}" name="Picture ${id}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rel}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${emu(r.width)}" cy="${emu(r.height)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic>`];
  }
  inline(rel: string, r: Rect, says = ''): string {
    const [id, g] = this.blip(rel, r);
    return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${emu(r.width)}" cy="${emu(r.height)}"/><wp:docPr id="${id}" name="Picture ${id}"${says ? ` descr="${esc(says)}"` : ''}/>${g}</wp:inline></w:drawing></w:r>`;
  }
  private anchor(r: Rect, behind: boolean, id: number, name: string, graphic: string): string {
    return `<wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${1000 + id}" behindDoc="${behind ? 1 : 0}" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>${emu(r.x)}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>${emu(r.y)}</wp:posOffset></wp:positionV><wp:extent cx="${emu(r.width)}" cy="${emu(r.height)}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/><wp:docPr id="${id}" name="${name} ${id}"/><wp:cNvGraphicFramePr/>${graphic}</wp:anchor>`;
  }
  /** A picture at its place on the page, behind the text. */
  floating(rel: string, r: Rect, says = ''): string {
    const [id, g] = this.blip(rel, r), a = this.anchor(r, true, id, 'Picture', g);
    return `<w:r><w:drawing>${says ? a.replace(/(<wp:docPr [^>]*?)(\/?>)/, (_, x, y) => `${x} descr="${esc(says)}"${y}`) : a}</w:drawing></w:r>`;
  }
  private shape(r: Rect, behind: boolean, name: string, fill: string, inner: string, body: string): string {
    const id = this.id++;
    return `<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing>${this.anchor(r, behind, id, name, `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr${inner ? ' txBox="1"' : ''}/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${emu(r.width)}" cy="${emu(r.height)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fill ? `<a:solidFill><a:srgbClr val="${fill}"/></a:solidFill>` : '<a:noFill/>'}<a:ln><a:noFill/></a:ln></wps:spPr>${inner ? `<wps:txbx><w:txbxContent>${inner}</w:txbxContent></wps:txbx>` : ''}<wps:bodyPr${body} lIns="0" tIns="0" rIns="0" bIns="0" anchor="t"><a:noAutofit/></wps:bodyPr></wps:wsp></a:graphicData></a:graphic>`)}</w:drawing></mc:Choice></mc:AlternateContent></w:r>`;
  }
  /** A field of one colour, or a line. */
  field(r: Rect, color: string): string { return this.shape(r, true, 'Shape', color, '', ''); }
  /** Text in a box at its place; `turn`: degrees clockwise. */
  textBox(r: Rect, paras: string, turn = 0, wrap = true): string { return this.shape(r, false, 'Text', '', paras, ` wrap="${wrap ? 'square' : 'none'}"${turn === 90 ? ' vert="vert"' : turn === 270 ? ' vert="vert270"' : ''}`); }
}

/* ------------------------------------------------------------------ one page */

const median = (v: number[]) => (v.length ? [...v].sort((a, b) => a - b)[v.length >> 1] : 0);
const baseOf = (i: TextItem) => i.baseline ?? i.y + i.height * 0.8;
const right = (r: Rect) => r.x + r.width, bottom = (r: Rect) => r.y + r.height;
const holds = (r: Rect, i: Rect, e = 1) => { const x = i.x + i.width / 2, y = i.y + i.height / 2; return x >= r.x - e && x <= right(r) + e && y >= r.y - e && y <= bottom(r) + e; };
const BULLET = /^(?!-.*\s-$)([•▪◦●○■□➢✓❖☑\-–*])\s+/;

class PageStyles {
  private map = new Map<TextItem, Style>();
  constructor(private color: (i: TextItem) => string, private under: Rule[]) {}
  of(i: TextItem, line?: Line): Style {
    let s = this.map.get(i);
    if (!s) {
      const base = baseOf(i), f = fontOf(i);
      const under = this.under.some((r) => r.y1 > base - 0.5 && r.y1 < base + i.fontSize * 0.28 && r.x1 <= i.x + i.width * 0.3 && r.x2 >= i.x + i.width * 0.7);
      s = { ...f, size: Math.max(1, Math.round(i.fontSize * 2) / 2), color: this.color(i), under, rise: 0 };
      if (line && i.fontSize < line.fontSize * 0.8) {
        const big = line.items.filter((o) => Math.abs(o.fontSize - line.fontSize) < 0.6), b = median(big.map(baseOf));
        if (big.length && b - base > line.fontSize * 0.15) s = { ...s, rise: 1, size: Math.round(line.fontSize * 2) / 2 };
        else if (big.length && base - b > line.fontSize * 0.08) s = { ...s, rise: -1, size: Math.round(line.fontSize * 2) / 2 };
      }
      this.map.set(i, s);
    }
    return s;
  }
}

/** Text put in order elsewhere, in the type of the runs it was read from: letter by letter while they agree, else in the type most of it has. */
function styled(text: string, items: TextItem[], style: (i: TextItem) => Style): Run[] {
  const runs: Run[] = [];
  const push = (t: string, s: Style) => { const l = runs[runs.length - 1]; if (l && same(l.s, s)) l.text += t; else runs.push({ text: t, s }); };
  const worded = items.filter((i) => i.str.trim());
  if (!worded.length) return [];
  let k = 0, n = 0;
  const next = () => { while (k < worded.length) { const c = worded[k].str[n]; if (c === undefined) { k++; n = 0; } else if (/\s/.test(c)) n++; else return c; } return undefined; };
  let ok = true;
  for (const c of text) {
    if (/\s/.test(c)) { const l = runs[runs.length - 1]; if (l) l.text += c; continue; }
    for (const u of c.length > 1 ? c : [c]) {
      let have = next();
      if (have === '-' && u !== '-') { n++; have = next(); } // the hyphen of a word broken at the line end
      if (have !== u) { ok = false; break; }
      push(u, style(worded[k]));
      n++;
    }
    if (!ok) break;
  }
  if (ok) return runs;
  const share = new Map<string, { s: Style; n: number }>();
  for (const i of worded) { const s = { ...style(i), rise: 0 as const, under: false }, key = JSON.stringify(s), o = share.get(key); if (o) o.n += i.str.length; else share.set(key, { s, n: i.str.length }); }
  return [{ text, s: [...share.values()].sort((a, b) => b.n - a.n)[0].s }];
}

/* ------------------------------------------------------------------ where lines end */

const letterAt = new Map([...LETTERS].map((c, k) => [c, k]));
/** How far a letter takes the line on, in points; undefined when the font or the letter is not in the table. */
function advance(c: string, s: Style): number | undefined {
  const m = FONT_MEASURES[s.font];
  if (!m) return undefined;
  const t = m.widths[(s.bold ? 1 : 0) + (s.italic ? 2 : 0)] || m.widths[s.bold ? 1 : 0] || m.widths[0];
  const k = letterAt.get(c === '\u00a0' ? ' ' : c) ?? letterAt.get(c.normalize('NFD')[0]);
  if (k === undefined) return undefined;
  const v = (t.charCodeAt(2 * k) - 35) * 90 + t.charCodeAt(2 * k + 1) - 35;
  return v ? (v / 2000) * s.size * (s.rise ? 0.65 : 1) : undefined;
}

/** Signs no table of ours has: about how wide the fonts Word turns to draw them, in ems. */
const SIGN_WIDTH: Record<string, number> = Object.fromEntries(([[1, '\u2190\u2192\u2194\u21a6\u21d0\u21d2\u21d4\u27f6\u22ef\u2026'], [0.71, '\u221e\u2208\u2209\u220b\u2211\u2200\u2207\u2282\u2283\u2286\u2287\u2229\u222a\u2295\u2297'], [0.55, '\u2264\u2265\u2248\u2261\u2245\u223c\u221d\u2203\u2202\u2212\u00b1\u00d7\u00f7\u221a'], [0.6, '\u2191\u2193\u2227\u2228\u2206\u22a5'], [0.25, '\u2032\u22c5\u2223'], [0.4, '\u2033\u2225\u27e8\u27e9']] as [number, string][]).flatMap(([w, l]) => [...l].map((c) => [c, w])));
interface Letter { c: string; s: Style; w: number; /** how far its width may be off, when no table has it */ off?: number }
/** The letters of a text with the line each came from; undefined when the text is not that of its lines. */
function lettersOf(text: string, ls: Line[], style: (i: TextItem) => Style): { lines: Letter[][]; /** a word is cut at the end of this line */ cut: boolean[] } | undefined {
  const src: { c: string; i: TextItem; k: number }[] = [];
  ls.forEach((l, k) => { for (const i of l.items) for (const c of i.str) if (!/\s/.test(c)) src.push({ c, i, k }); });
  const lines: Letter[][] = ls.map(() => []), cut = ls.map(() => false);
  let n = 0, k = 0;
  const put = (c: string, s: Style, i: TextItem) => lines[k].push({ c, s, off: advance(c, s) !== undefined || (FOREIGN.test(c) && !HELD_IN.test(c)) ? 0 : HELD_IN.test(c) ? i.width * 0.03 + i.fontSize * 0.15 : i.fontSize * (SIGN_WIDTH[c] ? 0.05 : 0.12), w: advance(c, s) ?? (SIGN_WIDTH[c] ? SIGN_WIDTH[c] * s.size * (s.rise ? 0.65 : 1) : undefined) ?? (HELD_IN.test(c) ? i.width : i.width / Math.max(1, i.str.length)) * (!HELD_IN.test(c) && SIGNS.test(c) ? 1.12 : 1) + (HELD_IN.test(c) ? i.fontSize * 0.06 : 0) /* (Word sets formulas as wide as the page does, by measure) */ });
  let last: { s: Style; i: TextItem } | undefined;
  for (const c of text) {
    if (/\s/.test(c)) { if (last) put(' ', last.s, last.i); continue; }
    if (src[n]?.c === '-' && c !== '-' && src[n + 1] && src[n + 1].k > src[n].k) { cut[src[n].k] = true; n++; }
    const q = src[n++];
    if (!q || q.c !== c) return undefined;
    k = q.k;
    last = { s: style(q.i), i: q.i };
    put(c, last.s, q.i);
  }
  return n === src.length && lines.every((l) => l.length) ? { lines, cut } : undefined;
}

const step = (v: number) => Math.round(v * 20) / 20;
const sum = (l: Letter[]) => l.reduce((n, q) => n + q.w, 0);
/** Letters as runs, set wider or closer by `space`. */
function runsOf(l: Letter[], space: number, onto: Run[]): void {
  for (const q of l) {
    const s = space ? { ...q.s, space } : q.s, e = onto[onto.length - 1];
    if (e && same(e.s, s)) e.text += q.c; else onto.push({ text: q.c, s });
  }
}

/**
 * Text set so that Word ends its lines where the page does. Word breaks a line where the next word no longer fits;
 * the widths of its fonts are known, so that can be worked out: one spacing of the letters (a few hundredths of the
 * size) and one width of the paragraph for which every line ends with the right word, and a spacing of its own
 * for the odd line that would not. `fixed`: line ends are written as well.
 */
function setLines(ls: Line[], text: string, style: (i: TextItem) => Style, align: Align, wide: number, fixed: boolean): { runs: Run[]; width: number } | undefined {
  const t = lettersOf(text, ls, style);
  if (!t) return undefined;
  const { lines, cut } = t, size = median(ls.map((l) => l.fontSize)), most = size * 0.07, last = ls.length - 1;
  const left = Math.min(...ls.slice(last ? 1 : 0).map((l) => l.x0));
  // "(a)" before a hanging paragraph: what follows it begins where the other lines do
  let label = 0;
  if (last && align !== 'center' && align !== 'right' && left - ls[0].x0 > 4) {
    const first = ls[0].items.filter((i) => i.str.trim()), n = first.findIndex((i) => Math.abs(i.x - left) < 3);
    if (n > 0) { let c = first.slice(0, n).reduce((v, i) => v + i.str.replace(/\s/g, '').length, 0); while (c > 0 && label < lines[0].length) if (lines[0][label++].c !== ' ') c--; if (lines[0][label]?.c === ' ') lines[0][label++].c = '\t'; else label = 0; }
  }
  const at = lines.map((q, k) => {
    const l = k ? q : q.slice(label), ends = [...l]; while (ends[ends.length - 1]?.c === ' ') ends.pop();
    const hyphen = cut[k] ? advance('-', ends[ends.length - 1].s) ?? size * 0.33 : 0;
    let next = Infinity;
    if (k < last) { const w = lines[k + 1], e = w.findIndex((q, n) => q.c === ' ' || (n > 0 && /[-–—]/.test(w[n - 1].c))); next = sum(e < 0 ? w : w.slice(0, e)) + sum(l.slice(ends.length)) - hyphen;
      // (in a justified line Word presses each blank together by up to a quarter to get one more word in)
      if (align === 'both') next -= 0.25 * sum(l.filter((q) => q.c === ' ')); }
    return { off: Math.min(size * 2.5, l.reduce((n, q) => n + (q.off ?? 0), 0)), n: ends.length, w: sum(ends) + hyphen + (align === 'left' || align === 'both' ? (k || label ? 0 : ls[0].x0 - left) : 0), next, real: ls[k].x1 - (label && !k ? left : ls[k].x0), own: sum(ends) + hyphen };
  });
  const keep = 0.8;
  const ok = (q: typeof at[0], s: number, width: number) => q.w + q.off / 2 + q.n * s <= width - keep && (fixed || q.w - q.off + q.n * s + q.next > width + keep);
  const good = (s: number, width: number) => at.reduce((n, q) => n + (ok(q, s, width) ? 1 : 0), 0);
  // how it looks on the page
  let s = 0, width = wide;
  if (align === 'both') {
    let best = -1;
    for (let v = 0; v <= most; v += 0.05) for (const c of v ? [step(-v), step(v)] : [0]) { const g = good(c, width); if (g > best) { best = g; s = c; } }
    // in the middle of what does as well
    if (best > 0) { let a = s, b = s; while (a - 0.05 > -most && good(step(a - 0.05), width) === best) a = step(a - 0.05); while (b + 0.05 < most && good(step(b + 0.05), width) === best) b = step(b + 0.05); s = a <= 0 && b >= 0 && b - a > 0.3 ? 0 : step((a + b) / 2); }
  } else {
    const n = at.reduce((v, q) => v + q.n, 0);
    s = step(Math.max(-most, Math.min(most, at.reduce((v, q) => v + q.real - q.own, 0) / Math.max(1, n))));
    // (a line by itself must not run over for a sign that is wider in Word's font)
    if (!last && at[0].off && at[0].w + at[0].off / 2 + at[0].n * s > wide) s = Math.max(-most * 1.3, Math.floor(((wide - at[0].w - at[0].off / 2) / at[0].n) * 20) / 20);
    if (last) {
      let best = -1, from = wide, to = wide;
      for (let v = wide * 0.94; v <= wide * 1.12; v += Math.max(0.5, wide / 400)) { const g = good(s, v) - Math.floor((Math.abs(v - wide) / wide) * 40); if (g > best) { best = g; from = to = v; } else if (g === best && Math.abs(v - to) < Math.max(0.5, wide / 400) * 1.5) to = v; }
      width = fixed ? wide * 1.12 : (from + to) / 2;
    }
  }
  const runs: Run[] = [];
  lines.forEach((l, k) => {
    const q = at[k];
    let own = s, stop = false;
    if (last && !ok(q, s, width)) {
      const fill = Math.floor(((width - keep - q.off / 2 - q.w) / q.n) * 20) / 20, v = q.w + q.off / 2 + q.n * s > width - keep ? fill : Math.ceil(((width + keep - q.w + q.off - q.next) / q.n) * 20) / 20;
      if (Math.abs(v) <= most * 1.3 && ok(q, v, width)) own = v;
      // the next word is so short that Word could press it in: the line is filled as far as it goes, which leaves least reason to
      else if (align === 'both' || q.off) { if (Math.abs(fill) <= most * 1.3) own = fill; }
      // a line that ends far too early to be Word's own doing: its end is written
      // (nor is one with signs whose width is not known for sure, when the next word might fit)
      stop = !fixed && k < last && ((!FOREIGN.test(text) && q.w + q.n * own + q.next < width - size * 0.6) || (q.off > 0 && !cut[k] && q.w - q.off + q.n * own + q.next < width + keep));
    }
    if (stop || (fixed && k < last)) while (l[l.length - 1]?.c === ' ') l.pop();
    runsOf(l, own, runs);
    if (k < last && cut[k]) runs[runs.length - 1].text += fixed ? '-\n' : '\u00ad'; else if (stop || (fixed && k < last)) runs[runs.length - 1].text += '\n';
  });
  return { runs, width };
}

const lead = (runs: Run[]) => runs.reduce((m, r) => (r.s.size > m.size ? r.s : m), runs[0].s);
/** How far the first line of a paragraph reaches over its baseline. (Word takes what a line is lower from over it, and puts what it is higher under it.) */
const over = (runs: Run[], line = 1) => { const s = lead(runs), m = metrics(s.font); return s.size * (m[0] + Math.min(0, line - 1) * (m[0] + m[1])); };
const tall = (runs: Run[], line = 1) => { const s = lead(runs), m = metrics(s.font); return s.size * (m[0] + m[1]) * line; };

/** Lines that are set as one paragraph; a line that ends although the next word had room ends a paragraph. */
function splitLines(ls: Line[], edge: number, marks?: Cx['marks']): Line[][] {
  const own = Math.max(...ls.map((l) => l.x1)), r = ls.length >= 3 ? own : Math.max(own, edge);
  const side = Math.min(...ls.map((l) => l.x0)), wide = r - side;
  const out: Line[][] = [];
  ls.forEach((l, k) => {
    const p = ls[k - 1];
    if (!p) { out.push([l]); return; }
    const first = l.items.find((i) => i.str.trim());
    const word = first ? first.width * Math.min(1, (first.str.trim().split(/\s/)[0].length + 0.5) / Math.max(1, first.str.length)) : 0;
    const centred = Math.abs((p.x0 + p.x1) / 2 - (l.x0 + l.x1) / 2) < 2.5 && Math.abs(p.x0 - l.x0) > 3;
    const room = centred ? wide - (p.x1 - p.x0) : r - p.x1;
    const newLine = p.region === l.region && room > word + l.fontSize * 0.8;
    // set in, after a line that ended a sentence at the very edge
    const own0 = out[out.length - 1], set = l.x0 - side, next = ls[k + 1], begins = set > l.fontSize * 0.6 && set < l.fontSize * 4 && !centred && /[.!?:]['"\u2019\u201d)\]]*\s*$/.test(p.text) && (p.x0 - side < 1.5 || own0.length === 1) && (own0.length > 1 || k > 1) && !!next && next.x0 - side < 1.5;
    if (newLine || begins || marks?.has(l) || l.text.includes('\t') || p.text.includes('\t')) out.push([l]); else out[out.length - 1].push(l);
  });
  return out;
}

/** How the lines of a paragraph stand between the edges of their column. */
function alignOf(ls: Line[], x0: number, x1: number, middle = (x0 + x1) / 2): Align {
  const l = Math.min(...ls.map((q) => q.x0)), r = Math.max(...ls.map((q) => q.x1));
  if (ls.length === 1) {
    const mid = (l + r) / 2;
    if (l - x0 > 6 && (Math.abs(mid - (x0 + x1) / 2) < 2.5 || Math.abs(mid - middle) < 2.5)) return 'center';
    if (x1 - r < 2.5 && l - x0 > (x1 - x0) * 0.35) return 'right';
    return 'left';
  }
  const near = (v: number[], e: number) => Math.max(...v) - Math.min(...v) <= e;
  const lefts = ls.map((q) => q.x0), rights = ls.map((q) => q.x1), mids = ls.map((q) => (q.x0 + q.x1) / 2);
  if (!near(lefts, 2) && near(mids, 3)) return 'center';
  if (!near(lefts, 2) && near(rights, 2) && !near(lefts.slice(1), 2)) return 'right';
  // (an index or a sign at the end of a line may stand a little short of the edge)
  const ends = rights.slice(0, -1), edge = median(ends);
  if (ends.length >= 4 && near(ends, ls[0].fontSize * 0.35) && ends.filter((v) => Math.abs(v - edge) < 0.75).length >= ends.length * 0.75) return 'both';
  if (near(rights.slice(0, -1), 1.5) && (ls.length >= 3 || (ls.length === 2 && r - rights[0] < 1 && x1 - r < 3))) return 'both';
  return 'left';
}

interface Cx { w: Writer; /** line ends are written, not left to Word */ fixed: boolean; words: Set<string>; styles: PageStyles; /** bullets that are drawn, not written: where they begin, by the line they stand before */ marks: Map<Line, { x: number; sign: string }> }

/** The lines of a paragraph as runs, with tabs where the line leaves wide gaps. */
function lineRuns(cx: Cx, ls: Line[], left: number, edge: number, heading = false, align: Align = 'left'): { runs: Run[]; tabs?: Tab[]; bullet?: string; textX?: number; /** what the lines need to end where they did */ width?: number } {
  const style = (l: Line) => (i: TextItem) => cx.styles.of(i, l);
  const owner = new Map<TextItem, Line>();
  for (const l of ls) for (const i of l.items) owner.set(i, l);
  const by = (i: TextItem) => cx.styles.of(i, owner.get(i));
  if (ls.length === 1) {
    const l = ls[0], segs = segmentsOf(l);
    const runs: Run[] = [], tabs: Tab[] = [];
    const m = BULLET.exec(clean(segs[0]?.text ?? ''));
    // a leader: dots that lead to a page number
    const dots = /^(.*?)\s*[.…·](?:\s?[.…·]){3,}\s*(\S{1,8})$/.exec(segs.map((s) => s.text).join(' '));
    if (dots && dots[1]) {
      const r = styled(`${dots[1]}\t${dots[2]}`.replace('\t', ' '), l.items.map((i) => ({ ...i, str: i.str.replace(/[.…·](?:\s?[.…·]){3,}/g, ' ') })), (i) => cx.styles.of(l.items.find((o) => o.x === i.x && o.y === i.y) ?? l.items[0], l));
      const at = r.length ? r[r.length - 1] : undefined;
      if (at && r.map((q) => q.text).join('').endsWith(` ${dots[2]}`)) {
        // the last blank becomes the tab
        for (let k = r.length - 1; k >= 0; k--) { const b = r[k].text.lastIndexOf(' '); if (b >= 0) { r[k].text = `${r[k].text.slice(0, b)}\t${r[k].text.slice(b + 1)}`; break; } }
        return { runs: r, tabs: [{ at: l.x1 - left, right: true, dots: true }] };
      }
    }
    segs.forEach((s, k) => {
      const part: Line = { ...l, items: s.items ?? [], x0: s.x0, x1: s.x1 };
      const r = setLines([part], s.text, style(l), 'left', s.x1 - s.x0, cx.fixed)?.runs ?? styled(s.text, s.items ?? [], style(l));
      if (!r.length) return;
      if (k) { runs[runs.length - 1].text += '\t'; const end = k === segs.length - 1 && edge - s.x1 < 3 && s.x0 > left + 20; tabs.push({ at: (end ? s.x1 : s.x0) - left, right: end }); }
      runs.push(...r);
    });
    if (m && !heading && runs.length && runs[0].text.length >= 1) {
      const it = l.items.filter((i) => i.str.trim());
      const textX = it.length > 1 && it[0].str.trim().length === 1 ? it[1].x : l.x0 + l.fontSize;
      return { ...cutBullet(runs, m[0]), bullet: m[1], textX, tabs: tabs.length ? tabs : undefined };
    }
    return { runs, tabs: tabs.length ? tabs : undefined };
  }
  const text = joinLines(ls.map((l) => l.text.replace(/\t/g, ' ')), cx.words);
  const m = heading ? null : BULLET.exec(clean(text)), textX = m ? Math.min(...ls.slice(1).map((l) => l.x0)) : undefined;
  const wide = Math.max(...ls.map((l) => l.x1)) - Math.min(...(align === 'left' || align === 'both' ? ls.slice(1) : ls).map((l) => l.x0));
  const set = setLines(ls, text, by, align, m ? Math.max(...ls.map((l) => l.x1)) - textX! : wide, cx.fixed);
  const runs = set?.runs ?? styled(text, ls.flatMap((l) => l.items), by);
  if (m && runs.length) return { ...cutBullet(runs, m[0]), bullet: m[1], textX, width: set?.width };
  return { runs, width: set?.width };
}
function cutBullet(runs: Run[], mark: string): { runs: Run[] } {
  let n = mark.length;
  const out: Run[] = [];
  for (const r of runs) { const t = r.text.slice(n); n = Math.max(0, n - r.text.length); if (t) out.push({ ...r, text: t }); }
  return { runs: out.length ? out : runs };
}

/** Lines of a cell that stand apart from one another: a wider space between two of them begins a new paragraph. */
function apartLines(ls: Line[]): Line[][] {
  const at = ls.map((l) => median(l.items.map(baseOf))), gaps = at.slice(1).map((y, k) => y - at[k]), least = Math.min(...gaps.filter((g) => g > 0));
  const out: Line[][] = [];
  ls.forEach((l, k) => { const g = gaps[k - 1]; if (!k || (g > l.fontSize * 1.35 && g > least * 1.3) || g > l.fontSize * 1.9) out.push([l]); else out[out.length - 1].push(l); });
  return out;
}

/** Paragraphs for a cell or a text box: placed by alignment in the width they have. `top`: where its inside begins; `most`: the height it has, when it must keep to it. */
function boxed(cx: Cx, ls: Line[], x0: number, x1: number, top?: number, most?: number): { xml: string; height: number } {
  const ps = apartLines(ls).flatMap((q) => splitLines(q, x1 - 2)).map((g) => ({ n: g.length, p: paraOf(cx, g, x0, x1, (x0 + x1) / 2) })).filter((q) => q.p) as { n: number; p: NonNullable<ReturnType<typeof paraOf>> }[];
  if (!ps.length) return { xml: '', height: 0 };
  const text = ps.reduce((n, q) => n + q.p.height, 0);
  let height = text, cur = top;
  // (rows set closer than the lines of the font are high)
  if (most !== undefined && text > most && text * 0.7 < most) { for (const q of ps) { q.p.p.exact = (q.p.height / q.n) * (most / text); q.p.height *= most / text; } height = most; cur = undefined; }
  else {
    // paragraphs keep their distances, as far as there is room for them
    cur ??= ps[0].p.top;
    let room = most === undefined ? Infinity : Math.max(0, most - text);
    for (const { p } of ps) { p.p.before = Math.min(room, Math.max(0, p.top - cur)); room -= p.p.before; height += p.p.before; cur = Math.max(cur, p.top) + p.height; }
  }
  return { xml: ps.map(({ p }) => cx.w.para(p.p)).join(''), height };
}

/** A paragraph from its lines, between the edges of its column. */
function paraOf(cx: Cx, ls: Line[], x0: number, x1: number, middle: number, heading?: number): { p: Para; top: number; height: number } | undefined {
  const align = alignOf(ls, x0, x1, middle);
  const r = lineRuns(cx, ls, x0, x1, !!heading, align), mark = heading ? undefined : cx.marks.get(ls[0]);
  if (!r.runs.length) return undefined;
  if (mark && !r.bullet) { r.bullet = mark.sign; r.textX = ls[0].x0; }
  const base = ls.map((l) => median(l.items.filter((i) => Math.abs(i.fontSize - l.fontSize) < 0.6).map(baseOf)) || l.y + l.height * 0.8);
  const same = ls.every((l) => l.region === ls[0].region);
  const pitch = ls.length > 1 && same ? (base[base.length - 1] - base[0]) / (ls.length - 1) : 0;
  const line = pitch > 0 ? Math.max(0.7, Math.min(3, Math.round((pitch / tall(r.runs)) * 200) / 200)) : 1;
  const l = Math.min(...ls.map((q) => q.x0)), e = Math.max(...ls.map((q) => q.x1));
  const p: Para = { runs: r.runs, align, left: 0, right: 0, first: 0, before: 0, line, tabs: r.tabs, heading, bullet: r.bullet };
  if (align === 'center') {
    const c = (l + e) / 2, off = 2 * (c - (x0 + x1) / 2);
    if (r.width !== undefined && ls.length > 1) { p.left = c - r.width / 2 - x0; p.right = x1 - c - r.width / 2; } else if (off > 1) p.left = off; else if (off < -1) p.right = -off;
  } else if (align === 'right') { p.right = Math.max(0, x1 - e); if (r.width !== undefined && ls.length > 1) p.left = Math.max(0, e - r.width - x0); }
  else {
    const rest = ls.length > 1 ? Math.min(...ls.slice(1).map((q) => q.x0)) : ls[0].x0;
    p.left = Math.max(0, rest - x0); p.first = ls[0].x0 - Math.max(rest, x0);
    if (r.bullet && r.textX) { p.left = Math.max(0, r.textX - x0); p.first = (mark?.x ?? ls[0].x0) - Math.max(r.textX, x0); }
    // lines break where they did: the paragraph is as wide as that needs
    if (ls.length > 1) p.right = x1 - (r.width === undefined ? e + (align === 'both' ? 0 : Math.max(2, (e - l) * 0.012)) : (r.bullet && r.textX ? Math.max(r.textX, x0) : Math.max(rest, x0)) + r.width);
    else p.right = Math.min(0, x1 - e - (r.runs.some((q) => FOREIGN.test(q.text)) ? 6 + (e - l) * 0.12 : 6));
    if (Math.abs(p.right) < 1) p.right = 0;
  }
  // writing for which Word looks up a font of its own, of a height not known here
  if (r.runs.some((q) => FOREIGN.test(q.text))) {
    const h = p.exact = Math.max(pitch, lead(r.runs).size * (pitch ? 1 : 1.25));
    return { p, top: base[0] - h * 0.8, height: h * ls.length };
  }
  // a line is as high as the highest font in it: with several of them the lines would stand at uneven distances
  if (cx.w.held.size && r.runs.some((q) => HELD_IN.test(q.text))) {
    // (pictures are cut off at the edges of a line of fixed height)
    const s = lead(r.runs).size, high = Math.max(...r.runs.flatMap((q) => [...q.text].map((c) => cx.w.highs.get(c) ?? 0))), h = p.exact = Math.max(s * 0.9, pitch || Math.max(tall(r.runs), high));
    p.least = r.runs.some((q) => [...q.text].some((c) => cx.w.held.get(c)?.includes('<w:drawing>')));
    return { p, top: base[0] - (p.least ? h - s * 0.24 : h * 0.8), height: h * ls.length };
  }
  if (!heading && r.runs.some((q) => q.s.font !== r.runs[0].s.font || SIGNS.test(q.text))) {
    const h = p.exact = Math.max(lead(r.runs).size * 0.9, pitch || tall(r.runs));
    return { p, top: base[0] - h * 0.8, height: h * ls.length };
  }
  return { p, top: base[0] - over(r.runs, line), height: tall(r.runs, line) * ls.length };
}

interface Edge { color: string; width: number; /** how much it stands out: a line that falls between two pixels looks wider and paler than it is */ sure?: number }

/** The line drawn along an edge of a cell, if one is. */
function edgeOf(rules: RuleIndex, bare: PagePixels | undefined, x1: number, y1: number, x2: number, y2: number): Edge | undefined {
  const flat = Math.abs(y2 - y1) < Math.abs(x2 - x1), len = flat ? x2 - x1 : y2 - y1;
  let had = 0, at = 0;
  for (const r of rules.near(flat, flat ? y1 : x1)) {
    const f = flat;
    if (Math.abs((f ? r.y1 : r.x1) - (flat ? y1 : x1)) > 2.6) continue;
    const c = flat ? Math.min(r.x2, x2) - Math.max(r.x1, x1) : Math.min(r.y2, y2) - Math.max(r.y1, y1);
    if (c > 0) { had += c; at = flat ? r.y1 : r.x1; }
  }
  if (had < len * 0.6) return undefined;
  if (!bare) return { color: '000000', width: 0.5 };
  // across the line at its middle: its colour is the pixel least like what lies beside it, its width how much of that colour there is
  const s = bare.scale, reach = Math.ceil(2.5 * s), mid = flat ? (x1 + len * 0.37) * s : (y1 + len * 0.37) * s;
  const px = [];
  for (let d = -reach; d <= reach; d++) px.push(flat ? rgbAt(bare, Math.round(mid), Math.round(at * s) + d) : rgbAt(bare, Math.round(at * s) + d, Math.round(mid)));
  const side = [px[0], px[px.length - 1]], off = px.map((c) => Math.min(apart(c, side[0]), apart(c, side[1])));
  const top = Math.max(...off);
  if (top < 30) return { color: '000000', width: 0.5 };
  const c = px[off.indexOf(top)];
  return { color: Math.max(...c) < 110 ? '000000' : hex(c[0], c[1], c[2]), width: Math.max(0.25, Math.min(6, off.reduce((n, v) => n + v / top, 0) / s)), sure: top };
}

/** A table that stands in a cell of another one. */
const inside = (a: Table, b: Table) => a !== b && a.rect.width * a.rect.height < b.rect.width * b.rect.height * 0.9 && a.rect.x > b.rect.x - 2 && right(a.rect) < right(b.rect) + 2 && a.rect.y > b.rect.y - 2 && bottom(a.rect) < bottom(b.rect) + 2;

function tableXml(cx: Cx, pt: PageText, lines: Line[], t: Table, bare: PagePixels | undefined, x0: number, float: boolean, /** the tables that stand in its cells */ all: Table[] = []): { xml: string; rect: Rect } {
  const nr = t.rows.length, nc = Math.max(...t.rows.map((r) => r.length)), rules = pt.rules ?? [];
  // the edges of columns and rows: drawn, or half way between their texts
  let xs: number[], ys: number[];
  const cols = t.cols!;
  if (t.bands) { xs = [cols[0][0], ...cols.map((c) => c[1])]; ys = [t.bands[0][0], ...t.bands.map((b) => b[1])]; }
  else {
    xs = [Math.min(t.rect.x, cols[0][0]) - 4, ...cols.slice(1).map((c, k) => Math.max((cols[k][1] + c[0]) / 2, c[0] - 8)), Math.max(right(t.rect), cols[cols.length - 1][1]) + 6];
    const tops = Array.from({ length: nr }, () => Infinity), ends = Array.from({ length: nr }, () => -Infinity);
    t.lineIndexes.forEach((k, n) => { const r = t.rowOfLine?.[n] ?? 0; tops[r] = Math.min(tops[r], lines[k].y); ends[r] = Math.max(ends[r], lines[k].y + lines[k].height); });
    ys = [t.rect.y - 1];
    for (let r = 1; r < nr; r++) ys.push(Number.isFinite(tops[r]) && Number.isFinite(ends[r - 1]) ? (tops[r] + ends[r - 1]) / 2 : ys[r - 1] + 12);
    ys.push(bottom(t.rect) + 2);
    // a line drawn near such an edge is that edge
    const snap = (v: number, flat: boolean, e: number) => { let best = v, d = e; for (const r of rules) if ((r.y2 - r.y1 < r.x2 - r.x1) === flat) { const at = flat ? r.y1 : r.x1, in_ = flat ? r.x2 > xs[0] && r.x1 < xs[xs.length - 1] : r.y2 > ys[0] && r.y1 < ys[ys.length - 1]; if (in_ && Math.abs(at - v) < d) { d = Math.abs(at - v); best = at; } } return best; };
    ys = ys.map((y) => snap(y, true, 6));
    for (let k = 1; k < ys.length; k++) ys[k] = Math.max(ys[k], ys[k - 1] + 2);
  }
  for (let k = 1; k < xs.length; k++) xs[k] = Math.max(xs[k], xs[k - 1] + 2);
  const items = pt.items.filter((i) => i.str.trim() && holds({ x: xs[0], y: ys[0], width: xs[xs.length - 1] - xs[0], height: ys[ys.length - 1] - ys[0] }, i, 2));
  const own = new Map<number, TextItem[]>(), root = new Map<number, [number, number, number, number]>();
  for (const m of t.merges ?? []) for (let r = m[0]; r <= m[2]; r++) for (let c = m[1]; c <= m[3]; c++) root.set(r * nc + c, m);
  const find = (v: number[], x: number) => { let k = 0; while (k < v.length - 2 && x > v[k + 1]) k++; return k; };
  for (const i of items) {
    const r = find(ys, i.y + i.height / 2), c = find(xs, i.x + i.width / 2), m = root.get(r * nc + c), k = m ? m[0] * nc + m[1] : r * nc + c;
    const l = own.get(k); if (l) l.push(i); else own.set(k, [i]);
  }
  const b = (name: string, e: Edge | undefined) => (e ? `<w:${name} w:val="single" w:sz="${Math.max(2, Math.round(e.width * 8))}" w:space="0" w:color="${e.color}"/>` : `<w:${name} w:val="nil"/>`);
  // the heading: its first row, and the rows its cells reach into
  const head = Math.max(0, ...(t.merges ?? []).filter((m) => m[0] === 0).map((m) => m[2]));
  // lines that look alike are one kind of line: they are written as the one seen best
  const kinds: Edge[] = [];
  const shade = (e: Edge) => [0, 2, 4].map((k) => parseInt(e.color.slice(k, k + 2), 16));
  const alike = (e: Edge) => kinds.find((k) => apart(shade(k), shade(e)) < 130 && Math.abs(k.width - e.width) < 0.7);
  const raw = new Map<string, Edge | undefined>(), index = new RuleIndex(rules);
  const line = (ax: number, ay: number, bx: number, by: number) => { const k = `${ax} ${ay} ${bx} ${by}`; if (!raw.has(k)) raw.set(k, edgeOf(index, bare, ax, ay, bx, by)); return raw.get(k); };
  const under: number[] = [];
  for (let r = 0; r <= nr; r++) {
    const at: number[] = [];
    for (let c = 0; c < nc; c++) for (const e of [line(xs[c], ys[r], xs[c + 1], ys[r]), r < nr ? line(xs[c], ys[r], xs[c], ys[r + 1]) : undefined]) {
      if (!e) continue;
      const k = alike(e);
      if (!k) { if (kinds.length < 40) kinds.push({ ...e }); } else if ((e.sure ?? 0) > (k.sure ?? 0)) Object.assign(k, e);
      if (e === line(xs[c], ys[r], xs[c + 1], ys[r])) at.push((alike(e) ?? e).width);
    }
    under.push(at.length ? median(at) : 0);
  }
  const inner = all.filter((q) => inside(q, t)), within = inner.filter((q) => !inner.some((o) => inside(q, o)));
  let rise = 0; // what rows need more than they had
  const rowsXml = t.rows.map((row, r) => {
    let cells = '', high = 0;
    for (let c = 0; c < nc;) {
      const m = root.get(r * nc + c), c1 = m ? m[3] : c, r1 = m ? m[2] : r, r0 = m ? m[0] : r;
      const area: Rect = { x: xs[c], y: ys[r0], width: xs[c1 + 1] - xs[c], height: ys[r1 + 1] - ys[r0] };
      const fill = bare && mainColor(bare, { x: area.x + 1.5, y: area.y + 1.5, width: Math.max(1, area.width - 3), height: Math.max(1, area.height - 3) });
      const text = r === r0 ? row[c] ?? '' : '';
      let content = '', valign = 'top', turn = '';
      const its = r === r0 ? own.get(r * nc + c) ?? [] : [];
      const mine = r === r0 ? within.filter((q) => holds(area, q.rect, 0)) : [];
      if (mine.length) {
        // a table of its own in the cell: the words over it, the table, the words under it, each where it stands
        const free = cellLines(its.filter((i) => !mine.some((q) => holds(q.rect, i, 2)))).filter((l) => l.text.trim());
        let cur = area.y;
        const say = (ls: Line[]) => { if (!ls.length) return; const made = boxed(cx, ls, xs[c] + 2, xs[c1 + 1] - 2, cur); content += made.xml; cur += made.height; };
        const gap = (h: number) => { content += cx.w.gap(Math.max(1, h)); cur += Math.max(1, h); };
        for (const q of mine) {
          const over = free.filter((l) => l.y + l.height / 2 < bottom(q.rect));
          say(over); free.splice(0, free.length, ...free.filter((l) => !over.includes(l)));
          const made = tableXml(cx, pt, lines, q, bare, xs[c] + 2, false, inner);
          if (made.rect.y - cur > 1 || content.endsWith('</w:tbl>')) gap(made.rect.y - cur);
          content += made.xml; cur = Math.max(cur, made.rect.y) + made.rect.height;
        }
        if (free.length) say(free); else gap(1);
        if (r1 === r) high = Math.max(high, cur - area.y);
      } else if (text && its.length) {
        const angle = its.every((i) => i.angle) ? Math.round((((its[0].angle ?? 0) % 360) + 360) % 360) : 0;
        const wordsIn = (s: string) => s.replace(/\s+/g, '');
        const ls = angle ? [] : cellLines(its);
        if (ls.length && wordsIn(ls.map((l) => l.text).join('')) === wordsIn(text)) {
          const top = Math.min(...ls.map((l) => l.y)) - area.y, end = bottom(area) - Math.max(...ls.map((l) => l.y + l.height));
          valign = Math.abs(top - end) < Math.max(3, area.height * 0.12) ? 'center' : end < 3 && top > 3 ? 'bottom' : 'top';
          const made = boxed(cx, ls, xs[c] + 2, xs[c1 + 1] - 2, valign === 'top' ? area.y : undefined, area.height - under[r1 + 1]);
          content = made.xml;
          if (r1 === r) high = Math.max(high, made.height);
        } else {
          if (angle === 90 || angle === 270) { turn = `<w:textDirection w:val="${angle === 90 ? 'tbRl' : 'btLr'}"/>`; valign = 'center'; }
          const l = Math.min(...its.map((i) => i.x)) - xs[c], e = xs[c1 + 1] - Math.max(...its.map(right));
          content = cx.w.para({ runs: styled(text, its, (i) => cx.styles.of(i)), align: turn || (l > 6 && Math.abs(l - e) < 4) ? 'center' : e < 8 && l > e + 6 ? 'right' : 'left', left: turn ? 0 : Math.max(0, Math.min(l - 2, l > 12 && e >= 8 && Math.abs(l - e) >= 4 ? l - 2 : 0)), right: 0, first: 0, before: 0, line: 1 });
        }
      } else if (text) content = cx.w.para({ runs: [{ text, s: { ...cx.w.base, size: Math.max(2, Math.min(cx.w.base.size, Math.round(area.height * 1.4) / 2)) } }], align: 'left', left: 0, right: 0, first: 0, before: 0, line: 1 });
      if (!content) content = `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/><w:rPr><w:sz w:val="${Math.max(2, Math.min(18, Math.round(area.height)))}"/></w:rPr></w:pPr></w:p>`;
      const e = (ax: number, ay: number, bx: number, by: number) => { const l = line(ax, ay, bx, by); return l && (alike(l) ?? l); };
      const [L, R, T, B] = [xs[c], xs[c1 + 1], ys[r], ys[r + 1]];
      cells += `<w:tc><w:tcPr><w:tcW w:w="${tw(area.width)}" w:type="dxa"/>${c1 > c ? `<w:gridSpan w:val="${c1 - c + 1}"/>` : ''}${r1 > r0 ? `<w:vMerge${r === r0 ? ' w:val="restart"' : ''}/>` : ''}<w:tcBorders>${b('top', r === r0 ? e(L, T, R, T) : undefined)}${b('left', e(L, T, L, B))}${b('bottom', r === r1 ? e(L, B, R, B) : undefined)}${b('right', e(R, T, R, B))}</w:tcBorders>${fill && fill.share > 0.3 && !pale(fill.rgb) ? `<w:shd w:val="clear" w:color="auto" w:fill="${hex(fill.rgb[0], fill.rgb[1], fill.rgb[2])}"/>` : ''}${turn}<w:vAlign w:val="${valign}"/></w:tcPr>${content}</w:tc>`;
      c = c1 + 1;
    }
    // (the line under a row is added to its height)
    rise += Math.max(0, high - (ys[r + 1] - ys[r] - under[r + 1]));
    return `<w:tr><w:trPr><w:cantSplit/><w:trHeight w:val="${tw(Math.max(1, ys[r + 1] - ys[r] - under[r + 1]))}" w:hRule="atLeast"/>${r <= head && nr > head + 3 ? '<w:tblHeader/>' : ''}</w:trPr>${cells}</w:tr>`;
  }).join('');
  const width = xs[xs.length - 1] - xs[0];
  const pos = float ? `<w:tblpPr w:leftFromText="0" w:rightFromText="0" w:vertAnchor="page" w:horzAnchor="page" w:tblpX="${Math.max(1, tw(xs[0]))}" w:tblpY="${Math.max(1, tw(ys[0]))}"/>` : '';
  return {
    rect: { x: xs[0], y: ys[0], width, height: ys[ys.length - 1] - ys[0] + rise },
    xml: `<w:tbl><w:tblPr>${pos}<w:tblW w:w="${tw(width)}" w:type="dxa"/>${float ? '' : `<w:tblInd w:w="${tw(xs[0] - x0)}" w:type="dxa"/>`}<w:tblLayout w:type="fixed"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="40" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="40" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${xs.slice(1).map((x, k) => `<w:gridCol w:w="${tw(x - xs[k])}"/>`).join('')}</w:tblGrid>${rowsXml}</w:tbl>`,
  };
}

/** The lines of text in a cell. */
function cellLines(items: TextItem[]): Line[] {
  const rows: TextItem[][] = [];
  for (const i of [...items].sort((a, b) => baseOf(a) - baseOf(b))) { const l = rows[rows.length - 1]; if (l && Math.abs(baseOf(l[0]) - baseOf(i)) < Math.min(l[0].height, i.height) * 0.45) l.push(i); else rows.push([i]); }
  return rows.map((l) => {
    l.sort((a, b) => a.x - b.x);
    let text = '';
    l.forEach((i, k) => { const p = l[k - 1]; text += (p && i.x - right(p) > i.fontSize * 0.15 && !text.endsWith(' ') && !i.str.startsWith(' ') ? ' ' : '') + i.str; });
    const y = Math.min(...l.map((i) => i.y));
    return { y, height: Math.max(...l.map(bottom)) - y, fontSize: median(l.map((i) => i.fontSize)), items: l, x0: l[0].x, x1: Math.max(...l.map(right)), text: text.replace(/ +/g, ' ').trim(), bold: false, italic: false, region: 0 };
  });
}

/* ------------------------------------------------------------------ the document */

/** One thing in the flow of a page. */
interface Placed { top: number; bottom: number; x0: number; x1: number; region: number; lines?: Line[]; heading?: number; table?: Table; picture?: Rect; formula?: FormulaRow; /** a formula shown as it looks on the page */ drawn?: { rect: Rect; items: TextItem[] }; /** "(3)" beside a formula */ number?: FormulaZone['number'] }
interface Column { x0: number; x1: number; top: number; bottom: number; things: Placed[] }

/**
 * A formula or drawing as wide as the page between columns of text belongs to none of them: the columns end above it
 * and begin anew under it. (It was put into the column its left end lies in, which would then be as wide as the page.)
 */
function splitByWide(things: Placed[]): Placed[] {
  const wide = (t: Placed) => !!(t.formula || t.drawn || t.picture), spans = new Map<number, { x0: number; x1: number }>();
  for (const t of things) if (!wide(t)) { const s = spans.get(t.region); if (s) { s.x0 = Math.min(s.x0, t.x0); s.x1 = Math.max(s.x1, t.x1); } else spans.set(t.region, { x0: t.x0, x1: t.x1 }); }
  if (spans.size < 2 || things.length > 3000) return things;
  const cuts = things.filter((t) => {
    const own = spans.get(t.region);
    return wide(t) && own && [...spans].some(([k, s]) => k !== t.region && (s.x0 > own.x1 - 2 || s.x1 < own.x0 + 2) && Math.min(t.x1, s.x1) - Math.max(t.x0, s.x0) > (s.x1 - s.x0) * 0.2)
      && !things.some((q) => q !== t && q.top < t.bottom - 3 && q.bottom > t.top + 3);
  }).sort((a, b) => a.top - b.top);
  if (!cuts.length || cuts.length > 60) return things;
  const out: Placed[] = [], bands: Placed[][] = Array.from({ length: cuts.length + 1 }, () => []), step = Math.max(...things.map((t) => t.region)) + 1;
  for (const t of things) if (!cuts.includes(t)) bands[cuts.filter((c) => c.top < (t.top + t.bottom) / 2).length].push(t);
  bands.forEach((b, k) => { for (const t of b) t.region += 2 * k * step; out.push(...b); if (cuts[k]) { cuts[k].region = (2 * k + 1) * step; out.push(cuts[k]); } });
  return out;
}

/** The parts of a page one under the other; each of one column, or of several side by side. */
function columnsOf(things: Placed[]): Column[][] {
  const out: Column[][] = [];
  const grow = (c: Column, t: Placed) => { c.x0 = Math.min(c.x0, t.x0); c.x1 = Math.max(c.x1, t.x1); c.top = Math.min(c.top, t.top); c.bottom = Math.max(c.bottom, t.bottom); c.things.push(t); };
  // by region first
  const parts: Column[] = [];
  let last = NaN;
  for (const t of things) {
    if (t.region !== last || !parts.length) parts.push({ x0: Infinity, x1: -Infinity, top: Infinity, bottom: -Infinity, things: [] });
    last = t.region;
    grow(parts[parts.length - 1], t);
  }
  for (const p of parts) {
    const g = out[out.length - 1], c = g?.[g.length - 1];
    const beside = g && p.x0 > c.x1 - 2 && Math.min(p.bottom, Math.max(...g.map((q) => q.bottom))) - Math.max(p.top, Math.min(...g.map((q) => q.top))) > 0.3 * Math.min(p.bottom - p.top, c.bottom - c.top);
    if (beside) g.push(p);
    else if (g && g.length > 1 && p.x0 > g[g.length - 2].x1 - 2 && p.top > c.bottom - 4 && p.top < Math.max(...g.map((q) => q.bottom))) p.things.forEach((t) => grow(c, t));
    else out.push([p]);
  }
  // columns that go on under each other are one set of columns, also over a line or two that were not seen to belong to one of them
  const within = (g: Column[], t: Placed) => g.findIndex((c) => t.x0 > c.x0 - 6 && t.x1 < c.x1 + 6);
  const alike = (a: Column[], b: Column[]) => a.length > 1 && a.length === b.length && a.every((c, k) => Math.abs(c.x0 - b[k].x0) < 6 && Math.abs(c.x1 - b[k].x1) < 12);
  for (let k = 0; k + 1 < out.length;) {
    const g = out[k], n = out[k + 1], m = out[k + 2];
    if (alike(g, n)) { n.forEach((c, i) => c.things.forEach((t) => grow(g[i], t))); out.splice(k + 1, 1); }
    else if (m && n.reduce((v, c) => v + c.things.length, 0) < 6 && alike(g, m) && n.every((c) => c.things.every((t) => within(g, t) >= 0))) { n.flatMap((c) => c.things).forEach((t) => grow(g[within(g, t)], t)); out.splice(k + 1, 1); }
    else k++;
  }
  // parts of one column that follow each other are one part
  const joined: Column[][] = [];
  for (const g of out) { const l = joined[joined.length - 1]; if (l?.length === 1 && g.length === 1) g[0].things.forEach((t) => grow(l[0], t)); else joined.push(g); }
  return joined;
}

export interface DocxResult { docx: Uint8Array; found: { headings: number; paragraphs: number; listItems: number; tables: number; pictures: number; /** formulas written as equations, and those kept as pictures */ equations: number; drawnFormulas: number }; notes: string[] }

const MAX_INK = 250e6; // picture points of a document
const MAX_PICTURES = 600; // of a document; the pages after that keep their text only

export async function pdfToDocx(engine: Engine | undefined, bytes: Uint8Array, o: { pages?: string; title?: string; /** every line ends where it does on the page, as a line break */ fixed?: boolean } = {}): Promise<DocxResult> {
  if (!engine) throw new PdfToolError('This operation needs the rendering engine');
  // figures with their lettering, and formulas on lines of their own, are no text: they are taken out before lines and columns are looked for
  const formulas = new Map<number, FormulaZone[]>(), figures = new Map<number, Figure[]>(), bares = new Map<number, PagePixels>();
  const inText = new Map<number, InlineFormula[]>();
  /** Formulas within the sentences of a page give their place to one sign each. */
  const held = (pt: PageText): PageText => {
    // angle brackets of formulas come as those of Chinese writing, a full sign wide
    if (pt.items.some((i) => /[\u2329\u232a\u3008\u3009]/.test(i.str)) && !pt.items.some((i) => /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(i.str))) pt = { ...pt, items: pt.items.map((i) => (/[\u2329\u232a\u3008\u3009]/.test(i.str) ? { ...i, str: i.str.replace(/[\u2329\u3008]/g, '\u27e8').replace(/[\u232a\u3009]/g, '\u27e9') } : i)) };
    if (pt.items.some((i) => HELD_IN.test(i.str))) return pt;
    const own = findInline(pt, detectTables(pt, buildLines(pt)).filter((t) => t.bands).map((t) => t.rect));
    if (!own.length) return pt;
    inText.set(pt.page, own);
    const first = new Map(own.map((z, k) => [z.items[0], k])), taken = new Set(own.flatMap((z) => z.items)), drawn = new Set(own.flatMap((z) => z.rules));
    return { ...pt, rules: pt.rules?.filter((r) => !drawn.has(r)), items: pt.items.flatMap((i) => {
      const k = first.get(i);
      if (k === undefined) return taken.has(i) ? [] : [i];
      const z = own[k], l = z.like;
      return [{ ...l, str: String.fromCharCode(HELD + k), x: z.rect.x, width: z.rect.width, y: z.base - (baseOf(l) - l.y), baseline: z.base, origin: { x: z.rect.x, y: z.base } }];
    }) };
  };
  // points looked at for lettering that does not show, in the whole document
  const looks = new Limit(3e8);
  const barePage = async (page: number) => bares.get(page) ?? await engine.renderPixels?.(bytes, page, { dpi: 110, annotations: false, text: false }).catch(() => undefined);
  const { pages: pts, headingLevel } = await analysePages(engine, bytes, o.pages, async (pt) => {
    const bare = pt.items.length ? await barePage(pt.page) : undefined;
    if (bare) {
      if (bares.size < 40) bares.set(pt.page, bare);
      const ink = inkAreas(bare, []);
      // drawings bring lettering that their frame cuts off (the date a program put under a chart): it is not on the page
      if (ink.some((a) => a.width > 40 && a.height > 40)) {
        const all = await engine.renderPixels?.(bytes, pt.page, { dpi: 110, annotations: false }).catch(() => undefined);
        const said = pt.items.filter((i) => i.str.trim() && !HELD_IN.test(i.str));
        const gone = new Set<TextItem>();
        if (all) for (const i of said) {
          const others = said.length < 5000 ? said.filter((q) => q !== i && q.x < right(i) + 1 && right(q) > i.x - 1 && q.y < bottom(i) + 1 && bottom(q) > i.y - 1).slice(0, 30) : [];
          if (!looks.take((i.width * i.height * all.scale * all.scale + 50) * (1 + others.length / 4))) break;
          if (!leavesInk(all, bare, i, others)) gone.add(i);
        }
        // (many: a scan with its words laid under it)
        if (gone.size && gone.size < said.length * 0.4) pt = { ...pt, items: pt.items.filter((i) => !gone.has(i)) };
      }
      const own = findFigures(pt, bare, ink, () => detectTables(pt, buildLines(pt)).filter((t) => t.bands).map((t) => t.rect));
      if (own.length) {
        figures.set(pt.page, own);
        const taken = new Set(own.flatMap((f) => f.items));
        pt = { ...pt, items: pt.items.filter((i) => !taken.has(i)), rules: pt.rules?.filter((r) => !own.some((f) => holds(f.rect, { x: r.x1, y: r.y1, width: r.x2 - r.x1, height: r.y2 - r.y1 }))) };
      }
    }
    if (!findFormulas(pt).length) return held(pt);
    const zones = findFormulas(pt, detectTables(pt, buildLines(pt)).map((t) => ({ ...t.rect, ruled: !!t.bands })));
    if (!zones.length) return held(pt);
    formulas.set(pt.page, zones);
    // (a number at the left stays text beside its formula)
    for (const z of zones) if (z.number && z.number.rect.x < z.rect.x) z.number = undefined;
    const taken = new Set(zones.flatMap((z) => [...z.items, ...(z.number?.items ?? [])])), drawn = new Set(zones.flatMap((z) => z.rules));
    return held({ ...pt, items: pt.items.filter((i) => !taken.has(i)), rules: pt.rules?.filter((r) => !drawn.has(r)) });
  });
  const words = vocabulary(pts.flatMap((p) => p.lines.map((l) => l.text)));
  const found = { headings: 0, paragraphs: 0, listItems: 0, tables: 0, pictures: 0, equations: 0, drawnFormulas: 0 }, notes: string[] = [];
  // the time spent on reading formulas: a file made to keep the program busy with them gets pictures from then on
  let reading = 0;
  const doc = await loadToRead(bytes).catch(() => undefined);

  // (lines hold copies of the pieces that were cut)
  const pieces = [...new Set(pts.flatMap((p) => [...p.pt.items, ...p.lines.flatMap((l) => l.items)]))];
  // a face whose name says nothing may still say in the file that it is slanted
  const slanted = doc ? slantedFonts(doc) : undefined;
  if (slanted?.size) for (const i of pieces) if (i.fontName && slanted.has(i.fontName)) i.fontName += '-Italic';
  takeFonts(pieces);

  // the type most of the text is set in, which is the document's own
  const count = new Map<string, { font: string; size: number; n: number }>();
  for (const p of pts) for (const i of p.pt.items) { const f = fontOf(i).font, size = Math.round(i.fontSize * 2) / 2, k = `${f} ${size}`, c = count.get(k); if (c) c.n += i.str.length; else count.set(k, { font: f, size, n: i.str.length }); }
  const main = [...count.values()].sort((a, b) => b.n - a.n)[0] ?? { font: 'Calibri', size: 11 };
  const base: Style = { font: main.font, size: Math.max(1, main.size), bold: false, italic: false, color: '000000', under: false, rise: 0 };
  const w = new Writer(base, new Map());

  // edges of the text on each page
  const layouts = pts.map((pa) => pageLayout(pa, headingLevel));
  const upright = (l: Line) => l.items.filter((i) => !i.angle).length * 2 >= l.items.length;
  const foot = pageNumbers(pts, layouts);
  let body = '', sect = '', scans = 0, dropped = 0, ink = 0;
  const sections: string[] = [];
  interface Geometry { w: number; h: number; l: number; r: number; t: number; b: number }
  const geo = pts.map((pa): Geometry => {
    const own = pa.lines.filter((l) => upright(l) && l.x1 > l.x0), W = pa.pt.width, H = pa.pt.height;
    const xs = [...own.map((l) => [l.x0, l.x1]), ...pa.tables.map((t) => [t.rect.x, right(t.rect)])], ys = [...own.map((l) => [l.y, l.y + l.height]), ...pa.tables.map((t) => [t.rect.y, bottom(t.rect)])];
    const l = xs.length ? Math.max(8, Math.min(...xs.map((x) => x[0]))) : 56, r = xs.length ? Math.max(8, W - Math.max(...xs.map((x) => x[1]))) : 56;
    // (widely spaced lines begin well over their letters)
    const head = own.length ? own.reduce((a, q) => (q.y < a.y ? q : a)) : undefined, under = head && own.filter((q) => q.region === head.region && q.y > head.y + 1).sort((a, q) => a.y - q.y)[0], loose = !!head && !!under && under.y - head.y > head.fontSize * 1.6 && under.y - head.y < head.fontSize * 3;
    return { w: W, h: H, l: Math.min(l, W * 0.4), r: Math.min(r, W * 0.4), t: ys.length ? Math.max(8, Math.min(H * 0.6, Math.min(...ys.map((y) => y[0])) - (loose ? 10 : 4))) : 56, b: 14 };
  });
  // pages of one size share their margins
  const setUp = geo.map((g) => { const like = geo.filter((q) => Math.abs(q.w - g.w) < 1 && Math.abs(q.h - g.h) < 1); return { w: g.w, h: g.h, l: Math.min(...like.map((q) => q.l)), r: Math.min(...like.map((q) => q.r)), t: Math.min(...like.map((q) => q.t)), b: 14 }; });
  const sectXml = (g: Geometry, cols: Column[], type: 'nextPage' | 'continuous') => {
    const c = cols.length > 1 ? `<w:cols w:num="${cols.length}" w:space="0" w:equalWidth="0">${cols.map((q, k) => { const x0 = k ? q.x0 : g.l, x1 = k === cols.length - 1 ? g.w - g.r : q.x1; return `<w:col w:w="${tw(x1 - x0)}"${k < cols.length - 1 ? ` w:space="${tw(Math.max(0, cols[k + 1].x0 - x1))}"` : ''}/>`; }).join('')}</w:cols>` : '<w:cols w:space="0"/>';
    return `<w:sectPr>${foot ? `<w:${foot.top ? 'header' : 'footer'}Reference w:type="default" r:id="rIdF"/>` : ''}<w:type w:val="${type}"/><w:pgSz w:w="${tw(g.w)}" w:h="${tw(g.h)}"${g.w > g.h ? ' w:orient="landscape"' : ''}/><w:pgMar w:top="${tw(g.t)}" w:right="${tw(g.r)}" w:bottom="${tw(g.b)}" w:left="${tw(g.l)}" w:header="${tw(foot?.top ? foot.edge : 0)}" w:footer="${tw(foot && !foot.top ? foot.edge : 0)}" w:gutter="0"/>${foot && !sections.length && foot.start !== 1 ? `<w:pgNumType w:start="${foot.start}"/>` : ''}${c}</w:sectPr>`;
  };

  for (const [pi, pa] of pts.entries()) {
    const { pt, lines, tables } = pa, g = setUp[pi];
    const full = await engine.renderPixels?.(bytes, pt.page, { dpi: 110, annotations: false }).catch(() => undefined);
    const bare = full && await barePage(pt.page);
    bares.delete(pt.page);
    // colours: as the page says them, or measured
    const said = new Map<string, string>();
    let signs: PageGlyphs | undefined;
    try {
      if (doc) { const page = doc.getPage(pt.page - 1), pg = signs = pageGlyphs(doc, page), known = new Map<string, string | undefined>(); for (const q of pg.glyphs) { const s = pg.shows.get(q.op); if (!s || s.invisible) continue; if (!known.has(s.fill)) known.set(s.fill, fillColor(doc, page, s.fill)); const c = known.get(s.fill); if (c) said.set(`${Math.round(q.ox)} ${Math.round(q.oy)}`, c); } }
    } catch { /* measured then */ }
    const seen = new Map<TextItem, string | undefined>();
    const limit = new Limit(6e7);
    const color = (i: TextItem): string => {
      const x = Math.round(i.origin?.x ?? i.x), y = Math.round(i.origin?.y ?? baseOf(i));
      for (const dx of [0, -1, 1]) for (const dy of [0, -1, 1]) { const c = said.get(`${x + dx} ${y + dy}`); if (c) return c; }
      if (!full || !bare || !limit.take(i.width * i.height * full.scale * full.scale + 50)) return '000000';
      return seenColor(full, bare, i) || '000000';
    };
    // a scan with its text laid under it: the words are kept, their picture would be a second copy of them
    const sample = pt.items.filter((i) => i.str.trim());
    let scan = false;
    if (full && bare && sample.length) {
      const some = sample.filter((_, k) => k % Math.ceil(sample.length / 60) === 0);
      for (const i of some) seen.set(i, seenColor(full, bare, i));
      scan = some.filter((i) => !seen.get(i)).length > some.length * 0.6;
      if (scan) scans++;
    }
    const rules = pt.rules ?? [];
    const under = rules.length * pt.items.length > 3e7 ? [] : rules.filter((r) => r.y2 - r.y1 < 0.5 && !tables.some((t) => r.y1 > t.rect.y - 3 && r.y1 < bottom(t.rect) + 3 && r.x1 < right(t.rect) && r.x2 > t.rect.x)
      && lines.some((l) => l.items.some((i) => !i.angle && r.y1 > baseOf(i) - 0.5 && r.y1 < baseOf(i) + i.fontSize * 0.28 && r.x1 >= l.x0 - 3 && r.x2 <= l.x1 + 3 && r.x1 <= i.x + i.width * 0.3 && r.x2 >= i.x + i.width * 0.7))).slice(0, 3000);
    const bulletAreas: Rect[] = [];
    const cx: Cx = { w, words, fixed: !!o.fixed, styles: new PageStyles(scan ? () => '000000' : color, under), marks: new Map() };
    const inTable = new Set(tables.flatMap((t) => t.lineIndexes));
    if (bare && !scan) for (const [k, l] of lines.entries()) { const m = !inTable.has(k) && upright(l) && limit.take(l.fontSize * l.height * 6 + pt.items.length / 4) && drawnBullet(bare, l, pt.items); if (m) { cx.marks.set(l, m); bulletAreas.push(m.area); } }

    // pictures and fields of colour
    const zones = formulas.get(pt.page) ?? [];
    const drawings = figures.get(pt.page) ?? [];
    const inline = inText.get(pt.page) ?? [];
    const skip: Rect[] = [...bulletAreas, ...inline.map((z) => ({ x: z.rect.x - 1, y: z.rect.y - 2, width: z.rect.width + 2, height: z.rect.height + 3 })), ...drawings.map((f) => ({ x: f.rect.x - 2, y: f.rect.y - 2, width: f.rect.width + 4, height: f.rect.height + 4 })), ...zones.map((z) => ({ x: z.rect.x - 3, y: z.rect.y - 2, width: z.rect.width + 6, height: z.rect.height + 4 })), ...tables.flatMap((t) => { const e = t.bands ? 2.5 : 5;
      if (!t.bands) return rules.filter((q) => q.x1 < right(t.rect) + 8 && q.x2 > t.rect.x - 8 && q.y1 < bottom(t.rect) + 6 && q.y2 > t.rect.y - 6).slice(0, 1000).map((q) => ({ x: q.x1 - 1.5, y: q.y1 - 1.5, width: q.x2 - q.x1 + 3, height: q.y2 - q.y1 + 3 }));
      return { x: (t.cols ? Math.min(t.rect.x, t.cols[0][0]) : t.rect.x) - e - (t.bands ? 0 : 4), y: t.rect.y - e, width: t.rect.width + 2 * e + (t.bands ? 0 : 10), height: t.rect.height + 2 * e }; }), ...under.map((r) => ({ x: r.x1 - 1, y: r.y1 - 1.5, width: r.x2 - r.x1 + 2, height: 3 }))];
    let areas = bare && !(scan && sample.length > 5) ? inkAreas(bare, skip) : [];
    // in a table that has no lines of its own only real drawings count: its shaded rows are colours of cells
    const open = tables.filter((t) => !t.bands).map((t) => ({ x: t.rect.x - 9, y: t.rect.y - 5, width: t.rect.width + 18, height: t.rect.height + 10 }));
    areas = areas.filter((a) => !open.some((t) => holds(t, a)) || (a.width > 14 && a.height > 14 && mainColor(bare!, a).share < 0.985 && !fieldsOnly(bare!, a)));
    if (areas.length > 60) { const x = Math.min(...areas.map((a) => a.x)), y = Math.min(...areas.map((a) => a.y)); areas = [{ x, y, width: Math.max(...areas.map(right)) - x, height: Math.max(...areas.map(bottom)) - y }]; }
    if (w.media.length + areas.length > MAX_PICTURES) { dropped += areas.length; areas = []; }
    const whole = (a: Rect) => a.width * a.height > g.w * g.h * 0.45;

    // what flows, and what stands at its own place
    const things: Placed[] = [], loose: { lines: Line[]; turn: number }[] = [];
    const loosen = (ls: Line[], turn = 0) => {
      const p = loose[loose.length - 1], l = p?.lines[p.lines.length - 1], n = ls[0];
      if (p && !turn && !p.turn && n.y > l!.y && n.y - (l!.y + l!.height) < n.fontSize * 0.7 && n.x0 < l!.x1 && n.x1 > l!.x0 && Math.abs(n.fontSize - l!.fontSize) < 1.5) p.lines.push(...ls); else loose.push({ lines: [...ls], turn });
    };
    const label = (l: Line) => { const r = { x: l.x0, y: l.y, width: l.x1 - l.x0, height: l.height }; return areas.some((a) => !whole(a) && a.height > l.height * 0.6 && a.width > 12 && holds(a, r)); };
    for (const b of layouts[pi]) {
      if (b.type === 'table') { const r = b.table.rect; found.tables++; if (tables.some((o) => inside(b.table, o))) continue; things.push({ top: r.y, bottom: bottom(r), x0: r.x, x1: right(r), region: lines[b.table.lineIndexes[0]]?.region ?? 0, table: b.table }); continue; }
      if (b.type === 'furniture') { if (!foot) loosen(b.lines.map((k) => lines[k])); continue; }
      const ls = b.lines.map((k) => lines[k]);
      if (b.type === 'heading') found.headings++; else if (b.list || b.lines.some((k) => cx.marks.has(lines[k]))) found.listItems++; else found.paragraphs++;
      for (const l of ls.filter((q) => !upright(q))) { const a = Math.round((((l.items[0].angle ?? 0) % 360) + 360) % 360); loosen([l], a > 45 && a < 135 ? 90 : a > 225 && a < 315 ? 270 : 0); }
      const flat = ls.filter(upright);
      if (!flat.length) continue;
      if (flat.every(label)) { loosen(flat); continue; }
      // (what goes on in the next column begins anew there, and is measured by the edges of that column)
      const parts: Line[][] = [];
      for (const l of flat) { const e = parts[parts.length - 1]; if (e && e[0].region === l.region) e.push(l); else parts.push([l]); }
      const groups = parts.flatMap((q) => (b.type === 'heading' ? [q] : splitLines(q, Math.max(...lines.filter((l) => l.region === q[0].region).map((l) => l.x1)), cx.marks)));
      for (const q of groups) things.push({ top: Math.min(...q.map((l) => l.y)), bottom: Math.max(...q.filter((l) => l.region === q[0].region).map((l) => l.y + l.height)), x0: Math.min(...q.map((l) => l.x0)), x1: Math.max(...q.map((l) => l.x1)), region: q[0].region, lines: q, heading: b.type === 'heading' ? b.level : undefined });
    }
    // formulas, each line of them by itself, among what stands in the same column
    for (const z of zones) {
      const began = Date.now(), rows = o.fixed || !signs || reading > 20000 ? undefined : readFormula(z, signs, color(z.items[0])), made: Placed[] = [];
      reading += Date.now() - began;
      if (rows) {
        found.equations++;
        const at = z.number && baseOf(z.number.items[0]), near = at === undefined ? undefined : [...rows].sort((a, b) => Math.abs(a.base - at) - Math.abs(b.base - at))[0];
        for (const r of rows) made.push({ top: r.top, bottom: r.bot, x0: r.x0, x1: r.x1, region: 0, formula: r, number: r === near ? z.number : undefined });
      } else { found.drawnFormulas++; made.push({ top: z.rect.y, bottom: bottom(z.rect), x0: z.rect.x, x1: right(z.rect), region: 0, drawn: z, number: z.number }); }
      for (const p of made) {
        const mates = things.map((t, k) => ({ t, k })).filter(({ t }) => t.x0 < z.x1 - 2 && t.x1 > z.x0 + 2);
        const over = mates.filter(({ t }) => t.top <= p.top).sort((a, b) => b.t.top - a.t.top)[0], under = mates.filter(({ t }) => t.top > p.top).sort((a, b) => a.t.top - b.t.top)[0], by = over ?? under;
        p.region = by?.t.region ?? 0;
        things.splice(over ? over.k + 1 : under ? under.k : things.length, 0, p);
      }
    }
    // so does a figure; one with text beside it in its column stands at its own place
    const aside: Figure[] = [];
    for (const f of drawings) {
      const r = f.rect, mates = things.filter((t) => t.x0 < right(r) - 2 && t.x1 > r.x + 2), x0 = Math.min(r.x, ...mates.map((t) => t.x0)), x1 = Math.max(right(r), ...mates.map((t) => t.x1));
      if ([...things, ...drawings.filter((q) => q !== f).map((q) => ({ top: q.rect.y, bottom: bottom(q.rect), x0: q.rect.x, x1: right(q.rect) }))].some((t) => t.top < bottom(r) - 3 && t.bottom > r.y + 3 && (t.x0 + t.x1) / 2 > x0 && (t.x0 + t.x1) / 2 < x1)) { aside.push(f); continue; }
      const over = mates.filter((t) => t.top <= r.y).sort((a, b) => b.top - a.top)[0], under = mates.filter((t) => t.top > r.y).sort((a, b) => a.top - b.top)[0], by = over ?? under;
      things.splice(over ? things.indexOf(over) + 1 : under ? things.indexOf(under) : things.length, 0, { top: r.y, bottom: bottom(r), x0: r.x, x1: right(r), region: by?.region ?? 0, drawn: f });
    }
    // a picture with nothing beside it stands in the flow
    const behind: Rect[] = [];
    for (const a of areas) {
      const alone = !whole(a) && a.height > 14 && a.width > 14 && !things.some((t) => t.top < bottom(a) - 2 && t.bottom > a.y + 2) && !loose.some((q) => q.lines.some((l) => l.y < bottom(a) && l.y + l.height > a.y)) && !areas.some((q) => q !== a && q.y < bottom(a) && bottom(q) > a.y);
      if (alone || (!things.length && !loose.length && areas.length === 1)) { let at = things.findIndex((t) => t.top >= bottom(a) - 2 && t.x0 < right(a) && t.x1 > a.x); if (at < 0) at = things.length; things.splice(at, 0, { top: a.y, bottom: bottom(a), x0: a.x, x1: right(a), region: (things[at] ?? things[at - 1])?.region ?? 0, picture: a }); } else behind.push(a);
    }
    // (each drawing of the page costs as much as the page is crowded: from the third picture on they are cut from one drawing of it)
    const asked = [0, 0], sheets: (PagePixels | undefined)[] = [];
    const cutOut = async (a: Rect, worded = false): Promise<PagePixels> => {
      const n = worded ? 1 : 0, look = { dpi: worded ? 240 : 200, annotations: false, text: worded };
      if (++asked[n] < (worded ? 7 : 3)) return engine.renderPixels!(bytes, pt.page, { ...look, region: a, maxPixels: worded ? 3200 : 2600 });
      const sheet = sheets[n] ??= await engine.renderPixels!(bytes, pt.page, { ...look, maxPixels: 4000 });
      const sx = sheet.width / pt.width, sy = sheet.height / pt.height;
      const x0 = Math.max(0, Math.min(sheet.width - 1, Math.floor(a.x * sx))), y0 = Math.max(0, Math.min(sheet.height - 1, Math.floor(a.y * sy)));
      const width = Math.max(1, Math.min(sheet.width - x0, Math.round(a.width * sx))), height = Math.max(1, Math.min(sheet.height - y0, Math.round(a.height * sy)));
      const data = new Uint8ClampedArray(width * height * 4);
      for (let y = 0; y < height; y++) { const from = ((y0 + y) * sheet.width + x0) * 4; data.set(sheet.data.subarray(from, from + width * 4), y * width * 4); }
      return { ...sheet, width, height, data };
    };
    /** few colours: a drawing, no photograph */
    const few = (px: PagePixels) => { const tones = new Set<number>(); for (let k = 0; k < px.data.length && tones.size < 300; k += 4 * Math.max(1, Math.floor(px.data.length / 40000))) tones.add((px.data[k] << 16) | (px.data[k + 1] << 8) | px.data[k + 2]); return tones.size < 256; };
    const shot = async (a: Rect): Promise<string | undefined> => {
      try {
        const px = await cutOut(a);
        if ((ink += px.width * px.height) > MAX_INK) { dropped++; return undefined; }
        const png = few(px);
        found.pictures++;
        return w.picture(await engine.encodePixels!(px, png ? 'image/png' : 'image/jpeg', 0.9), png);
      } catch { return undefined; }
    };
    /** Part of the page as it looks, its text too. */
    const view = async (a: Rect): Promise<string | undefined> => {
      try {
        const px = await cutOut(a, true);
        if ((ink += px.width * px.height) > MAX_INK || w.media.length >= MAX_PICTURES) { dropped++; return undefined; }
        const png = few(px);
        return w.picture(await engine.encodePixels!(px, png ? 'image/png' : 'image/jpeg', 0.92), png);
      } catch { return undefined; }
    };
    let anchors = '';
    for (const a of behind) {
      const c = bare ? mainColor(bare, a) : undefined;
      if (c && (c.share > 0.985 || Math.min(a.width, a.height) < 2.5)) anchors += w.field(a, thinColor(bare!, a) ?? hex(c.rgb[0], c.rgb[1], c.rgb[2]));
      else { const rel = await shot(a); if (rel) anchors += w.floating(rel, a); }
    }
    const saying = (its: TextItem[]) => its.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim().slice(0, 400);
    // (without its picture what is written in it is kept as text)
    const inWords = (its: TextItem[]): Run[] => [{ text: its.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim(), s: cx.styles.of(its[0]) }];
    w.held.clear(); w.highs.clear();
    for (const [k, z] of inline.entries()) {
      const began = Date.now(), rows = o.fixed || !signs || reading > 20000 ? undefined : readFormula(z, signs, color(z.items[0])), c = String.fromCharCode(HELD + k);
      reading += Date.now() - began;
      if (rows?.length === 1) { found.equations++; w.held.set(c, mathInline(rows[0])); w.highs.set(c, rows[0].up + rows[0].down); continue; }
      // (how far large signs reach is a guess: nothing of the lines over and under it belongs in the picture)
      const by = pt.items.filter((i) => i.str.trim() && !i.angle && i.x < z.rect.x + z.rect.width && i.x + i.width > z.rect.x && i.fontSize > z.size * 0.8), under = Math.min(...by.filter((i) => baseOf(i) > z.base + z.size * 0.9).map((i) => baseOf(i) - i.fontSize * 0.74)), over = Math.max(...by.filter((i) => baseOf(i) < z.base - z.size * 0.9).map((i) => baseOf(i) + i.fontSize * 0.24));
      const low = Math.max(z.size * 0.24, Math.min(Math.max(0, bottom(z.rect) - z.base) + 0.5, under - z.base)), y = Math.min(z.base - z.size * 0.75, Math.max(z.rect.y - 0.5, over)), a: Rect = { x: z.rect.x - 0.3, y, width: z.rect.width + 0.6, height: z.base + low - y }, rel = await view(a);
      if (rel) { found.drawnFormulas++; w.held.set(c, w.inline(rel, a, saying(z.items)).replace('<w:r>', `<w:r><w:rPr><w:position w:val="-${Math.round(low * 2)}"/></w:rPr>`)); w.highs.set(c, a.height); } else w.held.set(c, inWords(z.items).map((q) => runXml(q, base)).join(''));
    }
    for (const f of aside) { const rel = await view(f.rect); if (rel) { found.pictures++; anchors += w.floating(rel, f.rect, saying(f.items)); } else anchors += w.textBox(f.rect, w.para({ runs: inWords(f.items), align: 'left', left: 0, right: 0, first: 0, before: 0, line: 1 })); }
    const boxOf = (ls: Line[], turn: number) => {
      const x0 = Math.min(...ls.map((l) => l.x0)), x1 = Math.max(...ls.map((l) => l.x1)), y0 = Math.min(...ls.map((l) => l.y)), y1 = Math.max(...ls.map((l) => l.y + l.height));
      if (turn) {
        const its = ls.flatMap((l) => l.items).sort((a, b) => (turn === 90 ? a.y - b.y : b.y - a.y)), runs = styled(its.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim(), its, (i) => cx.styles.of(i));
        if (runs.length) anchors += w.textBox({ x: x0 - 2, y: y0 - 6, width: x1 - x0 + 5, height: y1 - y0 + 12 }, w.para({ runs, align: 'center', left: 0, right: 0, first: 0, before: 0, line: 1 }), turn);
        return;
      }
      const top = paraOf(cx, [ls[0]], x0, x1, (x0 + x1) / 2)?.top ?? y0;
      const pad = Math.max(3, (x1 - x0) * (ls.some((l) => FOREIGN.test(l.text)) ? 0.12 : 0.03));
      const xml = boxed(cx, ls, x0 - pad, x1 + pad, top).xml;
      if (xml) anchors += w.textBox({ x: x0 - pad, y: top, width: x1 - x0 + 2 * pad, height: y1 - top + 6 }, xml, 0, ls.length > 1);
    };
    for (const q of loose) boxOf(q.lines, q.turn);

    const groups = columnsOf(splitByWide(things));
    // the foot of the page stands at its own place, whatever the text over it does
    for (let l = groups[groups.length - 1]; l?.length === 1;) {
      const th = l[0].things, t = th[th.length - 1], over = th[th.length - 2] ?? { bottom: Math.max(0, ...(groups[groups.length - 2] ?? []).map((c) => c.bottom)) };
      if (!t?.lines || t.lines.length > 2 || t.top < g.h * 0.9 || t.top - over.bottom < t.lines[0].fontSize * 1.5) break;
      boxOf(t.lines, 0); th.pop();
      if (!th.length) { groups.pop(); l = groups[groups.length - 1]; }
    }
    // so does a word at the side of the page (its number, a tab in the margin): it is no column
    for (const [k, cols] of groups.entries()) {
      if (cols.length < 2) continue;
      const aside = cols.filter((c) => c.x1 - c.x0 < g.w * 0.06 && c.things.every((t) => t.lines && t.lines.length === 1));
      if (!aside.length || aside.length === cols.length) continue;
      for (const c of aside) for (const t of c.things) boxOf(t.lines!, 0);
      groups[k] = cols.filter((c) => !aside.includes(c));
    }
    if (!groups.length) groups.push([{ x0: g.l, x1: g.w - g.r, top: g.t, bottom: g.t, things: [] }]);
    let cur = g.t, first = true;
    for (const cols of groups) {
      const many = cols.length > 1;
      // a part in columns is a section of its own, and so is what comes before and after it
      const newPage = first && pi > 0;
      const like = pi > 0 && Math.abs(setUp[pi - 1].w - g.w) < 1 && Math.abs(setUp[pi - 1].h - g.h) < 1;
      const begin = sect === '' ? false : many || sect.includes('w:num=') || (newPage && !like);
      if (begin) { body += w.gap(1, { sect }); sections.push(sect); if (!newPage) cur += 1; }
      if (sect === '' || begin) sect = sectXml(g, cols, newPage || sect === '' ? 'nextPage' : 'continuous');
      let breakBefore = newPage && !begin;
      const start = cur;
      let low = cur;
      for (const [k, c] of cols.entries()) {
        const x0 = many && k ? c.x0 : g.l, x1 = many && k < cols.length - 1 ? c.x1 : g.w - g.r, middle = many ? (c.x0 + c.x1) / 2 : g.w / 2;
        cur = start;
        let hold = anchors;
        anchors = '';
        const out: string[] = [];
        // (the line that holds the break still counts in the column before it: a paragraph of its own, next to nothing high)
        if (k) { out.push(w.gap(1, { keep: '<w:r><w:br w:type="column"/></w:r>' + hold })); hold = ''; cur += 1; }
        // what has to stand in a paragraph before a table can begin: the page break, the boxes of the page, the space over it
        const spacer = (pt: number) => { out.push(w.gap(Math.max(1, pt), { keep: hold, breakBefore })); cur += Math.max(1, pt); hold = ''; breakBefore = false; };
        for (const t of c.things) {
          if (t.table) {
            const float = t.top < cur - 8, made = tableXml(cx, pt, lines, t.table, bare, x0, float, tables);
            if (float) { if (hold || breakBefore || !out.length) spacer(1); } else {
              const gap = made.rect.y - cur;
              if (gap > 0.5 || hold || breakBefore || !out.length || out[out.length - 1].endsWith('</w:tbl>')) spacer(gap);
              cur = Math.max(cur, made.rect.y) + made.rect.height;
            }
            out.push(made.xml);
            continue;
          }
          if (t.picture) {
            const a = t.picture, rel = await shot(a), mid = Math.abs((a.x + right(a)) / 2 - (x0 + x1) / 2) < 4;
            out.push(`<w:p><w:pPr>${breakBefore ? '<w:pageBreakBefore/>' : ''}<w:spacing w:before="${tw(Math.max(0, Math.min(1500, a.y - cur)))}" w:after="0" w:line="240" w:lineRule="auto"/>${mid ? '<w:jc w:val="center"/>' : `<w:ind w:left="${tw(a.x - x0)}" w:right="${tw(Math.min(0, x1 - right(a)))}"/>`}<w:rPr><w:sz w:val="2"/></w:rPr></w:pPr>${hold}${rel ? w.inline(rel, a) : ''}</w:p>`);
            hold = ''; breakBefore = false;
            cur = Math.max(cur, a.y) + a.height;
            continue;
          }
          if (t.formula || t.drawn) {
            const r = t.formula, mid = (t.x0 + t.x1) / 2, centred = Math.abs(mid - (x0 + x1) / 2) < 4;
            const pad = t.drawn ? 3 : 0, a: Rect = { x: t.x0 - pad, y: t.top - pad, width: t.x1 - t.x0 + 2 * pad, height: t.bottom - t.top + 2 * pad };
            const top = r ? r.base - r.up : a.y, height = r ? r.up + r.down : a.height;
            if (breakBefore && top - cur > 1) spacer(top - cur);
            // the space over an equation is part of its line: if Word sets it a little higher or lower, what follows stays where it is
            const room = Math.max(0, Math.min(1500 - height, top - cur));
            // (Word breaks what is wider than its line: a little room to spare)
            const wide = t.x1 + 6 + (t.x1 - t.x0) * 0.04;
            // with its number at the edge a formula stands in the middle: the left edge is set so that this is where it was
            const number = t.number?.text.replace(/\s+/g, ' '), end = t.number ? Math.max(right(t.number.rect), x1 - 2) : x1;
            const left = r && number ? Math.max(0, 2 * mid - end - x0) /* (Word sets it off the edge of the column when this is less) */ : r ? (centred ? 0 : t.x0 - x0) : a.x - x0;
            const stretch = Math.min(0, x1 - (number ? end : wide));
            const pPr = `<w:pPr>${breakBefore ? '<w:pageBreakBefore/>' : ''}${!r && number ? `<w:tabs><w:tab w:val="right" w:pos="${tw(end - x0)}"/></w:tabs>` : ''}<w:spacing w:before="${r ? 0 : tw(room)}" w:after="0" ${r ? `w:line="${tw(room + height)}" w:lineRule="atLeast"` : 'w:line="240" w:lineRule="auto"'}/>${Math.abs(left) > 0.5 || stretch < -0.5 ? `<w:ind w:left="${tw(left)}" w:right="${tw(stretch)}"/>` : ''}<w:rPr>${r ? r.look : '<w:sz w:val="2"/>'}</w:rPr></w:pPr>`;
            if (r) {
              // (what has to stand before it goes into a paragraph of its own: an equation is alone in its line)
              if (hold) { out.push(w.gap(1, { keep: hold, breakBefore })); hold = ''; cur += 1; }
              out.push(`<w:p>${pPr}${mathPara(r, number || centred ? 'center' : 'left', number)}</w:p>`);
            } else {
              const rel = await view(a), z = t.number;
              if (rel && t.drawn !== undefined && drawings.includes(t.drawn as Figure)) found.pictures++;
              const s = z && cx.styles.of(z.items[0]);
              const lift = s ? Math.round(2 * (bottom(a) - baseOf(z.items[0]))) : 0;
              out.push(`<w:p>${pPr}${hold}${rel ? w.inline(rel, a, saying(t.drawn!.items)) : inWords(t.drawn!.items).map((q) => runXml(q, base)).join('')}${number ? `<w:r><w:tab/></w:r><w:r><w:rPr>${rPr(s!, base).replace(/(?=<w:sz |$)/, lift > 0 ? `<w:position w:val="${lift}"/>` : '')}</w:rPr><w:t>${esc(number)}</w:t></w:r>` : ''}</w:p>`);
              hold = '';
            }
            breakBefore = false;
            cur = Math.max(cur, top) + height;
            continue;
          }
          const p = paraOf(cx, t.lines!, x0, x1, middle, t.heading);
          if (!p) continue;
          // beside what is already there, or down where Word would begin a new page for it: a box of its own
          if ((t.lines!.length < 3 && p.top + p.height > g.h - g.b - 3) || p.top < cur - Math.max(6, t.lines![0].fontSize * 0.8)) { boxOf(t.lines!, 0); hold += anchors; anchors = ''; continue; }
          // (Word leaves out the space over a paragraph that begins a page)
          if (breakBefore && p.top - cur > 1) spacer(p.top - cur);
          p.p.before = Math.max(0, p.top - cur);
          p.p.keep = hold || undefined; p.p.breakBefore = breakBefore || undefined;
          hold = ''; breakBefore = false;
          if (t.heading && !w.headings.has(t.heading)) w.headings.set(t.heading, { ...lead(p.p.runs), under: false, rise: 0 });
          out.push(w.para(p.p));
          cur = Math.max(cur, p.top) + p.height;
        }
        if (hold || breakBefore) spacer(1);
        body += out.join('');
        low = Math.max(low, cur);
      }
      cur = low;
      first = false;
    }
  }
  if (body.endsWith('</w:tbl>')) body += w.gap(1);
  if (scans) notes.push(`${scans} scanned page(s): their recognised text was written, not their picture`);
  const lettered = [...figures.values()].reduce((n, f) => n + f.length, 0);
  if (found.drawnFormulas) notes.push(o.fixed ? `${found.drawnFormulas} formula(s) are pictures, to look as on the page` : `${found.drawnFormulas} formula(s) could not be read with certainty and were kept as pictures`);
  if (lettered) notes.push(`${lettered} figure(s) are pictures with their own lettering in them`);
  if (dropped) notes.push(`${dropped} picture(s) were left out: there are too many or too large ones`);
  return { docx: pack(w, body + sect, foot, o.title), found, notes };
}

/** The colour of a line or field drawn in one colour: what differs most from white in it. */
function thinColor(bare: PagePixels, a: Rect): string | undefined {
  const b = box(bare, a);
  let best = 20, at: number[] | undefined;
  for (let y = b.y0; y < b.y1; y++) for (let x = b.x0; x < b.x1; x += Math.max(1, (b.x1 - b.x0) >> 7)) { const c = rgbAt(bare, x, y), d = apart(c, WHITE); if (d > best) { best = d; at = c; } }
  return at && hex(at[0], at[1], at[2]);
}

interface Foot { top: boolean; edge: number; start: number; xml: (w: Writer) => string }

/** Page numbers at the same place on page after page: a header or footer that counts by itself. */
function pageNumbers(pts: PageAnalysis[], layouts: LayoutBlock[][]): Foot | undefined {
  if (pts.length < 2) return undefined;
  const at: { l: Line; pa: PageAnalysis; n: number; index: number }[] = [];
  layouts.forEach((bs, k) => {
    const f = bs.filter((b) => b.type === 'furniture');
    const l = f.length === 1 ? pts[k].lines[f[0].type === 'furniture' ? f[0].lines[0] : 0] : undefined, n = l && /\d+/.exec(l.text);
    if (l && n) at.push({ l, pa: pts[k], n: +n[0], index: k });
  });
  if (at.length < pts.length * 0.8) return undefined;
  const d = at[0].n - at[0].index, a = at[0], top = a.l.y < a.pa.pt.height / 2;
  const shape = (s: string) => s.replace(/\d+/, '#');
  if (d < 0 || !at.every((q) => q.n - q.index === d && Math.abs(q.l.y - a.l.y) < 4 && shape(q.l.text) === shape(a.l.text))) return undefined;
  const edge = Math.max(4, top ? a.l.y - 1 : a.pa.pt.height - a.l.y - a.l.height - 2), W = a.pa.pt.width, mid = (a.l.x0 + a.l.x1) / 2;
  return { top, edge, start: d, xml: (w) => {
    const s: Style = { ...fontOf(a.l.items[0]), size: Math.round(a.l.fontSize * 2) / 2, color: '000000', under: false, rise: 0 }, p = rPr(s, w.base);
    const run = (t: string) => runXml({ text: t, s }, w.base), field = (code: string, v: string) => `<w:fldSimple w:instr=" ${code} "><w:r>${p ? `<w:rPr>${p}</w:rPr>` : ''}<w:t>${v}</w:t></w:r></w:fldSimple>`;
    const m = /^(\D*)(\d+)(.*)$/.exec(a.l.text)!, total = /^(\D+)(\d+)$/.exec(m[3]);
    const all = total && +total[2] === d + pts.length - 1;
    return `<w:p><w:pPr><w:spacing w:before="0" w:after="0"/><w:jc w:val="${Math.abs(mid - W / 2) < W * 0.12 ? 'center' : mid > W / 2 ? 'right' : 'left'}"/></w:pPr>${m[1] ? run(m[1]) : ''}${field('PAGE', m[2])}${all && d === 1 ? run(total[1]) + field('NUMPAGES', total[2]) : m[3] ? run(m[3]) : ''}</w:p>`;
  } };
}

const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"';

function pack(w: Writer, body: string, foot: Foot | undefined, title?: string): Uint8Array {
  const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships', T = 'application/vnd.openxmlformats-officedocument.wordprocessingml';
  const b = w.base, f = esc(b.font), part = foot?.top ? 'header' : 'footer';
  const style = (n: number, s: Style) => `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/><w:pPr><w:keepNext/><w:outlineLvl w:val="${n - 1}"/></w:pPr><w:rPr>${rPr(s, b)}</w:rPr></w:style>`;
  const files: Record<string, string | Uint8Array> = {
    '[Content_Types].xml': `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="${T}.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="${T}.styles+xml"/><Override PartName="/word/settings.xml" ContentType="${T}.settings+xml"/>${w.bullets.length ? `<Override PartName="/word/numbering.xml" ContentType="${T}.numbering+xml"/>` : ''}${foot ? `<Override PartName="/word/${part}1.xml" ContentType="${T}.${part}+xml"/>` : ''}<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`,
    '_rels/.rels': `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
    'docProps/core.xml': `${HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${esc(title ?? '')}</dc:title><dc:creator>UstaPDF</dc:creator></cp:coreProperties>`,
    'word/document.xml': `${HEAD}<w:document ${NS}><w:body>${body}</w:body></w:document>`,
    'word/styles.xml': `${HEAD}<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="${f}" w:hAnsi="${f}" w:eastAsia="${f}" w:cs="${f}"/><w:sz w:val="${Math.round(b.size * 2)}"/><w:szCs w:val="${Math.round(b.size * 2)}"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:widowControl w:val="0"/><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${[...w.headings].sort((x, y) => x[0] - y[0]).map(([n, s]) => style(n, s)).join('')}</w:styles>`,
    'word/settings.xml': `${HEAD}<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:zoom w:percent="100"/><w:defaultTabStop w:val="708"/><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`,
    'word/_rels/document.xml.rels': `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdS" Type="${R}/styles" Target="styles.xml"/><Relationship Id="rIdT" Type="${R}/settings" Target="settings.xml"/>${w.bullets.length ? `<Relationship Id="rIdN" Type="${R}/numbering" Target="numbering.xml"/>` : ''}${foot ? `<Relationship Id="rIdF" Type="${R}/${part}" Target="${part}1.xml"/>` : ''}${w.media.map((m, k) => `<Relationship Id="rIdM${k + 1}" Type="${R}/image" Target="media/${m.name}"/>`).join('')}</Relationships>`,
  };
  if (w.bullets.length) files['word/numbering.xml'] = `${HEAD}<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${w.bullets.map((c, k) => `<w:abstractNum w:abstractNumId="${k}"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="${esc(c)}"/><w:lvlJc w:val="left"/></w:lvl></w:abstractNum>`).join('')}${w.bullets.map((_, k) => `<w:num w:numId="${k + 1}"><w:abstractNumId w:val="${k}"/></w:num>`).join('')}</w:numbering>`;
  if (foot) files[`word/${part}1.xml`] = `${HEAD}<w:${foot.top ? 'hdr' : 'ftr'} ${NS}>${foot.xml(w)}</w:${foot.top ? 'hdr' : 'ftr'}>`;
  const out: Record<string, Uint8Array> = {};
  for (const [k, v] of Object.entries(files)) out[k] = typeof v === 'string' ? strToU8(v) : v;
  for (const m of w.media) out[`word/media/${m.name}`] = m.data;
  return zipSync(out, { level: 6 });
}
