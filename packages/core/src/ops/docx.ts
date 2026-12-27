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
import { PdfToolError } from '../util.js';
import { zipSync, strToU8 } from 'fflate';
import { loadToRead } from './common.js';
import { esc } from './binary.js';
import { fillColor, pageGlyphs } from './glyphs.js';
import { analysePages, joinLines, pageLayout, segmentsOf, vocabulary, type LayoutBlock, type Line, type PageAnalysis, type Table } from './structure.js';

/* ------------------------------------------------------------------ type */

/** Height of a line over and under the baseline, in font sizes, as Word sets it. */
const METRICS: Record<string, [number, number]> = {
  Arial: [0.905, 0.245], 'Times New Roman': [0.891, 0.259], 'Courier New': [0.833, 0.3], Calibri: [0.952, 0.269], Cambria: [0.95, 0.222], Verdana: [1.005, 0.21],
  Tahoma: [1.0, 0.207], 'Segoe UI': [1.079, 0.251], Georgia: [0.917, 0.219], 'Comic Sans MS': [1.102, 0.291], 'Trebuchet MS': [0.939, 0.222], Garamond: [0.862, 0.263],
};
const metrics = (font: string) => METRICS[font] ?? [0.93, 0.24];
const KNOWN: [RegExp, string][] = [[/^times/i, 'Times New Roman'], [/^(helvetica|arial|liberationsans|nimbussans)(?!.*narrow)/i, 'Arial'], [/^(courier|liberationmono)/i, 'Courier New'], [/^(calibri|carlito)/i, 'Calibri'], [/^(cambria|caladea)/i, 'Cambria'],
  [/^liberationserif/i, 'Times New Roman'], [/^comicsans/i, 'Comic Sans MS'], [/^trebuchet/i, 'Trebuchet MS'], [/^segoeui/i, 'Segoe UI'], [/^(microsoftsansserif)/i, 'Microsoft Sans Serif'], [/^(symbol|wingdings|zapfdingbats)/i, '']];

interface Style { font: string; size: number; bold: boolean; italic: boolean; color: string; under: boolean; rise: 0 | 1 | -1 }
interface Run { text: string; s: Style }

function fontOf(it: TextItem): { font: string; bold: boolean; italic: boolean } {
  const raw = (it.fontName ?? '').replace(/^[A-Z]{6}\+/, '');
  const bold = /bold|black|heavy|demi|cmbx|,bd|-bd\b/i.test(raw), italic = /italic|oblique|-it\b/i.test(raw);
  const plain = it.fontFamily === 'serif' ? 'Times New Roman' : it.fontFamily === 'monospace' ? 'Courier New' : 'Arial';
  const bare = raw.replace(/[\s_]/g, '');
  for (const [re, name] of KNOWN) if (re.test(bare)) return { font: name || plain, bold, italic };
  // TeX faces, resource names and names of codes say nothing Word could look up
  let family = raw.split(/[-,]/)[0].replace(/(PSMT|PS|MT|Std|Pro)$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (family.length < 4 || /^(F\d+|T+\d+|Font ?\d*|g_d\d+.*|CM[A-Z]+\d*|SF[A-Z]{2}\d+|CID.*|Type ?3.*)$/i.test(family) || /\d{3,}/.test(family)) family = plain;
  return { font: family.slice(0, 31), bold, italic };
}

/** The font to take where one is not installed: of the same kind, and about as wide. Without this Word puts a serif face in place of any font it does not know. */
function standIn(name: string, family: string | undefined): { alt: string; kind: string } {
  if (family === 'monospace' || /mono|courier|console/i.test(name)) return { alt: 'Courier New', kind: 'modern' };
  if (family === 'serif' && !/sans/i.test(name)) return { alt: 'Times New Roman', kind: 'roman' };
  return { alt: /dejavu|vera/i.test(name) ? 'Verdana' : /narrow|condensed|cond\b/i.test(name) ? 'Arial Narrow' : /myriad|frutiger|gill|light|lato|source|open|carlito|corbel|candara/i.test(name) ? 'Calibri' : 'Arial', kind: 'swiss' };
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

/** Areas of the page, without its text, that are not empty: pictures, drawings, coloured fields, lines. */
function inkAreas(p: PagePixels, skip: Rect[]): Rect[] {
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
const same = (a: Style, b: Style) => a.font === b.font && a.size === b.size && a.bold === b.bold && a.italic === b.italic && a.color === b.color && a.under === b.under && a.rise === b.rise;

function rPr(s: Style, base: Style): string {
  const f = esc(s.font);
  return (s.font !== base.font ? `<w:rFonts w:ascii="${f}" w:hAnsi="${f}" w:eastAsia="${f}" w:cs="${f}"/>` : '')
    + (s.bold !== base.bold ? `<w:b${s.bold ? '' : ' w:val="0"'}/><w:bCs${s.bold ? '' : ' w:val="0"'}/>` : '') + (s.italic !== base.italic ? `<w:i${s.italic ? '' : ' w:val="0"'}/><w:iCs${s.italic ? '' : ' w:val="0"'}/>` : '')
    + (s.color !== base.color ? `<w:color w:val="${s.color}"/>` : '') + (s.size !== base.size ? `<w:sz w:val="${Math.round(s.size * 2)}"/><w:szCs w:val="${Math.round(s.size * 2)}"/>` : '')
    + (s.under ? '<w:u w:val="single"/>' : '') + (s.rise ? `<w:vertAlign w:val="${s.rise > 0 ? 'superscript' : 'subscript'}"/>` : '');
}
const runXml = (r: Run, base: Style) => {
  const p = rPr(r.s, base);
  return `<w:r>${p ? `<w:rPr>${p}</w:rPr>` : ''}${clean(r.text).split(/([\t\n])/).filter(Boolean).map((t) => (t === '\t' ? '<w:tab/>' : t === '\n' ? '<w:br/>' : `<w:t xml:space="preserve">${esc(t)}</w:t>`)).join('')}</w:r>`;
};

type Align = 'left' | 'center' | 'right' | 'both';
interface Tab { at: number; right?: boolean; dots?: boolean }
interface Para { runs: Run[]; align: Align; /** indents from the edges of the column, points */ left: number; right: number; first: number; before: number; /** distance of its lines as a multiple of the font's own */ line: number; tabs?: Tab[]; heading?: number; bullet?: string; breakBefore?: boolean; shade?: string; keep?: string }

class Writer {
  media: { name: string; data: Uint8Array }[] = [];
  bullets: string[] = [];
  /** fonts that may not be installed, with what to take instead */
  fonts = new Map<string, { alt: string; kind: string }>();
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
      + `<w:spacing w:before="${tw(Math.max(0, Math.min(1580, p.before)))}" w:after="0"${line !== 240 ? ` w:line="${line}" w:lineRule="auto"` : ''}/>`
      + (ind ? `<w:ind${ind}/>` : '') + (p.align !== 'left' ? `<w:jc w:val="${p.align}"/>` : '') + sect + `</w:pPr>${p.keep ?? ''}${p.runs.map((r) => runXml(r, base)).join('')}</w:p>`;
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
  inline(rel: string, r: Rect): string {
    const [id, g] = this.blip(rel, r);
    return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${emu(r.width)}" cy="${emu(r.height)}"/><wp:docPr id="${id}" name="Picture ${id}"/>${g}</wp:inline></w:drawing></w:r>`;
  }
  private anchor(r: Rect, behind: boolean, id: number, name: string, graphic: string): string {
    return `<wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="${1000 + id}" behindDoc="${behind ? 1 : 0}" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>${emu(r.x)}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>${emu(r.y)}</wp:posOffset></wp:positionV><wp:extent cx="${emu(r.width)}" cy="${emu(r.height)}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/><wp:docPr id="${id}" name="${name} ${id}"/><wp:cNvGraphicFramePr/>${graphic}</wp:anchor>`;
  }
  /** A picture at its place on the page, behind the text. */
  floating(rel: string, r: Rect): string {
    const [id, g] = this.blip(rel, r);
    return `<w:r><w:drawing>${this.anchor(r, true, id, 'Picture', g)}</w:drawing></w:r>`;
  }
  private shape(r: Rect, behind: boolean, name: string, fill: string, inner: string, body: string): string {
    const id = this.id++;
    return `<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing>${this.anchor(r, behind, id, name, `<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr${inner ? ' txBox="1"' : ''}/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${emu(r.width)}" cy="${emu(r.height)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fill ? `<a:solidFill><a:srgbClr val="${fill}"/></a:solidFill>` : '<a:noFill/>'}<a:ln><a:noFill/></a:ln></wps:spPr>${inner ? `<wps:txbx><w:txbxContent>${inner}</w:txbxContent></wps:txbx>` : ''}<wps:bodyPr${body} lIns="0" tIns="0" rIns="0" bIns="0" anchor="t"><a:noAutofit/></wps:bodyPr></wps:wsp></a:graphicData></a:graphic>`)}</w:drawing></mc:Choice></mc:AlternateContent></w:r>`;
  }
  /** A field of one colour, or a line. */
  field(r: Rect, color: string): string { return this.shape(r, true, 'Shape', color, '', ''); }
  /** Text in a box at its place; `turn`: degrees clockwise. */
  textBox(r: Rect, paras: string, turn = 0): string { return this.shape(r, false, 'Text', '', paras, ` wrap="square"${turn === 90 ? ' vert="vert"' : turn === 270 ? ' vert="vert270"' : ''}`); }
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

const lead = (runs: Run[]) => runs.reduce((m, r) => (r.s.size > m.size ? r.s : m), runs[0].s);
/** How far the first line of a paragraph reaches over its baseline, how far its last under it. */
const over = (runs: Run[], line = 1) => { const s = lead(runs), m = metrics(s.font); return s.size * (m[0] + (line - 1) * (m[0] + m[1])); };
const tall = (runs: Run[], line = 1) => { const s = lead(runs), m = metrics(s.font); return s.size * (m[0] + m[1]) * line; };

/** Lines that are set as one paragraph; a line that ends although the next word had room ends a paragraph. */
function splitLines(ls: Line[], edge: number, marks?: Cx['marks']): Line[][] {
  const own = Math.max(...ls.map((l) => l.x1)), r = ls.length >= 3 ? own : Math.max(own, edge);
  const wide = r - Math.min(...ls.map((l) => l.x0));
  const out: Line[][] = [];
  ls.forEach((l, k) => {
    const p = ls[k - 1];
    if (!p) { out.push([l]); return; }
    const first = l.items.find((i) => i.str.trim());
    const word = first ? first.width * Math.min(1, (first.str.trim().split(/\s/)[0].length + 0.5) / Math.max(1, first.str.length)) : 0;
    const centred = Math.abs((p.x0 + p.x1) / 2 - (l.x0 + l.x1) / 2) < 2.5 && Math.abs(p.x0 - l.x0) > 3;
    const room = centred ? wide - (p.x1 - p.x0) : r - p.x1;
    const newLine = p.region === l.region && room > word + l.fontSize * 0.8;
    if (newLine || marks?.has(l) || l.text.includes('\t') || p.text.includes('\t')) out.push([l]); else out[out.length - 1].push(l);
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
  if (near(rights.slice(0, -1), 1.5) && (ls.length >= 3 || (ls.length === 2 && r - rights[0] < 1 && x1 - r < 3))) return 'both';
  return 'left';
}

interface Cx { w: Writer; words: Set<string>; styles: PageStyles; /** bullets that are drawn, not written: where they begin, by the line they stand before */ marks: Map<Line, { x: number; sign: string }> }

/** The lines of a paragraph as runs, with tabs where the line leaves wide gaps. */
function lineRuns(cx: Cx, ls: Line[], left: number, edge: number, heading = false): { runs: Run[]; tabs?: Tab[]; bullet?: string; textX?: number } {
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
      const r = styled(s.text, s.items ?? [], style(l));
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
  const text = heading ? ls.map((l) => l.text.replace(/\t/g, ' ')).join('\n') : joinLines(ls.map((l) => l.text.replace(/\t/g, ' ')), cx.words);
  const runs = styled(text, ls.flatMap((l) => l.items), by);
  const m = heading ? null : BULLET.exec(clean(text));
  if (m && runs.length) return { ...cutBullet(runs, m[0]), bullet: m[1], textX: Math.min(...ls.slice(1).map((l) => l.x0)) };
  return { runs };
}
function cutBullet(runs: Run[], mark: string): { runs: Run[] } {
  let n = mark.length;
  const out: Run[] = [];
  for (const r of runs) { const t = r.text.slice(n); n = Math.max(0, n - r.text.length); if (t) out.push({ ...r, text: t }); }
  return { runs: out.length ? out : runs };
}

/** Paragraphs for a cell or a text box: placed by alignment in the width they have. */
function boxed(cx: Cx, ls: Line[], x0: number, x1: number, top?: number): { xml: string; align: Align } {
  let cur = top, align: Align = 'left';
  const xml = splitLines(ls, x1 - 2).map((g) => {
    const p = paraOf(cx, g, x0, x1, (x0 + x1) / 2);
    if (!p) return '';
    align = p.p.align;
    if (cur !== undefined) { p.p.before = Math.max(0, p.top - cur); cur = p.top + p.height; }
    return cx.w.para(p.p);
  }).join('');
  return { xml, align };
}

/** A paragraph from its lines, between the edges of its column. */
function paraOf(cx: Cx, ls: Line[], x0: number, x1: number, middle: number, heading?: number): { p: Para; top: number; height: number } | undefined {
  const align = alignOf(ls, x0, x1, middle);
  const r = lineRuns(cx, ls, x0, x1, !!heading), mark = heading ? undefined : cx.marks.get(ls[0]);
  if (!r.runs.length) return undefined;
  if (mark && !r.bullet) { r.bullet = mark.sign; r.textX = ls[0].x0; }
  const base = ls.map((l) => median(l.items.filter((i) => Math.abs(i.fontSize - l.fontSize) < 0.6).map(baseOf)) || l.y + l.height * 0.8);
  const same = ls.every((l) => l.region === ls[0].region);
  const pitch = ls.length > 1 && same ? (base[base.length - 1] - base[0]) / (ls.length - 1) : 0;
  const line = pitch > 0 ? Math.max(0.7, Math.min(3, Math.round((pitch / tall(r.runs)) * 200) / 200)) : 1;
  const l = Math.min(...ls.map((q) => q.x0)), e = Math.max(...ls.map((q) => q.x1));
  const p: Para = { runs: r.runs, align, left: 0, right: 0, first: 0, before: 0, line, tabs: r.tabs, heading, bullet: r.bullet };
  if (align === 'center') { const c = (l + e) / 2, off = 2 * (c - (x0 + x1) / 2); if (off > 1) p.left = off; else if (off < -1) p.right = -off; }
  else if (align === 'right') p.right = Math.max(0, x1 - e);
  else {
    const rest = ls.length > 1 ? Math.min(...ls.slice(1).map((q) => q.x0)) : ls[0].x0;
    p.left = Math.max(0, rest - x0); p.first = ls[0].x0 - Math.max(rest, x0);
    if (r.bullet && r.textX) { p.left = Math.max(0, r.textX - x0); p.first = (mark?.x ?? ls[0].x0) - Math.max(r.textX, x0); }
    // lines break where they did: the paragraph is as wide as it was, with a little room (a font of another make is not the same width)
    if (ls.length > 1) {
      // …as much room as there is before the first word of a next line would fit on the line above
      const fits = Math.min(...ls.slice(1).map((q, k) => { const i = q.items.find((v) => v.str.trim()), word = i ? i.width * Math.min(1, (i.str.trim().split(/\s/)[0].length + 0.8) / Math.max(1, i.str.length)) : 0; return ls[k].x1 + word; }));
      const room = Math.max(2, (e - l) * 0.012, Math.min((fits - e) * 0.6, (e - l) * 0.1));
      p.right = Math.max(-8, x1 - e - (align === 'both' ? 0 : room));
    }
    else p.right = Math.min(0, x1 - e - 6);
    if (Math.abs(p.right) < 1) p.right = 0;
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

function tableXml(cx: Cx, pt: PageText, lines: Line[], t: Table, bare: PagePixels | undefined, x0: number, float: boolean): { xml: string; rect: Rect } {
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
  const rowsXml = t.rows.map((row, r) => {
    let cells = '';
    for (let c = 0; c < nc;) {
      const m = root.get(r * nc + c), c1 = m ? m[3] : c, r1 = m ? m[2] : r, r0 = m ? m[0] : r;
      const area: Rect = { x: xs[c], y: ys[r0], width: xs[c1 + 1] - xs[c], height: ys[r1 + 1] - ys[r0] };
      const fill = bare && mainColor(bare, { x: area.x + 1.5, y: area.y + 1.5, width: Math.max(1, area.width - 3), height: Math.max(1, area.height - 3) });
      const text = r === r0 ? row[c] ?? '' : '';
      let content = '', valign = 'top', turn = '';
      const its = r === r0 ? own.get(r * nc + c) ?? [] : [];
      if (text && its.length) {
        const angle = its.every((i) => i.angle) ? Math.round((((its[0].angle ?? 0) % 360) + 360) % 360) : 0;
        const wordsIn = (s: string) => s.replace(/\s+/g, '');
        const ls = angle ? [] : cellLines(its);
        if (ls.length && wordsIn(ls.map((l) => l.text).join('')) === wordsIn(text)) {
          const top = Math.min(...ls.map((l) => l.y)) - area.y, end = bottom(area) - Math.max(...ls.map((l) => l.y + l.height));
          valign = Math.abs(top - end) < Math.max(3, area.height * 0.12) ? 'center' : end < top * 0.4 ? 'bottom' : 'top';
          content = boxed(cx, ls, xs[c] + 2, xs[c1 + 1] - 2).xml;
        } else {
          if (angle === 90 || angle === 270) { turn = `<w:textDirection w:val="${angle === 90 ? 'tbRl' : 'btLr'}"/>`; valign = 'center'; }
          const l = Math.min(...its.map((i) => i.x)) - xs[c], e = xs[c1 + 1] - Math.max(...its.map(right));
          content = cx.w.para({ runs: styled(text, its, (i) => cx.styles.of(i)), align: turn || (l > 6 && Math.abs(l - e) < 4) ? 'center' : e < 8 && l > e + 6 ? 'right' : 'left', left: turn ? 0 : Math.max(0, Math.min(l - 2, l > 12 && e >= 8 && Math.abs(l - e) >= 4 ? l - 2 : 0)), right: 0, first: 0, before: 0, line: 1 });
        }
      } else if (text) content = cx.w.para({ runs: [{ text, s: cx.w.base }], align: 'left', left: 0, right: 0, first: 0, before: 0, line: 1 });
      if (!content) content = `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/><w:rPr><w:sz w:val="${Math.max(2, Math.min(18, Math.round(area.height)))}"/></w:rPr></w:pPr></w:p>`;
      const e = (ax: number, ay: number, bx: number, by: number) => { const l = line(ax, ay, bx, by); return l && (alike(l) ?? l); };
      const [L, R, T, B] = [xs[c], xs[c1 + 1], ys[r], ys[r + 1]];
      cells += `<w:tc><w:tcPr><w:tcW w:w="${tw(area.width)}" w:type="dxa"/>${c1 > c ? `<w:gridSpan w:val="${c1 - c + 1}"/>` : ''}${r1 > r0 ? `<w:vMerge${r === r0 ? ' w:val="restart"' : ''}/>` : ''}<w:tcBorders>${b('top', r === r0 ? e(L, T, R, T) : undefined)}${b('left', e(L, T, L, B))}${b('bottom', r === r1 ? e(L, B, R, B) : undefined)}${b('right', e(R, T, R, B))}</w:tcBorders>${fill && fill.share > 0.3 && !pale(fill.rgb) ? `<w:shd w:val="clear" w:color="auto" w:fill="${hex(fill.rgb[0], fill.rgb[1], fill.rgb[2])}"/>` : ''}${turn}<w:vAlign w:val="${valign}"/></w:tcPr>${content}</w:tc>`;
      c = c1 + 1;
    }
    // (the line under a row is added to its height)
    return `<w:tr><w:trPr><w:cantSplit/><w:trHeight w:val="${tw(Math.max(1, ys[r + 1] - ys[r] - under[r + 1]))}" w:hRule="atLeast"/>${r <= head && nr > head + 3 ? '<w:tblHeader/>' : ''}</w:trPr>${cells}</w:tr>`;
  }).join('');
  const width = xs[xs.length - 1] - xs[0];
  const pos = float ? `<w:tblpPr w:leftFromText="0" w:rightFromText="0" w:vertAnchor="page" w:horzAnchor="page" w:tblpX="${Math.max(1, tw(xs[0]))}" w:tblpY="${Math.max(1, tw(ys[0]))}"/>` : '';
  return {
    rect: { x: xs[0], y: ys[0], width, height: ys[ys.length - 1] - ys[0] },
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
interface Placed { top: number; bottom: number; x0: number; x1: number; region: number; lines?: Line[]; heading?: number; table?: Table; picture?: Rect }
interface Column { x0: number; x1: number; top: number; bottom: number; things: Placed[] }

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
  // parts of one column that follow each other are one part
  const joined: Column[][] = [];
  for (const g of out) { const l = joined[joined.length - 1]; if (l?.length === 1 && g.length === 1) g[0].things.forEach((t) => grow(l[0], t)); else joined.push(g); }
  return joined;
}

export interface DocxResult { docx: Uint8Array; found: { headings: number; paragraphs: number; listItems: number; tables: number; pictures: number }; notes: string[] }

const MAX_INK = 250e6; // picture points of a document
const MAX_PICTURES = 600; // of a document; the pages after that keep their text only

export async function pdfToDocx(engine: Engine | undefined, bytes: Uint8Array, o: { pages?: string; title?: string } = {}): Promise<DocxResult> {
  if (!engine) throw new PdfToolError('This operation needs the rendering engine');
  const { pages: pts, headingLevel } = await analysePages(engine, bytes, o.pages);
  const words = vocabulary(pts.flatMap((p) => p.lines.map((l) => l.text)));
  const found = { headings: 0, paragraphs: 0, listItems: 0, tables: 0, pictures: 0 }, notes: string[] = [];
  const doc = await loadToRead(bytes).catch(() => undefined);

  // the type most of the text is set in, which is the document's own
  const count = new Map<string, { font: string; size: number; n: number }>();
  for (const p of pts) for (const i of p.pt.items) { const f = fontOf(i).font, size = Math.round(i.fontSize * 2) / 2, k = `${f} ${size}`, c = count.get(k); if (c) c.n += i.str.length; else count.set(k, { font: f, size, n: i.str.length }); }
  const main = [...count.values()].sort((a, b) => b.n - a.n)[0] ?? { font: 'Calibri', size: 11 };
  const base: Style = { font: main.font, size: Math.max(1, main.size), bold: false, italic: false, color: '000000', under: false, rise: 0 };
  const w = new Writer(base, new Map());
  for (const p of pts) for (const i of p.pt.items) { const f = fontOf(i).font; if (!METRICS[f] && !w.fonts.has(f) && w.fonts.size < 300) w.fonts.set(f, standIn(f, i.fontFamily)); }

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
    return { w: W, h: H, l: Math.min(l, W * 0.4), r: Math.min(r, W * 0.4), t: ys.length ? Math.max(8, Math.min(H * 0.6, Math.min(...ys.map((y) => y[0])) - 4)) : 56, b: 14 };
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
    const bare = full && await engine.renderPixels!(bytes, pt.page, { dpi: 110, annotations: false, text: false }).catch(() => undefined);
    // colours: as the page says them, or measured
    const said = new Map<string, string>();
    try {
      if (doc) { const page = doc.getPage(pt.page - 1), pg = pageGlyphs(doc, page), known = new Map<string, string | undefined>(); for (const q of pg.glyphs) { const s = pg.shows.get(q.op); if (!s || s.invisible) continue; if (!known.has(s.fill)) known.set(s.fill, fillColor(doc, page, s.fill)); const c = known.get(s.fill); if (c) said.set(`${Math.round(q.ox)} ${Math.round(q.oy)}`, c); } }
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
    const cx: Cx = { w, words, styles: new PageStyles(scan ? () => '000000' : color, under), marks: new Map() };
    const inTable = new Set(tables.flatMap((t) => t.lineIndexes));
    if (bare && !scan) for (const [k, l] of lines.entries()) { const m = !inTable.has(k) && upright(l) && limit.take(l.fontSize * l.height * 6 + pt.items.length / 4) && drawnBullet(bare, l, pt.items); if (m) { cx.marks.set(l, m); bulletAreas.push(m.area); } }

    // pictures and fields of colour
    const skip: Rect[] = [...bulletAreas, ...tables.map((t) => { const e = t.bands ? 2.5 : 5; return { x: (t.cols ? Math.min(t.rect.x, t.cols[0][0]) : t.rect.x) - e - (t.bands ? 0 : 4), y: t.rect.y - e, width: t.rect.width + 2 * e + (t.bands ? 0 : 10), height: t.rect.height + 2 * e }; }), ...under.map((r) => ({ x: r.x1 - 1, y: r.y1 - 1.5, width: r.x2 - r.x1 + 2, height: 3 }))];
    let areas = bare && !(scan && sample.length > 5) ? inkAreas(bare, skip) : [];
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
      if (b.type === 'table') { const r = b.table.rect; found.tables++; things.push({ top: r.y, bottom: bottom(r), x0: r.x, x1: right(r), region: lines[b.table.lineIndexes[0]]?.region ?? 0, table: b.table }); continue; }
      if (b.type === 'furniture') { if (!foot) loosen(b.lines.map((k) => lines[k])); continue; }
      const ls = b.lines.map((k) => lines[k]);
      if (b.type === 'heading') found.headings++; else if (b.list || b.lines.some((k) => cx.marks.has(lines[k]))) found.listItems++; else found.paragraphs++;
      for (const l of ls.filter((q) => !upright(q))) { const a = Math.round((((l.items[0].angle ?? 0) % 360) + 360) % 360); loosen([l], a > 45 && a < 135 ? 90 : a > 225 && a < 315 ? 270 : 0); }
      const flat = ls.filter(upright);
      if (!flat.length) continue;
      if (flat.every(label)) { loosen(flat); continue; }
      const edge = Math.max(...lines.filter((q) => q.region === flat[0].region).map((q) => q.x1));
      const groups = b.type === 'heading' ? [flat] : splitLines(flat, edge, cx.marks);
      for (const q of groups) things.push({ top: Math.min(...q.map((l) => l.y)), bottom: Math.max(...q.filter((l) => l.region === q[0].region).map((l) => l.y + l.height)), x0: Math.min(...q.map((l) => l.x0)), x1: Math.max(...q.map((l) => l.x1)), region: q[0].region, lines: q, heading: b.type === 'heading' ? b.level : undefined });
    }
    // a picture with nothing beside it stands in the flow
    const behind: Rect[] = [];
    for (const a of areas) {
      const alone = !whole(a) && a.height > 14 && a.width > 14 && !things.some((t) => t.top < bottom(a) - 2 && t.bottom > a.y + 2) && !loose.some((q) => q.lines.some((l) => l.y < bottom(a) && l.y + l.height > a.y)) && !areas.some((q) => q !== a && q.y < bottom(a) && bottom(q) > a.y);
      if (alone || (!things.length && !loose.length && areas.length === 1)) { let at = things.findIndex((t) => t.top >= bottom(a) - 2 && t.x0 < right(a) && t.x1 > a.x); if (at < 0) at = things.length; things.splice(at, 0, { top: a.y, bottom: bottom(a), x0: a.x, x1: right(a), region: (things[at] ?? things[at - 1])?.region ?? 0, picture: a }); } else behind.push(a);
    }
    const shot = async (a: Rect): Promise<string | undefined> => {
      try {
        const px = await engine.renderPixels!(bytes, pt.page, { dpi: 200, region: a, annotations: false, text: false, maxPixels: 2600 });
        if ((ink += px.width * px.height) > MAX_INK) { dropped++; return undefined; }
        const tones = new Set<number>();
        for (let k = 0; k < px.data.length && tones.size < 300; k += 4 * Math.max(1, Math.floor(px.data.length / 40000))) tones.add((px.data[k] << 16) | (px.data[k + 1] << 8) | px.data[k + 2]);
        const png = tones.size < 256;
        found.pictures++;
        return w.picture(await engine.encodePixels!(px, png ? 'image/png' : 'image/jpeg', 0.9), png);
      } catch { return undefined; }
    };
    let anchors = '';
    for (const a of behind) {
      const c = bare ? mainColor(bare, a) : undefined;
      if (c && (c.share > 0.985 || Math.min(a.width, a.height) < 2.5)) anchors += w.field(a, thinColor(bare!, a) ?? hex(c.rgb[0], c.rgb[1], c.rgb[2]));
      else { const rel = await shot(a); if (rel) anchors += w.floating(rel, a); }
    }
    const boxOf = (ls: Line[], turn: number) => {
      const x0 = Math.min(...ls.map((l) => l.x0)), x1 = Math.max(...ls.map((l) => l.x1)), y0 = Math.min(...ls.map((l) => l.y)), y1 = Math.max(...ls.map((l) => l.y + l.height));
      if (turn) {
        const its = ls.flatMap((l) => l.items).sort((a, b) => (turn === 90 ? a.y - b.y : b.y - a.y)), runs = styled(its.map((i) => i.str).join(' ').replace(/\s+/g, ' ').trim(), its, (i) => cx.styles.of(i));
        if (runs.length) anchors += w.textBox({ x: x0 - 2, y: y0 - 6, width: x1 - x0 + 5, height: y1 - y0 + 12 }, w.para({ runs, align: 'center', left: 0, right: 0, first: 0, before: 0, line: 1 }), turn);
        return;
      }
      const top = paraOf(cx, [ls[0]], x0, x1, (x0 + x1) / 2)?.top ?? y0;
      const pad = Math.max(3, (x1 - x0) * 0.03);
      const xml = boxed(cx, ls, x0 - pad, x1 + pad, top).xml;
      if (xml) anchors += w.textBox({ x: x0 - pad, y: top, width: x1 - x0 + 2 * pad, height: y1 - top + 6 }, xml);
    };
    for (const q of loose) boxOf(q.lines, q.turn);

    const groups = columnsOf(things);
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
        let hold = (k ? '<w:r><w:br w:type="column"/></w:r>' : '') + anchors;
        anchors = '';
        const out: string[] = [];
        // what has to stand in a paragraph before a table can begin: the page break, the boxes of the page, the space over it
        const spacer = (pt: number) => { out.push(w.gap(Math.max(1, pt), { keep: hold, breakBefore })); cur += Math.max(1, pt); hold = ''; breakBefore = false; };
        for (const t of c.things) {
          if (t.table) {
            const float = t.top < cur - 8, made = tableXml(cx, pt, lines, t.table, bare, x0, float);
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
          const p = paraOf(cx, t.lines!, x0, x1, middle, t.heading);
          if (!p) continue;
          // beside what is already there: a box of its own
          if (p.top < cur - Math.max(6, t.lines![0].fontSize * 0.8)) { boxOf(t.lines!, 0); hold += anchors; anchors = ''; continue; }
          // (Word leaves out the space over a paragraph that begins a page or a column)
          if ((breakBefore || (k && !out.length)) && p.top - cur > 1) spacer(p.top - cur);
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
const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"';

function pack(w: Writer, body: string, foot: Foot | undefined, title?: string): Uint8Array {
  const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships', T = 'application/vnd.openxmlformats-officedocument.wordprocessingml';
  const b = w.base, f = esc(b.font), part = foot?.top ? 'header' : 'footer';
  const style = (n: number, s: Style) => `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/><w:pPr><w:keepNext/><w:outlineLvl w:val="${n - 1}"/></w:pPr><w:rPr>${rPr(s, b)}</w:rPr></w:style>`;
  const files: Record<string, string | Uint8Array> = {
    '[Content_Types].xml': `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="${T}.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="${T}.styles+xml"/><Override PartName="/word/settings.xml" ContentType="${T}.settings+xml"/>${w.bullets.length ? `<Override PartName="/word/numbering.xml" ContentType="${T}.numbering+xml"/>` : ''}${foot ? `<Override PartName="/word/${part}1.xml" ContentType="${T}.${part}+xml"/>` : ''}${w.fonts.size ? `<Override PartName="/word/fontTable.xml" ContentType="${T}.fontTable+xml"/>` : ''}<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`,
    '_rels/.rels': `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
    'docProps/core.xml': `${HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${esc(title ?? '')}</dc:title><dc:creator>UstaPDF</dc:creator></cp:coreProperties>`,
    'word/document.xml': `${HEAD}<w:document ${NS}><w:body>${body}</w:body></w:document>`,
    'word/styles.xml': `${HEAD}<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="${f}" w:hAnsi="${f}" w:eastAsia="${f}" w:cs="${f}"/><w:sz w:val="${Math.round(b.size * 2)}"/><w:szCs w:val="${Math.round(b.size * 2)}"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${[...w.headings].sort((x, y) => x[0] - y[0]).map(([n, s]) => style(n, s)).join('')}</w:styles>`,
    'word/settings.xml': `${HEAD}<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:zoom w:percent="100"/><w:defaultTabStop w:val="708"/><w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat></w:settings>`,
    'word/_rels/document.xml.rels': `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdS" Type="${R}/styles" Target="styles.xml"/><Relationship Id="rIdT" Type="${R}/settings" Target="settings.xml"/>${w.fonts.size ? `<Relationship Id="rIdO" Type="${R}/fontTable" Target="fontTable.xml"/>` : ''}${w.bullets.length ? `<Relationship Id="rIdN" Type="${R}/numbering" Target="numbering.xml"/>` : ''}${foot ? `<Relationship Id="rIdF" Type="${R}/${part}" Target="${part}1.xml"/>` : ''}${w.media.map((m, k) => `<Relationship Id="rIdM${k + 1}" Type="${R}/image" Target="media/${m.name}"/>`).join('')}</Relationships>`,
  };
  if (w.bullets.length) files['word/numbering.xml'] = `${HEAD}<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${w.bullets.map((c, k) => `<w:abstractNum w:abstractNumId="${k}"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="${esc(c)}"/><w:lvlJc w:val="left"/></w:lvl></w:abstractNum>`).join('')}${w.bullets.map((_, k) => `<w:num w:numId="${k + 1}"><w:abstractNumId w:val="${k}"/></w:num>`).join('')}</w:numbering>`;
  if (w.fonts.size) files['word/fontTable.xml'] = `${HEAD}<w:fonts xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${[...w.fonts].map(([n, x]) => `<w:font w:name="${esc(n)}"><w:altName w:val="${x.alt}"/><w:charset w:val="00"/><w:family w:val="${x.kind}"/><w:pitch w:val="${x.kind === 'modern' ? 'fixed' : 'variable'}"/></w:font>`).join('')}</w:fonts>`;
  if (foot) files[`word/${part}1.xml`] = `${HEAD}<w:${foot.top ? 'hdr' : 'ftr'} ${NS}>${foot.xml(w)}</w:${foot.top ? 'hdr' : 'ftr'}>`;
  const out: Record<string, Uint8Array> = {};
  for (const [k, v] of Object.entries(files)) out[k] = typeof v === 'string' ? strToU8(v) : v;
  for (const m of w.media) out[`word/media/${m.name}`] = m.data;
  return zipSync(out, { level: 6 });
}
