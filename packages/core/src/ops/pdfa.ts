/*
 * PDF/A (archival) conversion and checks, plus accessibility (PDF/UA-style) checks.
 *
 * convertToPdfa fixes what can be fixed in place: embeds substitutes for non-embedded
 * fonts (Liberation Sans for Helvetica/Arial, Foxit fonts for Times/Courier/Symbol/
 * Dingbats, all freely redistributable), removes JavaScript and forbidden actions,
 * fixes annotation flags/appearances, handles attachments (PDF/A-3) and lets pdf-lib
 * write the sRGB OutputIntent, XMP metadata and file ID. Pages whose fonts cannot be
 * fixed may be rasterised. The checks are practical heuristics, not a veraPDF replacement.
 */
import fontkit from '@cantoo/fontkit';
import { PDFArray, PDFBool, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, PDFString, PDFHexString, decodePDFRawStream } from '@cantoo/pdf-lib';
import { Encodings, Font as AfmFont } from '@cantoo/pdf-lib/standard-fonts';
import type { Engine } from '../engine.js';
import type { FontProvider } from '../fonts.js';
import { PdfToolError } from '../util.js';
import { load, save, loadToRead } from './common.js';
import { rasterize } from './engineOps.js';

const N = (s: string) => PDFName.of(s);

/* ------------------------------------------------------------------ helpers */

function streamText(doc: PDFDocument, ref: unknown): string {
  const s = ref instanceof PDFRef ? doc.context.lookup(ref) : ref;
  if (!(s instanceof PDFStream)) return '';
  try {
    const bytes = s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : (s as any).getContents?.() ?? new Uint8Array();
    let out = '';
    for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return out;
  } catch { return ''; }
}

function allDicts(doc: PDFDocument): { ref: PDFRef; dict: PDFDict }[] {
  const out: { ref: PDFRef; dict: PDFDict }[] = [];
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict) out.push({ ref, dict: obj });
    else if (obj instanceof PDFStream) out.push({ ref, dict: obj.dict });
  }
  return out;
}

const nameOf = (v: unknown) => (v instanceof PDFName ? v.decodeText() : undefined);

/** Fonts referenced anywhere (indirect and direct dictionaries in resources). */
function fontDicts(doc: PDFDocument): PDFDict[] {
  const seen = new Set<PDFDict>();
  for (const { dict } of allDicts(doc)) {
    if (dict.get(N('Type')) === N('Font')) seen.add(dict);
    // direct font dicts inside resource dictionaries
    const fontRes = dict.lookup(N('Font'));
    if (fontRes instanceof PDFDict && dict.get(N('Type')) !== N('Font')) {
      for (const [, v] of fontRes.entries()) {
        const f = v instanceof PDFRef ? doc.context.lookup(v) : v;
        if (f instanceof PDFDict) seen.add(f);
      }
    }
  }
  return [...seen];
}

function isEmbedded(doc: PDFDocument, font: PDFDict): boolean | 'type3' {
  const sub = nameOf(font.get(N('Subtype')));
  if (sub === 'Type3') return 'type3';
  let fd: unknown;
  if (sub === 'Type0') {
    const desc = font.lookup(N('DescendantFonts'));
    const d0 = desc instanceof PDFArray ? desc.lookup(0) : undefined;
    fd = d0 instanceof PDFDict ? d0.lookup(N('FontDescriptor')) : undefined;
  } else fd = font.lookup(N('FontDescriptor'));
  return fd instanceof PDFDict && !!(fd.get(N('FontFile')) || fd.get(N('FontFile2')) || fd.get(N('FontFile3')));
}

/* ------------------------------------------------------------------ font substitution */

type Kind = 'sans' | 'serif' | 'mono' | 'symbol' | 'dingbats';

function classify(base: string): { kind: Kind; bold: boolean; italic: boolean } {
  const n = base.replace(/^[A-Z]{6}\+/, '');
  const bold = /bold|black|heavy|semibold|demi|,b(old)?\b/i.test(n);
  const italic = /italic|oblique|,i(talic)?\b/i.test(n);
  if (/^symbol/i.test(n)) return { kind: 'symbol', bold: false, italic: false };
  if (/dingbat|wingding/i.test(n)) return { kind: 'dingbats', bold: false, italic: false };
  if (/courier|mono|consol|menlo|lucida ?console|fixed/i.test(n)) return { kind: 'mono', bold, italic };
  if (/times|serif(?!.*sans)|georgia|garamond|cambria|minion|antiqua|palatino|roman|bookman|century/i.test(n)) return { kind: 'serif', bold, italic };
  return { kind: 'sans', bold, italic };
}

const AFM: Record<Kind, [string, string, string, string]> = {
  sans: ['Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique'],
  serif: ['Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic'],
  mono: ['Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique'],
  symbol: ['Symbol', 'Symbol', 'Symbol', 'Symbol'],
  dingbats: ['ZapfDingbats', 'ZapfDingbats', 'ZapfDingbats', 'ZapfDingbats'],
};
const FILES: Record<Kind, [string, string, string, string]> = {
  sans: ['LiberationSans-Regular.ttf', 'LiberationSans-Bold.ttf', 'LiberationSans-Italic.ttf', 'LiberationSans-BoldItalic.ttf'],
  serif: ['FoxitSerif.pfb', 'FoxitSerifBold.pfb', 'FoxitSerifItalic.pfb', 'FoxitSerifBoldItalic.pfb'],
  mono: ['FoxitFixed.pfb', 'FoxitFixedBold.pfb', 'FoxitFixedItalic.pfb', 'FoxitFixedBoldItalic.pfb'],
  symbol: ['FoxitSymbol.pfb', 'FoxitSymbol.pfb', 'FoxitSymbol.pfb', 'FoxitSymbol.pfb'],
  dingbats: ['FoxitDingbats.pfb', 'FoxitDingbats.pfb', 'FoxitDingbats.pfb', 'FoxitDingbats.pfb'],
};

/** code -> glyph name for the font's encoding (base encoding + /Differences) */
function encodingNames(doc: PDFDocument, font: PDFDict, kind: Kind): Map<number, string> {
  const map = new Map<number, string>();
  const base = kind === 'symbol' ? Encodings.Symbol : kind === 'dingbats' ? Encodings.ZapfDingbats : Encodings.WinAnsi;
  for (const cp of base.supportedCodePoints) { const e = base.encodeUnicodeCodePoint(cp); map.set(e.code, e.name); }
  const enc = font.lookup(N('Encoding'));
  const diffs = enc instanceof PDFDict ? enc.lookup(N('Differences')) : undefined;
  if (diffs instanceof PDFArray) {
    let code = 0;
    for (const v of diffs.asArray()) {
      const x = v instanceof PDFRef ? doc.context.lookup(v) : v;
      if (x instanceof PDFNumber) code = x.asNumber();
      else if (x instanceof PDFName) map.set(code++, x.decodeText());
    }
  }
  return map;
}

const NAME_TO_UNICODE = (() => {
  const m = new Map<string, number>();
  for (const cp of Encodings.WinAnsi.supportedCodePoints) m.set(Encodings.WinAnsi.encodeUnicodeCodePoint(cp).name, cp);
  return m;
})();

function glyphUnicode(name: string): number | undefined {
  const u = /^uni([0-9A-F]{4})$/i.exec(name) ?? /^u([0-9A-F]{4,6})$/i.exec(name);
  if (u) return parseInt(u[1], 16);
  return NAME_TO_UNICODE.get(name);
}

/** pdf.js ships the Foxit fonts as bare CFF (despite the .pfb name); real PFB is converted too. */
function type1Program(bytes: Uint8Array): { kind: 'cff'; data: Uint8Array; name?: string } | { kind: 'type1'; data: Uint8Array; l1: number; l2: number; l3: number; name?: string } {
  if (bytes[0] === 1 && bytes[1] === 0) {
    // CFF: header, then the Name INDEX holding the font name
    const hdr = bytes[2];
    const count = (bytes[hdr] << 8) | bytes[hdr + 1];
    let name: string | undefined;
    if (count >= 1) {
      const offSize = bytes[hdr + 2];
      const off = (i: number) => { let v = 0; for (let k = 0; k < offSize; k++) v = (v << 8) | bytes[hdr + 3 + i * offSize + k]; return v; };
      const base = hdr + 3 + (count + 1) * offSize - 1;
      name = String.fromCharCode(...bytes.subarray(base + off(0), base + off(1)));
    }
    return { kind: 'cff', data: bytes, name };
  }
  const parts: Uint8Array[] = [];
  const lens: number[] = [];
  let i = 0;
  while (i + 6 <= bytes.length && bytes[i] === 0x80 && bytes[i + 1] !== 3) {
    const len = bytes[i + 2] | (bytes[i + 3] << 8) | (bytes[i + 4] << 16) | (bytes[i + 5] << 24);
    parts.push(bytes.subarray(i + 6, i + 6 + len));
    lens.push(len);
    i += 6 + len;
  }
  if (!parts.length) throw new PdfToolError('Unsupported substitute font format');
  const data = new Uint8Array(lens.reduce((a, b) => a + b, 0));
  let o = 0;
  for (const p of parts) { data.set(p, o); o += p.length; }
  const m = /\/FontName\s*\/(\S+)/.exec(new TextDecoder('latin1').decode(data.subarray(0, 4000)));
  return { kind: 'type1', data, l1: lens[0] ?? 0, l2: lens[1] ?? 0, l3: lens[2] ?? 0, name: m?.[1] };
}

async function embedSubstitute(doc: PDFDocument, fonts: FontProvider, font: PDFDict, cache: Map<string, PDFRef>): Promise<string> {
  if (!fonts.standard) throw new PdfToolError('Substitute fonts are not available in this environment');
  const sub = nameOf(font.get(N('Subtype')));
  const base = nameOf(font.get(N('BaseFont'))) ?? 'Helvetica';
  const c = classify(base);
  const vi = (c.bold ? 1 : 0) + (c.italic ? 2 : 0);
  const file = FILES[c.kind][vi];
  const afm = AfmFont.load(AFM[c.kind][vi] as any);
  const names = encodingNames(doc, font, c.kind);
  let first = (font.lookup(N('FirstChar')) as PDFNumber | undefined)?.asNumber();
  let last = (font.lookup(N('LastChar')) as PDFNumber | undefined)?.asNumber();
  const oldWidths = font.lookup(N('Widths'));
  if (first === undefined || last === undefined || !(oldWidths instanceof PDFArray)) { first = 0; last = 255; }

  const flags = (c.kind === 'symbol' || c.kind === 'dingbats' ? 4 : 32) | (c.kind === 'serif' ? 2 : 0) | (c.kind === 'mono' ? 1 : 0) | (c.italic ? 64 : 0);
  const desc: Record<string, any> = {
    Type: 'FontDescriptor', Flags: flags, ItalicAngle: afm.ItalicAngle ?? 0,
    Ascent: afm.Ascender ?? afm.FontBBox[3], Descent: afm.Descender ?? afm.FontBBox[1], CapHeight: afm.CapHeight ?? afm.FontBBox[3], StemV: afm.StdVW ?? 80,
    FontBBox: afm.FontBBox,
  };
  const widths: number[] = [];
  if (file.endsWith('.ttf')) {
    const bytes = await fonts.standard(file);
    let ref = cache.get(file);
    if (!ref) {
      const st = doc.context.flateStream(bytes, { Length1: bytes.length });
      ref = doc.context.register(st);
      cache.set(file, ref);
    }
    const fk: any = (fontkit as any).create(bytes);
    const k = 1000 / fk.unitsPerEm;
    for (let code = first; code <= last; code++) {
      const nm = names.get(code);
      const cp = nm ? glyphUnicode(nm) : undefined;
      const g = cp !== undefined ? fk.glyphForCodePoint(cp) : undefined;
      widths.push(g && g.id ? Math.round(g.advanceWidth * k) : Math.round((fk.getGlyph(0)?.advanceWidth ?? 500) * k));
    }
    const bb = fk.bbox;
    desc.FontBBox = [bb.minX, bb.minY, bb.maxX, bb.maxY].map((v: number) => Math.round(v * k));
    desc.Ascent = Math.round(fk.ascent * k);
    desc.Descent = Math.round(fk.descent * k);
    desc.CapHeight = Math.round((fk.capHeight || fk.ascent) * k);
    desc.FontFile2 = ref;
    const fname = fk.postscriptName ?? file.replace(/\.ttf$/, '');
    desc.FontName = fname;
    font.set(N('Subtype'), N('TrueType'));
    font.set(N('BaseFont'), N(fname));
    // a TrueType font may only use WinAnsi/MacRoman as base encoding; keep Differences
    const enc = font.lookup(N('Encoding'));
    if (enc instanceof PDFDict) enc.set(N('BaseEncoding'), N('WinAnsiEncoding'));
    else if (!(enc instanceof PDFName) || !/^(WinAnsi|MacRoman)Encoding$/.test(enc.decodeText())) font.set(N('Encoding'), N('WinAnsiEncoding'));
  } else {
    const prog = type1Program(await fonts.standard(file));
    let ref = cache.get(file);
    if (!ref) {
      ref = doc.context.register(prog.kind === 'cff'
        ? doc.context.flateStream(prog.data, { Subtype: 'Type1C' })
        : doc.context.flateStream(prog.data, { Length1: prog.l1, Length2: prog.l2, Length3: prog.l3 }));
      cache.set(file, ref);
    }
    for (let code = first; code <= last; code++) {
      const nm = names.get(code);
      const w = nm ? afm.getWidthOfGlyph(nm) : undefined;
      const old = oldWidths instanceof PDFArray ? (oldWidths.lookup(code - first) as PDFNumber | undefined)?.asNumber() : undefined;
      widths.push(typeof w === 'number' ? w : old ?? 0);
    }
    if (prog.kind === 'cff') desc.FontFile3 = ref; else desc.FontFile = ref;
    desc.FontName = (prog.name ?? file.replace(/\.pfb$/, '')).replace(/[^!-~]|[()<>[\]{}/%#]/g, '');
    font.set(N('BaseFont'), N(desc.FontName));
    if (sub !== 'Type1') font.set(N('Subtype'), N('Type1'));
  }
  font.set(N('FirstChar'), PDFNumber.of(first));
  font.set(N('LastChar'), PDFNumber.of(last));
  font.set(N('Widths'), doc.context.obj(widths));
  font.set(N('FontDescriptor'), doc.context.register(doc.context.obj(desc)));
  return `${base} → ${desc.FontName}`;
}

/* ------------------------------------------------------------------ conversion */

const FORBIDDEN_ACTIONS = new Set(['Launch', 'Sound', 'Movie', 'ResetForm', 'ImportData', 'JavaScript', 'Hide', 'SetOCGState', 'Rendition', 'Trans', 'GoTo3DView', 'RichMediaExecute']);
const FORBIDDEN_ANNOTS = new Set(['Sound', 'Movie', 'Screen', '3D', 'RichMedia', 'TrapNet']);

export interface PdfaOptions {
  /** 2b (default), 3b (allows any attachment), 2u/3u (also requires Unicode text) */
  level?: '2b' | '2u' | '3b' | '3u';
  /** rasterise pages that use fonts which cannot be embedded (default true) */
  rasterizeUnfixable?: boolean;
  dpi?: number;
}

/** Embed metric-compatible substitutes for non-embedded simple fonts (Helvetica, Times, Courier, Arial…). */
export async function embedMissingFonts(doc: PDFDocument, fonts: FontProvider, fixes: string[] = [], warnings: string[] = []): Promise<{ fixes: string[]; warnings: string[] }> {
  const cache = new Map<string, PDFRef>();
  for (const f of fontDicts(doc)) {
    if (isEmbedded(doc, f) !== false) continue;
    if (nameOf(f.get(N('Subtype'))) === 'Type0') { warnings.push(`CID font ${nameOf(f.get(N('BaseFont')))} is not embedded and cannot be substituted`); continue; }
    try { fixes.push(`embedded font ${await embedSubstitute(doc, fonts, f, cache)}`); } catch (e: any) { warnings.push(`font ${nameOf(f.get(N('BaseFont')))}: ${e?.message ?? e}`); }
  }
  return { fixes, warnings };
}

/** Declare PDF/UA-1 conformance in the XMP metadata (adds dc:title too), keeping existing metadata. */
export function declarePdfUa(doc: PDFDocument, title: string) {
  const ctx = doc.context;
  const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const ua = `<rdf:Description rdf:about="" xmlns:pdfuaid="http://www.aiim.org/pdfua/ns/id/"><pdfuaid:part>1</pdfuaid:part></rdf:Description>`;
  const dc = `<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title><rdf:Alt><rdf:li xml:lang="x-default">${esc(title)}</rdf:li></rdf:Alt></dc:title></rdf:Description>`;
  let xmp = streamText(doc, doc.catalog.get(N('Metadata')));
  if (xmp && /<\/rdf:RDF>/.test(xmp)) {
    xmp = xmp.replace(/<rdf:Description[^>]*xmlns:pdfuaid[^>]*>[\s\S]*?<\/rdf:Description>/g, '').replace(/\s+pdfuaid:part="\d"/g, '');
    if (!/<dc:title>/.test(xmp)) xmp = xmp.replace('</rdf:RDF>', () => `${dc}</rdf:RDF>`);
    xmp = xmp.replace('</rdf:RDF>', () => `${ua}</rdf:RDF>`);
  } else {
    xmp = `<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">${dc}${ua}</rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
  }
  const stream = ctx.stream(new TextEncoder().encode(xmp), { Type: 'Metadata', Subtype: 'XML' });
  doc.catalog.set(N('Metadata'), ctx.register(stream));
}

export async function convertToPdfa(engine: Engine | undefined, fonts: FontProvider, bytes: Uint8Array, o: PdfaOptions = {}): Promise<{ bytes: Uint8Array; level: string; fixes: string[]; warnings: string[] }> {
  const level = (o.level ?? '2b').toUpperCase();
  const part = Number(level[0]);
  let doc = await load(bytes);
  if (doc.isEncrypted) throw new PdfToolError('PDF/A does not allow encryption: remove the password first');
  const fixes: string[] = [];
  const warnings: string[] = [];

  // 1. fonts that cannot be fixed → rasterise their pages
  const unfixable = fontDicts(doc).filter((f) => isEmbedded(doc, f) === false && nameOf(f.get(N('Subtype'))) === 'Type0');
  if (unfixable.length) {
    const pages = pagesUsingFonts(doc, new Set(unfixable));
    if (o.rasterizeUnfixable !== false && engine && pages.length) {
      bytes = await rasterize(engine, await doc.save(), pages.map((p) => p + 1).join(','), o.dpi ?? 200, 0.85);
      doc = await load(bytes);
      fixes.push(`rasterised page(s) ${pages.map((p) => p + 1).join(', ')}: they used non-embedded CID fonts`);
    } else warnings.push(`${unfixable.length} non-embedded CID font(s) remain (pages ${pages.map((p) => p + 1).join(', ') || '?'}): the file will not validate`);
  }

  // 2. embed substitutes for simple non-embedded fonts
  await embedMissingFonts(doc, fonts, fixes, warnings);

  // 3. actions, scripts, annotations, images, graphics states
  const catalog = doc.catalog;
  const names = catalog.lookup(N('Names'));
  if (names instanceof PDFDict && names.has(N('JavaScript'))) { names.delete(N('JavaScript')); fixes.push('removed document JavaScript'); }
  for (const k of ['AA', 'Requirements', 'Collection', 'NeedsRendering']) if (catalog.has(N(k))) { catalog.delete(N(k)); fixes.push(`removed catalog /${k}`); }
  const oa = catalog.lookup(N('OpenAction'));
  if (oa instanceof PDFDict && FORBIDDEN_ACTIONS.has(nameOf(oa.get(N('S'))) ?? '')) { catalog.delete(N('OpenAction')); fixes.push('removed forbidden open action'); }
  let actions = 0, annotsFixed = 0, annotsRemoved = 0, apMade = 0, interp = 0, tr = 0;
  for (const { dict } of allDicts(doc)) {
    const type = nameOf(dict.get(N('Type')));
    if (dict.has(N('AA')) && (type === 'Page' || type === 'Annot' || dict.has(N('FT')) || dict.has(N('Subtype')))) { dict.delete(N('AA')); actions++; }
    const a = dict.lookup(N('A'));
    if (a instanceof PDFDict && FORBIDDEN_ACTIONS.has(nameOf(a.get(N('S'))) ?? '')) { dict.delete(N('A')); actions++; }
    if (a instanceof PDFDict && a.has(N('Next'))) a.delete(N('Next'));
    if (nameOf(dict.get(N('Subtype'))) === 'Image' && dict.get(N('Interpolate')) === PDFBool.True) { dict.set(N('Interpolate'), PDFBool.False); interp++; }
    if (dict.has(N('Alternates'))) dict.delete(N('Alternates'));
    if (dict.has(N('OPI'))) dict.delete(N('OPI'));
    if (type === 'ExtGState' && dict.has(N('TR'))) { dict.delete(N('TR')); tr++; }
    if (type === 'ExtGState' && dict.has(N('TR2')) && nameOf(dict.get(N('TR2'))) !== 'Default') { dict.set(N('TR2'), N('Default')); tr++; }
  }
  if (actions) fixes.push(`removed ${actions} script/forbidden action(s)`);
  if (interp) fixes.push(`turned off image interpolation on ${interp} image(s)`);
  if (tr) fixes.push(`removed ${tr} transfer function(s)`);

  for (const page of doc.getPages()) {
    const annots = page.node.lookup(N('Annots'));
    if (!(annots instanceof PDFArray)) continue;
    const keep: unknown[] = [];
    for (let i = 0; i < annots.size(); i++) {
      const raw = annots.get(i);
      const an = annots.lookup(i);
      if (!(an instanceof PDFDict)) continue;
      const st = nameOf(an.get(N('Subtype'))) ?? '';
      if (FORBIDDEN_ANNOTS.has(st) || (part === 2 && st === 'FileAttachment')) { annotsRemoved++; if (raw instanceof PDFRef) doc.context.delete(raw); continue; }
      // print on, hidden/invisible/noview off
      const F = (an.lookup(N('F')) as PDFNumber | undefined)?.asNumber() ?? 0;
      const nf = (F | 4) & ~(1 | 2 | 32 | 256);
      if (nf !== F) { an.set(N('F'), PDFNumber.of(nf)); annotsFixed++; }
      if (st !== 'Popup' && st !== 'Link') {
        const ap = an.lookup(N('AP'));
        if (!(ap instanceof PDFDict) || !ap.has(N('N'))) {
          if (st !== 'Widget') { an.set(N('AP'), doc.context.obj({ N: makeAppearance(doc, an, st) })); apMade++; }
        } else {
          if (ap.has(N('D'))) ap.delete(N('D'));
          if (ap.has(N('R'))) ap.delete(N('R'));
        }
      }
      keep.push(raw);
    }
    if (keep.length !== annots.size()) page.node.set(N('Annots'), doc.context.obj(keep as any));
  }
  if (annotsFixed) fixes.push(`set the print flag on ${annotsFixed} annotation(s)`);
  if (annotsRemoved) fixes.push(`removed ${annotsRemoved} annotation(s) not allowed in PDF/A (multimedia, 3D${part === 2 ? ', file attachments' : ''})`);
  if (apMade) fixes.push(`generated appearances for ${apMade} annotation(s)`);

  // forms: real appearances, no NeedAppearances
  const acro = catalog.lookup(N('AcroForm'));
  if (acro instanceof PDFDict) {
    try { doc.getForm().updateFieldAppearances(); } catch { /* fonts may be missing */ }
    if (acro.has(N('NeedAppearances'))) { acro.delete(N('NeedAppearances')); fixes.push('form appearances generated (NeedAppearances removed)'); }
    if (acro.has(N('XFA'))) { acro.delete(N('XFA')); fixes.push('removed XFA form data'); }
  }

  // optional content configurations need a /Name
  const ocp = catalog.lookup(N('OCProperties'));
  if (ocp instanceof PDFDict) {
    const d = ocp.lookup(N('D'));
    if (d instanceof PDFDict && !d.has(N('Name'))) d.set(N('Name'), PDFString.of('Default'));
    const configs = ocp.lookup(N('Configs'));
    if (configs instanceof PDFArray) configs.asArray().forEach((c, i) => { const cd = configs.lookup(i); if (cd instanceof PDFDict && !cd.has(N('Name'))) cd.set(N('Name'), PDFString.of(`Config ${i + 1}`)); });
  }

  // attachments
  const ef = names instanceof PDFDict ? names.lookup(N('EmbeddedFiles')) : undefined;
  if (ef instanceof PDFDict) {
    if (part === 2) {
      (names as PDFDict).delete(N('EmbeddedFiles'));
      warnings.push('attachments were removed: PDF/A-2 only allows PDF/A attachments (use level 3b to keep any file)');
    } else {
      const specs: PDFRef[] = [];
      const seen = new Set<PDFDict>();
      const walk = (node: PDFDict, depth = 0) => {
        if (depth > 32 || seen.has(node)) return;
        seen.add(node);
        const arr = node.lookup(N('Names'));
        if (arr instanceof PDFArray) for (let i = 1; i < arr.size(); i += 2) {
          const r = arr.get(i);
          const fs = arr.lookup(i);
          if (fs instanceof PDFDict) {
            if (!fs.has(N('AFRelationship'))) fs.set(N('AFRelationship'), N('Unspecified'));
            if (!fs.has(N('UF')) && fs.has(N('F'))) fs.set(N('UF'), fs.get(N('F'))!);
            const efd = fs.lookup(N('EF'));
            const stream = efd instanceof PDFDict ? efd.lookup(N('F')) : undefined;
            if (stream instanceof PDFStream && !stream.dict.has(N('Subtype'))) stream.dict.set(N('Subtype'), N('application/octet-stream'));
            if (r instanceof PDFRef) specs.push(r);
          }
        }
        const kids = node.lookup(N('Kids'));
        if (kids instanceof PDFArray) for (let i = 0; i < kids.size(); i++) { const k = kids.lookup(i); if (k instanceof PDFDict) walk(k, depth + 1); }
      };
      walk(ef);
      if (specs.length) { catalog.set(N('AF'), doc.context.obj(specs)); fixes.push(`linked ${specs.length} attachment(s) as associated files`); }
    }
  }

  // tagging is required for the U levels? (no: tagging is "a"; U only needs Unicode mappings)
  if (level.endsWith('U')) warnings.push('PDF/A-' + level + ' requires a Unicode mapping for all text; fonts without ToUnicode are not fixed');

  doc.convertToPDFA({ conformance: level as any });
  if (!doc.getTitle()) doc.setTitle('Document');
  return { bytes: await save(doc), level: `PDF/A-${level}`, fixes, warnings };
}

/** A simple appearance for an annotation that has none (sticky notes get a note icon). */
function makeAppearance(doc: PDFDocument, an: PDFDict, st: string): PDFRef {
  const r = an.lookup(N('Rect'));
  const nums = r instanceof PDFArray ? r.asArray().map((x) => (x instanceof PDFNumber ? x.asNumber() : 0)) : [0, 0, 18, 18];
  const w = Math.max(1, Math.abs(nums[2] - nums[0])), h = Math.max(1, Math.abs(nums[3] - nums[1]));
  let ops = '';
  if (st === 'Text') {
    const c = an.lookup(N('C'));
    const col = c instanceof PDFArray && c.size() === 3 ? c.asArray().map((x) => (x as PDFNumber).asNumber().toFixed(3)).join(' ') : '1 0.85 0.2';
    ops = `q ${col} rg 0.25 0.25 0.25 RG 0.6 w 0.5 0.5 ${w - 1} ${h - 1} re B 0.25 0.25 0.25 RG ${[0.7, 0.5, 0.3].map((f) => `${w * 0.2} ${h * f} m ${w * 0.8} ${h * f} l S`).join(' ')} Q`;
  }
  return doc.context.register(doc.context.stream(ops, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, w, h], Resources: {} }));
}

function pagesUsingFonts(doc: PDFDocument, targets: Set<PDFDict>): number[] {
  const out: number[] = [];
  const visitRes = (res: unknown, depth: number, seen: Set<unknown>): boolean => {
    const r = res instanceof PDFRef ? doc.context.lookup(res) : res;
    if (!(r instanceof PDFDict) || depth > 8 || seen.has(r)) return false;
    seen.add(r);
    const fontsD = r.lookup(N('Font'));
    if (fontsD instanceof PDFDict) for (const [, v] of fontsD.entries()) { const f = v instanceof PDFRef ? doc.context.lookup(v) : v; if (targets.has(f as PDFDict)) return true; }
    const xo = r.lookup(N('XObject'));
    if (xo instanceof PDFDict) for (const [, v] of xo.entries()) {
      const s = v instanceof PDFRef ? doc.context.lookup(v) : v;
      if (s instanceof PDFStream && visitRes(s.dict.get(N('Resources')), depth + 1, seen)) return true;
    }
    return false;
  };
  doc.getPages().forEach((p, i) => { if (visitRes(p.node.Resources(), 0, new Set())) out.push(i); });
  return out;
}

/* ------------------------------------------------------------------ checks */

export interface Finding { rule: string; severity: 'error' | 'warning'; message: string; count?: number }

export async function checkPdfa(bytes: Uint8Array, level?: string): Promise<{ claimed?: string; target: string; compliant: boolean; findings: Finding[]; note: string }> {
  let doc: PDFDocument;
  try { doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false, parseSpeed: 5000 } as any); } catch (e: any) { throw new PdfToolError(`Could not parse PDF: ${e?.message ?? e}`); }
  const findings: Finding[] = [];
  const add = (rule: string, message: string, severity: Finding['severity'] = 'error', count?: number) => findings.push({ rule, severity, message, ...(count ? { count } : {}) });
  const catalog = doc.catalog;
  const xmp = streamText(doc, catalog.get(N('Metadata')));
  const pm = /pdfaid:part(?:>|\s*=\s*")(\d)/.exec(xmp), cm = /pdfaid:conformance(?:>|\s*=\s*")([ABU])/i.exec(xmp);
  const claimed = pm ? `PDF/A-${pm[1]}${(cm?.[1] ?? '').toLowerCase()}` : undefined;
  const target = (level ?? (claimed ? claimed.slice(6) : '2b')).toLowerCase();
  const part = Number(target[0]);

  if (doc.isEncrypted) add('6.1.3', 'the file is encrypted');
  if (!doc.context.trailerInfo.ID) add('6.1.3', 'the trailer has no file identifier (/ID)');
  if (!xmp) add('6.6.2', 'no XMP metadata stream');
  else if (!claimed) add('6.6.4', 'the XMP metadata does not declare PDF/A conformance (pdfaid)');
  const oi = catalog.lookup(N('OutputIntents'));
  const hasOI = oi instanceof PDFArray && oi.asArray().some((_, i) => { const d = oi.lookup(i); return d instanceof PDFDict && nameOf(d.get(N('S'))) === 'GTS_PDFA1' && d.has(N('DestOutputProfile')); });
  if (!hasOI) add('6.2.3', 'no PDF/A output intent (ICC profile); device colours are not allowed without it');

  const notEmbedded = fontDicts(doc).filter((f) => isEmbedded(doc, f) === false).map((f) => nameOf(f.get(N('BaseFont'))) ?? '?');
  if (notEmbedded.length) add('6.2.11.4', `fonts not embedded: ${[...new Set(notEmbedded)].slice(0, 12).join(', ')}`, 'error', notEmbedded.length);

  const names = catalog.lookup(N('Names'));
  if (names instanceof PDFDict && names.has(N('JavaScript'))) add('6.6.1', 'the document contains JavaScript');
  if (catalog.has(N('AA'))) add('6.6.2', 'the catalog has additional actions (/AA)');
  const acro = catalog.lookup(N('AcroForm'));
  if (acro instanceof PDFDict && acro.get(N('NeedAppearances')) === PDFBool.True) add('6.4.1', 'form fields have no appearances (NeedAppearances)');
  if (acro instanceof PDFDict && acro.has(N('XFA'))) add('6.4.2', 'XFA forms are not allowed');
  const ef = names instanceof PDFDict ? names.lookup(N('EmbeddedFiles')) : undefined;
  if (ef && part === 2) add('6.8', 'attachments are present (PDF/A-2 allows only PDF/A attachments)', 'warning');

  let actions = 0, badAnnots = 0, noAp = 0, hidden = 0, interp = 0, tr = 0, lzw = 0, ps = 0, transp = 0, cmyk = false, rgb = false;
  for (const { dict } of allDicts(doc)) {
    const a = dict.lookup(N('A'));
    if (a instanceof PDFDict && FORBIDDEN_ACTIONS.has(nameOf(a.get(N('S'))) ?? '')) actions++;
    if (dict.has(N('AA')) && dict !== catalog) actions++;
    const type = nameOf(dict.get(N('Type')));
    const st = nameOf(dict.get(N('Subtype')));
    if (st === 'Image' && dict.get(N('Interpolate')) === PDFBool.True) interp++;
    if (st === 'PS' || (type === 'XObject' && st === 'PS')) ps++;
    if (type === 'ExtGState' && (dict.has(N('TR')) || (dict.has(N('TR2')) && nameOf(dict.get(N('TR2'))) !== 'Default'))) tr++;
    if (type === 'ExtGState') {
      const ca = (dict.lookup(N('ca')) as PDFNumber | undefined)?.asNumber(), CA = (dict.lookup(N('CA')) as PDFNumber | undefined)?.asNumber();
      const sm = dict.get(N('SMask'));
      if ((ca !== undefined && ca < 1) || (CA !== undefined && CA < 1) || (sm && nameOf(sm) !== 'None')) transp++;
    }
    if (st === 'Image' && dict.has(N('SMask'))) transp++;
    const filt = dict.get(N('Filter'));
    if (nameOf(filt) === 'LZWDecode' || (filt instanceof PDFArray && filt.asArray().some((x) => nameOf(x) === 'LZWDecode'))) lzw++;
    const cs = nameOf(dict.get(N('ColorSpace')));
    if (cs === 'DeviceCMYK') cmyk = true;
    if (cs === 'DeviceRGB') rgb = true;
  }
  for (const page of doc.getPages()) {
    const annots = page.node.lookup(N('Annots'));
    if (!(annots instanceof PDFArray)) continue;
    for (let i = 0; i < annots.size(); i++) {
      const an = annots.lookup(i);
      if (!(an instanceof PDFDict)) continue;
      const st = nameOf(an.get(N('Subtype')));
      if (FORBIDDEN_ANNOTS.has(st ?? '')) badAnnots++;
      const F = (an.lookup(N('F')) as PDFNumber | undefined)?.asNumber() ?? 0;
      if (st !== 'Popup' && ((F & 4) === 0 || (F & (1 | 2 | 32)) !== 0)) hidden++;
      if (st !== 'Popup' && st !== 'Link' && !(an.lookup(N('AP')) instanceof PDFDict)) noAp++;
    }
  }
  if (actions) add('6.6.1', 'forbidden actions or additional actions (scripts, launch, multimedia…)', 'error', actions);
  if (badAnnots) add('6.3.1', 'annotation types not allowed (multimedia, 3D…)', 'error', badAnnots);
  if (hidden) add('6.3.2', 'annotations without the print flag, or hidden', 'error', hidden);
  if (noAp) add('6.3.3', 'annotations without an appearance stream', 'error', noAp);
  if (interp) add('6.2.8', 'images with Interpolate=true', 'error', interp);
  if (tr) add('6.2.5', 'transfer functions in graphics states', 'error', tr);
  if (lzw) add('6.1.7', 'LZW-compressed streams', 'error', lzw);
  if (ps) add('6.2.9', 'PostScript XObjects', 'error', ps);
  if (transp && part === 1) add('6.4', 'transparency is not allowed in PDF/A-1', 'error', transp);
  if (cmyk && hasOI) {
    const n = oi instanceof PDFArray ? ((oi.lookup(0) as PDFDict)?.lookup(N('DestOutputProfile')) as PDFStream | undefined)?.dict.lookup(N('N')) as PDFNumber | undefined : undefined;
    if (n?.asNumber() === 3) add('6.2.4.3', 'DeviceCMYK is used but the output intent is RGB', 'error');
  }
  if (rgb && hasOI) {
    const n = oi instanceof PDFArray ? ((oi.lookup(0) as PDFDict)?.lookup(N('DestOutputProfile')) as PDFStream | undefined)?.dict.lookup(N('N')) as PDFNumber | undefined : undefined;
    if (n?.asNumber() === 4) add('6.2.4.3', 'DeviceRGB is used but the output intent is CMYK', 'error');
  }
  // Info ↔ XMP title consistency
  const title = doc.getTitle();
  if (xmp && title && !xmp.includes('dc:title')) add('6.6.3', 'the title in the document info is missing from the XMP metadata', 'warning');
  const headerOk = new TextDecoder('latin1').decode(bytes.subarray(0, 20));
  if (!/^%PDF-1\.[0-7]/.test(headerOk)) add('6.1.2', 'invalid file header');
  if (target.endsWith('u')) {
    const noUni = fontDicts(doc).filter((f) => !f.has(N('ToUnicode')) && nameOf(f.get(N('Subtype'))) === 'Type0').length;
    if (noUni) add('6.2.11.7', 'CID fonts without a ToUnicode map (required for level U)', 'error', noUni);
  }
  const errors = findings.filter((f) => f.severity === 'error').length;
  return {
    claimed, target: `PDF/A-${target}`, compliant: errors === 0 && !!claimed, findings,
    note: 'Practical check of the most common PDF/A rules; for a formal validation use veraPDF.',
  };
}

/* ------------------------------------------------------------------ accessibility */

export async function checkAccessibility(engine: Engine | undefined, bytes: Uint8Array): Promise<{ score: number; passed: string[]; findings: Finding[]; note: string }> {
  const doc = await loadToRead(bytes);
  const findings: Finding[] = [];
  const passed: string[] = [];
  const check = (ok: boolean, rule: string, okMsg: string, badMsg: string, severity: Finding['severity'] = 'error', count?: number) => {
    if (ok) passed.push(okMsg); else findings.push({ rule, severity, message: badMsg, ...(count ? { count } : {}) });
  };
  const catalog = doc.catalog;
  const mark = catalog.lookup(N('MarkInfo'));
  const tagged = mark instanceof PDFDict && mark.get(N('Marked')) === PDFBool.True && catalog.has(N('StructTreeRoot'));
  check(tagged, 'tagged', 'the document is tagged (has a structure tree)', 'the document is not tagged: screen readers cannot follow its structure (headings, lists, tables, reading order)');
  const lang = catalog.lookup(N('Lang'));
  check(lang instanceof PDFString || lang instanceof PDFHexString, 'language', `document language is set (${(lang as PDFString | undefined)?.decodeText?.() ?? ''})`, 'no document language (/Lang): screen readers cannot pick the right voice');
  const title = doc.getTitle();
  check(!!title?.trim(), 'title', `title: "${title}"`, 'no document title');
  const vp = catalog.lookup(N('ViewerPreferences'));
  check(vp instanceof PDFDict && vp.get(N('DisplayDocTitle')) === PDFBool.True, 'display-title', 'the window shows the document title', 'the window shows the file name instead of the title (DisplayDocTitle)', 'warning');
  const enc = doc.isEncrypted;
  check(!enc, 'security', 'no encryption restrictions', 'the document is encrypted; make sure assistive technology access is allowed', 'warning');
  const notEmbedded = fontDicts(doc).filter((f) => isEmbedded(doc, f) === false).length;
  check(!notEmbedded, 'fonts', 'all fonts are embedded', 'some fonts are not embedded', 'warning', notEmbedded);
  // structure: headings, figures with alternate text
  if (tagged) {
    let headings = 0, figures = 0, figuresNoAlt = 0, tables = 0;
    for (const { dict } of allDicts(doc)) {
      if (nameOf(dict.get(N('Type'))) !== 'StructElem' && !dict.has(N('S'))) continue;
      const s = nameOf(dict.get(N('S'))) ?? '';
      if (/^H[1-6]?$/.test(s)) headings++;
      if (s === 'Figure') { figures++; if (!dict.has(N('Alt')) && !dict.has(N('ActualText'))) figuresNoAlt++; }
      if (s === 'Table') tables++;
    }
    check(headings > 0 || doc.getPageCount() < 3, 'headings', `${headings} heading tag(s)`, 'no heading tags: navigation by headings is impossible', 'warning');
    check(!figuresNoAlt, 'alt-text', figures ? `all ${figures} figure(s) have alternate text` : 'no figures', 'figures without alternate text', 'error', figuresNoAlt);
  }
  // tab order
  const pages = doc.getPages();
  const badTabs = pages.filter((p) => { const an = p.node.lookup(N('Annots')); return an instanceof PDFArray && an.size() > 0 && nameOf(p.node.get(N('Tabs'))) !== 'S'; }).length;
  check(!badTabs, 'tab-order', 'tab order follows the structure', 'pages with annotations do not use structure tab order (/Tabs /S)', 'warning', badTabs);
  // forms: tooltips
  let fieldsNoTU = 0, fields = 0;
  try { for (const f of doc.getForm().getFields()) { fields++; if (!f.acroField.dict.has(N('TU'))) fieldsNoTU++; } } catch { /* none */ }
  if (fields) check(!fieldsNoTU, 'form-labels', 'all form fields have descriptions', 'form fields without a description (tooltip /TU)', 'error', fieldsNoTU);
  // bookmarks for long documents
  if (pages.length >= 20) check(catalog.has(N('Outlines')), 'bookmarks', 'bookmarks are present', 'long document without bookmarks', 'warning');
  // scanned pages (no real text)
  if (engine) {
    let scanned = 0;
    const n = Math.min(pages.length, 30);
    for (let i = 1; i <= n; i++) { const t = await engine.pageText(bytes, i); if (t.text.replace(/\s/g, '').length < 5) scanned++; }
    check(!scanned, 'text', 'pages contain real text', 'pages without text (scanned images?): run OCR', 'error', scanned);
  }
  const total = passed.length + findings.length;
  const score = Math.round((passed.length / Math.max(1, total)) * 100);
  return { score, passed, findings, note: 'Automatic checks cover machine-verifiable items only; reading order, alt-text quality and colour contrast still need a human review.' };
}

/** Fix the machine-fixable accessibility items: language, title, display title, tab order, field descriptions. */
export async function improveAccessibility(bytes: Uint8Array, o: { lang?: string; title?: string } = {}): Promise<{ bytes: Uint8Array; fixes: string[] }> {
  const doc = await load(bytes);
  const fixes: string[] = [];
  const catalog = doc.catalog;
  if (o.lang || !catalog.has(N('Lang'))) { catalog.set(N('Lang'), PDFString.of(o.lang ?? 'tr-TR')); fixes.push(`language set to ${o.lang ?? 'tr-TR'}`); }
  if (o.title) { doc.setTitle(o.title, { showInWindowTitleBar: true }); fixes.push('title set'); }
  else if (doc.getTitle()) { doc.setTitle(doc.getTitle()!, { showInWindowTitleBar: true }); fixes.push('window shows the document title'); }
  let tabs = 0;
  for (const p of doc.getPages()) if (nameOf(p.node.get(N('Tabs'))) !== 'S') { p.node.set(N('Tabs'), N('S')); tabs++; }
  if (tabs) fixes.push(`tab order set to structure order on ${tabs} page(s)`);
  let tu = 0;
  try {
    for (const f of doc.getForm().getFields()) if (!f.acroField.dict.has(N('TU'))) {
      const name = f.getName().split('.').pop()!.replace(/[_-]+/g, ' ').replace(/([a-zçğıöşü])([A-ZÇĞİÖŞÜ])/g, '$1 $2').trim();
      f.acroField.dict.set(N('TU'), PDFHexString.fromText(name));
      tu++;
    }
  } catch { /* no form */ }
  if (tu) fixes.push(`added descriptions to ${tu} form field(s) (from their names; review them)`);
  const mark = catalog.lookup(N('MarkInfo'));
  if (!(mark instanceof PDFDict) || !catalog.has(N('StructTreeRoot'))) fixes.push('NOT fixed: the document has no tags — run auto_tag to tag it automatically');
  return { bytes: await save(doc), fixes };
}
