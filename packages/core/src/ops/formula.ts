/*
 * Formulas set on lines of their own: where they are on a page, and what they say.
 *
 *  - findFormulas looks for them among the runs of a page: signs and single letters that stand by
 *    themselves in a column of text, with everything set over, under and beside them.
 *  - readFormula puts the signs together by where they stand (fractions, roots, powers, limits, brackets,
 *    matrices) and writes them as an equation of Word. It says nothing rather than something it is not
 *    sure of: every sign must be known, used once, and stand where such a sign can stand.
 */
import type { PageText, Rect, Rule, TextItem } from '../engine.js';
import type { Glyph, PageGlyphs } from './glyphs.js';
import { esc } from './binary.js';

const baseOf = (i: TextItem) => i.baseline ?? i.y + i.height * 0.8;
const right = (r: Rect) => r.x + r.width;
const median = (v: number[]) => (v.length ? [...v].sort((a, b) => a - b)[v.length >> 1] : 0);
const faceOf = (i: TextItem) => (i.fontName ?? '').replace(/^[A-Z]{6}\+/, '');

/** Fonts that hold signs and variables, no words. */
const MATHFONT = /^(CM(MI|SY|EX|MIB|BSY)|LMMath|MS[AB]M|EU[FSR]M|rsfs|Symbol|MTMI|MTSY|MTEX|MT ?Extra|Math|txsy|txmi|txex|pxsy|pxmi|pxex|stmary|wasy|bbm|eufm|CambriaMath|XITSMath|STIX.*Math|Euclid)/i;
/** The font of large signs, which hang from their baseline. */
/** The codes of the TeX fonts below the letters, for files that do not say what they stand for. */
const CODES: [RegExp, string][] = [[/^(CMMI|LMMathIt)/i, '\u0393\u0394\u0398\u039b\u039e\u03a0\u03a3\u03a5\u03a6\u03a8\u03a9\u03b1\u03b2\u03b3\u03b4\u03f5\u03b6\u03b7\u03b8\u03b9\u03ba\u03bb\u03bc\u03bd\u03be\u03c0\u03c1\u03c3\u03c4\u03c5\u03d5\u03c7'], [/^(CMB?SY|LMMathSy)/i, '\u2212\u22c5\u00d7\u2217\u00f7\u22c4\u00b1\u2213\u2295\u2296\u2297\u2298\u2299\u25cb\u2218\u2022\u224d\u2261\u2286\u2287\u2264\u2265\u2aaf\u2ab0\u223c\u2248\u2282\u2283\u226a\u226b\u227a\u227b']];
const SYMBOLS = /^(CMB?SY|LMMathSy)/i, NOT = (i: TextItem) => SYMBOLS.test(faceOf(i)) && i.str.trim() === '6', /* the foot of "maps to", drawn before its arrow */ MAPS = (i: TextItem) => SYMBOLS.test(faceOf(i)) && i.str.trim() === '7' && i.width < 0.5;
const HANGING = /^(CMEX|LMMathExt|MTEX|txex|pxex|euex)/i;
const FUNCTIONS = /^(erfi|arccot|arcsec|arccsc|sech|csch|arcsinh|arccosh|arctanh|arsinh|arcosh|artanh|sin|cos|tan|cot|sec|csc|sinh|cosh|tanh|coth|arcsin|arccos|arctan|exp|log|ln|lg|lim|max|min|sup|inf|det|dim|ker|deg|arg|gcd|Pr|erf|erfc|sgn|sign|diag|Tr|tr|Re|Im|mod|const|argmax|argmin|limsup|liminf|lim sup|lim inf|rank|div|curl|rot|grad|Var|Cov|Res|sen|tg|ctg|cotg|adj|hom|Hom|Ker|End|Aut|supp|span|vol|ess|sinc)$/;
const RELATION = /[=<>\u2208\u2209\u220b\u221d\u223c\u2243\u2245\u2248\u224d\u2250\u2260-\u227b\u2282-\u2289\u2190-\u21ff\u22a2\u22a3\u27f5-\u27ff\u2261]/;
const LARGE = '\u2211\u220f\u2210\u222b\u222c\u222d\u222e\u22c0\u22c1\u22c2\u22c3\u2a00\u2a01\u2a02\u2a04\u2a06';
const LARGE_IN = /[\u2211\u220f\u2210\u222b-\u222e\u22c0-\u22c3\u2a00-\u2a06\u221a]/;

/* ------------------------------------------------------------------ where they are */

export interface FormulaZone {
  /** what is drawn, without its number */
  rect: Rect;
  items: TextItem[];
  rules: Rule[];
  /** "(3)" at the edge of the column */
  number?: { text: string; items: TextItem[]; rect: Rect };
  /** edges of the column it stands in */
  x0: number; x1: number;
}

interface Seg { items: TextItem[]; x0: number; x1: number; base: number; size: number; top: number; bot: number; text: string; words: number; prose: boolean; taken?: boolean }

const FOREIGN = /[\u0590-\u06ff\u0900-\u1cff\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/;
const SHORT = /^(is|of|in|to|we|as|by|if|or|an|on|at|it|be|so|no|ve|ile|bu|bir|de|da|le|la|et|un|en|el|du|zu|im|am|es|se|si)$/i;
const NUMBER = /^[([]\s?(?:[A-Z]{1,2}[.-]?\s?)?\d{1,3}(?:\s?[.\-\u2013]\s?\d{1,3}){0,3}\s?[a-z]?['\u2032]*\s?[)\]]$/;

/** How far a sign reaches over and under its baseline, in font sizes. */
function reach(it: TextItem): [number, number] {
  if (HANGING.test(faceOf(it)) || (SYMBOLS.test(faceOf(it)) && it.str.trim() === '\u221a')) { const h = hangs(it.str.trim()[0] ?? '', it.width / Math.max(1, [...it.str].length) / it.fontSize); return [0, h]; }
  return [0.72, 0.22];
}
/**
 * Large brackets and other signs that hang from their baseline, set within a line of text: given the place of
 * the words they stand beside, so that they are read in that line and not as one of their own over it.
 */
export function levelHanging(items: TextItem[]): TextItem[] {
  const base = (i: TextItem) => i.baseline ?? i.y + i.height, hangsDown = (i: TextItem) => HANGING.test(faceOf(i)) || (SYMBOLS.test(faceOf(i)) && i.str.trim() === '\u221a'), hang = items.filter((i) => !i.angle && i.str.trim() && hangsDown(i));
  if (!hang.length || hang.length > 400 || items.length > 20000) return items;
  const words = items.filter((i) => i.str.trim() && !i.angle && !hangsDown(i)), to = new Map<TextItem, TextItem>();
  for (const h of hang) {
    const s = h.fontSize, top = base(h), low = top + reach(h)[1] * s;
    let best: TextItem | undefined, least = s * 0.8;
    for (const w of words) {
      if (w.fontSize < s * 0.86 || w.fontSize > s * 1.3 || base(w) < top + s * 0.4 || base(w) > low + s * 0.2) continue;
      const gap = Math.max(w.x - right(h), h.x - right(w), 0);
      if (gap < least) { least = gap; best = w; }
    }
    if (best) to.set(h, { ...h, y: best.y, height: best.height, baseline: best.baseline, fontSize: best.fontSize });
  }
  return to.size ? items.map((i) => to.get(i) ?? i) : items;
}

/** Height of a large sign, known from its width: each size of a sign has its own. */
function hangs(c: string, w: number): number {
  const pick = (ws: number[], hs: number[]) => hs[ws.reduce((b, v, k) => (Math.abs(v - w) < Math.abs(ws[b] - w) ? k : b), 0)];
  if ('()'.includes(c)) return pick([0.458, 0.597, 0.736, 0.792], [1.2, 1.8, 2.4, 3]);
  if ('[]\u230a\u230b\u2308\u2309'.includes(c)) return pick([0.417, 0.472, 0.528, 0.583], [1.2, 1.8, 2.4, 3]);
  if ('{}'.includes(c)) return pick([0.583, 0.667, 0.75, 0.806], [1.2, 1.8, 2.4, 3]);
  if ('\u2329\u232a\u3008\u3009\u27e8\u27e9'.includes(c)) return pick([0.472, 0.611, 0.75, 0.806], [1.2, 1.8, 2.4, 3]);
  if ('\u222b\u222e'.includes(c)) return w > 0.51 ? 2.22 : 1.11;
  if (LARGE.includes(c)) return pick([1.05, 0.944, 0.83, 1.444, 1.278, 1.11, 1.51], [1, 1, 1, 1.4, 1.4, 1.4, 1.4]);
  if (c === '\u221a') return 1.2;
  if ('\u2223\u2225|\u2016'.includes(c)) return 0.6;
  const k = c.charCodeAt(0) - 0xf8eb;
  if (k >= 0 && k <= 19) return [1.8, 0.6, 1.8, 1.8, 0.6, 1.8, 0.9, 1.8, 0.9, 0.3, 1.8, 1.8, 0.6, 1.8, 1.8, 0.6, 1.8, 0.9, 1.8, 0.9][k];
  return 0.2;
}

function segment(items: TextItem[]): Seg {
  let words = 0, letters = 0, all = 0, text = '';
  items.forEach((i, k) => { const p = items[k - 1]; text += (p && i.x - right(p) > i.fontSize * 0.15 ? ' ' : '') + i.str; });
  // words may be cut into several runs: they are read from the whole line, without what is set in fonts of signs
  let plain = '';
  items.forEach((i, k) => { const p = items[k - 1]; plain += (p && i.x - right(p) > i.fontSize * 0.15 ? ' ' : '') + (HANGING.test(faceOf(i)) ? '(' : MATHFONT.test(faceOf(i)) ? '\u0001' : i.str); });
  // (a word right before a bracket names a function)
  const said = plain.match(/\p{L}{2,}/gu) ?? [], few: string[] = said.length <= 2 ? plain.match(/\p{L}{2,}(?=\s?[([{])/gu) ?? [] : [];
  for (const w of said) if (!few.includes(w)) if (FOREIGN.test(w) || (w.length > 2 && !FUNCTIONS.test(w)) || SHORT.test(w)) { words++; letters += w.length; }
  for (const c of text) if (!/\s/.test(c)) all++;
  const size = median(items.map((i) => i.fontSize)), base = baseOf(items[0]), r = items.map((i) => { const [u, d] = reach(i); return [baseOf(i) - u * i.fontSize, baseOf(i) + d * i.fontSize]; });
  return { items, x0: Math.min(...items.map((i) => i.x)), x1: Math.max(...items.map(right)), base, size, top: Math.min(...r.map((q) => q[0])), bot: Math.max(...r.map((q) => q[1])), text: text.replace(/\s+/g, ' ').trim(), words, prose: words > 0 && (letters >= all * 0.4 || words >= 4) };
}

/** Formulas that stand by themselves on a page, top to bottom. `tables`: areas to keep out of; one without lines of its own may be made of formulas. */
export function findFormulas(pt: PageText, tables: (Rect & { ruled?: boolean })[] = [], why?: (reason: string, at: Rect) => void): FormulaZone[] {
  const rules = (pt.rules ?? []).filter((r) => r.y2 - r.y1 < 0.6 && r.x2 - r.x1 > 2);
  const items = pt.items.filter((i) => i.str.trim() && !i.angle && i.fontSize > 0 && i.height < pt.height / 4);
  if (items.length > 8000 || rules.length > 4000 || !(items.some((i) => RELATION.test(i.str) || LARGE_IN.test(i.str)))) return [];
  const sizes = new Map<number, number>();
  for (const i of items) { const s = Math.round(i.fontSize * 2) / 2; sizes.set(s, (sizes.get(s) ?? 0) + i.str.length); }
  const body = [...sizes].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 10;

  // runs on one baseline that belong together; what is set small in between fills the gaps
  const sorted = [...items].sort((a, b) => baseOf(a) - baseOf(b)), segs: Seg[] = [];
  for (let k = 0; k < sorted.length;) {
    let e = k + 1;
    while (e < sorted.length && baseOf(sorted[e]) - baseOf(sorted[e - 1]) < 0.35 && baseOf(sorted[e]) - baseOf(sorted[k]) < 1) e++;
    const row = sorted.slice(k, e), size = Math.max(...row.map((i) => i.fontSize)), base = baseOf(row[0]);
    const kinds = [row.filter((i) => i.fontSize >= size * 0.8), row.filter((i) => i.fontSize < size * 0.8)];
    let a = k; while (a > 0 && base - baseOf(sorted[a - 1]) < size * 0.8) a--;
    let b = e; while (b < sorted.length && baseOf(sorted[b]) - base < size * 0.8) b++;
    const near = sorted.slice(a, b).filter((i) => i.fontSize < size * 0.9 && !row.includes(i));
    for (const kind of kinds) {
      kind.sort((p, q) => p.x - q.x);
      let cur: TextItem[] = [], end = -Infinity;
      for (const i of kind) {
        if (cur.length) {
          let from = end, wide = 0;
          for (const n of near.filter((n) => right(n) > end && n.x < i.x).sort((p, q) => p.x - q.x)) { wide = Math.max(wide, n.x - from); from = Math.max(from, right(n)); }
          wide = Math.max(wide, i.x - from);
          if (wide > i.fontSize * 1.3) { segs.push(segment(cur)); cur = []; end = -Infinity; }
        }
        cur.push(i); end = Math.max(end, right(i));
      }
      if (cur.length) segs.push(segment(cur));
    }
    k = e;
  }

  // a word set small names a variable; few words behind a brace are its cases
  const braces = segs.flatMap((s) => s.items.filter((i) => HANGING.test(faceOf(i)) && /[{\uf8f1-\uf8f3]/.test(i.str)).map((i) => ({ x: i.x, top: baseOf(i) - i.fontSize * 0.5, bot: baseOf(i) + reach(i)[1] * i.fontSize + i.fontSize * 0.5 })));
  for (const s of segs) if (s.prose && !FOREIGN.test(s.text) && ((s.size < body * 0.85 && s.words <= 2 && s.text.length < 16) || (s.words <= 5 && braces.some((b) => s.x0 > b.x && s.x0 < b.x + body * 25 && s.base > b.top && s.base < b.bot)))) s.prose = false;

  // one short word right beside a large bracket or sign is a function or a unit, and part of the formula
  const large = items.filter((i) => HANGING.test(faceOf(i))).slice(0, 600);
  if (large.length) for (const s of segs) if (s.prose && s.words === 1 && s.x1 - s.x0 < body * 8) {
    const words = s.items.filter((i) => /\p{L}{3,}/u.test(i.str));
    if (large.some((h) => baseOf(h) < s.base - s.size * 0.3 && baseOf(h) + reach(h)[1] * h.fontSize > s.base - s.size * 0.2 && words.some((i) => Math.max(h.x - right(i), i.x - right(h)) < s.size * 0.8 && Math.max(h.x - right(i), i.x - right(h)) > -s.size * 0.3))) { s.prose = false; s.words = 0; }
  }

  // columns: the edges most lines of text have
  const cols: { x0: number; x1: number; n: number }[] = [];
  for (const s of segs) if (s.prose && s.words >= 4 && s.x1 - s.x0 > pt.width * 0.2) { const c = cols.find((q) => Math.abs(q.x0 - s.x0) < body * 2.5 && Math.abs(q.x1 - s.x1) < body); if (c) { c.n++; c.x0 = Math.min(c.x0, s.x0); c.x1 = Math.max(c.x1, s.x1); } else cols.push({ x0: s.x0, x1: s.x1, n: 1 }); }
  const real = cols.filter((c) => c.n >= 3).sort((a, b) => a.x1 - a.x0 - (b.x1 - b.x0));
  // (a list or a quotation set in is no column of its own)
  const columns = real.filter((c) => !real.some((o) => o !== c && o.x0 <= c.x0 + 2 && o.x1 >= c.x1 - 2 && o.n >= c.n && !real.some((p) => p !== c && p !== o && (p.x0 > c.x1 || p.x1 < c.x0) && p.x0 >= o.x0 - 2 && p.x1 <= o.x1 + 2)));
  const edge = { x0: Math.min(...segs.map((s) => s.x0)), x1: Math.max(...segs.map((s) => s.x1)) };
  const columnOf = (x0: number, x1: number) => columns.find((c) => x0 > c.x0 - body && x1 < c.x1 + body) ?? /* (a long formula reaches over the edge) */ columns.find((c) => x0 > c.x0 - body && x1 < c.x1 + body * 2.5 && x1 - x0 > (c.x1 - c.x0) * 0.6) ?? (columns.length === 1 ? { x0: Math.min(columns[0].x0, x0), x1: Math.max(columns[0].x1, x1) } : edge);

  // small signs beside words belong to them
  const prose = segs.filter((s) => s.prose);
  for (const s of segs) if (!s.prose && prose.some((p) => s.x0 > p.x0 - p.size && s.x1 < p.x1 + p.size * 1.5 && Math.abs(s.base - p.base) < p.size * 0.75 && (s.size < p.size * 0.9 || Math.abs(s.base - p.base) < 0.8))) s.taken = true;

  // a number set close after its formula is cut off from it
  for (const s of [...segs]) {
    if (s.prose || s.taken || Math.abs(columnOf(s.x0, s.x1).x1 - s.x1) > body) continue;
    let k = s.items.length - 1;
    while (k > 0 && !/^\s*[([]/.test(s.items[k].str) && s.items.length - k < 6) k--;
    const tail = k > 0 ? segment(s.items.slice(k)) : undefined, last = s.items[k - 1];
    if (!tail || !NUMBER.test(tail.text) || tail.x0 - right(last) < body * 0.3 || /[\p{L}=]\s*$/u.test(last.str)) continue;
    segs.splice(segs.indexOf(s), 1, segment(s.items.slice(0, k)), tail);
  }
  const free = segs.filter((s) => !s.prose && !s.taken && s.size < body * 2.2);
  const isNumber = (s: Seg) => NUMBER.test(s.text) && !s.items.some((i) => HANGING.test(faceOf(i)));
  const numbers = free.filter((s) => { if (!isNumber(s)) return false; const c = columnOf(s.x0, s.x1); return Math.abs(c.x1 - s.x1) < body * 1.5 || (Math.abs(s.x0 - c.x0) < body && !free.some((o) => o !== s && o.x1 < s.x0 && o.x1 > c.x0 && Math.abs(o.base - s.base) < body)); });
  // a number run together with the end of its formula is cut off
  const parts = free.filter((s) => !numbers.includes(s)), up = parts.map((_, k) => k);
  const root = (k: number): number => { while (up[k] !== k) k = up[k] = up[up[k]]; return k; };
  const colOf = parts.map((s) => columnOf(s.x0, s.x1));
  for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) {
    const a = parts[i], b = parts[j];
    if (colOf[i] !== colOf[j] && (colOf[i].x1 < colOf[j].x0 + 2 || colOf[j].x1 < colOf[i].x0 + 2)) continue;
    const gapX = Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1), gapY = Math.max(a.top, b.top) - Math.min(a.bot, b.bot);
    const c = colOf[i];
    if (gapY < 0 && gapX < body * 5 && Math.max(a.x1, b.x1) < c.x1 + body * 2 ? gapX < body * 1.6 || Math.abs(a.base - b.base) < 1 : gapY < body * (Math.min(a.size, b.size) < Math.max(a.size, b.size) * 0.85 || LARGE_IN.test(a.text) || LARGE_IN.test(b.text) ? 0.35 : 0.12) && gapX < 0) up[root(i)] = root(j);
  }
  // what a line stands between is a fraction
  const ruled = tables.filter((t) => t.ruled), bars = rules.filter((r) => !ruled.some((t) => r.y1 > t.y - 2 && r.y1 < t.y + t.height + 2 && r.x1 > t.x - 3 && r.x2 < right(t) + 3));
  const barOf = new Map<Rule, number>();
  for (const r of bars) {
    const at = parts.map((s, k) => ({ s, k })).filter(({ s }) => s.x1 > r.x1 - 1 && s.x0 < r.x2 + 1 && s.bot > r.y1 - s.size * 0.75 && s.top < r.y1 + s.size * 0.75);
    if (r.x2 - r.x1 > 25 * body && !r.root) continue;
    const above = at.filter(({ s }) => s.base < r.y1), below = at.filter(({ s }) => s.base >= r.y1 && s.base < r.y1 + s.size * 2.4);
    const roof = r.root || items.some((i) => i.str.includes('\u221a') && Math.abs(right(i) - r.x1) < i.fontSize * 0.2 && Math.abs(baseOf(i) - r.y1) < i.fontSize);
    if (!below.length || (!roof && !above.length && !below.some(({ s }) => r.x1 > s.x0 - 1 && r.x2 < s.x1 + 1))) continue;
    // (a fraction: what stands over it and under it, whichever of them is nearest)
    const all = roof ? below : at;
    for (const q of all.slice(1)) up[root(q.k)] = root(all[0].k);
    barOf.set(r, all[0].k);
  }

  // what stands side by side in a column is one formula
  const group = () => { const m = new Map<number, { top: number; bot: number; x0: number; x1: number; k: number }>(); parts.forEach((s, k) => { const q = m.get(root(k)); if (!q) m.set(root(k), { top: s.top, bot: s.bot, x0: s.x0, x1: s.x1, k }); else { q.top = Math.min(q.top, s.top); q.bot = Math.max(q.bot, s.bot); q.x0 = Math.min(q.x0, s.x0); q.x1 = Math.max(q.x1, s.x1); } }); return [...m.values()]; };
  if (parts.length < 1500) for (let round = 0; round < 4; round++) {
    const g = group();
    let joined = false;
    for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++) {
      const a = g[i], b = g[j], h = Math.min(a.bot, b.bot) - Math.max(a.top, b.top), gap = Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1);
      if (root(a.k) === root(b.k) || h < Math.min(a.bot - a.top, b.bot - b.top) * 0.5 || gap > body * 6) continue;
      if (colOf[a.k] !== colOf[b.k]) { const x0 = Math.min(a.x0, b.x0), x1 = Math.max(a.x1, b.x1), c = columnOf(x0, x1); if (gap > body * 1.5 || x0 < c.x0 - body || x1 > c.x1 + body * 2) continue; }
      if (prose.some((p) => p.base > Math.max(a.top, b.top) && p.base < Math.min(a.bot, b.bot) + body * 0.3 && p.x0 > Math.min(a.x1, b.x1) - 1 && p.x1 < Math.max(a.x0, b.x0) + 1)) continue;
      up[root(a.k)] = root(b.k); joined = true;
    }
    if (!joined) break;
  }

  const zones = new Map<number, Seg[]>();
  parts.forEach((s, k) => { const r = root(k), l = zones.get(r); if (l) l.push(s); else zones.set(r, [s]); });
  const out: FormulaZone[] = [];
  for (const [r, l] of zones) {
    const its = l.flatMap((s) => s.items), text = l.map((s) => s.text).join(' '), own = bars.filter((b) => barOf.has(b) && root(barOf.get(b)!) === r);
    const x0 = Math.min(...l.map((s) => s.x0), ...own.map((b) => b.x1)), x1 = Math.max(...l.map((s) => s.x1), ...own.map((b) => b.x2)), top = Math.min(...l.map((s) => s.top)), bot = Math.max(...l.map((s) => s.bot));
    const big = l.filter((s) => s.size >= body * 0.8), col = columnOf(x0, x1), base = median(big.map((s) => s.base));
    const not = (reason: string) => { why?.(reason, { x: x0, y: top, width: x1 - x0, height: bot - top }); };
    if (!big.length) continue;
    const number = numbers.filter((n) => n.base > top - body * 0.4 && n.base < bot + body * 0.5 && n.x0 > col.x0 - body && n.x1 < col.x1 + body * 1.5 && (n.x0 > x1 - 1 || n.x1 < x0 + 1)).sort((a, b) => Math.abs(a.base - base) - Math.abs(b.base - base))[0];
    const signs = (text.match(new RegExp(RELATION, 'g')) ?? []).length, large = LARGE_IN.test(text), marks = its.filter((i) => MATHFONT.test(faceOf(i))).length;
    // both sides of the sign say something, and it is no line of a list or of numbers
    if (!(signs || large || own.some((b) => !b.root) && marks) || [...text.replace(/\s/g, '')].length < 3) { not('no sign'); continue; }
    if (!number && !marks && !large && !own.length && !/[\p{L}]/u.test(text)) { not('numbers'); continue; }
    if (ruled.some((t) => (x0 + x1) / 2 > t.x && (x0 + x1) / 2 < right(t) && (top + bot) / 2 > t.y && (top + bot) / 2 < t.y + t.height)) { not('in a table'); continue; }
    // lettering of a drawing, a line of text that is mostly signs
    if (!prose.length || (!number && !marks && !own.length && !large)) { not('lettering'); continue; }
    // (how far large signs reach is a guess: lines are told by where they stand)
    const stand = l.filter((s) => !s.items.every((i) => HANGING.test(faceOf(i)))).map((s) => s.base), first = Math.min(...stand), last = Math.max(...stand);
    if (prose.some((p) => p.x0 < x1 && p.x1 > x0 && p.top < bot - body * 0.3 && p.bot > top + body * 0.3 && p.base > first - body * 0.6 && p.base < last + body * 0.95)) { not('text in it'); continue; }
    const beside = prose.some((p) => Math.abs(p.base - base) < body * 0.5 && p.x0 >= col.x0 - body && p.x1 <= col.x1 + body);
    if (beside) { not('text beside'); continue; }
    const words = l.reduce((n, s) => n + s.words, 0);
    if (!number && x0 < col.x0 + body * 0.5 && (words || (!own.length && !large))) { not('at the edge'); continue; }
    out.push({ rect: { x: x0, y: top, width: x1 - x0, height: bot - top }, items: its, rules: own, number: number && { text: number.text, items: number.items, rect: { x: number.x0, y: number.top, width: number.x1 - number.x0, height: number.bot - number.top } }, x0: col.x0, x1: col.x1 });
  }
  // what reads as a table without lines is one unless formulas are most of it
  for (const t of tables) {
    if (t.ruled) continue;
    const within = (i: Rect) => i.x + i.width / 2 > t.x && i.x + i.width / 2 < right(t) && i.y + i.height / 2 > t.y && i.y + i.height / 2 < t.y + t.height;
    const own = out.filter((z) => within(z.rect)), all = items.filter(within).length;
    if (own.length && own.reduce((n, z) => n + z.items.filter(within).length + (z.number?.items.length ?? 0), 0) < all * 0.35 && prose.filter((p) => p.words >= 6 && p.items.some(within)).length < 3) for (const z of own) out.splice(out.indexOf(z), 1);
  }
  // a number stands once
  const used = new Set<TextItem>();
  for (const z of out.sort((a, b) => (b.number ? 1 : 0) - (a.number ? 1 : 0) || b.rect.width - a.rect.width)) if (z.number) { if (used.has(z.number.items[0])) z.number = undefined; else used.add(z.number.items[0]); }
  // (no page has this many: something else is drawn with such signs)
  return out.length > 150 ? [] : out.sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x);
}

/** A formula within a line of text: its zone, and the line it stands in. */
export interface InlineFormula extends FormulaZone { base: number; size: number; like: TextItem; /** signs of the lines above and below that reach into its frame */ others: TextItem[] }

/**
 * Formulas within sentences that a line of letters cannot show: with a root, a fraction, a large bracket or sign,
 * or a mark over a letter. (x = 2 and the like stay text.) What is left out of doubt here is found out when it is read.
 */
export function findInline(pt: PageText, tables: Rect[] = []): InlineFormula[] {
  const items = pt.items.filter((i) => i.str.trim() && !i.angle && i.fontSize > 0);
  if (!items.length || items.length > 8000) return [];
  const sizes = new Map<number, number>();
  for (const i of items) { const s = Math.round(i.fontSize * 2) / 2; sizes.set(s, (sizes.get(s) ?? 0) + i.str.length); }
  const body = [...sizes].sort((a, b) => b[1] - a[1])[0][0];
  const bars = (pt.rules ?? []).filter((r) => r.y2 - r.y1 < 0.6 && r.x2 - r.x1 > 2 && r.x2 - r.x1 < body * 14).slice(0, 2000);
  const hang = (i: TextItem) => HANGING.test(faceOf(i)), root = (i: TextItem) => i.str.trim() === '\u221a', full = (i: TextItem) => i.fontSize >= body * 0.86 && i.fontSize < body * 1.3 && !hang(i) && !root(i) && !mark(i);
  const wordy = (i: TextItem) => !MATHFONT.test(faceOf(i)) && (i.str.match(/\p{L}{2,}/gu) ?? []).some((w) => !FUNCTIONS.test(w)), mark = (i: TextItem) => !!ACCENT[i.str.trim()];
  const mid = (i: Rect) => i.x + i.width / 2;
  // the lines of text: those with words on them
  const lines: { base: number; x0: number; x1: number; items: TextItem[] }[] = [];
  for (const i of [...items].filter(full).sort((a, b) => baseOf(a) - baseOf(b) || a.x - b.x)) {
    const l = lines.find((q) => Math.abs(q.base - baseOf(i)) < 0.8 && i.x < q.x1 + body * 1.6 && right(i) > q.x0 - body * 1.6);
    if (l) { l.items.push(i); l.x0 = Math.min(l.x0, i.x); l.x1 = Math.max(l.x1, right(i)); } else lines.push({ base: baseOf(i), x0: i.x, x1: right(i), items: [i] });
  }
  // (a page made to keep this busy is left as it is)
  const until = Date.now() + 3000;
  // an index may stand between two parts of a line
  if (lines.length < 1500) for (let i = 0; i < lines.length && Date.now() < until; i++) for (let j = lines.length - 1; j > i; j--) {
    const a = lines[i], b = lines[j], x0 = Math.min(a.x1, b.x1), x1 = Math.max(a.x0, b.x0);
    if (Math.abs(a.base - b.base) >= 0.8 || x1 - x0 > body * 7) continue;
    let end = x0;
    for (const q of items.filter((q) => q.x > x0 - body && right(q) < x1 + body && Math.abs(baseOf(q) - a.base) < body * 0.95).sort((p, q) => p.x - q.x)) if (q.x < end + body * 0.6) end = Math.max(end, right(q));
    if (end < x1 - body * 0.6) continue;
    a.items.push(...b.items); a.x0 = Math.min(a.x0, b.x0); a.x1 = Math.max(a.x1, b.x1); lines.splice(j, 1); j = lines.length;
  }
  // a bracket of an index, as large as the text but set lower or higher
  const lone = (i: TextItem) => /^[()[\]{}|]+$/.test(i.str.trim());
  const low = (i: TextItem, base: number) => lone(i) && Math.abs(baseOf(i) - base) < body * 0.5 && !lines.some((q) => Math.abs(q.base - baseOf(i)) < 0.8 && q.items.some((k) => !lone(k)));
  const used = new Set<TextItem>(), out: InlineFormula[] = [];
  for (const l of lines) {
    if (Date.now() > until) return [];
    if (!l.items.some(wordy) || tables.some((t) => l.base > t.y && l.base < t.y + t.height && l.x0 < right(t) && l.x1 > t.x)) continue;
    // all that stands about the line, and is nearer to it than to the next one
    const stands = (i: TextItem) => baseOf(i) + (hang(i) || root(i) ? i.fontSize * 0.7 : 0);
    const past = (i: TextItem) => (i.x > l.x1 + body || right(i) < l.x0 - body) && lines.some((q) => q !== l && i.x > q.x0 - body && right(i) < q.x1 + body && Math.abs(stands(i) - q.base) < Math.abs(stands(i) - l.base));
    // a small sign at the shoulder or foot of a letter of the line above or below, and nearer to that line, is that letter's index
    const theirs = (i: TextItem) => { const d = Math.abs(baseOf(i) - l.base); return d > body * 0.5 && !full(i) && !hang(i) && !root(i) && !mark(i) && !bars.some((r) => mid(i) > r.x1 - 1 && mid(i) < r.x2 + 1 && Math.abs(r.y1 - l.base) < body * 0.5)
      && lines.some((q) => q !== l && Math.abs(baseOf(i) - q.base) < Math.min(d, body * 0.62) && q.items.some((k) => k.str.trim() && Math.abs(i.x - right(k)) < body * 0.25)); };
    const near = items.filter((i) => !used.has(i) && !past(i) && !theirs(i) && right(i) > l.x0 - body * 2 && i.x < l.x1 + body * 6 && (full(i) ? Math.abs(baseOf(i) - l.base) < 0.8 || low(i, l.base) : hang(i) || root(i) ? baseOf(i) > l.base - body * 1.7 && baseOf(i) + reach(i)[1] * i.fontSize > l.base - body * 0.3 && baseOf(i) < l.base + body * 0.2 : Math.abs(baseOf(i) - l.base) < body * 0.95 && /* a mark stands over its letter: under the line it is the next one's */ !(mark(i) && baseOf(i) > l.base + body * 0.35)));
    const own = bars.filter((r) => r.x2 > l.x0 - body * 2 && r.x1 < l.x1 + body * 6 && r.y1 > l.base - body * 1.7 && r.y1 < l.base + body * 0.35);
    const seeds: { x0: number; x1: number }[] = [];
    for (const i of near) if (root(i) || hang(i) || (full(i) && low(i, l.base) && Math.abs(baseOf(i) - l.base) >= 0.8)) seeds.push({ x0: i.x, x1: right(i) }); else if (mark(i) && (MATHFONT.test(faceOf(i)) || near.some((q) => q !== i && MATHFONT.test(faceOf(q)) && /^\p{L}$/u.test(q.str.trim()) && mid(i) > q.x - 0.5 && mid(i) < right(q) + body * 0.15))) seeds.push({ x0: i.x - body * 0.2, x1: right(i) + body * 0.2 });
    const kept: Rule[] = [];
    for (const r of own) {
      const inX = near.filter((i) => mid(i) > r.x1 - 1 && mid(i) < r.x2 + 1);
      const roof = near.some((i) => root(i) && Math.abs(right(i) - r.x1) < i.fontSize * 0.25);
      const over = inX.some((i) => baseOf(i) < r.y1 && baseOf(i) > r.y1 - body), under = inX.some((i) => baseOf(i) > r.y1 + 1 && baseOf(i) - i.fontSize * 0.9 < r.y1 + body * 0.35);
      if (roof || (over && under && r.y1 < l.base - body * 0.1 && r.y1 > l.base - body * 0.45) || (under && !over && inX.every((i) => !wordy(i)))) { kept.push(r); seeds.push({ x0: r.x1, x1: r.x2 }); }
    }
    if (!seeds.length) continue;
    seeds.sort((a, b) => a.x0 - b.x0);
    const row = near.sort((a, b) => a.x - b.x);
    for (const s of seeds) {
      let { x0, x1 } = s;
      if (out.some((z) => z.base === l.base && x0 < right(z.rect) + 0.5 && x1 > z.rect.x - 0.5)) continue;
      const mine = new Set<TextItem>();
      for (let more = true; more;) {
        more = false;
        for (const i of row) if (!mine.has(i) && !wordy(i) && right(i) > x0 - body * 0.34 && i.x < x1 + body * 0.34) { mine.add(i); x0 = Math.min(x0, i.x); x1 = Math.max(x1, right(i)); more = true; }
        for (const r of kept) if (r.x2 > x0 && r.x1 < x1 && (r.x1 < x0 || r.x2 > x1)) { x0 = Math.min(x0, r.x1); x1 = Math.max(x1, r.x2); more = true; }
      }
      // the stop or comma after it is the sentence's
      for (let last = [...mine].sort((a, b) => right(b) - right(a))[0]; last && /^\s*[.,;:]\s*$/.test(last.str); last = [...mine].sort((a, b) => right(b) - right(a))[0]) mine.delete(last);
      const its = row.filter((i) => mine.has(i));
      if (!its.length || its.length > 120) continue;
      // words set over or under it: more than this line
      if (row.some((i) => wordy(i) && i.x < Math.max(...its.map(right)) - 1 && right(i) > Math.min(...its.map((q) => q.x)) + 1)) continue;
      const rs = kept.filter((r) => (r.x1 + r.x2) / 2 > x0 && (r.x1 + r.x2) / 2 < x1), ends = its.map((i) => { const [u, d] = reach(i); return [baseOf(i) - u * i.fontSize, baseOf(i) + d * i.fontSize]; });
      const a = Math.min(...its.map((i) => i.x), ...rs.map((r) => r.x1)), b = Math.max(...its.map(right), ...rs.map((r) => r.x2)), top = Math.min(...ends.map((q) => q[0]), ...rs.map((r) => r.y1 - 0.5)), bot = Math.max(...ends.map((q) => q[1]));
      its.forEach((i) => used.add(i));
      const like = l.items.filter(wordy).sort((p, q) => Math.abs(mid(p) - (a + b) / 2) - Math.abs(mid(q) - (a + b) / 2))[0];
      out.push({ rect: { x: a, y: top, width: b - a, height: bot - top }, items: its, rules: rs, x0: a, x1: b, base: l.base, size: like.fontSize, like, others: items.filter((i) => !mine.has(i) && right(i) > a - 1 && i.x < b + 1 && baseOf(i) > top - 1 && baseOf(i) < bot + 1 && Math.abs(baseOf(i) - l.base) > 0.8).slice(0, 200) });
    }
  }
  return out.length > 300 ? [] : out;
}

/* ------------------------------------------------------------------ what they say */

type Tree =
  | { k: 'run'; t: string; up: boolean; bold: boolean; scr?: string; word?: boolean }
  | { k: 'frac'; a: Tree[]; b: Tree[] } | { k: 'root'; e: Tree[]; deg?: Tree[] } | { k: 'bar'; e: Tree[] } | { k: 'acc'; c: string; e: Tree[] }
  | { k: 'script'; e: Tree[]; sub?: Tree[]; sup?: Tree[] } | { k: 'lim'; e: Tree[]; low?: Tree[]; high?: Tree[] }
  | { k: 'nary'; c: string; sub?: Tree[]; sup?: Tree[]; over: boolean; e: Tree[] } | { k: 'func'; f: Tree; e: Tree[] }
  | { k: 'pre'; sub?: Tree[]; sup?: Tree[]; e: Tree[] } | { k: 'fence'; a: string; b: string; e: Tree[] } | { k: 'grid'; rows: Tree[][][] } | { k: 'gap'; n: number };

interface Node { x0: number; x1: number; top: number; bot: number; /** baseline, or the middle line for what is centred on it */ base: number; axis?: number; size: number; tree: Tree; c: string; large?: boolean; hang?: boolean }

class Unsure extends Error {}
const no = (why: string): never => { throw new Unsure(why); };

const ACCENT: Record<string, string> = { '\u02c6': '\u0302', '\u0302': '\u0302', '^': '\u0302', '\u02dc': '\u0303', '\u0303': '\u0303', '~': '\u0303', '\u00af': '\u0305', '\u0304': '\u0305', '\u0305': '\u0305', '\u02d9': '\u0307', '\u0307': '\u0307', '\u00a8': '\u0308', '\u0308': '\u0308', '\u20d7': '\u20d7', '\u02c7': '\u030c', '\u02d8': '\u0306', '\u00b4': '\u0301', '\u02ca': '\u0301', '\u0060': '\u0300' };
const PLAIN: Record<string, string> = { '\u01eb': '\u03f5', '\u2206': '\u0394', '\u2126': '\u03a9', '\u00b5': '\u03bc', '\u3008': '\u27e8', '\u3009': '\u27e9', '\u2329': '\u27e8', '\u232a': '\u27e9', '\u2223': '|', '\u2225': '\u2016', '\u2217': '\u2217', '\u2013': '\u2212', '\u00b7': '\u22c5', '\ufb01': 'fi', '\ufb02': 'fl', '\ufb00': 'ff', '\u22ef': '\u22ef' };
const OPEN: Record<string, string> = { '(': ')', '[': ']', '{': '}', '\u27e8': '\u27e9', '\u230a': '\u230b', '\u2308': '\u2309' }, CLOSE = new Set(Object.values(OPEN)), TWIN = new Set(['|', '\u2016']);
/** Pieces large brackets are put together from: "(" ")" "[" "]" "{" "}". */
const PIECE = (c: string) => { const k = c.charCodeAt(0) - 0xf8eb; return k < 0 || k > 19 ? '' : k < 3 ? '(' : k < 6 ? '[' : k < 10 ? '{' : k === 10 ? '' : k < 14 ? ')' : k < 17 ? ']' : '}'; };

/** The signs of a formula with their exact places; what is drawn must be what was read, sign by sign. */
function signsOf(z: FormulaZone, pg: PageGlyphs): Node[] {
  const e = 'like' in z ? 0.6 : 3, inside = (g: Glyph) => g.x0 > z.rect.x - e && g.x1 < right(z.rect) + e && g.baseline > z.rect.y - e && g.baseline < z.rect.y + z.rect.height + e;
  const spare = new Set(pg.glyphs.filter((g) => inside(g) && !pg.shows.get(g.op)?.invisible)), order = [...spare], blank = (g: Glyph) => !!pg.shows.get(g.op)?.font.isSpace?.(g.code);
  const out: Node[] = [];
  for (const i of z.items) {
    if (NOT(i) || MAPS(i)) continue; // (the stroke through the sign after it: below)
    const face = faceOf(i), base = baseOf(i), hang = HANGING.test(face), chars = [...i.str];
    const want = chars.filter((c) => c.trim()), lead = /^\s/.test(i.str) ? i.width : 0.7;
    const on = (g: Glyph) => spare.has(g) && Math.abs(g.baseline - base) < 0.7 && g.x0 > i.x - 0.7 && g.x1 < right(i) + (ACCENT[want[0]] ? i.fontSize : 0.9);
    // (some fonts have a sign of their own where others have the blank: only the number of signs tells)
    const take = (skip: boolean): Glyph[] => {
      const first = order.findIndex((g) => on(g) && !(skip && blank(g)) && g.x0 < i.x + lead), its: Glyph[] = [];
      for (let k = first; k >= 0 && k < order.length && its.length < want.length; k++) { const g = order[k]; if (!spare.has(g) || (skip && blank(g))) continue; if (!on(g)) break; if (g.x1 - g.x0 < 0.01 && !ACCENT[want[its.length]]) continue; its.push(g); }
      return its;
    };
    let its = take(true);
    if (its.length < want.length) { const all = take(false); if (all.length === want.length) its = all; }
    if (!its.length) no(`sign not drawn: ${i.str}`);
    // letters drawn as one (fi)
    if (its.length < want.length) { const short = want.length - its.length, j = want.join(''), l = j.match(/ffi|ffl|fi|fl|ff/g) ?? []; if (l.reduce((n, q) => n + q.length - 1, 0) !== short) no(`not all drawn: ${i.str}`); its.forEach((g) => spare.delete(g)); out.push({ x0: i.x, x1: right(i), top: base - 0.72 * i.fontSize, bot: base + 0.22 * i.fontSize, base, size: i.fontSize, c: i.str.trim(), tree: { k: 'run', t: i.str.trim(), up: true, bold: /bold|bx/i.test(face), word: true } }); continue; }
    const bold = /bold|BX|MIB|BSY/i.test(face), script = /^(CMSY|CMBSY|LMMathSym|EUSM|rsfs)/i.test(face), double = /^(MSBM|bbm)/i.test(face), gothic = /^EUFM/i.test(face);
    const slant = /^(CMMI|LMMathIt|MTMI|txmi|pxmi)/i.test(face) || /ital|obli/i.test(face);
    want.forEach((raw, k) => {
      const g = its[k], code = raw.charCodeAt(0), known = code < 32 ? CODES.find(([re]) => re.test(face))?.[1][code] : raw === '~' && slant && MATHFONT.test(face) ? '\u20d7' : /^(CMMI|LMMathIt)/i.test(face) && /[\u03c6\u03d5]/.test(raw) ? (raw === '\u03c6' ? '\u03d5' : '\u03c6') /* TeX names them the other way round */ : undefined, c = known ?? PLAIN[raw] ?? raw;
      spare.delete(g);
      if (/[\u0000-\u001f\ufffd]/.test(c) || (/[\ue000-\uf8ff]/.test(c) && !PIECE(c))) no(`unknown sign ${c.codePointAt(0)!.toString(16)}`);
      const w = (g.x1 - g.x0) / i.fontSize, sq = c === '\u221a' && SYMBOLS.test(face), h = hang ? hangs(raw, w) : sq ? 1 : 0;
      const top = hang || sq ? base : base - 0.72 * i.fontSize, bot = hang || sq ? base + h * i.fontSize : base + 0.22 * i.fontSize;
      const letter = /\p{L}/u.test(c);
      const large = LARGE.includes(c) && (hang || c !== '\u222b' || true);
      const n: Node = { x0: g.x0, x1: g.x1, top, bot, base, size: i.fontSize, c, hang, large, tree: { k: 'run', t: c, up: !(letter && (slant || script || double || gothic)) && !(letter && /[\u03b1-\u03f5\u2202]/.test(c) && MATHFONT.test(face) && !bold), bold, scr: letter && /[A-Za-z]/.test(c) ? (script ? 'script' : double ? 'double-struck' : gothic ? 'fraktur' : undefined) : undefined } };
      if (hang) n.axis = base + (h / 2) * i.fontSize;
      out.push(n);
    });
  }
  for (const g of spare) {
    // (a blank: nothing was read there)
    if (blank(g)) continue;
    // the stroke that says "not", drawn over the sign that follows it
    const over = g.x1 - g.x0 < 0.01 && g.code === 54 ? out.filter((n) => Math.abs(n.base - g.baseline) < 0.7 && n.x0 > g.x0 - 0.3 && n.x0 < g.x0 + g.size * 0.3 && RELATION.test(n.c))[0] : undefined;
    const arrow = g.x1 - g.x0 < 0.01 && g.code === 55 ? out.find((n) => n.c === '\u2192' && Math.abs(n.base - g.baseline) < 0.7 && Math.abs(n.x0 - g.x0) < g.size * 0.3) : undefined;
    if (arrow) { arrow.c = '\u21a6'; (arrow.tree as { t: string }).t = '\u21a6'; continue; }
    if (over) { const t = (over.c + '\u0338').normalize('NFC'); over.c = t; (over.tree as { t: string }).t = t; continue; }
    if (z.number && g.x1 > z.number.rect.x - 1 && g.x0 < right(z.number.rect) + 1) continue;
    if ('others' in z && (z as InlineFormula).others.some((i) => Math.abs(baseOf(i) - g.baseline) < 0.7 && g.x0 > i.x - 0.7 && g.x1 < right(i) + 0.9)) continue;
    no('something drawn was not read');
  }
  return out;
}

const em = (l: Node[]) => Math.max(...l.map((n) => n.size));
const midX = (n: Node) => (n.x0 + n.x1) / 2;
const hull = (l: Node[]) => ({ x0: Math.min(...l.map((n) => n.x0)), x1: Math.max(...l.map((n) => n.x1)), top: Math.min(...l.map((n) => n.top)), bot: Math.max(...l.map((n) => n.bot)) });
const AXIS = 0.25;
/** Where the baseline of a node is when it stands in text of size s. */
const lineOf = (n: Node, s: number) => (n.axis !== undefined ? n.axis + AXIS * s : n.base);

/** Runs of digits and upright words are one thing; pieces of a bracket too. */
function joinSigns(l: Node[]): Node[] {
  const out: Node[] = [];
  const done = new Set<Node>();
  // brackets built from pieces, and bars built from short ones
  for (const n of l) {
    if (done.has(n)) continue;
    const kind = PIECE(n.c) || (n.hang && TWIN.has(n.c) ? n.c : '');
    if (!kind) continue;
    const same = l.filter((q) => !done.has(q) && (PIECE(q.c) || (q.hang && TWIN.has(q.c) ? q.c : '')) === kind && Math.abs(q.x0 - n.x0) < n.size * 0.12).sort((a, b) => a.top - b.top);
    const own: Node[] = [];
    for (const q of same) if (!own.length || q.top - own[own.length - 1].bot < n.size * 0.5) own.push(q);
    // (the extension piece of a right brace is that of the left one)
    own.forEach((q) => done.add(q));
    const h = hull(own), c = kind;
    if (PIECE(n.c) && !own.some((q) => ![1, 4, 9, 12, 15].includes(q.c.charCodeAt(0) - 0xf8eb))) no('bracket without ends');
    out.push({ ...n, ...h, c, hang: true, axis: (h.top + h.bot) / 2, tree: { k: 'run', t: c, up: true, bold: false } });
  }
  const rest = l.filter((n) => !done.has(n)).sort((a, b) => a.base - b.base || a.x0 - b.x0);
  const rows: Node[][] = [];
  for (const n of rest) { const r = rows[rows.length - 1]; if (r && Math.abs(r[0].base - n.base) < 0.3) r.push(n); else rows.push([n]); }
  for (const r of rows) {
    r.sort((a, b) => a.x0 - b.x0);
    let p: Node | undefined;
    for (const n of r) {
      const t = n.tree as Extract<Tree, { k: 'run' }>, q = p?.tree as Extract<Tree, { k: 'run' }> | undefined;
      const digit = /^\d$/.test(n.c), letter = /^\p{L}+$/u.test(n.c) && t.up && !t.scr && !/[\u0370-\u03ff]/.test(n.c);
      const close = p && n.x0 - p.x1 < n.size * 0.14 && Math.abs(p.size - n.size) < 0.3 && !n.hang && !p.hang && q!.bold === t.bold;
      if (close && ((digit && /^[\d.,]*\d[.,]?$/.test(p!.c)) || (letter && /^\p{L}+$/u.test(p!.c) && q!.up && !q!.scr && !/[\u0370-\u03ff]/.test(p!.c)))) { p!.c += n.c; q!.t += n.c; p!.x1 = n.x1; if (letter) q!.word = true; continue; }
      if (close && /^[.,]$/.test(n.c) && /^\d[\d.,]*$/.test(p!.c) && r.some((d) => /^\d$/.test(d.c) && d.x0 - n.x1 < n.size * 0.12 && d.x0 >= n.x1 - 0.2)) { p!.c += n.c; q!.t += n.c; p!.x1 = n.x1; continue; }
      p = { ...n, tree: { ...t } };
      out.push(p);
    }
  }
  return accents(out);
}

function accents(l: Node[]): Node[] {
  const marks = l.filter((n) => ACCENT[n.c] && !(n.c === '~' || n.c === '^' || n.c === '`' ? !l.some((q) => q !== n && q.x0 < midX(n) && q.x1 > midX(n)) : false)).sort((a, b) => b.bot - a.bot);
  let left = l;
  for (const m of marks) {
    const w = Math.max(m.x1 - m.x0, m.size * 0.2), c = m.x1 - m.x0 < 0.01 ? m.x0 + m.size * 0.25 : midX(m), wide = !!m.hang;
    // (the mark has the baseline of its letter, or stands higher over a tall one)
    const under = left.filter((n) => n !== m && !ACCENT[n.c] && (wide ? midX(n) > m.x0 - 1 && midX(n) < Math.max(m.x1, m.x0 + m.size * 0.5) + 1 && n.top < m.top + m.size * 1.2 && n.bot > m.top : n.x0 < c + w * 0.1 && n.x1 > c - w * 0.1 && n.base > m.base - m.size * 0.15 && n.base < m.base + m.size * 0.6) && Math.abs(n.size - m.size) < m.size * 0.45);
    if (!under.length) no(`mark over nothing: ${m.c}`);
    const at = wide ? under : [under.sort((a, b) => Math.abs(midX(a) - c) - Math.abs(midX(b) - c))[0]];
    const h = hull(at);
    let tree: Tree = { k: 'acc', c: ACCENT[m.c], e: wide && at.length > 1 ? level(at) : [at[0].tree] };
    if (at.length === 1 && at[0].c === 'h' && ACCENT[m.c] === '\u0305' && midX(m) < midX(at[0]) && Math.abs(m.base - at[0].base) < at[0].size * 0.12) tree = { k: 'run', t: '\u210f', up: false, bold: false };
    const n: Node = { ...h, top: h.top - 0.15 * m.size, base: at[0].base, size: at[0].size, c: 'x', tree };
    left = [...left.filter((q) => q !== m && !at.includes(q)), n];
  }
  return left;
}

/** Everything a line has over it and under it. */
function fractions(l: Node[], rules: Rule[]): Node[] {
  let left = l;
  for (const r of [...rules].sort((a, b) => a.x2 - a.x1 - (b.x2 - b.x1))) {
    const own = left.filter((n) => midX(n) > r.x1 - 1.2 && midX(n) < r.x2 + 1.2), y = (r.y1 + r.y2) / 2;
    if (r.root || left.some((n) => n.c === '\u221a' && Math.abs(n.x1 - r.x1) < n.size * 0.12 && y < n.top + n.size * 0.35 && y > n.top - n.size * 0.6)) {
      const sign = left.filter((n) => n.c === '\u221a' && Math.abs(n.x1 - r.x1) < n.size * 0.25 && y < n.base + n.size * 0.5 && y > n.top - n.size * 0.8).sort((a, b) => Math.abs(a.x1 - r.x1) - Math.abs(b.x1 - r.x1))[0];
      if (!sign) no('root without its sign');
      const e = grow(own.filter((n) => n !== sign && n.bot > y), y, 1, em(own));
      if (!e.length) no('empty root');
      const s = em(e), deg = left.filter((n) => n !== sign && !e.includes(n) && n.size < s * 0.75 && n.x1 < sign.x1 && n.x0 > sign.x0 - n.size * 0.7 && midX(n) < sign.x0 + (sign.x1 - sign.x0) * 0.6 && n.base < e[0].base && n.base > y);
      const main = Math.max(...e.filter((n) => n.size > s * 0.85).map((n) => lineOf(n, s)));
      const h = hull([...e, ...deg]);
      left = left.filter((n) => n !== sign && !e.includes(n) && !deg.includes(n));
      left.push({ ...h, x0: Math.min(sign.x0, h.x0), top: Math.min(y, h.top), base: main, size: s, c: 'x', tree: { k: 'root', e: level(e), deg: deg.length ? level(deg) : undefined } });
      continue;
    }
    const s = own.length ? em(own) : 10;
    const a = grow(own.filter((n) => (n.axis ?? n.base - n.size * AXIS) < y), y, -1, s), b = grow(own.filter((n) => (n.axis ?? n.base - n.size * AXIS) > y), y, 1, s);
    if (!b.length) no('line under something');
    const hb = hull(b);
    if (!a.length || (y > hull(a).bot + s * 0.5 && hb.top - y < s * 0.25)) {
      if (r.x2 - r.x1 > (hb.x1 - hb.x0) * 1.6 + s * 0.4 || y < hb.top - s * 0.6) no('line over nothing');
      const main = Math.max(...b.filter((n) => n.size > s * 0.85).map((n) => lineOf(n, s)));
      left = left.filter((n) => !b.includes(n));
      left.push({ ...hb, top: Math.min(y, hb.top), base: main, size: em(b), c: 'x', tree: b.length === 1 ? { k: 'acc', c: '\u0305', e: level(b) } : { k: 'bar', e: level(b) } });
      continue;
    }
    const h = hull([...a, ...b]);
    if (h.x0 < r.x1 - s * 0.5 || h.x1 > r.x2 + s * 0.5) no('wider than its line');
    left = left.filter((n) => !a.includes(n) && !b.includes(n));
    left.push({ ...h, x0: Math.min(h.x0, r.x1), x1: Math.max(h.x1, r.x2), base: y + AXIS * s, axis: y, size: Math.max(em(a), em(b)), c: 'x', tree: { k: 'frac', a: level(a), b: level(b) } });
  }
  return left;
}

/** What stands right over (-1) or under (1) a height, with all that is joined to it. */
function grow(l: Node[], y: number, way: 1 | -1, s: number): Node[] {
  const own = l.filter((n) => (way > 0 ? n.top - y : y - n.bot) < s * 0.55);
  for (let more = true; more;) {
    more = false;
    for (const n of l) {
      if (own.includes(n)) continue;
      if (own.some((o) => { const d = Math.min(o.bot, n.bot) - Math.max(o.top, n.top); return d > Math.min(o.bot - o.top, n.bot - n.top) * 0.25 || (Math.min(n.size, o.size) < s * 0.85 && d > -s * 0.12 && o.x0 < n.x1 && o.x1 > n.x0); })) { own.push(n); more = true; }
    }
  }
  return own;
}

/** One line of a formula. */
function level(l: Node[]): Tree[] {
  const r = lines(l);
  if (r.length !== 1) no('two lines where one belongs');
  return r[0].trees;
}

interface Row { trees: Tree[]; x0: number; x1: number; top: number; bot: number; base: number; size: number }

/** The lines of a formula, top to bottom. */
/** `line`: baseline and size of the text it stands in, when it is part of a sentence: one row then. */
function lines(all: Node[], line?: { base: number; size: number }): Row[] {
  let l = fences(all);
  if (!l.length) no('nothing there');
  const s = line && !l.every((n) => n.tree.k === 'fence') ? line.size : em(l.filter((n) => !n.hang).length ? l.filter((n) => !n.hang) : l);
  l = limits(l, s);
  // a tall bracket round small signs, or a large sign, is as good as a letter of the line
  if (line) for (const n of l) if (n.size < s * 0.86 && (n.hang || (tall(n, s) && (n.tree.k === 'fence' || n.tree.k === 'nary'))) && Math.abs(lineOf(n, s) - line.base) < s * 0.5) n.size = s;
  // (what has nothing on the line itself, such as a sum alone, stands where its large sign does)
  const stand = line && l.filter((n) => onLine(n, s)).map((n) => lineOf(n, s)).sort((a, b) => Math.abs(a - line.base) - Math.abs(b - line.base))[0];
  if (line) return [{ trees: across(l, stand !== undefined && Math.abs(stand - line.base) < s * 0.5 ? stand : line.base, s), ...hull(l), base: line.base, size: s }];
  const main = l.filter((n) => n.size >= s * 0.86 && !(n.tree.k === 'frac' && l.some((o) => o !== n && o.size >= s * 0.86 && o.axis === undefined))), bases = [...new Set(main.map((n) => lineOf(n, s)))].sort((a, b) => a - b), rows: number[][] = [];
  for (const b of bases) { const r = rows[rows.length - 1]; if (r && b - r[r.length - 1] < s * 0.16) r.push(b); else rows.push([b]); }
  const at = rows.map(median);
  for (let k = 1; k < at.length; k++) if (at[k] - at[k - 1] < s * 0.85) no(`lines ${((at[k] - at[k - 1]) / s).toFixed(2)} apart`);
  const own: Node[][] = at.map(() => []);
  const nearest = (b: number) => at.reduce((w, v, k) => (Math.abs(v - b) < Math.abs(at[w] - b) ? k : w), 0);
  for (const n of main) own[nearest(lineOf(n, s))].push(n);
  // what is set small goes to the line whose sign it stands beside (the lower limit of an integral reaches down to the next line)
  const heads = own.map((r) => [...r]);
  for (const n of l) {
    if (main.includes(n)) continue;
    const b = lineOf(n, n.size) + s * 0.12, mid = n.axis ?? n.base - n.size * AXIS;
    const cost = heads.map((r, k) => { let m: Node | undefined; for (const q of r) if (q.x0 <= n.x0 + s * 0.05 && (!m || q.x0 > m.x0)) m = q; const o = m ?? r[0]; return (o ? Math.max(0, o.top - mid, mid - o.bot) : s) + Math.abs(at[k] - b) * 0.12; });
    own[cost.indexOf(Math.min(...cost))].push(n);
  }
  return own.map((r, k) => ({ trees: across(r, at[k], s), ...hull(r), base: at[k], size: s }));
}

/** Signs that stand on the line itself: those of its size, and small fractions centred on it. */
const onLine = (n: Node, s: number) => n.size >= s * 0.86 || (n.tree.k === 'frac' && n.size >= s * 0.6);
const tall = (n: Node, s: number) => n.bot - n.top > s * 1.12;

/** Large brackets with what is between them. */
function fences(l: Node[]): Node[] {
  const s0 = l.filter((n) => !n.hang), s = s0.length ? em(s0) : em(l);
  const is = (n: Node) => (OPEN[n.c] || CLOSE.has(n.c) || TWIN.has(n.c)) && n.tree.k === 'run' && (n.hang || tall(n, s));
  const marks = l.filter(is).sort((a, b) => a.x0 - b.x0);
  if (!marks.length) return l;
  const alike = (a: Node, b: Node) => Math.min(a.bot, b.bot) - Math.max(a.top, b.top) > Math.max(a.bot - a.top, b.bot - b.top) * 0.75;
  // the innermost pair first
  let best: [Node, Node | undefined] | undefined;
  for (const [k, b] of marks.entries()) {
    if (OPEN[b.c]) continue;
    for (let j = k - 1; j >= 0; j--) { const a = marks[j]; if (!alike(a, b)) continue; if (TWIN.has(b.c) ? a.c === b.c : OPEN[a.c] || (TWIN.has(a.c) && CLOSE.has(b.c))) { best = [a, b]; break; } if (!TWIN.has(a.c)) break; }
    if (best) break;
  }
  if (!best) { const a = marks.filter((n) => OPEN[n.c]).pop(); if (a) best = [a, undefined]; }
  if (!best) {
    // one that closes what an earlier line opened
    const b = marks.find((n) => CLOSE.has(n.c));
    if (!b) return l.map((n) => (is(n) ? { ...n, hang: false, base: n.axis! + AXIS * s, size: s } : n));
    const e = l.filter((n) => n !== b && midX(n) < b.x0 && (n.top + n.bot) / 2 > b.top && (n.top + n.bot) / 2 < b.bot);
    if (!e.length) no('bracket round nothing');
    return fences([...l.filter((n) => n !== b && !e.includes(n)), fence(e, undefined, b)]);
  }
  const [a, b] = best;
  const e = l.filter((n) => n !== a && n !== b && midX(n) > a.x0 && (!b || midX(n) < b.x1) && (n.top + n.bot) / 2 > a.top - s * 0.3 && (n.top + n.bot) / 2 < a.bot + s * 0.3);
  if (!e.length) no('empty bracket');
  return fences([...l.filter((n) => n !== a && n !== b && !e.includes(n)), fence(e, a, b)]);
}

function fence(e: Node[], a: Node | undefined, b: Node | undefined): Node {
  const m = (a ?? b)!, h = hull([...e, ...(a ? [a] : []), ...(b ? [b] : [])]), rows = lines(e), s = Math.max(...rows.map((r) => r.size));
  const inner: Tree[] = rows.length === 1 ? rows[0].trees : [grid(e, rows)];
  return { ...h, base: (m.top + m.bot) / 2 + AXIS * s, axis: (m.top + m.bot) / 2, size: s, c: 'x', tree: { k: 'fence', a: a?.c ?? '', b: b?.c ?? '', e: inner } };
}

/** Rows and columns between brackets. */
function grid(e: Node[], rows: Row[]): Tree {
  const s = rows[0].size;
  const of = (n: Node) => { let k = 0; rows.forEach((r, j) => { if (Math.abs(r.base - lineOf(n, n.size)) < Math.abs(rows[k].base - lineOf(n, n.size))) k = j; }); return k; };
  // where no row has anything, a new column begins
  const cuts: number[] = [];
  let end = -Infinity;
  for (const n of [...e].sort((a, b) => a.x0 - b.x0)) { if (n.x0 - end > s * 0.7 && end > -Infinity) cuts.push((n.x0 + end) / 2); end = Math.max(end, n.x1); }
  const col = (n: Node) => cuts.filter((c) => midX(n) > c).length;
  const cells = rows.map((_, r) => Array.from({ length: cuts.length + 1 }, (_, c) => { const own = e.filter((n) => of(n) === r && col(n) === c); return own.length ? level(own) : []; }));
  if (cells.some((r) => r.every((c) => !c.length))) no('row without anything');
  return { k: 'grid', rows: cells };
}

const LIMITED = /^(lim|max|min|sup|inf|limsup|liminf|argmax|argmin|det|gcd|Pr|lim sup|lim inf)$/;

/** What stands under and over sums and "lim". */
function limits(l: Node[], s: number): Node[] {
  // "lim sup" is one sign
  const row = [...l].sort((a, b) => a.x0 - b.x0), pairs: Node[] = [];
  for (const p of row) if (p.c === 'lim') { const n = row.find((q) => /^(sup|inf)$/.test(q.c) && Math.abs(q.base - p.base) < 0.5 && q.x0 - p.x1 > -0.5 && q.x0 - p.x1 < s * 0.45); if (n) pairs.push(p, n); }
  let left = l.filter((n) => !pairs.includes(n));
  for (let k = 0; k < pairs.length; k += 2) { const t = `lim ${pairs[k + 1].c}`; left.push({ ...pairs[k], x1: pairs[k + 1].x1, c: t, tree: { k: 'run', t, up: true, bold: false, word: true } }); }
  const integral = (n: Node) => '\u222b\u222c\u222d\u222e'.includes(n.c);
  const ops = left.filter((n) => (n.large || LIMITED.test(n.c) || RELATION.test(n.c)) && n.size >= s * 0.86).sort((a, b) => a.x0 - b.x0), wide = ops.filter((n) => !RELATION.test(n.c));
  for (const op of ops) {
    const rel = RELATION.test(op.c) && !op.large;
    // (each limit goes to the sign it is nearest to)
    const near = wide.filter((o) => o !== op && Math.abs(o.base - op.base) < s), mine = (n: Node) => rel || !near.some((o) => Math.abs(midX(n) - midX(o)) < Math.abs(midX(n) - midX(op)) && n.x0 > op.x1 === o.x0 > op.x1);
    const small = left.filter((n) => n !== op && n.size < s * 0.86 && mine(n));
    const take = (from: Node[]): Node[] => {
      const seed = from.filter((n) => (integral(op) ? n.x0 < op.x1 + s * 0.4 && n.x1 > op.x0 - s * 0.4 : n.x0 < op.x1 + s * 0.1 && n.x1 > op.x0 - s * 0.1)), own = [...seed];
      if (!seed.length) return [];
      for (let more = true; more;) { more = false; for (const n of from) if (!own.includes(n) && own.some((o) => Math.max(o.x0, n.x0) - Math.min(o.x1, n.x1) < s * 0.32)) { own.push(n); more = true; } }
      return own;
    };
    let low = rel ? [] : take(small.filter((n) => (n.axis ?? n.base - n.size * AXIS) > op.bot - (integral(op) ? s * 0.1 : 0) && n.top < op.bot + s * 0.9)), high = take(small.filter((n) => (n.axis ?? n.base - n.size * AXIS) < op.top + (integral(op) ? s * 0.1 : rel ? s * 0.1 : 0) && n.bot > op.top - s * 0.7));
    const off = (g: Node[]) => { const h = hull(g); return Math.abs((h.x0 + h.x1) / 2 - midX(op)); };
    if (rel && high.length && off(high) > s * 0.12) high = [];
    if (integral(op)) { if (!low.length || off(low) > s || hull(low).x0 > op.x0 + s * 0.25 || low.some((n) => n.top < op.bot - s * 0.25) || (high.length && off(high) > s)) low = high = []; }
    if (!low.length && !high.length) continue;
    for (const g of [low, high]) if (g.length && off(g) > s * 0.45 && !integral(op)) no('limit beside its sign');
    left = left.filter((n) => n !== op && !low.includes(n) && !high.includes(n));
    const h = hull([op, ...low, ...high]), sub = low.length ? level(low) : undefined, sup = high.length ? level(high) : undefined;
    left.push({ ...op, ...h, c: op.large ? 'S' : rel ? op.c : 'x', tree: op.large ? { k: 'nary', c: op.c, sub, sup, over: true, e: [] } : { k: 'lim', e: [op.tree], low: sub, high: sup } });
  }
  return left;
}

/** One line from left to right: each sign with what is raised and lowered beside it. */
function across(l: Node[], base: number, s: number): Tree[] {
  const main = l.filter((n) => onLine(n, s) && Math.abs(lineOf(n, s) - base) < s * 0.16).sort((a, b) => a.x0 - b.x0);
  const rest = l.filter((n) => !main.includes(n)).sort((a, b) => a.x0 - b.x0);
  if (!main.length) no('no line');
  const out: { t: Tree; n: Node; end: number }[] = [];
  const by: Node[][] = main.map(() => []), before: Node[] = [], ahead = new Map<Node, Node[]>();
  if (l.some((n) => n.c === '\u221a')) no('root without its roof');
  for (const n of rest) { let k = -1; while (k + 1 < main.length && main[k + 1].x0 < n.x0 + 0.05 * s) k++; by[Math.max(0, k)].push(n); if (k < 0) before.push(n); }
  // what is raised right before a letter and after a sign of operation belongs to the letter (the mass of an isotope)
  by.forEach((g, k) => { const p = main[k], n = main[k + 1]; if (g.length && !before.includes(g[0]) && n && /^(?:[+\u2212=\u2192(,]|\d+)$/.test(p.c) && !/^\d/.test(p.c) && /^\p{L}/u.test(n.c) && g.every((q) => /^[\d]+$/.test(q.c)) && n.x0 - hull(g).x1 < g[0].x0 - p.x1 + 0.1) { ahead.set(n, g); by[k] = []; } });
  if (before.length) { by[0] = by[0].filter((n) => !before.includes(n)); if (main[0].x0 - hull(before).x1 > s * 0.4) no('raised before anything'); ahead.set(main[0], before); }
  main.forEach((m, k) => {
    const p = out[out.length - 1];
    if (p && m.x0 - p.n.x1 < -s * (m.hang || p.n.hang || p.n.c === 'S' ? 0.9 : 0.32)) no('signs over each other');
    const pre = ahead.get(m);
    if (pre) { const [up, down] = [pre.filter((n) => lineOf(n, n.size) < base - s * 0.15), pre.filter((n) => lineOf(n, n.size) > base + s * 0.05)]; if (up.length + down.length !== pre.length) no('neither raised nor lowered'); m = { ...m, x0: hull(pre).x0, tree: { k: 'pre', sub: down.length ? level(down) : undefined, sup: up.length ? level(up) : undefined, e: [m.tree] } }; }
    const g = by[k], end = Math.max(m.x1, ...g.map((n) => n.x1));
    if (!g.length) { out.push({ t: m.tree, n: m, end: m.x1 }); return; }
    const s1 = em(g), first = g.filter((n) => n.size >= s1 * 0.86), high: Node[] = [], low: Node[] = [];
    const tallBase = Math.max(0, m.bot - (base + 0.3 * s));
    for (const n of first) { const e = lineOf(n, n.size); if (e < base - s * 0.15 && (n.axis !== undefined || e > Math.min(m.top, base - s * 0.72) - s * 0.35)) high.push(n); else if (e > base + s * 0.05 && e < base + s * 0.6 + tallBase) low.push(n); else no('neither raised nor lowered'); }
    for (const n of g) {
      if (first.includes(n)) continue;
      const e = lineOf(n, n.size), near = (q: Node[]) => { const b = q.filter((o) => o.x0 < n.x0 + 0.5).pop(); return b ? Math.abs(lineOf(b, b.size) - e) : Infinity; };
      const a = near(high), b = near(low);
      if (a === Infinity && b === Infinity) { if (e < base - s * 0.15) high.push(n); else if (e > base + s * 0.05) low.push(n); else no('neither raised nor lowered'); } else (a < b ? high : low).push(n);
    }
    if ([...high, ...low].some((n) => n.x0 > end + s) || g[0].x0 - m.x1 > s * 0.6) no('raised far from its sign');
    const sup = high.length ? level(high) : undefined, sub = low.length ? level(low) : undefined;
    const t: Tree = m.large && m.tree.k === 'run' ? { k: 'nary', c: m.c, sub, sup, over: false, e: [] } : { k: 'script', e: [m.tree], sub, sup };
    out.push({ t, n: { ...m, c: m.large ? 'S' : m.c }, end });
  });
  // blanks that mean something, then what sums and functions are of
  const seq: { t: Tree; c: string }[] = [];
  out.forEach((o, k) => {
    const p = out[k - 1], gap = p ? o.n.x0 - p.end : 0, word = (q: typeof o) => q.t.k === 'run' && q.t.word && !FUNCTIONS.test(q.t.t);
    if (p && gap > s * 0.85) seq.push({ t: { k: 'gap', n: Math.min(8, Math.max(1, Math.round(gap / s))) }, c: 'gap' });
    else if (p && gap > s * 0.2 && (word(p) || word(o))) seq.push({ t: { k: 'gap', n: 0 }, c: 'gap' });
    if (o.n.large && o.t.k === 'run') o.t = { k: 'nary', c: o.n.c, over: false, e: [] };
    seq.push({ t: o.t, c: o.n.large ? 'S' : o.n.c });
  });
  return bind(seq);
}

const name = (t: Tree): string => (t.k === 'run' ? t.t : (t.k === 'script' || t.k === 'lim') && t.e.length === 1 ? name(t.e[0]) : '');

function bind(seq: { t: Tree; c: string }[]): Tree[] {
  const out: Tree[] = [];
  for (let k = 0; k < seq.length; k++) {
    const { t, c } = seq[k];
    if (t.k === 'nary') {
      let e = k + 1, deep = 0;
      for (; e < seq.length; e++) { const q = seq[e].c; if (OPEN[q]) deep++; else if (CLOSE.has(q) && --deep < 0) break; if (!deep && e > k + 1 && (/^[+\u2212\-\u00b1\u2213,;]$/.test(q) || RELATION.test(q))) break; }
      if (e === k + 2 && /^[+\u2212\-]$/.test(seq[k + 1].c)) e = Math.min(seq.length, k + 3);
      out.push({ ...t, e: bind(seq.slice(k + 1, e)) }); k = e - 1;
    } else if (FUNCTIONS.test(name(t)) && seq[k + 1] && !/^[+\u2212=,.;)\]}]$/.test(seq[k + 1].c) && seq[k + 1].t.k !== 'gap') {
      let e = seq[k + 1].t.k === 'nary' || FUNCTIONS.test(name(seq[k + 1].t)) ? seq.length : k + 2;
      if (OPEN[seq[k + 1].c]) { let deep = 0; for (e = k + 1; e < seq.length; e++) { if (OPEN[seq[e].c]) deep++; else if (CLOSE.has(seq[e].c) && --deep === 0) break; } if (e >= seq.length) { out.push(t); continue; } e++; }
      out.push({ k: 'func', f: t, e: bind(seq.slice(k + 1, e)) }); k = e - 1;
    } else { void c; out.push(t); }
  }
  return out;
}

/* ------------------------------------------------------------------ as Word writes it */

const CTRL = (sz: string) => `<m:ctrlPr><w:rPr><w:rFonts w:ascii="Cambria Math" w:hAnsi="Cambria Math"/>${sz}</w:rPr></m:ctrlPr>`;

function xml(l: Tree[], sz: string): string {
  let out = '', cur = '', key = '';
  const flush = () => { if (cur) { const [sty, scr, nor] = key.split(' '); out += `<m:r><m:rPr>${nor ? '<m:nor/>' : `${scr !== '-' ? `<m:scr m:val="${scr}"/>` : ''}<m:sty m:val="${sty}"/>`}</m:rPr><w:rPr><w:rFonts w:ascii="Cambria Math" w:hAnsi="Cambria Math"/>${sz}</w:rPr><m:t xml:space="preserve">${esc(cur)}</m:t></m:r>`; } cur = ''; };
  const text = (t: string, k: string) => { if (k !== key) { flush(); key = k; } cur += t; };
  const put = (s: string) => { flush(); out += s; };
  const c = CTRL(sz), arg = (tag: string, e?: Tree[]) => (e?.length ? `<m:${tag}>${xml(e, sz)}</m:${tag}>` : `<m:${tag}/>`);
  for (const t of l) switch (t.k) {
    case 'run': { const letters = /\p{L}/u.test(t.t); text(t.t, t.word && !FUNCTIONS.test(t.t) && t.t.length > 1 ? 'p - n' : `${t.bold ? (letters && !t.up ? 'bi' : 'b') : letters && !t.up ? 'i' : 'p'} ${t.scr ?? '-'} `); break; }
    case 'gap': text(t.n ? '\u2003'.repeat(t.n) : ' ', 'p - n'); break;
    case 'frac': put(`<m:f><m:fPr>${c}</m:fPr>${arg('num', t.a)}${arg('den', t.b)}</m:f>`); break;
    case 'root': put(`<m:rad><m:radPr>${t.deg ? '' : '<m:degHide m:val="1"/>'}${c}</m:radPr>${arg('deg', t.deg)}${arg('e', t.e)}</m:rad>`); break;
    case 'bar': put(`<m:bar><m:barPr><m:pos m:val="top"/>${c}</m:barPr>${arg('e', t.e)}</m:bar>`); break;
    case 'acc': put(`<m:acc><m:accPr><m:chr m:val="${t.c}"/>${c}</m:accPr>${arg('e', t.e)}</m:acc>`); break;
    case 'script': put(t.sub && t.sup ? `<m:sSubSup><m:sSubSupPr>${c}</m:sSubSupPr>${arg('e', t.e)}${arg('sub', t.sub)}${arg('sup', t.sup)}</m:sSubSup>` : t.sup ? `<m:sSup><m:sSupPr>${c}</m:sSupPr>${arg('e', t.e)}${arg('sup', t.sup)}</m:sSup>` : `<m:sSub><m:sSubPr>${c}</m:sSubPr>${arg('e', t.e)}${arg('sub', t.sub)}</m:sSub>`); break;
    case 'pre': put(`<m:sPre><m:sPrePr>${c}</m:sPrePr>${arg('sub', t.sub)}${arg('sup', t.sup)}${arg('e', t.e)}</m:sPre>`); break;
    case 'lim': { let e = xml(t.e, sz); if (t.low) e = `<m:limLow><m:limLowPr>${c}</m:limLowPr><m:e>${e}</m:e>${arg('lim', t.low)}</m:limLow>`; if (t.high) e = `<m:limUpp><m:limUppPr>${c}</m:limUppPr><m:e>${e}</m:e>${arg('lim', t.high)}</m:limUpp>`; put(e); break; }
    case 'nary': put(`<m:nary><m:naryPr><m:chr m:val="${t.c}"/><m:limLoc m:val="${t.over ? 'undOvr' : 'subSup'}"/>${t.sub ? '' : '<m:subHide m:val="1"/>'}${t.sup ? '' : '<m:supHide m:val="1"/>'}${c}</m:naryPr>${arg('sub', t.sub)}${arg('sup', t.sup)}${t.e.length ? arg('e', t.e) : `<m:e>${xml([{ k: 'run', t: '\u200b', up: true, bold: false }], sz)}</m:e>`}</m:nary>`); break;
    case 'func': put(`<m:func><m:funcPr>${c}</m:funcPr><m:fName>${xml([t.f], sz)}</m:fName>${arg('e', t.e)}</m:func>`); break;
    case 'fence': put(`<m:d><m:dPr><m:begChr m:val="${esc(t.a)}"/><m:endChr m:val="${esc(t.b)}"/>${c}</m:dPr>${arg('e', t.e)}</m:d>`); break;
    case 'grid': { const n = Math.max(...t.rows.map((r) => r.length)); put(`<m:m><m:mPr><m:mcs><m:mc><m:mcPr><m:count m:val="${n}"/><m:mcJc m:val="${n > 1 ? 'center' : 'left'}"/></m:mcPr></m:mc></m:mcs>${c}</m:mPr>${t.rows.map((r) => `<m:mr>${r.map((e) => arg('e', e)).join('')}</m:mr>`).join('')}</m:m>`); break; }
  }
  flush();
  return out;
}

/** A formula within a line of text, as a part of its paragraph. */
export const mathInline = (r: FormulaRow): string => `<m:oMath>${r.xml}</m:oMath>`;

/** A formula in one line of plain text: what stands for it where it cannot be shown. */
export function plain(l: Tree[]): string {
  const g = (e?: Tree[]) => { const t = plain(e ?? []); return [...t].length > 1 ? `(${t})` : t; };
  return l.map((t): string => {
    switch (t.k) {
      case 'run': return t.t; case 'gap': return ' ';
      case 'frac': return `${g(t.a)}/${g(t.b)}`; case 'root': return `${t.deg ? `[${plain(t.deg)}]` : ''}\u221a${g(t.e)}`;
      case 'bar': return `bar${g(t.e)}`; case 'acc': return `${plain(t.e)}${t.c}`;
      case 'script': return `${plain(t.e)}${t.sub ? `_${g(t.sub)}` : ''}${t.sup ? `^${g(t.sup)}` : ''}`;
      case 'pre': return `${t.sub ? `_${g(t.sub)}` : ''}${t.sup ? `^${g(t.sup)}` : ''}${plain(t.e)}`;
      case 'lim': return `${plain(t.e)}${t.low ? `_${g(t.low)}` : ''}${t.high ? `^${g(t.high)}` : ''}`;
      case 'nary': return `${t.c}${t.sub ? `_${g(t.sub)}` : ''}${t.sup ? `^${g(t.sup)}` : ''} ${plain(t.e)}`;
      case 'func': return `${plain([t.f])} ${plain(t.e)}`; case 'fence': return `${t.a}${plain(t.e)}${t.b}`;
      case 'grid': return t.rows.map((r) => r.map((c) => plain(c)).join(' & ')).join(' ; ');
    }
  }).join('');
}

/** How far Word's setting of a formula reaches over and under its line, in font sizes. */
function extent(l: Tree[]): [number, number] {
  let up = 0, down = 0;
  const small = (t?: Tree[]): [number, number] => { if (!t) return [0, 0]; const [a, b] = extent(t); return [a * 0.72, b * 0.72]; };
  for (const t of l) {
    let a = 0.72, b = 0.22;
    switch (t.k) {
      case 'frac': { const n = extent(t.a), d = extent(t.b); a = 0.86 + n[0] + Math.max(0, n[1] - 0.3); b = 0.73 + d[1] + Math.max(0, d[0] - 0.75); break; }
      case 'root': { const e = extent(t.e); a = e[0] + (e[0] > 1 ? 0.5 : 0.25); b = e[1] + (e[1] > 0.6 ? 0.5 : 0.1); break; }
      case 'bar': case 'acc': { const e = extent(t.e); a = e[0] + 0.15; b = e[1]; break; }
      case 'script': case 'pre': { const e = extent(t.e), sup = small(t.sup), sub = small(t.sub); a = Math.max(e[0], t.sup ? Math.max(e[0] - 0.72, 0) * 0.8 + 0.4 + sup[0] : 0); b = Math.max(e[1], t.sub ? Math.max(e[1] - 0.22, 0) + 0.2 + sub[1] : 0); break; }
      case 'lim': { const e = extent(t.e), low = small(t.low), high = small(t.high); a = e[0] + (t.high ? 0.25 + high[0] + high[1] : 0); b = e[1] + (t.low ? 0.2 + low[0] + low[1] : 0); break; }
      case 'nary': { const e = extent(t.e), sub = small(t.sub), sup = small(t.sup), high = '\u222b\u222c\u222d\u222e'.includes(t.c) ? [1.45, 0.95] : [1.35, 0.85]; a = Math.max(e[0], high[0] + (t.sup ? (t.over ? 0.12 + sup[0] : Math.max(0, sup[0] - 0.5)) : 0)); b = Math.max(e[1], high[1] + (t.sub ? (t.over ? 0.1 + sub[0] + sub[1] : Math.max(0.12, sub[1])) : 0)); break; }
      case 'func': [a, b] = extent([t.f, ...t.e]); break;
      case 'fence': { const e = extent(t.e); a = e[0] + 0.03; b = e[1] + 0.03; break; }
      case 'grid': { const h = t.rows.reduce((n, r) => { const e = extent(r.flat()); return n + Math.max(1.2, e[0] + e[1] + 0.2); }, 0); a = h / 2 + AXIS; b = h / 2 - AXIS; break; }
    }
    up = Math.max(up, a); down = Math.max(down, b);
  }
  return [up, down];
}

/** An equation as a paragraph's content; with its number at the right edge when it has one. */
export function mathPara(r: FormulaRow, align: 'left' | 'center', number?: string): string {
  const inner = number ? `<m:eqArr><m:eqArrPr><m:maxDist m:val="1"/>${CTRL(r.look)}</m:eqArrPr><m:e>${r.xml}<m:r><w:rPr><w:rFonts w:ascii="Cambria Math" w:hAnsi="Cambria Math"/>${r.look}</w:rPr><m:t>#${esc(number)}</m:t></m:r></m:e></m:eqArr>` : r.xml;
  return `<m:oMathPara><m:oMathParaPr><m:jc m:val="${align}"/></m:oMathParaPr><m:oMath>${inner}</m:oMath></m:oMathPara>`;
}

export interface FormulaRow { /** what its runs look like */ look: string; /** how far Word's setting of it reaches over and under the line, points */ up: number; down: number; xml: string; text: string; x0: number; x1: number; top: number; bot: number; base: number; size: number; trees: Tree[] }

/** The lines of a formula as equations; undefined (or the reason, for tests) when any of it is in doubt. */
export function readFormula(z: FormulaZone, pg: PageGlyphs, color = '000000', why?: (reason: string) => void): FormulaRow[] | undefined {
  try {
    if (z.items.length > 600 || z.rules.length > 60) no('too long');
    const nodes = fractions(joinSigns(signsOf(z, pg)), z.rules);
    const line = 'like' in z ? z as InlineFormula : undefined;
    // (brackets of an index are drawn as large as the text at times)
    if (line) for (const n of nodes) if (!n.hang && n.axis === undefined && n.size >= line.size * 0.86 && Math.abs(n.base - line.base) > line.size * 0.2 && /^[()[\]{}|]$/.test(n.c)) n.size = line.size * 0.67;
    return lines(nodes, line).map((r) => { const size = Math.round(r.size * 2), look = `${color === '000000' ? '' : `<w:color w:val="${color}"/>`}<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>`, [up, down] = extent(r.trees); return { ...r, look, up: Math.max(0.95, up) * r.size, down: Math.max(0.22, down - 0.2) * r.size, xml: xml(r.trees, look), text: plain(r.trees) }; });
  } catch (e) {
    if (e instanceof Unsure) { why?.(e.message); return undefined; }
    if (e instanceof RangeError) { why?.('too deep'); return undefined; }
    throw e;
  }
}
