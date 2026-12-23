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
