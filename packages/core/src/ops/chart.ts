/*
 * Office charts (DrawingML chart parts: word/charts, ppt/charts, xl/charts) → vector drawing.
 * The parser reads the cached values Office stores in the chart part, so no spreadsheet
 * evaluation is needed. Drawn types: column / bar (clustered, stacked, 100 %), line, area,
 * pie, doughnut, scatter (and radar / bubble approximated as line / scatter).
 */
import { PDFFont, PDFPage, rgb } from '@cantoo/pdf-lib';
import { attr, find, findAll, kid, kids, local, textOf, XNode } from './binary.js';
import { safeColor } from './layout.js';

export interface ChartSeries { name: string; values: (number | null)[]; x?: (number | null)[]; color?: string; pointColors?: (string | undefined)[] }
export interface ChartSpec {
  type: 'column' | 'bar' | 'line' | 'area' | 'pie' | 'doughnut' | 'scatter';
  title?: string;
  categories: string[];
  series: ChartSeries[];
  grouping?: 'clustered' | 'stacked' | 'percentStacked';
  /** a second chart type drawn on the same axes (e.g. columns + line) */
  overlay?: ChartSpec;
  legend?: boolean;
  numberFormat?: string;
}

const PALETTE = ['#4472C4', '#ED7D31', '#A5A5A5', '#FFC000', '#5B9BD5', '#70AD47', '#264478', '#9E480E', '#636363', '#997300'];

/* ------------------------------------------------------------------ parsing */

const ptValues = (cache: XNode | undefined): (string | undefined)[] => {
  if (!cache) return [];
  const count = Number(attr(kid(cache, 'ptCount'), 'val') ?? 0);
  const out: (string | undefined)[] = new Array(count).fill(undefined);
  for (const pt of kids(cache, 'pt')) out[Number(attr(pt, 'idx') ?? 0)] = textOf(kid(pt, 'v'));
  return out;
};

/** Values of a c:cat / c:val / c:xVal / c:yVal / c:tx node, from its cache or literal. */
function refValues(n: XNode | undefined): (string | undefined)[] {
  if (!n) return [];
  const multi = find(n, 'multiLvlStrCache');
  if (multi) {
    // innermost level first: use it, prefixed by outer levels where present
    const lvls = kids(multi, 'lvl').map((l) => {
      const arr: (string | undefined)[] = [];
      for (const pt of kids(l, 'pt')) arr[Number(attr(pt, 'idx') ?? 0)] = textOf(kid(pt, 'v'));
      return arr;
    });
    return lvls[0] ?? [];
  }
  const cache = find(n, 'strCache') ?? find(n, 'numCache') ?? find(n, 'strLit') ?? find(n, 'numLit');
  if (cache) return ptValues(cache);
  const v = kid(n, 'v');
  return v ? [textOf(v)] : [];
}

const colorOf = (spPr: XNode | undefined): string | undefined => {
  const fill = kid(spPr, 'solidFill') ?? kid(kid(spPr, 'ln'), 'solidFill');
  const c = kid(fill, 'srgbClr');
  return c ? `#${attr(c, 'val')}` : undefined;
};

function richText(n: XNode | undefined): string | undefined {
  if (!n) return undefined;
  const paras = findAll(n, 'p').map((p) => findAll(p, 't').map(textOf).join('')).filter(Boolean);
  if (paras.length) return paras.join(' ');
  const v = refValues(kid(n, 'tx'))[0];
  return v || undefined;
}

const TYPE: Record<string, ChartSpec['type']> = {
  barChart: 'column', bar3DChart: 'column', lineChart: 'line', line3DChart: 'line', stockChart: 'line', radarChart: 'line',
  areaChart: 'area', area3DChart: 'area', pieChart: 'pie', pie3DChart: 'pie', ofPieChart: 'pie', doughnutChart: 'doughnut',
  scatterChart: 'scatter', bubbleChart: 'scatter',
};

/** Parse a chart part (the root c:chartSpace). */
export function parseChart(space: XNode | undefined): ChartSpec | undefined {
  const chart = kid(space, 'chart');
  const plot = kid(chart, 'plotArea');
  if (!plot) return undefined;
  const specs: ChartSpec[] = [];
  for (const g of kids(plot)) {
    const t = TYPE[local(g.tag)];
    if (!t) continue;
    let type = t;
    if (type === 'column' && attr(kid(g, 'barDir'), 'val') === 'bar') type = 'bar';
    const grouping = attr(kid(g, 'grouping'), 'val');
    const series: ChartSeries[] = [];
    let categories: string[] = [];
    for (const s of kids(g, 'ser')) {
      const idx = series.length + specs.reduce((n, x) => n + x.series.length, 0);
      const name = refValues(kid(s, 'tx'))[0] ?? `Series ${idx + 1}`;
      const yNode = kid(s, 'val') ?? kid(s, 'yVal');
      const values = refValues(yNode).map((v) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Number(v)));
      const catNode = kid(s, 'cat') ?? kid(s, 'xVal');
      const cats = refValues(catNode).map((v) => v ?? '');
      if (cats.length > categories.length) categories = cats;
      const x = type === 'scatter' ? cats.map((v) => (v === '' || Number.isNaN(Number(v)) ? null : Number(v))) : undefined;
      const pointColors: (string | undefined)[] = [];
      for (const dp of kids(s, 'dPt')) pointColors[Number(attr(kid(dp, 'idx'), 'val') ?? 0)] = colorOf(kid(dp, 'spPr'));
      series.push({ name, values, x, color: colorOf(kid(s, 'spPr')), pointColors: pointColors.length ? pointColors : undefined });
    }
    if (!series.length) continue;
    if (!categories.length) categories = series[0].values.map((_, i) => String(i + 1));
    specs.push({ type, series, categories, grouping: grouping === 'stacked' || grouping === 'percentStacked' ? grouping : undefined });
  }
  if (!specs.length) return undefined;
  const main = specs[0];
  if (specs[1] && main.type !== 'pie' && main.type !== 'doughnut' && specs[1].type !== 'pie') main.overlay = specs[1];
  // title: explicit, or the single series name (as Office shows it)
  const deleted = attr(kid(chart, 'autoTitleDeleted'), 'val') === '1';
  const t = kid(chart, 'title');
  main.title = t ? richText(kid(t, 'tx')) ?? (main.series.length === 1 ? main.series[0].name : undefined) : !deleted && main.series.length === 1 && (main.type === 'pie' || main.type === 'doughnut') ? main.series[0].name : undefined;
  main.legend = !!kid(chart, 'legend');
  main.numberFormat = attr(find(plot, 'numFmt'), 'formatCode');
  return main;
}

/* ------------------------------------------------------------------ drawing */

function niceStep(range: number, ticks = 5) {
  const raw = range / ticks;
  const mag = 10 ** Math.floor(Math.log10(raw || 1));
  const n = raw / mag;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * mag;
}

function fmtNum(v: number, percent = false, format?: string): string {
  if (percent || /%$/.test(format ?? '')) return `${Math.round(v * (percent ? 1 : 100))}%`;
  const abs = Math.abs(v);
  const s = abs >= 1e9 ? `${+(v / 1e9).toFixed(1)}B` : abs >= 1e6 ? `${+(v / 1e6).toFixed(1)}M` : abs >= 1e4 ? `${+(v / 1e3).toFixed(1)}K` : `${+v.toFixed(abs < 1 ? 2 : abs < 10 ? 1 : 0)}`;
  return s;
}

const colorFor = (s: ChartSeries, i: number) => s.color ?? PALETTE[i % PALETTE.length];

/** Draw a chart into a box given in top-down page coordinates. */
export function drawChart(page: PDFPage, font: PDFFont, spec: ChartSpec, box: { x: number; top: number; w: number; h: number }) {
  const H = page.getHeight();
  const Y = (y: number) => H - y;
  const txt = (s: string, x: number, y: number, size: number, o: { align?: 'left' | 'center' | 'right'; color?: string } = {}) => {
    let w = 0;
    try { w = font.widthOfTextAtSize(s, size); } catch { return; }
    const dx = o.align === 'center' ? -w / 2 : o.align === 'right' ? -w : 0;
    try { page.drawText(s, { x: x + dx, y: Y(y), size, font, color: safeColor(o.color ?? '#404040') }); } catch { /* glyph missing */ }
  };
  const width = (s: string, size: number) => { try { return font.widthOfTextAtSize(s, size); } catch { return s.length * size * 0.5; } };
  page.drawRectangle({ x: box.x, y: Y(box.top + box.h), width: box.w, height: box.h, color: rgb(1, 1, 1), borderColor: rgb(0.85, 0.85, 0.85), borderWidth: 0.5 });
  const fs = Math.max(6, Math.min(9, box.h / 28));
  let top = box.top + 6, bottom = box.top + box.h - 6;
  const left0 = box.x + 6, right0 = box.x + box.w - 6;
  if (spec.title) { txt(spec.title, box.x + box.w / 2, top + fs * 1.4, fs * 1.35, { align: 'center', color: '#202020' }); top += fs * 2.2; }
  const all = [spec, ...(spec.overlay ? [spec.overlay] : [])];
  const pie = spec.type === 'pie' || spec.type === 'doughnut';
  // legend at the bottom
  const legendItems = pie ? spec.categories.map((c, i) => ({ name: c, color: spec.series[0].pointColors?.[i] ?? PALETTE[i % PALETTE.length] }))
    : all.flatMap((s, si) => s.series.map((x, i) => ({ name: x.name, color: colorFor(x, i + (si ? spec.series.length : 0)) })));
  if ((spec.legend ?? true) && legendItems.length > (pie ? 0 : 1)) {
    const rows: { name: string; color: string }[][] = [[]];
    let lw = 0;
    for (const it of legendItems) {
      const w = width(it.name, fs) + fs * 2.2;
      if (lw + w > right0 - left0 && rows[rows.length - 1].length) { rows.push([]); lw = 0; }
      rows[rows.length - 1].push(it); lw += w;
    }
    const rh = fs * 1.5;
    let ly = bottom - rows.length * rh + fs;
    for (const row of rows.slice(0, 3)) {
      const tw = row.reduce((n, it) => n + width(it.name, fs) + fs * 2.2, 0);
      let lx = box.x + (box.w - tw) / 2;
      for (const it of row) {
        page.drawRectangle({ x: lx, y: Y(ly), width: fs * 0.8, height: fs * 0.8, color: safeColor(it.color) });
        txt(it.name, lx + fs * 1.1, ly, fs);
        lx += width(it.name, fs) + fs * 2.2;
      }
      ly += rh;
    }
    bottom -= Math.min(3, rows.length) * rh + fs * 0.3;
  }

  if (pie) {
    const s = spec.series[0];
    const vals = s.values.map((v) => Math.max(0, v ?? 0));
    const total = vals.reduce((a, b) => a + b, 0) || 1;
    const r = Math.max(5, Math.min(right0 - left0, bottom - top) / 2 - 4);
    const cx = (left0 + right0) / 2, cy = (top + bottom) / 2;
    let a0 = -Math.PI / 2;
    vals.forEach((v, i) => {
      if (!v) return;
      const a1 = a0 + (v / total) * Math.PI * 2;
      const large = a1 - a0 > Math.PI ? 1 : 0;
      const p = (a: number, rr: number) => `${(Math.cos(a) * rr).toFixed(2)} ${(Math.sin(a) * rr).toFixed(2)}`;
      const ri = spec.type === 'doughnut' ? r * 0.5 : 0;
      const path = vals.filter(Boolean).length === 1
        ? `M ${p(0, r)} A ${r} ${r} 0 1 1 ${p(Math.PI, r)} A ${r} ${r} 0 1 1 ${p(0, r)} Z`
        : ri ? `M ${p(a0, r)} A ${r} ${r} 0 ${large} 1 ${p(a1, r)} L ${p(a1, ri)} A ${ri} ${ri} 0 ${large} 0 ${p(a0, ri)} Z`
          : `M 0 0 L ${p(a0, r)} A ${r} ${r} 0 ${large} 1 ${p(a1, r)} Z`;
      page.drawSvgPath(path, { x: cx, y: Y(cy), color: safeColor(s.pointColors?.[i] ?? PALETTE[i % PALETTE.length]), borderColor: rgb(1, 1, 1), borderWidth: 0.8 });
      const mid = (a0 + a1) / 2, pct = v / total;
      if (pct >= 0.04) txt(`${Math.round(pct * 100)}%`, cx + Math.cos(mid) * (ri ? (r + ri) / 2 : r * 0.62), cy + Math.sin(mid) * (ri ? (r + ri) / 2 : r * 0.62) + fs * 0.35, fs, { align: 'center', color: '#ffffff' });
      a0 = a1;
    });
    if (spec.type === 'doughnut') page.drawCircle({ x: cx, y: Y(cy), size: r * 0.5, color: rgb(1, 1, 1) });
    return;
  }

  // value range over every drawn group
  const horizontal = spec.type === 'bar';
  let vmin = 0, vmax = 0;
  let xmin = Infinity, xmax = -Infinity;
  for (const g of all) {
    const n = Math.max(...g.series.map((s) => s.values.length), 0);
    if (g.grouping === 'percentStacked') { vmax = Math.max(vmax, 100); continue; }
    if (g.grouping === 'stacked' && (g.type === 'column' || g.type === 'bar' || g.type === 'area' || g.type === 'line')) {
      for (let i = 0; i < n; i++) {
        let pos = 0, neg = 0;
        for (const s of g.series) { const v = s.values[i] ?? 0; if (v >= 0) pos += v; else neg += v; }
        vmax = Math.max(vmax, pos); vmin = Math.min(vmin, neg);
      }
    } else for (const s of g.series) for (const v of s.values) if (v !== null) { vmax = Math.max(vmax, v); vmin = Math.min(vmin, v); }
    if (g.type === 'scatter') for (const s of g.series) for (const v of s.x ?? []) if (v !== null) { xmin = Math.min(xmin, v); xmax = Math.max(xmax, v); }
  }
  if (spec.type === 'line' || spec.type === 'scatter') {
    // lines need not start at zero when all values are far from it
    const vals = all.flatMap((g) => g.series.flatMap((s) => s.values.filter((v): v is number => v !== null)));
    const lo = Math.min(...vals), hi = Math.max(...vals);
    if (lo > 0 && lo > (hi - lo) * 1.5) vmin = lo - (hi - lo) * 0.1;
  }
  if (vmax === vmin) vmax = vmin + 1;
  const step = niceStep(vmax - vmin);
  vmin = Math.floor(vmin / step) * step;
  vmax = Math.ceil(vmax / step) * step;
  const percent = spec.grouping === 'percentStacked';
  const ticks: number[] = [];
  for (let v = vmin; v <= vmax + step / 2; v += step) ticks.push(+v.toFixed(10));
  const labelW = Math.max(...ticks.map((t) => width(fmtNum(t, percent, spec.numberFormat), fs))) + 4;
  const cats = spec.categories;
  const catLabelH = horizontal ? 0 : fs * 1.6;
  const catLabelW = horizontal ? Math.min((right0 - left0) * 0.3, Math.max(...cats.map((c) => width(c, fs))) + 4) : 0;
  const L = left0 + (horizontal ? catLabelW : labelW), R = right0 - 4, T = top + 4, B = bottom - (horizontal ? fs * 1.6 : catLabelH);
  if (R - L < 20 || B - T < 20) return;
  const grid = rgb(0.88, 0.88, 0.88), axis = rgb(0.55, 0.55, 0.55);
  // value axis + gridlines
  const vPos = (v: number) => (horizontal ? L + ((v - vmin) / (vmax - vmin)) * (R - L) : B - ((v - vmin) / (vmax - vmin)) * (B - T));
  for (const t of ticks) {
    const p = vPos(t);
    if (horizontal) { page.drawLine({ start: { x: p, y: Y(T) }, end: { x: p, y: Y(B) }, thickness: 0.4, color: grid }); txt(fmtNum(t, percent, spec.numberFormat), p, B + fs * 1.2, fs, { align: 'center' }); }
    else { page.drawLine({ start: { x: L, y: Y(p) }, end: { x: R, y: Y(p) }, thickness: 0.4, color: grid }); txt(fmtNum(t, percent, spec.numberFormat), L - 3, p + fs * 0.35, fs, { align: 'right' }); }
  }
  const zero = vPos(Math.max(vmin, Math.min(vmax, 0)));
  if (horizontal) page.drawLine({ start: { x: zero, y: Y(T) }, end: { x: zero, y: Y(B) }, thickness: 0.7, color: axis });
  else page.drawLine({ start: { x: L, y: Y(zero) }, end: { x: R, y: Y(zero) }, thickness: 0.7, color: axis });

  if (spec.type === 'scatter') {
    if (!Number.isFinite(xmin)) { xmin = 1; xmax = Math.max(...spec.series.map((s) => s.values.length)); }
    if (xmax === xmin) xmax = xmin + 1;
    const xs = niceStep(xmax - xmin);
    const x0 = Math.floor(xmin / xs) * xs, x1 = Math.ceil(xmax / xs) * xs;
    const xp = (v: number) => L + ((v - x0) / (x1 - x0)) * (R - L);
    for (let v = x0; v <= x1 + xs / 2; v += xs) txt(fmtNum(+v.toFixed(10)), xp(v), B + fs * 1.2, fs, { align: 'center' });
    spec.series.forEach((s, si) => {
      const col = safeColor(colorFor(s, si));
      s.values.forEach((v, i) => {
        const xv = s.x?.[i] ?? i + 1;
        if (v === null || xv === null) return;
        page.drawCircle({ x: xp(xv), y: Y(vPos(v)), size: Math.max(1.5, fs * 0.28), color: col });
      });
    });
    return;
  }

  // category axis
  const n = Math.max(cats.length, ...all.flatMap((g) => g.series.map((s) => s.values.length)));
  const band = ((horizontal ? B - T : R - L) / Math.max(1, n));
  const cPos = (i: number) => (horizontal ? T + band * (i + 0.5) : L + band * (i + 0.5));
  const every = horizontal ? Math.max(1, Math.ceil((fs * 1.2) / band)) : Math.max(1, Math.ceil((Math.max(...cats.map((c) => width(c, fs))) + 4) / band));
  for (let i = 0; i < n; i += every) {
    const c = cats[i] ?? '';
    if (horizontal) txt(c.length > 30 ? `${c.slice(0, 29)}…` : c, L - 3, cPos(i) + fs * 0.35, fs, { align: 'right' });
    else txt(c.length > 24 ? `${c.slice(0, 23)}…` : c, cPos(i), B + fs * 1.2, fs, { align: 'center' });
  }

  const drawGroup = (g: ChartSpec, colorOffset: number) => {
    const stacked = g.grouping === 'stacked' || g.grouping === 'percentStacked';
    const totals = Array.from({ length: n }, (_, i) => g.series.reduce((a, s) => a + Math.abs(s.values[i] ?? 0), 0) || 1);
    const val = (s: ChartSeries, i: number) => (g.grouping === 'percentStacked' ? ((s.values[i] ?? 0) / totals[i]) * 100 : s.values[i]);
    if (g.type === 'column' || g.type === 'bar') {
      const k = stacked ? 1 : g.series.length;
      const bw = (band * 0.7) / k;
      const pos = new Array(n).fill(0), neg = new Array(n).fill(0);
      g.series.forEach((s, si) => {
        const col = safeColor(colorFor(s, si + colorOffset));
        for (let i = 0; i < n; i++) {
          const v = val(s, i);
          if (v === null || v === undefined) continue;
          let a = 0, b = v;
          if (stacked) { if (v >= 0) { a = pos[i]; b = pos[i] += v; } else { a = neg[i]; b = neg[i] += v; } }
          const off = cPos(i) - band * 0.35 + (stacked ? 0 : si * bw);
          const pa = vPos(a), pb = vPos(b);
          const pcol = s.pointColors?.[i] ? safeColor(s.pointColors[i]!) : col;
          if (horizontal) page.drawRectangle({ x: Math.min(pa, pb), y: Y(off + bw), width: Math.abs(pb - pa), height: bw * 0.92, color: pcol });
          else page.drawRectangle({ x: off, y: Y(Math.max(pa, pb)), width: bw * 0.92, height: Math.abs(pb - pa), color: pcol });
        }
      });
    } else {
      const acc = new Array(n).fill(0);
      g.series.forEach((s, si) => {
        const col = safeColor(colorFor(s, si + colorOffset));
        const pts: [number, number][] = [];
        const base: [number, number][] = [];
        for (let i = 0; i < n; i++) {
          const v = val(s, i);
          if (v === null || v === undefined) continue;
          const b0 = stacked ? acc[i] : 0;
          const top = stacked ? (acc[i] += v) : v;
          pts.push([cPos(i), vPos(top)]);
          base.push([cPos(i), vPos(b0)]);
        }
        if (!pts.length) return;
        if (g.type === 'area') {
          const d = `M ${pts.map(([x, y]) => `${(x - L).toFixed(2)} ${(y - T).toFixed(2)}`).join(' L ')} L ${[...base].reverse().map(([x, y]) => `${(x - L).toFixed(2)} ${(y - T).toFixed(2)}`).join(' L ')} Z`;
          page.drawSvgPath(d, { x: L, y: Y(T), color: col, opacity: 0.75 });
        } else {
          for (let i = 1; i < pts.length; i++) page.drawLine({ start: { x: pts[i - 1][0], y: Y(pts[i - 1][1]) }, end: { x: pts[i][0], y: Y(pts[i][1]) }, thickness: 1.6, color: col });
          for (const [x, y] of pts) page.drawCircle({ x, y: Y(y), size: 1.8, color: col });
        }
      });
    }
  };
  drawGroup(spec, 0);
  if (spec.overlay) drawGroup(spec.overlay, spec.series.length);
}

/** A one-line description, for warnings and text fallbacks. */
export function describeChart(c: ChartSpec): string {
  return `${c.title ? `${c.title}: ` : ''}${c.type} chart, ${c.series.length} series × ${c.categories.length} categories`;
}
