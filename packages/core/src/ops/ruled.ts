/*
 * Tables read from the lines drawn on the page.
 *
 * A ruled table says itself where its cells are: the rules are the cell borders. So the grid is taken from
 * them, and the text is put into the cells it stands in, however the text happens to line up. Three facts
 * are used:
 *   1. a line between two places parts them; where a line is missing, the cell runs on (a merged cell);
 *   2. producers draw borders cell by cell: where the pieces of the rules on both sides of a cell meet end
 *      to end, one row stops and the next begins, even when no line is drawn between the two
 *      (unless a line drawn there beside the cell stops at it: then the cell was left whole on purpose);
 *   3. where the vertical rules run through without a joint, the rows are the lines of text the columns share.
 * Drawings are made of lines too. A grid is a table only when its cells hold text and text does not lie
 * across its rules. Tables without rules are read from the alignment of their text (structure.ts).
 */
import type { PageText, Rect, Rule, TextItem } from '../engine.js';

export interface RuledTable { rect: Rect; rows: string[][]; cols: [number, number][]; /** top and bottom of each row */ bands: [number, number][]; /** cells over several rows or columns: first row, first column, last row, last column */ merges: [number, number, number, number][]; /** reading direction of its text, degrees clockwise */ angle: number }

const FIGURE = /^[^\p{L}]*\d[^\p{L}]*\p{L}{0,3}$|^[.…–—-]+$/u; // an entry of figures, or the mark for none
/** (only short text can be a figure; on a run of a hundred thousand digits the pattern would try every one as the end) */
const isFigure = (t: string) => t.length <= 60 && FIGURE.test(t);
const TOUCH = 1.6; // rules this close (points) meet

interface Seg { at: number; from: number; to: number; /** the roof of a root sign */ root?: boolean; /** the words it is written with, when it is a row of hyphens */ of?: Word[] }
/** `cx`, `y`: where it stands; `x0`, `x1`, `base`: along and across its own line of text */
interface Word { /** how far it reaches up and down, when it is built of several lines (a fraction) */ top?: number; bot?: number; cx: number; x0: number; x1: number; y: number; base: number; size: number; text: string; glue: boolean; /** runs across the direction of the table (a heading set upright) */ upright?: boolean; /** runs on over the border of its cell */ over?: boolean }

/**
 * Work done for the page at hand. The steps below compare words, cells and lines with each other; a page made
 * to hold tens of thousands of them must not keep the program busy for minutes. Past the limit (many times
 * what the fullest printed tables take) the page's rules are left aside and its text is read by alignment.
 */
class TooMuch extends Error {}
const WORK = 12e6;
let work = 0;
const spend = (n: number) => { work += n; if (work > WORK) throw new TooMuch(); };

/**
 * Fractions set with a small raised numerator and a small lowered denominator ("1", "\u2044", "16") stand on the
 * line of their slash; a whole number right before one is parted from it (1 3\u204416, not 13\u204416).
 */
export function levelFractions(items: TextItem[]): TextItem[] {
  if (!items.some((i) => i.str.includes('\u2044'))) return items;
  const out = [...items], seen: number[] = [];
  items.forEach((i, k) => { if (i.str.trim()) seen.push(k); });
  const along = (a: TextItem, b: TextItem) => (a.angle || b.angle ? Math.hypot((b.origin?.x ?? b.x) - (a.origin?.x ?? a.x), (b.origin?.y ?? b.y) - (a.origin?.y ?? a.y)) - (a.length ?? a.width) : b.x - (a.x + a.width));
  const touch = (a: TextItem, b: TextItem) => (a.angle ?? 0) === (b.angle ?? 0) && Math.abs(along(a, b)) <= Math.max(a.fontSize, b.fontSize) * 0.3;
  /** how far b stands above the line of a */
  const rise = (a: TextItem, b: TextItem) => {
    if (!b.angle) return (a.baseline ?? a.y + a.height) - (b.baseline ?? b.y + b.height);
    const t = (b.angle * Math.PI) / 180, dx = (a.origin?.x ?? a.x) - (b.origin?.x ?? b.x), dy = (a.origin?.y ?? a.y) - (b.origin?.y ?? b.y);
    return -dx * Math.sin(t) + dy * Math.cos(t);
  };
  const level = (k: number, to: TextItem, lead = '') => {
    const i = out[k], o = to.origin && i.origin ? (Math.abs(((i.angle ?? 0) % 180)) > 45 ? { x: to.origin.x, y: i.origin.y } : { x: i.origin.x, y: to.origin.y }) : i.origin;
    out[k] = { ...i, str: lead + i.str, ...(i.angle ? { origin: o } : { y: to.y, height: to.height, baseline: to.baseline }) };
  };
  seen.forEach((k, n) => {
    const slash = items[k];
    if (!slash.str.startsWith('\u2044') || n === 0) return;
    const up = items[seen[n - 1]], down = slash.str.trim() === '\u2044' ? items[seen[n + 1]] : undefined;
    if (!touch(up, slash)) return;
    if (!/^\d+$/.test(up.str.trim())) {
      // other text before it in the same run ("to 11", "\u2044", "2"): eleven halves are one and a half
      const m = up.str.length <= 500 ? /^(.*\D)(\d{2,9})$/.exec(up.str) : null, den = parseInt(down ? down.str : slash.str.slice(1), 10);
      if (!m || !den || +m[2] < den || (down && up.fontSize <= down.fontSize * 1.15)) return;
      const k = Array.from({ length: m[2].length - 1 }, (_, i) => m[2].length - 1 - i).find((i) => m[2].at(-i) !== '0' && +m[2].slice(-i) < den);
      if (k) out[seen[n - 1]] = { ...up, str: `${m[1]}${m[2].slice(0, -k)} ${m[2].slice(-k)}` };
      if (k && down && /^\d/.test(down.str) && touch(slash, down) && down.fontSize < slash.fontSize * 0.9) level(seen[n + 1], slash);
      return;
    }
    const whole = n > 1 ? items[seen[n - 2]] : undefined;
    const apart = !!whole && /\d$/.test(whole.str) && touch(whole, up)
      && (up.fontSize < whole.fontSize * 0.9 || rise(whole, up) > up.fontSize * 0.15); // smaller, or raised
    level(seen[n - 1], slash, apart ? ' ' : '');
    // the whole number and the small numerator in one run ("17", "\u2044", "8"): the run's width tells how many digits are small
    const digits = up.str.trim(), small = down?.fontSize ?? up.fontSize * 0.7, under = down ? down.str : slash.str.slice(1);
    if (!apart && /^\d+/.test(under) && digits.length > 1 && digits.length <= 12 && up.fontSize > small * 1.15) {
      const wide = down && /^\d+$/.test(down.str) ? (down.length ?? down.width) / down.str.length / small : 0.5; // of a digit, in ems
      const over = (k: number) => Math.abs((digits.length - k) * wide * up.fontSize + k * wide * small - (up.length ?? up.width));
      const den = parseInt(under, 10), ks = Array.from({ length: digits.length - 1 }, (_, n) => n + 1), proper = ks.filter((k) => digits.at(-k) !== '0' && +digits.slice(-k) < den);
      const k = (proper.length ? proper : ks).sort((a, b) => over(a) - over(b))[0];
      out[seen[n - 1]] = { ...out[seen[n - 1]], str: `${digits.slice(0, -k)} ${digits.slice(-k)}` };
    }
    if (down && /^\d/.test(down.str) && touch(slash, down) && down.fontSize < slash.fontSize * 0.9) level(seen[n + 1], slash);
  });
  return out;
}

/** Turn the page so that text running at `angle` (90, 180, 270) runs left to right. */
function turner(angle: number, w: number, h: number): (x: number, y: number) => [number, number] {
  return angle === 90 ? (x, y) => [y, w - x] : angle === 270 ? (x, y) => [h - y, x] : angle === 180 ? (x, y) => [w - x, h - y] : (x, y) => [x, y];
}
const quarter = (it: TextItem) => { const a = ((Math.round(it.angle ?? 0) % 360) + 360) % 360; return [0, 90, 180, 270].find((q) => Math.abs(a - q) <= 2) ?? -1; };

/** Values that lie within `tol` of each other, as one. */
function clusters(v: number[], tol: number): number[] {
  const out: number[][] = [];
  for (const x of [...v].sort((a, b) => a - b)) { const c = out[out.length - 1]; if (c && x - c[0] <= tol) c.push(x); else out.push([x]); }
  return out.map((c) => c.reduce((a, b) => a + b, 0) / c.length);
}

/** Rules that touch each other, group by group. */
function components(rules: Rule[], touch = TOUCH): Rule[][] {
  const parent = rules.map((_, i) => i);
  const root = (i: number): number => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
  const order = rules.map((_, i) => i).sort((a, b) => rules[a].y1 - rules[b].y1);
  let live: number[] = [];
  for (const i of order) {
    const r = rules[i];
    spend(live.length);
    live = live.filter((j) => rules[j].y2 >= r.y1 - touch);
    for (const j of live) { const o = rules[j]; if (o.x1 <= r.x2 + touch && o.x2 >= r.x1 - touch) parent[root(i)] = root(j); }
    live.push(i);
  }
  const groups = new Map<number, Rule[]>();
  rules.forEach((r, i) => { const k = root(i); const g = groups.get(k); if (g) g.push(r); else groups.set(k, [r]); });
  return [...groups.values()];
}

/** Words of a run with their places (a run may reach over several cells). */
function wordsOf(it: TextItem, turn: (x: number, y: number) => [number, number], angle: number, digit = 0): Word[] {
  const q = quarter(it);
  if (q !== angle) {
    // a heading set upright: one entry, its lines following each other across the page
    const [cx, y] = turn(it.x + it.width / 2, it.y + it.height / 2), up = (q - angle + 360) % 360 === 270, text = it.str.trim().replace(/\s+/g, ' ');
    const half = (it.length ?? Math.max(it.width, it.height)) / 2, along = up ? -y : y;
    return q < 0 || !text ? [] : [{ cx, y, x0: along - half, x1: along + half, base: up ? cx : -cx, size: it.fontSize, text, glue: !it.str.startsWith(' '), upright: true }];
  }
  let x0: number, x1: number, base: number;
  if (angle === 0) { x0 = it.x; x1 = it.x + it.width; base = it.baseline ?? it.y + it.height * 0.8; }
  else { const [ox, oy] = turn(it.origin!.x, it.origin!.y); x0 = ox; x1 = ox + (it.length ?? Math.max(it.width, it.height)); base = oy; }
  const chars = [...it.str], unit = (c: string) => (c === ' ' || /[.,;:'|!ilI]/.test(c) ? 0.5 : /[mwMW—…]/.test(c) ? 1.6 : 1);
  const total = chars.reduce((n, c) => n + unit(c), 0) || 1;
  let per = (x1 - x0) / total, space = per * 0.5;
  // figures are all as wide as each other: in a run of them, what is left over is the space between
  const gaps = chars.filter((c) => c === ' ').length;
  if (digit && gaps && /^[\d., ±+−-]+$/.test(it.str)) {
    const own = digit * it.fontSize, left = (x1 - x0 - (total - gaps * 0.5) * own) / gaps;
    if (left > own * 0.3 && left < it.fontSize * 12) { per = own; space = left; }
  }
  const out: Word[] = [];
  let at = x0, open = false, first = true;
  for (const c of chars) {
    const w = c === ' ' ? space : unit(c) * per;
    if (/\s/.test(c)) { open = false; first = false; } else {
      if (!open) { out.push({ cx: 0, x0: at, x1: at, y: base - it.fontSize * 0.3, base, size: it.fontSize, text: '', glue: first }); open = true; }
      const last = out[out.length - 1]; last.text += c; last.x1 = at + w; first = false;
    }
    at += w;
  }
  for (const w of out) w.cx = (w.x0 + w.x1) / 2;
  return out;
}

/** A fraction set as a raised numerator, a slash and a denominator is one word, standing where its slash stands. */
function joinFractions(words: Word[]): Word[] {
  const gone = new Set<Word>();
  for (const w of words) {
    if (!/^[\u2044/]/.test(w.text) || w.upright) continue;
    const beside = (v: Word) => v !== w && !gone.has(v) && !v.upright && Math.abs(v.base - w.base) < w.size;
    const nearest = (ok: (v: Word) => boolean, gap: (v: Word) => number) => (spend(words.length), words).filter((v) => beside(v) && ok(v) && gap(v) <= w.size * 0.35).sort((p, q) => gap(p) - gap(q))[0];
    const n = nearest((v) => /^\d+$/.test(v.text), (v) => Math.abs(v.x1 - w.x0));
    if (!n) continue;
    w.text = n.text + w.text; w.x0 = n.x0; w.glue = n.glue; gone.add(n);
    const d = /[\u2044/]$/.test(w.text) ? nearest((v) => /^\d/.test(v.text), (v) => Math.abs(v.x0 - w.x1)) : undefined;
    if (d) { w.text += d.text; w.x1 = d.x1; gone.add(d); }
    w.cx = (w.x0 + w.x1) / 2;
  }
  return words.filter((w) => !gone.has(w));
}

const RAISED: Record<string, string> = { ...Object.fromEntries([...'0123456789'].map((c, i) => [c, '\u2070\u00b9\u00b2\u00b3\u2074\u2075\u2076\u2077\u2078\u2079'[i]])), '+': '\u207a', '\u2212': '\u207b', '-': '\u207b', '\u2013': '\u207b', n: '\u207f' };
/** Does it need brackets when it is written over or under a stroke on one line? */
const product = (t: string) => /[+\u2212\u00b1=]|\u2013/.test(t.replace(/\([^()]*\)|\[[^\]]*\]|\{[^}]*\}/g, ''));
const single = (t: string) => /^(\d[\d.,]*|\p{L}[\d\u2032\u2033]{0,2})$/u.test(t) || /^\([^()]*\)$/.test(t);

/**
 * Built-up formulas on one line: what stands over a short stroke is divided by what stands under it, and what
 * a root's stroke covers is under the root. The shortest strokes come first, so a fraction within a fraction is read whole.
 */
function foldFormulas(words: Word[], bars: Seg[]): Word[] {
  let ws = words.map((w) => ({ ...w }));
  const size = Math.max(...ws.map((w) => w.size)), top = (w: Word) => w.top ?? w.base - w.size * 0.7, bot = (w: Word) => w.bot ?? w.base + w.size * 0.2;
  let folded = false;
  // a stroke written as a row of hyphens
  const dashes = ws.filter((w) => !w.upright && /^[-\u2013\u2014]+$/.test(w.text)).sort((a, b) => a.base - b.base || a.x0 - b.x0), rows: Seg[] = [];
  for (const w of dashes) {
    spend(rows.length);
    const r = rows.find((v) => Math.abs(v.of![0].base - w.base) < 0.3 && w.x0 - v.to < w.size * (v.of!.length > 1 || v.of![0].text.length > 1 || w.text.length > 1 ? 0.55 : 0.12));
    if (r) { r.of!.push(w); r.to = Math.max(r.to, w.x1); } else rows.push({ at: w.base - w.size * 0.25, from: w.x0, to: w.x1, of: [w] });
  }
  bars = [...bars, ...rows.filter((r) => r.of!.reduce((n, w) => n + w.text.length, 0) >= 2)];
  for (const b of [...bars].sort((p, q) => (p.to - p.from) - (q.to - q.from))) {
    spend(ws.length * 2);
    const on = ws.filter((w) => !w.upright && !b.of?.includes(w) && w.cx > b.from - 0.5 && w.cx < b.to + 0.5 && w.x0 > b.from - w.size * 0.5 && w.x1 < b.to + w.size * 0.5);
    /** what stands right at the stroke, with the raised and lowered signs that hang on it */
    const pile = (from: Word[], gap: (w: Word) => number) => {
      const got = from.filter((w) => gap(w) > -w.size * 0.45 && gap(w) < size * 0.55);
      if (!got.length) return got;
      for (let more = true; more;) {
        more = false; spend(got.length + from.length * 2);
        const t = Math.min(...got.map(top)), u = Math.max(...got.map(bot));
        const have = new Set(got);
        for (const w of from) if (!have.has(w) && Math.min(bot(w), u) - Math.max(top(w), t) > (bot(w) - top(w)) * 0.35) { got.push(w); more = true; }
      }
      return got;
    };
    const mid = (w: Word) => (top(w) + bot(w)) / 2;
    const under = pile(on.filter((w) => mid(w) > b.at), (w) => top(w) - b.at);
    if (!under.length) continue;
    const sign = ws.find((w) => /\u221a$/.test(w.text) && Math.abs(w.x1 - b.from) < size * 0.7 && bot(w) > b.at && top(w) < b.at + size), root = b.root || !!sign;
    const text = (g: Word[]) => cellLines(g, true).map((l) => l.text).join(' ');
    const over = root ? [] : pile(on.filter((w) => mid(w) < b.at), (w) => b.at - bot(w));
    if (!root && !over.length) continue;
    const all = [...over, ...under, ...(sign ? [sign] : [])], x0 = Math.min(...all.map((w) => w.x0)), x1 = Math.max(...all.map((w) => w.x1));
    let t: string;
    // the small figure in the crook of a root says which root it is; right behind other text it would be a power of that
    const edge = Math.min(b.from, sign?.x0 ?? b.from);
    const nth = root ? ws.find((w) => /^[2-9n]$/.test(w.text) && w.size < size * 0.8 && w.x1 <= edge + size * 0.5 && w.x1 > edge - size * 0.9 && w.base < under[0].base && bot(w) > b.at - size * 0.3 && !ws.some((v) => v !== w && /[\p{L}\d)\]]$/u.test(v.text) && Math.abs(v.base - under[0].base) < size && w.x0 - v.x1 > -size * 0.3 && w.x0 - v.x1 < size * 0.1)) : undefined;
    if (nth) all.push(nth);
    if (root) { const d = text(under), r = nth ? ({ 3: '\u221b', 4: '\u221c' } as Record<string, string>)[nth.text] ?? `${RAISED[nth.text] ?? nth.text}\u221a` : sign?.text ?? '\u221a'; t = `${r}${single(d) ? d : `(${d})`}`; } else {
      // the stroke of a fraction is as long as the longer of its two parts; a border between two rows is not
      if (x1 - x0 < (b.to - b.from) * 0.55) continue;
      const n = text(over), d = text(under);
      if (n.length > 120 || d.length > 120 || (/^[\d.,]+$/.test(n) && /^[\d.,]+$/.test(d) && (/[.,]/.test(n) && /[.,]/.test(d)))) continue;
      t = /^\d{1,3}$/.test(n) && /^\d{1,3}$/.test(d) ? `${n}\u2044${d}` : `${product(n) ? `(${n})` : n}/${single(d) ? d : `(${d})`}`;
    }
    const big = Math.max(...all.map((w) => w.size));
    ws = ws.filter((w) => !all.includes(w) && !b.of?.includes(w));
    ws.push({ cx: (x0 + x1) / 2, x0: root ? Math.min(x0, b.from) : Math.min(x0, b.from), x1: Math.max(x1, b.to), base: root ? under.reduce((a, w) => (w.size > a.size ? w : a)).base : b.at + big * 0.3, y: b.at, size: big, text: t, glue: false, top: Math.min(b.at, ...all.map(top)), bot: Math.max(...all.map(bot)) });
    folded = true;
  }
  return folded ? ws : words;
}

/** Words of one cell as text, line by line; `lines` keeps each line's baseline. In a formula raised signs are written as powers. */
function cellLines(words: Word[], formula = words.some((w) => w.top !== undefined || /[=\u221a\u222b]/.test(w.text))): { base: number; text: string }[] {
  const lines: Word[][] = [];
  // (integral signs and tall brackets are larger than the text they stand in)
  const text = formula ? words.filter((w) => /[\p{L}\d]/u.test(w.text)) : words, size = Math.max(...(text.length ? text : words).map((w) => w.size));
  // full-size words first: an index or exponent joins the line it hangs on
  for (const w of [...words].sort((a, b) => (b.size >= size * 0.8 ? 1 : 0) - (a.size >= size * 0.8 ? 1 : 0) || a.base - b.base)) {
    let best: Word[] | undefined, dist = Infinity;
    spend(lines.length);
    for (const l of lines) { const d = Math.abs(l[0].base - w.base); if (d < Math.max(l[0].size, w.size) * (formula && w.size < size * 0.8 ? 0.95 : 0.5) && d < dist) { best = l; dist = d; } }
    if (best) best.push(w); else lines.push([w]);
  }
  return lines.sort((a, b) => a[0].base - b[0].base).map((l) => {
    l.sort((a, b) => a.x0 - b.x0);
    let text = '';
    const built = words.some((w) => w.top !== undefined), main = l.find((w) => w.size >= size * 0.8 && /[\p{L}\d]/u.test(w.text)) ?? l[0];
    l.forEach((w, i) => {
      const p = l[i - 1], up = formula && !!p && w !== main && w.size < main.size * 0.8 && w.base < main.base - main.size * 0.2 && w.x0 >= p.x0 && /[\p{L}\d+\u2212\u2013]/u.test(w.text) && (/^[\d\u2212\u2013-]+$/.test(w.text) || (built && w.x0 - p.x1 < main.size * 0.2 && (w.top !== undefined || /^\p{L}{1,2}$/u.test(w.text)) && /(^|[^\p{L}])\p{L}{0,2}[\d)\]]*$/u.test(p.text))) && !(p.text.startsWith('\u222b') && l.length < 2);
      const own = up ? ([...w.text].every((c) => RAISED[c]) ? [...w.text].map((c) => RAISED[c]).join('') : /^[\p{L}\d]+$/u.test(w.text) ? `^${w.text}` : `^(${w.text})`) : w.text;
      // a decimal point set by itself belongs to the figures at its sides
      const point = !!p && w.x0 - p.x1 <= w.size * 0.45 && ((p.text === '.' && /^\d/.test(w.text) && /\d$/.test(l[i - 2]?.text ?? '')) || (w.text === '.' && /\d$/.test(p.text) && /^\d/.test(l[i + 1]?.text ?? '')));
      text += (p && !up && !point && !(w.glue && w.x0 - p.x1 <= w.size * 0.15) ? ' ' : '') + own;
    });
    if (formula) text = text.replace(/([([{]) +/g, '$1').replace(/ +([)\]}])/g, '$1');
    return { base: l[0].base, text };
  });
}

/** The lines of a cell as one text; figures standing over each other (a pair of limits) keep their lines. */
const joinLines = (l: string[]) => l.length > 1 && l.length <= 4 && l.every((t) => isFigure(t) && !/[,;(\/+=×]$/.test(t)) ? l.join('\n') : l.reduce((a, b) => (/\p{L}-$/u.test(a) && /^\p{Ll}/u.test(b) ? a.slice(0, -1) + b : a ? `${a} ${b}` : b), '');

/** The tables whose cells are drawn on the page. */
/** `above`: the edges of the columns of the last table of the page before; a grid with the same columns is that table going on. */
export function ruledTables(pt: PageText, why?: (reason: string, rect: Rect) => void, above?: number[]): RuledTable[] {
  if (!pt.rules?.length) return [];
  work = 0;
  const out: RuledTable[] = [];
  try { readRuled(pt, pt.rules, out, why, above); } catch (e) { if (!(e instanceof TooMuch) && !(e instanceof RangeError)) throw e; } // the tables read so far stay
  return out;
}

function readRuled(pt: PageText, rules: Rule[], out: RuledTable[], why?: (reason: string, rect: Rect) => void, above?: number[]) {
  const groups = components(rules), alone = components(rules, 0.3).filter((g) => g.length === 1).map((g) => g[0]);
  for (const group of groups) {
    if (group.length < 4) continue;
    spend(pt.items.length);
    const x0 = Math.min(...group.map((r) => r.x1)), x1 = Math.max(...group.map((r) => r.x2)), y0 = Math.min(...group.map((r) => r.y1)), y1 = Math.max(...group.map((r) => r.y2));
    const inside = pt.items.filter((i) => { const cx = i.x + i.width / 2, cy = i.y + i.height / 2; return i.str.trim() && cx >= x0 - 1 && cx <= x1 + 1 && cy >= y0 - 1 && cy <= y1 + 1; });
    if (x1 - x0 < 20 || y1 - y0 < 10 || !inside.length) continue;
    // the direction most of its text runs in
    const by = new Map<number, number>();
    for (const i of inside) by.set(quarter(i), (by.get(quarter(i)) ?? 0) + 1 + (/^[\d.,⁄…]+$/.test(i.str.trim()) ? 2 : 0));
    const angle = [...by].sort((a, b) => b[1] - a[1])[0][0];
    if (angle < 0) continue;
    const rect = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    const t = grid(group, inside, angle, turner(angle, pt.width, pt.height), (r) => why?.(r, rect), alone.filter((r) => r.x1 >= x0 && r.x2 <= x1 && r.y1 >= y0 && r.y2 <= y1), [], 0, undefined, above);
    if (t) out.push({ rect, angle, ...t });
  }
}

function grid(group: Rule[], items: TextItem[], angle: number, turn: (x: number, y: number) => [number, number], no: (reason: string) => void, alone: Rule[] = [], added: Rule[] = [], round = 0, pairs = new Set<string>(), above?: number[]): Pick<RuledTable, 'rows' | 'cols' | 'bands' | 'merges'> | undefined {
  const H: Seg[] = [], V: Seg[] = [];
  for (const r of group) {
    const [ax, ay] = turn(r.x1, r.y1), [bx, by] = turn(r.x2, r.y2);
    if (Math.abs(bx - ax) >= Math.abs(by - ay)) H.push({ at: (ay + by) / 2, from: Math.min(ax, bx), to: Math.max(ax, bx) });
    else V.push({ at: (ax + bx) / 2, from: Math.min(ay, by), to: Math.max(ay, by) });
  }
  const drawnH = [...H];
  for (const r of added) if (r.x1 === r.x2) V.push({ at: r.x1, from: r.y1, to: r.y2 }); else H.push({ at: r.y1, from: r.x1, to: r.x2 }); // in the turned page already
  if (!H.length || !V.length) return void no('rules in one direction only');
  const xs = clusters([...V.map((s) => s.at), Math.min(...H.map((s) => s.from)), Math.max(...H.map((s) => s.to))], 2);
  // the ends of vertical pieces are row borders where the pieces of several rules end together
  const ends = V.flatMap((s) => [s.from, s.to]);
  const ys = clusters([...H.map((s) => s.at), ...ends], 2);
  if (xs.length < 3 || ys.length < 3) return void no('one row or one column');
  if (xs.length > 80 || ys.length > 400) return void no('too many rules for a table');
  const near = (v: number[], x: number) => v.reduce((b, y, i) => (Math.abs(y - x) < Math.abs(v[b] - x) ? i : b), 0);
  const nc = xs.length - 1, nr = ys.length - 1;
  spend(H.length * ys.length + V.length * (xs.length + ys.length) + nr * nc * 20 + items.length * (xs.length + ys.length));
  // covered[k][i]: the stretch i of grid line k has a rule on it
  const cover = (segs: Seg[], lines: number[], cross: number[]) => {
    const len = lines.map(() => new Array<number>(cross.length - 1).fill(0));
    for (const s of segs) { const k = near(lines, s.at); for (let i = 0; i + 1 < cross.length; i++) len[k][i] += Math.max(0, Math.min(s.to, cross[i + 1]) - Math.max(s.from, cross[i])); }
    return len.map((l) => l.map((n, i) => n >= (cross[i + 1] - cross[i]) * 0.6));
  };
  const hc = cover(H, ys, xs), vc = cover(V, xs, ys), drawn = added.length ? cover(drawnH, ys, xs) : hc;
  const ruledAcross = drawn.map((l) => l.some(Boolean));
  // an entry longer than its cell is wide runs on over the border: all of it belongs to the cell it begins in
  const wide = items.filter((i) => /^\d{2,}$/.test(i.str.trim()) && i.fontSize > 0).map((i) => (i.length ?? (angle % 180 ? Math.max(i.width, i.height) : i.width)) / i.str.length / i.fontSize).sort((a, b) => a - b);
  const digit = wide.length >= 3 ? wide[wide.length >> 1] : 0; // of a digit, in ems
  const words = joinFractions(items.flatMap((i) => {
    const ws = wordsOf(i, turn, angle, digit), f = ws[0];
    if (!f || f.upright) return ws;
    const r = ys.findIndex((y, n) => n > 0 && f.y <= y) - 1, c = xs.findIndex((x, n) => n > 0 && f.x0 + f.size * 0.2 <= x) - 1;
    if (r < 0 || c < 0 || f.x0 - xs[c] > f.size || !vc[c][r]) return ws;
    const over = (w: Word) => xs.some((x, n) => n > c && vc[n][r] && x > w.x0 + w.size * 0.5 && x < w.x1 - w.size * 0.5);
    return ws.some(over) ? ws.map((w) => ({ ...w, cx: (xs[c] + xs[c + 1]) / 2, over: true })) : ws;
  }));
  // a row whose rules leave out the borders between its columns, though its figures stand one in each column
  for (let r = 0; r < nr; r++) for (let c = 0; c < nc;) {
    let e = c + 1;
    while (e < nc && !vc[e][r]) e++;
    if (e - c >= 2) {
      spend(words.length);
      const ws = words.filter((w) => !w.upright && w.y > ys[r] && w.y <= ys[r + 1] && w.cx > xs[c] && w.cx <= xs[e]);
      const lines = xs.slice(c + 1, e), used = new Set(ws.map((w) => lines.filter((x) => x < w.cx).length));
      if (used.size >= 2 && used.size >= (e - c) * 0.5 && ws.every((w) => isFigure(w.text) && !lines.some((x) => x > w.x0 + w.size * 0.2 && x < w.x1 - w.size * 0.2))) {
        for (let k = c + 1; k < e; k++) vc[k][r] = true;
        for (let k = c; k < e; k++) hc[r][k] = hc[r + 1][k] = true;
      }
    }
    c = e;
  }
  // joint[k][j]: on vertical line k a piece ends at row border j
  const joint = xs.map(() => new Set<number>());
  for (const s of V) { const k = near(xs, s.at); joint[k].add(near(ys, s.from)); joint[k].add(near(ys, s.to)); }
  // slots that no rule parts are one cell
  const id = Array.from({ length: nr * nc }, (_, i) => i);
  const root = (i: number): number => { while (id[i] !== i) i = id[i] = id[id[i]]; return i; };
  const merge = (a: number, b: number) => { const p = root(a), q = root(b); if (p !== q) id[Math.max(p, q)] = Math.min(p, q); };
  for (let r = 0; r < nr; r++) for (let c = 0; c + 1 < nc; c++) if (!vc[c + 1][r]) merge(r * nc + c, r * nc + c + 1);
  for (let r = 0; r + 1 < nr; r++) for (let c = 0; c < nc; c++) {
    if (hc[r + 1][c]) continue;
    // the rules at the two sides of the cell: a joint in both is a border drawn cell by cell
    let a = c, b = c + 1;
    while (a > 0 && !vc[a][r] && !vc[a][r + 1]) a--;
    while (b < nc && !vc[b][r] && !vc[b][r + 1]) b++;
    if (!ruledAcross[r + 1] && joint[a].has(r + 1) && joint[b].has(r + 1)) continue;
    merge(r * nc + c, (r + 1) * nc + c);
  }
  // text into cells
  // an upright heading that reaches over a border no rule is drawn on: the cell reaches over it too
  for (const w of words) if (w.upright) {
    const c = xs.findIndex((x, i) => i > 0 && w.cx <= x) - 1, half = (w.x1 - w.x0) / 2 - w.size * 0.3;
    if (c >= 0 && w.cx >= xs[0]) for (let r = 0; r + 1 < nr; r++) if (!hc[r + 1][c] && ys[r + 1] > w.y - half && ys[r + 1] < w.y + half) merge(r * nc + c, (r + 1) * nc + c);
  }
  const cells = new Map<number, Word[]>();
  let across = 0, placed = 0;
  spend(words.length * (xs.length * 2 + ys.length));
  for (const w of words) {
    const cx = w.cx;
    // (a run whose middle is in the table belongs to it whole: a word that reaches past the edge goes to the cell at the edge)
    let c = xs.findIndex((x, i) => i > 0 && cx <= x) - 1, r = ys.findIndex((y, i) => i > 0 && w.y <= y) - 1;
    if (c < 0) c = nc - 1; if (r < 0) r = nr - 1;
    placed++;
    if (!w.upright && !w.over && xs.some((x, k) => vc[k][r] && x > w.x0 + w.size * 0.5 && x < w.x1 - w.size * 0.5)) across++;
    const k = root(r * nc + c), l = cells.get(k);
    if (l) l.push(w); else cells.set(k, [w]);
  }
  if (!placed) return void no('no text');
  // the strokes of fractions and roots, cell by cell
  const strokes = new Map<number, Seg[]>();
  for (const [k, l] of cells) if (l.some((w) => /^[-\u2013\u2014]{2,}$/.test(w.text)) && l.some((w) => /[=\u222b]/.test(w.text))) strokes.set(k, []);
  spend(alone.length * 2);
  for (const s of alone) {
    const [ax, ay] = turn(s.x1, s.y1), [bx, by] = turn(s.x2, s.y2), x = (ax + bx) / 2, y = (ay + by) / 2;
    if (Math.abs(by - ay) > 0.3 || Math.abs(bx - ax) < 2) continue;
    const c = xs.findIndex((v, i) => i > 0 && x <= v) - 1, r = ys.findIndex((v, i) => i > 0 && y <= v) - 1;
    if (c < 0 || r < 0) continue;
    const k = root(r * nc + c), l = strokes.get(k), bar = { at: y, from: Math.min(ax, bx), to: Math.max(ax, bx), root: s.root };
    if (!l) strokes.set(k, [bar]); else if (l.length <= 60) l.push(bar);
  }
  for (const [k, bars] of strokes) { const l = cells.get(k); if (l && bars.length <= 60) cells.set(k, foldFormulas(l, bars)); }
  if (across > placed * 0.1) return void no('text lies across the rules: a drawing');
  // the cells of the grid that text could stand in
  const size = [...words].sort((a, b) => a.size - b.size)[words.length >> 1].size;
  const box = new Map<number, { r0: number; r1: number; c0: number; c1: number; n: number }>();
  for (let r = 0; r < nr; r++) for (let c = 0; c < nc; c++) {
    const k = root(r * nc + c), b = box.get(k);
    if (b) { b.r0 = Math.min(b.r0, r); b.r1 = Math.max(b.r1, r); b.c0 = Math.min(b.c0, c); b.c1 = Math.max(b.c1, c); b.n++; } else box.set(k, { r0: r, r1: r, c0: c, c1: c, n: 1 });
  }
  const real = [...box].filter(([, b]) => ys[b.r1 + 1] - ys[b.r0] >= size * 0.8 && xs[b.c1 + 1] - xs[b.c0] >= size * 0.6);
  // a cell is a rectangle; the open shapes of a drawing are not
  const odd = real.filter(([, b]) => b.n !== (b.r1 - b.r0 + 1) * (b.c1 - b.c0 + 1)).length;
  if (odd > real.length * 0.1) return void no('its spaces are no rectangles: a drawing');
  const full = real.filter(([k]) => cells.has(k)).length;
  // a table to be filled in: empty cells, but near its top a row in which every column has its heading
  const headed = () => nc >= 3 && nr >= 3 && [0, 1, 2].some((r) => r < nr - 1 && Array.from({ length: nc }, (_, c) => cells.has(root(r * nc + c))).filter(Boolean).length >= nc * 0.9 && new Set(Array.from({ length: nc }, (_, c) => root(r * nc + c))).size >= 3);
  const goesOn = !!above && nc >= 3 && full > 0 && above.length === xs.length && xs.every((x, k) => Math.abs(x - above[k]) < 2.5);
  if (!goesOn && (full < 3 || (full < real.length * 0.35 && !headed()))) return void no('most cells are empty: a drawing or graph paper');

  // Columns the rules leave together (a pair of limits under one heading): white space that the figures of
  // nearly every line of the column share, wider than a word space, parts them.
  const more: Rule[] = [], figures = (ws: Word[]) => ws.every((w) => isFigure(w.text));
  for (const span of new Set(real.map(([, b]) => `${b.c0} ${b.c1}`))) {
    const [c, d] = span.split(' ').map(Number);
    spend(real.length);
    const own = real.filter(([k, b]) => b.c0 === c && b.c1 === d && cells.has(k));
    const seen = own.flatMap(([k]) => {
      const l: Word[][] = [];
      for (const w of cells.get(k)!) { if (w.upright) continue; spend(l.length); const m = l.find((v) => Math.abs(v[0].base - w.base) < w.size * 0.5); if (m) m.push(w); else l.push([w]); }
      return l;
    }).filter((l) => l.some((w) => /\d/.test(w.text)));
    // (degrees, minutes and seconds are one figure)
    const lines = seen.filter(figures); // (a heading over the column may hold a figure too; whether it stands over both is seen below)
    if (lines.length < 2 || lines.length < seen.length * 0.6 || seen.some((l) => { const t = [...l].sort((a, b) => a.x0 - b.x0).map((w) => w.text).join(' '); return /[′″]|\d'|\d"/.test(t) || (/\d ?°/.test(t) && /\d ?° ?\d+(\.\d+)?( ?[^°\d ]|$| \d)/.test(t)); }) || (d > c && seen.length < 5)) continue;
    const cut = (a: number, b: number) => {
      const edges = [...new Set(lines.flat().flatMap((w) => [w.x0, w.x1]).filter((x) => x > a && x < b))].sort((p, q) => p - q);
      let best: [number, number] | undefined;
      // (a figure or two may stand in it, centred over both)
      const far = edges.length <= 160 ? edges.length : 2;
      for (let i = 0; i + 1 < edges.length; i++) for (let j = i + 1; j < Math.min(edges.length, i + far); j++) {
        const g0 = edges[i], g1 = edges[j];
        if (g1 - g0 < size * (lines.length < 3 ? 1.2 : 0.38) || (best && g1 - g0 <= best[1] - best[0])) continue;
        spend(lines.length * 3);
        const share = (f: (w: Word) => boolean) => lines.filter((ws) => ws.some(f)).length / lines.length;
        if (share((w) => w.x1 <= g0 + 0.01 && w.cx > a) >= 0.6 && share((w) => w.x0 >= g1 - 0.01 && w.cx < b) >= 0.6 && share((w) => w.x0 < g1 - 0.01 && w.x1 > g0 + 0.01) <= 0.15) best = [g0, g1];
      }
      if (!best) return;
      const x = (best[0] + best[1]) / 2;
      for (const [k, b2] of own) {
        const ws = cells.get(k)!, left = ws.filter((w) => w.cx < x), right = ws.filter((w) => w.cx >= x);
        // a heading over both stays whole: a word across the border, or words a word space apart
        if (ws.some((w) => w.upright || (w.x0 < x && w.x1 > x))) continue;
        if (!figures(ws) && (!left.length || !right.length || left.some((w) => right.some((v) => Math.abs(v.base - w.base) < w.size * 0.5 && v.x0 - w.x1 < w.size * 0.4)))) continue;
        more.push({ x1: x, x2: x, y1: ys[b2.r0], y2: ys[b2.r1 + 1] });
      }
      cut(a, best[0]); cut(best[1], b);
    };
    cut(xs[c], xs[d + 1]);
  }
  // Rows no rule parts: three or more entries of figures standing over each other in one cell are rows, each
  // of its own; two are rows when cells beside them have rows at the same heights (else they are a pair, a
  // figure and its limits). The cells beside them that hold one entry for all of them stay whole.
  const tall = real.filter(([k]) => cells.has(k) && !cells.get(k)![0].upright).map(([k, b]) => ({ k, b, lines: cellLines(cells.get(k)!.filter((w) => !w.upright)) }));
  const entry = (t: string) => t.length <= 14 && !/[,;(\/+=×–-]$/.test(t) && (isFigure(t) || /^\(?\p{L}{0,3}[\d.]+[^\s,]*$/u.test(t));
  const stacks = tall.filter((t) => t.lines.length >= 2 && t.lines.every((l) => entry(l.text)));
  const stacked = new Set(stacks);
  const level = (a: number, b: number) => Math.abs(a - b) < size * 0.35;
  // two lines beside rows of another column that stand at other heights (feed over speed, for the three grades
  // beside them) belong to the cell as a whole: a pair, there and in the other cells of the table that look so
  spend(tall.length * 4);
  const deep = (b: { r0: number; r1: number }) => `${ys[b.r0].toFixed(1)} ${ys[b.r1 + 1].toFixed(1)}`;
  if (!round) for (const t of stacks) {
    if (t.lines.length !== 2 || pairs.has(deep(t.b))) continue;
    spend(tall.length + stacks.length * 3);
    const y0 = ys[t.b.r0], y1 = ys[t.b.r1 + 1], band = tall.filter((o) => o.b.r0 === t.b.r0 && o.b.r1 === t.b.r1);
    if (band.filter((o) => stacked.has(o) && o.lines.length === 2 && o.lines.every((l, n) => level(l.base, t.lines[n].base))).length < 4) continue;
    if (stacks.some((o) => (o.b.r0 !== t.b.r0 || o.b.r1 !== t.b.r1 || o.lines.length >= 3) && o.lines.length >= 2 && (() => { const l = o.lines.filter((v) => v.base > y0 && v.base < y1 + size * 0.3); return l.length >= 1 && l.some((v) => !t.lines.some((m) => Math.abs(m.base - v.base) < size * 0.5)); })())) pairs.add(deep(t.b));
  }
  if (pairs.size) for (const t of stacks) if (t.lines.length === 2 && (spend(tall.length), tall.filter((o) => o.b.r0 === t.b.r0 && o.b.r1 === t.b.r1 && o.lines.length === 2 && stacked.has(o))).length >= 4) pairs.add(deep(t.b));
  const paired = (b: { r0: number; r1: number }) => pairs.has(deep(b));
  for (const t of stacks) {
    spend(tall.length * 2 + ys.length * t.lines.length);
    // one entry in each of the rows ruled beside it: those borders are its own too
    const cuts = t.lines.slice(1).map((l, i) => ys.filter((v, n) => n > t.b.r0 && n <= t.b.r1 && v > t.lines[i].base && v < l.base - size * 0.5 && ruledAcross[n]));
    // (each in the middle of its row: two lines close to the border between them are a pair set over both rows)
    const middle = () => { const at = [ys[t.b.r0], ...cuts.map((c) => c[0]), ys[t.b.r1 + 1]]; return t.lines.every((l, i) => Math.abs(l.base - size * 0.3 - (at[i] + at[i + 1]) / 2) < (at[i + 1] - at[i]) * 0.25); };
    if (cuts.every((c) => c.length === 1) && middle()) { for (const [at] of cuts) more.push({ x1: xs[t.b.c0], x2: xs[t.b.c1 + 1], y1: at, y2: at }); continue; }
    if (t.lines.length === 2 && paired(t.b)) continue;
    const beside = tall.filter((o) => o !== t && o.b.r0 <= t.b.r1 && o.b.r1 >= t.b.r0);
    const rowsBeside = (y0: number, y1: number) => {
      spend(beside.length * 4);
      const a = beside.filter((o) => o.lines.some((l) => level(l.base, y0))), b = beside.filter((o) => o.lines.some((l) => level(l.base, y1)));
      return a.some((o) => o.lines.length >= 3 && stacked.has(o) && b.includes(o)) || a.some((o) => b.some((p) => p !== o && p.b.c0 === o.b.c0 && !b.includes(o)));
    };
    // a band whose cells nearly all hold the same two lines is two rows
    const band = beside.filter((o) => o.b.r0 === t.b.r0 && o.b.r1 === t.b.r1), twins = band.filter((o) => o.lines.length === t.lines.length && stacked.has(o) && o.lines.every((l, n) => level(l.base, t.lines[n].base)));
    const all = t.lines.length >= 3 || (band.length >= 3 && twins.length >= band.length * 0.75);
    for (let i = 1; i < t.lines.length; i++) {
      const y0 = t.lines[i - 1].base, y1 = t.lines[i].base, y = (y0 + y1) / 2 - size * 0.3;
      if (!(all || rowsBeside(y0, y1)) || y <= ys[t.b.r0] + 2 || y >= ys[t.b.r1 + 1] - 2) continue;
      // a border already there beside it is the same one
      const at = ys.find((v, n) => n > t.b.r0 && n <= t.b.r1 && v > y0 && v < y1 - size * 0.6) ?? y;
      more.push({ x1: xs[t.b.c0], x2: xs[t.b.c1 + 1], y1: at, y2: at });
    }
  }
  // …and so are the lines of a cell of labels ("M4 × 0.7"), when columns beside it have an entry at each of its lines
  for (const t of tall) {
    if (t.lines.length < 3 || stacked.has(t) || t.lines.some((l) => l.text.length > 30 || /[,;(\/+=–-]$/.test(l.text))) continue;
    spend(stacks.length);
    const same = stacks.filter((o) => o.b.r0 === t.b.r0 && o.b.r1 === t.b.r1 && o.lines.length === t.lines.length && o.lines.every((l, n) => level(l.base, t.lines[n].base)));
    if (same.length < 2) continue;
    for (let i = 1; i < t.lines.length; i++) { const y = (t.lines[i - 1].base + t.lines[i].base) / 2 - size * 0.3; if (y > ys[t.b.r0] + 2 && y < ys[t.b.r1 + 1] - 2) more.push({ x1: xs[t.b.c0], x2: xs[t.b.c1 + 1], y1: y, y2: y }); }
  }
  // …and the entries of a column of labels, some of them of several lines, when the space between two entries is
  // wider than that between their lines and each has rows of its own in two columns beside it
  for (const t of tall) {
    if (t.lines.length < 2 || t.b.r0 === 0 || stacked.has(t) || !t.lines.some((l) => /\p{L}{3}/u.test(l.text))) continue;
    const y0 = t.lines[0].base, y1 = t.lines[t.lines.length - 1].base;
    spend(tall.length * 3);
    const cols = new Map<number, number[]>();
    for (const o of tall) if (o.b.c1 < t.b.c0 || o.b.c0 > t.b.c1) for (const l of o.lines) if (/\d/.test(l.text) && entry(l.text) && !(o.lines.length === 2 && paired(o.b)) && l.base > ys[t.b.r0] && l.base < ys[t.b.r1 + 1]) cols.set(o.b.c0, [...(cols.get(o.b.c0) ?? []), l.base]);
    const all = [...cols.values()].filter((c) => c.length >= 2), rowsAt = clusters(all.flat(), size * 0.45).filter((y) => all.filter((c) => c.some((v) => level(v, y))).length >= (pairs.size ? 1 : 2));
    if (rowsAt.length < 2) continue;
    spend(rowsAt.length * t.lines.length + all.length);
    const gaps = t.lines.slice(1).map((l, i) => l.base - t.lines[i].base), least = Math.min(...gaps);
    const each = (t.lines.length >= 3 || gaps[0] > size * 1.4) && t.lines.every((l) => rowsAt.some((y) => level(y, l.base)));
    const cutAt = gaps.map((g, i) => (each || g > least * 1.3 ? i + 1 : 0)).filter(Boolean);
    if (!cutAt.length || (!each && gaps.some((g, i) => !cutAt.includes(i + 1) && g > size * 1.45))) continue;
    const parts = [0, ...cutAt].map((from, n) => t.lines.slice(from, cutAt[n] ?? t.lines.length));
    const mids = parts.map((p) => [p[0].base, p[p.length - 1].base]);
    if (!mids.every(([a, b]) => rowsAt.some((y) => y > a - size * 0.4 && y < b + size * 0.4) || rowsAt.filter((y) => y > a - size * 2 && y < b + size * 2).length >= 2)) continue;
    for (let i = 1; i < mids.length; i++) {
      const y = (mids[i - 1][1] + mids[i][0]) / 2 - size * 0.3, at = ys.find((v, n) => n > t.b.r0 && n <= t.b.r1 && v > mids[i - 1][1] && v < mids[i][0] - size * 0.5);
      if (y > y0 - size && y < y1 + size) more.push({ x1: xs[t.b.c0], x2: xs[t.b.c1 + 1], y1: at ?? y, y2: at ?? y });
    }
  }
  if (more.length && round < 6) return grid(group, items, angle, turn, no, alone, [...added, ...more], round + 1, pairs, above); // the grid again, with those borders in it

  // rows; a stretch without row borders is cut where its columns share lines of text
  const byBand = Array.from({ length: nr }, () => [] as { c: number; lines: { base: number; text: string }[]; tall: boolean }[]);
  for (const [k, all] of cells) {
    const b = box.get(k)!, flat = all.filter((w) => !w.upright), ws = flat.length >= all.length / 2 ? flat : all.filter((w) => w.upright);
    if (ws !== all && ws.length < all.length) ws.push(...all.filter((w) => !ws.includes(w)).map((w) => ({ ...w, base: Math.max(...ws.map((v) => v.base)) + w.size * 2 })));
    // under its own first place: the corner of the box around an open shape may be the place of another cell
    byBand[Math.floor(k / nc)].push({ c: k % nc, lines: cellLines(ws), tall: b.r1 > b.r0 || !!ws[0].upright });
  }
  const rows: string[][] = [], bands: [number, number][] = [];
  const first = new Array<number>(nr).fill(-1), last = new Array<number>(nr).fill(-1); // the rows each band became
  byBand.forEach((cs, r) => {
    if (!cs.length) return;
    first[r] = rows.length;
    const flat = cs.filter((c) => !c.tall);
    const bases = clusters(flat.flatMap((c) => c.lines.map((l) => l.base)), size * 0.45);
    if (bases.length >= 2 && !(bases.length <= 4 && pairs.has(`${ys[r].toFixed(1)} ${ys[r + 1].toFixed(1)}`)) && ownRows(flat.map((c) => c.lines), bases.length)) {
      const start = rows.length;
      bases.forEach((b, i) => { rows.push(new Array(nc).fill('')); bands.push([i ? (bases[i - 1] + b) / 2 - size * 0.3 : ys[r], i + 1 < bases.length ? (b + bases[i + 1]) / 2 - size * 0.3 : ys[r + 1]]); });
      for (const c of cs) {
        if (c.tall) { rows[start][c.c] = joinLines(c.lines.map((l) => l.text)); continue; }
        for (const l of c.lines) { const row = rows[start + near(bases, l.base)]; row[c.c] = row[c.c] ? `${row[c.c]} ${l.text}` : l.text; }
      }
      last[r] = rows.length - 1;
      return;
    }
    last[r] = rows.length;
    const row = new Array<string>(nc).fill('');
    for (const c of cs) row[c.c] = joinLines(c.lines.map((l) => l.text));
    // the signs before the lines of a pair (f over s) keep their lines as the pairs do
    for (const c of cs) if (c.lines.length > 1 && c.lines.every((l) => l.text.length <= 3) && cs.filter((o) => row[o.c].split('\n').length === c.lines.length).length >= 3) row[c.c] = c.lines.map((l) => l.text).join('\n');
    rows.push(row); bands.push([ys[r], ys[r + 1]]);
  });
  const keep = Array.from({ length: nc }, (_, c) => c).filter((c) => rows.some((row) => row[c]));
  if (rows.length < 2 || keep.length < 2) return void no('one row or one column');
  if (rows.filter((row) => row.filter(Boolean).length >= 2).length < 2) return void no('fewer than two rows with several cells');
  const merges: [number, number, number, number][] = [];
  for (const [k, b] of box) {
    if (!cells.has(k) || b.n !== (b.r1 - b.r0 + 1) * (b.c1 - b.c0 + 1)) continue;
    const rs = first.slice(b.r0, b.r1 + 1).filter((v) => v >= 0), re = last.slice(b.r0, b.r1 + 1).filter((v) => v >= 0), c0 = keep.findIndex((c) => c >= b.c0), c1 = keep.filter((c) => c <= b.c1).length - 1;
    const r0 = Math.min(...rs), r1 = Math.max(...re);
    if (!rs.length || c0 < 0 || c1 < c0 || (r1 === r0 && c1 === c0) || (b.r1 === b.r0 && r1 > r0)) continue;
    let only = true; // its text alone stands in it
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) if ((r !== r0 || keep[c] !== b.c0) && rows[r][keep[c]]) only = false;
    if (only) merges.push([r0, c0, r1, c1]);
  }
  return { merges, rows: rows.map((row) => keep.map((c) => row[c])), cols: keep.map((c) => [xs[c], xs[c + 1]] as [number, number]), bands };
}

/** Are the lines of text of these neighbouring cells rows of their own, or the wrapped text of one row? */
function ownRows(cells: { base: number; text: string }[][], n: number): boolean {
  if (cells.length < 2) return false;
  // wrapped text fills each cell to a depth of its own; rows give nearly every cell a line on nearly every baseline
  const even = cells.filter((c) => c.length >= n * 0.6).length >= cells.length * 0.6;
  if (!even) return false;
  // words and figures in the same cells: headings over their formulas, not rows
  const headed = (c: { text: string }[]) => { const k = c.findIndex((l) => !/\p{L}{3}/u.test(l.text)), rest = k < 0 ? [] : c.slice(k); return k >= 2 && rest.length <= 2 && rest.every((l) => /\d/.test(l.text) && !/\p{L}{3}/u.test(l.text)); };
  if (cells.filter(headed).length >= cells.length * 0.4) return false;
  // …and each line is an entry by itself: a figure
  const lines = cells.flat(), figures = lines.filter((l) => l.text.length <= 60 && (/^[^\p{L}]*\d[^\p{L}]*\p{L}{0,3}$/u.test(l.text) || /^[…–—-]+$/.test(l.text))).length;
  return figures >= lines.length * (n >= 5 ? 0.3 : 0.5);
}
