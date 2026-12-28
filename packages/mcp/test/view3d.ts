import { PDFDocument, PDFDict, PDFArray, PDFName, PDFHexString, PDFString } from '@cantoo/pdf-lib';
import { model3d as m3d } from '@ustapdf/core';

/** The saved views of a PDF 3D annotation made by another program: camera, which way is up, parts, and nonsense in their place. */
export async function view3dChecks(u3d: Uint8Array, own: Uint8Array, check: (ok: boolean, what: string) => void) {
  const make = async (views: any[], annot: Record<string, any>, stream: Record<string, any> = {}, shared = false) => {
    const doc = await PDFDocument.create(), c = doc.context;
    const refs = views.map((v) => c.register(c.obj(v)));
    const at = (v: any) => (v && typeof v === 'object' && 'view' in v ? refs[v.view] : v);
    let dd = c.register(c.flateStream(u3d, { Type: '3D', Subtype: 'U3D', VA: refs, ...stream }));
    if (shared) dd = c.register(c.obj({ Type: '3DRef', '3DD': dd }));
    const page = doc.addPage([500, 500]);
    page.node.addAnnot(c.register(c.obj({ Type: 'Annot', Subtype: '3D', Rect: [50, 50, 450, 250], '3DD': dd, ...Object.fromEntries(Object.entries(annot).map(([k, v]) => [k, at(v)])) })));
    return m3d.get3dModel(await doc.save(), 1);
  };
  const near = (a: number[] | undefined, b: number[], e = 1e-3) => !!a && a.every((v, i) => Math.abs(v - b[i]) < e);
  const X = (s: string) => PDFHexString.fromText(s);
  // a model that stands on Z, seen from the south at 45°, and from straight above
  const s = Math.SQRT1_2;
  const south = { Type: '3DView', XN: X('Güney'), IN: PDFString.of('south'), MS: 'M', C2W: [-1, 0, 0, 0, s, s, 0, s, -s, 10, -90, 110], CO: 100 * Math.SQRT2, P: { Subtype: 'P', FOV: 30, PS: 'Min' }, NR: true, NA: [{ Type: '3DNode', N: PDFString.of('A'), V: false }, { Type: '3DNode', N: PDFString.of('grup'), V: true, O: 0.5 }] };
  const above = { Type: '3DView', XN: X('Üst'), IN: PDFString.of('top'), MS: 'M', C2W: [-1, 0, 0, 0, 1, 0, 0, 0, -1, 10, 10, 210], CO: 200, P: { Subtype: 'O', OS: 2 }, BG: { Subtype: 'SC', CS: 'DeviceRGB', C: [1, 1, 1] } };

  const a = await make([above, south], { '3DV': 1 });
  const b = { center: [10, 10, 10] as [number, number, number], radius: 17.3 };
  check(a.info.views?.join() === 'Üst,Güney' && a.info.openView === 'Güney' && a.first === 1, '3D views: named, and the one the annotation opens with');
  const up = m3d.viewsUp(a.views);
  check(near(up, [0, 0, 1]), '3D views: the model stands on Z');
  const p = m3d.placeView(a.views[1], b, 400, 200, up)!;
  check(near(p.pos, [10, -90, 110]) && near(p.target, [10, 10, 10]) && near(p.up, [0, 0, 1]) && Math.abs(p.fov - 30) < 1e-6, '3D views: the camera stands where the view has it');
  check(Math.abs(m3d.placeView(a.views[1], b, 200, 400, up)!.fov - 2 * Math.atan(2 * Math.tan(Math.PI / 12)) * 180 / Math.PI) < 1e-6, '3D views: the field of view is measured on the shorter side');
  const t = m3d.placeView(a.views[0], b, 400, 200, up)!, far = Math.hypot(t.pos[0] - 10, t.pos[1] - 10, t.pos[2] - 10);
  check(Math.abs(2 * far * Math.tan((t.fov * Math.PI) / 360) - 100) < 0.1 && t.pos[1] < 10 && near(t.up, [0, 0, 1]), '3D views: from straight above, without perspective, the scale and the top of the picture are kept');
  const st = (n: string, g?: string[]) => JSON.stringify(m3d.partState(a.views[1], n, g));
  check(st('A', ['grup']) === '{"visible":false,"opacity":0.5}' && st('B', ['x', 'grup']) === '{"visible":true,"opacity":0.5}' && st('C') === '{}' && a.views[1].reset === true, '3D views: parts are shown and hidden, also by their group');

  const first = await Promise.all([
    make([above, south], {}), make([above, south], {}, { DV: 1 }), make([above, south], { '3DV': PDFString.of('south') }), make([above, south], { '3DV': PDFName.of('L') }),
    make([above, south], { '3DV': { view: 1 } }), make([above, south], { '3DV': PDFName.of('F') }, { DV: 1 }), make([above, south], { '3DV': 1 }, {}, true), make([above, south], { '3DV': 99 }, { DV: -4 }),
  ]);
  check(first.map((x) => x.first).join('') === '01111010', `3D views: every way to name the first view (${first.map((x) => x.first).join('')})`);

  const bad = await make([
    { MS: 'M', C2W: [1, 2, 3] }, { MS: 'M', C2W: Array(12).fill(0) }, { MS: 'M', C2W: Array(12).fill(PDFString.of('x')) }, { MS: 'M', C2W: [1, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0] },
    { P: 3, BG: [1], NA: 7, XN: 5 }, { MS: 'M', C2W: south.C2W, CO: -5, P: { FOV: 1e9 }, NA: [1, {}, { N: 3 }] },
  ], { '3DV': PDFName.of('X') });
  check(bad.views.length === 6 && bad.views.slice(0, 5).every((v) => !v.camera && !m3d.placeView(v, b, 1, 1)) && !!bad.views[5].camera && Object.values(m3d.placeView(bad.views[5], b, 400, 200)!).flat().every(Number.isFinite), '3D views: nonsense is left out, the rest is used');

  // what UstaPDF writes: left, up and the direction of view, so Acrobat does not show the model upside down
  const doc = await PDFDocument.load(own);
  const view = (doc.getPage(0).node.lookup(PDFName.of('Annots'), PDFArray).lookup(0, PDFDict)).lookup(PDFName.of('3DV'), PDFDict);
  const m = view.lookup(PDFName.of('C2W'), PDFArray).asArray().map((n: any) => n.asNumber());
  check(m[4] > 0.5 && near([m[1] * m[5] - m[2] * m[4], m[2] * m[3] - m[0] * m[5], m[0] * m[4] - m[1] * m[3]], [m[6], m[7], m[8]]), '3D model: written the right way up for Acrobat');
}
