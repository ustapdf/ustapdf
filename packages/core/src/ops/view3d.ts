import { PDFArray, PDFBool, PDFDict, PDFHexString, PDFName, PDFNumber, PDFStream, PDFString, type PDFObject } from '@cantoo/pdf-lib';

/**
 * The saved views of a PDF 3D annotation (ISO 32000 §13.6.4): camera, background and which parts are shown.
 * A model has no "up" of its own in PDF, so the views are also what tells a model that stands on Z from one that stands on Y.
 */

type V3 = [number, number, number];

export interface ModelView {
  name: string;
  /** world position and axes; absent when the view leaves the camera to the model file */
  camera?: { pos: V3; left: V3; up: V3; dir: V3; /** distance to the point the view turns around */ orbit?: number };
  /** field of view in degrees and the side of the frame it is measured on, or the scale of a view without perspective */
  lens?: { fov: number; side: 'W' | 'H' | 'Min' | 'Max' } | { scale: number; side: 'W' | 'H' | 'Min' | 'Max' | 'Absolute' };
  background?: V3;
  /** the state of every part is set back before `parts` is applied */
  reset?: boolean;
  parts?: { name: string; visible?: boolean; opacity?: number }[];
}

const MAX_VIEWS = 200, MAX_PARTS = 5000;
const N = (s: string) => PDFName.of(s);
const text = (o: unknown) => (o instanceof PDFString || o instanceof PDFHexString || o instanceof PDFName ? o.decodeText() : undefined);
const get = (d: PDFDict, k: string): PDFObject | undefined => { try { return d.lookup(N(k)); } catch { return undefined; } };
const num = (d: PDFDict, k: string) => { const v = get(d, k); return v instanceof PDFNumber && Number.isFinite(v.asNumber()) ? v.asNumber() : undefined; };
const bool = (d: PDFDict, k: string) => { const v = get(d, k); return v instanceof PDFBool ? v.asBoolean() : undefined; };
const nums = (a: unknown, n: number): number[] | undefined => {
  if (!(a instanceof PDFArray) || a.size() < n) return undefined;
  const out: number[] = [];
  for (let i = 0; i < n; i++) { const v = a.lookup(i); if (!(v instanceof PDFNumber) || !(Math.abs(v.asNumber()) < 1e12)) return undefined; out.push(v.asNumber()); }
  return out;
};
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: V3): V3 | undefined => { const l = Math.hypot(...a); return l > 1e-9 ? [a[0] / l, a[1] / l, a[2] / l] : undefined; };

/** The stream of a 3D annotation's /3DD, which may be behind a reference dictionary shared by several annotations. */
export function modelStream(annot: PDFDict): PDFStream | undefined {
  let dd = get(annot, '3DD');
  if (dd instanceof PDFDict) dd = get(dd, '3DD');
  return dd instanceof PDFStream ? dd : undefined;
}

const viewName = (d: PDFDict, i: number) => (text(get(d, 'XN')) || text(get(d, 'IN')) || String(i + 1)).slice(0, 200);

function readView(d: PDFDict, i: number): ModelView {
  const view: ModelView = { name: viewName(d, i) };
  const m = text(get(d, 'MS')) === 'M' ? nums(get(d, 'C2W'), 12) : undefined;
  if (m) {
    // the rows are left, up and the direction of view
    const dir = unit([m[6], m[7], m[8]]), up0: V3 = [m[3], m[4], m[5]];
    const k = dir ? dot(up0, dir) : 0;
    const up = dir && unit([up0[0] - k * dir[0], up0[1] - k * dir[1], up0[2] - k * dir[2]]);
    const orbit = num(d, 'CO');
    if (dir && up) view.camera = { pos: [m[9], m[10], m[11]], left: cross(up, dir), up, dir, ...(orbit && orbit > 0 ? { orbit } : {}) };
  }
  const p = get(d, 'P');
  if (p instanceof PDFDict) {
    const side = (k: string, all: string[], other: string) => { const s = text(get(p, k)); return (s && all.includes(s) ? s : other) as any; };
    if (text(get(p, 'Subtype')) === 'O') { const scale = num(p, 'OS') ?? 1; if (scale > 0) view.lens = { scale, side: side('OB', ['W', 'H', 'Min', 'Max'], 'Absolute') }; }
    else { const fov = num(p, 'FOV'); if (fov && fov > 0 && fov < 180) view.lens = { fov, side: side('PS', ['W', 'H', 'Min', 'Max'], 'W') }; }
  }
  const bg = get(d, 'BG');
  if (bg instanceof PDFDict) { const c = nums(get(bg, 'C'), 3); if (c) view.background = c.map((v) => Math.max(0, Math.min(1, v))) as V3; }
  if (bool(d, 'NR')) view.reset = true;
  const na = get(d, 'NA');
  if (na instanceof PDFArray) {
    view.parts = [];
    for (let k = 0; k < Math.min(na.size(), MAX_PARTS); k++) {
      const n = na.lookup(k);
      const name = n instanceof PDFDict ? text(get(n, 'N')) : undefined;
      if (name === undefined) continue;
      view.parts.push({ name, visible: bool(n as PDFDict, 'V'), opacity: num(n as PDFDict, 'O') });
    }
  }
  return view;
}

/** Which view a /3DV or /DV value means: a view dictionary, its number, its internal name, or first / last. */
function pick(v: unknown, dicts: PDFDict[]): number | undefined {
  let i = -1;
  if (v instanceof PDFDict) i = dicts.indexOf(v);
  else if (v instanceof PDFNumber) i = v.asNumber();
  else if (v instanceof PDFName) { const s = v.decodeText(); i = s === 'F' ? 0 : s === 'L' ? dicts.length - 1 : -1; }
  else { const s = text(v); if (s !== undefined) i = dicts.findIndex((d) => text(get(d, 'IN')) === s); }
  return Number.isInteger(i) && i >= 0 && i < dicts.length ? i : undefined;
}

function viewDicts(annot: PDFDict): { dicts: PDFDict[]; first: number } {
  const stream = modelStream(annot);
  const va = stream && get(stream.dict, 'VA');
  const dicts: PDFDict[] = [];
  if (va instanceof PDFArray) for (let i = 0; i < Math.min(va.size(), MAX_VIEWS); i++) { const d = va.lookup(i); if (d instanceof PDFDict) dicts.push(d); }
  const own = get(annot, '3DV');
  // the annotation may bring a view that is not in the model's list
  if (own instanceof PDFDict && !dicts.includes(own)) dicts.unshift(own);
  return { dicts, first: pick(own, dicts) ?? pick(stream && get(stream.dict, 'DV'), dicts) ?? 0 };
}

/** The views of a 3D annotation and the one it opens with. */
export function readViews(annot: PDFDict): { views: ModelView[]; first: number } {
  const { dicts, first } = viewDicts(annot);
  return { views: dicts.map(readView), first };
}

/** Only the names, for a list of models: a file may show one model with many views in thousands of places. */
export function readViewNames(annot: PDFDict, left: { names: number }): { names: string[]; first?: string } {
  if (left.names <= 0) return { names: [] };
  const { dicts, first } = viewDicts(annot);
  left.names -= dicts.length;
  return { names: dicts.map(viewName), first: dicts.length ? viewName(dicts[first], first) : undefined };
}

/** The axis the model stands on, as its views show it: never tilted sideways, up on the screen, and seen from above rather than from below. */
export function viewsUp(views: ModelView[]): V3 | undefined {
  const cams = views.flatMap((v) => (v.camera ? [v.camera] : []));
  let best: V3 | undefined, most = 0.05;
  for (const a of [[0, 1, 0], [0, 0, 1], [1, 0, 0], [0, -1, 0], [0, 0, -1], [-1, 0, 0]] as V3[]) {
    if (!cams.length || cams.some((c) => Math.abs(dot(c.left, a)) > 0.02 || dot(c.up, a) < -0.02)) continue;
    const s = cams.reduce((t, c) => t + dot(c.up, a) - dot(c.dir, a), 0) / cams.length;
    if (s > most + 0.01) { most = s; best = a; }
  }
  return best;
}

export interface PlacedCamera { pos: V3; target: V3; up: V3; /** vertical field of view, degrees */ fov: number }

/**
 * Where a camera with a vertical field of view stands to show the view in a frame of width × height points.
 * `up` is the axis to turn around; a view without perspective becomes one from far away.
 */
export function placeView(v: ModelView, b: { center: V3; radius: number }, width: number, height: number, axis?: V3): PlacedCamera | undefined {
  const c = v.camera;
  if (!c) return undefined;
  const to: V3 = [b.center[0] - c.pos[0], b.center[1] - c.pos[1], b.center[2] - c.pos[2]];
  const orbit = c.orbit ?? Math.max(dot(to, c.dir), b.radius * 0.1);
  const at = (d: number): V3 => [c.pos[0] + c.dir[0] * d, c.pos[1] + c.dir[1] * d, c.pos[2] + c.dir[2] * d];
  const target = at(orbit);
  // the side the lens is measured on, turned into the height of the frame
  const s = v.lens?.side ?? 'W';
  const ref = s === 'W' ? width : s === 'H' ? height : s === 'Max' ? Math.max(width, height) : Math.min(width, height);
  let pos = c.pos, fov: number;
  if (v.lens && 'scale' in v.lens) {
    fov = 2;
    const tall = v.lens.side === 'Absolute' ? height / v.lens.scale : (height / ref) / v.lens.scale;
    pos = at(orbit - tall / 2 / Math.tan((fov * Math.PI) / 360));
  } else {
    fov = (Math.atan(Math.tan(((v.lens?.fov ?? 30) * Math.PI) / 360) * (height / ref)) * 360) / Math.PI;
  }
  let up = axis && Math.abs(dot(c.left, axis)) < 0.02 && dot(c.up, axis) > -0.02 ? axis : c.up;
  // straight down on the axis: a hair of tilt keeps the top of the picture where the view has it
  if (Math.abs(dot(up, c.dir)) > 0.9999) {
    const d = Math.hypot(pos[0] - target[0], pos[1] - target[1], pos[2] - target[2]) * 1e-3, sign = dot(up, c.dir) < 0 ? -1 : 1;
    pos = [pos[0] + sign * c.up[0] * d, pos[1] + sign * c.up[1] * d, pos[2] + sign * c.up[2] * d];
  }
  return { pos, target, up, fov };
}

const byName = new WeakMap<object, Map<string, { visible?: boolean; opacity?: number }>>();

/** What a view does to a part with this name inside these groups (nearest first): the part's own entry wins. */
export function partState(v: ModelView | undefined, name: string, groups: string[] = []): { visible?: boolean; opacity?: number } {
  const out: { visible?: boolean; opacity?: number } = {};
  if (!v?.parts?.length) return out;
  let map = byName.get(v.parts);
  if (!map) {
    map = new Map();
    for (const p of v.parts) { const e = map.get(p.name) ?? {}; e.visible ??= p.visible; e.opacity ??= p.opacity; map.set(p.name, e); }
    byName.set(v.parts, map);
  }
  for (const n of [name, ...groups]) { const e = map.get(n); out.visible ??= e?.visible; out.opacity ??= e?.opacity; }
  return out;
}
