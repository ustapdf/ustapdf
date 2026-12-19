/*
 * Grayscale, invert and brightness without turning pages into pictures (#17). A full-page
 * rectangle painted over the page with a PDF blend mode changes everything under it, text,
 * vectors and images alike, while the content itself stays as it was (selectable text, sharp
 * vectors, small file):
 *   grayscale  → white with /Saturation (keeps the brightness, drops the colour)
 *   brighter   → grey with /Screen, darker → grey with /Multiply
 *   invert     → white with /Difference
 * A white rectangle under the page gives the blend a paper to work on (unpainted areas invert to
 * black). Contrast has no blend mode: it uses the raster method (engineOps.adjustColorsRaster).
 */
import { PDFArray, PDFName, PDFRef } from '@cantoo/pdf-lib';
import { parsePages, PdfToolError } from '../util.js';
import { load, save } from './common.js';
import type { ColorAdjust } from './engineOps.js';

export async function adjustColorsVector(bytes: Uint8Array, pages: string | undefined, a: ColorAdjust): Promise<{ bytes: Uint8Array; pages: number[] }> {
  if (a.contrast) throw new PdfToolError('Contrast cannot be changed while keeping text and vectors', { next: 'use method "raster" (pages become images) or leave contrast out' });
  if (!a.grayscale && !a.invert && !a.brightness) throw new PdfToolError('Nothing to change', { next: 'set grayscale, invert or brightness' });
  const doc = await load(bytes);
  const ctx = doc.context;
  const all = doc.getPages();
  const idx = parsePages(pages ?? 'all', all.length);
  for (const i of idx) {
    const page = all[i];
    const { x, y, width: w, height: h } = page.getMediaBox();
    const box = `${x} ${y} ${w} ${h} re f`;
    const gs = (bm: string) => page.node.newExtGState('GS', ctx.obj({ Type: 'ExtGState', BM: bm, ca: 1, CA: 1 })).asString();
    const after: string[] = [];
    if (a.grayscale) after.push(`q ${gs('Saturation')} gs 1 g ${box} Q`);
    if (a.brightness && a.brightness > 0) after.push(`q ${gs('Screen')} gs ${Math.min(1, a.brightness).toFixed(3)} g ${box} Q`);
    if (a.brightness && a.brightness < 0) after.push(`q ${gs('Multiply')} gs ${Math.max(0, 1 + a.brightness).toFixed(3)} g ${box} Q`);
    if (a.invert) after.push(`q ${gs('Difference')} gs 1 g ${box} Q`);
    const before = ctx.register(ctx.flateStream(`q 1 g ${box} Q q\n`));
    const end = ctx.register(ctx.flateStream(`\nQ\n${after.join('\n')}\n`));
    const contents = page.node.get(PDFName.of('Contents'));
    const list: PDFRef[] = [];
    const resolved = contents instanceof PDFRef ? ctx.lookup(contents) : contents;
    if (resolved instanceof PDFArray) for (let k = 0; k < resolved.size(); k++) list.push(resolved.get(k) as PDFRef);
    else if (contents instanceof PDFRef) list.push(contents);
    page.node.set(PDFName.of('Contents'), ctx.obj([before, ...list, end]));
    // blending is defined against the page group: make it an explicit RGB transparency group
    if (!page.node.get(PDFName.of('Group'))) page.node.set(PDFName.of('Group'), ctx.obj({ Type: 'Group', S: 'Transparency', CS: 'DeviceRGB' }));
  }
  return { bytes: await save(doc), pages: idx.map((i) => i + 1) };
}
