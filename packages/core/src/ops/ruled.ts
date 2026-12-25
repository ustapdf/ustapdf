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
const TOUCH = 1.6; // rules this close (points) meet

interface Seg { at: number; from: number; to: number }
/** `cx`, `y`: where it stands; `x0`, `x1`, `base`: along and across its own line of text */
interface Word { cx: number; x0: number; x1: number; y: number; base: number; size: number; text: string; glue: boolean; /** runs across the direction of the table (a heading set upright) */ upright?: boolean; /** runs on over the border of its cell */ over?: boolean }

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
      const m = /^(.*\D)(\d{2,})$/.exec(up.str), den = parseInt(down ? down.str : slash.str.slice(1), 10);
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
    if (!apart && /^\d+/.test(under) && digits.length > 1 && up.fontSize > small * 1.15) {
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
function components(rules: Rule[]): Rule[][] {
  const parent = rules.map((_, i) => i);
  const root = (i: number): number => { while (parent[i] !== i) i = parent[i] = parent[parent[i]]; return i; };
  const order = rules.map((_, i) => i).sort((a, b) => rules[a].y1 - rules[b].y1);
  let live: number[] = [];
  for (const i of order) {
    const r = rules[i];
    live = live.filter((j) => rules[j].y2 >= r.y1 - TOUCH);
    for (const j of live) { const o = rules[j]; if (o.x1 <= r.x2 + TOUCH && o.x2 >= r.x1 - TOUCH) parent[root(i)] = root(j); }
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
    const nearest = (ok: (v: Word) => boolean, gap: (v: Word) => number) => words.filter((v) => beside(v) && ok(v) && gap(v) <= w.size * 0.35).sort((p, q) => gap(p) - gap(q))[0];
    const n = nearest((v) => /^\d+$/.test(v.text), (v) => Math.abs(v.x1 - w.x0));
    if (!n) continue;
    w.text = n.text + w.text; w.x0 = n.x0; w.glue = n.glue; gone.add(n);
    const d = /[\u2044/]$/.test(w.text) ? nearest((v) => /^\d/.test(v.text), (v) => Math.abs(v.x0 - w.x1)) : undefined;
    if (d) { w.text += d.text; w.x1 = d.x1; gone.add(d); }
    w.cx = (w.x0 + w.x1) / 2;
  }
  return words.filter((w) => !gone.has(w));
}

/** Words of one cell as text, line by line; `lines` keeps each line's baseline. */
function cellLines(words: Word[]): { base: number; text: string }[] {
  const lines: Word[][] = [];
  const size = Math.max(...words.map((w) => w.size));
  // full-size words first: an index or exponent joins the line it hangs on
  for (const w of [...words].sort((a, b) => (b.size >= size * 0.8 ? 1 : 0) - (a.size >= size * 0.8 ? 1 : 0) || a.base - b.base)) {
    let best: Word[] | undefined, dist = Infinity;
    for (const l of lines) { const d = Math.abs(l[0].base - w.base); if (d < Math.max(l[0].size, w.size) * 0.5 && d < dist) { best = l; dist = d; } }
    if (best) best.push(w); else lines.push([w]);
  }
  return lines.sort((a, b) => a[0].base - b[0].base).map((l) => {
    l.sort((a, b) => a.x0 - b.x0);
    let text = '';
    l.forEach((w, i) => { const p = l[i - 1]; text += (p && !(w.glue && w.x0 - p.x1 <= w.size * 0.15) ? ' ' : '') + w.text; });
    return { base: l[0].base, text };
  });
}

/** The lines of a cell as one text; figures standing over each other (a pair of limits) keep their lines. */
const joinLines = (l: string[]) => l.length > 1 && l.length <= 4 && l.every((t) => FIGURE.test(t) && !/[,;(\/+=×]$/.test(t)) ? l.join('\n') : l.reduce((a, b) => (/\p{L}-$/u.test(a) && /^\p{Ll}/u.test(b) ? a.slice(0, -1) + b : a ? `${a} ${b}` : b), '');

/** The tables whose cells are drawn on the page. */
export function ruledTables(pt: PageText, why?: (reason: string, rect: Rect) => void): RuledTable[] {
  if (!pt.rules?.length) return [];
  const out: RuledTable[] = [];
  for (const group of components(pt.rules)) {
    if (group.length < 4) continue;
    const x0 = Math.min(...group.map((r) => r.x1)), x1 = Math.max(...group.map((r) => r.x2)), y0 = Math.min(...group.map((r) => r.y1)), y1 = Math.max(...group.map((r) => r.y2));
    const inside = pt.items.filter((i) => { const cx = i.x + i.width / 2, cy = i.y + i.height / 2; return i.str.trim() && cx >= x0 - 1 && cx <= x1 + 1 && cy >= y0 - 1 && cy <= y1 + 1; });
    if (x1 - x0 < 20 || y1 - y0 < 10 || !inside.length) continue;
    // the direction most of its text runs in
    const by = new Map<number, number>();
    for (const i of inside) by.set(quarter(i), (by.get(quarter(i)) ?? 0) + 1 + (/^[\d.,⁄…]+$/.test(i.str.trim()) ? 2 : 0));
    const angle = [...by].sort((a, b) => b[1] - a[1])[0][0];
    if (angle < 0) continue;
    const rect = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    const t = grid(group, inside, angle, turner(angle, pt.width, pt.height), (r) => why?.(r, rect));
    if (t) out.push({ rect, angle, ...t });
  }
  return out;
}

function grid(group: Rule[], items: TextItem[], angle: number, turn: (x: number, y: number) => [number, number], no: (reason: string) => void, added: Rule[] = [], round = 0): Pick<RuledTable, 'rows' | 'cols' | 'bands' | 'merges'> | undefined {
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
      const ws = words.filter((w) => !w.upright && w.y > ys[r] && w.y <= ys[r + 1] && w.cx > xs[c] && w.cx <= xs[e]);
      const lines = xs.slice(c + 1, e), used = new Set(ws.map((w) => lines.filter((x) => x < w.cx).length));
      if (used.size >= 2 && used.size >= (e - c) * 0.5 && ws.every((w) => FIGURE.test(w.text) && !lines.some((x) => x > w.x0 + w.size * 0.2 && x < w.x1 - w.size * 0.2))) {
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
  for (const w of words) {
    const cx = w.cx;
    if (cx < xs[0] - 1 || cx > xs[nc] + 1 || w.y < ys[0] - 1 || w.y > ys[nr] + 1) continue;
    let c = xs.findIndex((x, i) => i > 0 && cx <= x) - 1, r = ys.findIndex((y, i) => i > 0 && w.y <= y) - 1;
    if (c < 0) c = nc - 1; if (r < 0) r = nr - 1;
    placed++;
    if (!w.upright && !w.over && xs.some((x, k) => vc[k][r] && x > w.x0 + w.size * 0.5 && x < w.x1 - w.size * 0.5)) across++;
    const k = root(r * nc + c), l = cells.get(k);
    if (l) l.push(w); else cells.set(k, [w]);
  }
  if (!placed) return void no('no text');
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
  if (full < 3 || full < real.length * 0.35) return void no('most cells are empty: a drawing or graph paper');

  // Columns the rules leave together (a pair of limits under one heading): white space that the figures of
  // nearly every line of the column share, wider than a word space, parts them.
  const more: Rule[] = [], figures = (ws: Word[]) => ws.every((w) => FIGURE.test(w.text));
  for (const span of new Set(real.map(([, b]) => `${b.c0} ${b.c1}`))) {
    const [c, d] = span.split(' ').map(Number);
    const own = real.filter(([k, b]) => b.c0 === c && b.c1 === d && cells.has(k));
    const seen = own.flatMap(([k]) => {
      const l: Word[][] = [];
      for (const w of cells.get(k)!) { if (w.upright) continue; const m = l.find((v) => Math.abs(v[0].base - w.base) < w.size * 0.5); if (m) m.push(w); else l.push([w]); }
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
  const entry = (t: string) => t.length <= 14 && !/[,;(\/+=×–-]$/.test(t) && (FIGURE.test(t) || /^\(?\p{L}{0,3}[\d.]+[^\s,]*$/u.test(t));
  const stacks = tall.filter((t) => t.lines.length >= 2 && t.lines.every((l) => entry(l.text)));
  const level = (a: number, b: number) => Math.abs(a - b) < size * 0.35;
  for (const t of stacks) {
    const beside = tall.filter((o) => o !== t && o.b.r0 <= t.b.r1 && o.b.r1 >= t.b.r0);
    const rowsBeside = (y0: number, y1: number) => {
      const a = beside.filter((o) => o.lines.some((l) => level(l.base, y0))), b = beside.filter((o) => o.lines.some((l) => level(l.base, y1)));
      return a.some((o) => o.lines.length >= 3 && stacks.includes(o) && b.includes(o)) || a.some((o) => b.some((p) => p !== o && p.b.c0 === o.b.c0 && !b.includes(o)));
    };
    // a band whose cells nearly all hold the same two lines is two rows
    const band = beside.filter((o) => o.b.r0 === t.b.r0 && o.b.r1 === t.b.r1), twins = band.filter((o) => o.lines.length === t.lines.length && stacks.includes(o) && o.lines.every((l, n) => level(l.base, t.lines[n].base)));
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
    if (t.lines.length < 3 || stacks.includes(t) || t.lines.some((l) => l.text.length > 30 || /[,;(\/+=–-]$/.test(l.text))) continue;
    const same = stacks.filter((o) => o.b.r0 === t.b.r0 && o.b.r1 === t.b.r1 && o.lines.length === t.lines.length && o.lines.every((l, n) => level(l.base, t.lines[n].base)));
    if (same.length < 2) continue;
    for (let i = 1; i < t.lines.length; i++) { const y = (t.lines[i - 1].base + t.lines[i].base) / 2 - size * 0.3; if (y > ys[t.b.r0] + 2 && y < ys[t.b.r1 + 1] - 2) more.push({ x1: xs[t.b.c0], x2: xs[t.b.c1 + 1], y1: y, y2: y }); }
  }
  if (more.length && round < 6) return grid(group, items, angle, turn, no, [...added, ...more], round + 1); // the grid again, with those borders in it

  // rows; a stretch without row borders is cut where its columns share lines of text
  const byBand = Array.from({ length: nr }, () => [] as { c: number; lines: { base: number; text: string }[]; tall: boolean }[]);
  for (const [k, all] of cells) {
    const b = box.get(k)!, flat = all.filter((w) => !w.upright), ws = flat.length >= all.length / 2 ? flat : all.filter((w) => w.upright);
    if (ws !== all && ws.length < all.length) ws.push(...all.filter((w) => !ws.includes(w)).map((w) => ({ ...w, base: Math.max(...ws.map((v) => v.base)) + w.size * 2 })));
    byBand[b.r0].push({ c: b.c0, lines: cellLines(ws), tall: b.r1 > b.r0 || !!ws[0].upright });
  }
  const rows: string[][] = [], bands: [number, number][] = [];
  const first = new Array<number>(nr).fill(-1), last = new Array<number>(nr).fill(-1); // the rows each band became
  byBand.forEach((cs, r) => {
    if (!cs.length) return;
    first[r] = rows.length;
    const flat = cs.filter((c) => !c.tall);
    const bases = clusters(flat.flatMap((c) => c.lines.map((l) => l.base)), size * 0.45);
    if (bases.length >= 2 && ownRows(flat.map((c) => c.lines), bases.length)) {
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
  // …and each line is an entry by itself: a figure
  const lines = cells.flat(), figures = lines.filter((l) => /^[^\p{L}]*\d[^\p{L}]*\p{L}{0,3}$/u.test(l.text) || /^[…–—-]+$/.test(l.text)).length;
  return figures >= lines.length * (n >= 5 ? 0.3 : 0.5);
}
