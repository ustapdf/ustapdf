/*
 * Layers (optional content): which there are and which are shown when the document opens.
 * Deskew: scanned pages that lie a little crooked are turned straight.
 */
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRef, PDFString } from '@cantoo/pdf-lib';
import type { Engine } from '../engine.js';
import { parsePages, PdfToolError, uniqueSorted } from '../util.js';
import { load, loadToRead, save } from './common.js';

const N = (k: string) => PDFName.of(k);

/* ------------------------------------------------------------------ layers */

export interface Layer { index: number; name: string; visible: boolean; locked: boolean }

function layerDicts(doc: PDFDocument): { props?: PDFDict; refs: PDFRef[]; dicts: PDFDict[] } {
  const props = doc.catalog.lookup(N('OCProperties'));
  if (!(props instanceof PDFDict)) return { refs: [], dicts: [] };
  const list = props.lookup(N('OCGs'));
  const refs: PDFRef[] = [], dicts: PDFDict[] = [];
  if (list instanceof PDFArray) for (let i = 0; i < list.size(); i++) {
    const r = list.get(i), d = list.lookup(i);
    if (r instanceof PDFRef && d instanceof PDFDict) { refs.push(r); dicts.push(d); }
  }
  return { props, refs, dicts };
}

function readLayers(doc: PDFDocument): Layer[] {
  const { props, refs, dicts } = layerDicts(doc);
  if (!props) return [];
  const d = props.lookup(N('D'));
  const set = (key: string) => { const a = d instanceof PDFDict ? d.lookup(N(key)) : undefined; return new Set(a instanceof PDFArray ? a.asArray().map((x) => x.toString()) : []); };
  const on = set('ON'), off = set('OFF'), locked = set('Locked');
  const base = d instanceof PDFDict ? d.lookup(N('BaseState')) : undefined;
  const baseOff = base instanceof PDFName && base.decodeText() === 'OFF';
  return dicts.map((g, i) => {
    const n = g.lookup(N('Name'));
    const id = refs[i].toString();
    return { index: i, name: n instanceof PDFString || n instanceof PDFHexString ? n.decodeText() : `Layer ${i + 1}`, visible: baseOff ? on.has(id) : !off.has(id), locked: locked.has(id) };
  });
}

export async function listLayers(bytes: Uint8Array): Promise<Layer[]> {
  return readLayers(await loadToRead(bytes));
}

/** Show or hide layers by name (all layers of that name) for when the document opens. */
export async function setLayers(bytes: Uint8Array, o: { show?: string[]; hide?: string[]; showAll?: boolean }): Promise<{ bytes: Uint8Array; layers: Layer[] }> {
  const doc = await load(bytes);
  const { props, refs } = layerDicts(doc);
  const now = readLayers(doc);
  if (!props || !now.length) throw new PdfToolError('This document has no layers');
  const known = new Set(now.map((l) => l.name));
  const missing = [...(o.show ?? []), ...(o.hide ?? [])].filter((n) => !known.has(n));
  if (missing.length) throw new PdfToolError(`No layer named ${missing.map((n) => `"${n}"`).join(', ')}`, { next: `layers: ${[...known].join(', ')}` });
  const show = new Set(o.show ?? []), hide = new Set(o.hide ?? []);
  const visible = now.map((l) => (hide.has(l.name) ? false : show.has(l.name) || o.showAll ? true : l.visible));
  let d = props.lookup(N('D'));
  if (!(d instanceof PDFDict)) { d = doc.context.obj({}); props.set(N('D'), d); }
  const dd = d as PDFDict;
  // written the plain way: everything on, except the ones listed as off
  dd.delete(N('BaseState'));
  dd.delete(N('ON'));
  const off = refs.filter((_, i) => !visible[i]);
  if (off.length) dd.set(N('OFF'), doc.context.obj(off)); else dd.delete(N('OFF'));
  const layers = readLayers(doc);
  return { bytes: await save(doc), layers };
}

/* ------------------------------------------------------------------ deskew */

/**
 * How far the lines of a page picture lean, in degrees clockwise as seen (0 = straight). The rows of
 * a straight page are either full of ink or empty; for each candidate angle the dark pixels are
 * counted per row along that slope, and the angle with the sharpest rows wins.
 */
export function skewAngle(px: { width: number; height: number; data: Uint8ClampedArray | Uint8Array }, maxAngle = 8): { angle: number; sure: boolean } {
  const { width: w, height: h, data } = px;
  // dark pixels, thinned out on large pictures
  let sum = 0;
  for (let i = 0; i < w * h; i++) sum += data[i * 4] * 0.299 + data[i * 4 + 1] * 0.587 + data[i * 4 + 2] * 0.114;
  const limit = Math.min(160, (sum / (w * h)) * 0.7);
  const xs: number[] = [], ys: number[] = [];
  const step = Math.max(1, Math.round(Math.sqrt((w * h) / 400000)));
  for (let y = 0; y < h; y += step) for (let x = 0; x < w; x += step) {
    const i = (y * w + x) * 4;
    if (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114 < limit) { xs.push(x); ys.push(y); }
  }
  if (xs.length < 200) return { angle: 0, sure: false };
  const rows = Math.ceil(h / step) + 2 * Math.ceil((w * Math.tan((maxAngle * Math.PI) / 180)) / step) + 4;
  const hist = new Float64Array(rows);
  const score = (deg: number) => {
    hist.fill(0);
    const t = Math.tan((deg * Math.PI) / 180), shift = rows / 2 - h / (2 * step);
    for (let k = 0; k < xs.length; k++) { const r = Math.round((ys[k] - xs[k] * t) / step + shift); if (r >= 0 && r < rows) hist[r]++; }
    let s = 0;
    for (let r = 0; r < rows; r++) s += hist[r] * hist[r];
    return s;
  };
  let best = 0, bestScore = -1;
  const scan = (from: number, to: number, by: number) => { for (let a = from; a <= to + 1e-9; a += by) { const s = score(a); if (s > bestScore) { bestScore = s; best = a; } } };
  scan(-maxAngle, maxAngle, 0.5);
  const coarse = best;
  scan(coarse - 0.5, coarse + 0.5, 0.05);
  const flat = score(0);
  // a page without lines (a photo) has no angle that stands out
  return { angle: Math.round(best * 100) / 100, sure: bestScore > flat * 1.04 || Math.abs(best) < 0.05 };
}

export interface DeskewPage { page: number; angle: number; turned: boolean; reason?: string }

/** Turn crooked scans straight. Pages with their own text (not scans) are left alone unless all=true. */
export async function deskew(engine: Engine | undefined, bytes: Uint8Array, o: { pages?: string; minAngle?: number; maxAngle?: number; all?: boolean; dryRun?: boolean } = {}): Promise<{ bytes: Uint8Array; pages: DeskewPage[] }> {
  if (!engine?.renderPixels) throw new PdfToolError('Straightening pages needs the rendering engine, which is not available here', { next: 'use the UstaPDF MCP server or the editor' });
  const doc = await load(bytes);
  const min = o.minAngle ?? 0.3, max = Math.min(20, Math.max(1, o.maxAngle ?? 8));
  const out: DeskewPage[] = [];
  for (const i of uniqueSorted(parsePages(o.pages, doc.getPageCount()))) {
    const n = i + 1;
    if (!o.all) {
      const text = await engine.pageText(bytes, n).catch(() => undefined);
      if (text && text.text.replace(/\s+/g, '').length > 20) { out.push({ page: n, angle: 0, turned: false, reason: 'has its own text (not a scan)' }); continue; }
    }
    const px = await engine.renderPixels(bytes, n, { dpi: 72, annotations: false });
    const found = skewAngle(px, max);
    if (!found.sure) { out.push({ page: n, angle: found.angle, turned: false, reason: 'no clear lines' }); continue; }
    if (Math.abs(found.angle) < min) { out.push({ page: n, angle: found.angle, turned: false, reason: 'straight enough' }); continue; }
    if (Math.abs(found.angle) >= max - 0.01) { out.push({ page: n, angle: found.angle, turned: false, reason: 'leans more than the limit' }); continue; }
    out.push({ page: n, angle: found.angle, turned: true });
    if (o.dryRun) continue;
    const page = doc.getPage(i);
    const box = page.getCropBox();
    const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
    // the picture leans clockwise as seen: turn the page content the other way about the middle of the page
    const r = (found.angle * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
    const m = [c, s, -s, c, cx - c * cx + s * cy, cy - s * cx - c * cy].map((v) => (Math.round(v * 1e6) / 1e6).toString()).join(' ');
    const ctx = doc.context;
    const before = ctx.register(ctx.flateStream(`q ${m} cm\n`)), end = ctx.register(ctx.flateStream('\nQ\n'));
    const contents = page.node.get(N('Contents'));
    const resolved = contents instanceof PDFRef ? ctx.lookup(contents) : contents;
    const list: PDFRef[] = [];
    if (resolved instanceof PDFArray) for (let k = 0; k < resolved.size(); k++) list.push(resolved.get(k) as PDFRef);
    else if (contents instanceof PDFRef) list.push(contents);
    page.node.set(N('Contents'), ctx.obj([before, ...list, end]));
  }
  const turned = out.some((p) => p.turned);
  return { bytes: turned && !o.dryRun ? await save(doc) : bytes, pages: out };
}
