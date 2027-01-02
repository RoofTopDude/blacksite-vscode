/**
 * `blacksite/models`: several 3D models at once.
 *
 * `loadModels` reads any number of model files side by side and hands each back measured and ready
 * to place, whatever format it came in. `showModels` puts them next to each other, first each in
 * its own frame and then together at their true sizes, because a model that looks right alone is
 * regularly a hundred times too big beside the next one.
 *
 * Runs inside the sandboxed preview frame, bundled into the preview by src/preview-modules.ts.
 */
import * as THREE from "three";
import { GLTFExporter } from "three/examples/jsm/exporters/GLTFExporter.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { FBXLoader } from "three/examples/jsm/loaders/FBXLoader.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import { PLYLoader } from "three/examples/jsm/loaders/PLYLoader.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import { stage } from "blacksite/stage";

export { animate, rig, type Joint, type JointPose, type RigOptions } from "./rig";

export type ModelSource = string | ArrayBuffer | THREE.Object3D;

export interface Model {
  name: string;
  /** Add this to a scene. Clone it with `SkeletonUtils.clone` to place it more than once. */
  object: THREE.Object3D;
  clips: THREE.AnimationClip[];
  /** Its bounding box, in the file's own units. */
  size: THREE.Vector3;
  center: THREE.Vector3;
  /** Put its animation at this second. Without a name, plays the first clip; loops. */
  pose(time: number, clip?: string): void;
  /** Back to how it was before any animation. */
  rest(): void;
}

export interface ModelFacts {
  name: string;
  /** Width, height and depth in the file's own units; glTF says those are metres. */
  size: [number, number, number];
  triangles: number;
  meshes: number;
  materials: string[];
  textures: number;
  clips: Array<{ name: string; seconds: number }>;
  notes: string[];
}

declare global {
  interface Window { __previewModels?: { names: string[]; glb(index: number): Promise<string> } }
}

type Format = "glb" | "gltf" | "fbx" | "stl" | "ply" | "obj";

/** Data URLs carry no file name, so the format is read from the file itself. */
function formatOf(data: ArrayBuffer): Format {
  const head = new TextDecoder("latin1").decode(data.slice(0, 1_024));
  if (head.startsWith("glTF")) return "glb";
  if (head.startsWith("Kaydara FBX Binary") || /FBXHeaderExtension|^; FBX/m.test(head)) return "fbx";
  if (head.startsWith("ply")) return "ply";
  if (/^\s*\{/.test(head)) return "gltf";
  if (data.byteLength > 84 && data.byteLength === 84 + new DataView(data).getUint32(80, true) * 50) return "stl";
  if (/^\s*solid\b/.test(head)) return "stl";
  return "obj";
}

async function parse(data: ArrayBuffer): Promise<{ object: THREE.Object3D; clips: THREE.AnimationClip[] }> {
  const plain = (geometry: THREE.BufferGeometry): THREE.Object3D => {
    if (!geometry.getAttribute("normal")) geometry.computeVertexNormals();
    return new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: "#b8bcc4", roughness: 0.6, vertexColors: !!geometry.getAttribute("color") }));
  };
  switch (formatOf(data)) {
    case "glb":
    case "gltf": {
      const file = await new GLTFLoader().parseAsync(data, "");
      return { object: file.scene, clips: file.animations };
    }
    case "fbx": {
      const object = new FBXLoader().parse(data, "");
      return { object, clips: object.animations };
    }
    case "stl": return { object: plain(new STLLoader().parse(data)), clips: [] };
    case "ply": return { object: plain(new PLYLoader().parse(data)), clips: [] };
    case "obj": {
      const object = new OBJLoader().parse(new TextDecoder().decode(data));
      return { object, clips: [] };
    }
  }
}

async function loadModel(name: string, source: ModelSource): Promise<Model> {
  let object: THREE.Object3D;
  let clips: THREE.AnimationClip[] = [];
  if (typeof source === "string" || source instanceof ArrayBuffer) {
    try {
      const data = typeof source === "string" ? await (await fetch(source)).arrayBuffer() : source;
      ({ object, clips } = await parse(data));
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      const packed = /DRACO|Meshopt|KTX2/i.exec(why)?.[0];
      throw new Error(`The model "${name}" could not be read: ${packed ? `it is compressed with ${packed}, which previews cannot unpack. Save it uncompressed first, for example with \`npx @gltf-transform/cli copy in.glb out.glb\`` : why}`, { cause: error });
    }
  } else {
    object = source;
    clips = source.animations;
  }
  object.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(object, true);
  if (box.isEmpty()) throw new Error(`The model "${name}" has nothing to show in it.`);
  let mixer: THREE.AnimationMixer | undefined;
  let current: THREE.AnimationClip | undefined;
  return {
    name, object, clips,
    size: box.getSize(new THREE.Vector3()),
    center: box.getCenter(new THREE.Vector3()),
    pose(time, wanted) {
      const clip = wanted ? clips.find((candidate) => candidate.name === wanted) : clips[0];
      if (wanted && !clip) throw new Error(`"${name}" has no animation called "${wanted}". It has: ${clips.map((each) => each.name).join(", ") || "none"}.`);
      if (!clip) return;
      mixer ??= new THREE.AnimationMixer(object);
      if (current !== clip) { mixer.stopAllAction(); mixer.clipAction(clip).play(); current = clip; }
      mixer.setTime(clip.duration > 0 ? time % clip.duration : 0);
    },
    rest() {
      mixer?.stopAllAction();
      current = undefined;
    },
  };
}

const SWEEP = 8;
const HEAVY = 300_000;

/** The room a model needs while its animation plays: a lid that opens reaches further than it stood. */
function reachOf(model: Model, triangles: number): { size: THREE.Vector3; center: THREE.Vector3 } {
  const seconds = model.clips[0]?.duration ?? 0;
  if (!(seconds > 0) || triangles > HEAVY) return model;
  const all = new THREE.Box3();
  for (let i = 0; i < SWEEP; i++) {
    // Just short of the end: the end itself is the beginning again.
    model.pose((i / (SWEEP - 1)) * seconds * 0.999);
    model.object.updateMatrixWorld(true);
    all.expandByObject(model.object, true);
  }
  model.rest();
  return { size: all.getSize(new THREE.Vector3()), center: all.getCenter(new THREE.Vector3()) };
}

/** Load any number of models at once: `const { tree, rock } = await loadModels({ tree: treeFile, rock: rockFile })`. */
export async function loadModels<K extends string>(sources: Record<K, ModelSource>): Promise<Record<K, Model>> {
  const entries = Object.entries(sources) as Array<[K, ModelSource]>;
  const models = await Promise.all(entries.map(([name, source]) => loadModel(name, source)));
  return Object.fromEntries(models.map((model, index) => [entries[index]![0], model])) as Record<K, Model>;
}

const round = (value: number): number => Number(value.toPrecision(3));

/** What there is to know about a model without looking at it. */
export function modelFacts({ name, object, clips, size, center }: Model): ModelFacts {
  let triangles = 0;
  let meshes = 0;
  const materials = new Map<string, THREE.Material>();
  const textures = new Set<THREE.Texture>();
  object.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh) return;
    meshes++;
    const count = (mesh.geometry.index?.count ?? mesh.geometry.getAttribute("position")?.count ?? 0) / 3;
    triangles += count * ((mesh as THREE.InstancedMesh).isInstancedMesh ? (mesh as THREE.InstancedMesh).count : 1);
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      materials.set(material.uuid, material);
      for (const value of Object.values(material)) if ((value as THREE.Texture | null)?.isTexture) textures.add(value as THREE.Texture);
    }
  });
  const longest = Math.max(size.x, size.y, size.z);
  const notes: string[] = [];
  if (new THREE.Vector3(center.x, 0, center.z).length() > longest) notes.push(`Its origin is ${round(new THREE.Vector3(center.x, 0, center.z).length())} units from its middle, so placing or turning it moves it around that point.`);
  if (triangles > 500_000) notes.push(`${Math.round(triangles / 1_000)}k triangles is heavy for a web page.`);
  return {
    name,
    size: [round(size.x), round(size.y), round(size.z)],
    triangles: Math.round(triangles),
    meshes,
    materials: [...materials.values()].map((material) => material.name || material.type).slice(0, 12),
    textures: textures.size,
    clips: clips.map((clip) => ({ name: clip.name, seconds: round(clip.duration) })).slice(0, 20),
    notes,
  };
}

/** three's exporter draws normal maps onto a canvas, which it cannot do with one held as numbers, as
 *  every surface made in code is. Lends each such material a picture of it, and gives back the undoing. */
function drawnNormals(object: THREE.Object3D): () => void {
  const lent = new Map<THREE.MeshStandardMaterial, THREE.Texture>();
  const pictures = new Map<THREE.Texture, THREE.Texture>();
  object.traverse((one) => {
    const { material } = one as THREE.Mesh;
    for (const each of (Array.isArray(material) ? material : material ? [material] : []) as THREE.MeshStandardMaterial[]) {
      const { normalMap } = each;
      const { data, width, height } = (normalMap?.image ?? {}) as Partial<ImageData>;
      if (!normalMap || !data || !width || !height || lent.has(each)) continue;
      let picture = pictures.get(normalMap);
      if (!picture) {
        const canvas = Object.assign(document.createElement("canvas"), { width, height });
        canvas.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(data), width, height), 0, 0);
        picture = normalMap.clone();
        picture.source = new THREE.Source(canvas);
        pictures.set(normalMap, picture);
      }
      lent.set(each, normalMap);
      each.normalMap = picture;
    }
  });
  return () => { for (const [material, normalMap] of lent) material.normalMap = normalMap; };
}

/** One model as a `.glb`, in base64. */
async function glb({ object, clips }: Model): Promise<string> {
  const undo = drawnNormals(object);
  const file = await new GLTFExporter().parseAsync(object, { binary: true, animations: clips }).finally(undo) as ArrayBuffer;
  const bytes = new Uint8Array(file);
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

export interface ShowOptions {
  /** Seconds for one full turn. Default 10. */
  turn?: number;
  background?: string;
}

/** Show models beside each other, turning. Accepts files and objects built in code alike. */
export async function showModels(sources: Record<string, ModelSource>, options: ShowOptions = {}): Promise<Record<string, Model>> {
  const loaded = await loadModels(sources);
  await window.__previewSurfaces?.();
  const models = Object.values(loaded);
  if (!models.length) throw new Error("showModels() was given no models.");
  const facts = models.map(modelFacts);
  const sizes = models.map(({ size }) => Math.max(size.x, size.y, size.z));
  const typical = [...sizes].sort((a, b) => a - b)[sizes.length >> 1]!;
  sizes.forEach((size, index) => {
    if (models.length > 1 && (size > typical * 20 || size < typical / 20)) {
      facts[index]!.notes.push(`It is ${size > typical ? `${Math.round(size / typical)} times larger` : `${Math.round(typical / size)} times smaller`} than the others, which usually means it was made in different units.`);
    }
  });
  const origins = new Map(models.map((model) => [model, model.object.position.clone()]));
  window.__previewModels = {
    names: models.map(({ name }) => name),
    // Saved as it was made, not as it happened to be standing here.
    glb: (index) => {
      const model = models[index]!;
      model.rest();
      model.object.position.copy(origins.get(model)!);
      return glb(model);
    },
  };
  const reach = models.map((model, index) => reachOf(model, facts[index]!.triangles));

  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.setScissorTest(true);
  const environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;
  const paper = new THREE.Color(options.background ?? "#23252a");
  const camera = new THREE.PerspectiveCamera(32, 1, 0.01, 1_000);

  const makeScene = (reach: number): THREE.Scene => {
    const scene = new THREE.Scene();
    scene.background = paper;
    scene.environment = environment;
    scene.environmentIntensity = 0.7;
    const sun = new THREE.DirectionalLight("#fff4e6", 2.2);
    sun.position.set(reach * 0.8, reach * 1.6, reach);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2_048, 2_048);
    sun.shadow.camera.left = sun.shadow.camera.bottom = -reach;
    sun.shadow.camera.right = sun.shadow.camera.top = reach;
    sun.shadow.camera.near = reach * 0.01;
    sun.shadow.camera.far = reach * 5;
    sun.shadow.normalBias = reach * 0.004;
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(reach * 40, reach * 40), new THREE.ShadowMaterial({ opacity: 0.35 }));
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    scene.add(sun, floor);
    return scene;
  };
  models.forEach(({ object }) => object.traverse((node) => { node.castShadow = true; node.receiveShadow = true; }));

  // Each model hangs in two scenes, one at a time: a node can only have one parent.
  const alone = reach.map(({ size }) => {
    const holder = new THREE.Group();
    const scene = makeScene(size.length());
    scene.add(holder);
    return { scene, holder };
  });
  const gap = Math.max(...sizes) * 0.25;
  const across = reach.reduce((sum, { size }) => sum + Math.hypot(size.x, size.z), 0) + gap * (models.length - 1);
  const tallest = Math.max(...reach.map(({ size }) => size.y));
  const together = makeScene(Math.max(across, tallest));
  let x = -across / 2;
  const places = reach.map(({ size }) => {
    const wide = Math.hypot(size.x, size.z);
    const holder = new THREE.Group();
    holder.position.x = x + wide / 2;
    x += wide + gap;
    together.add(holder);
    return holder;
  });
  const hang = (index: number, holder: THREE.Group, angle: number): void => {
    const model = models[index]!;
    const { size, center } = reach[index]!;
    if (model.object.parent !== holder) holder.add(model.object);
    // Turned about its middle and stood on the floor, wherever its own origin is.
    const shift = new THREE.Vector3(-center.x, size.y / 2 - center.y, -center.z);
    holder.rotation.y = angle;
    model.object.position.copy(origins.get(model)!).add(shift);
  };

  const view = document.createElement("div");
  view.style.cssText = "position:relative;width:100%;height:100%;cursor:grab;touch-action:none";
  renderer.domElement.style.cssText = "display:block";
  view.appendChild(renderer.domElement);
  const labels = models.map((_, index) => {
    const label = document.createElement("div");
    label.style.cssText = "position:absolute;padding:5px 8px;font:12px/1.35 var(--bs-font,system-ui,sans-serif);color:#e8e8ea;pointer-events:none;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-sizing:border-box";
    const { name, size, triangles } = facts[index]!;
    const detail = document.createElement("span");
    detail.style.color = "#a3a6ad";
    detail.textContent = `  ${size.join(" × ")} · ${triangles.toLocaleString("en-US")} tris`;
    label.append(name, detail);
    view.appendChild(label);
    return label;
  });

  const columns = models.length <= 3 ? models.length : Math.ceil(Math.sqrt(models.length * 1.4));
  const rows = Math.ceil(models.length / columns);
  const turn = options.turn ?? 10;
  const compared = models.length > 1;
  let width = 1;
  let height = 1;
  let dragged = 0;
  view.addEventListener("pointerdown", (event) => view.setPointerCapture(event.pointerId));
  view.addEventListener("pointermove", (event) => { if (event.buttons) dragged += event.movementX * 0.01; });

  /** Back the camera off until `size` fits the frame, from a little above. */
  const frame = (size: THREE.Vector3, aspect: number): void => {
    const half = THREE.MathUtils.degToRad(camera.fov / 2);
    const wide = Math.hypot(size.x, size.z);
    const distance = Math.max(size.y / 2 / Math.tan(half), wide / 2 / (Math.tan(half) * aspect)) * 1.25 + wide / 2;
    camera.aspect = aspect;
    camera.near = distance / 200;
    camera.far = distance * 40;
    camera.position.set(0, size.y / 2 + distance * 0.28, distance * 0.96);
    camera.lookAt(0, size.y / 2, 0);
    camera.updateProjectionMatrix();
  };
  const cell = (left: number, top: number, w: number, h: number, scene: THREE.Scene): void => {
    renderer.setViewport(left, height - top - h, w, h);
    renderer.setScissor(left, height - top - h, w, h);
    renderer.render(scene, camera);
  };

  stage({
    duration: compared ? turn * 1.6 : turn,
    aspect: compared ? Math.min(2.4, Math.max(1.2, (columns / rows) * 1.05)) : 4 / 3,
    shots: compared ? [{ name: "Each on its own", at: 0 }, { name: "To scale", at: turn }] : [],
    view,
    resize(size) {
      ({ width, height } = size);
      renderer.setPixelRatio(size.pixelRatio);
      renderer.setSize(width, height);
    },
    draw(time, { shot }) {
      const angle = (time / turn) * Math.PI * 2 + 0.6 + dragged;
      models.forEach((model) => model.pose(time));
      if (shot === "To scale") {
        models.forEach((_, index) => hang(index, places[index]!, angle));
        frame(new THREE.Vector3(across, tallest, 0), width / height);
        cell(0, 0, width, height, together);
        // Names go under their models, and shuffle along where those are too close to read.
        let clear = 0;
        labels.forEach((label, index) => {
          (label.lastElementChild as HTMLElement).hidden = true;
          label.style.cssText += `;width:auto;max-width:${width / models.length}px;transform:none`;
          const at = places[index]!.position.clone().project(camera);
          const room = labels.slice(index).reduce((sum, { offsetWidth }) => sum + offsetWidth, 0);
          const left = Math.max(clear, Math.min(width - room, ((at.x + 1) / 2) * width - label.offsetWidth / 2));
          label.style.cssText += `;left:${left}px;top:${Math.min(height - 28, ((1 - at.y) / 2) * height + 4)}px`;
          clear = left + label.offsetWidth;
        });
        return;
      }
      models.forEach((_, index) => {
        const { scene, holder } = alone[index]!;
        hang(index, holder, angle);
        const w = width / columns;
        const h = height / rows;
        const left = (index % columns) * w;
        const top = Math.floor(index / columns) * h;
        frame(reach[index]!.size, w / h);
        cell(left, top, w, h, scene);
        labels[index]!.style.cssText += `;left:${left}px;top:${top}px;width:${w}px;max-width:none;transform:none`;
        (labels[index]!.lastElementChild as HTMLElement).hidden = false;
      });
    },
    facts: () => ({ models: facts }),
  });
  return loaded;
}
