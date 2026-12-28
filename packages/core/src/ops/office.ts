/*
 * Built-in Office → PDF conversion (no external programs): DOCX, XLSX, CSV, PPTX, HTML.
 * When LibreOffice is installed the host can use it instead for pixel-perfect output
 * (see ToolContext.office); this module is the always-available fallback.
 */
import type { FontProvider } from '../fonts.js';
import { PdfToolError } from '../util.js';
import { attr, find, findAll, kid, kids, local, parseXml, root, text, textOf, unzip, XNode } from './binary.js';
import { Block, Cell, Layout, Para, plain, Run, safeColor, TableBlock } from './layout.js';
import { drawChart, parseChart, type ChartSpec } from './chart.js';

export type OfficeKind = 'docx' | 'xlsx' | 'pptx' | 'csv' | 'html' | 'md' | 'txt';

export function officeKind(name: string, bytes?: Uint8Array): OfficeKind | undefined {
  const ext = name.toLowerCase().split('.').pop() ?? '';
  if (['docx', 'docm', 'dotx'].includes(ext)) return 'docx';
  if (['xlsx', 'xlsm'].includes(ext)) return 'xlsx';
  if (['pptx', 'ppsx'].includes(ext)) return 'pptx';
  if (['csv', 'tsv'].includes(ext)) return 'csv';
  if (['html', 'htm', 'xhtml'].includes(ext)) return 'html';
  if (['md', 'markdown'].includes(ext)) return 'md';
  if (['txt', 'text', 'log'].includes(ext)) return 'txt';
  if (bytes && bytes[0] === 0x50 && bytes[1] === 0x4b) {
    const files = unzip(bytes);
    if (files.has('word/document.xml')) return 'docx';
    if (files.has('xl/workbook.xml')) return 'xlsx';
    if (files.has('ppt/presentation.xml')) return 'pptx';
  }
  return undefined;
}

const EMU = 12700; // EMU per point

/* ================================================================== DOCX */

interface DocxCtx {
  footnotes: Map<string, XNode>; endnotes: Map<string, XNode>; noteNo: number; endNo: number; curNote?: string; endBlocks: Block[][];
  fields: { instr: string; result: boolean; done?: boolean }[];
  files: Map<string, Uint8Array>; rels: Map<string, string>; styles: Map<string, { name: string; basedOn?: string; heading?: number; bold?: boolean; italic?: boolean; size?: number; align?: string }>; num: Map<string, Map<number, string>>; counters: Map<string, number[]>; base: number; warnings: string[] }

function relsOf(files: Map<string, Uint8Array>, path: string): Map<string, string> {
  const dir = path.slice(0, path.lastIndexOf('/') + 1);
  const relPath = `${dir}_rels/${path.slice(dir.length)}.rels`;
  const m = new Map<string, string>();
  const r = root(parseXml(text(files.get(relPath))));
  for (const rel of kids(r, 'Relationship')) {
    let t = attr(rel, 'Target') ?? '';
    if (attr(rel, 'TargetMode') !== 'External') t = resolvePath(dir, t);
    m.set(attr(rel, 'Id') ?? '', t);
  }
  return m;
}

function resolvePath(dir: string, target: string): string {
  if (target.startsWith('/')) return target.slice(1);
  const parts = (dir + target).split('/');
  const out: string[] = [];
  for (const p of parts) { if (p === '..') out.pop(); else if (p && p !== '.') out.push(p); }
  return out.join('/');
}

const fieldKind = (instr: string | undefined): Run['field'] => {
  const m = /^\s*(PAGE|NUMPAGES|SECTIONPAGES)\b/i.exec(instr ?? '');
  return m ? (m[1].toUpperCase() === 'PAGE' ? 'PAGE' : 'NUMPAGES') : undefined;
};
const roman = (n: number) => {
  const t: [number, string][] = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
  let s = '';
  for (const [v, r] of t) while (n >= v) { s += r; n -= v; }
  return s;
};

const onOff = (n: XNode | undefined) => !!n && !['0', 'false', 'off', 'none'].includes(attr(n, 'val') ?? '');

export async function docxToPdf(bytes: Uint8Array, fonts: FontProvider, title?: string): Promise<{ pdf: Uint8Array; warnings: string[] }> {
  const files = unzip(bytes);
  const docXml = root(parseXml(text(files.get('word/document.xml'))));
  if (!docXml) throw new PdfToolError('Not a valid .docx file');
  const ctx: DocxCtx = { files, rels: relsOf(files, 'word/document.xml'), styles: new Map(), num: new Map(), counters: new Map(), base: 11, warnings: [], footnotes: new Map(), endnotes: new Map(), noteNo: 0, endNo: 0, endBlocks: [], fields: [] };
  for (const [part, map, tag] of [['word/footnotes.xml', ctx.footnotes, 'footnote'], ['word/endnotes.xml', ctx.endnotes, 'endnote']] as const) {
    for (const n of kids(root(parseXml(text(files.get(part)))), tag)) if (!attr(n, 'type') || attr(n, 'type') === 'normal') map.set(attr(n, 'id') ?? '', n);
  }

  // styles
  const st = root(parseXml(text(files.get('word/styles.xml'))));
  const defSz = attr(find(find(st, 'rPrDefault'), 'sz'), 'val');
  if (defSz) ctx.base = Number(defSz) / 2;
  for (const s of kids(st, 'style')) {
    const name = (attr(kid(s, 'name'), 'val') ?? '').toLowerCase();
    const rpr = kid(s, 'rPr');
    const hm = /^heading (\d)$/.exec(name);
    ctx.styles.set(attr(s, 'styleId') ?? '', {
      name, basedOn: attr(kid(s, 'basedOn'), 'val'),
      heading: hm ? Number(hm[1]) : name === 'title' ? 1 : name === 'subtitle' ? 3 : undefined,
      bold: rpr ? (kid(rpr, 'b') ? onOff(kid(rpr, 'b')) : undefined) : undefined,
      italic: rpr ? (kid(rpr, 'i') ? onOff(kid(rpr, 'i')) : undefined) : undefined,
      size: attr(kid(rpr, 'sz'), 'val') ? Number(attr(kid(rpr, 'sz'), 'val')) / 2 : undefined,
      align: attr(find(kid(s, 'pPr'), 'jc'), 'val'),
    });
  }
  // numbering: numId -> level -> format
  const nb = root(parseXml(text(files.get('word/numbering.xml'))));
  const abs = new Map<string, Map<number, string>>();
  for (const a of kids(nb, 'abstractNum')) {
    const lv = new Map<number, string>();
    for (const l of kids(a, 'lvl')) lv.set(Number(attr(l, 'ilvl') ?? 0), attr(kid(l, 'numFmt'), 'val') ?? 'bullet');
    abs.set(attr(a, 'abstractNumId') ?? '', lv);
  }
  for (const n of kids(nb, 'num')) ctx.num.set(attr(n, 'numId') ?? '', abs.get(attr(kid(n, 'abstractNumId'), 'val') ?? '') ?? new Map());

  const body = kid(docXml, 'body');
  const sect = [...kids(body, 'sectPr')].pop() ?? find(body, 'sectPr');
  const pgSz = kid(sect, 'pgSz'), pgMar = kid(sect, 'pgMar');
  const tw = (v: string | undefined, d: number) => (v ? Number(v) / 20 : d);
  const layout = new Layout({
    fonts, title, baseSize: ctx.base,
    pageSize: [tw(attr(pgSz, 'w'), 595.28), tw(attr(pgSz, 'h'), 841.89)],
    margins: { top: Math.max(18, tw(attr(pgMar, 'top'), 72)), right: Math.max(18, tw(attr(pgMar, 'right'), 72)), bottom: Math.max(18, tw(attr(pgMar, 'bottom'), 72)), left: Math.max(18, tw(attr(pgMar, 'left'), 72)) },
  });
  await layout.init();
  const blocks = docxBlocks(kids(body), ctx);
  if (ctx.endBlocks.length) {
    blocks.push({ type: 'hr' });
    ctx.endBlocks.forEach((b) => blocks.push(...b.map((x) => (x.type === 'p' ? { ...x, size: x.size ?? ctx.base * 0.85 } : x))));
  }
  // headers and footers of the (last) section
  const part = (ref: XNode | undefined): Block[] | undefined => {
    const target = ref ? ctx.rels.get(attr(ref, 'id') ?? '') : undefined;
    const x = target ? root(parseXml(text(files.get(target)))) : undefined;
    if (!x || !target) return undefined;
    const sub: DocxCtx = { ...ctx, rels: relsOf(files, target), counters: new Map(), fields: [] };
    const bs = docxBlocks(kids(x), sub);
    return bs.some((b) => b.type !== 'p' || b.runs.some((r) => r.text.trim() || r.field)) ? bs.map((b) => (b.type === 'p' ? { ...b, spaceAfter: b.spaceAfter ?? 0, spaceBefore: 0 } : b)) : undefined;
  };
  const refs = (tag: string) => {
    const m = new Map<string, XNode>();
    for (const r of kids(sect, tag)) m.set(attr(r, 'type') ?? 'default', r);
    return m;
  };
  const hRefs = refs('headerReference'), fRefs = refs('footerReference');
  if (hRefs.size || fRefs.size) {
    const titlePg = onOff(kid(sect, 'titlePg'));
    const settings = root(parseXml(text(files.get('word/settings.xml'))));
    const evenOdd = onOff(kid(settings, 'evenAndOddHeaders'));
    const pick = (m: Map<string, XNode>) => {
      const d = part(m.get('default')), f = titlePg ? part(m.get('first')) ?? [] : d, e = evenOdd ? part(m.get('even')) ?? [] : d;
      return (i: number) => (i === 0 && titlePg ? f : i % 2 === 1 && evenOdd ? e : d);
    };
    layout.configure({ header: pick(hRefs), footer: pick(fRefs), headerTop: tw(attr(pgMar, 'header'), 36), footerBottom: tw(attr(pgMar, 'footer'), 36) });
  }
  await layout.render(blocks);
  return { pdf: await layout.doc.save({ objectsPerTick: 5000 }), warnings: [...ctx.warnings, ...layout.warnings] };
}

function styleChain(ctx: DocxCtx, id: string | undefined) {
  const out: NonNullable<ReturnType<DocxCtx['styles']['get']>>[] = [];
  let cur = id;
  for (let i = 0; cur && i < 10; i++) {
    const s = ctx.styles.get(cur);
    if (!s) break;
    out.push(s);
    cur = s.basedOn;
  }
  return out;
}

/** What an equation of Word says, on one line: a/b, x^2, \u221a(x), \u2211_(i=1)^n. */
function mathText(n: XNode, depth = 0): string {
  if (depth > 60) return '';
  const all = (x?: XNode) => (x ? kids(x).map((c) => mathText(c, depth + 1)).join('') : '');
  const part = (name: string) => all(kid(n, name)), val = (x: XNode | undefined, d: string) => (x ? attr(x, 'val') ?? '' : d);
  const held = (t: string) => (/^[\p{L}\p{N}.,']*$/u.test(t) ? t : `(${t})`), low = (t: string) => (t ? `_${held(t)}` : ''), high = (t: string) => (t ? `^${held(t)}` : '');
  const t = local(n.tag), pr = kid(n, `${t}Pr`);
  switch (t) {
    case 'r': return kids(n).filter((c) => local(c.tag) === 't').map(textOf).join('');
    case 'f': return `${held(part('num'))}/${held(part('den'))}`;
    case 'sSup': return part('e') + high(part('sup'));
    case 'sSub': return part('e') + low(part('sub'));
    case 'sSubSup': return part('e') + low(part('sub')) + high(part('sup'));
    case 'sPre': return low(part('sub')) + high(part('sup')) + part('e');
    case 'rad': return `${part('deg')}\u221a(${part('e')})`;
    case 'nary': return `${val(kid(pr, 'chr'), '\u222b')}${low(part('sub'))}${high(part('sup'))} ${part('e')}`;
    case 'limLow': return part('e') + low(part('lim'));
    case 'limUpp': return part('e') + high(part('lim'));
    case 'func': return `${part('fName')} ${part('e')}`;
    case 'd': return val(kid(pr, 'begChr'), '(') + kids(n, 'e').map(all).join(val(kid(pr, 'sepChr'), '|')) + val(kid(pr, 'endChr'), ')');
    case 'eqArr': return kids(n, 'e').map((e) => all(e).replace(/&/g, '').replace(/#(?=\([^()]*\)$)/, '   ')).join('; ');
    case 'm': return kids(n, 'mr').map((r) => kids(r, 'e').map(all).join(' ')).join('; ');
    case 'acc': return part('e') + (kid(pr, 'chr') ? val(kid(pr, 'chr'), '') : '\u0302');
    default: return /Pr$/.test(t) ? '' : all(n);
  }
}

function docxBlocks(nodes: XNode[], ctx: DocxCtx): Block[] {
  const out: Block[] = [];
  for (const n of nodes) {
    const t = local(n.tag);
    if (t === 'p') out.push(...docxParagraph(n, ctx));
    else if (t === 'tbl') out.push(docxTable(n, ctx));
    else if (t === 'sdt') out.push(...docxBlocks(kids(kid(n, 'sdtContent')), ctx));
    else if (['customXml', 'ins', 'smartTag'].includes(t)) out.push(...docxBlocks(kids(n), ctx));
  }
  return out;
}

function docxParagraph(p: XNode, ctx: DocxCtx): Block[] {
  const ppr = kid(p, 'pPr');
  const styleId = attr(kid(ppr, 'pStyle'), 'val');
  const chain = styleChain(ctx, styleId);
  const heading = chain.find((s) => s.heading)?.heading ?? (attr(kid(ppr, 'outlineLvl'), 'val') ? Number(attr(kid(ppr, 'outlineLvl'), 'val')) + 1 : undefined);
  const styleBold = chain.find((s) => s.bold !== undefined)?.bold;
  const styleItalic = chain.find((s) => s.italic !== undefined)?.italic;
  const styleSize = chain.find((s) => s.size)?.size;
  const jc = attr(kid(ppr, 'jc'), 'val') ?? chain.find((s) => s.align)?.align;
  const align = jc === 'center' ? 'center' : jc === 'right' || jc === 'end' ? 'right' : jc === 'both' || jc === 'distribute' ? 'justify' : undefined;
  const out: Block[] = [];
  const runs: Run[] = [];
  const images: Block[] = [];
  let pageBreakAfter = false;
  const pushRuns = (nodes: XNode[], link?: string) => {
    for (const r of nodes) {
      const t = local(r.tag);
      if (t === 'hyperlink') {
        const id = attr(r, 'id');
        pushRuns(kids(r), id ? ctx.rels.get(id) : undefined);
        continue;
      }
      if (t === 'fldSimple') {
        const f = fieldKind(attr(r, 'instr'));
        if (f) { runs.push({ text: textOf(r) || '1', field: f }); continue; }
      }
      if (['ins', 'smartTag', 'fldSimple', 'customXml', 'sdt', 'sdtContent'].includes(t)) { pushRuns(kids(r), link); continue; }
      // an equation: written on one line, as it would be typed
      if (t === 'oMath' || t === 'oMathPara') { const said = mathText(r).replace(/\s+/g, ' ').trim(); if (said) runs.push({ text: runs.length && !/\s$/.test(runs[runs.length - 1].text) ? ` ${said}` : said, size: styleSize, link }); continue; }
      if (t !== 'r') continue;
      const rpr = kid(r, 'rPr');
      const rs = attr(kid(rpr, 'rStyle'), 'val');
      const rchain = styleChain(ctx, rs);
      const sz = attr(kid(rpr, 'sz'), 'val');
      const color = attr(kid(rpr, 'color'), 'val');
      const va = attr(kid(rpr, 'vertAlign'), 'val');
      const base: Run = {
        text: '',
        bold: kid(rpr, 'b') ? onOff(kid(rpr, 'b')) : rchain.find((s) => s.bold !== undefined)?.bold ?? styleBold,
        italic: kid(rpr, 'i') ? onOff(kid(rpr, 'i')) : rchain.find((s) => s.italic !== undefined)?.italic ?? styleItalic,
        underline: !!kid(rpr, 'u') && attr(kid(rpr, 'u'), 'val') !== 'none',
        strike: onOff(kid(rpr, 'strike')) || onOff(kid(rpr, 'dstrike')),
        size: sz ? Number(sz) / 2 : rchain.find((s) => s.size)?.size ?? styleSize,
        color: color && /^[0-9a-f]{6}$/i.test(color) ? `#${color}` : undefined,
        link, sup: va === 'superscript',
        mono: /courier|consolas|mono/i.test(attr(kid(rpr, 'rFonts'), 'ascii') ?? ''),
      };
      if (onOff(kid(rpr, 'vanish'))) continue;
      if (onOff(kid(rpr, 'caps'))) base.text = '';
      const field = () => ctx.fields[ctx.fields.length - 1];
      for (const c of kids(r)) {
        const ct = local(c.tag);
        if (ct === 'fldChar') {
          const ft = attr(c, 'fldCharType');
          if (ft === 'begin') ctx.fields.push({ instr: '', result: false });
          else if (ft === 'separate' && field()) field().result = true;
          else if (ft === 'end') {
            const f = ctx.fields.pop();
            // a page field without a cached result
            if (f && !f.done && fieldKind(f.instr)) runs.push({ ...base, text: '1', field: fieldKind(f.instr) });
          }
          continue;
        }
        if (ct === 'instrText') { if (field() && !field().result) field().instr += textOf(c); continue; }
        const fk = field() ? fieldKind(field().instr) : undefined;
        if (fk && field().result) {
          if (ct === 't' && !field().done) { runs.push({ ...base, text: textOf(c), field: fk }); field().done = true; }
          continue;
        }
        if (field() && !field().result) continue;
        if (ct === 'footnoteReference' || ct === 'endnoteReference') {
          const id = attr(c, 'id') ?? '';
          const isEnd = ct === 'endnoteReference';
          const node = (isEnd ? ctx.endnotes : ctx.footnotes).get(id);
          if (!node) continue;
          const label = isEnd ? roman(++ctx.endNo) : String(++ctx.noteNo);
          const blocks = docxBlocks(kids(node), { ...ctx, curNote: label, fields: [] });
          if (isEnd) { ctx.endBlocks.push(blocks); runs.push({ ...base, text: label, sup: true }); }
          else runs.push({ ...base, text: label, sup: true, note: blocks });
          continue;
        }
        if (ct === 'footnoteRef' || ct === 'endnoteRef') { runs.push({ ...base, text: `${ctx.curNote ?? ''} `, sup: true }); continue; }
        if (ct === 't') runs.push({ ...base, text: onOff(kid(rpr, 'caps')) ? textOf(c).toLocaleUpperCase('tr') : textOf(c) });
        else if (ct === 'tab') runs.push({ ...base, text: '\t' });
        else if (ct === 'br' || ct === 'cr') {
          if (attr(c, 'type') === 'page') pageBreakAfter = true;
          else runs.push({ ...base, text: '\n' });
        } else if (ct === 'drawing' || ct === 'pict' || ct === 'object' || ct === 'AlternateContent') {
          const src = ct === 'AlternateContent' ? (kids(c, 'Choice').find((ch) => find(ch, 'drawing')) ?? kid(c, 'Fallback') ?? c) : c;
          // the words of a text box stand after the paragraph it hangs on
          const boxes = findAll(src, 'txbxContent');
          if (boxes.length) { for (const b of boxes) images.push(...docxBlocks(kids(b), ctx)); continue; }
          const chartRef = findAll(src, 'chart').find((x) => attr(x, 'id'));
          const ext = find(src, 'extent');
          if (chartRef) {
            const target = ctx.rels.get(attr(chartRef, 'id')!);
            const spec = target ? parseChart(root(parseXml(text(ctx.files.get(target))))) : undefined;
            if (spec) { images.push({ type: 'chart', spec, width: ext ? Number(attr(ext, 'cx')) / EMU : undefined, height: ext ? Number(attr(ext, 'cy')) / EMU : undefined, align: align === 'justify' ? undefined : align }); continue; }
          }
          const c2 = src;
          const blip = find(c2, 'blip');
          const id = attr(blip, 'embed') ?? attr(find(c2, 'imagedata'), 'id');
          const target = id ? ctx.rels.get(id) : undefined;
          const data = target ? ctx.files.get(target) : undefined;
          if (data) images.push({ type: 'image', bytes: data, width: ext ? Number(attr(ext, 'cx')) / EMU : undefined, height: ext ? Number(attr(ext, 'cy')) / EMU : undefined, align: align === 'justify' ? undefined : align });
        } else if (ct === 'sym') runs.push({ ...base, text: '•' });
        else if (ct === 'noBreakHyphen') runs.push({ ...base, text: '-' });
      }
    }
  };
  pushRuns(kids(p));
  if (find(ppr, 'pageBreakBefore') && onOff(find(ppr, 'pageBreakBefore'))) out.push({ type: 'pagebreak' });
  // lists
  const numPr = kid(ppr, 'numPr');
  let list: Para['list'];
  const numId = attr(kid(numPr, 'numId'), 'val');
  if (numId && numId !== '0') {
    const level = Number(attr(kid(numPr, 'ilvl'), 'val') ?? 0);
    const fmt = ctx.num.get(numId)?.get(level) ?? 'bullet';
    const c = ctx.counters.get(numId) ?? [];
    c[level] = (c[level] ?? 0) + 1;
    c.length = level + 1;
    ctx.counters.set(numId, c);
    list = { ordered: fmt !== 'bullet' && fmt !== 'none', level, index: c[level] };
  }
  const spacing = kid(ppr, 'spacing');
  const ind = kid(ppr, 'ind');
  const indent = ind && !list ? Number(attr(ind, 'left') ?? attr(ind, 'start') ?? 0) / 20 : 0;
  const shd = attr(kid(ppr, 'shd'), 'fill');
  if (runs.some((r) => r.text.trim()) || (!images.length && !pageBreakAfter)) {
    out.push({
      type: 'p', runs: runs.length ? runs : [{ text: '' }], align, heading: heading && heading <= 6 ? heading : undefined, list, indent: indent > 0 ? indent : undefined,
      spaceBefore: attr(spacing, 'before') ? Number(attr(spacing, 'before')) / 20 : undefined,
      spaceAfter: attr(spacing, 'after') ? Number(attr(spacing, 'after')) / 20 : undefined,
      shade: shd && /^[0-9a-f]{6}$/i.test(shd) && shd.toLowerCase() !== 'ffffff' ? `#${shd}` : undefined,
    });
  }
  out.push(...images);
  if (pageBreakAfter) out.push({ type: 'pagebreak' });
  return out;
}

function docxTable(tbl: XNode, ctx: DocxCtx): TableBlock {
  const widths = kids(kid(tbl, 'tblGrid'), 'gridCol').map((g) => Number(attr(g, 'w') ?? 0) / 20);
  const rows: TableBlock['rows'] = [];
  for (const tr of kids(tbl, 'tr')) {
    const header = !!find(kid(tr, 'trPr'), 'tblHeader');
    const cells: Cell[] = [];
    for (const tc of kids(tr, 'tc')) {
      const tcPr = kid(tc, 'tcPr');
      const vm = kid(tcPr, 'vMerge');
      const shd = attr(kid(tcPr, 'shd'), 'fill');
      cells.push({
        blocks: vm && attr(vm, 'val') !== 'restart' ? [plain('')] : docxBlocks(kids(tc), ctx),
        span: Number(attr(kid(tcPr, 'gridSpan'), 'val') ?? 1),
        shade: shd && /^[0-9a-f]{6}$/i.test(shd) && shd.toLowerCase() !== 'ffffff' ? `#${shd}` : undefined,
      });
    }
    rows.push({ cells, header });
  }
  const borders = find(kid(tbl, 'tblPr'), 'tblBorders');
  return { type: 'table', rows, widths: widths.every((w) => w > 0) ? widths : undefined, border: borders ? !kids(borders).every((b) => attr(b, 'val') === 'none' || attr(b, 'val') === 'nil') : true };
}

/* ================================================================== XLSX / CSV */

function colIndex(ref: string): number {
  const m = /^([A-Z]+)/.exec(ref);
  if (!m) return 0;
  let n = 0;
  for (const ch of m[1]) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

export interface Sheet { name: string; rows: string[][]; charts?: ChartSpec[]; header?: string; footer?: string }

/** Excel header / footer code ("&LLeft&CPage &P of &N&R&D") → a three-column block. */
export function excelHeaderBlocks(code: string | undefined, sheet: string, file?: string): Block[] | undefined {
  if (!code?.trim()) return undefined;
  const sections: Record<'L' | 'C' | 'R', string> = { L: '', C: '', R: '' };
  let cur: 'L' | 'C' | 'R' = 'C';
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (ch === '&' && /[LCR]/.test(code[i + 1] ?? '')) { cur = code[++i] as 'L' | 'C' | 'R'; continue; }
    sections[cur] += ch;
  }
  const runsOf = (t: string): Run[] => {
    const runs: Run[] = [];
    let buf = '';
    const flush = () => { if (buf) runs.push({ text: buf }); buf = ''; };
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if (ch !== '&') { buf += ch; continue; }
      const n = t[i + 1] ?? '';
      if (n === '&') { buf += '&'; i++; }
      else if (n === 'P') { flush(); runs.push({ text: '1', field: 'PAGE' }); i++; }
      else if (n === 'N') { flush(); runs.push({ text: '1', field: 'NUMPAGES' }); i++; }
      else if (n === 'D') { buf += new Date().toLocaleDateString('tr-TR'); i++; }
      else if (n === 'T') { buf += new Date().toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' }); i++; }
      else if (n === 'A') { buf += sheet; i++; }
      else if (n === 'F') { buf += file ?? ''; i++; }
      else if (n === 'Z') { i++; }
      else if (n === '"') { const e = t.indexOf('"', i + 2); i = e < 0 ? t.length : e; }
      else if (/\d/.test(n)) { while (/\d/.test(t[i + 1] ?? '')) i++; }
      else i++; // &B &I &U &S &X &Y &G &K…: formatting
    }
    flush();
    return runs;
  };
  const cells = (['L', 'C', 'R'] as const).map((k, i) => ({ blocks: [{ type: 'p', runs: runsOf(sections[k]).length ? runsOf(sections[k]) : [{ text: '' }], align: (['left', 'center', 'right'] as const)[i], size: 8, spaceAfter: 0 } as Para] }));
  if (cells.every((c) => !(c.blocks[0] as Para).runs.some((r) => r.text.trim() || r.field))) return undefined;
  return [{ type: 'table', border: false, widths: [1, 1, 1], rows: [{ cells }] }];
}

/**
 * A number the way its format shows it: decimals, thousands, percent and quoted text such as a currency.
 * Only the plain positive section of the format is read; anything else gives the number as it is stored.
 */
export function shownNumber(v: number, code: string): string {
  const sec = code.split(';')[0];
  const lit: string[] = [];
  const bare = sec.replace(/"([^"]*)"/g, (_, x) => { lit.push(x); return '\u0001'; }).replace(/\\(.)/g, (_, x) => { lit.push(x); return '\u0001'; }).replace(/\[[^\]]*\]|_.|\*./g, '');
  const m = /^([\u0001 ]*)([#0,]*)(?:\.(0+)(#*))?(%?)([\u0001 ]*)$/.exec(bare);
  if (!m || !/[0#]/.test(m[2] + (m[3] ?? ''))) return String(v);
  const pct = !!m[5], dec = (m[3] ?? '').length, grouped = m[2].includes(',');
  const n = pct ? v * 100 : v;
  let [int, frac = ''] = Math.abs(n).toFixed(dec + (m[4] ?? '').length).split('.');
  if (m[4]) frac = frac.replace(new RegExp(`0{0,${m[4].length}}$`), '');
  if (grouped) int = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  let k = 0;
  const put = (x: string) => x.replace(/\u0001/g, () => lit[k++] ?? '');
  return `${put(m[1])}${n < 0 ? '-' : ''}${int}${frac ? `.${frac}` : ''}${pct ? '%' : ''}${put(m[6])}`;
}

export function xlsxSheets(bytes: Uint8Array): Sheet[] {
  const files = unzip(bytes);
  const wb = root(parseXml(text(files.get('xl/workbook.xml'))));
  if (!wb) throw new PdfToolError('Not a valid .xlsx file');
  const rels = relsOf(files, 'xl/workbook.xml');
  const sst = root(parseXml(text(files.get('xl/sharedStrings.xml'))));
  const shared = kids(sst, 'si').map((si) => findAll(si, 't').map(textOf).join('') || textOf(kid(si, 't')));
  // date formats: built-in 14-22 and custom ones containing d/m/y
  const styles = root(parseXml(text(files.get('xl/styles.xml'))));
  const customFmt = new Map(kids(kid(styles, 'numFmts'), 'numFmt').map((f) => [Number(attr(f, 'numFmtId')), attr(f, 'formatCode') ?? '']));
  const xfDate = kids(kid(styles, 'cellXfs'), 'xf').map((xf) => {
    const id = Number(attr(xf, 'numFmtId') ?? 0);
    return (id >= 14 && id <= 22) || (customFmt.has(id) && /[dy]/i.test(customFmt.get(id)!.replace(/"[^"]*"/g, '')) && !/^\[?h/i.test(customFmt.get(id)!));
  });
  // number formats: a cell reads the way a spreadsheet shows it (12% and not 0.12, 12.50 and not 12.5)
  const BUILT_IN: Record<number, string> = { 1: '0', 2: '0.00', 3: '#,##0', 4: '#,##0.00', 9: '0%', 10: '0.00%' };
  const xfFormat = kids(kid(styles, 'cellXfs'), 'xf').map((xf) => { const id = Number(attr(xf, 'numFmtId') ?? 0); return customFmt.get(id) ?? BUILT_IN[id] ?? ''; });
  const sheets: Sheet[] = [];
  for (const s of kids(kid(wb, 'sheets'), 'sheet')) {
    if (attr(s, 'state') === 'hidden') continue;
    const path = rels.get(attr(s, 'id') ?? '') ?? '';
    const sh = root(parseXml(text(files.get(path))));
    const grid: string[][] = [];
    for (const row of kids(kid(sh, 'sheetData'), 'row')) {
      const r = Number(attr(row, 'r') ?? grid.length + 1) - 1;
      if (r > 20000) break;
      const cells: string[] = [];
      kids(row, 'c').forEach((c, i) => {
        const ci = attr(c, 'r') ? colIndex(attr(c, 'r')!) : i;
        const tt = attr(c, 't');
        const v = textOf(kid(c, 'v'));
        let val = v;
        if (tt === 's') val = shared[Number(v)] ?? '';
        else if (tt === 'inlineStr') val = findAll(kid(c, 'is'), 't').map(textOf).join('');
        else if (tt === 'b') val = v === '1' ? 'TRUE' : 'FALSE';
        else if ((!tt || tt === 'n') && v !== '' && xfDate[Number(attr(c, 's') ?? 0)]) {
          const d = new Date(Math.round((Number(v) - 25569) * 86400000));
          if (!Number.isNaN(d.getTime())) val = d.toISOString().slice(0, 10);
        } else if ((!tt || tt === 'n') && v !== '' && xfFormat[Number(attr(c, 's') ?? 0)] && Number.isFinite(Number(v))) val = shownNumber(Number(v), xfFormat[Number(attr(c, 's') ?? 0)]);
        else if ((!tt || tt === 'n') && v !== '' && /^-?\d+\.\d{6,}$/.test(v)) val = String(Math.round(Number(v) * 1e6) / 1e6);
        cells[ci] = val;
      });
      grid[r] = Array.from(cells, (x) => x ?? '');
    }
    const rows = Array.from(grid, (r) => r ?? []);
    // trim empty rows / columns
    while (rows.length && rows[rows.length - 1].every((x) => !x)) rows.pop();
    const width = Math.max(0, ...rows.map((r) => r.length));
    const usedCols = Array.from({ length: width }, (_, c) => rows.some((r) => r[c]));
    const lastCol = usedCols.lastIndexOf(true);
    // charts placed on the sheet (drawing part → chart parts), in drawing order
    const charts: ChartSpec[] = [];
    const sheetRels = relsOf(files, path);
    for (const d of kids(sh, 'drawing')) {
      const dPath = sheetRels.get(attr(d, 'id') ?? '');
      const dx = dPath ? root(parseXml(text(files.get(dPath)))) : undefined;
      if (!dx || !dPath) continue;
      const dRels = relsOf(files, dPath);
      for (const c of findAll(dx, 'chart')) {
        const cp = dRels.get(attr(c, 'id') ?? '');
        const spec = cp ? parseChart(root(parseXml(text(files.get(cp))))) : undefined;
        if (spec) charts.push(spec);
      }
    }
    const hf = kid(sh, 'headerFooter');
    sheets.push({
      name: attr(s, 'name') ?? `Sheet${sheets.length + 1}`, rows: rows.map((r) => Array.from({ length: lastCol + 1 }, (_, c) => r[c] ?? '')),
      charts: charts.length ? charts : undefined, header: textOf(kid(hf, 'oddHeader')) || undefined, footer: textOf(kid(hf, 'oddFooter')) || undefined,
    });
  }
  return sheets;
}

export function parseCsv(src: string): string[][] {
  const firstLine = src.split(/\r?\n/, 1)[0] ?? '';
  const sep = (['\t', ';', ',', '|'] as const).map((s) => [s, firstLine.split(s).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const rows: string[][] = [];
  let row: string[] = [], cell = '', q = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (q) {
      if (ch === '"' && src[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch;
    } else if (ch === '"' && !cell) q = true;
    else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

export async function sheetsToPdf(sheets: Sheet[], fonts: FontProvider, title?: string): Promise<{ pdf: Uint8Array; warnings: string[] }> {
  const wide = Math.max(0, ...sheets.map((s) => Math.max(0, ...s.rows.map((r) => r.length)))) > 6;
  const custom = sheets.some((s) => s.header || s.footer);
  const layout = new Layout({ fonts, title, baseSize: 9, pageSize: wide ? [841.89, 595.28] : [595.28, 841.89], margins: { top: 36, right: 30, bottom: 40, left: 30 }, pageNumbers: !custom });
  await layout.init();
  // which sheet each page belongs to, for per-sheet headers / footers
  const starts: number[] = [];
  for (let i = 0; i < sheets.length; i++) {
    const s = sheets[i];
    if (i > 0) await layout.block({ type: 'pagebreak' });
    starts.push(Math.max(0, layout.doc.getPageCount() - 1));
    const blocks: Block[] = [];
    if (sheets.length > 1 || s.name) blocks.push(plain(s.name, { heading: 3 }));
    if (!s.rows.length && !s.charts?.length) blocks.push(plain('—'));
    if (s.rows.length) blocks.push({ type: 'table', size: 8, rows: s.rows.map((r, ri) => ({ header: ri === 0, cells: r.map((c) => ({ blocks: [{ type: 'p', runs: [{ text: c }], align: /^[-+]?[\d.,]+%?$/.test(c.trim()) && ri > 0 ? 'right' : undefined } as Para] })) })) });
    for (const c of s.charts ?? []) blocks.push({ type: 'chart', spec: c, width: Math.min(460, layout.contentWidth), align: 'center' });
    for (const b of blocks) await layout.block(b);
  }
  if (custom) {
    const sheetOf = (p: number) => { let k = 0; for (let i = 0; i < starts.length; i++) if (starts[i] <= p) k = i; return sheets[k]; };
    layout.configure({
      header: (p) => excelHeaderBlocks(sheetOf(p).header, sheetOf(p).name, title),
      footer: (p) => excelHeaderBlocks(sheetOf(p).footer, sheetOf(p).name, title),
      headerTop: 14, footerBottom: 14,
    });
  }
  await layout.render([]);
  return { pdf: await layout.doc.save({ objectsPerTick: 5000 }), warnings: layout.warnings };
}

/* ================================================================== PPTX */

interface Xfrm { x: number; y: number; w: number; h: number }

function xfrmOf(n: XNode | undefined): Xfrm | undefined {
  const x = find(n, 'xfrm');
  const off = kid(x, 'off'), ext = kid(x, 'ext');
  if (!off || !ext) return undefined;
  return { x: Number(attr(off, 'x')) / EMU, y: Number(attr(off, 'y')) / EMU, w: Number(attr(ext, 'cx')) / EMU, h: Number(attr(ext, 'cy')) / EMU };
}

export async function pptxToPdf(bytes: Uint8Array, fonts: FontProvider, title?: string): Promise<{ pdf: Uint8Array; warnings: string[] }> {
  const files = unzip(bytes);
  const pres = root(parseXml(text(files.get('ppt/presentation.xml'))));
  if (!pres) throw new PdfToolError('Not a valid .pptx file');
  const sz = kid(pres, 'sldSz');
  const W = Number(attr(sz, 'cx') ?? 9144000) / EMU, H = Number(attr(sz, 'cy') ?? 6858000) / EMU;
  const presRels = relsOf(files, 'ppt/presentation.xml');
  const layout = new Layout({ fonts, title, pageSize: [W, H], margins: { top: 0, right: 0, bottom: 0, left: 0 }, baseSize: 18 });
  await layout.init();
  const warnings: string[] = [];
  for (const sid of kids(kid(pres, 'sldIdLst'), 'sldId')) {
    const path = presRels.get(attr(sid, 'r:id') ?? attr(sid, 'id') ?? '');
    if (!path || !files.has(path)) continue;
    const slide = root(parseXml(text(files.get(path))));
    if (attr(slide, 'show') === '0') continue;
    const rels = relsOf(files, path);
    // placeholders inherit their position from the layout, then the master
    const layoutPath = [...rels.values()].find((t) => /slideLayouts\//.test(t));
    const layoutXml = layoutPath ? root(parseXml(text(files.get(layoutPath)))) : undefined;
    const masterPath = layoutPath ? [...relsOf(files, layoutPath).values()].find((t) => /slideMasters\//.test(t)) : undefined;
    const masterXml = masterPath ? root(parseXml(text(files.get(masterPath)))) : undefined;
    const phPos = (ph: XNode | undefined): Xfrm | undefined => {
      if (!ph) return undefined;
      const type = attr(ph, 'type') ?? 'body', idx = attr(ph, 'idx');
      for (const src of [layoutXml, masterXml]) {
        for (const sp of findAll(src, 'sp')) {
          const p2 = find(kid(sp, 'nvSpPr'), 'ph');
          if (!p2) continue;
          const t2 = attr(p2, 'type') ?? 'body';
          if ((idx && attr(p2, 'idx') === idx) || t2 === type || (type === 'ctrTitle' && t2 === 'title') || (type === 'subTitle' && t2 === 'body')) {
            const x = xfrmOf(kid(sp, 'spPr'));
            if (x) return x;
          }
        }
      }
      return undefined;
    };
    layout.newPage([W, H]);
    const page = layout.page;
    // background colour
    const bg = find(find(kid(slide, 'cSld'), 'bg'), 'srgbClr');
    if (bg) page.drawRectangle({ x: 0, y: 0, width: W, height: H, color: safeColor(`#${attr(bg, 'val')}`) });

    const drawTree = async (tree: XNode | undefined, tx = (v: Xfrm) => v) => {
      for (const n of kids(tree)) {
        const t = local(n.tag);
        if (t === 'grpSp') {
          const g = find(kid(n, 'grpSpPr'), 'xfrm');
          const off = kid(g, 'off'), ext = kid(g, 'ext'), choff = kid(g, 'chOff'), chext = kid(g, 'chExt');
          if (off && ext && choff && chext) {
            const sx = Number(attr(ext, 'cx')) / (Number(attr(chext, 'cx')) || 1), sy = Number(attr(ext, 'cy')) / (Number(attr(chext, 'cy')) || 1);
            const ox = Number(attr(off, 'x')) / EMU, oy = Number(attr(off, 'y')) / EMU, cx = Number(attr(choff, 'x')) / EMU, cy = Number(attr(choff, 'y')) / EMU;
            await drawTree(n, (v) => tx({ x: ox + (v.x - cx) * sx, y: oy + (v.y - cy) * sy, w: v.w * sx, h: v.h * sy }));
          } else await drawTree(n, tx);
          continue;
        }
        if (t === 'sp') {
          const ph = find(kid(n, 'nvSpPr'), 'ph');
          const pos = xfrmOf(kid(n, 'spPr')) ?? phPos(ph);
          if (!pos) continue;
          const box = tx(pos);
          const fill = find(find(kid(n, 'spPr'), 'solidFill'), 'srgbClr');
          if (fill && !find(kid(n, 'spPr'), 'noFill')) page.drawRectangle({ x: box.x, y: H - box.y - box.h, width: box.w, height: box.h, color: safeColor(`#${attr(fill, 'val')}`) });
          const body = kid(n, 'txBody');
          if (!body) continue;
          const phType = attr(ph, 'type');
          const defSize = phType === 'title' || phType === 'ctrTitle' ? 36 : phType === 'subTitle' ? 22 : 18;
          const anchor = attr(kid(body, 'bodyPr'), 'anchor');
          const blocks = pptxParagraphs(body, defSize, !!ph && (!phType || phType === 'body'));
          const ins = 7.2;
          await layout.drawAt(page, blocks, box.x + ins, box.y + 3.6, Math.max(10, box.w - ins * 2), box.y + box.h + 40, anchor === 'ctr' ? 'middle' : anchor === 'b' ? 'bottom' : phType === 'ctrTitle' || phType === 'title' ? 'middle' : 'top', box.h - 7);
        } else if (t === 'pic') {
          const pos = xfrmOf(kid(n, 'spPr'));
          const id = attr(find(n, 'blip'), 'embed');
          const data = id ? files.get(rels.get(id) ?? '') : undefined;
          if (!pos || !data) continue;
          const box = tx(pos);
          const img = await layout.image(data);
          if (img) page.drawImage(img, { x: box.x, y: H - box.y - box.h, width: box.w, height: box.h });
        } else if (t === 'graphicFrame') {
          const chartRef = findAll(n, 'chart').find((x) => attr(x, 'id'));
          if (chartRef) {
            const pos = xfrmOf(n);
            const cp = rels.get(attr(chartRef, 'id')!);
            const spec = cp ? parseChart(root(parseXml(text(files.get(cp))))) : undefined;
            if (pos && spec) { const box = tx(pos); drawChart(page, await layout.font({}), spec, { x: box.x, top: box.y, w: box.w, h: box.h }); }
            continue;
          }
          const tbl = find(n, 'tbl');
          const pos = xfrmOf(n);
          if (!tbl || !pos) continue;
          const box = tx(pos);
          const widths = kids(kid(tbl, 'tblGrid'), 'gridCol').map((g) => Number(attr(g, 'w')) / EMU);
          let y = box.y;
          for (const tr of kids(tbl, 'tr')) {
            const rh = Math.max(Number(attr(tr, 'h') ?? 0) / EMU, 14);
            let x = box.x;
            let maxH = rh;
            const tcs = kids(tr, 'tc');
            for (let c = 0; c < tcs.length; c++) {
              const w = widths[c] ?? box.w / tcs.length;
              const blocks = pptxParagraphs(kid(tcs[c], 'txBody'), 14, false);
              const used = (await layout.drawAt(page, blocks, x + 4, y + 3, w - 8)) - y + 3;
              maxH = Math.max(maxH, used);
              x += w;
            }
            x = box.x;
            for (let c = 0; c < tcs.length; c++) {
              const w = widths[c] ?? box.w / tcs.length;
              page.drawRectangle({ x, y: H - y - maxH, width: w, height: maxH, borderColor: safeColor('#999999'), borderWidth: 0.5 });
              x += w;
            }
            y += maxH;
          }
        } else if (t === 'cxnSp') {
          // charts / connectors: not drawn
        }
      }
    };
    await drawTree(find(kid(slide, 'cSld'), 'spTree'));
    if (findAll(slide, 'graphicData').some((g) => /diagram/.test(attr(g, 'uri') ?? ''))) warnings.push('SmartArt diagrams are not drawn by the built-in converter (LibreOffice draws them)');
  }
  if (!layout.page) layout.newPage();
  return { pdf: await layout.doc.save({ objectsPerTick: 5000 }), warnings: [...new Set([...warnings, ...layout.warnings])] };
}

function pptxParagraphs(body: XNode | undefined, defSize: number, bullets: boolean): Block[] {
  const out: Block[] = [];
  for (const p of kids(body, 'p')) {
    const ppr = kid(p, 'pPr');
    const algn = attr(ppr, 'algn');
    const lvl = Number(attr(ppr, 'lvl') ?? 0);
    const runs: Run[] = [];
    for (const r of kids(p)) {
      const t = local(r.tag);
      if (t === 'br') { runs.push({ text: '\n' }); continue; }
      if (t !== 'r' && t !== 'fld') continue;
      const rpr = kid(r, 'rPr');
      const clr = attr(find(find(rpr, 'solidFill'), 'srgbClr'), 'val');
      runs.push({
        text: textOf(kid(r, 't')), bold: attr(rpr, 'b') === '1', italic: attr(rpr, 'i') === '1', underline: !!attr(rpr, 'u') && attr(rpr, 'u') !== 'none',
        size: attr(rpr, 'sz') ? Number(attr(rpr, 'sz')) / 100 : undefined, color: clr ? `#${clr}` : undefined,
      });
    }
    const hasText = runs.some((r) => r.text.trim());
    const noBullet = !!kid(ppr, 'buNone');
    const explicitBullet = !!kid(ppr, 'buChar') || !!kid(ppr, 'buAutoNum');
    out.push({
      type: 'p', runs: runs.length ? runs : [{ text: '' }], size: defSize * (lvl ? 0.9 : 1),
      align: algn === 'ctr' ? 'center' : algn === 'r' ? 'right' : algn === 'just' ? 'justify' : undefined,
      list: hasText && !noBullet && (explicitBullet || bullets) ? { ordered: !!kid(ppr, 'buAutoNum'), level: lvl, index: out.length + 1 } : undefined,
      spaceAfter: defSize * 0.25, lineHeight: 1.15,
    });
  }
  return out;
}

/* ================================================================== HTML */

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', euro: '€', hellip: '…', mdash: '—', ndash: '–', laquo: '«', raquo: '»', bull: '•', middot: '·', deg: '°', times: '×' };
const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENT[e.toLowerCase()] ?? m));

interface HNode { tag: string; attrs: Record<string, string>; children: HNode[]; text?: string }

/** Tolerant HTML tree builder (enough for documents, e-mails and reports). */
export function parseHtml(src: string): HNode {
  const rootNode: HNode = { tag: 'root', attrs: {}, children: [] };
  const stack: HNode[] = [rootNode];
  const VOID = new Set(['br', 'img', 'hr', 'meta', 'link', 'input', 'col', 'source', 'wbr']);
  const AUTOCLOSE: Record<string, string[]> = { p: ['p'], li: ['li'], tr: ['tr', 'td', 'th'], td: ['td', 'th'], th: ['td', 'th'], option: ['option'] };
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<!doctype[^>]*>|<\/?([a-zA-Z][\w:-]*)((?:\s+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*\/?>|([^<]+)|</g;
  let m: RegExpExecArray | null;
  src = src.replace(/<(script|style|head|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, '');
  while ((m = re.exec(src))) {
    const [full, tagName, attrsSrc, txt] = m;
    if (txt !== undefined) { stack[stack.length - 1].children.push({ tag: '#text', attrs: {}, children: [], text: decode(txt) }); continue; }
    if (!tagName) { if (full === '<') stack[stack.length - 1].children.push({ tag: '#text', attrs: {}, children: [], text: '<' }); continue; }
    const tag = tagName.toLowerCase();
    if (full.startsWith('</')) {
      const i = stack.map((s) => s.tag).lastIndexOf(tag);
      if (i > 0) stack.length = i;
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const a of (attrsSrc ?? '').matchAll(/([^\s=>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) attrs[a[1].toLowerCase()] = decode(a[2] ?? a[3] ?? a[4] ?? '');
    const close = AUTOCLOSE[tag];
    if (close) {
      const top = stack[stack.length - 1];
      if (close.includes(top.tag)) stack.pop();
      if (tag === 'tr' && ['td', 'th'].includes(stack[stack.length - 1]?.tag)) { stack.pop(); if (stack[stack.length - 1]?.tag === 'tr') stack.pop(); }
    }
    const node: HNode = { tag, attrs, children: [] };
    stack[stack.length - 1].children.push(node);
    if (!VOID.has(tag) && !full.endsWith('/>')) stack.push(node);
  }
  return rootNode;
}

function cssColor(style: string | undefined): string | undefined {
  const m = /(?:^|;)\s*color\s*:\s*(#[0-9a-f]{3,6}|rgb\([^)]*\))/i.exec(style ?? '');
  return m?.[1];
}

export async function htmlToPdf(src: string, fonts: FontProvider, o: { title?: string; images?: (src: string) => Uint8Array | undefined } = {}): Promise<{ pdf: Uint8Array; warnings: string[] }> {
  const tree = parseHtml(src);
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(src);
  const blocks: Block[] = [];
  const counters: number[] = [];

  const inline = (n: HNode, style: Run, out: Run[]) => {
    for (const c of n.children) {
      if (c.tag === '#text') { out.push({ ...style, text: (c.text ?? '').replace(/\s+/g, ' ') }); continue; }
      const s: Run = { ...style, text: '' };
      switch (c.tag) {
        case 'b': case 'strong': s.bold = true; break;
        case 'i': case 'em': case 'cite': s.italic = true; break;
        case 'u': case 'ins': s.underline = true; break;
        case 's': case 'del': case 'strike': s.strike = true; break;
        case 'code': case 'kbd': case 'tt': s.mono = true; break;
        case 'sup': s.sup = true; break;
        case 'a': s.link = c.attrs.href; break;
        case 'br': out.push({ ...style, text: '\n' }); continue;
        case 'img': continue;
      }
      if (/font-weight\s*:\s*(bold|[6-9]00)/i.test(c.attrs.style ?? '')) s.bold = true;
      if (/font-style\s*:\s*italic/i.test(c.attrs.style ?? '')) s.italic = true;
      const col = cssColor(c.attrs.style) ?? c.attrs.color;
      if (col) s.color = col;
      inline(c, s, out);
    }
  };
  const BLOCK = new Set(['p', 'div', 'section', 'article', 'header', 'footer', 'main', 'aside', 'nav', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'table', 'blockquote', 'pre', 'hr', 'img', 'figure', 'figcaption', 'dl', 'dt', 'dd', 'body', 'html', 'form', 'fieldset', 'address', 'center']);
  const isBlock = (n: HNode) => BLOCK.has(n.tag);
  const flushInline = (nodes: HNode[], extra: Partial<Para> = {}) => {
    const runs: Run[] = [];
    inline({ tag: 'x', attrs: {}, children: nodes }, { text: '' }, runs);
    // trim
    if (runs.length) { runs[0].text = runs[0].text.replace(/^\s+/, ''); runs[runs.length - 1].text = runs[runs.length - 1].text.replace(/\s+$/, ''); }
    if (runs.some((r) => r.text.trim())) blocks.push({ type: 'p', runs, ...extra });
  };
  const alignOf = (n: HNode): Para['align'] => {
    const a = (n.attrs.align ?? /text-align\s*:\s*(\w+)/i.exec(n.attrs.style ?? '')?.[1] ?? '').toLowerCase();
    return a === 'center' ? 'center' : a === 'right' ? 'right' : a === 'justify' ? 'justify' : n.tag === 'center' ? 'center' : undefined;
  };
  const imgBlock = (n: HNode) => {
    const s = n.attrs.src ?? '';
    let bytes: Uint8Array | undefined;
    const dm = /^data:image\/(png|jpe?g);base64,(.*)$/i.exec(s);
    if (dm) bytes = Uint8Array.from(atob(dm[2]), (ch) => ch.charCodeAt(0));
    else bytes = o.images?.(s);
    if (bytes) blocks.push({ type: 'image', bytes, width: n.attrs.width ? Number(n.attrs.width) * 0.75 : undefined, align: 'center' });
  };
  const walk = (n: HNode, listLevel = -1, ordered = false) => {
    let pending: HNode[] = [];
    const flush = (extra: Partial<Para> = {}) => { if (pending.length) flushInline(pending, extra); pending = []; };
    for (const c of n.children) {
      if (c.tag === '#text' || !isBlock(c)) { pending.push(c); continue; }
      flush(n.tag === 'li' ? {} : { align: alignOf(n) });
      if (/(?:page-)?break-before\s*:\s*(?:always|page)/i.test(c.attrs.style ?? '') && blocks.length) blocks.push({ type: 'pagebreak' });
      const hm = /^h([1-6])$/.exec(c.tag);
      if (hm) { flushInline(c.children, { heading: Number(hm[1]), align: alignOf(c) }); continue; }
      switch (c.tag) {
        case 'hr': blocks.push({ type: 'hr' }); break;
        case 'img': imgBlock(c); break;
        case 'pre': blocks.push({ type: 'p', runs: [{ text: textOfH(c), mono: true }], shade: '#f4f5f7', size: 9 }); break;
        case 'ul': case 'ol': {
          counters[listLevel + 1] = 0;
          for (const li of c.children.filter((x) => x.tag === 'li')) {
            counters[listLevel + 1]++;
            const inl = li.children.filter((x) => x.tag === '#text' || !isBlock(x));
            const runs: Run[] = [];
            inline({ tag: 'x', attrs: {}, children: inl }, { text: '' }, runs);
            if (runs.length) runs[0].text = runs[0].text.replace(/^\s+/, '');
            blocks.push({ type: 'p', runs: runs.length ? runs : [{ text: '' }], list: { ordered: c.tag === 'ol', level: listLevel + 1, index: counters[listLevel + 1] } });
            for (const sub of li.children.filter((x) => isBlock(x))) {
              if (sub.tag === 'ul' || sub.tag === 'ol') walk({ tag: 'x', attrs: {}, children: [sub] }, listLevel + 1, sub.tag === 'ol');
              else walk({ tag: 'x', attrs: {}, children: [sub] }, listLevel + 1);
            }
          }
          break;
        }
        case 'table': {
          const rows: TableBlock['rows'] = [];
          const collect = (t: HNode) => {
            for (const x of t.children) {
              if (x.tag === 'tr') {
                rows.push({
                  header: x.children.every((td) => td.tag !== 'td'),
                  cells: x.children.filter((td) => td.tag === 'td' || td.tag === 'th').map((td) => {
                    const runs: Run[] = [];
                    inline(td, { text: '', bold: td.tag === 'th' }, runs);
                    if (runs.length) { runs[0].text = runs[0].text.replace(/^\s+/, ''); }
                    return { blocks: [{ type: 'p', runs: runs.length ? runs : [{ text: '' }], align: alignOf(td) } as Para], span: Number(td.attrs.colspan ?? 1), header: td.tag === 'th' };
                  }),
                });
              } else if (['thead', 'tbody', 'tfoot'].includes(x.tag)) collect(x);
            }
          };
          collect(c);
          if (rows.length) blocks.push({ type: 'table', rows, border: c.attrs.border !== '0' });
          break;
        }
        case 'blockquote': {
          const start = blocks.length;
          walk(c, listLevel);
          for (let i = start; i < blocks.length; i++) { const b = blocks[i]; if (b.type === 'p') { b.indent = (b.indent ?? 0) + 24; b.runs = b.runs.map((r) => ({ ...r, italic: true })); } }
          break;
        }
        default:
          walk(c, listLevel, ordered);
      }
    }
    flush({ align: alignOf(n) });
  };
  walk(tree);
  const layout = new Layout({ fonts, title: o.title ?? titleMatch?.[1]?.trim() });
  await layout.init();
  await layout.render(blocks);
  return { pdf: await layout.doc.save({ objectsPerTick: 5000 }), warnings: layout.warnings };
}

function textOfH(n: HNode): string {
  if (n.tag === '#text') return n.text ?? '';
  if (n.tag === 'br') return '\n';
  return n.children.map(textOfH).join('');
}
