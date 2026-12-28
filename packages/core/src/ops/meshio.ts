/**
 * Triangle geometry from common 3D formats (STL, OBJ, glTF/GLB, PLY, U3D) without a 3D engine,
 * a PDF 3D camera (C2W) that matches the UstaPDF viewer, and a small software renderer for posters.
 */
import { readU3D, U3DPart } from './u3d.js';
import { encodePng } from './binary.js';

export type MeshFormat = 'stl' | 'obj' | 'gltf' | 'glb' | 'ply' | 'u3d';

export interface Mesh { parts: U3DPart[]; notes: string[] }

const td = new TextDecoder();

/* ------------------------------------------------------------------ STL */
function stl(bytes: Uint8Array): Mesh {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = bytes.byteLength >= 84 ? dv.getUint32(80, true) : 0;
  let pos: Float32Array;
  if (bytes.byteLength === 84 + n * 50) {
    pos = new Float32Array(n * 9);
    for (let i = 0; i < n; i++) for (let k = 0; k < 9; k++) pos[i * 9 + k] = dv.getFloat32(84 + i * 50 + 12 + k * 4, true);
  } else {
    const v: number[] = [];
    for (const m of td.decode(bytes).matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)) v.push(+m[1], +m[2], +m[3]);
    pos = Float32Array.from(v.slice(0, Math.floor(v.length / 9) * 9));
  }
  return { parts: [{ name: 'STL', positions: pos, indices: new Uint32Array(pos.length / 3).map((_, i) => i) }], notes: [] };
}

/* ------------------------------------------------------------------ OBJ */
const PALETTE: [number, number, number][] = [[0.56, 0.66, 0.84], [0.85, 0.55, 0.35], [0.45, 0.72, 0.5], [0.8, 0.45, 0.6], [0.9, 0.8, 0.4], [0.55, 0.55, 0.6]];

function obj(bytes: Uint8Array): Mesh {
  const v: number[] = [];
  const vc: number[] = [];
  const groups = new Map<string, number[]>();
  let cur = 'default';
  let hasColors = false;
  const idx = (s: string) => { const i = parseInt(s, 10); return i < 0 ? v.length / 3 + i : i - 1; };
  for (const raw of td.decode(bytes).split('\n')) {
    const line = raw.trim();
    if (line.startsWith('v ')) {
      const p = line.split(/\s+/);
      v.push(+p[1], +p[2], +p[3]);
      if (p.length >= 7) { vc.push(+p[4], +p[5], +p[6], 1); hasColors = true; } else vc.push(1, 1, 1, 1);
    } else if (line.startsWith('usemtl ')) cur = line.slice(7).trim() || 'default';
    else if (line.startsWith('f ')) {
      const c = line.split(/\s+/).slice(1).map((t) => idx(t.split('/')[0]));
      const g = groups.get(cur) ?? (groups.set(cur, []), groups.get(cur)!);
      for (let i = 1; i + 1 < c.length; i++) g.push(c[0], c[i], c[i + 1]);
    }
  }
  const positions = Float32Array.from(v);
  const colors = hasColors ? Float32Array.from(vc) : undefined;
  let k = 0;
  const parts = [...groups].filter(([, g]) => g.length).map(([name, g]) => ({
    name, positions, colors, indices: Uint32Array.from(g), color: [...PALETTE[k++ % PALETTE.length], 1] as [number, number, number, number],
  }));
  return { parts, notes: groups.size > 1 ? ['OBJ materials (.mtl) are not read: each material group gets its own colour'] : [] };
}

/* ------------------------------------------------------------------ PLY */
const PLY_SIZE: Record<string, number> = { char: 1, uchar: 1, int8: 1, uint8: 1, short: 2, ushort: 2, int16: 2, uint16: 2, int: 4, uint: 4, int32: 4, uint32: 4, float: 4, float32: 4, double: 8, float64: 8 };

function ply(bytes: Uint8Array): Mesh {
  const headEnd = td.decode(bytes.subarray(0, Math.min(bytes.length, 65536))).indexOf('end_header');
  if (headEnd < 0) throw new Error('PLY header not found');
  const headerText = td.decode(bytes.subarray(0, headEnd));
  let bodyStart = headEnd + 'end_header'.length;
  while (bytes[bodyStart] === 0x0d || bytes[bodyStart] === 0x0a) { bodyStart++; if (bytes[bodyStart - 1] === 0x0a) break; }
  const format = /format\s+(\S+)/.exec(headerText)?.[1] ?? 'ascii';
  type Prop = { name: string; type: string; list?: { count: string; item: string } };
  const elements: { name: string; count: number; props: Prop[] }[] = [];
  for (const line of headerText.split(/\r?\n/)) {
    const p = line.trim().split(/\s+/);
    if (p[0] === 'element') elements.push({ name: p[1], count: +p[2], props: [] });
    else if (p[0] === 'property' && elements.length) {
      if (p[1] === 'list') elements[elements.length - 1].props.push({ name: p[4], type: 'list', list: { count: p[2], item: p[3] } });
      else elements[elements.length - 1].props.push({ name: p[2], type: p[1] });
    }
  }
  const pos: number[] = [];
  const col: number[] = [];
  const tri: number[] = [];
  let hasColor = false;
  const handleVertex = (vals: Record<string, number>) => {
    pos.push(vals.x ?? 0, vals.y ?? 0, vals.z ?? 0);
    if ('red' in vals) { hasColor = true; const s = vals.red > 1 || vals.green > 1 || vals.blue > 1 ? 255 : 1; col.push(vals.red / s, vals.green / s, vals.blue / s, 'alpha' in vals ? vals.alpha / (s === 255 ? 255 : 1) : 1); } else col.push(1, 1, 1, 1);
  };
  const handleFace = (list: number[]) => { for (let i = 1; i + 1 < list.length; i++) tri.push(list[0], list[i], list[i + 1]); };
  if (format === 'ascii') {
    const tokens = td.decode(bytes.subarray(bodyStart)).split(/\s+/).filter(Boolean);
    let t = 0;
    for (const el of elements) for (let i = 0; i < el.count; i++) {
      const vals: Record<string, number> = {};
      let list: number[] = [];
      for (const p of el.props) {
        if (p.list) { const n = +tokens[t++]; list = tokens.slice(t, t + n).map(Number); t += n; } else vals[p.name] = +tokens[t++];
      }
      if (el.name === 'vertex') handleVertex(vals); else if (el.name === 'face') handleFace(list);
    }
  } else {
    const le = format === 'binary_little_endian';
    const dv = new DataView(bytes.buffer, bytes.byteOffset + bodyStart, bytes.byteLength - bodyStart);
    let o = 0;
    const read = (type: string): number => {
      let v: number;
      switch (type) {
        case 'char': case 'int8': v = dv.getInt8(o); break;
        case 'uchar': case 'uint8': v = dv.getUint8(o); break;
        case 'short': case 'int16': v = dv.getInt16(o, le); break;
        case 'ushort': case 'uint16': v = dv.getUint16(o, le); break;
        case 'int': case 'int32': v = dv.getInt32(o, le); break;
        case 'uint': case 'uint32': v = dv.getUint32(o, le); break;
        case 'float': case 'float32': v = dv.getFloat32(o, le); break;
        default: v = dv.getFloat64(o, le);
      }
      o += PLY_SIZE[type] ?? 4;
      return v;
    };
    for (const el of elements) for (let i = 0; i < el.count; i++) {
      const vals: Record<string, number> = {};
      let list: number[] = [];
      for (const p of el.props) {
        if (p.list) { const n = read(p.list.count); list = []; for (let k = 0; k < n; k++) list.push(read(p.list.item)); } else vals[p.name] = read(p.type);
      }
      if (el.name === 'vertex') handleVertex(vals); else if (el.name === 'face') handleFace(list);
    }
  }
  if (!tri.length) throw new Error('the PLY file has no faces (point clouds cannot be embedded as U3D)');
  return { parts: [{ name: 'PLY', positions: Float32Array.from(pos), indices: Uint32Array.from(tri), colors: hasColor ? Float32Array.from(col) : undefined }], notes: [] };
}

/* ------------------------------------------------------------------ glTF / GLB */
const COMP: Record<number, [number, (dv: DataView, o: number) => number, number]> = {
  5120: [1, (d, o) => d.getInt8(o), 127], 5121: [1, (d, o) => d.getUint8(o), 255], 5122: [2, (d, o) => d.getInt16(o, true), 32767],
  5123: [2, (d, o) => d.getUint16(o, true), 65535], 5125: [4, (d, o) => d.getUint32(o, true), 4294967295], 5126: [4, (d, o) => d.getFloat32(o, true), 1],
};
const NCOMP: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

function b64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function quatMat(t: number[] = [0, 0, 0], q: number[] = [0, 0, 0, 1], s: number[] = [1, 1, 1]): number[] {
  const [x, y, z, w] = q;
  return [
    (1 - 2 * (y * y + z * z)) * s[0], (2 * (x * y + z * w)) * s[0], (2 * (x * z - y * w)) * s[0], 0,
    (2 * (x * y - z * w)) * s[1], (1 - 2 * (x * x + z * z)) * s[1], (2 * (y * z + x * w)) * s[1], 0,
    (2 * (x * z + y * w)) * s[2], (2 * (y * z - x * w)) * s[2], (1 - 2 * (x * x + y * y)) * s[2], 0,
    t[0], t[1], t[2], 1,
  ];
}
function mul4(a: number[], b: number[]): number[] {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; o[c * 4 + r] = s; }
  return o;
}

function gltf(bytes: Uint8Array, binary: boolean): Mesh {
  let json: any;
  let bin: Uint8Array | undefined;
  if (binary) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let o = 12;
    while (o + 8 <= bytes.byteLength) {
      const len = dv.getUint32(o, true), type = dv.getUint32(o + 4, true);
      const chunk = bytes.subarray(o + 8, o + 8 + len);
      if (type === 0x4e4f534a) json = JSON.parse(td.decode(chunk));
      else if (type === 0x004e4942) bin = chunk;
      o += 8 + len;
    }
  } else json = JSON.parse(td.decode(bytes));
  const notes: string[] = [];
  for (const ext of json.extensionsRequired ?? []) if (/draco|meshopt/i.test(ext)) throw new Error(`compressed glTF (${ext}) is not supported: export the model without mesh compression`);
  const buffers: Uint8Array[] = (json.buffers ?? []).map((b: any, i: number) => {
    if (b.uri?.startsWith('data:')) return b64(b.uri.slice(b.uri.indexOf(',') + 1));
    if (!b.uri && i === 0 && bin) return bin;
    throw new Error('the glTF references external .bin files: use a GLB (single file) instead');
  });
  const accessor = (i: number): { data: number[]; n: number } => {
    const a = json.accessors[i];
    const nc = NCOMP[a.type] ?? 1;
    const [size, get, max] = COMP[a.componentType];
    const out: number[] = new Array(a.count * nc).fill(0);
    if (a.bufferView !== undefined) {
      const bv = json.bufferViews[a.bufferView];
      const buf = buffers[bv.buffer];
      const dv = new DataView(buf.buffer, buf.byteOffset + (bv.byteOffset ?? 0) + (a.byteOffset ?? 0));
      const stride = bv.byteStride || size * nc;
      for (let e = 0; e < a.count; e++) for (let c = 0; c < nc; c++) {
        const v = get(dv, e * stride + c * size);
        out[e * nc + c] = a.normalized ? Math.max(v / max, -1) : v;
      }
    }
    if (a.sparse) notes.push('sparse accessors are ignored');
    return { data: out, n: nc };
  };
  const parts: U3DPart[] = [];
  const visit = (ni: number, parent: number[]) => {
    const node = json.nodes[ni];
    const local = node.matrix ?? quatMat(node.translation, node.rotation, node.scale);
    const m = mul4(parent, local);
    if (node.mesh !== undefined) {
      const mesh = json.meshes[node.mesh];
      for (const prim of mesh.primitives ?? []) {
        const mode = prim.mode ?? 4;
        if (mode < 4) continue;
        const p = accessor(prim.attributes.POSITION);
        const count = p.data.length / 3;
        let ind = prim.indices !== undefined ? accessor(prim.indices).data : Array.from({ length: count }, (_, i) => i);
        if (mode === 5) { const t: number[] = []; for (let i = 0; i + 2 < ind.length; i++) i % 2 ? t.push(ind[i + 1], ind[i], ind[i + 2]) : t.push(ind[i], ind[i + 1], ind[i + 2]); ind = t; }
        if (mode === 6) { const t: number[] = []; for (let i = 1; i + 1 < ind.length; i++) t.push(ind[0], ind[i], ind[i + 1]); ind = t; }
        const pos = new Float32Array(count * 3);
        for (let i = 0; i < count; i++) {
          const x = p.data[i * 3], y = p.data[i * 3 + 1], z = p.data[i * 3 + 2];
          pos[i * 3] = m[0] * x + m[4] * y + m[8] * z + m[12];
          pos[i * 3 + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
          pos[i * 3 + 2] = m[2] * x + m[6] * y + m[10] * z + m[14];
        }
        let normals: Float32Array | undefined;
        if (prim.attributes.NORMAL !== undefined) {
          const nn = accessor(prim.attributes.NORMAL).data;
          normals = new Float32Array(count * 3);
          for (let i = 0; i < count; i++) {
            const x = nn[i * 3], y = nn[i * 3 + 1], z = nn[i * 3 + 2];
            let a = m[0] * x + m[4] * y + m[8] * z, b = m[1] * x + m[5] * y + m[9] * z, c = m[2] * x + m[6] * y + m[10] * z;
            const l = Math.hypot(a, b, c) || 1; a /= l; b /= l; c /= l;
            normals.set([a, b, c], i * 3);
          }
        }
        let colors: Float32Array | undefined;
        if (prim.attributes.COLOR_0 !== undefined) {
          const cc = accessor(prim.attributes.COLOR_0);
          colors = new Float32Array(count * 4);
          for (let i = 0; i < count; i++) for (let k = 0; k < 4; k++) colors[i * 4 + k] = k < cc.n ? cc.data[i * cc.n + k] : 1;
        }
        const mat = prim.material !== undefined ? json.materials?.[prim.material] : undefined;
        const f = mat?.pbrMetallicRoughness?.baseColorFactor ?? [0.8, 0.8, 0.8, 1];
        if (mat?.pbrMetallicRoughness?.baseColorTexture) notes.push('textures are not carried into U3D (base colours are)');
        parts.push({ name: mesh.name ?? node.name ?? `mesh${node.mesh}`, positions: pos, indices: Uint32Array.from(ind), normals, colors, color: [f[0], f[1], f[2], f[3] ?? 1] });
      }
    }
    for (const c of node.children ?? []) visit(c, m);
  };
  const scene = json.scenes?.[json.scene ?? 0];
  const roots: number[] = scene?.nodes ?? (json.nodes ?? []).map((_: unknown, i: number) => i);
  const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  for (const r of roots) visit(r, I);
  return { parts, notes: [...new Set(notes)] };
}

/** Triangle parts of a model file. */
export function meshFromModel(bytes: Uint8Array, format: MeshFormat, o: { hidden?: boolean } = {}): Mesh {
  switch (format) {
    case 'stl': return stl(bytes);
    case 'obj': return obj(bytes);
    case 'ply': return ply(bytes);
    case 'gltf': return gltf(bytes, false);
    case 'glb': return gltf(bytes, true);
    case 'u3d': { const s = readU3D(bytes, o); return { parts: s.parts, notes: s.notes }; }
  }
}

/* ------------------------------------------------------------------ camera */

export interface Bounds { center: [number, number, number]; radius: number; min: number[]; max: number[] }

export function bounds(parts: U3DPart[]): Bounds {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const p of parts) {
    const m = p.matrix;
    for (const i of p.indices) {
      let x = p.positions[i * 3], y = p.positions[i * 3 + 1], z = p.positions[i * 3 + 2];
      if (m) { const a = m[0] * x + m[4] * y + m[8] * z + m[12], b = m[1] * x + m[5] * y + m[9] * z + m[13], c = m[2] * x + m[6] * y + m[10] * z + m[14]; x = a; y = b; z = c; }
      if (x < min[0]) min[0] = x; if (y < min[1]) min[1] = y; if (z < min[2]) min[2] = z;
      if (x > max[0]) max[0] = x; if (y > max[1]) max[1] = y; if (z > max[2]) max[2] = z;
    }
  }
  if (min[0] === Infinity) return { center: [0, 0, 0], radius: 1, min: [0, 0, 0], max: [0, 0, 0] };
  const center: [number, number, number] = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  return { center, radius: Math.max(Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2, 1e-6), min, max };
}

export interface Camera3D { yaw: number; pitch: number; zoom: number }
export const FOV = 30;

/** Camera position/axes for the UstaPDF viewer convention (Y up, yaw around Y, pitch above the horizon). */
export function cameraFrame(b: Bounds, c: Camera3D) {
  const dist = (b.radius / Math.sin((FOV * Math.PI) / 360)) * 1.08 / (c.zoom || 1);
  const yaw = (c.yaw * Math.PI) / 180, pitch = (c.pitch * Math.PI) / 180;
  const off = [dist * Math.cos(pitch) * Math.sin(yaw), dist * Math.sin(pitch), dist * Math.cos(pitch) * Math.cos(yaw)];
  const pos = [b.center[0] + off[0], b.center[1] + off[1], b.center[2] + off[2]];
  const fwd = [-off[0] / dist, -off[1] / dist, -off[2] / dist];
  // right = fwd × up(0,1,0); screen-down = fwd × right
  let right = [-fwd[2], 0, fwd[0]];
  const rl = Math.hypot(right[0], right[2]);
  right = rl < 1e-9 ? [1, 0, 0] : [right[0] / rl, 0, right[2] / rl];
  const down = [fwd[1] * right[2] - fwd[2] * right[1], fwd[2] * right[0] - fwd[0] * right[2], fwd[0] * right[1] - fwd[1] * right[0]];
  return { pos, fwd, right, down, dist };
}

/** PDF 3D view camera-to-world matrix (12 numbers: left, up, view direction, position). */
export function c2w(b: Bounds, c: Camera3D): number[] {
  const f = cameraFrame(b, c);
  return [...f.right.map((v) => -v), ...f.down.map((v) => -v), ...f.fwd, ...f.pos].map((v) => Math.round(v * 1e6) / 1e6 || 0);
}

/* ------------------------------------------------------------------ software poster */

/** Flat-shaded z-buffer render of the parts (PNG), with the same camera as the viewer. */
export function renderPoster(parts: U3DPart[], width: number, height: number, cam: Camera3D, background: [number, number, number] = [0.957, 0.965, 0.98]): Uint8Array {
  const W = Math.max(8, Math.round(width)), H = Math.max(8, Math.round(height));
  const b = bounds(parts);
  const f = cameraFrame(b, cam);
  const fl = 1 / Math.tan((FOV * Math.PI) / 360); // focal length for the vertical FOV
  const px = new Uint8Array(W * H * 4);
  const z = new Float32Array(W * H).fill(Infinity);
  for (let i = 0; i < W * H; i++) { px[i * 4] = background[0] * 255; px[i * 4 + 1] = background[1] * 255; px[i * 4 + 2] = background[2] * 255; px[i * 4 + 3] = 255; }
  const light = [f.fwd[0] * -0.55 + f.right[0] * -0.35 - f.down[0] * 0.75, f.fwd[1] * -0.55 + f.right[1] * -0.35 - f.down[1] * 0.75, f.fwd[2] * -0.55 + f.right[2] * -0.35 - f.down[2] * 0.75];
  const ll = Math.hypot(light[0], light[1], light[2]);
  light[0] /= ll; light[1] /= ll; light[2] /= ll;
  const project = (x: number, y: number, zz: number) => {
    const d = [x - f.pos[0], y - f.pos[1], zz - f.pos[2]];
    const cz = d[0] * f.fwd[0] + d[1] * f.fwd[1] + d[2] * f.fwd[2];
    const cx = d[0] * f.right[0] + d[1] * f.right[1] + d[2] * f.right[2];
    const cy = d[0] * f.down[0] + d[1] * f.down[1] + d[2] * f.down[2];
    return [W / 2 + (cx / cz) * fl * (H / 2), H / 2 + (cy / cz) * fl * (H / 2), cz];
  };
  for (const p of parts) {
    const base = p.color ?? [0.56, 0.66, 0.84, 1];
    const m = p.matrix;
    const vert = (i: number) => {
      let x = p.positions[i * 3], y = p.positions[i * 3 + 1], zz = p.positions[i * 3 + 2];
      if (m) { const a = m[0] * x + m[4] * y + m[8] * zz + m[12], bb = m[1] * x + m[5] * y + m[9] * zz + m[13], c = m[2] * x + m[6] * y + m[10] * zz + m[14]; x = a; y = bb; zz = c; }
      return [x, y, zz];
    };
    for (let t = 0; t + 2 < p.indices.length; t += 3) {
      const A = vert(p.indices[t]), Bv = vert(p.indices[t + 1]), Cv = vert(p.indices[t + 2]);
      const u = [Bv[0] - A[0], Bv[1] - A[1], Bv[2] - A[2]], v = [Cv[0] - A[0], Cv[1] - A[1], Cv[2] - A[2]];
      let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      const nl = Math.hypot(n[0], n[1], n[2]);
      if (nl < 1e-12) continue;
      n = [n[0] / nl, n[1] / nl, n[2] / nl];
      // two-sided lighting
      if (n[0] * f.fwd[0] + n[1] * f.fwd[1] + n[2] * f.fwd[2] > 0) n = [-n[0], -n[1], -n[2]];
      const lam = Math.max(0, n[0] * light[0] + n[1] * light[1] + n[2] * light[2]);
      const head = Math.max(0, -(n[0] * f.fwd[0] + n[1] * f.fwd[1] + n[2] * f.fwd[2]));
      const shade = 0.28 + 0.5 * lam + 0.3 * head;
      const col = p.colors ? [p.colors[p.indices[t] * 4], p.colors[p.indices[t] * 4 + 1], p.colors[p.indices[t] * 4 + 2]] : [base[0], base[1], base[2]];
      const rgb = [Math.min(255, col[0] * shade * 255), Math.min(255, col[1] * shade * 255), Math.min(255, col[2] * shade * 255)];
      const a = project(A[0], A[1], A[2]), b2 = project(Bv[0], Bv[1], Bv[2]), c = project(Cv[0], Cv[1], Cv[2]);
      if (a[2] <= 0 || b2[2] <= 0 || c[2] <= 0) continue;
      const minX = Math.max(0, Math.floor(Math.min(a[0], b2[0], c[0]))), maxX = Math.min(W - 1, Math.ceil(Math.max(a[0], b2[0], c[0])));
      const minY = Math.max(0, Math.floor(Math.min(a[1], b2[1], c[1]))), maxY = Math.min(H - 1, Math.ceil(Math.max(a[1], b2[1], c[1])));
      const area = (b2[0] - a[0]) * (c[1] - a[1]) - (b2[1] - a[1]) * (c[0] - a[0]);
      if (Math.abs(area) < 1e-9) continue;
      for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) {
        const sx = x + 0.5, sy = y + 0.5;
        const w0 = ((b2[0] - sx) * (c[1] - sy) - (b2[1] - sy) * (c[0] - sx)) / area;
        const w1 = ((c[0] - sx) * (a[1] - sy) - (c[1] - sy) * (a[0] - sx)) / area;
        const w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const depth = w0 * a[2] + w1 * b2[2] + w2 * c[2];
        const k = y * W + x;
        if (depth >= z[k]) continue;
        z[k] = depth;
        px[k * 4] = rgb[0]; px[k * 4 + 1] = rgb[1]; px[k * 4 + 2] = rgb[2];
      }
    }
  }
  return encodePng(W, H, px, 4);
}
