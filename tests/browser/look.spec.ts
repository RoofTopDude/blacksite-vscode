import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChromiumRunner } from "../../src/chromium-runner.js";
import { exportPreview } from "../../src/preview-export.js";
import { buildSandboxPreview, renderPreview, type PreviewRenderRequest } from "../../src/preview-render.js";

/* `blacksite/look`: that a scene drawn through it is the same scene on either graphics path, at any
   moment, live or saved, and that what is wrong with it is said. Pictures are compared with each
   other, never with a stored one, so a different graphics card is not a failure. */

const workspace = path.resolve(`.tmp-look-${process.pid}`);
const runner = new ChromiumRunner();
const keep = process.env["KEEP_PREVIEWS"];
const render = (content: string, more: Partial<PreviewRenderRequest> = {}) => renderPreview(runner, { type: "script", content, width: 480, ...more } as PreviewRenderRequest, { workspaceRoot: workspace });

beforeAll(() => fs.mkdirSync(workspace, { recursive: true }));
afterAll(async () => {
  await runner.dispose();
  fs.rmSync(workspace, { recursive: true, force: true });
});

const HEAD = `
import * as THREE from "three";
import { color, mix } from "three/tsl";
import { stage } from "blacksite/stage";
import { ball, blend, carve, film, limb, lumps, mirror, noise, path, rough, sculpt, surface, surroundings } from "blacksite/look";
const scene = new THREE.Scene(); scene.background = new THREE.Color("#223040");
const put = (geometry, material, at, name) => { const mesh = new THREE.Mesh(geometry, material); mesh.position.set(...at); mesh.name = name; mesh.castShadow = mesh.receiveShadow = true; scene.add(mesh); return mesh; };
const plain = (c, rough = 0.7) => new THREE.MeshStandardMaterial({ color: c, roughness: rough });
const camera = new THREE.PerspectiveCamera(35, 1, 0.1, 60); camera.position.set(0, 2, 8); camera.lookAt(0, 0.8, 0);
const sun = new THREE.DirectionalLight("#fff0d8", 3); sun.position.set(4, 6, 3); sun.castShadow = true; scene.add(sun);
scene.environment = surroundings({ strength: 0.5 });
`;
const ROOM = `${HEAD}
put(new THREE.PlaneGeometry(20, 20).rotateX(-Math.PI / 2), plain("#6b7280"), [0, 0, 0], "floor");
const grained = surface((p) => ({ color: mix(color("#5a3218"), color("#c98d50"), noise(p, { scale: [3, 40] })), rough: 0.6, height: noise(p, { scale: 12 }) }), { size: 256, relief: 0.004, name: "grain" });
const crate = put(new THREE.BoxGeometry(1.4, 1.4, 1.4), new THREE.MeshStandardMaterial(grained), [-1.2, 0.7, 0], "crate");
const orb = put(new THREE.SphereGeometry(0.6, 48, 32), plain("#3f7fd0", 0.3), [1.2, 0.6, 1], "orb");
`;
const play = (options = "", update = "crate.position.x = -3 + t * 2;"): string => `${ROOM}
stage({ duration: 3, ...film({ scene, camera, grain: 0, ${options} update(t) { ${update} } }) });`;

/** Two pictures side by side in the browser: how far apart they are on average, 0 to 255, and how bright. */
const compare = async (one: string, other: string): Promise<{ apart: number; bright: number }> => {
  const { facts } = await render(`
const read = async (url) => { const image = new Image(); image.src = url; await image.decode(); const c = document.createElement("canvas"); c.width = 160; c.height = 90; const pen = c.getContext("2d"); pen.drawImage(image, 0, 0, 160, 90); return pen.getImageData(0, 0, 160, 90).data; };
import { stage } from "blacksite/stage";
const [a, b] = await Promise.all([read(${JSON.stringify(one)}), read(${JSON.stringify(other)})]);
let apart = 0, bright = 0; for (let i = 0; i < a.length; i++) if (i % 4 < 3) { apart += Math.abs(a[i] - b[i]); bright += a[i]; }
stage({ duration: 1, draw() {}, facts: () => ({ apart: apart / (a.length * 0.75), bright: bright / (a.length * 0.75) }) });`);
  return facts as { apart: number; bright: number };
};
const still = async (content: string, moments: string[]): Promise<string> => {
  const drawn = await render(content, { moments });
  expect(drawn).toMatchObject({ ok: true });
  expect(drawn.previewErrors).toBeUndefined();
  return drawn.still!;
};

describe("a scene drawn with film", () => {
  it("looks the same on WebGPU and on WebGL", async () => {
    const { apart, bright } = await compare(await still(play("focus: orb,"), ["1"]), await still(play("focus: orb, webgl: true,"), ["1"]));
    expect(bright).toBeGreaterThan(20);
    expect(apart).toBeLessThan(4);
  });

  it("draws a moment from its time alone, whichever moment was drawn before it", async () => {
    // `still` is the second of the two, so these are the same moment reached from different ones.
    const [after, before, elsewhere] = [await still(play(), ["0", "2"]), await still(play(), ["2.8", "2"]), await still(play(), ["0", "0.2"])];
    expect((await compare(after, before)).apart).toBeLessThan(0.6);
    expect((await compare(after, elsewhere)).apart).toBeGreaterThan(3);
  });

  it("saves what the card showed", async () => {
    const built = await buildSandboxPreview(workspace, { type: "script", content: play("focus: orb,") });
    if (!built.ok) throw new Error(built.error);
    const file = path.join(workspace, "still.png");
    expect(await exportPreview(runner, built, { file, width: 640, moment: "1", samples: 12 }, {})).toMatchObject({ ok: true });
    const saved = `data:image/png;base64,${fs.readFileSync(file).toString("base64")}`;
    expect((await compare(await still(play("focus: orb,"), ["1"]), saved)).apart).toBeLessThan(9);
  });

  it("shows parts of the picture large", async () => {
    const drawn = await render(play(), { moments: ["1"], close: [{ x: 0.2, y: 0.3, width: 0.5 }, { x: 0.95, y: 0.95, width: 0.6, at: "2" }] });
    if (keep) fs.writeFileSync(path.join(keep, "look-close.jpg"), Buffer.from(drawn.dataUrl!.split(",")[1]!, "base64"));
    expect(drawn.moments).toMatchObject([
      { time: 1, part: "20% across, 30% down, 50% wide" },
      // Asked for past the edge, and moved back inside it.
      { time: 2, part: "40% across, 40% down, 60% wide" },
    ]);
    // Drawn large and in many samples, which takes a machine without a graphics card a long time. A test
    // that gives up leaves the drawing running, and then the ones after it are late as well.
  }, 180_000);
});

describe("what a scene says about itself", () => {
  const findings = async (body: string): Promise<string> => {
    const drawn = await render(`${HEAD}${body}\nstage({ duration: 1, ...film({ scene, camera }) });`);
    expect(drawn.error).toBeUndefined();
    return drawn.findings?.join("\n") ?? "";
  };
  const FLOOR = `put(new THREE.BoxGeometry(12, 0.2, 12), plain("#888"), [0, -0.1, 0], "floor");`;

  it("names a part that touches nothing, and not one that stands on something", async () => {
    const said = await findings(`${FLOOR}
put(new THREE.BoxGeometry(1, 1, 1), plain("#a33"), [0, 0.5, 0], "chest");
put(new THREE.BoxGeometry(0.4, 0.4, 0.4), plain("#3a3"), [2.5, 1.2, 0], "handle");
put(new THREE.CylinderGeometry(0.2, 0.2, 0.5), new THREE.MeshStandardMaterial({ color: "#000", emissive: "#fc8", emissiveIntensity: 5 }), [-2, 0.25, 0], "lamp");
put(new THREE.ConeGeometry(0.3, 0.3), plain("#335"), [-2, 0.65, 0], "shade");`);
    expect(said).toContain('Touching nothing: "handle" (1 away)');
    expect(said).not.toMatch(/chest|lamp|shade/);
  });

  it("notices a stretched surface, relief like rubble, and metal with nothing to reflect", async () => {
    const said = await findings(`${FLOOR} scene.environment = null;
const bumpy = surface((p) => ({ color: color("#777"), height: noise(p, { scale: 30 }) }), { size: 256, relief: 0.2, name: "gravel" });
put(new THREE.BoxGeometry(8, 0.8, 0.8), new THREE.MeshStandardMaterial(bumpy), [0, 0.4, 0], "beam");
put(new THREE.SphereGeometry(0.5), new THREE.MeshStandardMaterial({ metalness: 1, roughness: 0.2 }), [0, 0.5, 2], "ball");`);
    expect(said).toMatch(/gravel is stretched \d+ to 1 on "beam"/);
    expect(said).toContain("The relief of gravel is very strong");
    expect(said).toContain("metal and nothing for it to reflect");
  });

  it("notices that nothing casts a shadow", async () => {
    expect(await findings(`${FLOOR} sun.castShadow = false; put(new THREE.BoxGeometry(), plain("#a33"), [0, 0.5, 0], "chest");`)).toContain("No light casts a shadow");
  });
});

it("sculpts one closed skin, facing outwards, symmetrical when mirrored", async () => {
  const { facts } = await render(`${HEAD}
const form = rough(0.01, blend(0.2, ball([0, 1, 0], [0.8, 0.7, 0.6]), mirror(limb([0.4, 0.8, 0], [0.9, 0, 0.2], 0.2, 0.1)), path([[0, 1, -0.5, 0.2], [0, 1.4, -0.9, 0.12], [0, 1.9, -1, 0.05]])), (x, y, z) => lumps(x * 6, y * 6, z * 6));
const shape = sculpt(carve(0.05, form, ball([0, 1.1, 0.65], 0.2)), { detail: 60 });
put(shape, plain("#c96"), [0, 0, 0], "thing");
// A texture seam doubles a point, so points are told apart by where they are.
const { position, normal } = shape.attributes, index = shape.index;
const key = (i) => [position.getX(i), position.getY(i), position.getZ(i)].map((v) => Math.round(v * 1e5)).join();
const edges = new Map(); let volume = 0, inward = 0;
const v = (i) => new THREE.Vector3().fromBufferAttribute(position, i);
for (let t = 0; t < index.count; t += 3) {
  const c = [0, 1, 2].map((k) => index.getX(t + k)), keys = c.map(key);
  if (new Set(keys).size < 3) continue;
  for (let k = 0; k < 3; k++) { const e = keys[k] + ">" + keys[(k + 1) % 3]; edges.set(e, (edges.get(e) ?? 0) + 1); }
  const [a, b, d] = c.map(v); volume += a.dot(b.clone().cross(d)) / 6;
  const face = b.clone().sub(a).cross(d.clone().sub(a));
  if (face.dot(new THREE.Vector3().fromBufferAttribute(normal, c[0])) < 0 && face.length() > 1e-5) inward++;
}
const open = [...edges].filter(([e, n]) => edges.get(e.split(">").reverse().join(">")) !== n).length;
const box = new THREE.Box3().setFromBufferAttribute(position);
stage({ duration: 1, ...film({ scene, camera }), facts: () => ({ open, volume, inward, triangles: index.count / 3, lean: box.max.x + box.min.x }) });`);
  const { open, volume, inward, triangles, lean } = facts as Record<string, number>;
  expect(open).toBe(0);
  expect(volume).toBeGreaterThan(0.8);
  expect(triangles).toBeGreaterThan(2_000);
  expect(inward! / triangles!).toBeLessThan(0.01);
  expect(Math.abs(lean!)).toBeLessThan(0.06);
});

it("puts a made surface into a saved model", async () => {
  const built = await buildSandboxPreview(workspace, { type: "script", content: `
import * as THREE from "three";
import { showModels } from "blacksite/models";
import { noise, surface } from "blacksite/look";
import { color, mix } from "three/tsl";
const wood = surface((p) => ({ color: mix(color("#402010"), color("#c08040"), noise(p)), rough: 0.7, height: noise(p) }), { size: 256, name: "wood" });
await showModels({ Block: new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial(wood)) });` });
  if (!built.ok) throw new Error(built.error);
  const file = path.join(workspace, "block.glb");
  const made = await exportPreview(runner, built, { file }, {});
  expect(made, JSON.stringify(made)).toMatchObject({ ok: true });
  const glb = fs.readFileSync(file);
  const { images, materials } = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString("utf8")) as { images: unknown[]; materials: Array<Record<string, any>> };
  expect(images.length).toBeGreaterThanOrEqual(3);
  expect(materials[0]).toMatchObject({ normalTexture: {}, pbrMetallicRoughness: { baseColorTexture: {}, metallicRoughnessTexture: {} } });
  expect(glb.length).toBeGreaterThan(50_000);
  // Loaded again, it is lit the way the original is: relief that came out inside out would show here.
  const beside = (from: string): string => `${HEAD}
import { loadModels } from "blacksite/models"; import saved from "./block.glb";
const made = surface((p) => ({ color: mix(color("#402010"), color("#c08040"), noise(p)), rough: 0.7, height: noise(p) }), { size: 256, name: "wood" });
sun.position.set(1, 6, 5);
const { block: { object: block } } = await loadModels({ block: ${from} });
block.traverse((one) => { one.castShadow = one.receiveShadow = true; }); block.scale.setScalar(4); block.position.y = 0.8; block.rotation.set(0.3, 0.5, 0); scene.add(block);
stage({ duration: 1, ...film({ scene, camera, grain: 0, update() {} }) });`;
  const { apart, bright } = await compare(await still(beside("saved"), ["0.5"]), await still(beside("new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial(made))"), ["0.5"]));
  expect(bright).toBeGreaterThan(20);
  expect(apart).toBeLessThan(2);
});

it("runs on Blacksite's three.js when the project has another, and says so", async () => {
  const project = path.join(workspace, "older");
  const three = path.join(project, "node_modules", "three");
  fs.mkdirSync(three, { recursive: true });
  fs.writeFileSync(path.join(three, "package.json"), JSON.stringify({ name: "three", version: "0.150.0", main: "index.js" }));
  fs.writeFileSync(path.join(three, "index.js"), "throw new Error('the old one ran');");
  const drawn = await renderPreview(runner, { type: "script", content: play(), width: 320, moments: ["1"] }, { workspaceRoot: project });
  expect(drawn).toMatchObject({ ok: true });
  expect(JSON.stringify(drawn)).toContain("in place of the project's 0.150.0");
});
