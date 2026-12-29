/* Interactive 3D model view (three.js) for models embedded in PDFs: STL, OBJ, glTF/GLB, PLY and U3D (PDF 3D). */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js';
import { model3d as m3d, meshio } from '@ustapdf/core';
import { download } from './host';
import { lang, t } from './i18n';
import { h, toast } from './ui';

export interface Camera { yaw: number; pitch: number; zoom: number }

const ab = (b: Uint8Array) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

export async function loadModel(bytes: Uint8Array, name: string): Promise<THREE.Object3D> {
  const fmt = m3d.modelFormat(name, bytes);
  const material = () => new THREE.MeshStandardMaterial({ color: 0x8fa9d6, metalness: 0.1, roughness: 0.55, side: THREE.DoubleSide, flatShading: false });
  switch (fmt) {
    case 'stl': {
      const g = new STLLoader().parse(ab(bytes));
      g.computeVertexNormals();
      const mat = material();
      if ((g as any).hasColors) { mat.vertexColors = true; mat.color.set(0xffffff); }
      return new THREE.Mesh(g, mat);
    }
    case 'ply': {
      const g = new PLYLoader().parse(ab(bytes));
      if (!g.index && g.getAttribute('position').count && !g.getAttribute('normal')) g.computeVertexNormals();
      const mat = material();
      if (g.getAttribute('color')) { mat.vertexColors = true; mat.color.set(0xffffff); }
      return g.index || g.getAttribute('normal') ? new THREE.Mesh(g, mat) : new THREE.Points(g, new THREE.PointsMaterial({ size: 0.01, vertexColors: !!g.getAttribute('color') }));
    }
    case 'obj': {
      const obj = new OBJLoader().parse(new TextDecoder().decode(bytes));
      obj.traverse((o: any) => { if (o.isMesh && (!o.material || o.material.type === 'MeshPhongMaterial')) o.material = material(); });
      return obj;
    }
    case 'gltf':
    case 'glb': {
      const data = fmt === 'gltf' ? new TextDecoder().decode(bytes) : ab(bytes);
      const gltf = await new GLTFLoader().parseAsync(data, '');
      return gltf.scene;
    }
    case 'u3d': {
      const { parts, notes } = meshio.meshFromModel(bytes, 'u3d', { hidden: true });
      if (notes.length) console.info('U3D:', notes.join('; '));
      const group = new THREE.Group();
      for (const p of parts) {
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(p.positions, 3));
        g.setIndex(new THREE.BufferAttribute(p.indices, 1));
        if (p.colors) g.setAttribute('color', new THREE.BufferAttribute(p.colors, 4));
        g.computeVertexNormals();
        const c = p.color ?? [0.56, 0.66, 0.84, 1];
        const mat = new THREE.MeshStandardMaterial({ color: new THREE.Color(c[0], c[1], c[2]), metalness: 0.1, roughness: 0.55, side: THREE.DoubleSide, vertexColors: !!p.colors, transparent: (c[3] ?? 1) < 1, opacity: c[3] ?? 1 });
        const mesh = new THREE.Mesh(g, mat);
        mesh.name = p.name;
        mesh.visible = !p.hidden;
        mesh.userData = { groups: p.groups ?? [], hidden: !!p.hidden, opacity: c[3] ?? 1 };
        if (p.matrix) mesh.applyMatrix4(new THREE.Matrix4().fromArray(p.matrix));
        group.add(mesh);
      }
      return group;
    }
    default:
      throw new Error(lang === 'tr'
        ? `${fmt.toUpperCase()} (bir CAD 3B biçimi) bu editörde henüz görüntülenemiyor. Modeli dışa aktarıp bir CAD görüntüleyicisiyle açabilirsiniz.`
        : `${fmt.toUpperCase()} (a CAD 3D format) cannot be shown in this editor yet. Export the model to open it in a CAD viewer.`);
  }
}

type V3 = [number, number, number];
const Y: V3 = [0, 1, 0], Z: V3 = [0, 0, 1];

/** The model at the origin on a floor grid; `up` is the axis it stands on. */
function makeScene(obj: THREE.Object3D) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xf4f6fa);
  const sky = new THREE.HemisphereLight(0xffffff, 0x8899aa, 1.6);
  scene.add(sky);
  const key = new THREE.DirectionalLight(0xffffff, 1.8);
  key.position.set(1, 1.4, 1.2);
  scene.add(key);
  const fill = new THREE.DirectionalLight(0xffffff, 0.6);
  fill.position.set(-1.2, -0.4, -1);
  scene.add(fill);
  // centre the model at the origin
  const box = new THREE.Box3().setFromObject(obj);
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const radius = Math.max(size.length() / 2, 1e-6);
  obj.position.sub(center);
  const pivot = new THREE.Group();
  pivot.add(obj);
  scene.add(pivot);
  const grid = new THREE.GridHelper(radius * 4, 20, 0xb8c2d3, 0xdde3ec);
  scene.add(grid);
  const stand = (up: V3) => {
    const u = new THREE.Vector3(...up);
    grid.quaternion.setFromUnitVectors(new THREE.Vector3(...Y), u);
    grid.position.copy(u).multiplyScalar(-(Math.abs(u.x) * size.x + Math.abs(u.y) * size.y + Math.abs(u.z) * size.z) / 2);
    // the light comes from above, whichever way that is
    for (const [l, x, y, z] of [[key, 1, 1.4, 1.2], [fill, -1.2, -0.4, -1], [sky, 0, 1, 0]] as [THREE.Light, number, number, number][]) l.position.set(x, y, z).applyQuaternion(grid.quaternion);
  };
  stand(Y);
  return { scene, radius, grid, stand, center: center.toArray() as V3 };
}

function placeCamera(cam: THREE.PerspectiveCamera, radius: number, c: Camera, up: V3 = Y) {
  const dist = (radius / Math.sin((cam.fov * Math.PI) / 360)) * 1.08 / (c.zoom || 1);
  const yaw = (c.yaw * Math.PI) / 180, pitch = (c.pitch * Math.PI) / 180;
  cam.position.set(dist * Math.cos(pitch) * Math.sin(yaw), dist * Math.sin(pitch), dist * Math.cos(pitch) * Math.cos(yaw));
  cam.up.set(...up);
  cam.position.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(...Y), cam.up));
  cam.near = radius / 100;
  cam.far = dist + radius * 20;
  cam.lookAt(0, 0, 0);
  cam.updateProjectionMatrix();
}

const DEFAULT_CAM: Camera = { yaw: 35, pitch: 25, zoom: 1 };

export function open3dViewer(container: HTMLElement, bytes: Uint8Array, name: string, o: { camera?: Camera; /** views saved in the PDF, the one to open with, and the size of the frame in points */ views?: m3d.ModelView[]; first?: number; frame?: { width: number; height: number }; onClose?: () => void; onPoster?: (png: Uint8Array, camera: Camera) => Promise<void> } = {}) {
  const status = h('div', { style: { position: 'absolute', inset: '0', display: 'grid', placeItems: 'center', color: '#667', fontSize: '13px', padding: '10px', textAlign: 'center' } }, '…');
  container.append(status);
  let disposed = false;
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.domElement.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
  const cam = new THREE.PerspectiveCamera(40, 1, 0.01, 1000);
  // OrbitControls keeps the "up" it is made with: a new one is made when that changes
  let controls!: OrbitControls;
  const orbit = (target: V3) => {
    controls?.dispose();
    controls = new OrbitControls(cam, renderer.domElement);
    controls.enableDamping = true;
    controls.target.set(...target);
    controls.update();
  };
  orbit([0, 0, 0]);
  const views = o.views ?? [];
  let stand: (up: V3) => void = () => {};
  let center: V3 = [0, 0, 0];
  let current = o.first ?? 0;
  let up: V3 = m3d.viewsUp(views) ?? Y;
  let radius = 1;
  let scene: THREE.Scene | undefined;
  let wire = false;
  let model: THREE.Object3D | undefined;

  const resize = () => {
    const w = container.clientWidth || 300, hh = container.clientHeight || 200;
    renderer.setSize(w, hh, false);
    cam.aspect = w / hh;
    cam.updateProjectionMatrix();
  };

  /** The camera, background and parts of the chosen view; without one, the usual look from the corner. */
  const show = () => {
    const v = views[current];
    model?.traverse((x: any) => {
      if (!x.isMesh || !x.userData.groups) return;
      const s = m3d.partState(v, x.name, x.userData.groups);
      if (s.visible !== undefined) x.visible = s.visible;
      else if (v?.reset) x.visible = !x.userData.hidden;
      const opacity = s.opacity !== undefined ? Math.max(0, Math.min(1, s.opacity)) * x.userData.opacity : v?.reset ? x.userData.opacity : undefined;
      if (opacity !== undefined && opacity !== x.material.opacity) { x.material.opacity = opacity; x.material.transparent = opacity < 1; x.material.needsUpdate = true; }
    });
    if (scene) scene.background = v?.background ? new THREE.Color().setRGB(...v.background, THREE.SRGBColorSpace) : new THREE.Color(0xf4f6fa);
    stand(up);
    const w = container.clientWidth || 300, hh = container.clientHeight || 200;
    const p = v && m3d.placeView(v, { center, radius }, o.frame?.width ?? w, o.frame?.height ?? hh, up);
    if (!p) {
      cam.fov = 40;
      placeCamera(cam, radius, o.camera ?? DEFAULT_CAM, up);
      orbit([0, 0, 0]);
      return;
    }
    const target = p.target.map((x, i) => x - center[i]) as V3;
    cam.position.set(p.pos[0] - center[0], p.pos[1] - center[1], p.pos[2] - center[2]);
    cam.up.set(...p.up);
    cam.fov = p.fov;
    orbit(target);
  };
  const ro = new ResizeObserver(resize);
  ro.observe(container);

  const currentCamera = (): Camera => {
    const p = cam.position.clone().sub(controls.target);
    const dist = p.length();
    const base = (radius / Math.sin((cam.fov * Math.PI) / 360)) * 1.08;
    return {
      yaw: Math.round((Math.atan2(p.x, p.z) * 180) / Math.PI),
      pitch: Math.round((Math.asin(Math.max(-1, Math.min(1, p.y / dist))) * 180) / Math.PI),
      zoom: Math.round((base / dist) * 100) / 100,
    };
  };

  const close = () => {
    disposed = true;
    ro.disconnect();
    controls.dispose();
    if (scene) freeScene(scene, renderer);
    container.replaceChildren();
    o.onClose?.();
  };

  const bar = h('div', { class: 'bar' },
    views.length > 1 ? h('select', { title: lang === 'tr' ? 'Belgede kayıtlı görünümler' : 'Views saved in the document', onchange: (e: Event) => { current = Number((e.target as HTMLSelectElement).value); show(); } },
      ...views.map((v, i) => h('option', { value: String(i), selected: i === current }, v.name))) : null,
    h('button', { title: t.reset, onclick: show }, '⟲'),
    // nothing in the file says which way is up, and most CAD models stand on Z
    !o.onPoster && !views.some((v) => v.camera) ? h('button', { title: lang === 'tr' ? 'Yukarı ekseni değiştir (Y / Z)' : 'Change the up axis (Y / Z)', onclick: () => { up = up === Z ? Y : Z; show(); } }, '⇅') : null,
    h('button', {
      title: t.wireframe, onclick: () => {
        wire = !wire;
        model?.traverse((x: any) => { if (x.isMesh) (Array.isArray(x.material) ? x.material : [x.material]).forEach((m: any) => { m.wireframe = wire; }); });
      },
    }, '▦'),
    o.onPoster ? h('button', {
      title: lang === 'tr' ? 'Bu görünümü kapak resmi yap (diğer PDF okuyucular bunu gösterir)' : 'Use this view as the poster (shown by other PDF readers)',
      onclick: async () => {
        if (!scene) return;
        renderer.render(scene, cam);
        const blob: Blob = await new Promise((r) => renderer.domElement.toBlob((b) => r(b!), 'image/png'));
        await o.onPoster!(new Uint8Array(await blob.arrayBuffer()), currentCamera());
      },
    }, '📷') : null,
    h('button', { title: t.export, onclick: () => download(name, bytes) }, '⬇'),
    h('button', { title: t.close, onclick: close }, '✕'));
  container.append(bar);

  loadModel(bytes, name).then((obj) => {
    if (disposed) return;
    model = obj;
    const s = makeScene(obj);
    scene = s.scene;
    radius = s.radius;
    stand = s.stand;
    center = s.center;
    status.remove();
    container.prepend(renderer.domElement);
    resize();
    show();
    const loop = () => {
      if (disposed) return;
      controls.update();
      // the depth range follows the camera: a saved view may stand very far from the model or within it
      const dist = cam.position.length();
      cam.near = Math.max(dist - radius * 8, Math.min(dist, radius) / 200, 1e-9);
      cam.far = dist + radius * 20;
      cam.updateProjectionMatrix();
      renderer.render(scene!, cam);
      requestAnimationFrame(loop);
    };
    loop();
    const st = m3d.analyzeModel(bytes, name);
    if (st.triangles) bar.title = `${st.triangles.toLocaleString()} ${lang === 'tr' ? 'üçgen' : 'triangles'}`;
  }).catch((e) => {
    status.textContent = String(e?.message ?? e);
  });
  // keep page tools (drag, text selection) from reacting to orbiting
  container.addEventListener('pointerdown', (e) => e.stopPropagation());
  return { close };
}

/** A model's triangles and the drawing context (browsers give out only a few) are given back at once. */
function freeScene(scene: THREE.Scene, renderer: THREE.WebGLRenderer) {
  scene.traverse((o: any) => {
    o.geometry?.dispose();
    for (const m of [o.material ?? []].flat()) { m.map?.dispose(); m.dispose(); }
  });
  renderer.dispose();
  renderer.forceContextLoss();
}

/** Render a still image of a model (used as the PDF poster appearance). */
export async function renderPoster(bytes: Uint8Array, name: string, width: number, height: number, camera: Camera = DEFAULT_CAM): Promise<Uint8Array | null> {
  try {
    const obj = await loadModel(bytes, name);
    const { scene, radius, grid } = makeScene(obj);
    grid.visible = false;
    const w = Math.max(64, Math.min(1600, Math.round(width))), hh = Math.max(64, Math.min(1600, Math.round(height)));
    const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    renderer.setSize(w, hh, false);
    const cam = new THREE.PerspectiveCamera(40, w / hh, 0.01, 1000);
    placeCamera(cam, radius, camera);
    renderer.render(scene, cam);
    const blob: Blob = await new Promise((r) => renderer.domElement.toBlob((b) => r(b!), 'image/png'));
    freeScene(scene, renderer);
    return new Uint8Array(await blob.arrayBuffer());
  } catch (e) {
    toast(String((e as any)?.message ?? e), true);
    return null;
  }
}
