/**
 * U3D (ECMA-363, 4th edition) writer and reader.
 *
 * Writer: triangle meshes (positions, normals, optional vertex colours) with a material per part,
 * stored as a full-resolution CLOD base mesh — the form Adobe Acrobat/Reader shows in a 3D annotation.
 * Reader: header, modifier chains, group/model nodes (transforms), shading modifiers, lit texture shaders,
 * materials, CLOD mesh declarations with base mesh and progressive (resolution update) continuations.
 */
import { BitReader, BitWriter, rangeContext } from './u3dbits.js';

/* ------------------------------------------------------------------ block types */
const B = {
  header: 0x00443355,
  fileRef: 0xffffff12,
  chain: 0xffffff14,
  priority: 0xffffff15,
  groupNode: 0xffffff21,
  modelNode: 0xffffff22,
  lightNode: 0xffffff23,
  viewNode: 0xffffff24,
  clodDecl: 0xffffff31,
  pointSet: 0xffffff36,
  lineSet: 0xffffff37,
  clodBase: 0xffffff3b,
  clodProgressive: 0xffffff3c,
  shading: 0xffffff45,
  light: 0xffffff51,
  view: 0xffffff52,
  litShader: 0xffffff53,
  material: 0xffffff54,
} as const;

/** dynamic (adaptive) compression contexts: any distinct values work, they only name histograms */
export const C = {
  shading: 1, diffuseCount: 2, diffuseColorSign: 3, colorDiffR: 4, colorDiffG: 5, colorDiffB: 6, colorDiffA: 7,
  specularCount: 8, specularColorSign: 9, texCoordCount: 10, texCoordSign: 11, texCDiffU: 12, texCDiffV: 13, texCDiffS: 14, texCDiffT: 15,
  faceCnt: 16, faceOrnt: 17, thrdPosType: 18, local3rdPos: 19, stayMove: 20 /* 20..24 */, diffuseKeepChange: 25, diffuseChangeType: 26,
  diffuseChangeIndexNew: 27, diffuseChangeIndexLocal: 28, diffuseChangeIndexGlobal: 29, specularKeepChange: 30, specularChangeType: 31,
  specularChangeIndexNew: 32, specularChangeIndexLocal: 33, specularChangeIndexGlobal: 34, tcKeepChange: 35, tcChangeType: 36,
  tcChangeIndexNew: 37, tcChangeIndexLocal: 38, tcChangeIndexGlobal: 39, colorDup: 40, colorIndexType: 41, colorIndexLocal: 42,
  colorIndexGlobal: 43, texCDup: 44, texCIndexType: 45, textureIndexLocal: 46, textureIndexGlobal: 47, posDiffSign: 48, posDiffX: 49,
  posDiffY: 50, posDiffZ: 51, normlCnt: 52, diffNormalSign: 53, diffNormalX: 54, diffNormalY: 55, diffNormalZ: 56, normlIdx: 57, zero: 58,
} as const;

/* ------------------------------------------------------------------ public types */
export interface U3DPart {
  name: string;
  /** xyz triples */
  positions: Float32Array;
  /** triangle corner indices into positions */
  indices: Uint32Array;
  /** optional xyz per position (smooth) — otherwise per-face normals are written */
  normals?: Float32Array;
  /** optional rgba per position (0..1) */
  colors?: Float32Array;
  /** material colour rgba (0..1) */
  color?: [number, number, number, number?];
  /** column-major 4×4 transform (default identity) */
  matrix?: number[];
  /** names of the groups the part is in, nearest first */
  groups?: string[];
  /** the file itself does not show this part (a PDF view may) */
  hidden?: boolean;
}

export interface U3DScene {
  parts: U3DPart[];
  /** informative: what the file contained and what could not be read */
  notes: string[];
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/* ------------------------------------------------------------------ writer */

function block(type: number, data: Uint8Array): Uint8Array {
  const pad = (4 - (data.length % 4)) % 4;
  const out = new Uint8Array(12 + data.length + pad);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, type, true);
  dv.setUint32(4, data.length, true);
  dv.setUint32(8, 0, true);
  out.set(data, 12);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const n = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function chain(name: string, type: 0 | 1 | 2, blocks: Uint8Array[]): Uint8Array {
  const w = new BitWriter();
  w.str(name);
  w.u32(type);
  w.u32(0); // no bounds
  const head = w.finish();
  const pad = (4 - (head.length % 4)) % 4;
  const count = new Uint8Array(4);
  new DataView(count.buffer).setUint32(0, blocks.length, true);
  return block(B.chain, concat([head, new Uint8Array(pad), count, ...blocks]));
}

function writeParents(w: BitWriter, matrix: number[] = IDENTITY) {
  w.u32(1);
  w.str(''); // the world
  for (let i = 0; i < 16; i++) w.f32(matrix[i] ?? IDENTITY[i]);
}

interface PreparedMesh {
  positions: Float32Array;
  normals: Float32Array;
  colors?: Float32Array;
  faces: Uint32Array; // per corner: position index
  faceNormals: Uint32Array; // per corner: normal index
}

/** Merge duplicate positions (STL repeats them per triangle) and choose normals. */
function prepare(p: U3DPart): PreparedMesh {
  const src = p.positions;
  const n = src.length / 3;
  const remap = new Uint32Array(n);
  const keyMap = new Map<string, number>();
  const pos: number[] = [];
  const col: number[] = [];
  const srcNormals: number[] = [];
  for (let i = 0; i < n; i++) {
    const k = `${src[i * 3]},${src[i * 3 + 1]},${src[i * 3 + 2]}${p.colors ? `|${p.colors[i * 4]},${p.colors[i * 4 + 1]},${p.colors[i * 4 + 2]}` : ''}${p.normals ? `|${p.normals[i * 3]},${p.normals[i * 3 + 1]},${p.normals[i * 3 + 2]}` : ''}`;
    let j = keyMap.get(k);
    if (j === undefined) {
      j = pos.length / 3;
      keyMap.set(k, j);
      pos.push(src[i * 3], src[i * 3 + 1], src[i * 3 + 2]);
      if (p.colors) col.push(p.colors[i * 4], p.colors[i * 4 + 1], p.colors[i * 4 + 2], p.colors[i * 4 + 3] ?? 1);
      if (p.normals) srcNormals.push(p.normals[i * 3], p.normals[i * 3 + 1], p.normals[i * 3 + 2]);
    }
    remap[i] = j;
  }
  const faces = new Uint32Array(p.indices.length);
  for (let i = 0; i < faces.length; i++) faces[i] = remap[p.indices[i]];
  const faceNormals = new Uint32Array(faces.length);
  let normals: Float32Array;
  if (p.normals) {
    normals = Float32Array.from(srcNormals);
    faceNormals.set(faces);
  } else {
    // one normal per face; the CLOD generator merges normals closer than the crease parameter
    normals = new Float32Array((faces.length / 3) * 3);
    for (let f = 0; f < faces.length / 3; f++) {
      const a = faces[f * 3] * 3, b = faces[f * 3 + 1] * 3, c = faces[f * 3 + 2] * 3;
      const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
      const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nz) || 1;
      nx /= l; ny /= l; nz /= l;
      normals.set([nx, ny, nz], f * 3);
      faceNormals[f * 3] = faceNormals[f * 3 + 1] = faceNormals[f * 3 + 2] = f;
    }
  }
  return { positions: Float32Array.from(pos), normals, colors: p.colors ? Float32Array.from(col) : undefined, faces, faceNormals };
}

/** Write a U3D file (ECMA-363) holding the given parts. Units: as given (mm recommended). */
export function writeU3D(parts: U3DPart[], o: { unitsInMeters?: number } = {}): Uint8Array {
  if (!parts.length) throw new Error('nothing to write');
  const decl: Uint8Array[] = [];
  const cont: Uint8Array[] = [];
  parts.forEach((part, i) => {
    const base = `${part.name || 'Part'}`.replace(/[^\w .-]/g, '_').slice(0, 60) + (parts.length > 1 ? `_${i + 1}` : '');
    const node = base, mesh = `${base}-mesh`, shader = `${base}-shader`, material = `${base}-material`;
    const m = prepare(part);
    const faceCount = m.faces.length / 3;
    const posCount = m.positions.length / 3;
    const normCount = m.normals.length / 3;
    const colCount = m.colors ? m.colors.length / 4 : 0;

    // node chain: model node + shading modifier
    let w = new BitWriter();
    w.str(node);
    writeParents(w, part.matrix);
    w.str(mesh);
    w.u32(3); // front and back visible
    const modelNode = block(B.modelNode, w.finish());
    w = new BitWriter();
    w.str(node);
    w.u32(1); // chain index
    w.u32(1); // applies to meshes
    w.u32(1); // one shader list
    w.u32(1); // one shader
    w.str(shader);
    decl.push(chain(node, 0, [modelNode, block(B.shading, w.finish())]));

    // model resource chain: CLOD mesh declaration
    w = new BitWriter();
    w.str(mesh);
    w.u32(0); // chain index
    w.u32(0); // mesh attributes: normals present
    w.u32(faceCount);
    w.u32(posCount);
    w.u32(normCount);
    w.u32(colCount);
    w.u32(0); // specular colours
    w.u32(0); // texture coordinates
    w.u32(1); // shading count
    w.u32(colCount ? 1 : 0); // shading attributes: per-vertex diffuse colours
    w.u32(0); // texture layers
    w.u32(0); // original shading id
    w.u32(posCount); // minimum resolution = whole mesh (no progressive updates)
    w.u32(posCount); // final maximum resolution
    w.u32(1000); w.u32(1000); w.u32(1000); // quality factors (informative)
    w.f32(0.001); w.f32(0.001); w.f32(0.001); w.f32(0.001); w.f32(0.001); // inverse quantization (unused without updates)
    w.f32(0.9); // normal crease: merge normals within ~25°
    w.f32(-0.5); // normal update (as the reference encoder)
    w.f32(0.985); // normal tolerance
    w.u32(0); // bones
    decl.push(chain(mesh, 1, [block(B.clodDecl, w.finish())]));

    // shader + material
    const rgba = part.color ?? [0.75, 0.75, 0.78, 1];
    w = new BitWriter();
    w.str(shader);
    w.u32(colCount ? 1 | 4 : 1); // lighting enabled (+ use vertex colour)
    w.f32(0); // alpha test reference
    w.u32(0x617); // alpha test ALWAYS
    w.u32(0x606); // alpha blend
    w.u32(1); // render pass 0
    w.u32(0); // no texture channels
    w.u32(0); // no alpha texture channels
    w.str(material);
    decl.push(block(B.litShader, w.finish()));
    w = new BitWriter();
    w.str(material);
    w.u32(0x3f);
    const [r, g, b] = rgba;
    for (const v of [r * 0.25, g * 0.25, b * 0.25]) w.f32(v); // ambient
    for (const v of [r, g, b]) w.f32(v); // diffuse
    for (const v of [0.2, 0.2, 0.2]) w.f32(v); // specular
    for (const v of [0, 0, 0]) w.f32(v); // emissive
    w.f32(0.1); // reflectivity
    w.f32(rgba[3] ?? 1); // opacity
    decl.push(block(B.material, w.finish()));

    // base mesh continuation = the whole mesh
    w = new BitWriter();
    w.str(mesh);
    w.u32(0);
    w.u32(faceCount); w.u32(posCount); w.u32(normCount); w.u32(colCount); w.u32(0); w.u32(0);
    for (const v of m.positions) w.f32(v);
    for (const v of m.normals) w.f32(v);
    if (m.colors) for (const v of m.colors) w.f32(v);
    const rPos = rangeContext(posCount), rNorm = rangeContext(normCount), rCol = rangeContext(colCount);
    for (let f = 0; f < faceCount; f++) {
      w.cu32(C.shading, 0);
      for (let k = 0; k < 3; k++) {
        w.cu32(rPos, m.faces[f * 3 + k]);
        w.cu32(rNorm, m.faceNormals[f * 3 + k]);
        if (colCount) w.cu32(rCol, m.faces[f * 3 + k]);
      }
    }
    cont.push(block(B.clodBase, w.finish()));
  });

  const units = o.unitsInMeters;
  const headerSize = 12 + (units ? 32 : 24);
  const declSize = headerSize + decl.reduce((s, d) => s + d.length, 0);
  const fileSize = declSize + cont.reduce((s, d) => s + d.length, 0);
  const w = new BitWriter();
  w.i16(0); // major version (as written by the reference encoder)
  w.i16(0); // minor version
  w.u32(units ? 8 : 0); // profile: base (+ defined units)
  w.u32(declSize);
  w.u64(fileSize);
  w.u32(106); // UTF-8
  if (units) w.f64(units);
  return concat([block(B.header, w.finish()), ...decl, ...cont]);
}

/* ------------------------------------------------------------------ reader */

interface RawBlock { type: number; data: Uint8Array; meta: Uint8Array }

function* blocks(bytes: Uint8Array, start = 0, end = bytes.length, max = Infinity): Generator<RawBlock> {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let p = start;
  let n = 0;
  while (p + 12 <= end && n++ < max) {
    const type = dv.getUint32(p, true);
    const ds = dv.getUint32(p + 4, true);
    const ms = dv.getUint32(p + 8, true);
    const d0 = p + 12;
    const m0 = d0 + ds + ((4 - (ds % 4)) % 4);
    if (m0 > end || m0 + ms > end) throw new Error(`truncated U3D block at ${p}`);
    yield { type, data: bytes.subarray(d0, d0 + ds), meta: bytes.subarray(m0, m0 + ms) };
    p = m0 + ms + ((4 - (ms % 4)) % 4);
  }
}

interface ParentLink { name: string; matrix: number[] }
interface NodeInfo { name: string; kind: 'group' | 'model' | 'light' | 'view'; parents: ParentLink[]; resource?: string; visibility?: number; shaders?: string[][] }
interface ShadingDesc { attrs: number; layers: number; dims: number[] }
export interface ClodMesh {
  name: string;
  attrs: number;
  faceCount: number; posCount: number; normCount: number; diffCount: number; specCount: number; texCount: number;
  shading: ShadingDesc[];
  minRes: number; maxRes: number;
  iq: { pos: number; norm: number; tex: number; diff: number; spec: number };
  positions: number[]; normals: number[]; diffuse: number[]; specular: number[]; tex: number[];
  /** faces: shading id + per corner position/normal/diffuse/specular index */
  faces: { shading: number; pos: number[]; norm: number[]; diff: number[]; spec: number[]; tex: number[][] }[];
  complete: boolean;
}

function readParents(r: BitReader): ParentLink[] {
  const n = r.u32();
  const out: ParentLink[] = [];
  for (let i = 0; i < n; i++) {
    const name = r.str();
    const matrix: number[] = [];
    for (let k = 0; k < 16; k++) matrix.push(r.f32());
    out.push({ name, matrix });
  }
  return out;
}

function mul(a: number[], b: number[]): number[] {
  // column-major 4×4: (a·b)[c*4+r] = Σ a[k*4+r]·b[c*4+k]
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = s;
  }
  return o;
}

/** Read a U3D file into world-space triangle parts. */
export function readU3D(bytes: Uint8Array, o: { hidden?: boolean } = {}): U3DScene {
  const notes: string[] = [];
  const nodes = new Map<string, NodeInfo>();
  const meshes = new Map<string, ClodMesh>();
  const shaders = new Map<string, string>(); // shader -> material
  const materials = new Map<string, [number, number, number, number]>();

  const it = blocks(bytes);
  const first = it.next();
  if (first.done || first.value.type !== B.header) throw new Error('not a U3D file');
  const hr = new BitReader(first.value.data);
  hr.i16(); hr.i16();
  const profile = hr.u32();
  if (profile & 4) notes.push('no-compression profile');

  const handle = (b: RawBlock, chainName?: string) => {
    switch (b.type) {
      case B.chain: {
        const r = new BitReader(b.data);
        const name = r.str();
        r.u32(); // type
        const attrs = r.u32();
        if (attrs & 1) for (let i = 0; i < 4; i++) r.f32();
        if (attrs & 2) for (let i = 0; i < 6; i++) r.f32();
        // the header fields are uncompressed: count the bytes they used
        let off = 2 + new TextEncoder().encode(name).length + 8 + (attrs & 1 ? 16 : 0) + (attrs & 2 ? 24 : 0);
        off += (4 - (off % 4)) % 4;
        const count = new DataView(b.data.buffer, b.data.byteOffset + off, 4).getUint32(0, true);
        const abs = b.data.byteOffset - bytes.byteOffset + off + 4;
        for (const inner of blocks(bytes, abs, b.data.byteOffset - bytes.byteOffset + b.data.length, count)) handle(inner, name);
        break;
      }
      case B.groupNode: case B.modelNode: case B.lightNode: case B.viewNode: {
        const r = new BitReader(b.data);
        const name = r.str();
        const parents = readParents(r);
        const kind = b.type === B.groupNode ? 'group' : b.type === B.modelNode ? 'model' : b.type === B.lightNode ? 'light' : 'view';
        const n: NodeInfo = { name, kind, parents };
        if (kind !== 'group') n.resource = r.str();
        if (kind === 'model') n.visibility = r.u32();
        nodes.set(name, { ...nodes.get(name), ...n });
        break;
      }
      case B.shading: {
        const r = new BitReader(b.data);
        const name = r.str();
        r.u32(); // chain index
        r.u32(); // attributes
        const lists: string[][] = [];
        const nl = r.u32();
        for (let i = 0; i < nl; i++) {
          const ns = r.u32();
          const l: string[] = [];
          for (let k = 0; k < ns; k++) l.push(r.str());
          lists.push(l);
        }
        const target = chainName ?? name;
        const node = nodes.get(target);
        if (node) node.shaders = lists;
        else nodes.set(target, { name: target, kind: 'model', parents: [], shaders: lists });
        break;
      }
      case B.litShader: {
        const r = new BitReader(b.data);
        const name = r.str();
        r.u32(); r.f32(); r.u32(); r.u32(); r.u32(); r.u32(); r.u32();
        shaders.set(name, r.str());
        break;
      }
      case B.material: {
        const r = new BitReader(b.data);
        const name = r.str();
        const attrs = r.u32();
        for (let i = 0; i < 3; i++) r.f32();
        const d = [r.f32(), r.f32(), r.f32()];
        for (let i = 0; i < 6; i++) r.f32();
        r.f32();
        const opacity = r.f32();
        materials.set(name, [d[0], d[1], d[2], attrs & 0x20 ? opacity : 1]);
        break;
      }
      case B.clodDecl: {
        const r = new BitReader(b.data);
        const name = r.str();
        r.u32();
        const m: ClodMesh = {
          name, attrs: r.u32(), faceCount: r.u32(), posCount: r.u32(), normCount: r.u32(), diffCount: r.u32(), specCount: r.u32(), texCount: r.u32(),
          shading: [], minRes: 0, maxRes: 0, iq: { pos: 0, norm: 0, tex: 0, diff: 0, spec: 0 },
          positions: [], normals: [], diffuse: [], specular: [], tex: [], faces: [], complete: false,
        };
        const ns = r.u32();
        for (let i = 0; i < ns; i++) {
          const attrs = r.u32();
          const layers = r.u32();
          const dims: number[] = [];
          for (let k = 0; k < layers; k++) dims.push(r.u32());
          r.u32();
          m.shading.push({ attrs, layers, dims });
        }
        m.minRes = r.u32();
        m.maxRes = r.u32();
        r.u32(); r.u32(); r.u32();
        m.iq = { pos: r.f32(), norm: r.f32(), tex: r.f32(), diff: r.f32(), spec: r.f32() };
        meshes.set(name, m);
        if (m.minRes === m.maxRes) m.complete = true;
        break;
      }
      case B.clodBase: {
        const r = new BitReader(b.data);
        const m = meshes.get(r.str());
        if (!m) break;
        r.u32();
        const fc = r.u32(), pc = r.u32(), nc = r.u32(), dc = r.u32(), sc = r.u32(), tc = r.u32();
        for (let i = 0; i < pc * 3; i++) m.positions.push(r.f32());
        for (let i = 0; i < nc * 3; i++) m.normals.push(r.f32());
        for (let i = 0; i < dc * 4; i++) m.diffuse.push(r.f32());
        for (let i = 0; i < sc * 4; i++) m.specular.push(r.f32());
        for (let i = 0; i < tc * 4; i++) m.tex.push(r.f32());
        const noNormals = (m.attrs & 1) !== 0;
        for (let f = 0; f < fc; f++) {
          const shading = r.cu32(C.shading);
          const sd = m.shading[shading] ?? { attrs: 0, layers: 0, dims: [] };
          const face = { shading, pos: [] as number[], norm: [] as number[], diff: [] as number[], spec: [] as number[], tex: [] as number[][] };
          for (let k = 0; k < 3; k++) {
            face.pos.push(r.cu32(rangeContext(pc)));
            if (!noNormals) face.norm.push(r.cu32(rangeContext(nc)));
            if (sd.attrs & 1) face.diff.push(r.cu32(rangeContext(dc)));
            if (sd.attrs & 2) face.spec.push(r.cu32(rangeContext(sc)));
            const t: number[] = [];
            for (let l = 0; l < sd.layers; l++) t.push(r.cu32(rangeContext(tc)));
            face.tex.push(t);
          }
          m.faces.push(face);
        }
        break;
      }
      case B.clodProgressive: {
        const r = new BitReader(b.data);
        const m = meshes.get(r.str());
        if (!m) break;
        r.u32();
        try {
          readResolutionUpdates(r, m);
        } catch (e: any) {
          notes.push(`${m.name}: progressive detail could not be fully decoded (${e?.message ?? e}); the decoded part is shown`);
        }
        break;
      }
      case B.lineSet: case B.pointSet:
        notes.push('line and point sets are not displayed');
        break;
    }
  };
  for (const b of it) handle(b);

  // world transforms
  const world = (name: string, depth = 0): number[] => {
    const n = nodes.get(name);
    if (!n || !n.parents.length || depth > 64) return IDENTITY;
    const p = n.parents[0];
    return mul(p.name ? world(p.name, depth + 1) : IDENTITY, p.matrix);
  };

  const groupsOf = (name: string): string[] => {
    const out: string[] = [];
    for (let p = nodes.get(name)?.parents[0]?.name; p && out.length < 64 && !out.includes(p); p = nodes.get(p)?.parents[0]?.name) out.push(p);
    return out;
  };

  const parts: U3DPart[] = [];
  for (const n of nodes.values()) {
    if (n.kind !== 'model' || !n.resource || (n.visibility === 0 && !o.hidden)) continue;
    const m = meshes.get(n.resource);
    if (!m || !m.faces.length) continue;
    const mat = world(n.name);
    const shaderLists = n.shaders ?? [];
    // one part per shading id (material)
    const byShading = new Map<number, typeof m.faces>();
    for (const f of m.faces) {
      if (!byShading.has(f.shading)) byShading.set(f.shading, []);
      byShading.get(f.shading)!.push(f);
    }
    for (const [sid, faces] of byShading) {
      const shader = shaderLists[sid]?.[0] ?? shaderLists[0]?.[0];
      const color = (shader && materials.get(shaders.get(shader) ?? '')) || [0.75, 0.75, 0.78, 1];
      const positions = new Float32Array(faces.length * 9);
      const colors = faces[0].diff.length && m.diffuse.length ? new Float32Array(faces.length * 12) : undefined;
      faces.forEach((f, i) => {
        for (let k = 0; k < 3; k++) {
          const pi = f.pos[k] * 3;
          const x = m.positions[pi] ?? 0, y = m.positions[pi + 1] ?? 0, z = m.positions[pi + 2] ?? 0;
          positions[i * 9 + k * 3] = mat[0] * x + mat[4] * y + mat[8] * z + mat[12];
          positions[i * 9 + k * 3 + 1] = mat[1] * x + mat[5] * y + mat[9] * z + mat[13];
          positions[i * 9 + k * 3 + 2] = mat[2] * x + mat[6] * y + mat[10] * z + mat[14];
          if (colors) for (let c = 0; c < 4; c++) colors[i * 12 + k * 4 + c] = m.diffuse[(f.diff[k] ?? 0) * 4 + c] ?? 1;
        }
      });
      const indices = new Uint32Array(faces.length * 3).map((_, i) => i);
      parts.push({ name: n.name, positions, indices, colors, color: [color[0], color[1], color[2], color[3]], groups: groupsOf(n.name), ...(n.visibility === 0 ? { hidden: true } : {}) });
    }
  }
  for (const m of meshes.values()) if (!m.complete && m.faces.length < m.faceCount) notes.push(`${m.name}: ${m.faces.length}/${m.faceCount} faces decoded`);
  return { parts, notes };
}

/* ------------------------------------------------------------------ progressive mesh (resolution updates) */

/** Decode CLOD resolution updates (ECMA-363 9.6.1.3). Implemented in ./u3dclod.ts. */
let readResolutionUpdates: (r: BitReader, m: ClodMesh) => void = () => { throw new Error('resolution updates are not supported'); };
export function setResolutionUpdateReader(fn: typeof readResolutionUpdates) { readResolutionUpdates = fn; }
