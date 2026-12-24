# Models

`.glb`, `.gltf` with its files beside it, `.fbx`, `.obj`, `.stl` and `.ply` can be shown and
imported. A `model` preview is the short way to look at files: paths one to a line, all of them side
by side and to scale, with sizes, triangle counts and animations reported back.

## Building one in code

Furniture, buildings, machines and simple creatures come out well from boxes, lathed and extruded
shapes. Name the parts: the names survive into the file, and code that loads it can find the lid.

```ts
// .blacksite/library/crate.ts
/** A slatted wooden crate, 1 m unless told otherwise, standing on y = 0. The lid is a part called "Lid", hinged at the back. */
import * as THREE from "three";

export function crate({ size = 1, slats = 5, color = "#a9743f" }: { size?: number; slats?: number; color?: string } = {}): THREE.Group {
  const whole = new THREE.Group();
  whole.name = "Crate";
  const wood = new THREE.MeshStandardMaterial({ name: "Wood", color, roughness: 0.85 });
  const frame = new THREE.MeshStandardMaterial({ name: "Frame", color: new THREE.Color(color).multiplyScalar(0.6), roughness: 0.9 });
  const add = (to: THREE.Object3D, material: THREE.Material, size3: [number, number, number], at: [number, number, number]): void => {
    const part = new THREE.Mesh(new THREE.BoxGeometry(...size3), material);
    part.position.set(...at);
    to.add(part);
  };

  const half = size / 2;
  const thick = size * 0.05;
  const each = (size - thick) / slats;
  for (let i = 0; i < slats; i++) {
    const y = thick / 2 + each * (i + 0.5);
    const tall = each * 0.9;
    add(whole, wood, [size, tall, thick], [0, y, half - thick / 2]);
    add(whole, wood, [size, tall, thick], [0, y, -half + thick / 2]);
    add(whole, wood, [thick, tall, size - thick * 2], [half - thick / 2, y, 0]);
    add(whole, wood, [thick, tall, size - thick * 2], [-half + thick / 2, y, 0]);
  }
  for (const x of [-1, 1]) for (const z of [-1, 1]) {
    add(whole, frame, [thick * 2, size, thick * 2], [x * (half - thick / 2), half, z * (half - thick / 2)]);
  }
  add(whole, frame, [size, thick, size], [0, thick / 2, 0]);

  // The group sits on the hinge, so turning it opens the lid.
  const lid = new THREE.Group();
  lid.name = "Lid";
  lid.position.set(0, size, -half);
  add(lid, wood, [size * 1.06, thick, size * 1.06], [0, thick / 2, half]);
  add(lid, frame, [size * 0.12, thick, size * 1.06], [0, thick * 1.5, half]);
  whole.add(lid);
  return whole;
}
```

## Several beside each other

```ts
import { showModels } from "blacksite/models";
import { crate } from "library/crate";

await showModels({
  "Pine, 5 slats": crate(),
  "Oak, 3 slats": crate({ slats: 3, color: "#7a5230" }),
  "Small tea chest": crate({ size: 0.6, slats: 7, color: "#b88a5a" }),
});
```

`ui_preview_export` with this preview and the path `assets/{name}.glb` saves one file for each, and
`assets/crate.glb` with `only: "Pine, 5 slats"` saves that one.

## Giving it an animation

An `AnimationClip` in the object's `animations` goes into the `.glb` with it. A track is named after
the part it moves.

```ts
import * as THREE from "three";
import { showModels } from "blacksite/models";
import { crate } from "library/crate";

const chest = crate();
const turn = (degrees: number): number[] => new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(degrees)).toArray();
chest.animations = [new THREE.AnimationClip("Open", -1, [
  new THREE.QuaternionKeyframeTrack("Lid.quaternion", [0, 0.9, 1.2, 3], [...turn(0), ...turn(-112), ...turn(-104), ...turn(-104)]),
])];
await showModels({ Crate: chest });
```

## In a scene

Import the files, load them together, then place them like anything else. `size` and `center` are
measured on loading, so a model in centimetres or with its origin in a corner can be put right
without opening it. `pose(t)` puts its animation at that moment.

```ts
import * as THREE from "three";
import { clone } from "three/addons/utils/SkeletonUtils.js";
import { loadModels } from "blacksite/models";
import { stage } from "blacksite/stage";
import crateFile from "./assets/crate.glb";
import { crate } from "library/crate";

const { chest, tea } = await loadModels({ chest: crateFile, tea: crate({ size: 0.6, slats: 7, color: "#b88a5a" }) });

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.shadowMap.enabled = true;
const scene = new THREE.Scene();
scene.background = new THREE.Color("#2b2723");
const lamp = new THREE.SpotLight("#ffd9a0", 90, 20, 0.7, 0.6);
lamp.position.set(2.5, 5, 3);
lamp.castShadow = true;
const floor = new THREE.Mesh(new THREE.PlaneGeometry(30, 30).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: "#5b5048", roughness: 1 }));
floor.receiveShadow = true;
scene.add(lamp, floor, new THREE.HemisphereLight("#8fa3c4", "#2a211a", 0.9));

/** Stand something on the floor, `height` metres tall, whatever units it was made in. */
const place = (object: THREE.Object3D, was: THREE.Vector3, height: number, x: number, z: number, turned: number): void => {
  const holder = new THREE.Group();
  holder.add(object);
  holder.scale.setScalar(height / was.y);
  holder.position.set(x, 0, z);
  holder.rotation.y = turned;
  holder.traverse((part) => { part.castShadow = part.receiveShadow = true; });
  scene.add(holder);
};
// A model can stand in one place at a time. `clone` makes another.
place(clone(chest.object), chest.size, 1, -1.5, -0.8, 0.5);
place(chest.object, chest.size, 1, 0, 0, -0.2);
place(tea.object, tea.size, 0.6, 1.2, 0.5, 0.3);

const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 50);
stage({
  duration: 3,
  view: renderer.domElement,
  resize({ width, height, pixelRatio }) { renderer.setPixelRatio(pixelRatio); renderer.setSize(width, height); camera.aspect = width / height; camera.updateProjectionMatrix(); },
  draw(t, { progress }) {
    chest.pose(Math.min(t, 2.9));
    camera.position.set(-2 + 2.5 * progress, 2, 4.4);
    camera.lookAt(-0.1, 0.7, 0);
    renderer.render(scene, camera);
  },
  facts: () => ({ chest: chest.size.toArray(), clips: chest.clips.map(({ name }) => name) }),
});
```

## What it cannot read

Files packed with Draco, Meshopt or KTX2 are named in the error with the command that unpacks them.
A `.blend`, `.max` or `.ma` file has to be exported from its own program first; if Blender is
installed, `blender --background scene.blend --python export.py` does it without opening a window.
