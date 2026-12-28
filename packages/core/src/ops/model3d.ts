import { PDFArray, PDFDict, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, PDFString, decodePDFRawStream } from '@cantoo/pdf-lib';
import { pageFrame, parsePages, PdfToolError, round, uniqueSorted } from '../util.js';
import { load, save, loadToRead } from './common.js';
import { readU3D, writeU3D } from './u3d.js';
import { bounds, c2w, meshFromModel, renderPoster } from './meshio.js';
import { modelStream, readViewNames, readViews, type ModelView } from './view3d.js';

export { partState, placeView, viewsUp, type ModelView, type PlacedCamera } from './view3d.js';

/**
 * 3D models in PDF.
 *
 * UstaPDF converts a model (STL, OBJ, glTF, GLB, PLY, U3D) to U3D and places it in a real PDF 3D annotation
 * (ISO 32000 §13.6), so Adobe Acrobat/Reader shows it interactively. The original file is kept inside the
 * annotation (/UstaPDF3D /File) so the UstaPDF editor shows it with full fidelity and it can be extracted unchanged.
 *  - Other readers show the poster image (rendered from the model).
 *  - Native 3D annotations made by other tools are read too: U3D is decoded for viewing, PRC can be extracted.
 * Older UstaPDF files (model as a FileAttachment annotation) remain supported.
 */

export type ModelFormat = 'stl' | 'obj' | 'gltf' | 'glb' | 'ply' | 'u3d' | 'prc';

const MIME: Record<ModelFormat, string> = {
  stl: 'model/stl', obj: 'model/obj', gltf: 'model/gltf+json', glb: 'model/gltf-binary', ply: 'application/ply', u3d: 'model/u3d', prc: 'model/prc',
};

export function modelFormat(name: string, bytes?: Uint8Array): ModelFormat {
  const ext = name.toLowerCase().split('.').pop() ?? '';
  if (ext in MIME) return ext as ModelFormat;
  if (bytes) {
    const head = new TextDecoder().decode(bytes.subarray(0, 80));
    if (head.startsWith('glTF')) return 'glb';
    if (head.trimStart().startsWith('{')) return 'gltf';
    if (head.startsWith('solid')) return 'stl';
    if (head.startsWith('ply')) return 'ply';
    if (head.startsWith('U3D')) return 'u3d';
    if (head.startsWith('PRC')) return 'prc';
  }
  throw new PdfToolError(`Unsupported 3D format "${ext}". Use STL, OBJ, glTF, GLB, PLY or U3D.`);
}

export interface ModelStats { format: ModelFormat; vertices?: number; triangles?: number; bbox?: { min: number[]; max: number[]; size: number[] }; meshes?: number; note?: string }

/** Lightweight analysis so an AI can reason about a model without rendering it. */
export function analyzeModel(bytes: Uint8Array, name: string): ModelStats {
  const format = modelFormat(name, bytes);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const add = (x: number, y: number, z: number) => {
    if (x < min[0]) min[0] = x; if (y < min[1]) min[1] = y; if (z < min[2]) min[2] = z;
    if (x > max[0]) max[0] = x; if (y > max[1]) max[1] = y; if (z > max[2]) max[2] = z;
  };
  const bbox = () => (min[0] === Infinity ? undefined : { min: min.map((v) => round(v, 3)), max: max.map((v) => round(v, 3)), size: max.map((v, i) => round(v - min[i], 3)) });
  try {
    if (format === 'stl') {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const n = bytes.byteLength >= 84 ? dv.getUint32(80, true) : 0;
      if (bytes.byteLength === 84 + n * 50) {
        for (let i = 0; i < n; i++) for (let v = 0; v < 3; v++) {
          const o = 84 + i * 50 + 12 + v * 12;
          add(dv.getFloat32(o, true), dv.getFloat32(o + 4, true), dv.getFloat32(o + 8, true));
        }
        return { format, triangles: n, vertices: n * 3, bbox: bbox() };
      }
      const text = new TextDecoder().decode(bytes);
      let tri = 0;
      for (const m of text.matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)) add(+m[1], +m[2], +m[3]);
      tri = (text.match(/facet\s+normal/g) ?? []).length;
      return { format, triangles: tri, vertices: tri * 3, bbox: bbox() };
    }
    if (format === 'obj') {
      const text = new TextDecoder().decode(bytes);
      let v = 0, tri = 0;
      for (const line of text.split('\n')) {
        if (line.startsWith('v ')) { const p = line.trim().split(/\s+/); add(+p[1], +p[2], +p[3]); v++; }
        else if (line.startsWith('f ')) tri += Math.max(1, line.trim().split(/\s+/).length - 3);
      }
      return { format, vertices: v, triangles: tri, bbox: bbox() };
    }
    if (format === 'gltf' || format === 'glb') {
      let json: any;
      if (format === 'glb') {
        const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const len = dv.getUint32(12, true);
        json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + len)));
      } else json = JSON.parse(new TextDecoder().decode(bytes));
      let v = 0, tri = 0;
      for (const mesh of json.meshes ?? []) for (const prim of mesh.primitives ?? []) {
        const pos = json.accessors?.[prim.attributes?.POSITION];
        if (pos) {
          v += pos.count;
          if (pos.min && pos.max) { add(pos.min[0], pos.min[1], pos.min[2]); add(pos.max[0], pos.max[1], pos.max[2]); }
        }
        const idx = prim.indices !== undefined ? json.accessors?.[prim.indices] : undefined;
        tri += Math.floor((idx?.count ?? pos?.count ?? 0) / 3);
      }
      return { format, vertices: v, triangles: tri, meshes: json.meshes?.length ?? 0, bbox: bbox(), note: format === 'gltf' && JSON.stringify(json.buffers ?? []).includes('"uri":"') && !JSON.stringify(json.buffers).includes('data:') ? 'glTF references external .bin files; prefer GLB (single file)' : undefined };
    }
    if (format === 'u3d') {
      const sc = readU3D(bytes);
      let tri = 0;
      for (const p of sc.parts) {
        tri += p.indices.length / 3;
        for (let i = 0; i < p.positions.length; i += 3) add(p.positions[i], p.positions[i + 1], p.positions[i + 2]);
      }
      return { format, triangles: tri, vertices: tri * 3, meshes: sc.parts.length, bbox: bbox(), note: sc.notes.length ? sc.notes.join('; ') : undefined };
    }
    if (format === 'prc') return { format, note: 'PRC geometry is not decoded (extract it for a CAD viewer)' };
    if (format === 'ply') {
      const head = new TextDecoder().decode(bytes.subarray(0, 2048));
      return { format, vertices: Number(/element vertex (\d+)/.exec(head)?.[1] ?? 0), triangles: Number(/element face (\d+)/.exec(head)?.[1] ?? 0) };
    }
  } catch (e: any) {
    return { format, note: `could not analyse: ${e?.message ?? e}` };
  }
  return { format };
}

export interface Model3DInfo {
  page: number;
  index: number;
  name: string;
  format: ModelFormat;
  size: number;
  rect: { x: number; y: number; width: number; height: number };
  /** "ustapdf" = embedded by UstaPDF, "native" = PDF 3D annotation made elsewhere (U3D/PRC), "attachment" = model file attached to the page */
  kind: 'ustapdf' | 'native' | 'attachment';
  /** true when the model is a PDF 3D annotation, i.e. Acrobat/Reader shows it interactively */
  acrobat: boolean;
  description?: string;
  /** initial view stored by UstaPDF (degrees / zoom factor) */
  camera?: { yaw: number; pitch: number; zoom: number };
  /** names of the views saved in a PDF 3D annotation made elsewhere, and the one it opens with */
  views?: string[];
  openView?: string;
}

const dec = (o: unknown) => (o instanceof PDFString || o instanceof PDFHexString ? o.decodeText() : o instanceof PDFName ? o.decodeText() : undefined);

function streamBytes(s: unknown): Uint8Array | undefined {
  if (s instanceof PDFRawStream) return decodePDFRawStream(s).decode();
  if (s instanceof PDFStream) return s.getContents();
  return undefined;
}

/** Find every 3D model on the given pages. Returns info and a getter for the bytes. */
function scan(doc: Awaited<ReturnType<typeof load>>, pages?: string) {
  const found: (Model3DInfo & { bytes: () => Uint8Array; raw?: () => Uint8Array; stream?: PDFStream; saved?: () => { views: ModelView[]; first: number } })[] = [];
  // one model may be shown in thousands of places: its stream is unpacked once
  const sizes = new Map<PDFStream, number>(), left = { names: 20000 };
  const sizeOf = (s: unknown) => {
    if (!(s instanceof PDFStream)) return 0;
    let n = sizes.get(s);
    if (n === undefined) sizes.set(s, (n = streamBytes(s)?.byteLength ?? 0));
    return n;
  };
  for (const i of uniqueSorted(parsePages(pages, doc.getPageCount()))) {
    const page = doc.getPage(i);
    const f = pageFrame(page);
    const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
    if (!annots) continue;
    for (let k = 0; k < annots.size(); k++) {
      const a = annots.lookup(k);
      if (!(a instanceof PDFDict)) continue;
      const sub = dec(a.get(PDFName.of('Subtype')));
      const rectArr = a.lookupMaybe(PDFName.of('Rect'), PDFArray)?.asArray().map((n) => (n as PDFNumber).asNumber()) ?? [0, 0, 0, 0];
      const p1 = f.toVisual(rectArr[0], rectArr[1]), p2 = f.toVisual(rectArr[2], rectArr[3]);
      const rect = { x: round(Math.min(p1.x, p2.x)), y: round(Math.min(p1.y, p2.y)), width: round(Math.abs(p2.x - p1.x)), height: round(Math.abs(p2.y - p1.y)) };
      if (sub === '3D') {
        const stream = modelStream(a);
        const fmt = dec(stream?.dict.get(PDFName.of('Subtype')))?.toLowerCase() === 'prc' ? 'prc' : 'u3d';
        const raw = () => streamBytes(stream) ?? new Uint8Array();
        const meta = a.lookupMaybe(PDFName.of('UstaPDF3D'), PDFDict);
        const file = meta?.lookup(PDFName.of('File'));
        const num = (k: string, d: number) => meta?.lookupMaybe(PDFName.of(k), PDFNumber)?.asNumber() ?? d;
        if (meta && file instanceof PDFStream) {
          const bytes = () => streamBytes(file) ?? new Uint8Array();
          const name = dec(meta.lookup(PDFName.of('Name'))) ?? `model-p${i + 1}-${k}.u3d`;
          let format: ModelFormat;
          try { format = (dec(meta.get(PDFName.of('Format'))) as ModelFormat | undefined) ?? modelFormat(name); } catch { format = 'u3d'; }
          found.push({ page: i + 1, index: k, name, format, size: sizeOf(file), stream: file, rect, kind: 'ustapdf', acrobat: true, description: dec(a.lookup(PDFName.of('Contents'))), camera: { yaw: num('Yaw', 35), pitch: num('Pitch', 25), zoom: num('Zoom', 1) }, bytes, raw });
        } else {
          const v = readViewNames(a, left);
          found.push({ ...(v.names.length ? { views: v.names, openView: v.first } : {}), saved: () => readViews(a), stream, page: i + 1, index: k, name: `model-p${i + 1}-${k}.${fmt}`, format: fmt, size: sizeOf(stream), rect, kind: 'native', acrobat: true, description: dec(a.lookup(PDFName.of('Contents'))), bytes: raw, raw });
        }
      } else if (sub === 'FileAttachment') {
        const fs = a.lookupMaybe(PDFName.of('FS'), PDFDict);
        const name = dec(fs?.lookup(PDFName.of('UF'))) ?? dec(fs?.lookup(PDFName.of('F'))) ?? 'file';
        const ef = fs?.lookupMaybe(PDFName.of('EF'), PDFDict)?.lookup(PDFName.of('F'));
        const meta = a.lookupMaybe(PDFName.of('UstaPDF3D'), PDFDict);
        const isOurs = !!meta;
        const num = (k: string, d: number) => meta?.lookupMaybe(PDFName.of(k), PDFNumber)?.asNumber() ?? d;
        const camera = meta ? { yaw: num('Yaw', 35), pitch: num('Pitch', 25), zoom: num('Zoom', 1) } : undefined;
        const metaFormat = dec(meta?.get(PDFName.of('Format'))) as ModelFormat | undefined;
        let format: ModelFormat;
        try { format = metaFormat ?? modelFormat(name); } catch { if (!isOurs) continue; format = 'glb'; }
        const bytes = () => streamBytes(ef) ?? new Uint8Array();
        found.push({ page: i + 1, index: k, name, format, size: sizeOf(ef), stream: ef instanceof PDFStream ? ef : undefined, rect, kind: isOurs ? 'ustapdf' : 'attachment', acrobat: false, description: dec(a.lookup(PDFName.of('Contents'))), camera, bytes });
      }
    }
  }
  return found;
}

export async function list3dModels(bytes: Uint8Array, pages?: string): Promise<Model3DInfo[]> {
  const doc = await loadToRead(bytes);
  return scan(doc, pages).map(({ bytes: _b, raw: _r, saved: _s, stream: _t, ...info }) => info);
}

/** The same list with what is known of each model; one that is shown in many places is read once. */
export async function describe3dModels(bytes: Uint8Array, pages?: string): Promise<(Model3DInfo & { stats?: ModelStats })[]> {
  const known = new Map<string, ModelStats | undefined>(), ids = new Map<PDFStream, number>();
  return scan(await loadToRead(bytes), pages).map(({ bytes: get, raw: _r, saved: _s, stream, ...info }) => {
    if (stream && !ids.has(stream)) ids.set(stream, ids.size);
    const key = `${stream ? ids.get(stream) : `p${info.page}-${info.index}`} ${info.format}`;
    if (!known.has(key)) {
      let stats: ModelStats | undefined;
      try { stats = analyzeModel(get(), `model.${info.format}`); } catch { /* unreadable model: list it anyway */ }
      known.set(key, stats);
    }
    return { ...info, stats: known.get(key) };
  });
}

/** The model file (the original one for UstaPDF models), or with `stream: true` the U3D/PRC stream Acrobat reads. */
export async function get3dModel(bytes: Uint8Array, page: number, index?: number, o: { stream?: boolean } = {}): Promise<{ info: Model3DInfo; bytes: Uint8Array; views: ModelView[]; first: number }> {
  const doc = await loadToRead(bytes);
  const all = scan(doc, String(page));
  const m = index === undefined ? all[0] : all.find((x) => x.index === index);
  if (!m) throw new PdfToolError(`No 3D model on page ${page}${index !== undefined ? ` with index ${index}` : ''}`);
  const { bytes: get, raw, saved, stream: _t, ...info } = m;
  const views = saved?.() ?? { views: [], first: 0 };
  if (o.stream) {
    if (!raw) throw new PdfToolError('This model is a file attachment, not a PDF 3D annotation: it has no U3D/PRC stream');
    const annot = doc.getPage(page - 1).node.lookupMaybe(PDFName.of('Annots'), PDFArray)?.lookup(m.index);
    const fmt = annot instanceof PDFDict ? modelStream(annot) : undefined;
    const sub = fmt ? dec(fmt.dict.get(PDFName.of('Subtype')))?.toLowerCase() : 'u3d';
    const ext = sub === 'prc' ? 'prc' : 'u3d';
    return { info: { ...info, name: info.name.replace(/\.[^.]+$/, '') + `.${ext}`, format: ext }, bytes: raw(), ...views };
  }
  return { info, bytes: get(), ...views };
}

/** Placeholder appearance when no poster image is supplied: a soft box with an isometric cube and the file name. */
function placeholderAppearance(w: number, h: number, label: string): string {
  const s = Math.min(w, h) * 0.22;
  const cx = w / 2, cy = h / 2 + s * 0.25;
  const c = (x: number, y: number) => `${round(x, 2)} ${round(y, 2)}`;
  const k = 0.866;
  const top = [c(cx, cy + s), c(cx + s * k, cy + s / 2), c(cx, cy), c(cx - s * k, cy + s / 2)];
  const safe = label.replace(/[^\x20-\x7e]/g, '?').replace(/[()\\]/g, '').slice(0, 40);
  const fs = Math.max(6, Math.min(11, w / 22));
  return [
    'q 0.95 0.96 0.98 rg', `0 0 ${w} ${h} re f`,
    '0.55 0.6 0.68 RG 0.8 w', `0.4 0.4 ${w - 0.8} ${h - 0.8} re S`,
    '0.25 0.45 0.85 RG 1.2 w 1 J 1 j',
    `${top[0]} m ${top[1]} l ${top[2]} l ${top[3]} l h S`,
    `${top[2]} m ${c(cx, cy - s)} l S`,
    `${top[1]} m ${c(cx + s * k, cy - s / 2)} l ${c(cx, cy - s)} l ${c(cx - s * k, cy - s / 2)} l ${top[3]} l S`,
    'Q',
    `BT /F1 ${fs} Tf 0.2 0.25 0.3 rg ${round(Math.max(4, cx - safe.length * fs * 0.26), 2)} ${round(Math.max(4, cy - s - fs * 1.8), 2)} Td (3D: ${safe}) Tj ET`,
  ].join('\n');
}

export interface Add3DOptions {
  model: Uint8Array; name: string; page: number; x: number; y: number; width: number; height: number;
  poster?: Uint8Array; description?: string; camera?: { yaw?: number; pitch?: number; zoom?: number };
  /** background colour of the 3D view, e.g. "#f4f6fa" */
  background?: string;
  /** "native" (default): a PDF 3D annotation with U3D that Acrobat/Reader shows; "attachment": the older file-attachment form */
  mode?: 'native' | 'attachment';
  /** Acrobat lighting: headlamp (default), cad, day, night, hard, primary, white, blue, red, cube, none */
  lighting?: string;
}

function hexRgb(s: string | undefined, d: [number, number, number]): [number, number, number] {
  const m = /^#?([0-9a-f]{6})$/i.exec(s ?? '');
  if (!m) return d;
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

const LIGHTING: Record<string, string> = { headlamp: 'Headlamp', cad: 'CAD', day: 'Day', night: 'Night', hard: 'Hard', primary: 'Primary', white: 'White', blue: 'Blue', red: 'Red', cube: 'Cube', none: 'None', artwork: 'Artwork' };

/**
 * Embed a 3D model in a page rectangle (visual coordinates, top-left origin).
 * Returns the new PDF and notes about the conversion (e.g. what U3D could not carry).
 */
export async function add3dModelEx(bytes: Uint8Array, o: Add3DOptions): Promise<{ bytes: Uint8Array; notes: string[]; mode: 'native' | 'attachment'; triangles?: number }> {
  const format = modelFormat(o.name, o.model);
  if (format === 'prc') throw new PdfToolError('PRC cannot be embedded yet: use STL, OBJ, glTF, GLB, PLY or U3D');
  const notes: string[] = [];
  let mode = o.mode ?? 'native';
  let u3d: Uint8Array | undefined;
  let mesh: ReturnType<typeof meshFromModel> | undefined;
  if (mode === 'native') {
    try {
      mesh = meshFromModel(o.model, format);
      if (!mesh.parts.length) throw new Error('the model has no triangles');
      u3d = format === 'u3d' ? o.model : writeU3D(mesh.parts);
      notes.push(...mesh.notes);
    } catch (e: any) {
      if (o.mode === 'native') throw new PdfToolError(`Could not convert the model to U3D: ${e?.message ?? e}`);
      notes.push(`Not viewable in Acrobat (${e?.message ?? e}): embedded as an attachment that UstaPDF shows`);
      mode = 'attachment';
    }
  }
  const doc = await load(bytes);
  const ctx = doc.context;
  const page = doc.getPage(parsePages(o.page, doc.getPageCount())[0]);
  const f = pageFrame(page);
  const [x1, y1, x2, y2] = f.rectToUser(o.x, o.y, o.width, o.height);
  const w = round(x2 - x1, 3), h = round(y2 - y1, 3);
  const now = new Date();
  const cam = { yaw: o.camera?.yaw ?? 35, pitch: o.camera?.pitch ?? 25, zoom: o.camera?.zoom ?? 1 };

  const fileStream = ctx.flateStream(o.model, { Type: 'EmbeddedFile', Subtype: MIME[format], Params: { Size: o.model.byteLength, ModDate: PDFString.fromDate(now) } });
  const fileRef = ctx.register(fileStream);
  const spec = ctx.register(ctx.obj({ Type: 'Filespec', F: PDFString.of(o.name.replace(/[^\x20-\x7e]/g, '_')), UF: PDFHexString.fromText(o.name), EF: { F: fileRef, UF: fileRef }, Desc: PDFHexString.fromText(o.description ?? '3D model'), AFRelationship: 'Source' }));

  let posterBytes = o.poster;
  if (!posterBytes && mesh) {
    try {
      const scale = Math.min(3, 1600 / Math.max(w, h));
      posterBytes = renderPoster(mesh.parts, w * scale, h * scale, cam, hexRgb(o.background, [0.957, 0.965, 0.98]));
    } catch (e: any) { notes.push(`poster: ${e?.message ?? e}`); }
  }
  let ap: PDFRef;
  if (posterBytes) {
    const isPng = posterBytes[0] === 0x89;
    const img = isPng ? await doc.embedPng(posterBytes) : await doc.embedJpg(posterBytes);
    ap = ctx.register(ctx.flateStream(`q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, w, h], Resources: { XObject: { Im0: img.ref } } }));
  } else {
    const font = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' }));
    ap = ctx.register(ctx.flateStream(placeholderAppearance(w, h, o.name), { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, w, h], Resources: { Font: { F1: font } } }));
  }
  const contents = PDFHexString.fromText(o.description ?? `3D model: ${o.name}`);
  let annot: PDFDict;
  let triangles: number | undefined;
  if (mode === 'native' && u3d && mesh) {
    const b = bounds(mesh.parts);
    triangles = mesh.parts.reduce((s2, p) => s2 + p.indices.length / 3, 0);
    const bg = hexRgb(o.background, [0.957, 0.965, 0.98]);
    const view = ctx.obj({
      Type: '3DView', XN: PDFHexString.fromText('Default'), IN: PDFHexString.fromText('Default'), MS: 'M',
      C2W: c2w(b, cam), CO: round((b.radius / Math.sin((30 * Math.PI) / 360)) * 1.08 / (cam.zoom || 1), 6),
      P: { Subtype: 'P', FOV: 30, PS: 'Min' },
      BG: { Type: '3DBG', Subtype: 'SC', CS: 'DeviceRGB', C: bg.map((v) => round(v, 4)) },
      LS: { Type: '3DLightingScheme', Subtype: LIGHTING[(o.lighting ?? 'headlamp').toLowerCase()] ?? 'Headlamp' },
    });
    const viewRef = ctx.register(view);
    const stream = ctx.register(ctx.flateStream(u3d, { Type: '3D', Subtype: 'U3D', VA: [viewRef], DV: 0 }));
    annot = ctx.obj({
      Type: 'Annot', Subtype: '3D', Rect: [x1, y1, x2, y2], F: 4, Contents: contents, NM: PDFHexString.fromText(`ustapdf3d-${now.getTime()}`), M: PDFString.fromDate(now),
      '3DD': stream, '3DV': viewRef,
      // activate when the page becomes visible, keep the poster when inactive, show the 3D toolbar
      '3DA': { A: 'PV', D: 'PI', DIS: 'I', TB: true, NP: false },
      '3DI': true,
      AP: { N: ap },
      UstaPDF3D: { Version: 2, Format: format, Name: PDFHexString.fromText(o.name), File: fileRef, Yaw: cam.yaw, Pitch: cam.pitch, Zoom: cam.zoom, Center: b.center.map((v) => round(v, 6)), Radius: round(b.radius, 6), ...(o.background ? { Background: PDFString.of(o.background) } : {}) },
    });
    // 3D annotations need PDF 1.6+ (U3D 4th edition: 1.7)
    doc.catalog.set(PDFName.of('Version'), PDFName.of('1.7'));
  } else {
    annot = ctx.obj({
      Type: 'Annot', Subtype: 'FileAttachment', Rect: [x1, y1, x2, y2], FS: spec, Name: 'Paperclip', F: 4,
      Contents: contents, T: PDFHexString.fromText('UstaPDF'), M: PDFString.fromDate(now),
      AP: { N: ap },
      UstaPDF3D: { Version: 1, Format: format, Yaw: cam.yaw, Pitch: cam.pitch, Zoom: cam.zoom, ...(o.background ? { Background: PDFString.of(o.background) } : {}) },
    });
  }
  page.node.addAnnot(ctx.register(annot));
  // also list the original file as a document-level attachment so every reader exposes it
  const names = doc.catalog.lookupMaybe(PDFName.of('Names'), PDFDict) ?? (() => { const d = ctx.obj({}); doc.catalog.set(PDFName.of('Names'), d); return d; })();
  let efTree = names.lookupMaybe(PDFName.of('EmbeddedFiles'), PDFDict);
  if (!efTree) { efTree = ctx.obj({ Names: [] }); names.set(PDFName.of('EmbeddedFiles'), efTree); }
  const arr = efTree.lookupMaybe(PDFName.of('Names'), PDFArray);
  if (arr) arr.push(PDFHexString.fromText(o.name)), arr.push(spec);
  return { bytes: await save(doc), notes: [...new Set(notes)], mode, triangles };
}

export async function add3dModel(bytes: Uint8Array, o: Add3DOptions): Promise<Uint8Array> {
  return (await add3dModelEx(bytes, o)).bytes;
}

/** Replace the poster image of a model (e.g. after the editor rendered a nice view of it). */
export async function setModelPoster(bytes: Uint8Array, page: number, index: number, poster: Uint8Array, camera?: { yaw: number; pitch: number; zoom: number }): Promise<Uint8Array> {
  const doc = await load(bytes);
  const p = doc.getPage(parsePages(page, doc.getPageCount())[0]);
  const a = p.node.lookupMaybe(PDFName.of('Annots'), PDFArray)?.lookup(index);
  if (!(a instanceof PDFDict)) throw new PdfToolError('Model annotation not found');
  const r = a.lookupMaybe(PDFName.of('Rect'), PDFArray)!.asArray().map((n) => (n as PDFNumber).asNumber());
  const w = round(Math.abs(r[2] - r[0]), 3), h = round(Math.abs(r[3] - r[1]), 3);
  const img = poster[0] === 0x89 ? await doc.embedPng(poster) : await doc.embedJpg(poster);
  const ap = doc.context.register(doc.context.flateStream(`q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, w, h], Resources: { XObject: { Im0: img.ref } } }));
  a.set(PDFName.of('AP'), doc.context.obj({ N: ap }));
  if (camera) {
    const meta = a.lookupMaybe(PDFName.of('UstaPDF3D'), PDFDict);
    meta?.set(PDFName.of('Yaw'), PDFNumber.of(camera.yaw));
    meta?.set(PDFName.of('Pitch'), PDFNumber.of(camera.pitch));
    meta?.set(PDFName.of('Zoom'), PDFNumber.of(camera.zoom));
    const center = meta?.lookupMaybe(PDFName.of('Center'), PDFArray)?.asArray().map((n) => (n as PDFNumber).asNumber());
    const radius = meta?.lookupMaybe(PDFName.of('Radius'), PDFNumber)?.asNumber();
    const view = a.lookup(PDFName.of('3DV'));
    if (view instanceof PDFDict && center?.length === 3 && radius) {
      const b = { center: center as [number, number, number], radius, min: [], max: [] };
      view.set(PDFName.of('C2W'), doc.context.obj(c2w(b, camera)));
      view.set(PDFName.of('CO'), PDFNumber.of(round((radius / Math.sin((30 * Math.PI) / 360)) * 1.08 / (camera.zoom || 1), 6)));
    }
  }
  return save(doc);
}
