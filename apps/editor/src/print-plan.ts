/*
 * How a document is laid out for the printer: each PDF page is one printed page of its own size,
 * drawn as a picture. Kept apart from the window so that it can be tested.
 */

export interface PrintPage { /** size in points, as the page is displayed (rotation applied) */ width: number; height: number }
export interface PrintPlan { dpi: number; jpeg: boolean; css: string; pages: { cls: string; scale: number }[] }

/** Pixels one page may take: a poster-sized page is drawn coarser instead of failing. */
const MAX_PIXELS = 16e6;

export function printPlan(pages: PrintPage[]): PrintPlan {
  // long documents are drawn a little coarser and kept as JPEG: they have to fit in memory all at once
  const long = pages.length > 60, dpi = long ? 150 : 200;
  const sizes = new Map<string, string>();
  const out = pages.map((p) => {
    const key = `${p.width.toFixed(2)}x${p.height.toFixed(2)}`;
    if (!sizes.has(key)) sizes.set(key, `ps${sizes.size}`);
    const scale = Math.min(dpi / 72, Math.sqrt(MAX_PIXELS / Math.max(1, p.width * p.height)));
    return { cls: sizes.get(key)!, scale };
  });
  const rules = [...sizes].map(([key, cls]) => {
    const [w, h] = key.split('x');
    return `@page ${cls} { size: ${w}pt ${h}pt; margin: 0; }\n#printroot .${cls} { page: ${cls}; width: ${w}pt; height: ${h}pt; }`;
  });
  const css = [
    '@media screen { #printroot { display: none; } }',
    '@media print {',
    '  html, body { height: auto !important; overflow: visible !important; background: #fff !important; }',
    '  body > :not(#printroot) { display: none !important; }',
    '  #printroot { display: block; margin: 0; padding: 0; }',
    '  #printroot div { break-after: page; break-inside: avoid; overflow: hidden; margin: 0; padding: 0; }',
    '  #printroot div:last-child { break-after: auto; }',
    '  #printroot img { display: block; width: 100%; height: 100%; }',
    '}',
    ...rules,
  ].join('\n');
  return { dpi, jpeg: long, css, pages: out };
}

/* ---- the print window: which pages, on what paper, how large ---- */

export type Paper = 'own' | 'A4' | 'A3' | 'A5' | 'Letter' | 'Legal';
/** Paper sizes in millimetres, upright. */
export const PAPERS: Record<Exclude<Paper, 'own'>, [number, number]> = { A4: [210, 297], A3: [297, 420], A5: [148, 210], Letter: [215.9, 279.4], Legal: [215.9, 355.6] };
export const PER_SHEET = [1, 2, 4, 6, 9, 16] as const;
const MM = 72 / 25.4;
/** the strip neighbouring poster sheets share, mm */
export const POSTER_OVERLAP = 10;
/** how many sheets across and down a poster of one page takes */
export const posterGrid = (sheets: Sheet[], page: number): [number, number] => { const mine = sheets.filter((s) => s.items[0]?.page === page); const cols = new Set(mine.map((s) => Math.round(s.items[0].x))).size; return [cols, cols ? mine.length / cols : 0]; };

export interface PrintSettings {
  printer: string;
  copies: number; collate: boolean; duplex: 'simplex' | 'long' | 'short';
  range: 'all' | 'current' | 'custom'; custom: string; subset: 'all' | 'odd' | 'even'; reverse: boolean;
  /** 'own': every page on paper of its own size (PDF printers); otherwise the pages are placed on this paper */
  paper: Paper; orientation: 'auto' | 'portrait' | 'landscape';
  /** poster: the page is enlarged by `percent` and cut over as many sheets as it takes, to be glued together */
  scale: 'fit' | 'shrink' | 'actual' | 'custom' | 'poster'; percent: number;
  perSheet: number; /** unprinted edge, mm */ margin: number;
  gray: boolean; quality: 150 | 200 | 300;
  /** a list of the document's comments on extra sheets after the pages */
  summary: boolean;
}
export const DEFAULT_SETTINGS: PrintSettings = { printer: '', copies: 1, collate: true, duplex: 'simplex', range: 'all', custom: '', subset: 'all', reverse: false, paper: 'A4', orientation: 'auto', scale: 'fit', percent: 100, perSheet: 1, margin: 5, gray: false, quality: 200, summary: false };

/** Settings as they were saved, with anything unknown or out of range put back to the default. */
export function cleanSettings(x: unknown): PrintSettings {
  const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>, d = DEFAULT_SETTINGS;
  const one = <T>(v: unknown, of: readonly T[], or: T) => (of.includes(v as T) ? (v as T) : or);
  const num = (v: unknown, lo: number, hi: number, or: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : or);
  return {
    printer: typeof o.printer === 'string' ? o.printer : '',
    copies: Math.round(num(o.copies, 1, 999, 1)), collate: o.collate !== false, duplex: one(o.duplex, ['simplex', 'long', 'short'] as const, d.duplex),
    range: one(o.range, ['all', 'current', 'custom'] as const, d.range), custom: typeof o.custom === 'string' ? o.custom : '', subset: one(o.subset, ['all', 'odd', 'even'] as const, d.subset), reverse: o.reverse === true,
    paper: one(o.paper, ['own', 'A4', 'A3', 'A5', 'Letter', 'Legal'] as const, d.paper), orientation: one(o.orientation, ['auto', 'portrait', 'landscape'] as const, d.orientation),
    scale: one(o.scale, ['fit', 'shrink', 'actual', 'custom', 'poster'] as const, d.scale), percent: Math.round(num(o.percent, 10, 1000, 100)),
    perSheet: one(o.perSheet, PER_SHEET as readonly number[], 1), margin: num(o.margin, 0, 30, d.margin),
    gray: o.gray === true, quality: one(o.quality, [150, 200, 300] as const, d.quality), summary: o.summary === true,
  };
}

/** "1-3, 5, 8-" → page numbers in the order written; null when the text is not a page list or names a page that does not exist. */
export function parseRange(text: string, total: number): number[] | null {
  const out: number[] = [];
  for (const part of text.split(/[,;]/).map((s) => s.trim()).filter(Boolean)) {
    const m = /^(\d+)?\s*(-)?\s*(\d+)?$/.exec(part);
    if (!m || (!m[1] && !m[3])) return null;
    const a = m[1] ? Number(m[1]) : 1, b = m[2] ? (m[3] ? Number(m[3]) : total) : a;
    if (!m[2] && m[3]) return null;
    if (a < 1 || b < 1 || a > total || b > total) return null;
    for (let p = a; a <= b ? p <= b : p >= b; p += a <= b ? 1 : -1) out.push(p);
  }
  return out.length ? out : null;
}

/** The pages to print, in printing order (1-based); null when the written range is not valid. */
export function pickPages(s: Pick<PrintSettings, 'range' | 'custom' | 'subset' | 'reverse'>, total: number, current: number): number[] | null {
  let pages = s.range === 'all' ? Array.from({ length: total }, (_, i) => i + 1) : s.range === 'current' ? [Math.min(total, Math.max(1, current))] : parseRange(s.custom, total);
  if (!pages) return null;
  // odd and even are the page's own number, as on the paper of a double-sided original
  if (s.subset !== 'all') pages = pages.filter((p) => (p % 2 === 1) === (s.subset === 'odd'));
  return s.reverse ? pages.reverse() : pages;
}

export interface Placement { /** 1-based page */ page: number; x: number; y: number; width: number; height: number }
export interface Sheet {
  /** the sheet as it is read, in points; `turned`: it is read sideways, so it goes onto upright paper turned by 90° */
  width: number; height: number; turned: boolean; items: Placement[];
  /** the paper the printer is asked for, upright, in points */
  paperWidth: number; paperHeight: number;
}

const grid = (n: number): [number, number] => (n === 2 ? [1, 2] : n === 4 ? [2, 2] : n === 6 ? [2, 3] : n === 9 ? [3, 3] : n === 16 ? [4, 4] : [1, 1]);

/** Where each page goes. `pages` are all pages of the document; `picked` the ones to print, in order. */
export function layoutSheets(pages: PrintPage[], picked: number[], s: Pick<PrintSettings, 'paper' | 'orientation' | 'scale' | 'percent' | 'perSheet' | 'margin'>): Sheet[] {
  if (s.paper === 'own') return picked.map((p) => { const { width, height } = pages[p - 1]; return { width, height, turned: false, paperWidth: width, paperHeight: height, items: [{ page: p, x: 0, y: 0, width, height }] }; });
  const [pw, ph] = PAPERS[s.paper].map((mm) => mm * MM), m = Math.min(s.margin * MM, pw / 4);
  const sheet = (wide: boolean): Sheet => ({ width: wide ? ph : pw, height: wide ? pw : ph, turned: wide, paperWidth: pw, paperHeight: ph, items: [] });
  const fit = (w: number, h: number, aw: number, ah: number) => Math.min(aw / w, ah / h);
  const out: Sheet[] = [];
  if (s.perSheet <= 1) {
    for (const p of picked) {
      const { width, height } = pages[p - 1];
      const sh = sheet(s.orientation === 'auto' ? width > height : s.orientation === 'landscape');
      if (s.scale === 'poster') {
        // enlarged and cut into sheets, left to right and top to bottom; neighbours share a strip to glue on
        const k = Math.max(1, s.percent / 100), W = width * k, H = height * k, aw = sh.width - 2 * m, ah = sh.height - 2 * m, lap = Math.min(POSTER_OVERLAP * MM, aw / 4, ah / 4);
        // half a millimetre too much is not worth another sheet
        const slack = 0.5 * MM, cols = Math.max(1, Math.ceil((W - lap - slack) / (aw - lap))), rows = Math.max(1, Math.ceil((H - lap - slack) / (ah - lap)));
        // the whole poster is centred on its sheets
        const ox = (cols * (aw - lap) + lap - W) / 2, oy = (rows * (ah - lap) + lap - H) / 2;
        for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) out.push({ ...sheet(sh.turned), items: [{ page: p, x: m + ox - c * (aw - lap), y: m + oy - r * (ah - lap), width: W, height: H }] });
        continue;
      }
      const f = fit(width, height, sh.width - 2 * m, sh.height - 2 * m);
      const k = s.scale === 'fit' ? f : s.scale === 'shrink' ? Math.min(1, f) : s.scale === 'custom' ? s.percent / 100 : 1;
      sh.items.push({ page: p, x: (sh.width - width * k) / 2, y: (sh.height - height * k) / 2, width: width * k, height: height * k });
      out.push(sh);
    }
    return out;
  }
  // several pages on a sheet: always fitted into their cell; "auto" takes the way round that shows the pages larger
  const [c0, r0] = grid(s.perSheet), first = pages[picked[0] - 1] ?? { width: pw, height: ph }, gap = 2 * MM;
  const cell = (wide: boolean) => { const sh = sheet(wide), [cols, rows] = wide ? [r0, c0] : [c0, r0]; return { cols, rows, w: (sh.width - 2 * m - gap * (cols - 1)) / cols, h: (sh.height - 2 * m - gap * (rows - 1)) / rows }; };
  const wide = s.orientation === 'auto' ? fit(first.width, first.height, cell(true).w, cell(true).h) > fit(first.width, first.height, cell(false).w, cell(false).h) : s.orientation === 'landscape';
  const g = cell(wide);
  for (let i = 0; i < picked.length; i += s.perSheet) {
    const sh = sheet(wide);
    picked.slice(i, i + s.perSheet).forEach((p, j) => {
      const { width, height } = pages[p - 1], k = fit(width, height, g.w, g.h);
      const cx = m + (j % g.cols) * (g.w + gap), cy = m + Math.floor(j / g.cols) * (g.h + gap);
      sh.items.push({ page: p, x: cx + (g.w - width * k) / 2, y: cy + (g.h - height * k) / 2, width: width * k, height: height * k });
    });
    out.push(sh);
  }
  return out;
}

/** Pixels per point for a sheet: the chosen quality, coarser for a long job and for very large paper. */
export function sheetScale(sheet: Sheet, quality: number, sheets: number): number {
  const dpi = sheets > 60 ? Math.min(quality, 150) : sheets > 30 ? Math.min(quality, 200) : quality;
  return Math.min(dpi / 72, Math.sqrt(MAX_PIXELS / Math.max(1, sheet.width * sheet.height)));
}

/** The print style sheet for sheets given as upright paper sizes: one printed page per sheet, nothing else on the paper. */
export function sheetCss(sheets: { paperWidth: number; paperHeight: number }[]): { css: string; cls: string[] } {
  const plan = printPlan(sheets.map((s) => ({ width: s.paperWidth, height: s.paperHeight })));
  return { css: plan.css, cls: plan.pages.map((p) => p.cls) };
}

/** The comment summary (Markdown, as the core writes it) with its headings and comment types in the user's language. */
export function localSummary(md: string, tr: boolean, typeName: (type: string) => string): string {
  return md.split('\n').map((line) => {
    let m: RegExpExecArray | null;
    if ((m = /^# Comments: (.*)$/.exec(line))) return `# ${tr ? 'Yorumlar' : 'Comments'}: ${m[1]}`;
    if ((m = /^(\d+) comment\(s\)$/.exec(line))) return tr ? `${m[1]} yorum` : `${m[1]} comment${m[1] === '1' ? '' : 's'}`;
    if ((m = /^## Page (\d+)$/.exec(line))) return `## ${tr ? 'Sayfa' : 'Page'} ${m[1]}`;
    if ((m = /^- \*\*([^*]+)\*\*(.*)$/.exec(line))) return `- **${typeName(m[1])}**${m[2]}`;
    return line;
  }).join('\n');
}
