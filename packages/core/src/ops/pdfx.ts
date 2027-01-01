/*
 * PDF/X for print (#33).
 * PDF/X-4: fonts embedded, an output intent (the printing condition and its ICC profile), trim and
 * bleed boxes, the PDF/X version in Info and XMP. Colour and transparency stay as they are (X-4
 * allows both), so the conversion is lossless.
 * PDF/X-1a:2003 needs every colour in CMYK or grey and no transparency. The content is checked, not
 * converted: colour conversion belongs in a prepress tool with the print shop's profile.
 * There is no free PDF/X validator; preflight the result (Acrobat, callas pdfToolbox) before printing.
 */
import { PDFArray, PDFDict, PDFDocument, PDFHeader, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFStream, PDFString, decodePDFRawStream } from '@cantoo/pdf-lib';
import type { FontProvider } from '../fonts.js';
import { PdfToolError } from '../util.js';
import { load } from './common.js';
import { embedMissingFonts } from './pdfa.js';
import { wholeTable } from './xref.js';

const N = (s: string) => PDFName.of(s);
const latin1 = (b: Uint8Array) => { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return s; };
const xmlEsc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export interface PdfxOptions {
  level?: 'x4' | 'x1a';
  /** ICC output profile of the printing condition (CMYK as a rule); default sRGB (X-4 only) */
  iccProfile?: Uint8Array;
  /** e.g. "FOGRA39", "FOGRA51", "CGATS21_CRPC6"; default from the profile */
  outputCondition?: string;
  /** bleed around the trim box, in points (default 0) */
  bleed?: number;
}

/** The sRGB IEC61966-2.1 profile that pdf-lib ships for PDF/A. */
async function srgbProfile(): Promise<Uint8Array> {
  const d = await PDFDocument.create();
  d.convertToPDFA({ conformance: '2B' } as any);
  const oi = (d.catalog.lookup(N('OutputIntents')) as PDFArray).lookup(0) as PDFDict;
  const s = oi.lookup(N('DestOutputProfile'));
  return s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : (s as PDFStream).getContents();
}

function profileInfo(icc: Uint8Array): { components: number; space: string; description?: string } {
  if (icc.length < 132 || latin1(icc.subarray(36, 40)) !== 'acsp') throw new PdfToolError('The ICC profile is not valid (no "acsp" signature)', { next: 'use the .icc file your print shop gives you, e.g. ISO Coated v2 (FOGRA39) or PSO Coated v3 (FOGRA51)' });
  const space = latin1(icc.subarray(16, 20)).trim();
  const components = space === 'CMYK' ? 4 : space === 'RGB' ? 3 : space === 'GRAY' ? 1 : 0;
  if (!components) throw new PdfToolError(`ICC profile colour space ${space} cannot be an output intent`);
  // 'desc' tag text, for the output condition
  let description: string | undefined;
  const dv = new DataView(icc.buffer, icc.byteOffset, icc.byteLength);
  const count = dv.getUint32(128);
  for (let i = 0; i < count && 132 + i * 12 + 12 <= icc.length; i++) {
    const o = 132 + i * 12;
    if (latin1(icc.subarray(o, o + 4)) !== 'desc') continue;
    const off = dv.getUint32(o + 4), len = dv.getUint32(o + 8);
    const tag = icc.subarray(off, off + len);
    const type = latin1(tag.subarray(0, 4));
    if (type === 'desc') description = latin1(tag.subarray(12, 12 + new DataView(tag.buffer, tag.byteOffset).getUint32(8) - 1));
    else if (type === 'mluc') { const tv = new DataView(tag.buffer, tag.byteOffset, tag.byteLength); const sl = tv.getUint32(20), so = tv.getUint32(24); description = new TextDecoder('utf-16be').decode(tag.subarray(so, so + sl)); }
  }
  return { components, space, description: description?.replace(/\0/g, '').trim() };
}

/** Uses of RGB / Lab colour and of transparency anywhere in the file (for X-1a). */
function colourAndTransparency(doc: PDFDocument): { rgb: number; transparency: number } {
  let rgb = 0, transparency = 0;
  const isRgbSpace = (v: unknown): boolean => {
    if (v instanceof PDFName) return ['DeviceRGB', 'CalRGB', 'Lab', 'RGB'].includes(v.decodeText());
    if (v instanceof PDFArray) {
      const kind = v.lookup(0);
      if (kind instanceof PDFName && ['CalRGB', 'Lab'].includes(kind.decodeText())) return true;
      if (kind instanceof PDFName && kind.decodeText() === 'ICCBased') { const s = v.lookup(1); const n = s instanceof PDFStream ? s.dict.lookup(N('N')) : undefined; return !(n instanceof PDFNumber) || n.asNumber() === 3; }
      if (kind instanceof PDFName && ['Indexed', 'Separation', 'DeviceN'].includes(kind.decodeText())) return isRgbSpace(v.lookup(kind.decodeText() === 'Indexed' ? 1 : 2));
    }
    return false;
  };
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    const dict = obj instanceof PDFDict ? obj : obj instanceof PDFStream ? obj.dict : undefined;
    if (!dict) continue;
    const type = dict.lookup(N('Type')), sub = dict.lookup(N('Subtype'));
    if (sub instanceof PDFName && sub.decodeText() === 'Image') {
      if (isRgbSpace(dict.lookup(N('ColorSpace')))) rgb++;
      if (dict.has(N('SMask')) || dict.has(N('SMaskInData'))) transparency++;
    }
    const cs = dict.lookup(N('ColorSpace'));
    if (cs instanceof PDFDict) for (const [, v] of cs.entries()) if (isRgbSpace(v instanceof PDFDict ? v : doc.context.lookup(v as any))) rgb++;
    if (type instanceof PDFName && type.decodeText() === 'ExtGState') {
      const ca = dict.lookup(N('ca')), CA = dict.lookup(N('CA')), bm = dict.lookup(N('BM')), sm = dict.lookup(N('SMask'));
      if ((ca instanceof PDFNumber && ca.asNumber() < 1) || (CA instanceof PDFNumber && CA.asNumber() < 1) || (bm instanceof PDFName && !['Normal', 'Compatible'].includes(bm.decodeText())) || (sm && !(sm instanceof PDFName && sm.decodeText() === 'None'))) transparency++;
    }
    const g = dict.lookup(N('Group'));
    if (g instanceof PDFDict && g.lookup(N('S')) instanceof PDFName && (g.lookup(N('S')) as PDFName).decodeText() === 'Transparency') transparency++;
    // content streams: rg / RG operators
    if (obj instanceof PDFStream && (sub instanceof PDFName && sub.decodeText() === 'Form' || !dict.has(N('Subtype')) && !dict.has(N('Type')) && !dict.has(N('Length1')))) {
      try {
        const src = latin1(obj instanceof PDFRawStream ? decodePDFRawStream(obj).decode() : obj.getContents());
        if (/(^|[\s\]])(?:[-+.\d]+\s+){3}(rg|RG)(?=\s|$)/m.test(src)) rgb++;
      } catch { /* undecodable */ }
    }
  }
  return { rgb, transparency };
}

function box(page: PDFDict, name: string): number[] | undefined {
  const b = page.lookup(N(name));
  return b instanceof PDFArray ? b.asArray().map((x) => (x instanceof PDFNumber ? x.asNumber() : 0)) : undefined;
}

export async function convertToPdfx(fonts: FontProvider, bytes: Uint8Array, o: PdfxOptions = {}): Promise<{ bytes: Uint8Array; level: string; fixes: string[]; warnings: string[] }> {
  const level = o.level ?? 'x4';
  const doc = await load(bytes);
  if (doc.isEncrypted) throw new PdfToolError('PDF/X does not allow encryption: remove the password first');
  const fixes: string[] = [], warnings: string[] = [];

  if (level === 'x1a') {
    if (!o.iccProfile) throw new PdfToolError('PDF/X-1a needs the CMYK output profile of the printing condition', { next: 'give iccProfile (the .icc from your print shop, e.g. ISO Coated v2 / FOGRA39) and outputCondition, or use level x4' });
    const c = colourAndTransparency(doc);
    if (c.rgb || c.transparency) {
      throw new PdfToolError(`PDF/X-1a allows only CMYK/grey colour and no transparency; this file has ${c.rgb} RGB colour use(s) and ${c.transparency} transparent object(s)`, {
        why: 'converting colours to CMYK must use the print shop profile and changes how the document looks, which is a prepress tool’s job',
        next: 'use level x4 (keeps RGB and transparency; the print workflow converts them), or convert the colours in a prepress tool first',
      });
    }
  }
  const icc = o.iccProfile ?? await srgbProfile();
  const info = profileInfo(icc);
  if (level === 'x1a' && info.components !== 4) throw new PdfToolError('PDF/X-1a needs a CMYK output profile');
  if (!o.iccProfile) warnings.push('no print profile given: used sRGB as the output intent; most print shops want their CMYK condition (e.g. FOGRA39 / FOGRA51): pass iccProfile');

  // 1. fonts
  await embedMissingFonts(doc, fonts, fixes, warnings);
  if (warnings.some((w) => /CID font .* not embedded/.test(w))) warnings.push('PDF/X needs every font embedded: the document will not pass preflight as is');

  // 2. boxes: TrimBox = the visible page; bleed around it, inside the MediaBox
  const bleed = Math.max(0, o.bleed ?? 0);
  let boxed = 0;
  for (const page of doc.getPages()) {
    const node = page.node;
    const media = box(node, 'MediaBox') ?? [0, 0, 595, 842];
    const crop = box(node, 'CropBox');
    const trim = box(node, 'TrimBox') ?? box(node, 'ArtBox') ?? crop ?? media;
    const bl = [trim[0] - bleed, trim[1] - bleed, trim[2] + bleed, trim[3] + bleed];
    const newMedia = [Math.min(media[0], bl[0]), Math.min(media[1], bl[1]), Math.max(media[2], bl[2]), Math.max(media[3], bl[3])];
    node.set(N('MediaBox'), doc.context.obj(newMedia));
    if (crop) node.set(N('CropBox'), doc.context.obj(newMedia));
    if (!box(node, 'TrimBox')) { node.set(N('TrimBox'), doc.context.obj(trim)); boxed++; }
    node.set(N('BleedBox'), doc.context.obj(bl));
    if (node.has(N('ArtBox')) && node.has(N('TrimBox'))) node.delete(N('ArtBox'));
  }
  if (boxed) fixes.push(`set the trim box on ${boxed} page(s)`);
  if (bleed) fixes.push(`bleed box ${+(bleed / 72 * 25.4).toFixed(1)} mm around the trim box (the content is not extended into it)`);

  // 3. things PDF/X forbids or print shops reject
  const catalog = doc.catalog;
  const names = catalog.lookup(N('Names'));
  if (names instanceof PDFDict && names.has(N('JavaScript'))) { names.delete(N('JavaScript')); fixes.push('removed JavaScript'); }
  if (catalog.has(N('OpenAction'))) catalog.delete(N('OpenAction'));
  const annots = doc.getPages().reduce((n, p) => n + ((p.node.lookup(N('Annots')) as PDFArray | undefined)?.size?.() ?? 0), 0);
  if (annots) warnings.push(`${annots} annotation(s)/form field(s): they are not printed reliably; flatten them first if they should print`);

  // 4. output intent
  const iccStream = doc.context.flateStream(icc, { N: info.components });
  const condition = o.outputCondition ?? info.description ?? (info.components === 3 ? 'sRGB IEC61966-2.1' : 'Custom');
  catalog.set(N('OutputIntents'), doc.context.obj([doc.context.register(doc.context.obj({
    Type: 'OutputIntent', S: 'GTS_PDFX', OutputConditionIdentifier: PDFString.of(condition), OutputCondition: PDFString.of(info.description ?? condition),
    RegistryName: PDFString.of('http://www.color.org'), Info: PDFString.of(info.description ?? condition), DestOutputProfile: doc.context.register(iccStream),
  }))]));
  fixes.push(`output intent: ${condition} (${info.space})`);

  // 5. version, Info and XMP
  const version = level === 'x4' ? 'PDF/X-4' : 'PDF/X-1a:2003';
  doc.context.header = PDFHeader.forVersion(1, level === 'x4' ? 6 : 4);
  if (!doc.getTitle()) doc.setTitle('Document');
  const now = new Date();
  doc.setModificationDate(now);
  if (!doc.getCreationDate()) doc.setCreationDate(now);
  if (!doc.getProducer()) doc.setProducer('UstaPDF');
  const infoDict = (doc as any).getInfoDict() as PDFDict;
  infoDict.set(N('GTS_PDFXVersion'), PDFString.of(version));
  if (level === 'x1a') infoDict.set(N('GTS_PDFXConformance'), PDFString.of(version));
  infoDict.set(N('Trapped'), N('False'));
  if (!doc.context.lookup(doc.context.trailerInfo.ID)) {
    const id = PDFHexString.of(Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(''));
    doc.context.trailerInfo.ID = doc.context.obj([id, id]);
  }
  const uuid = () => `uuid:${crypto.randomUUID()}`;
  const iso = now.toISOString();
  const xmp = `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/" xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/" xmlns:pdfxid="http://www.npes.org/pdfx/ns/id/" xmlns:pdfx="http://ns.adobe.com/pdfx/1.3/">
<dc:format>application/pdf</dc:format><dc:title><rdf:Alt><rdf:li xml:lang="x-default">${xmlEsc(doc.getTitle() ?? 'Document')}</rdf:li></rdf:Alt></dc:title>
<xmp:CreateDate>${(doc.getCreationDate() ?? now).toISOString()}</xmp:CreateDate><xmp:ModifyDate>${iso}</xmp:ModifyDate><xmp:MetadataDate>${iso}</xmp:MetadataDate><xmp:CreatorTool>UstaPDF</xmp:CreatorTool>
<pdf:Producer>${xmlEsc(doc.getProducer() ?? 'UstaPDF')}</pdf:Producer><pdf:Trapped>False</pdf:Trapped>
<xmpMM:DocumentID>${uuid()}</xmpMM:DocumentID><xmpMM:InstanceID>${uuid()}</xmpMM:InstanceID><xmpMM:VersionID>1</xmpMM:VersionID><xmpMM:RenditionClass>default</xmpMM:RenditionClass>
${level === 'x4' ? '<pdfxid:GTS_PDFXVersion>PDF/X-4</pdfxid:GTS_PDFXVersion>' : `<pdfx:GTS_PDFXVersion>${version}</pdfx:GTS_PDFXVersion><pdfx:GTS_PDFXConformance>${version}</pdfx:GTS_PDFXConformance>`}
</rdf:Description></rdf:RDF></x:xmpmeta>
<?xpacket end="w"?>`;
  const meta = doc.context.stream(new TextEncoder().encode(xmp), { Type: 'Metadata', Subtype: 'XML' });
  catalog.set(N('Metadata'), doc.context.register(meta));
  warnings.push('there is no free PDF/X validator: preflight the file (Acrobat Preflight, callas pdfToolbox) or ask the print shop to check it');
  // PDF/X-1a is based on PDF 1.4: no object streams
  const out = wholeTable(await doc.save({ useObjectStreams: level === 'x4' , objectsPerTick: 5000}));
  return { bytes: out, level: version, fixes, warnings };
}
