import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader, DRACO_GLTF_CONFIG } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { KTX2Loader } from 'three/examples/jsm/loaders/KTX2Loader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { MTLLoader } from 'three/examples/jsm/loaders/MTLLoader.js';
import { PLYLoader } from 'three/examples/jsm/loaders/PLYLoader.js';
import { ThreeMFLoader } from 'three/examples/jsm/loaders/3MFLoader.js';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { ColladaLoader } from 'three/examples/jsm/loaders/ColladaLoader.js';
import { USDLoader } from 'three/examples/jsm/loaders/USDLoader.js';
import { CHROME, COARSE, el, fetchBytes, fileName, icon, onTheme, passKeysToStage, setState, sourceUrl } from './shared.js';

// Print formats put Z up. The scene puts Y up.
const Z_UP = new Set(['stl', '3mf', 'ply']);
// The file format sets the unit. STL, OBJ and PLY carry no unit, so they show plain numbers.
const UNIT = { '3mf': 'mm', glb: 'm', gltf: 'm' };
const text = (bytes) => new TextDecoder().decode(bytes);

function plainMaterial(geometry) {
  const hasColor = Boolean(geometry.getAttribute('color'));
  return new THREE.MeshStandardMaterial({ color: hasColor ? 0xffffff : 0x8593a6, vertexColors: hasColor, metalness: 0, roughness: 0.62, envMapIntensity: hasColor ? 1 : 0.8, side: THREE.DoubleSide });
}

/** A part with no material has only its shape to show, so draw the edges as a CAD program does. */
function plainMesh(geometry) {
  const mesh = new THREE.Mesh(geometry, plainMaterial(geometry));
  const triangles = (geometry.index?.count || geometry.getAttribute('position').count) / 3;
  if (triangles < 200000 && !geometry.getAttribute('color')) {
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geometry, 32), new THREE.LineBasicMaterial({ color: 0x1b2533, transparent: true, opacity: 0.55 }));
    edges.raycast = () => {};
    mesh.add(edges);
  }
  return mesh;
}

const readers = {
  async glb(bytes, base, renderer) {
    const draco = new DRACOLoader().setDecoderPath(DRACO_GLTF_CONFIG);
    const ktx2 = new KTX2Loader().detectSupport(renderer);
    const loader = new GLTFLoader().setDRACOLoader(draco).setKTX2Loader(ktx2).setMeshoptDecoder(MeshoptDecoder);
    const gltf = await loader.parseAsync(bytes, base);
    return { object: gltf.scene, clips: gltf.animations };
  },
  async stl(bytes) {
    const geometry = new STLLoader().parse(bytes);
    return { object: plainMesh(geometry) };
  },
  async ply(bytes) {
    const geometry = new PLYLoader().parse(bytes);
    if (!geometry.index && !geometry.getAttribute('normal')) {
      const colored = Boolean(geometry.getAttribute('color'));
      geometry.computeBoundingSphere();
      return { object: new THREE.Points(geometry, new THREE.PointsMaterial({ size: geometry.boundingSphere.radius / 300, vertexColors: colored, color: colored ? 0xffffff : 0x6f86a8 })) };
    }
    if (!geometry.getAttribute('normal')) geometry.computeVertexNormals();
    return { object: plainMesh(geometry) };
  },
  async obj(bytes, base) {
    const source = text(bytes);
    const loader = new OBJLoader();
    const library = source.match(/^mtllib\s+(.+?)\s*$/m)?.[1];
    let missing = false;
    if (library) {
      const response = await fetch(new URL(encodeURI(library), base), { credentials: 'omit' });
      if (response.ok) {
        const materials = new MTLLoader().parse(await response.text(), base);
        materials.preload();
        loader.setMaterials(materials);
      } else missing = true;
    }
    const object = loader.parse(source);
    if (!library || missing) object.traverse((node) => { if (node.isMesh) node.material = plainMaterial(node.geometry); });
    return { object };
  },
  async '3mf'(bytes) { return { object: new ThreeMFLoader().parse(bytes) }; },
  async fbx(bytes, base) { const object = new FBXLoader().parse(bytes, base); return { object, clips: object.animations }; },
  async dae(bytes, base) { const result = new ColladaLoader().parse(text(bytes), base); return { object: result.scene, clips: result.scene.animations }; },
  async usdz(bytes) { const object = new USDLoader().parse(bytes); return { object, clips: object.animations }; }
};
readers.gltf = readers.glb;
readers.usda = readers.usdc = readers.usd = readers.usdz;

function measure(object) {
  const box = new THREE.Box3();
  let triangles = 0; let points = 0;
  object.updateWorldMatrix(true, true);
  object.traverse((node) => {
    if (!node.geometry) return;
    const count = node.geometry.index ? node.geometry.index.count : node.geometry.getAttribute('position')?.count || 0;
    const copies = node.isInstancedMesh ? node.count : 1;
    if (node.isPoints) points += count * copies; else if (node.isMesh) triangles += Math.floor(count / 3) * copies;
    if (node.isMesh) { node.castShadow = true; node.receiveShadow = true; }
  });
  box.setFromObject(object, true);
  return { box, triangles, points };
}

const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
function length(value) {
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : value >= 1 ? 2 : 3;
  return value.toLocaleString('en-US', { maximumFractionDigits: digits });
}
function sizeText(size, unit) {
  let scale = 1; let label = unit || '';
  if (unit === 'm' && Math.max(...size) < 1) { scale = 100; label = 'cm'; }
  return `${size.map((value) => length(value * scale)).join(' × ')}${label ? ` ${label}` : ''}`;
}

class Studio {
  constructor(canvas) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance', preserveDrawingBuffer: !CHROME });
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.scene = new THREE.Scene();
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();
    this.camera = new THREE.PerspectiveCamera(32, 1, 0.01, 1000);
    this.controls = new OrbitControls(this.camera, canvas);
    Object.assign(this.controls, { enableDamping: true, dampingFactor: 0.09, zoomToCursor: true, rotateSpeed: COARSE ? 0.8 : 1 });
    this.controls.addEventListener('change', () => this.draw());
    this.key = new THREE.DirectionalLight(0xffffff, 1.4);
    this.key.castShadow = true;
    this.key.shadow.mapSize.set(2048, 2048);
    this.key.shadow.radius = 6;
    this.floor = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.ShadowMaterial({ opacity: 0.22 }));
    this.floor.rotation.x = -Math.PI / 2;
    this.floor.receiveShadow = true;
    this.scene.add(this.key, this.key.target, this.floor);
    this.clock = new THREE.Timer();
    this.queued = false;
    this.spin = false;
    new ResizeObserver(() => this.resize()).observe(canvas.parentElement);
    this.resize();
  }

  resize() {
    const { clientWidth: width, clientHeight: height } = this.renderer.domElement.parentElement;
    if (!width || !height) return;
    this.renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 3));
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.draw();
  }

  background(scheme) {
    const color = getComputedStyle(document.documentElement).getPropertyValue('--sheet').trim();
    this.scene.background = new THREE.Color(color);
    this.floor.material.opacity = scheme === 'dark' ? 0.5 : 0.2;
    this.scene.environmentIntensity = scheme === 'dark' ? 0.85 : 1;
    this.draw();
  }

  // Frames are drawn only when something moves, so a still model costs no battery.
  draw() {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame((now) => {
      this.queued = false;
      this.clock.update(now);
      const delta = Math.min(this.clock.getDelta(), 0.1);
      const playing = this.mixer && this.playing;
      if (playing) { this.mixer.update(delta); this.onframe?.(); }
      this.controls.autoRotate = this.spin;
      const moved = this.controls.update(delta);
      this.renderer.render(this.scene, this.camera);
      if (playing || this.spin || moved) this.draw();
    });
  }

  show(object, facts, zUp) {
    this.root = new THREE.Group();
    if (zUp) this.root.rotation.x = -Math.PI / 2;
    this.root.add(object);
    this.scene.add(this.root);
    this.root.updateWorldMatrix(true, true);
    this.settle();
  }

  settle() {
    const box = new THREE.Box3().setFromObject(this.root, true);
    const center = box.getCenter(new THREE.Vector3());
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const radius = sphere.radius || 1;
    this.bounds = { box, center, radius };
    this.floor.position.set(center.x, box.min.y - radius * 0.002, center.z);
    this.floor.scale.setScalar(radius * 12);
    this.key.position.copy(center).add(new THREE.Vector3(0.7, 1.5, 0.9).multiplyScalar(radius * 2));
    this.key.target.position.copy(center);
    this.key.target.updateMatrixWorld();
    const light = this.key.shadow.camera;
    Object.assign(light, { left: -radius * 1.6, right: radius * 1.6, top: radius * 1.6, bottom: -radius * 1.6, near: radius * 0.1, far: radius * 8 });
    light.updateProjectionMatrix();
    this.key.shadow.normalBias = radius * 0.004;
    this.home();
  }

  home() {
    const { center, radius, box } = this.bounds;
    const toward = new THREE.Vector3(0.62, 0.42, 1).normalize();
    const right = new THREE.Vector3(0, 1, 0).cross(toward).normalize();
    const up = toward.clone().cross(right);
    const high = Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2) * 0.8;
    const wide = Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2) * this.camera.aspect * 0.88;
    // The nearest distance at which all eight corners of the box stay inside the picture.
    let distance = radius * 0.5;
    for (let corner = 0; corner < 8; corner += 1) {
      const at = new THREE.Vector3(corner & 1 ? box.max.x : box.min.x, corner & 2 ? box.max.y : box.min.y, corner & 4 ? box.max.z : box.min.z).sub(center);
      distance = Math.max(distance, at.dot(toward) + Math.max(Math.abs(at.dot(right)) / wide, Math.abs(at.dot(up)) / high));
    }
    this.camera.position.copy(center).addScaledVector(toward, distance);
    this.camera.near = distance / 200;
    this.camera.far = distance * 60;
    this.camera.updateProjectionMatrix();
    Object.assign(this.controls, { minDistance: radius * 0.05, maxDistance: distance * 8 });
    this.controls.target.copy(center);
    this.controls.update();
    this.draw();
  }

  wireframe(on) {
    this.root.traverse((node) => { for (const material of [].concat(node.material || [])) if ('wireframe' in material) material.wireframe = on; });
    this.draw();
  }

  grid(on) {
    if (on && !this.lines) {
      const { center, box, radius } = this.bounds;
      const step = 10 ** Math.floor(Math.log10(radius));
      const cells = Math.min(80, Math.ceil((radius * 4) / step / 2) * 2);
      const ink = new THREE.Color(getComputedStyle(document.documentElement).getPropertyValue('--soft').trim());
      this.lines = new THREE.GridHelper(cells * step, cells, ink, ink);
      Object.assign(this.lines.material, { transparent: true, opacity: 0.28, depthWrite: false });
      this.lines.position.set(center.x, box.min.y, center.z);
      this.scene.add(this.lines);
    }
    if (this.lines) this.lines.visible = on;
    this.draw();
  }
}

const ICONS = {
  home: ['M3.5 9.5 10 4l6.5 5.5', 'M5.5 8.5V16h9V8.5'],
  spin: ['M16 7.5A6.5 6.5 0 1 0 16.5 11', 'M16.5 3.8v4h-4'],
  mesh: ['M10 3 17 16.5H3z', 'M6.5 9.7h7L10 16.5z'],
  grid: ['M3.5 3.5h13v13h-13z', 'M3.5 10h13', 'M10 3.5v13'],
  up: ['M10 16.5V4', 'M5.8 8 10 3.8 14.2 8'],
  play: 'M6.5 4.5v11l9-5.5z',
  pause: ['M7 5v10', 'M13 5v10']
};

function button(label, art, press, pressed) {
  const node = el('button', { type: 'button', title: label, 'aria-label': label, onclick: () => press(node) }, icon(art));
  if (pressed != null) node.setAttribute('aria-pressed', String(pressed));
  return node;
}
const toggle = (node) => { const on = node.getAttribute('aria-pressed') !== 'true'; node.setAttribute('aria-pressed', String(on)); return on; };

function buildTools(studio, zUp) {
  document.body.append(el('div', { class: 'tools', role: 'toolbar', 'aria-label': 'Model view' },
    button('Reset view', ICONS.home, () => studio.home()),
    button('Turn slowly', ICONS.spin, (node) => { studio.spin = toggle(node); studio.draw(); }, false),
    el('span', { class: 'rule' }),
    button('Wireframe', ICONS.mesh, (node) => studio.wireframe(toggle(node)), false),
    button('Floor grid', ICONS.grid, (node) => studio.grid(toggle(node)), false),
    button('Z axis up', ICONS.up, (node) => {
      studio.root.rotation.x = toggle(node) ? -Math.PI / 2 : 0;
      if (studio.lines) { studio.scene.remove(studio.lines); studio.lines = null; }
      studio.settle();
    }, zUp)));
}

function buildClips(studio, object, clips) {
  studio.mixer = new THREE.AnimationMixer(object);
  let action; let clip;
  const range = el('input', { type: 'range', min: 0, max: 1, step: 'any', value: 0, 'aria-label': 'Animation position', oninput: () => { play(false); action.time = Number(range.value); studio.mixer.update(0); studio.draw(); } });
  const toggleButton = el('button', { type: 'button', onclick: () => play(!studio.playing) });
  function play(on) {
    studio.playing = on;
    toggleButton.replaceChildren(icon(on ? ICONS.pause : ICONS.play));
    toggleButton.setAttribute('aria-label', on ? 'Pause' : 'Play');
    studio.draw();
  }
  function choose(index) {
    studio.mixer.stopAllAction();
    clip = clips[index];
    action = studio.mixer.clipAction(clip);
    action.play();
    range.max = String(clip.duration);
  }
  studio.onframe = () => { range.value = String(action.time); };
  choose(0);
  const bar = el('div', { class: 'tools', id: 'clip', role: 'toolbar', 'aria-label': 'Animation' }, toggleButton, range);
  if (clips.length > 1) bar.append(el('select', { 'aria-label': 'Animation', onchange: (event) => { choose(event.target.selectedIndex); studio.draw(); } }, ...clips.map((entry, index) => el('option', {}, entry.name || `Clip ${index + 1}`))));
  if (CHROME) document.body.append(bar);
  play(CHROME && !matchMedia('(prefers-reduced-motion: reduce)').matches);
}

function buildFacts(size, unit, facts) {
  const rows = [['Size', sizeText(size, unit)]];
  if (facts.triangles) rows.push(['Triangles', number.format(facts.triangles)]);
  if (facts.points) rows.push(['Points', number.format(facts.points)]);
  document.body.append(el('dl', { id: 'facts' }, ...rows.flatMap(([name, value]) => [el('dt', {}, name), el('dd', {}, value)])));
}

async function start() {
  const url = sourceUrl();
  const name = fileName(url);
  document.title = name;
  const kind = name.split('.').pop().toLowerCase();
  const read = readers[kind];
  if (!read) throw new Error(`${kind.toUpperCase()} is not a 3D format that this viewer can read.`);
  const canvas = document.getElementById('view');
  let studio;
  try { studio = new Studio(canvas); } catch { throw new Error('This browser cannot start 3D graphics (WebGL). Download the file to open it in another program.'); }
  onTheme((scheme) => studio.background(scheme));
  passKeysToStage();
  const bytes = await fetchBytes(url);
  const { object, clips = [] } = await read(bytes, new URL('./', url).href, studio.renderer);
  const facts = measure(object);
  if (facts.box.isEmpty()) throw new Error('The file has no shapes to show.');
  const zUp = Z_UP.has(kind);
  studio.show(object, facts, zUp);
  if (clips?.length) buildClips(studio, object, clips);
  if (CHROME) {
    buildFacts(facts.box.getSize(new THREE.Vector3()).toArray(), UNIT[kind], facts);
    buildTools(studio, zUp);
  }
  canvas.addEventListener('keydown', (event) => {
    const turn = { ArrowLeft: [-0.12, 0], ArrowRight: [0.12, 0], ArrowUp: [0, -0.12], ArrowDown: [0, 0.12] }[event.key];
    if (!turn) return;
    event.preventDefault();
    const offset = studio.camera.position.clone().sub(studio.controls.target);
    const at = new THREE.Spherical().setFromVector3(offset);
    at.theta += turn[0]; at.phi += turn[1]; at.makeSafe();
    studio.camera.position.setFromSpherical(at).add(studio.controls.target);
    studio.controls.update();
  });
  // Two frames: one compiles the materials, the next one shows them with every texture.
  requestAnimationFrame(() => requestAnimationFrame(() => setState('ready')));
}

function explain(error) {
  const missing = /Failed to load buffer "([^"]+)"/.exec(error?.message || '')?.[1];
  if (missing) return `This model needs ${missing}, and the artifact does not have it. Publish the folder that holds both files.`;
  return error?.message || 'This model cannot be shown.';
}

start().catch((error) => { console.error(error); onTheme(); setState('error', explain(error)); });
