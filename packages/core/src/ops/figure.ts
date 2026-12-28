/*
 * Figures: charts and drawings with lettering of their own (the numbers at an axis, the names of parts).
 * That lettering is no text of the page: read as lines it makes false columns and tables, and pushes the
 * text round the figure away. A figure is therefore kept as one picture, its lettering with it.
 */
import type { PagePixels, PageText, Rect, TextItem } from '../engine.js';

export interface Figure { rect: Rect; items: TextItem[] }

const right = (r: Rect) => r.x + r.width, bottom = (r: Rect) => r.y + r.height;
const CAPTION = /^\s*(fig|abb|image|picture|chart|graph|table|tab\b|photo|source|note|\u015fekil|sekil|resim|tablo|grafik|foto|harita|kaynak|not:|\([a-z]\)\s*\p{L}{3,})/iu;

/** Drawing that is neither a straight line along the page nor a field of one colour, and how widely it lies over the area. */
function strokes(p: PagePixels, r: Rect): { share: number; w: number; h: number } {
  const s = p.scale, x0 = Math.max(0, Math.floor(r.x * s)), y0 = Math.max(0, Math.floor(r.y * s)), x1 = Math.min(p.width, Math.ceil(right(r) * s)), y1 = Math.min(p.height, Math.ceil(bottom(r) * s));
  const W = x1 - x0, H = y1 - y0, long = Math.max(5, Math.round(7 * s)), G = 24;
  if (W < 8 || H < 8) return { share: 0, w: 0, h: 0 };
  const at = (x: number, y: number) => { const i = ((y0 + y) * p.width + x0 + x) * 4; return (p.data[i] << 16) | (p.data[i + 1] << 8) | p.data[i + 2]; };
  const near = (a: number, b: number) => Math.abs((a >> 16) - (b >> 16)) + Math.abs(((a >> 8) & 255) - ((b >> 8) & 255)) + Math.abs((a & 255) - (b & 255)) < 40;
  const flat = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0, a = 0; x <= W; x++) if (x === W || (x && !near(at(x, y), at(x - 1, y)))) { if (x - a >= long) flat.fill(1, y * W + a, y * W + x); a = x; }
  for (let x = 0; x < W; x++) for (let y = 0, a = 0; y <= H; y++) if (y === H || (y && !near(at(x, y), at(x, y - 1)))) { if (y - a >= long) for (let k = a; k < y; k++) flat[k * W + x] = 1; a = y; }
  let n = 0;
  const cols = new Set<number>(), rows = new Set<number>();
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (!flat[y * W + x] && !near(at(x, y), 0xffffff)) { n++; cols.add(Math.floor((x * G) / W)); rows.add(Math.floor((y * G) / H)); }
  return { share: n / (W * H), w: cols.size / G, h: rows.size / G };
}

/** `bare`: the page drawn without its text; `areas`: where something is drawn on it; `keep`: areas that are known to be something else (tables with lines). */
export function findFigures(pt: PageText, bare: PagePixels, areas: Rect[], keep: () => Rect[] = () => [], why?: (reason: string, at: Rect) => void): Figure[] {
  const items = pt.items.filter((i) => i.str.trim() && i.fontSize > 0), out: Figure[] = [];
  let tables: Rect[] | undefined;
  if (!items.length || items.length > 8000) return out;
  const sizes = new Map<number, number>();
  for (const i of items) { const s = Math.round(i.fontSize * 2) / 2; sizes.set(s, (sizes.get(s) ?? 0) + i.str.length); }
  const body = Math.max(6, Math.min(16, [...sizes].sort((a, b) => b[1] - a[1])[0][0]));
  // what is written on one line without a wide gap
  const base = (i: TextItem) => i.baseline ?? i.y + i.height * 0.8;
  const lines: { items: TextItem[]; rect: Rect; text: string; words: number; turned: boolean }[] = [];
  const sorted = [...items].sort((a, b) => Math.round(base(a) - base(b)) || a.x - b.x);
  for (let k = 0; k < sorted.length;) {
    let e = k + 1;
    while (e < sorted.length && !sorted[e].angle && !sorted[k].angle && Math.abs(base(sorted[e]) - base(sorted[k])) < sorted[k].fontSize * 0.45) e++;
    const row = sorted.slice(k, e).sort((a, b) => a.x - b.x);
    let cur: TextItem[] = [];
    const push = () => {
      if (!cur.length) return;
      const x = Math.min(...cur.map((i) => i.x)), y = Math.min(...cur.map((i) => i.y)), text = cur.map((i, n) => (n && i.x - right(cur[n - 1]) > i.fontSize * 0.12 ? ' ' : '') + i.str).join('').trim();
      lines.push({ items: cur, rect: { x, y, width: Math.max(...cur.map(right)) - x, height: Math.max(...cur.map(bottom)) - y }, text, words: (text.match(/\p{L}{2,}/gu) ?? []).length, turned: !!cur[0].angle });
      cur = [];
    };
    for (const i of row) { if (cur.length && i.x - right(cur[cur.length - 1]) > i.fontSize * 1.2) push(); cur.push(i); }
    push();
    k = e;
  }
  if (lines.length > 2500) return out;
  const mid = (r: Rect) => [r.x + r.width / 2, r.y + r.height / 2], within = (o: Rect, r: Rect, by = 1) => { const [x, y] = mid(r); return x > o.x - by && x < right(o) + by && y > o.y - by && y < bottom(o) + by; };
  for (const a of [...areas].sort((p, q) => q.width * q.height - p.width * p.height).slice(0, 40)) {
    if (a.width < 45 || a.height < 40 || a.width * a.height > pt.width * pt.height * 0.8) continue;
    if (out.some((f) => within(f.rect, a))) continue;
    const not = (reason: string) => why?.(reason, a);
    const s = strokes(bare, a);
    if (s.share < 0.0008 || s.w < 0.4 || s.h < 0.4) { not(`plain ${s.share.toFixed(4)} ${s.w.toFixed(2)} ${s.h.toFixed(2)}`); continue; }
    if (s.share < 0.12 && (tables ??= keep()).some((t) => within(t, a, 3) || within(a, t, 3))) { not('a table'); continue; }
    let r = { ...a };
    const own = new Set(lines.filter((l) => within(a, l.rect)));
    // sentences on a picture are text
    if ([...own].some((l) => l.words >= 7) || [...own].reduce((n, l) => n + l.words, 0) > 90) { not('text on it'); continue; }
    // the lettering round it, from the nearest outwards
    for (let round = 0; round < 6; round++) {
      let more = false;
      for (const l of lines) {
        if (own.has(l) || CAPTION.test(l.text) || l.words > 5 || l.rect.height > body * 1.8 && !l.turned) continue;
        const q = l.rect, dx = Math.max(q.x - right(r), r.x - right(q)), dy = Math.max(q.y - bottom(r), r.y - bottom(q)), [x, y] = mid(q);
        const number = /^[\s\d.,+\-\u2212\u2013%$\u20ac\u00b0\u00d7^eE()/:]+$/.test(l.text), size = l.items[0].fontSize;
        if (dx > size * 1.6 || dy > size * 1.8) continue;
        const beside = dx > 0 && dy < 0 && dx < size * (number ? 1.6 : 1.1) && y > a.y - size && y < bottom(a) + size;
        const over = y < r.y + r.height / 2, name = !number && l.words <= 5 && Math.abs(x - (a.x + a.width / 2)) < a.width * 0.08 && q.width < a.width * 0.7 && !lines.some((o) => o !== l && o.words >= 4 && o.rect.x < right(q) && right(o.rect) > q.x && (over ? o.rect.y < q.y && q.y - bottom(o.rect) < size : o.rect.y > q.y && o.rect.y - bottom(q) < size * 0.6 && !CAPTION.test(o.text)));
        const under = dy > -size * 0.4 && dy < size * (name ? 1.8 : number ? 1.4 : 1) && x > a.x - size && x < right(a) + size;
        // (a short line of the text over or under it is none of its letters: those are centred on it, or small)
        const centred = Math.abs(x - (a.x + a.width / 2)) < a.width * 0.08 || size < body * 0.93 || (number && !over);
        const lone = !lines.some((o) => o !== l && !own.has(o) && !o.turned && o.words >= 4 && Math.abs(base(o.items[0]) - base(l.items[0])) < size * 0.4 && Math.max(o.rect.x, q.x) - Math.min(right(o.rect), right(q)) < size * 3);
        if (!lone || !((beside && (number || l.turned || q.width < a.width * 0.5)) || (under && centred) || (dx < 0 && dy < 0))) continue;
        own.add(l); more = true;
        const x0 = Math.min(r.x, q.x), y0 = Math.min(r.y, q.y);
        r = { x: x0, y: y0, width: Math.max(right(r), right(q)) - x0, height: Math.max(bottom(r), bottom(q)) - y0 };
      }
      if (!more) break;
    }
    // (a photograph without a word on it needs nothing of this)
    if (!own.size) { not('no lettering'); continue; }
    // whatever text of the page it would cover
    if (lines.some((l) => !own.has(l) && l.rect.x < right(r) - 2 && right(l.rect) > r.x + 2 && l.rect.y < bottom(r) - l.rect.height * 0.4 && bottom(l.rect) > r.y + l.rect.height * 0.4)) { not('text in it'); continue; }
    // parts of one figure that stand in it
    for (const f of out.filter((f) => within(r, f.rect))) { f.items.forEach((i) => own.add({ items: [i], rect: i, text: i.str, words: 0, turned: false })); out.splice(out.indexOf(f), 1); const x0 = Math.min(r.x, f.rect.x), y0 = Math.min(r.y, f.rect.y); r = { x: x0, y: y0, width: Math.max(right(r), right(f.rect)) - x0, height: Math.max(bottom(r), bottom(f.rect)) - y0 }; }
    out.push({ rect: r, items: [...own].flatMap((l) => l.items) });
  }
  // parts that stand close together with nothing between them are one figure
  for (let i = 0; i < out.length; i++) for (let j = i + 1; j < out.length; j++) {
    const a = out[i].rect, b = out[j].rect, x0 = Math.min(a.x, b.x), y0 = Math.min(a.y, b.y), u = { x: x0, y: y0, width: Math.max(right(a), right(b)) - x0, height: Math.max(bottom(a), bottom(b)) - y0 };
    const dx = Math.max(a.x, b.x) - Math.min(right(a), right(b)), dy = Math.max(a.y, b.y) - Math.min(bottom(a), bottom(b));
    if (!((dx < 0 && dy < 0) || (dx < body * 2.5 && dy < -0.6 * Math.min(a.height, b.height)) || (dy < body * 1.2 && dx < -0.6 * Math.min(a.width, b.width)))) continue;
    const own = new Set([...out[i].items, ...out[j].items]);
    if (items.some((q) => !own.has(q) && within(u, q, 0))) continue;
    out[i] = { rect: u, items: [...own] }; out.splice(j, 1); i = -1; break;
  }
  return out;
}
