/*
 * The pictures already on a page, as objects: where each one lies, and taking one off, putting another
 * in its place, turning it, moving it or making it larger or smaller. Works on the pictures the page
 * itself draws (not those inside a nested drawing, which are listed as such and left alone).
 */
import { PDFDict, PDFDocument, PDFName, PDFNumber, PDFPage, PDFRawStream, PDFStream } from '@cantoo/pdf-lib';
import { detectImage, pageFrame, parsePages, PdfToolError, uniqueSorted } from '../util.js';
import { load, loadToRead, save } from './common.js';
import { IDENTITY, apply, mul, num, parseContent, type Matrix, type Operation } from './contentstream.js';
import { pageContent, setPageContent } from './glyphs.js';
import { imageFile } from './images.js';

const N = (k: string) => PDFName.of(k);
const round = (v: number) => Math.round(v * 100) / 100;

export interface PageImage {
  page: number;
  /** order of drawing on the page, from 0 */
  index: number;
  name: string;
  /** the box around it on the page as displayed (points, origin top-left) */
  x: number; y: number; width: number; height: number;
  pixelWidth: number; pixelHeight: number;
  /** how far it is turned on the page as displayed, clockwise, in degrees */
  angle: number;
  /** pixels per inch at the size it is shown */
  ppi: number;
}

interface Found { op: number; ctm: Matrix; name: string; stream: PDFStream; info: PageImage }

function inverse(m: Matrix): Matrix {
  const det = m[0] * m[3] - m[1] * m[2];
  if (Math.abs(det) < 1e-12) throw new PdfToolError('The picture is drawn with no size: it cannot be changed');
  const a = m[3] / det, b = -m[1] / det, c = -m[2] / det, d = m[0] / det;
  return [a, b, c, d, -(m[4] * a + m[5] * c), -(m[4] * b + m[5] * d)];
}

function scan(doc: PDFDocument, page: PDFPage, pageNo: number): { ops: Operation[]; found: Found[] } {
  const ops = parseContent(pageContent(doc, page));
  const xo = page.node.Resources()?.lookup(N('XObject'));
  const fr = pageFrame(page);
  const found: Found[] = [];
  let ctm: Matrix = [...IDENTITY] as Matrix;
  const stack: Matrix[] = [];
  ops.forEach((op, i) => {
    const a = op.operands;
    if (op.op === 'q') stack.push(ctm);
    else if (op.op === 'Q') ctm = stack.pop() ?? ctm;
    else if (op.op === 'cm') ctm = mul([num(a[0], 1), num(a[1]), num(a[2]), num(a[3], 1), num(a[4]), num(a[5])], ctm);
    else if (op.op === 'Do' && xo instanceof PDFDict && a[0]?.kind === 'name') {
      const name = a[0].text.slice(1);
      const s = xo.lookup(N(name));
      if (!(s instanceof PDFStream) || !(s.dict.lookup(N('Subtype')) instanceof PDFName) || (s.dict.lookup(N('Subtype')) as PDFName).decodeText() !== 'Image') return;
      const pts = ([[0, 0], [1, 0], [1, 1], [0, 1]] as const).map(([x, y]) => { const [ux, uy] = apply(ctm, x, y); return fr.toVisual(ux, uy); });
      const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
      const pw = (s.dict.lookup(N('Width')) as PDFNumber | undefined)?.asNumber() ?? 0, ph = (s.dict.lookup(N('Height')) as PDFNumber | undefined)?.asNumber() ?? 0;
      const side = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      // the picture's own top edge runs from its corner (0,1) to (1,1): the angle of that edge on the page as displayed
      const angle = ((Math.round((Math.atan2(pts[2].y - pts[3].y, pts[2].x - pts[3].x) * 180) / Math.PI) % 360) + 360) % 360;
      found.push({ op: i, ctm: [...ctm] as Matrix, name, stream: s, info: {
        page: pageNo, index: found.length, name, x: round(Math.min(...xs)), y: round(Math.min(...ys)), width: round(Math.max(...xs) - Math.min(...xs)), height: round(Math.max(...ys) - Math.min(...ys)),
        pixelWidth: pw, pixelHeight: ph, angle, ppi: side > 0 ? Math.round((pw / side) * 72) : 0,
      } });
    }
  });
  return { ops, found };
}

/** The pictures drawn on the pages, in drawing order (later ones lie on top). */
export async function listPageImages(bytes: Uint8Array, pages?: string): Promise<PageImage[]> {
  const doc = await loadToRead(bytes);
  const out: PageImage[] = [];
  for (const i of uniqueSorted(parsePages(pages, doc.getPageCount()))) {
    try { out.push(...scan(doc, doc.getPage(i), i + 1).found.map((f) => f.info)); } catch { /* a page whose content cannot be read has no pictures to offer */ }
  }
  return out;
}

function pick(doc: PDFDocument, page: number, index: number) {
  if (!Number.isInteger(page) || page < 1 || page > doc.getPageCount()) throw new PdfToolError(`The document has pages 1-${doc.getPageCount()}`);
  const p = doc.getPage(page - 1);
  const s = scan(doc, p, page);
  const f = s.found[index];
  if (!f) throw new PdfToolError(s.found.length ? `Page ${page} has pictures 0-${s.found.length - 1}` : `Page ${page} draws no picture of its own`, { next: 'list_page_images shows them; a scanned page is one picture, a picture inside a nested drawing is not listed' });
  return { p, ...s, f };
}

/** The picture as a file (JPEG as it is, others as PNG). */
export async function pageImageFile(bytes: Uint8Array, page: number, index: number): Promise<{ ext: string; bytes: Uint8Array; name: string }> {
  const doc = await loadToRead(bytes);
  const { f } = pick(doc, page, index);
  if (!(f.stream instanceof PDFRawStream)) throw new PdfToolError('This picture cannot be read');
  const r = imageFile(doc, f.stream);
  if (typeof r === 'string') throw new PdfToolError(`This picture cannot be saved: ${r}`);
  return { ext: r.ext, bytes: r.bytes, name: `p${page}-${f.name}.${r.ext}` };
}

export interface ImageEdit {
  page: number; index: number;
  action: 'delete' | 'replace' | 'rotate' | 'move';
  /** replace: the new picture (PNG or JPEG) */
  image?: Uint8Array;
  /** replace: stretch the new picture over the old one's box instead of fitting it inside */
  stretch?: boolean;
  /** rotate: clockwise, 90, 180 or 270 (any angle is taken) */
  angle?: number;
  /** move: new top-left corner of its box on the page as displayed, and/or its new width (the height follows) */
  x?: number; y?: number; width?: number;
}

const fmt = (m: Matrix) => m.map((v) => (Math.abs(v) < 1e-9 ? '0' : String(Math.round(v * 1e6) / 1e6))).join(' ');

export async function editPageImage(bytes: Uint8Array, o: ImageEdit): Promise<{ bytes: Uint8Array; image: PageImage }> {
  const doc = await load(bytes);
  const { p, ops, f } = pick(doc, o.page, o.index);
  const fr = pageFrame(p);
  let raw: string;
  if (o.action === 'delete') raw = '';
  else if (o.action === 'replace') {
    if (!o.image) throw new PdfToolError('Replacing a picture needs the new picture');
    const kind = detectImage(o.image);
    if (kind !== 'png' && kind !== 'jpg') throw new PdfToolError('The new picture must be a PNG or a JPEG');
    const img = kind === 'png' ? await doc.embedPng(o.image) : await doc.embedJpg(o.image);
    // written into the file now, so that the page can be read again below
    await img.embed();
    const name = p.node.newXObject('Im', img.ref).decodeText();
    // fitted inside the old picture's box, centred, unless it is to be stretched over it
    const wOld = Math.hypot(f.ctm[0], f.ctm[1]), hOld = Math.hypot(f.ctm[2], f.ctm[3]);
    const aOld = hOld > 0 ? wOld / hOld : 1, aNew = img.width / img.height;
    const sx = o.stretch || aNew >= aOld ? 1 : aNew / aOld, sy = o.stretch || aNew < aOld ? 1 : aOld / aNew;
    raw = `q ${fmt([sx, 0, 0, sy, (1 - sx) / 2, (1 - sy) / 2])} cm /${name} Do Q`;
  } else {
    const [cx, cy] = apply(f.ctm, 0.5, 0.5);
    let t: Matrix;
    if (o.action === 'rotate') {
      const deg = o.angle ?? 90;
      if (!Number.isFinite(deg) || deg % 360 === 0) throw new PdfToolError('Give the angle to turn the picture by, e.g. 90, 180 or 270 (clockwise)');
      // clockwise on the page as displayed is clockwise in the page's own space too (a turned page is only turned, not mirrored)
      const r = (-deg * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
      t = [c, s, -s, c, cx - c * cx + s * cy, cy - s * cx - c * cy];
    } else {
      if (o.x === undefined && o.y === undefined && o.width === undefined) throw new PdfToolError('Moving a picture needs x, y or width');
      if (o.width !== undefined && !(o.width > 0)) throw new PdfToolError('width must be larger than 0');
      const b = f.info, k = o.width !== undefined ? o.width / b.width : 1;
      const nx = (o.x ?? b.x) + (b.width * k) / 2, ny = (o.y ?? b.y) + (b.height * k) / 2;
      const to = fr.toUser(nx, ny);
      t = [k, 0, 0, k, to.x - k * cx, to.y - k * cy];
    }
    raw = `q ${fmt(mul(mul(f.ctm, t), inverse(f.ctm)))} cm /${f.name} Do Q`;
  }
  const out = ops.map((op, i) => (i === f.op ? raw : op.raw)).filter(Boolean).join('\n');
  setPageContent(doc, p, out);
  // the old picture leaves the file, unless the page still draws it somewhere else
  if (o.action === 'delete' || o.action === 'replace') {
    // (its list of pictures may be shared with other pages: this page gets a list of its own)
    const res = p.node.normalizedEntries().Resources, xo = res.lookup(N('XObject'));
    if (xo instanceof PDFDict && !parseContent(out).some((op) => op.op === 'Do' && op.operands[0]?.kind === 'name' && op.operands[0].text.slice(1) === f.name)) {
      const own = res.clone(doc.context), list = xo.clone(doc.context);
      list.delete(N(f.name));
      own.set(N('XObject'), list);
      p.node.set(N('Resources'), own);
    }
  }
  const after = o.action === 'delete' ? f.info : scan(doc, p, o.page).found[o.index]?.info ?? f.info;
  return { bytes: await save(doc), image: after };
}

