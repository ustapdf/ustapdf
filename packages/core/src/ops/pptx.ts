/*
 * PDF → PowerPoint (#33). One slide per page.
 * editable (default): the page without its text is the slide picture, and the text comes back on
 * top as text boxes at the same place, size, font and colour, so it can be edited. Text that is
 * not visible (an OCR layer over a scan, white on white) stays in the picture only.
 * image: each slide is just the page picture.
 */
import { PDFName, PDFDocument, type PDFPage } from '@cantoo/pdf-lib';
import { zipSync, strToU8 } from 'fflate';
import type { Engine, PagePixels, PageText, TextItem } from '../engine.js';
import { parsePages, PdfToolError } from '../util.js';
import { load, save } from './common.js';
import { fillColor, pageGlyphs, type PageGlyphs, type ShowInfo } from './glyphs.js';
import type { Operation } from './contentstream.js';

const EMU = 12700; // per point
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

/** Take the given text-showing operators out of a page's content. */
function removeShows(doc: PDFDocument, page: PDFPage, ops: Operation[], gone: Set<number>) {
  if (!gone.size) return;
  const src = ops.filter((_, k) => !gone.has(k)).map((o) => o.raw).join('\n');
  const stream = doc.context.flateStream(Uint8Array.from(src, (c) => c.charCodeAt(0) & 0xff));
  page.node.set(PDFName.of('Contents'), doc.context.register(stream));
}

/** A text box: where its baseline starts, its direction (degrees clockwise), its length along the text. */
interface Line { ox: number; oy: number; angle: number; w: number; text: string; size: number; font: string; bold: boolean; italic: boolean; color: string; alpha: number }

function fontOf(it: TextItem) {
  const raw = (it.fontName ?? '').replace(/^[A-Z]{6}\+/, '');
  const bold = /bold|black|heavy|semibold|demi/i.test(raw);
  const italic = /italic|oblique/i.test(raw);
  let family = raw.split(/[-,_]/)[0].replace(/(MT|PS|PSMT|Std|Pro)$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').trim();
  if (!family || /^(F\d+|T\d+|TT\d+|Font\d*)$/i.test(family)) family = it.fontFamily === 'serif' ? 'Times New Roman' : it.fontFamily === 'monospace' ? 'Courier New' : 'Arial';
  if (/^Times/i.test(family)) family = 'Times New Roman';
  if (/^(Helvetica|Arial)/i.test(family)) family = 'Arial';
  if (/^Courier/i.test(family)) family = 'Courier New';
  return { family, bold, italic };
}

/** Colour of the text in a box, measured: the pixels that changed when the text was removed. */
function measuredColor(orig: PagePixels, bare: PagePixels, it: TextItem): string {
  const s = orig.scale;
  const x0 = Math.max(0, Math.floor(it.x * s)), y0 = Math.max(0, Math.floor(it.y * s));
  const x1 = Math.min(orig.width, Math.ceil((it.x + it.width) * s)), y1 = Math.min(orig.height, Math.ceil((it.y + it.height) * s));
  let best = 0, r = 0, g = 0, b = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = (y * orig.width + x) * 4;
    const d = Math.abs(orig.data[i] - bare.data[i]) + Math.abs(orig.data[i + 1] - bare.data[i + 1]) + Math.abs(orig.data[i + 2] - bare.data[i + 2]);
    if (d > best) { best = d; r = orig.data[i]; g = orig.data[i + 1]; b = orig.data[i + 2]; }
  }
  const hex = (v: number) => v.toString(16).padStart(2, '0');
  return `${hex(r)}${hex(g)}${hex(b)}`.toUpperCase();
}

interface Planned { it: TextItem; show: ShowInfo; color?: string }

/**
 * Which text of a page becomes text boxes. A text item becomes a box exactly when the operator that
 * shows it is found in the page content and paints visibly; only those operators are then taken out
 * of the picture. So no text can vanish from both: what is not a box stays in the picture (text
 * inside forms, text in fonts that cannot be followed), and invisible text (an OCR layer) is in neither.
 */
function plan(doc: PDFDocument, page: PDFPage, items: TextItem[]): { planned: Planned[]; gone: Set<number>; pg: PageGlyphs } {
  const pg = pageGlyphs(doc, page);
  const planned: Planned[] = [];
  const gone = new Set<number>();
  for (const it of items) {
    if (!it.str.trim() || it.width <= 0 || it.height <= 0) continue;
    const ox = it.origin?.x ?? it.x, oy = it.origin?.y ?? it.baseline ?? it.y + it.height;
    const tol = Math.max(0.6, it.fontSize * 0.05);
    const g = pg.glyphs.find((q) => Math.abs(q.ox - ox) <= tol && Math.abs(q.oy - oy) <= tol);
    const show = g && pg.shows.get(g.op);
    if (!show || show.invisible || show.opaque) continue;
    planned.push({ it, show, color: fillColor(doc, page, show.fill) });
    gone.add(show.op);
  }
  return { planned, gone, pg };
}

function lines(planned: Planned[], orig: PagePixels | undefined, bare: PagePixels | undefined): Line[] {
  const out: Line[] = [];
  for (const { it, show, color: known } of planned) {
    const color = known ?? (orig && bare ? measuredColor(orig, bare, it) : '000000');
    const f = fontOf(it);
    const angle = it.angle ?? 0;
    const ox = it.origin?.x ?? it.x, oy = it.origin?.y ?? it.baseline ?? it.y + it.height, w = it.length ?? it.width;
    const prev = out[out.length - 1];
    const gap = prev ? ox - (prev.ox + prev.w) : Infinity;
    if (prev && !angle && !prev.angle && Math.abs(prev.oy - oy) < it.fontSize * 0.05 + 0.3 && Math.abs(prev.size - it.fontSize) < 0.6 && prev.font === f.family
      && prev.bold === f.bold && prev.italic === f.italic && prev.color === color && prev.alpha === show.alpha && gap > -it.fontSize * 0.2 && gap < it.fontSize * 0.8) {
      prev.text += (gap > it.fontSize * 0.15 && !prev.text.endsWith(' ') && !it.str.startsWith(' ') ? ' ' : '') + it.str;
      prev.w = ox + w - prev.ox;
      continue;
    }
    out.push({ ox, oy, angle, w, text: it.str, size: it.fontSize, font: f.family, bold: f.bold, italic: f.italic, color, alpha: show.alpha });
  }
  return out;
}

/** How far below the baseline the line box of a font reaches, and how tall that box is, in font sizes (the fonts text is mapped to). */
const METRICS: Record<string, [number, number]> = { 'Arial': [0.212, 1.117], 'Times New Roman': [0.216, 1.107], 'Courier New': [0.3, 1.133] };

function slideXml(pic: { w: number; h: number; ox: number; oy: number }, ls: Line[], k: number, lang: string): string {
  const e = (v: number) => Math.round(v * EMU);
  let id = 2;
  const shapes = ls.map((l) => {
    const sz = Math.max(100, Math.min(400000, Math.round(l.size * k * 100)));
    // the box sits on the baseline of the text: its bottom is the descent below it, and it turns with the text
    const [desc, tall] = METRICS[l.font] ?? METRICS.Arial;
    const w = l.w * k * 1.04 + 2, h = l.size * k * tall, d = l.size * k * desc;
    const a = (l.angle * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
    const lx = w / 2, ly = d - h / 2; // centre of the box, seen from the start of the baseline
    const cx = pic.ox + l.ox * k + lx * c - ly * s, cy = pic.oy + l.oy * k + lx * s + ly * c;
    const rot = l.angle ? ` rot="${Math.round((((l.angle % 360) + 360) % 360) * 60000)}"` : '';
    const alpha = l.alpha < 0.999 ? `<a:alpha val="${Math.round(l.alpha * 100000)}"/>` : '';
    return `<p:sp><p:nvSpPr><p:cNvPr id="${++id}" name="Text ${id - 2}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm${rot}><a:off x="${e(cx - w / 2)}" y="${e(cy - h / 2)}"/><a:ext cx="${e(w)}" cy="${e(h)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>`
      + `<p:txBody><a:bodyPr wrap="none" lIns="0" tIns="0" rIns="0" bIns="0" anchor="b"><a:noAutofit/></a:bodyPr><a:lstStyle/><a:p><a:pPr><a:lnSpc><a:spcPct val="100000"/></a:lnSpc></a:pPr><a:r><a:rPr lang="${lang}" sz="${sz}"${l.bold ? ' b="1"' : ''}${l.italic ? ' i="1"' : ''} dirty="0"><a:solidFill><a:srgbClr val="${l.color}">${alpha}</a:srgbClr></a:solidFill><a:latin typeface="${esc(l.font)}"/><a:cs typeface="${esc(l.font)}"/></a:rPr><a:t>${esc(l.text)}</a:t></a:r></a:p></p:txBody></p:sp>`;
  }).join('');
  return `${XML}<p:sld ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>`
    + `<p:pic><p:nvPicPr><p:cNvPr id="2" name="Page" descr="Page image"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="${e(pic.ox)}" y="${e(pic.oy)}"/><a:ext cx="${e(pic.w)}" cy="${e(pic.h)}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>`
    + `${shapes}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
}

const THEME = `${XML}<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="UstaPDF"><a:themeElements><a:clrScheme name="UstaPDF"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F2937"/></a:dk2><a:lt2><a:srgbClr val="F3F4F6"/></a:lt2><a:accent1><a:srgbClr val="1E63D6"/></a:accent1><a:accent2><a:srgbClr val="E07B00"/></a:accent2><a:accent3><a:srgbClr val="2E9E44"/></a:accent3><a:accent4><a:srgbClr val="C62828"/></a:accent4><a:accent5><a:srgbClr val="7B1FA2"/></a:accent5><a:accent6><a:srgbClr val="00838F"/></a:accent6><a:hlink><a:srgbClr val="1E63D6"/></a:hlink><a:folHlink><a:srgbClr val="7B1FA2"/></a:folHlink></a:clrScheme>`
  + '<a:fontScheme name="UstaPDF"><a:majorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Arial"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>'
  + '<a:fmtScheme name="UstaPDF"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>'
  + '<a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>'
  + '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>'
  + '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>';

const TREE = '<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree>';
const REL = (items: [string, string, string][]) => `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.map(([id, type, target]) => `<Relationship Id="${id}" Type="${type.startsWith('http') ? type : `http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}`}" Target="${target}"/>`).join('')}</Relationships>`;

export async function pdfToPptx(engine: Engine | undefined, bytes: Uint8Array, o: { pages?: string; mode?: 'editable' | 'image'; dpi?: number; title?: string; lang?: string } = {}): Promise<{ pptx: Uint8Array; slides: number; textBoxes: number; notes: string[] }> {
  if (!engine) throw new PdfToolError('PowerPoint export needs the rendering engine', { next: 'use the UstaPDF MCP server or the editor' });
  const doc: PDFDocument = await load(bytes);
  const pages = parsePages(o.pages, doc.getPageCount());
  if (!pages.length) throw new PdfToolError('No pages selected');
  const mode = o.mode ?? 'editable';
  const dpi = o.dpi ?? 150;
  const lang = o.lang ?? 'tr-TR';
  const first = await engine.pageText(bytes, pages[0] + 1);
  // slide size: the first page (PowerPoint allows 1–56 inches)
  const clamp = (v: number) => Math.min(4032, Math.max(72, v));
  const W = clamp(first.width), H = clamp(first.height);
  const files: Record<string, Uint8Array> = {};
  const notes: string[] = [];
  // first decide, page by page, which text becomes boxes; exactly that text leaves the picture
  const texts = new Map<number, { pt: PageText; planned: Planned[] }>();
  let kept = 0;
  for (const i of pages) {
    const pt = await engine.pageText(bytes, i + 1, { fonts: true });
    let planned: Planned[] = [];
    if (mode === 'editable' && pt.items.length) {
      const page = doc.getPage(i);
      const p = plan(doc, page, pt.items);
      planned = p.planned;
      removeShows(doc, page, p.pg.ops, p.gone);
      const inPicture = pt.items.filter((x) => x.str.trim()).length - planned.length;
      if (inPicture > 0) { kept += inPicture; if (!planned.length) notes.push(`page ${i + 1}: its text could not be lifted off the page (a scan with a hidden text layer, or text inside a form), kept as picture only`); }
    }
    texts.set(i, { pt, planned });
  }
  const bare = mode === 'editable' ? await save(doc) : bytes;
  let boxes = 0;
  for (const [n, i] of pages.entries()) {
    const { pt, planned } = texts.get(i)!;
    const k = Math.min(W / pt.width, H / pt.height);
    const pic = { w: pt.width * k, h: pt.height * k, ox: (W - pt.width * k) / 2, oy: (H - pt.height * k) / 2 };
    const img = await engine.renderPage(bare, i + 1, { dpi, format: 'jpeg', quality: 0.85, annotations: true, maxPixels: 4000 });
    // only a colour that the page content does not state plainly is measured from the picture
    const px = planned.some((p) => !p.color) && engine.renderPixels ? await Promise.all([engine.renderPixels(bytes, i + 1, { dpi: 96, annotations: false }), engine.renderPixels(bare, i + 1, { dpi: 96, annotations: false })]) : undefined;
    const ls = lines(planned, px?.[0], px?.[1]);
    boxes += ls.length;
    files[`ppt/media/page${n + 1}.jpeg`] = img.data;
    files[`ppt/slides/slide${n + 1}.xml`] = strToU8(slideXml(pic, ls, k, lang));
    files[`ppt/slides/_rels/slide${n + 1}.xml.rels`] = strToU8(REL([['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'], ['rId2', 'image', `../media/page${n + 1}.jpeg`]]));
  }
  if (kept) notes.push(`${kept} piece(s) of text stay in the picture and are not editable (hidden text, text inside forms, or fonts that cannot be followed)`);
  if (mode === 'editable') notes.push('text in forms/XObjects and vector drawings stay in the picture; fonts not installed on the viewing computer are substituted');
  const e = (v: number) => Math.round(v * EMU);
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  Object.assign(files, {
    '[Content_Types].xml': strToU8(`${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="jpeg" ContentType="image/jpeg"/>`
      + '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>'
      + pages.map((_, n) => `<Override PartName="/ppt/slides/slide${n + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`).join('')
      + '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>'),
    '_rels/.rels': strToU8(REL([['rId1', 'officeDocument', 'ppt/presentation.xml'], ['rId2', 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties', 'docProps/core.xml'], ['rId3', 'extended-properties', 'docProps/app.xml']])),
    'docProps/core.xml': strToU8(`${XML}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${esc(o.title ?? 'Presentation')}</dc:title><dc:creator>UstaPDF</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified></cp:coreProperties>`),
    'docProps/app.xml': strToU8(`${XML}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>UstaPDF</Application><Slides>${pages.length}</Slides></Properties>`),
    'ppt/presentation.xml': strToU8(`${XML}<p:presentation ${NS} saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${pages.map((_, n) => `<p:sldId id="${256 + n}" r:id="rId${n + 3}"/>`).join('')}</p:sldIdLst><p:sldSz cx="${e(W)}" cy="${e(H)}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`),
    'ppt/_rels/presentation.xml.rels': strToU8(REL([['rId1', 'slideMaster', 'slideMasters/slideMaster1.xml'], ['rId2', 'theme', 'theme/theme1.xml'], ...pages.map((_, n) => [`rId${n + 3}`, 'slide', `slides/slide${n + 1}.xml`] as [string, string, string])])),
    'ppt/slideMasters/slideMaster1.xml': strToU8(`${XML}<p:sldMaster ${NS}><p:cSld>${TREE}</p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`),
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': strToU8(REL([['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'], ['rId2', 'theme', '../theme/theme1.xml']])),
    'ppt/slideLayouts/slideLayout1.xml': strToU8(`${XML}<p:sldLayout ${NS} type="blank" preserve="1"><p:cSld name="Blank">${TREE}</p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`),
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': strToU8(REL([['rId1', 'slideMaster', '../slideMasters/slideMaster1.xml']])),
    'ppt/theme/theme1.xml': strToU8(THEME),
  });
  const { '[Content_Types].xml': ct, ...rest } = files; // the content types part first, as Office writes it
  return { pptx: zipSync({ '[Content_Types].xml': ct, ...rest }, { level: 6 }), slides: pages.length, textBoxes: boxes, notes };
}
