/*
 * Reading structure from positioned text: lines, paragraphs, headings and tables.
 * Used for table extraction and for PDF → Word / Excel / Markdown / HTML.
 */
import type { Engine, PageText, Rect, Rule, TextItem } from '../engine.js';
import { parsePages, PdfToolError } from '../util.js';
import { esc, zip } from './binary.js';
import { levelHanging } from './formula.js';
import { levelFractions, ruledTables, type RuledTable } from './ruled.js';

export interface Line { y: number; height: number; fontSize: number; items: TextItem[]; x0: number; x1: number; text: string; bold: boolean; italic: boolean; /** part of the page it belongs to, in reading order: a column, or a stretch of full-width text */ region: number }
export interface Segment { x0: number; x1: number; text: string; /** the runs it is made of */ items?: TextItem[] }
export interface Table { page: number; rect: Rect; rows: string[][]; columns: number; /** cells over several rows or columns: first row, first column, last row, last column */ merges?: [number, number, number, number][]; /** what the page calls the table: the line that stands over it */ title?: string; /** …or a line across its columns among its first rows, when the line over it turns out to be a running head */ titleRow?: string; lineIndexes: number[]; /** its text runs sideways: degrees clockwise */ turned?: number; /** x-intervals of the columns */ cols?: [number, number][]; /** top and bottom of each row, when lines are drawn between them */ bands?: [number, number][]; /** row index of each entry of lineIndexes */ rowOfLine?: number[] }
export type DocBlock =
  | { type: 'heading'; level: number; text: string; page: number }
  | { type: 'paragraph'; text: string; page: number; bold?: boolean; italic?: boolean; list?: boolean }
  | { type: 'table'; rows: string[][]; page: number }
  | { type: 'pagebreak'; page: number };

// (CMBX, CMSSBX: the bold faces of Computer Modern, the type of most scientific articles)
const BOLD = /bold|black|heavy|semibold|demibold|-bd\b|,bold|cmbx|cmssbx|-demi\b|ultra/i;
const ITALIC = /italic|oblique|-it\b|,italic/i;

const baseOf = (i: TextItem) => i.baseline ?? i.y + i.height;

/** One visual line from the runs on it. */
function lineOf(ln: TextItem[]): Line {
  ln.sort((a, b) => a.x - b.x);
  const fontSize = median(ln.map((i) => i.fontSize));
  let text = '';
  ln.forEach((it, k) => {
    const prev = ln[k - 1];
    if (prev) {
      const gap = it.x - (prev.x + prev.width);
      if (gap > it.fontSize * 0.15 && !text.endsWith(' ') && !it.str.startsWith(' ')) text += gap > it.fontSize * 1.5 ? '\t' : ' ';
    }
    text += it.str;
  });
  // the type of the words: a bullet or a sign set in a symbol font does not make a bold line less bold
  const worded = ln.filter((i) => /[\p{L}\p{N}]/u.test(i.str));
  const fonts = (worded.length ? worded : ln).map((i) => i.fontName ?? '');
  return {
    y: Math.min(...ln.map((i) => i.y)), height: Math.max(...ln.map((i) => i.y + i.height)) - Math.min(...ln.map((i) => i.y)), fontSize,
    items: ln, x0: ln[0].x, x1: Math.max(...ln.map((i) => i.x + i.width)), text: text.replace(/ +/g, ' ').trim(),
    bold: fonts.length > 0 && fonts.every((f) => BOLD.test(f)), italic: fonts.length > 0 && fonts.every((f) => ITALIC.test(f)), region: 0,
  };
}

/** Runs grouped by their baseline, top to bottom. */
function groupLines(items: TextItem[]): Line[] {
  const sorted = [...items].sort((a, b) => baseOf(a) - baseOf(b));
  const lines: TextItem[][] = [];
  for (const it of sorted) {
    const l = lines.find((ln) => Math.abs(baseOf(ln[0]) - baseOf(it)) < Math.min(ln[0].height, it.height) * 0.45);
    if (l) l.push(it); else lines.push([it]);
  }
  return raised(lines).sort((a, b) => a.y - b.y);
}

/**
 * Powers, indices and the marks of notes stand over or under the line they belong to, on a baseline of their
 * own. Read as lines they would look like rows of a table; here they go back into their line. The line keeps
 * its height and size: they are those of its words.
 */
function raised(groups: TextItem[][]): Line[] {
  const n = groups.reduce((k, g) => k + g.length, 0);
  if (n > 30000 || groups.length < 2) return groups.map(lineOf);
  const sorted = groups.map((g) => [...g].sort((a, b) => a.x - b.x)), base = groups.map((g) => baseOf(g[0]));
  const extra = new Map<number, TextItem[]>(), gone = new Set<TextItem>();
  /** the last run of a line that begins before x */
  const before = (l: TextItem[], x: number) => { let a = 0, b = l.length; while (a < b) { const m = (a + b) >> 1; if (l[m].x < x) a = m + 1; else b = m; } return a - 1; };
  for (let k = 0; k < sorted.length; k++) {
    const l = sorted[k];
    for (let i = 0; i < l.length;) {
      let e = i + 1, chars = l[i].str.trim().length;
      while (e < l.length && l[e].x - (l[e - 1].x + l[e - 1].width) < l[e].fontSize * 0.45 && Math.abs(l[e].fontSize - l[i].fontSize) < l[i].fontSize * 0.25) { chars += l[e].str.trim().length; e++; }
      const part = l.slice(i, e), size = part[0].fontSize, x0 = part[0].x, x1 = part[part.length - 1].x + part[part.length - 1].width;
      i = e;
      if (chars > 24 || part.some((q) => q.angle)) continue;
      let best: { at: number; off: number } | undefined;
      for (const step of [-1, 1]) for (let o = k + step; o >= 0 && o < sorted.length && Math.abs(o - k) < 40 && Math.abs(base[o] - base[k]) < size * 2.2; o += step) {
        const at = before(sorted[o], x0 + size * 0.2), rise = base[o] - base[k];
        const next = sorted[o][at + 1];
        const fits = (q?: TextItem) => !!q && !q.angle && !gone.has(q) && size < q.fontSize * 0.84 && size > q.fontSize * 0.42 && q.str.trim() !== '';
        let ok = false, b = at;
        // (a power stands over the index of the same sign)
        while (b > 0 && at - b < 4 && !fits(sorted[o][b]) && x0 - (sorted[o][b].x + sorted[o][b].width) < size * 0.5) b--;
        const left = sorted[o][b];
        if (fits(left)) {
          const s = left.fontSize, gap = x0 - (left.x + left.width), within = gap > -Math.max(s * 0.3, left.width * 0.02 + 1) && gap < s * 0.3;
          ok = within && rise > -s * 0.5 && rise < s * 0.75;
          // what is written under "max", "lim" or a sign of sum
          if (!ok && rise < -s * 0.45 && rise > -s * 1.15 && /(lim|sup|inf|max|min|[\u2211\u220f\u222b])\s*$/i.test(left.str) && gap < s * 0.3) ok = true;
        }
        if (!ok && fits(next)) { const s = next.fontSize, gap = next.x - x1; ok = gap > -s * 0.1 && gap < s * 0.3 && rise > s * 0.18 && rise < s * 0.75 && chars <= 4; }
        if (!ok && fits(next) && /^\s*(lim|sup|inf|max|min|[\u2211\u220f\u222b])\s*$/i.test(next.str)) { const s = next.fontSize; ok = rise < -s * 0.45 && rise > -s * 1.15 && x0 > next.x - s && x1 < next.x + next.width + s; }
        if (ok && (!best || Math.abs(rise) < best.off)) best = { at: o, off: Math.abs(rise) };
      }
      if (!best) continue;
      for (const q of part) gone.add(q);
      const x = extra.get(best.at); if (x) x.push(...part); else extra.set(best.at, [...part]);
    }
  }
  if (!gone.size) return groups.map(lineOf);
  const out: Line[] = [];
  groups.forEach((g, k) => {
    const own = g.filter((q) => !gone.has(q)), more = extra.get(k);
    // (a line that lost all its runs takes what was given to it along)
    if (!own.length) { if (more) out.push(lineOf(more)); return; }
    const line = lineOf(own);
    if (!more) { out.push(line); return; }
    const all = lineOf([...own, ...more]);
    out.push({ ...all, y: line.y, height: line.height, fontSize: line.fontSize, bold: line.bold, italic: line.italic });
  });
  return out;
}

/**
 * Split lines into the parts of the page that are read one after the other. Text set in columns has
 * a gutter: white space at the same place in line after line, with text on both sides. Lines above
 * and below that run across the gutter (a title, a closing paragraph) are parts of their own, and each
 * column is looked at again for columns inside it.
 */
function regionsOf(lines: Line[], depth = 0, /** a gutter hardly wider than the space between words: only where there is much text on both sides of it */ close = false): Line[][] {
  if (lines.length < 4 || depth > 3) return lines.length ? [lines] : [];
  // (what looks like the mark of a list may be the number of a formula at the end of a column: both readings may keep to the gutter)
  const segs = lines.map((l) => segmentsOf(l)), bare = lines.map((l, k) => { const s = segmentsOf(l, false); return s.length === segs[k].length ? undefined : s; });
  const size = median(lines.map((l) => l.fontSize)) || 10;
  const minW = size * (close ? 0.86 : 1.2), least = close ? 10 : 4;
  let best: { from: number; to: number; g: [number, number]; both: number } | undefined;
  const seen = new Set<string>(); // the same run and gutter is reached from every line of it
  for (let k = 0; k < lines.length; k++) {
    for (let n = 0; n + 1 < segs[k].length; n++) {
      let g: [number, number] = [segs[k][n].x1, segs[k][n + 1].x0];
      if (g[1] - g[0] < minW) continue;
      // the white space a line leaves inside the gutter: between two of its pieces, or beside all of them
      // (a line of one column only, whose paragraph ends or begins at another height than the neighbour's)
      const fits = (at: number): boolean => keeps(segs[at]) || (!!bare[at] && keeps(bare[at]!));
      const keeps = (sj: Segment[]): boolean => {
        let hit: [number, number] | undefined;
        for (let m = -1; m < sj.length; m++) {
          const a = Math.max(g[0], m < 0 ? -Infinity : sj[m].x1), b = Math.min(g[1], m + 1 < sj.length ? sj[m + 1].x0 : Infinity);
          if (b - a >= minW && (!hit || b - a > hit[1] - hit[0])) hit = [a, b];
        }
        if (!hit) return false; // a line across the gutter: the columns end here
        g = hit;
        return true;
      };
      // downwards, then upwards: a column may begin above the first line that has text on both sides
      let j = k + 1, i = k;
      while (j < lines.length && fits(j)) j++;
      while (i > 0 && fits(i - 1)) i--;
      if (seen.has(`${i} ${j} ${Math.round(g[0])} ${Math.round(g[1])}`)) continue;
      seen.add(`${i} ${j} ${Math.round(g[0])} ${Math.round(g[1])}`);
      // What stands next to the gutter: in set text a line of its column, in a table one cell. The column on
      // each side reaches to the next white space that all these lines share (a gap inside one line, as
      // justified text has after a full stop, is not shared by the others and ends nothing).
      const run = segs.slice(i, j);
      const spans = run.flat().map((x) => [x.x0, x.x1] as [number, number]).sort((p, q) => p[0] - q[0]);
      let from = -Infinity, to = Infinity, reach = -Infinity;
      for (const [x0, x1] of spans) {
        if (reach > -Infinity && x0 - reach >= minW) { if (x0 <= g[0] + 1) from = x0; else if (reach >= g[1] - 1 && to === Infinity) to = reach; }
        reach = Math.max(reach, x1);
      }
      const widths: number[] = [];
      const sides: [number[], number[]] = [[], []];
      let shared = 0; // lines with writing on both sides of the gutter, on one baseline
      const tops: [number[], number[]] = [[], []]; // where the writing of each side stands, piece by piece
      for (const sj of run) {
        const left = sj.filter((x) => x.x1 <= g[0] + 1 && x.x0 >= from - 1), right = sj.filter((x) => x.x0 >= g[1] - 1 && x.x1 <= to + 1);
        for (const x of left) for (const it of x.items ?? []) tops[0].push(it.y + it.height);
        for (const x of right) for (const it of x.items ?? []) tops[1].push(it.y + it.height);
        if (left.length) { sides[0].push(left.map((x) => x.text).join(' ').length); widths.push(left[left.length - 1].x1 - left[0].x0); }
        if (right.length) sides[1].push(right.map((x) => x.text).join(' ').length);
        if (left.length && right.length) shared++;
      }
      // Several lines on each side. The rows of a table are its lines: what stands left and right shares a
      // baseline. Two columns set with different line spacing (a side note, a quotation in larger type beside
      // the text) seldom do, and then they cannot be a table. Where the baselines are shared, the columns are
      // running text when their lines are long enough to be sentences, not cells, and the left column is
      // filled: its lines end near the same place, as set text does (table cells end anywhere).
      const filled = widths.length > 0 && median(widths) >= Math.max(...widths) * 0.8;
      // …or the two sides are set with different line spacing: where lines happen to meet, the distance from one
      // line of a side to its next still tells (rows of a table are the same rows on both sides)
      // (set text keeps one spacing line after line; a column of cells, some of them of two lines, does not, and says nothing)
      const pitch = (v: number[]) => {
        const u = [...new Set(v.map((q) => Math.round(q * 2) / 2))].sort((a, b) => a - b);
        const d = u.slice(1).map((q, n) => q - u[n]).filter((q) => q > size * 0.6);
        const m = median(d);
        return d.length >= 6 && d.filter((q) => Math.abs(q - m) <= m * 0.08).length >= d.length * 0.7 ? m : 0;
      };
      const pl = pitch(tops[0]), pr = pitch(tops[1]);
      const apart = shared < Math.min(sides[0].length, sides[1].length) / 2 || (pl > 0 && pr > 0 && Math.abs(pl - pr) > Math.max(pl, pr) * 0.12);
      const count = sides[0].length + sides[1].length;
      if (sides[0].length >= least && sides[1].length >= least && ((apart && !close) || (filled && median(sides[0]) >= (close ? 30 : 20) && median(sides[1]) >= (close ? 30 : 20))) && (!best || count > best.both)) best = { from: i, to: j, g, both: count };
    }
  }
  if (!best) return close || lines.length < 10 ? [lines] : regionsOf(lines, depth, true);
  // The columns end before notes at the foot of the page: lines in smaller type under both columns. A short
  // note does not reach across the gutter and looks like more of the left column, but the column's text is
  // set in the columns' type, and the right column has ended above it.
  {
    const run = lines.slice(best.from, best.to);
    const body = median(run.map((l) => l.fontSize));
    const rightEnd = Math.max(...run.filter((l) => l.x1 > best!.g[1]).map((l) => l.y + l.height));
    let t = best.to;
    while (t - 1 > best.from + 4 && lines[t - 1].x1 <= best.g[0] + 1 && lines[t - 1].fontSize < body * 0.9 && lines[t - 1].y > rightEnd) t--;
    best.to = t;
  }
  const mid = (best.g[0] + best.g[1]) / 2;
  const inRun = lines.slice(best.from, best.to).flatMap((l) => l.items);
  return [
    ...regionsOf(lines.slice(0, best.from), depth + 1),
    ...regionsOf(groupLines(inRun.filter((i) => i.x + i.width / 2 < mid)), depth + 1),
    ...regionsOf(groupLines(inRun.filter((i) => i.x + i.width / 2 >= mid)), depth + 1),
    ...regionsOf(lines.slice(best.to), depth + 1),
  ];
}

/** Text drawn twice in one place (to make it look bold, or by oversight) reads once. */
function once(items: TextItem[]): TextItem[] {
  // looked up by place, so that a page of one word a hundred thousand times takes no longer than any other
  const seen = new Map<string, Map<string, TextItem[]>>();
  return items.filter((i) => {
    if (i.str.trim().length < 2) return true;
    const near = i.fontSize * 0.15, step = 2 ** Math.ceil(Math.log2(Math.max(1, near + 0.02))), cx = Math.floor(i.x / step), cy = Math.floor(i.y / step);
    let at = seen.get(i.str);
    if (!at) seen.set(i.str, at = new Map());
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) if (at.get(`${step} ${cx + dx} ${cy + dy}`)?.some((o) => Math.abs(o.x - i.x) < near && Math.abs(o.y - i.y) < near && Math.abs(o.fontSize - i.fontSize) < 0.1 && (o.angle ?? 0) === (i.angle ?? 0))) return false;
    const k = `${step} ${cx} ${cy}`, l = at.get(k);
    if (!l) at.set(k, [i]); else if (l.length < 64) l.push(i);
    return true;
  });
}

/**
 * Group text runs into visual lines, in reading order: the parts of the page one after the other
 * (see regionsOf), and inside a part top to bottom, left to right.
 */
export function buildLines(pt: PageText): Line[] {
  // A space written as a run of its own says that two words are apart, however little room the producer
  // then left between them (a space glyph a hair wide, the next word kerned back against it). The blank
  // run itself is no text and is dropped; the run that follows it on the same line begins with the space.
  const spaced = new Set<TextItem>();
  const all = levelHanging(levelFractions(once(pt.items)));
  all.forEach((i, n) => {
    const next = all[n + 1];
    if (!i.str.trim() && i.str && next?.str.trim() && Math.abs(baseOf(next) - baseOf(i)) < Math.max(1, i.height * 0.3) && next.x >= i.x - 0.5 && next.x - (i.x + i.width) < i.fontSize * 0.85) spaced.add(next);
  });
  const items = all.filter((i) => i.str.trim() && i.width > 0 && i.height > 0 && i.height < pt.height / 2).map((i) => (spaced.has(i) && !i.str.startsWith(' ') ? { ...i, str: ` ${i.str}` } : i)).map((i) => {
    // A font with an odd matrix (some generated Type3 fonts) reports a size many times that of the text it
    // draws. The run itself shows it: its letters are far narrower than letters of that size can be. Then
    // the size is taken from the width of its letters. (A real title is as wide as it is tall.)
    const letters = [...i.str.replace(/\s/g, '')].length;
    const fromWidth = letters >= 3 ? (i.width / [...i.str].length) / 0.5 : i.height;
    if (i.height <= fromWidth * 3) return i;
    return { ...i, y: baseOf(i) - fromWidth * 0.8, height: fromWidth, fontSize: Math.min(i.fontSize, fromWidth) };
  });
  const fold = foldOf(pt, items);
  const regions = fold ? [items.filter((i) => i.x + i.width / 2 < fold), items.filter((i) => i.x + i.width / 2 >= fold)].flatMap((side) => regionsOf(groupLines(side))) : regionsOf(groupLines(items));
  regions.forEach((r, k) => { for (const l of r) l.region = k; });
  return regions.flat();
}

/** Where two pages printed side by side on one sheet meet: white from top to bottom in the middle of a wide page, with running text on both sides. */
function foldOf(pt: PageText, items: TextItem[]): number | undefined {
  if (pt.width < pt.height * 1.2 || items.length < 40) return undefined;
  const mid = pt.width / 2, near = pt.width * 0.03;
  // (a word at the outer edge of the sheet, or one turned on its side, says nothing)
  const own = items.filter((i) => !i.angle);
  let a = 0, b = pt.width;
  for (const i of own) { if (i.x < mid + near && i.x + i.width > mid - near) return undefined; if (i.x + i.width <= mid) a = Math.max(a, i.x + i.width); else b = Math.min(b, i.x); }
  if (b - a < pt.width * 0.07 || Math.abs((a + b) / 2 - mid) > pt.width * 0.06) return undefined;
  // sentences on both sides: the columns of a wide table have none
  const said = (l: Line) => l.text.split(/\s+/).filter((w) => /\p{L}{2}/u.test(w)).length >= 7;
  const count = (side: TextItem[]) => groupLines(side).filter(said).length;
  return count(own.filter((i) => i.x < mid)) >= 3 && count(own.filter((i) => i.x >= mid)) >= 3 ? (a + b) / 2 : undefined;
}

function median(a: number[]): number {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
}

/** Split a line where the horizontal gap is wider than normal word spacing. */
export function segmentsOf(line: Line, marks = true): Segment[] {
  const segs: Segment[] = [];
  for (const it of line.items) {
    const last = segs[segs.length - 1];
    const gap = last ? it.x - last.x1 : Infinity;
    if (last && gap <= Math.max(5, it.fontSize * 0.85)) {
      last.text += (gap > it.fontSize * 0.15 && !last.text.endsWith(' ') && !it.str.startsWith(' ') ? ' ' : '') + it.str;
      last.x1 = Math.max(last.x1, it.x + it.width);
      last.items!.push(it);
    } else {
      segs.push({ x0: it.x, x1: it.x + it.width, text: it.str, items: [it] });
    }
  }
  for (const s of segs) s.text = s.text.replace(/\s+/g, ' ').trim();
  // a list marker drawn apart from its text is not a column
  for (let i = marks ? segs.length - 2 : -1; i >= 0; i--) {
    if (/^([•▪◦●○■□\-–*]|\d{1,3}[.)]|[a-z][.)]|\[\d{1,5}\]|\(\d{1,3}\)|\([a-z]{1,3}\))$/.test(segs[i].text)) {
      segs[i] = { x0: segs[i].x0, x1: segs[i + 1].x1, text: `${segs[i].text} ${segs[i + 1].text}`, items: [...(segs[i].items ?? []), ...(segs[i + 1].items ?? [])] };
      segs.splice(i + 1, 1);
    }
  }
  return segs.filter((s) => s.text);
}

/** The mark of a table that goes on from the page before. */
const GOES_ON = /[([](continued|cont\.?|cont'd|devam[ıi]?|fortsetzung|suite|continuación|continuação|continua|продолжение)[)\]]/i;
/** How the name of a numbered table begins. */
const START = /^(table|tablo|tabelle|tableau|tabla|tabela|tabella|таблица)\s*[\dA-Z]/i;

/**
 * A table's name: the line set right over it, when that line stands by itself (the last line of a paragraph is
 * set like the lines before it and follows them closely), or a line across its columns among its first rows.
 */
function nameTable(t: Table, over: Line[], top: { y: number; fontSize: number; region?: number }) {
  t.titleRow = t.rows.slice(0, 2).find((r) => r.filter(Boolean).length === 1 && r.find(Boolean)!.length <= 150)?.find(Boolean);
  // (letters of a drawing are no name, and a note under the table before is none of this one)
  const named = (s?: string) => (s && /\p{L}{3}|[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u.test(s) && !/^\p{Ll} \p{Lu}/u.test(s) ? s : undefined);
  t.titleRow = named(t.titleRow);
  const above = over[0];
  if (!above || !named(above.text) || !((top.region === undefined || above.region === top.region) && segmentsOf(above).length === 1 && above.text.length <= 150 && top.y - (above.y + above.height) <= Math.max(above.fontSize, top.fontSize) * 2.2)) return;
  const close = (a: Line, b: Line) => a.region === b.region && b.y - (a.y + a.height) < b.fontSize * 0.6 && b.y > a.y && Math.abs(a.fontSize - b.fontSize) < 0.5;
  // a name of two or three lines: centred under each other, or begun with the word for a table and its number
  const name = [above], mid = (l: Line) => (l.x0 + l.x1) / 2;
  while (name.length < 4 && !START.test(name[0].text)) {
    const up = over[name.length];
    if (!up || !close(up, name[0]) || segmentsOf(up).length !== 1) break;
    if (!START.test(up.text) && !(Math.abs(mid(up) - mid(name[0])) < 1.5 && Math.abs(up.x0 - name[0].x0) > 3)) break;
    name.unshift(up);
  }
  const text = name.map((l) => l.text).join(' ');
  if (name.length > 1 && text.length <= 250 && (START.test(name[0].text) || !over[name.length] || !close(over[name.length], name[0]))) { t.title = text; return; }
  const before = over[1], flows = !!before && close(before, above) && before.bold === above.bold && before.italic === above.italic;
  if (!flows || START.test(above.text)) t.title = above.text;
}

const within = (i: Rect, r: Rect) => { const x = i.x + i.width / 2, y = i.y + i.height / 2; return x >= r.x - 1 && x <= r.x + r.width + 1 && y >= r.y - 1 && y <= r.y + r.height + 1; };

/** The lines of a page read sideways, once for all the tables on it. */
const sideways = new WeakMap<PageText, Map<number, Line[]>>();
function turnedLines(pt: PageText, q: number): Line[] {
  const m = sideways.get(pt) ?? new Map<number, Line[]>();
  sideways.set(pt, m);
  if (!m.has(q)) m.set(q, buildLines(turnedPage(pt, q)));
  return m.get(q)!;
}

/** A ruled table among the lines of its page. */
function fromRules(pt: PageText, t: RuledTable, lines: Line[], keepLines = false): Table {
  const idx: number[] = [], rowOfLine: number[] = [];
  lines.forEach((l, k) => {
    const inn = l.items.filter((i) => within(i, t.rect));
    if (inn.length * 2 <= l.items.length) return;
    const y = l.y + l.height / 2, r = t.bands.findIndex(([, b]) => y <= b);
    idx.push(k); rowOfLine.push(r < 0 ? t.rows.length - 1 : r);
  });
  const out: Table = { page: pt.page, rect: { x: r1(t.rect.x), y: r1(t.rect.y), width: r1(t.rect.width), height: r1(t.rect.height) }, rows: keepLines ? t.rows : t.rows.map((r) => r.map((c) => c.replace(/\n/g, ' '))), columns: t.cols.length, lineIndexes: idx, cols: t.cols, rowOfLine, bands: t.bands };
  if (t.angle) out.turned = t.angle;
  if (t.merges.length) out.merges = t.merges;
  // the lines over it, nearest first (a table set sideways: as the page reads when turned)
  const q = t.angle, r = t.rect;
  const at = q === 270 ? { x: pt.height - r.y - r.height, y: r.x, width: r.height } : q === 90 ? { x: r.y, y: pt.width - r.x - r.width, width: r.height } : r;
  const own = q === 90 || q === 270 ? turnedLines(pt, q) : q ? [] : lines.filter((_, k) => !idx.includes(k));
  const over = own.filter((l) => l.y + l.height <= at.y + l.height * 0.5 && l.x1 > at.x && l.x0 < at.x + at.width).sort((a, b) => b.y - a.y);
  nameTable(out, over.slice(0, 6), { y: at.y, fontSize: over[0]?.fontSize ?? 10 });
  return out;
}

/** The tables of one page: those its rules draw, and in the rest of the text those that alignment shows. */
export function pageTables(page: PageText, keepLines = false, above?: number[]): Table[] {
  const pt = { ...page, items: levelFractions(once(page.items)) };
  const drawings: Rect[] = [];
  const ruled = ruledTables(pt, (reason, r) => { if (/drawing/.test(reason)) drawings.push(r); }, above);
  const rest = ruled.length ? { ...pt, items: pt.items.filter((i) => !ruled.some((t) => within(i, t.rect))) } : pt;
  const lines = buildLines(rest);
  const out = [...ruled.map((t) => fromRules(pt, t, lines, keepLines)), ...detectTables(rest, lines).filter((t) => holds(t, pt.rules ?? [], drawings))];
  // a table set sideways without rules: the page is read as it would be turned upright
  const letters = (q: number) => rest.items.filter((i) => Math.abs((((i.angle ?? 0) % 360) + 360) % 360 - q) <= 2).reduce((n, i) => n + i.str.length, 0);
  const q = [90, 270].find((a) => letters(a) > letters(0));
  if (q && rest.items.length) {
    const side = turnedPage(rest, q);
    out.length = ruled.length;
    for (const t of detectTables(side)) {
      const r = t.rect;
      out.push({ ...t, turned: q, rect: q === 90 ? { x: r1(pt.width - r.y - r.height), y: r.x, width: r.height, height: r.width } : { x: r.y, y: r1(pt.height - r.x - r.width), width: r.height, height: r.width } });
    }
  }
  return out.sort((a, b) => a.rect.y - b.rect.y);
}

/**
 * Is a table that only alignment shows one? A few lines of text line up by chance all over a page, so the
 * smaller it is, the more must speak for it.
 */
function holds(t: Table, rules: Rule[], drawings: Rect[]): boolean {
  const cells = t.rows.flat().filter(Boolean), share = (f: (c: string) => boolean) => cells.filter(f).length / Math.max(1, cells.length);
  // the lettering of a drawing
  const mid = { x: t.rect.x, y: t.rect.y, width: t.rect.width, height: t.rect.height };
  if (drawings.some((d) => within(mid, d))) return false;
  // formulas set beside each other: their parts are signs of equality, fraction bars and tall brackets
  if (share((c) => /(^|\s)=(\s|$)|[⎛⎝⎞⎠⎡⎣⎤⎦]|-{3,}/.test(c)) > 0.3 && t.rows.length <= 8) return false;
  // …or an equation on one line and what belongs to it (numerators, denominators, indices) on the lines about it
  const sign = (c: string) => /(^|\s)=(\s|$)|[#^√∫∑]|(^|\s)[+−×÷±·](\s|$)/.test(c);
  if (t.rows.length <= 6 && t.rows.some((r) => r.some((c) => /(^|\s)=(\s|$)/.test(c))) && cells.filter((c) => sign(c) || /^\(\d+[a-z]?\)$/.test(c) || [...c.replace(/\s/g, '')].length <= 3).length >= cells.length * 0.6) return false;
  // a list set in columns (an index): every column holds entries that end in their page numbers
  // (or, where an entry has many, in a line of nothing else)
  const entry = /^(\p{L}.*\s\d+([,–-]\s?\d+)*|\d+(,\s\d+([–-]\d+)?)+),?$/u;
  const lists = t.rows[0].map((_, c) => t.rows.map((r) => r[c]).filter(Boolean)).filter((col) => col.length >= 5 && col.filter((x) => x.length <= 200 && entry.test(x)).length >= col.length * 0.45);
  if (lists.length >= 2 && lists.length >= t.columns * 0.6) return false;
  // two lines: a rule drawn along them, or figures in several columns
  if (t.rows.length <= 2) {
    const along = rules.some((r) => r.y2 - r.y1 < 0.5 && r.x2 - r.x1 >= t.rect.width * 0.6 && r.y1 >= t.rect.y - 8 && r.y1 <= t.rect.y + t.rect.height + 8);
    if (!along && !(t.columns >= 3 && share((c) => /\d/.test(c)) >= 0.5)) return false;
  }
  return true;
}

/**
 * Running heads and feet: lines at one height on page after page that say the same, or hold a number that
 * counts the pages. They are no part of what the pages say.
 */
export function runningLines(pages: PageText[]): (pt: PageText) => PageText { const r = runningLineFinder(); pages.forEach(r.add); return r.without; }
function runningLineFinder(): { add: (p: PageText) => void; without: (pt: PageText) => PageText } {
  const say = new Map<string, Set<number>>(), count = new Map<string, Set<number>>();
  const key = (i: TextItem) => Math.round(baseOf(i) / 2);
  const edge = (i: TextItem, p: PageText) => i.y < p.height * 0.12 || i.y > p.height * 0.88;
  const put = (m: Map<string, Set<number>>, k: string, p: number) => { const s = m.get(k); if (s) s.add(p); else m.set(k, new Set([p])); };
  const near = (m: Map<string, Set<number>>, k: number, what: string) => (m.get(`${k} ${what}`)?.size ?? 0) + (m.get(`${k - 1} ${what}`)?.size ?? 0) + (m.get(`${k + 1} ${what}`)?.size ?? 0) >= 3;
  const add = (p: PageText) => { for (const i of p.items) {
    if (!edge(i, p) || i.angle || !i.str.trim()) continue;
    if (/^\s*\d{1,5}\s*$/.test(i.str)) put(count, `${key(i)} ${+i.str - p.page}`, p.page); else if (i.str.trim().length >= 6) put(say, `${key(i)} ${i.str.trim()}`, p.page);
  } };
  const without = (p: PageText): PageText => {
    // the name of a numbered table ("Table 5. (Continued) …") is no running head, nor are the lines right under it
    const names = p.items.filter((i) => edge(i, p) && !i.angle && (START.test(i.str.trim()) || GOES_ON.test(i.str)));
    const heights = p.items.filter((i) => edge(i, p) && !i.angle && i.str.trim() && (/^\s*\d{1,5}\s*$/.test(i.str) ? near(count, key(i), String(+i.str - p.page)) : i.str.trim().length >= 6 && near(say, key(i), i.str.trim()))).map(baseOf);
    const lines = [...new Set(heights)];
    if (lines.length > 60) return p; // no page has that many running lines
    const at = lines
      .filter((y) => !names.some((n) => y - baseOf(n) > -2 && y - baseOf(n) < n.fontSize * 2.6))
      // a table that goes on over several pages repeats the heads of its columns: they stand between its rules, or side by side
      .filter((y) => (p.rules ?? []).filter((r) => r.x2 - r.x1 < 1 && r.y1 < y - 1 && r.y2 > y - 1).length < 2)
      .filter((y) => p.items.filter((i) => !i.angle && i.str.trim() && Math.abs(baseOf(i) - y) < 2).sort((a, b) => a.x - b.x).filter((i, n, l) => !n || i.x - (l[n - 1].x + l[n - 1].width) > i.fontSize).length <= 3);
    return at.length ? { ...p, items: p.items.filter((i) => !edge(i, p) || i.angle || !at.some((y) => Math.abs(y - baseOf(i)) < 2)) } : p;
  };
  return { add, without };
}

/** The page as it reads when turned so that its sideways text runs left to right. */
function turnedPage(pt: PageText, q: number): PageText {
  const items = pt.items.filter((i) => i.origin && Math.abs((((i.angle ?? 0) % 360) + 360) % 360 - q) <= 2).map((i) => {
    const o = i.origin!, x = q === 90 ? o.y : pt.height - o.y, base = q === 90 ? pt.width - o.x : o.x;
    return { ...i, angle: undefined, origin: undefined, x, y: base - i.fontSize * 0.8, width: i.length ?? i.height, height: i.fontSize, baseline: base };
  });
  return { page: pt.page, width: pt.height, height: pt.width, text: pt.text, items };
}

/**
 * Find tables: runs of consecutive lines with several cells whose columns line up.
 * Column boundaries are the vertical "rivers" of white space shared by all rows.
 */
export function detectTables(pt: PageText, lines = buildLines(pt), why?: (reason: string, rows: string[][]) => void, above?: number[]): Table[] {
  // tables the page draws with rules are read from the rules; their lines are not looked at again
  const tables: Table[] = ruledTables(pt, undefined, above).filter((t) => !t.angle).map((t) => fromRules(pt, t, lines));
  const taken = new Set(tables.flatMap((t) => t.lineIndexes));
  const segs = lines.map((l, k) => (taken.has(k) ? [] : segmentsOf(l)));
  let i = 0;
  while (i < lines.length) {
    if (segs[i].length < 2) { i++; continue; }
    const block = [i];
    let j = i + 1;
    while (j < lines.length) {
      if (taken.has(j) || lines[j].region !== lines[j - 1].region) break; // a table does not run from one column into the next
      const gap = lines[j].y - (lines[j - 1].y + lines[j - 1].height);
      if (gap > Math.max(lines[j].fontSize, lines[j - 1].fontSize) * 2.2) break;
      if (segs[j].length >= 2) { block.push(j); j++; continue; }
      // a one-cell line inside a table (e.g. wrapped text) is kept when another table row follows
      if (segs[j].length === 1 && j + 1 < lines.length && segs[j + 1].length >= 2 && block.length >= 1) { block.push(j); j++; continue; }
      // …and so is the second line of a cell in the last row: right under a cell of the row above, begun where
      // that cell begins and ended before the next cell begins (the text after a table begins lower and runs wide)
      if (segs[j].length === 1 && gap < lines[j].fontSize * 0.6) {
        const s = segs[j][0], up = segs[j - 1];
        const c = up.findIndex((x) => Math.abs(x.x0 - s.x0) < 2);
        // …and no wider than the cells of that column are
        const widest = Math.max(...block.flatMap((b) => segs[b].filter((x) => Math.abs(x.x0 - s.x0) < 2).map((x) => x.x1)));
        if (c >= 0 && up.length >= 2 && s.x1 <= widest + 2 && s.x1 < (c + 1 < up.length ? up[c + 1].x0 - 3 : Infinity)) { block.push(j); j++; continue; }
      }
      break;
    }
    const t = blockToTable(pt.page, lines, segs, block, why);
    if (t) {
      const first = block[0];
      nameTable(t, first > 0 && !tables.some((o) => o.lineIndexes.includes(first - 1)) ? lines.slice(Math.max(0, first - 6), first).reverse() : [], lines[first]);
      tables.push(t);
    }
    i = Math.max(j, i + 1);
  }
  return tables;
}

function blockToTable(page: number, lines: Line[], segs: Segment[][], idx: number[], why?: (reason: string, rows: string[][]) => void): Table | undefined {
  const multi = idx.filter((k) => segs[k].length >= 2);
  if (multi.length < 2) return undefined;
  // Columns are the stretches of x that cells cover, separated by white space the rows share. A cell that
  // lies across several columns (a merged header cell) is not allowed to close that white space: columns
  // are taken from the other rows first, and a cell covering two or more of them is set aside as a spanner.
  const cluster = (rowsOf: number[]) => {
    const iv = rowsOf.flatMap((k) => segs[k].map((x) => [x.x0, x.x1] as [number, number])).sort((a, b) => a[0] - b[0]);
    const out: [number, number][] = [];
    for (const [a, b] of iv) {
      const c = out[out.length - 1];
      if (c && a <= c[1] + 2) c[1] = Math.max(c[1], b); else out.push([a, b]);
    }
    return out;
  };
  // The white space between two columns is white in nearly every row. The few cells that lie across it
  // are merged cells (a heading over two columns, a unit centred under it): they do not make the columns
  // one. So inside each stretch the rows cover together, a strip that all but a few rows leave white, as
  // wide as the space between columns is (wider than the space between words), with cells on both sides
  // in a good part of the rows, parts the stretch in two; what lies across it is set aside as a spanner.
  const size = median(multi.map((k) => lines[k].fontSize)) || 10;
  // the words of a row: runs that stand closer than a word space are one
  const wordsOf = (k: number): [number, number][] => {
    const out: [number, number][] = [];
    for (const x of segs[k]) for (const it of x.items ?? [{ x: x.x0, width: x.x1 - x.x0, fontSize: size } as TextItem]) {
      const last = out[out.length - 1];
      if (last && it.x - last[1] <= it.fontSize * 0.15) last[1] = Math.max(last[1], it.x + it.width); else out.push([it.x, it.x + it.width]);
    }
    return out;
  };
  const words = multi.map(wordsOf);
  const few = multi.length >= 3 ? Math.max(1, Math.floor(multi.length * 0.25)) : 0;
  const inked = words.reduce((n, w) => n + w.length, 0);
  let work = 0; // a page made of tens of thousands of scraps must not keep the program busy for minutes
  const part = ([a, b]: [number, number]): [number, number][] => {
    // every edge of a word inside the stretch is a place where the count of rows with ink changes
    const edges = [...new Set(words.flat().flatMap(([x0, x1]) => [x0, x1]).filter((x) => x > a && x < b))].sort((p, q) => p - q);
    let best: [number, number] | undefined;
    if ((work += edges.length * inked) > 15e6) return [[a, b]];
    for (let n = 0; n + 1 < edges.length; n++) {
      const g0 = edges[n], g1 = edges[n + 1];
      if (g1 - g0 < size * 0.5) continue;
      const across = words.filter((w) => w.some(([x0, x1]) => x0 < g1 - 0.01 && x1 > g0 + 0.01)).length;
      if (across > few) continue;
      const left = words.filter((w) => w.some(([x0, x1]) => x1 <= g0 + 0.01 && x0 >= a - 0.01)).length, right = words.filter((w) => w.some(([x0, x1]) => x0 >= g1 - 0.01 && x1 <= b + 0.01)).length;
      const need = Math.max(2, Math.ceil(multi.length * 0.3));
      if (left < need || right < need) continue;
      // A strip no wider than the gaps that part cells on one line may be chance: the word spaces of a few
      // lines of running text under each other. Columns of a table set that close hold figures on a side.
      if (g1 - g0 < size * 0.85) {
        const figures = (side: (it: TextItem) => boolean) => multi.filter((k) => segs[k].some((x) => (x.items ?? []).some((it) => /\d/.test(it.str) && side(it)))).length;
        if (Math.max(figures((it) => it.x + it.width <= g0 + 0.01 && it.x >= a - 0.01), figures((it) => it.x >= g1 - 0.01 && it.x + it.width <= b + 0.01)) < multi.length * 0.5) continue;
      }
      if (!best || g1 - g0 > best[1] - best[0]) best = [g0, g1];
    }
    if (!best) return [[a, b]];
    return [...part([a, best[0]]), ...part([best[1], b])];
  };
  const cols = few ? cluster(multi).flatMap(part) : cluster(multi);
  if (cols.length < 2 || cols.length > 40) return undefined;
  const rows: string[][] = [];
  const rowOfLine: number[] = [];
  // A segment across a column boundary may hold several cells set close together. It is split only where
  // its own white space says so: between two of its runs, where that gap lies over the white space between
  // two columns. Text inside one run is one cell (a merged cell stays whole, in the first column it covers).
  const pieces = (s: Segment): Segment[] => {
    const crossed = cols.filter(([a, b]) => s.x0 < b - 1 && s.x1 > a + 1).length;
    const its = s.items ?? [];
    if (crossed < 2 || its.length < 2) return [s];
    const out: Segment[] = [];
    for (const it of its) {
      const last = out[out.length - 1];
      const river = last && cols.some(([, b], n) => n + 1 < cols.length && last.x1 <= cols[n + 1][0] + 1 && it.x >= b - 1 && it.x - last.x1 > it.fontSize * 0.15);
      if (last && !river) { last.text += (it.x - last.x1 > it.fontSize * 0.15 && !last.text.endsWith(' ') && !it.str.startsWith(' ') ? ' ' : '') + it.str; last.x1 = it.x + it.width; }
      else out.push({ x0: it.x, x1: it.x + it.width, text: it.str });
    }
    for (const p of out) p.text = p.text.replace(/\s+/g, ' ').trim();
    return out.filter((p) => p.text);
  };
  for (const k of idx) {
    const row = cols.map(() => '');
    const parts = segs[k].flatMap(pieces);
    for (const s of parts) {
      const mid = (s.x0 + s.x1) / 2;
      // a cell across several columns belongs to the first one it covers
      const first = cols.findIndex(([a, b]) => s.x0 < b - 1 && s.x1 > a + 1);
      let c = cols.filter(([a, b]) => s.x0 < b - 1 && s.x1 > a + 1).length >= 2 ? first : cols.findIndex(([a, b]) => mid >= a - 1 && mid <= b + 1);
      if (c < 0) c = cols.reduce((best, [a], n) => (Math.abs(a - s.x0) < Math.abs(cols[best][0] - s.x0) ? n : best), 0);
      row[c] = row[c] ? `${row[c]} ${s.text}` : s.text;
    }
    // a lone cell continuing the row above (wrapped text)
    // (a line across several columns is not a wrapped cell: a caption, or the heading of a group of rows)
    if (parts.length === 1 && rows.length && cols.filter(([a, b]) => parts[0].x0 < b - 1 && parts[0].x1 > a + 1).length < 2) {
      const c = row.findIndex((x) => x);
      const prev = rows[rows.length - 1];
      prev[c] = prev[c] ? `${prev[c]} ${row[c]}` : row[c];
      rowOfLine.push(rows.length - 1);
      continue;
    }
    rowOfLine.push(rows.length);
    rows.push(row);
  }
  // Two neighbouring columns that no row fills together are one column whose cells are set at different
  // ends: a heading at the left over numbers at the right. White space alone cannot tell them apart from
  // two columns; that no row ever uses both can. (Debit and credit columns stay two: their headings share a row.)
  for (let c = 0; c + 1 < cols.length;) {
    if (rows.some((r) => r[c] && r[c + 1])) { c++; continue; }
    for (const r of rows) r.splice(c, 2, r[c] || r[c + 1]);
    cols.splice(c, 2, [cols[c][0], cols[c + 1][1]]);
  }
  if (cols.length < 2) return undefined;
  // What makes aligned pieces of text a table is that they are cells: rows fill the same columns with words
  // or numbers set in one size. Pieces that only line up are something else, and each kind shows in a measure:
  //   a list            one column holds nothing but markers (bullets, numbers in brackets)
  //   a formula         pieces scattered over many columns, most of them signs or single letters, and set
  //                     in several sizes on one line (indices and exponents)
  const no = (reason: string) => { why?.(reason, rows); return undefined; };
  const says = (c: string) => /[\p{L}\p{N}]/u.test(c); // a cell that says something; a bullet or a bracket does not
  const cells = rows.flat().filter(Boolean);
  const telling = rows.map((r) => r.filter(says).length);
  if (telling.reduce((a, b) => a + b, 0) / rows.length < 1.6) return no('rows fill fewer than two columns');
  // rows of a table fill the same columns: some pair of columns is filled together by a good part of the rows
  // (a label and its figure). Pieces of a formula each stand where they stand; no two columns keep company.
  if (cols.length >= 3) {
    let pair = 0;
    for (let a = 0; a < cols.length; a++) for (let b = a + 1; b < cols.length; b++) pair = Math.max(pair, rows.filter((r) => says(r[a]) && says(r[b])).length);
    if (pair < Math.max(2, rows.length * 0.4)) return no('no two columns are filled together');
  }
  const MARK = /^([\[(]?\d{1,4}[\])][.:]?|\d{1,3}[.:)]|[a-zA-Z][.)]|[ivxIVX]{1,5}[.)]|[^\p{L}\p{N}]+)$/u;
  if (cols.some((_, c) => { const col = rows.map((r) => r[c]).filter(Boolean); return col.length >= Math.max(2, rows.length * 0.6) && col.every((x) => MARK.test(x)); }) && cols.length === 2) return no('one column holds only markers: a list');
  if (cells.filter((c) => !says(c) || [...c].length === 1).length > cells.length * 0.5) return no('most cells are signs or single letters');
  // lines of text and rows of a table stand a line apart; the indices and exponents of a formula stand
  // between the lines, closer to them than a line of the same type could
  // (cells centred beside a cell of two lines also interleave, but they hold words and figures: an index is a letter or two)
  const index = (k: number) => segs[k].every((x) => [...x.text.replace(/\s/g, '')].length <= 3);
  const near = (a: number, b: number) => Math.abs(lines[a].y - lines[b].y) < Math.max(lines[a].fontSize, lines[b].fontSize) * 0.75;
  const tight = idx.filter((k, n) => index(k) && ((n > 0 && near(k, idx[n - 1])) || (n + 1 < idx.length && near(k, idx[n + 1])))).length;
  // a third of the lines or more: one footnote mark above a row of figures does not make a table a formula
  if (tight >= Math.max(1, idx.length * 0.34)) return no('lines stand closer than lines of text can: a formula');
  // two columns whose lines run to the column's edge are columns of running text set side by side
  if (cols.length === 2 && multi.length >= 3) {
    const full = cols.map(([a, b]) => { const w = multi.flatMap((k) => segs[k].filter((x) => x.x0 >= a - 1 && x.x1 <= b + 1).map((x) => (x.x1 - x.x0) / Math.max(1, b - a))); return w.length ? w.filter((v) => v >= 0.8).length / w.length : 0; });
    const long = cells.reduce((n, c) => n + c.length, 0) / Math.max(1, cells.length) > 25;
    if (long && full[0] >= 0.5 && full[1] >= 0.5) return no('two columns of running text');
  }
  // indices and exponents: smaller type that does not stand on the line's baseline (cells of a row may differ in size, but share it)
  const mixed = multi.filter((k) => {
    const z = segs[k].flatMap((x) => x.items ?? []).filter((it) => it.str.trim());
    const big = Math.max(...z.map((it) => it.fontSize));
    const base = median(z.filter((it) => it.fontSize >= big * 0.85).map((it) => it.y + it.height));
    return z.some((it) => it.fontSize < big * 0.85 && Math.abs(it.y + it.height - base) > big * 0.12);
  }).length;
  if (mixed > multi.length * 0.5) return no('lines set in several sizes: a formula');
  // two long text columns = a two-column page layout, not a table
  // (the dots that lead to a page number in a list of contents are not text)
  const avgLen = rows.flat().filter(Boolean).reduce((n, s) => n + s.replace(/[.\s]{4,}/g, ' ').length, 0) / Math.max(1, rows.flat().filter(Boolean).length);
  // …and both columns hold it: a short term beside its long description is a table of two columns
  const lens = [0, 1].map((c) => median(rows.map((r) => (r[c] ?? '').replace(/[.\s]{4,}/g, ' ').length).filter(Boolean)));
  if (cols.length === 2 && avgLen > 45 && Math.min(...lens) > 25) return no('two columns of running text');
  const ls = idx.map((k) => lines[k]);
  const y0 = Math.min(...ls.map((l) => l.y)), y1 = Math.max(...ls.map((l) => l.y + l.height));
  const x0 = Math.min(...cols.map((c) => c[0])), x1 = Math.max(...cols.map((c) => c[1]));
  return { page, rect: { x: r1(x0), y: r1(y0), width: r1(x1 - x0), height: r1(y1 - y0) }, rows, columns: cols.length, lineIndexes: idx, cols, rowOfLine };
}

const r1 = (n: number) => Math.round(n * 10) / 10;

/** Edges of the columns of the last table of page `page` (counted from 1), when its rules drew it. */
const columnEdges = (tables: Table[] | undefined, page: number): number[] | undefined => {
  const t = tables?.[tables.length - 1];
  return t?.page === page && t.bands && t.cols?.length && !t.turned ? [t.cols[0][0], ...t.cols.map((c) => c[1])] : undefined;
};

export async function extractTables(engine: Engine | undefined, bytes: Uint8Array, pages?: string): Promise<Table[]> {
  if (!engine) throw new PdfToolError('This operation needs the rendering engine');
  const n = await engine.pageCount(bytes);
  const out: Table[] = [];
  // The running heads show only when every page has been seen. The pages are kept for the second look as long as
  // they are not too many for the memory; the rest are read again.
  const running = runningLineFinder(), kept = new Map<number, PageText>(), wanted = parsePages(pages, n);
  let held = 0;
  for (const i of wanted) {
    const p = await engine.pageText(bytes, i + 1, { rules: true });
    running.add(p);
    if ((held += p.items.length) <= 1e6) kept.set(i, p);
  }
  for (const i of wanted) {
    const p = kept.get(i) ?? await engine.pageText(bytes, i + 1, { rules: true });
    kept.delete(i);
    for (const t of pageTables(running.without(p), true, columnEdges(out, i))) out.push(t);
  }
  // a line that stands over tables on page after page is the running head of the book, not the name of any of them
  const seen = new Map<string, Set<number>>();
  for (const t of out) if (t.title) seen.set(t.title, (seen.get(t.title) ?? new Set()).add(t.page));
  for (const t of out) {
    if (!t.title || (seen.get(t.title)!.size >= 3 && !START.test(t.title) && !GOES_ON.test(t.title))) t.title = t.titleRow; // (but "Table 2 (continued)" may stand on many)
    delete t.titleRow;
    if (!t.title) delete t.title;
  }
  return out;
}

/* ------------------------------------------------------------------ document structure */

export interface PageAnalysis { pt: PageText; lines: Line[]; tables: Table[] }
/** One block of a page with the lines it is made of (for tagging). */
export type LayoutBlock =
  | { type: 'heading'; level: number; lines: number[] }
  | { type: 'paragraph'; lines: number[]; list: boolean }
  | { type: 'table'; table: Table }
  | { type: 'furniture'; lines: number[] };

/** Text, lines and tables of pages, plus the heading classifier shared by the whole document. */
export async function analysePages(engine: Engine | undefined, bytes: Uint8Array, pages?: string, /** takes out of a page what is not read as text */ sift: (pt: PageText) => PageText | Promise<PageText> = (pt) => pt): Promise<{ pages: PageAnalysis[]; headingLevel: (l: Line) => number }> {
  if (!engine) throw new PdfToolError('This operation needs the rendering engine');
  const n = await engine.pageCount(bytes);
  const pageIdx = parsePages(pages, n);
  const pts: PageAnalysis[] = [];
  for (const i of pageIdx) {
    const pt = await sift(await engine.pageText(bytes, i + 1, { fonts: true, rules: true }));
    const lines = buildLines(pt);
    pts.push({ pt, lines, tables: detectTables(pt, lines, undefined, columnEdges(pts[pts.length - 1]?.tables, i)) });
  }
  const body = median(pts.flatMap((p) => p.lines.flatMap((l) => Array(Math.max(1, Math.round(l.text.length / 20))).fill(l.fontSize)))) || 11;
  const headingSizes = [...new Set(pts.flatMap((p) => p.lines.filter((l) => l.fontSize >= body * 1.18 && l.text.length < 140).map((l) => Math.round(l.fontSize))))].sort((a, b) => b - a);
  // where most of the text is bold, bold does not set a heading apart
  const prose = pts.flatMap((p) => { const cells = new Set(p.tables.flatMap((t) => t.lineIndexes)); return p.lines.filter((l, k) => !cells.has(k) && l.fontSize < body * 1.18 && /\p{L}{3}/u.test(l.text)); });
  const boldTells = prose.length < 6 || prose.filter((l) => l.bold).length <= prose.length * 0.5;
  const headingLevel = (l: Line) => {
    if (l.fontSize >= body * 1.18 && l.text.length < 140) return Math.min(6, headingSizes.indexOf(Math.round(l.fontSize)) + 1) || 1;
    if (l.bold && boldTells && l.text.length < 90 && !/[.:,;]$/.test(l.text)) return Math.min(6, headingSizes.length + 1);
    return 0;
  };
  return { pages: pts, headingLevel };
}

const LIST_START = /^([•▪◦●○■□\-–*]|\d+[.)]|[a-z][.)])\s/;

/** Blocks of one page in reading order. */
export function pageLayout({ pt, lines, tables }: PageAnalysis, headingLevel: (l: Line) => number): LayoutBlock[] {
  const out: LayoutBlock[] = [];
  const inTable = new Map<number, Table>();
  for (const t of tables) for (const k of t.lineIndexes) inTable.set(k, t);
  const done = new Set<Table>();
  // Text set with wide spacing (a manuscript, a thesis): the distance most of its lines keep, and where they end.
  const spaced = new Map<number, { pitch: number; x1: number }>();
  {
    const steps = new Map<number, { d: number; x1: number }[]>();
    lines.forEach((l, k) => {
      const p = lines[k - 1];
      if (!p || p.region !== l.region || Math.abs(p.fontSize - l.fontSize) > 1 || inTable.has(k) || inTable.has(k - 1) || p.text.length < 20) return;
      const d = median(l.items.map(baseOf)) - median(p.items.map(baseOf)), v = steps.get(l.region) ?? [];
      if (d > l.fontSize * 1.2 && d < l.fontSize * 2.7) { v.push({ d, x1: p.x1 }); steps.set(l.region, v); }
    });
    for (const [r, v] of steps) {
      const pitch = median(v.map((q) => q.d)), like = v.filter((q) => Math.abs(q.d - pitch) < pitch * 0.04);
      if (like.length >= 4 && like.length >= v.length * 0.6) spaced.set(r, { pitch, x1: Math.max(...like.map((q) => q.x1)) });
    }
  }
  /** Line l goes on where p, which reaches the edge, ended. */
  const runsOn = (p: Line, l: Line): boolean => {
    const s = spaced.get(l.region);
    return !!s && Math.abs(median(l.items.map(baseOf)) - median(p.items.map(baseOf)) - s.pitch) < s.pitch * 0.05 && p.x1 > s.x1 - l.fontSize * 3 && l.x0 < p.x0 + l.fontSize * 0.6 && !p.text.includes('\t') && !l.text.includes('\t');
  };
  let para: number[] | undefined;
  const flush = () => {
    if (!para) return;
    const txt = lines[para[0]].text;
    out.push({ type: 'paragraph', lines: para, list: LIST_START.test(txt) });
    para = undefined;
  };
  // Is line k a heading, and of which level? Its type says so first (larger, or bold: headingLevel), and then
  // the line is looked at where it stands, because type alone also marks what is not a heading:
  //   the running head and foot of the page        in the outer 7% of the page
  //   lettering inside a figure, axis values       no word in it (three letters together), unless letter-spaced capitals
  //   a sentence that goes on in larger or bold     begins with a small letter
  //   a row of a table set bold                     several cells on the line (a section number before the title is one)
  // And a line of the text's own type is a heading when it is numbered as one ("3.2 Opening of tenders",
  // "II. METHODS") or stands alone in capitals, and what follows is not the next item of a list.
  const SECTION = /^(\d{1,3}(\.\d{1,3}){1,4}\.?|\d{1,3}\.|[IVXLC]{1,6}\.|[A-Z]\.)$/;
  const numbered = (t: string) => { const m = /^(\S+)\s+(.*)$/.exec(t); return !!m && SECTION.test(m[1]) && /^[\p{Lu}\d]/u.test(m[2]); };
  const base = Math.max(1, headingLevel({ ...lines[0], fontSize: 0, bold: true, text: 'x' } as Line) || 1);
  const headingAt = (k: number): number => {
    const l = lines[k], t = l.text.trim();
    const cells = segmentsOf(l);
    // one cell, or a short label and its title ("5   Investments in associates", "Item 7.   Management's discussion"):
    // a row of a table has a figure in its second cell, or more cells
    const one = cells.length === 1 || (cells.length === 2 && cells[0].text.length <= 12 && /^\p{L}/u.test(cells[1].text) && !/\t|\s{3,}/.test(cells[1].text));
    const word = /\p{L}{3,}/u.test(t) || /(?:\p{Lu}\s){4,}\p{Lu}/u.test(t);
    // the running head stands apart from the text below it; a heading at the top of a page has its text right under it
    const below = lines[k + 1];
    const edge = l.y > pt.height * 0.93 || (l.y + l.height < pt.height * 0.07 && !(below && below.region === l.region && below.y - (l.y + l.height) < l.fontSize * 1.6));
    const lv = headingLevel(l);
    if (lv) return edge || !word || !one ? 0 : lv;
    if (edge || !one || !word || inTable.has(k)) return 0;
    // bold lines that stand by themselves over text that is not bold: a heading, also when it is a whole sentence
    if (l.bold && !inTable.has(k)) {
      const joins = (a: number, b: number) => lines[a] && lines[b] && lines[a].bold && lines[b].bold && lines[a].region === lines[b].region && Math.abs(lines[a].fontSize - lines[b].fontSize) < 0.6 && lines[b].y - (lines[a].y + lines[a].height) < lines[b].fontSize * 0.6 && lines[b].y > lines[a].y;
      let a = k, b = k;
      while (joins(a - 1, a)) a--;
      while (joins(b, b + 1)) b++;
      const after = lines[b + 1], whole = lines.slice(a, b + 1).map((x) => x.text.trim());
      if (b - a < 3 && after && !after.bold && after.region === l.region && whole.join(' ').length <= 250 && !/[,;:]$/.test(whole[whole.length - 1]) && /^[\p{Lu}\d(]/u.test(whole[0])) return base;
    }
    if (t.length > 90 || /[.,;:]$/.test(t)) return 0;
    // a numbered sentence that runs to the edge of its column goes on in the next line: an item of a list, not a heading
    const mates = lines.filter((x) => x.region === l.region);
    const left = Math.min(...mates.map((x) => x.x0)), right = Math.max(...mates.map((x) => x.x1));
    if (mates.length > 2 && l.x1 > right - (right - left) * 0.08) return 0;
    const next = lines[k + 1], prev = lines[k - 1];
    const alone = (o: Line | undefined, test: (x: string) => boolean) => !o || o.region !== l.region || !test(o.text.trim());
    if (numbered(t) && !/[.\s]{3,}\d+$/.test(t) && alone(next, numbered) && alone(prev, numbered) && t.split(/\s+/).length <= 12) return base;
    const caps = (x: string) => /\p{Lu}{2,}/u.test(x) && !/\p{Ll}/u.test(x);
    if (caps(t) && t.length >= 4 && t.length <= 60 && t.split(/\s+/).length >= 2 && alone(next, caps) && alone(prev, caps)) return base;
    return 0;
  };
  // page furniture: lone page numbers at the very top/bottom
  const furniture = (l: Line) => (l.y < pt.height * 0.06 || l.y > pt.height * 0.93) && /^(\d+|sayfa \d+( ?\/ ?\d+)?|page \d+( of \d+)?|\d+ ?\/ ?\d+)$/i.test(l.text);
  lines.forEach((l, k) => {
    const t = inTable.get(k);
    if (t) {
      flush();
      if (!done.has(t)) { out.push({ type: 'table', table: t }); done.add(t); }
      return;
    }
    if (furniture(l)) { flush(); out.push({ type: 'furniture', lines: [k] }); return; }
    const lv = headingAt(k);
    if (lv) {
      flush();
      // a heading set over two or more lines is one heading: same level and size, directly below, same part of the page
      const last = out[out.length - 1];
      const above = last?.type === 'heading' ? lines[last.lines[last.lines.length - 1]] : undefined;
      if (last?.type === 'heading' && above && last.level === lv && above.region === l.region && Math.abs(above.fontSize - l.fontSize) < 0.6
        && l.y - (above.y + above.height) < l.fontSize * 0.6 && l.y > above.y && above.bold === l.bold) last.lines.push(k);
      else out.push({ type: 'heading', level: lv, lines: [k] });
      return;
    }
    const prevIdx = para?.[para.length - 1];
    const prev = prevIdx !== undefined ? lines[prevIdx] : undefined;
    // text that runs on into the next column is still the same paragraph, unless the column ended with a sentence
    const moved = !!prev && prev.region !== l.region;
    const newPara = !prev
      || (moved ? /[.:!?]$/.test(prev.text) : l.y - (prev.y + prev.height) > Math.max(l.fontSize, prev.fontSize) * 0.9 && !runsOn(prev, l))
      || Math.abs(l.fontSize - prev.fontSize) > 1
      || LIST_START.test(l.text)
      || (!moved && prev.x1 < pt.width * 0.6 && /[.:!?]$/.test(prev.text));
    if (newPara) { flush(); para = [k]; } else para!.push(k);
  });
  flush();
  // A heading names what follows; it does not run on for sentences. Larger type over several lines that ends
  // as a sentence does (a full stop from two lines on, any sentence end from three; five lines however they
  // end) is text set large: an opening paragraph, a quotation pulled out beside the text. It stays a paragraph.
  // Bold lines one after the other with nothing under them (an address, the lines of a cover, the entries of a form)
  // name nothing: from three on they are text that is set bold.
  const boldOnly = (b: LayoutBlock) => b.type === 'heading' && b.lines.every((k) => lines[k].bold && !headingLevel({ ...lines[k], bold: false }));
  const listed = new Set<LayoutBlock>();
  for (let i = 0; i < out.length; i++) {
    let j = i;
    while (j < out.length && boldOnly(out[j]) && (out[j] as { level: number }).level === (out[i] as { level: number }).level) j++;
    if (j - i >= 3) for (let k = i; k < j; k++) listed.add(out[k]);
    if (j > i) i = j - 1;
  }
  return out.map((b) => {
    if (b.type !== 'heading') return b;
    if (listed.has(b)) return { type: 'paragraph' as const, lines: b.lines, list: false };
    // a sentence that goes on in larger or bold type: it begins with a small letter and the line before it, right
    // above, has not ended (the name of a command as a heading also begins small, but stands after a gap or a full stop)
    const first = lines[b.lines[0]], before = lines[b.lines[0] - 1];
    if (/^\p{Ll}/u.test(first.text.trim()) && before && before.region === first.region && first.y - (before.y + before.height) < first.fontSize * 1.2 && !/[.!?:;]$/.test(before.text.trim())) return { type: 'paragraph' as const, lines: b.lines, list: false };
    if (b.lines.length < 2 || (b.lines.length <= 3 && b.lines.every((q) => lines[q].bold))) return b;
    const end = lines[b.lines[b.lines.length - 1]].text, n = b.lines.length;
    return n >= 5 || (n >= 3 ? /[.!?…]["”’')]?$/ : /\p{L}{2,}\.["”’')]?$/u).test(end) ? { type: 'paragraph' as const, lines: b.lines, list: false } : b;
  });
}

/** The words of the document as they are written inside lines (not at a line end), lower case. */
export function vocabulary(lines: string[]): Set<string> {
  const out = new Set<string>();
  for (const l of lines) {
    const w = l.toLocaleLowerCase('tr').split(/[^\p{L}\p{N}-]+/u).filter(Boolean);
    w.forEach((x, k) => { if (k < w.length - 1 || !x.endsWith('-')) out.add(x.replace(/^-+|-+$/g, '')); });
  }
  return out;
}

/**
 * Join the lines of a paragraph. A hyphen at a line end is either a word broken for the line (join) or a
 * hyphen the word has (keep): the document itself is asked. If the word is written with the hyphen
 * elsewhere it is kept; otherwise, the usual case, the word was broken and is joined.
 */
export function joinLines(lines: string[], words: Set<string>): string {
  return lines.reduce((acc, s) => {
    if (!acc) return s;
    const m = /([\p{L}\p{N}-]+)-$/u.exec(acc), n = /^[\p{Ll}\p{N}][\p{L}\p{N}]*/u.exec(s);
    if (!m || !n) return `${acc} ${s}`;
    const a = m[1].toLocaleLowerCase('tr'), b = n[0].toLocaleLowerCase('tr');
    return words.has(`${a}-${b}`) && !words.has(`${a}${b}`) ? acc + s : acc.slice(0, -1) + s;
  }, '');
}

/** Headings, paragraphs, lists and tables of the whole document, in reading order. */
export async function documentStructure(engine: Engine | undefined, bytes: Uint8Array, pages?: string): Promise<DocBlock[]> {
  const { pages: pts, headingLevel } = await analysePages(engine, bytes, pages);
  const out: DocBlock[] = [];
  const words = vocabulary(pts.flatMap((p) => p.lines.map((l) => l.text)));
  pts.forEach((pa, pi) => {
    const { pt, lines } = pa;
    if (pi > 0) out.push({ type: 'pagebreak', page: pt.page });
    for (const b of pageLayout(pa, headingLevel)) {
      if (b.type === 'table') out.push({ type: 'table', rows: b.table.rows, page: pt.page });
      else if (b.type === 'heading') out.push({ type: 'heading', level: b.level, text: joinLines(b.lines.map((k) => lines[k].text.replace(/\t/g, ' ')), words), page: pt.page });
      else if (b.type === 'paragraph') {
        const ls = b.lines.map((k) => lines[k]);
        const txt = joinLines(ls.map((l) => l.text.replace(/\t/g, ' ')), words);
        out.push({ type: 'paragraph', text: txt, page: pt.page, bold: ls.every((l) => l.bold) || undefined, italic: ls.every((l) => l.italic) || undefined, list: b.list || undefined });
      }
    }
  });
  return out;
}

/* ------------------------------------------------------------------ writers */

export function toMarkdown(blocks: DocBlock[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    if (b.type === 'heading') out.push(`${'#'.repeat(b.level)} ${b.text}`);
    else if (b.type === 'paragraph') out.push(b.bold ? `**${b.text}**` : b.italic ? `*${b.text}*` : b.list ? b.text.replace(/^[•▪◦–*]\s*/, '- ') : b.text);
    else if (b.type === 'table') out.push(tableMarkdown(b.rows));
    else out.push('---');
  }
  return out.join('\n\n') + '\n';
}

export function tableMarkdown(rows: string[][]): string {
  if (!rows.length) return '';
  // (text of the document is text: a viewer that runs HTML must not take it for a tag)
  const cell = (s: string) => s.replace(/\n/g, ' ').replace(/\\(?=\|)/g, '\\\\').replace(/\|/g, '\\|').replace(/<(?=[a-z/!?])/gi, '&lt;');
  const [head, ...rest] = rows;
  return [`| ${head.map(cell).join(' | ')} |`, `|${head.map(() => ' --- ').join('|')}|`, ...rest.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n');
}

export function toHtml(blocks: DocBlock[], title = 'Document'): string {
  const body = blocks.map((b) => {
    if (b.type === 'heading') return `<h${b.level}>${esc(b.text)}</h${b.level}>`;
    if (b.type === 'paragraph') { const t = esc(b.text); return `<p>${b.bold ? `<strong>${t}</strong>` : b.italic ? `<em>${t}</em>` : t}</p>`; }
    if (b.type === 'table') return `<table>\n${b.rows.map((r, i) => `<tr>${r.map((c) => (i === 0 ? `<th>${esc(c)}</th>` : `<td>${esc(c)}</td>`)).join('')}</tr>`).join('\n')}\n</table>`;
    return '<hr class="page">';
  }).join('\n');
  return `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>${esc(title)}</title>\n<style>body{font-family:system-ui,sans-serif;max-width:52em;margin:2em auto;line-height:1.5;padding:0 1em}table{border-collapse:collapse;margin:1em 0}td,th{border:1px solid #bbb;padding:4px 8px;text-align:left}th{background:#f2f4f7}hr.page{border:none;border-top:1px dashed #ccc;margin:2em 0}</style>\n</head><body>\n${body}\n</body></html>\n`;
}

export function toCsv(rows: string[][], sep = ','): string {
  // A spreadsheet runs a cell that begins like a formula. The text comes from a document anyone may have made, so
  // such a cell gets the apostrophe that marks it as text (a number with its sign stays a number).
  // (also after a semicolon or a tab inside a cell: that is where a spreadsheet of another country parts its cells)
  const plain = (t: string) => { const s = t.length > 1 ? t.replace(/([;\t]\s{0,20})(?=[=@\uff1d\uff20]|[+-][^;\t]{0,200}[(!|])/g, "$1'") : t; return /^\s*[=@\uff1d\uff20]/.test(s) || (/^\s*[+-]/.test(s) && /[(!|]/.test(s)) || /^[\t\r]/.test(s) ? `'${s}` : s; };
  const q = (t: string, s = plain(t)) => (/[",;\n\r\t]/.test(s) || s.includes(sep) ? `"${s.replace(/"/g, '""')}"` : s);
  return rows.map((r) => r.map((c) => q(c)).join(sep)).join('\r\n') + '\r\n';
}

/** Which sign is the decimal sign: comma ("1.234,56") or point ("1,234.56"). */
export type NumberStyle = 'comma' | 'point';

/** A cell read as a number: its value and the Excel format that shows it the way it was written. */
export interface NumberCell { value: number; format: string }

/**
 * Read a cell as a number, without changing what it says.
 *  - not a number: text, and what a number cell could not show again: a leading zero ("007", a phone
 *    or account number), a plus sign, more than 15 digits (a number cell keeps only 15);
 *  - 'ambiguous': "1,234" or "1.234", which is one thousand or one and a bit depending on the decimal
 *    sign in use. `style` (taken from the other numbers around it) settles it.
 */
export function readNumber(s: string, style?: NumberStyle): NumberCell | 'ambiguous' | undefined {
  const m = /^(%)?\s*(₺|\$|€|£)?\s*([-+−]?[\d.,]+)\s*(₺|\$|€|£|TL|USD|EUR)?\s*(%)?$/i.exec(s.trim().replace(/\u00a0/g, ' '));
  if (!m) return undefined;
  const [, p1, c1, body, c2, p2] = m;
  if ((c1 && c2) || (p1 && p2) || ((p1 || p2) && (c1 || c2))) return undefined;
  const neg = /^[-−]/.test(body);
  const bare = /^[-+−]?\.\d/.test(body); // .750 as written in inches
  const v = body.replace(/^[-+−]/, '').replace(/^(?=\.\d)/, '0');
  if (body.startsWith('+') || /^0\d/.test(v) || (bare && v.indexOf('.', 2) > 0) || v.replace(/\D/g, '').length > 15) return undefined;
  let int: string, dec = '', grouped = false;
  const shape = (decimal: ',' | '.') => {
    const group = decimal === ',' ? '\\.' : ',';
    const mm = new RegExp(`^(\\d{1,3}(?:${group}\\d{3})+|\\d+)(?:\\${decimal}(\\d+))?$`).exec(v);
    return mm ? { int: mm[1].replace(/[.,]/g, ''), dec: mm[2] ?? '', grouped: /[.,]/.test(mm[1]) } : undefined;
  };
  const comma = shape(','), point = shape('.');
  if (/^\d+$/.test(v)) { int = v; }
  else if (comma && point) {
    // "1,234" / "1.234": both readings are well formed
    const r = style === 'comma' ? comma : style === 'point' ? point : undefined;
    if (!r) return 'ambiguous';
    ({ int, dec, grouped } = r);
  } else if (comma || point) ({ int, dec, grouped } = (comma ?? point)!);
  else return undefined;
  let value = Number(`${int}${dec ? `.${dec}` : ''}`);
  if (!Number.isFinite(value)) return undefined;
  if (neg) value = -value;
  const pct = !!(p1 || p2);
  let format = `${grouped ? '#,##0' : bare ? '' : '0'}${dec ? `.${'0'.repeat(dec.length)}` : ''}`;
  if (pct) { value = Number((value / 100).toPrecision(15)); format += '%'; }
  else if (c1) format = `"${c1}"${format}`;
  else if (c2) format = `${format} "${c2}"`;
  else if (!grouped && !dec) format = '';
  return { value, format };
}

/** The decimal sign a set of cells uses, from those that can only be read one way. */
export function numberStyle(cells: string[]): NumberStyle | undefined {
  let comma = 0, point = 0;
  for (const c of cells) {
    if (readNumber(c) === 'ambiguous' || !/[.,]/.test(c)) continue;
    const a = readNumber(c, 'comma'), b = readNumber(c, 'point');
    if (!a || !b || a === 'ambiguous' || b === 'ambiguous' || a.value !== b.value) continue;
    // read the same either way, so it could only be read one way: which one?
    if (/,\d+\D*$/.test(c.trim()) && !/,\d{3}\D*$/.test(c.trim()) || /\.\d{3},/.test(c) || /^\D*\d{1,3}(\.\d{3}){2,}\D*$/.test(c.trim())) comma++;
    else point++;
  }
  return comma > point ? 'comma' : point > comma ? 'point' : undefined;
}

/** "1.234,56" / "1,234.56" / "%12" → number, else undefined (also for what cannot be told: "1,234") */
export function parseNumber(s: string, style?: NumberStyle): number | undefined {
  const r = readNumber(s, style);
  return r && r !== 'ambiguous' ? r.value : undefined;
}

const colName = (i: number): string => (i < 26 ? String.fromCharCode(65 + i) : colName(Math.floor(i / 26) - 1) + String.fromCharCode(65 + (i % 26)));

/** Minimal valid .xlsx: one sheet per table, numbers stored as numbers, first row bold. */
/**
 * One sheet per table. A workbook of many sheets begins with a list of them (the page, the table's name
 * on the page, its size), each line a link to its sheet: tabs alone do not lead to table 900 of 3000.
 */
export function tableSheets(tables: Table[]): XlsxSheet[] {
  const sheets: XlsxSheet[] = tables.map((t, i) => ({ name: `p${t.page} table ${i + 1}`, rows: t.rows, merges: t.merges }));
  if (tables.length < 10) return sheets;
  const list: XlsxSheet = { name: 'Tables', rows: [['Sheet', 'Page', 'Table', 'Rows', 'Columns'], ...tables.map((t, i) => [sheets[i].name, String(t.page), t.title ?? '', String(t.rows.length), String(t.columns)])], links: tables.map((_, i) => ({ cell: `A${i + 2}`, sheet: i + 1 })) };
  return [list, ...sheets];
}

export interface XlsxSheet { name: string; rows: string[][]; /** cells over several rows or columns: first row, first column, last row, last column */ merges?: [number, number, number, number][]; /** cells that lead to another sheet (its index in the list) */ links?: { cell: string; sheet: number }[] }

export function toXlsx(sheets: XlsxSheet[], report?: { asText?: string[] }): Uint8Array {
  // the decimal sign: what the column shows, else the sheet, else the whole file
  const body = (rows: string[][]) => rows.slice(1).flat().filter(Boolean);
  const all = numberStyle(sheets.flatMap((s) => body(s.rows)));
  const formats: string[] = [];
  const styleOf = (format: string) => { if (!format) return ''; let k = formats.indexOf(format); if (k < 0) k = formats.push(format) - 1; return ` s="${k + 3}"`; };
  const unsure: string[] = [];
  if (!sheets.length) sheets = [{ name: 'Sheet1', rows: [] }];
  const used = new Set<string>();
  const names = sheets.map((s, i) => {
    let n = (s.name || `Sheet${i + 1}`).replace(/[\\/?*[\]:]/g, ' ').slice(0, 31).trim() || `Sheet${i + 1}`;
    while (used.has(n.toLowerCase())) n = `${n.slice(0, 28)} ${i + 1}`;
    used.add(n.toLowerCase());
    return n;
  });
  const files: Record<string, string> = {
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${names.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${names.map((n, i) => `<sheet name="${esc(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${names.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${names.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf></cellXfs></styleSheet>`,
  };
  sheets.forEach((s, i) => {
    const sheetStyle = numberStyle(body(s.rows)) ?? all;
    // (one cell of a column against the rest of the sheet is a slip of the pen: "55,00" among 45,500 and 61,000)
    const styles = (s.rows[0] ?? []).map((_, c) => {
      const col = s.rows.slice(1).map((r) => r[c] ?? ''), own = numberStyle(col);
      return !own || (sheetStyle && own !== sheetStyle && col.filter((x) => numberStyle([x]) === own).length < 2) ? sheetStyle : own;
    });
    const widths = (s.rows[0] ?? []).map((_, c) => Math.min(60, Math.max(8, ...s.rows.map((r, ri) => (s.merges?.some((m) => m[0] === ri && m[1] === c && m[3] > c) ? 0 : Math.max(...(r[c] ?? '').split('\n').map((x) => x.length)) + 2)))));
    const rowsXml = s.rows.map((r, ri) => `<row r="${ri + 1}">${r.map((v, ci) => {
      if (v === '' || v == null) return '';
      const ref = `${colName(ci)}${ri + 1}`;
      const st = ri === 0 ? ' s="1"' : v.includes('\n') ? ' s="2"' : '';
      const num = ri === 0 ? undefined : readNumber(v, styles[ci]);
      if (num === 'ambiguous') unsure.push(v);
      return num && num !== 'ambiguous' ? `<c r="${ref}"${styleOf(num.format)}><v>${num.value}</v></c>` : `<c r="${ref}" t="inlineStr"${st}><is><t xml:space="preserve">${esc(v.slice(0, 32767).replace(/_(?=x[0-9a-f]{4}_)/gi, '_x005F_')) /* the most a cell may hold; Excel refuses a file with more */}</t></is></c>`;
    }).join('')}</row>`).join('');
    files[`xl/worksheets/sheet${i + 1}.xml`] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${widths.length ? `<cols>${widths.map((w, c) => `<col min="${c + 1}" max="${c + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>` : ''}<sheetData>${rowsXml}</sheetData>${s.merges?.length ? `<mergeCells count="${s.merges.length}">${s.merges.map(([a, b, c, d]) => `<mergeCell ref="${colName(b)}${a + 1}:${colName(d)}${c + 1}"/>`).join('')}</mergeCells>` : ''}${s.links?.length ? `<hyperlinks>${s.links.map((l) => `<hyperlink ref="${l.cell}" location="${esc(`'${names[l.sheet].replace(/'/g, "''")}'!A1`)}"/>`).join('')}</hyperlinks>` : ''}</worksheet>`;
  });
  // number formats: a number looks the way it was written (decimals, thousands, %, currency)
  if (formats.length) files['xl/styles.xml'] = files['xl/styles.xml']
    .replace('<fonts count="2">', () => `<numFmts count="${formats.length}">${formats.map((f, k) => `<numFmt numFmtId="${164 + k}" formatCode="${esc(f)}"/>`).join('')}</numFmts><fonts count="2">`)
    .replace(/<cellXfs count="3">(.*?)<\/cellXfs>/, (_, x) => `<cellXfs count="${3 + formats.length}">${x}${formats.map((_f, k) => `<xf numFmtId="${164 + k}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`).join('')}</cellXfs>`);
  if (report) report.asText = unsure;
  return zip(files);
}
