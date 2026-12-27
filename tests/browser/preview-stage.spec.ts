import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserExecutableCandidates, ChromiumRunner, type BrowserRunner } from "../../src/chromium-runner.js";
import { Library, LIBRARY_DIR } from "../../src/library/library.js";
import { exportPreview, type PreviewExportRequest } from "../../src/preview-export.js";
import { buildSandboxPreview, renderPreview } from "../../src/preview-render.js";
import { measureSound, samplesFromPcm, wavFile } from "../../src/shared/sound-analysis.js";

/* Scenes and sounds: that a preview built on `blacksite/stage` can be looked at at any moment, that
   a scene nobody could see is reported as one, that a soundtrack can be heard by measuring it, and
   that something the agent built for itself can be used again. All in a real browser, because every
   part of this that has broken before broke between the browser and the host. */

const workspace = path.resolve(`.tmp-preview-stage-${process.pid}`);
const runner = new ChromiumRunner();
/** The browser the runner itself picks: Playwright's own build cannot play the .mp4 it writes. */
const chrome = browserExecutableCandidates().find((candidate) => fs.existsSync(candidate));
/** Set to a folder to keep the pictures and look at them. */
const keep = process.env["KEEP_PREVIEWS"];
function save(name: string, dataUrl: string | undefined): void {
  if (!keep || !dataUrl) return;
  fs.mkdirSync(keep, { recursive: true });
  fs.writeFileSync(path.join(keep, `${name}.${dataUrl.startsWith("data:image/png") ? "png" : "jpg"}`), Buffer.from(dataUrl.split(",")[1]!, "base64"));
}
const render = (request: Parameters<typeof renderPreview>[1]) => renderPreview(runner, request, { workspaceRoot: workspace });

/** A lit, shadowed scene with a camera that moves differently in each shot. */
const SCENE = `
import * as THREE from "three";
import { stage } from "blacksite/stage";
const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.shadowMap.enabled = true;
const scene = new THREE.Scene();
scene.background = new THREE.Color("#101820");
const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 50);
const subject = new THREE.Mesh(new THREE.TorusKnotGeometry(0.8, 0.28, 128, 24), new THREE.MeshStandardMaterial({ color: "#ff8855", roughness: 0.35 }));
subject.castShadow = true;
subject.position.y = 1.4;
const floor = new THREE.Mesh(new THREE.PlaneGeometry(20, 20), new THREE.MeshStandardMaterial({ color: "#33445a" }));
floor.rotation.x = -Math.PI / 2;
floor.receiveShadow = true;
const sun = new THREE.DirectionalLight("#fff2dd", 3);
sun.position.set(3, 5, 2);
sun.castShadow = true;
scene.add(subject, floor, sun, new THREE.HemisphereLight("#88aaff", "#221100", 0.8));
stage({
  duration: 6,
  shots: [{ name: "Approach", at: 0 }, { name: "Orbit", at: 3 }],
  view: renderer.domElement,
  resize({ width, height, pixelRatio }) { renderer.setPixelRatio(pixelRatio); renderer.setSize(width, height); camera.aspect = width / height; camera.updateProjectionMatrix(); },
  draw(t, { shot, shotProgress }) {
    subject.rotation.y = t;
    if (shot === "Approach") camera.position.set(0, 2.2, 9 - 4 * shotProgress);
    else camera.position.set(Math.sin(shotProgress * 2) * 5, 2.2 + shotProgress, Math.cos(shotProgress * 2) * 5);
    camera.lookAt(0, 1.2, 0);
    renderer.render(scene, camera);
  },
  sound(ctx, out) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.setValueAtTime(110, 0);
    osc.frequency.exponentialRampToValueAtTime(440, 5);
    gain.gain.setValueAtTime(0.0001, 0);
    gain.gain.exponentialRampToValueAtTime(0.3, 1);
    gain.gain.linearRampToValueAtTime(0, 5.9);
    osc.connect(gain).connect(out);
    osc.start(0);
  },
});`;

beforeAll(() => {
  fs.mkdirSync(path.join(workspace, LIBRARY_DIR), { recursive: true });
  fs.writeFileSync(path.join(workspace, LIBRARY_DIR, "dot.ts"), [
    "/** A dot that crosses the stage. Pass a colour. */",
    "import { stage } from \"blacksite/stage\";",
    "export function dot(_host: HTMLElement, { colour, seconds = 2 }: { colour: string; seconds?: number }): void {",
    "  stage({ duration: seconds, draw(t, { width, height, progress, canvas, pixelRatio }) {",
    "    const pen = canvas!.getContext(\"2d\")!;",
    "    pen.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);",
    "    pen.fillStyle = \"#111\"; pen.fillRect(0, 0, width, height);",
    "    pen.fillStyle = colour; pen.beginPath(); pen.arc(20 + progress * (width - 40), height / 2, 16, 0, 7); pen.fill();",
    "  } });",
    "}",
  ].join("\n"));
});
afterAll(async () => {
  await runner.dispose();
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("a scene on a stage", () => {
  it("is seen shot by shot, moves, and has its soundtrack measured, without three.js installed", async () => {
    const result = await render({ type: "script", content: SCENE });
    save("scene", result.dataUrl);
    expect(result).toMatchObject({ ok: true, timeline: { kind: "scene", duration: 6, sound: true, shots: [{ name: "Approach", at: 0 }, { name: "Orbit", at: 3 }] } });
    expect(result.error).toBeUndefined();
    expect(result.previewErrors).toBeUndefined();
    expect(result.blank).toBeUndefined();
    expect(result.findings).toBeUndefined();
    expect(result.moments!.map(({ time, shot }) => [time, shot])).toEqual([[0.6, "Approach"], [2.4, "Approach"], [3.6, "Orbit"], [5.4, "Orbit"]]);
    expect(result.moments!.slice(1).every((moment) => moment.changed! > 0.05)).toBe(true);
    expect(result.buildWarnings!.join(" ")).toMatch(/three\.js is not installed/);
    expect(result.sound!.pitchHz!.end).toBeGreaterThan(result.sound!.pitchHz!.start * 2);
  });

  it("goes to the moments it is asked for, by time or by name", async () => {
    const result = await render({ type: "script", content: SCENE, moments: ["orbit", 0, "50%"] });
    save("scene-moments", result.dataUrl);
    expect(result.moments!.map(({ time, shot }) => [time, shot])).toEqual([[4.5, "Orbit"], [0, "Approach"], [3, "Orbit"]]);
    const missing = await render({ type: "script", content: SCENE, moments: ["finale"] });
    expect(missing).toMatchObject({ ok: false, error: expect.stringContaining("Approach, Orbit") });
  });

  it("says when the picture is one flat colour, which no error does", async () => {
    const dark = SCENE.replace("scene.add(subject, floor, sun, new THREE.HemisphereLight(\"#88aaff\", \"#221100\", 0.8));", "");
    const result = await render({ type: "script", content: dark });
    expect(result).toMatchObject({ ok: true, blank: true });
    expect(result.findings!.join(" ")).toMatch(/one flat colour \(#10/);
  });

  it("replays a simulation to whatever moment is asked for", async () => {
    const result = await render({
      type: "script",
      moments: [1.5, 0.5, 1.5],
      content: `import { stage } from "blacksite/stage"; let y = 0, v = 0;
        stage({ duration: 2, fps: 60, reset() { y = 0; v = 0; }, step(dt) { v += 200 * dt; y += v * dt; },
          draw(t, { canvas, width, height }) { const c = canvas.getContext("2d"); c.fillStyle = "#000"; c.fillRect(0, 0, canvas.width, canvas.height); c.fillStyle = "#fff"; c.fillRect(100, y, 80, 40); document.title = String(y); } });`,
    });
    save("simulation", result.dataUrl);
    expect(result.error).toBeUndefined();
    expect(result.moments![1]!.changed).toBeGreaterThan(0.02);
    expect(result.moments![2]!.changed).toBe(result.moments![1]!.changed);
  });

  it("reports a stage that never becomes ready, or fails on its first moment", async () => {
    const failed = await render({ type: "script", content: `import { stage } from "blacksite/stage"; stage({ duration: 1, draw() { throw new Error("no such rig"); } });` });
    expect(failed).toMatchObject({ ok: false, error: expect.stringContaining("no such rig") });
    const twice = await render({ type: "script", content: `import { stage } from "blacksite/stage"; const draw = () => {}; stage({ duration: 1, draw }); stage({ duration: 1, draw });` });
    expect(twice.previewErrors!.join(" ")).toMatch(/Only one stage/);
  });
});

describe("a sound", () => {
  it("is drawn and measured", async () => {
    const result = await render({
      type: "script",
      content: `import { sound } from "blacksite/stage";
        sound({ duration: 1.2, render(ctx, out) {
          [0, 0.4, 0.8].forEach((at) => { const o = ctx.createOscillator(), g = ctx.createGain(); o.type = "triangle"; o.frequency.setValueAtTime(900, at); o.frequency.exponentialRampToValueAtTime(140, at + 0.2);
            g.gain.setValueAtTime(0.0001, at); g.gain.exponentialRampToValueAtTime(0.6, at + 0.005); g.gain.exponentialRampToValueAtTime(0.0001, at + 0.3); o.connect(g).connect(out); o.start(at); o.stop(at + 0.35); });
        } });`,
    });
    save("sound", result.dataUrl);
    expect(result.clips).toBeUndefined();
    expect(result).toMatchObject({ ok: true, timeline: { kind: "sound", duration: 1.2 } });
    expect(result.sound!.onsets).toHaveLength(3);
    expect(result.findings).toBeUndefined();
  });

  it("is called silent when it is", async () => {
    const result = await render({ type: "script", content: `import { sound } from "blacksite/stage"; sound({ duration: 0.5, render() {} });` });
    expect(result.findings!.join(" ")).toMatch(/It is silent/);
  });
});

/** Two notes written in code and one read from a file. */
const TRACKS = `
const note = (hz, length) => (ctx, out) => { const o = ctx.createOscillator(), g = ctx.createGain(); o.frequency.value = hz; g.gain.setValueAtTime(0.0001, 0); g.gain.exponentialRampToValueAtTime(0.4, 0.02); g.gain.exponentialRampToValueAtTime(0.0001, length); o.connect(g).connect(out); o.start(0); };
const tracks = [
  { name: "Drone", render: note(110, 3), duration: 3 },
  { name: "Chime", at: 1, render: note(880, 0.8), duration: 0.8, pan: 0.6 },
  { name: "Chime", at: 2, render: note(1320, 0.8), duration: 0.8, pan: -0.6 },
  { name: "Thud", src: thud, at: 1.5 },
];`;

describe("several sounds at once", () => {
  beforeAll(() => {
    const pcm = Buffer.alloc(24_000 * 2 * 2);
    for (let i = 0; i < 24_000; i++) for (const channel of [0, 1]) pcm.writeInt16LE(Math.round(Math.sin((i / 48_000) * 2 * Math.PI * 70) * Math.exp(-i / 4_000) * 20_000), (i * 2 + channel) * 2);
    fs.mkdirSync(path.join(workspace, "sfx"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "sfx", "thud.wav"), wavFile(pcm, 2, 48_000));
  });

  it("mixes named tracks from code and files, and measures each one", async () => {
    const result = await render({ type: "script", content: `import { sound } from "blacksite/stage"; import thud from "./sfx/thud.wav"; ${TRACKS} sound({ tracks });` });
    save("tracks", result.dataUrl);
    expect(result).toMatchObject({ ok: true, timeline: { kind: "sound", duration: 3, tracks: [{ name: "Drone", at: 0 }, { name: "Chime", at: 1 }, { name: "Chime 2", at: 2 }, { name: "Thud", at: 1.5, seconds: 0.5 }] } });
    expect(result.tracks!.map(({ name }) => name)).toEqual(["Drone", "Chime", "Chime 2", "Thud"]);
    [110, 880, 1320, 70].forEach((hz, index) => expect(result.tracks![index]!.sound.pitchHz!.start / hz).toBeCloseTo(1, 1));
    // A tone peaking at 0.4 comes out at 0.4: nothing on the way takes any off it.
    expect(result.tracks![0]!.sound.peakDb).toBeCloseTo(20 * Math.log10(0.4), 0);
    expect(result.sound!.seconds).toBeCloseTo(3, 1);
  });

  it("gives a scene a soundtrack of several, and names the one that is silent", async () => {
    const result = await render({ type: "script", content: `import { stage } from "blacksite/stage"; import thud from "./sfx/thud.wav"; ${TRACKS}
      stage({ duration: 4, tracks: [...tracks, { name: "Wind", render() {} }], draw(t, { canvas }) { const c = canvas.getContext("2d"); c.fillStyle = "#234"; c.fillRect(0, 0, canvas.width, canvas.height); c.fillStyle = "#fff"; c.fillRect(t * 60, 20, 40, 40); } });` });
    save("scene-tracks", result.dataUrl);
    expect(result.tracks).toHaveLength(5);
    expect(result.findings!.filter((finding) => /silent/.test(finding))).toEqual([expect.stringMatching(/^Wind: /)]);
  });

  it("compares alternatives without calling the gaps between them a fault", async () => {
    const result = await render({ type: "script", content: `import { sound } from "blacksite/stage"; import thud from "./sfx/thud.wav"; ${TRACKS} sound({ snippets: tracks });`, listen: true });
    save("snippets", result.dataUrl);
    expect(result.timeline).toMatchObject({ compared: true, shots: [{ name: "Drone", at: 0 }, { name: "Chime" }, { name: "Chime 2" }, { name: "Thud" }] });
    expect(result.tracks).toHaveLength(4);
    expect(result.sound).toBeUndefined();
    expect(result.findings).toBeUndefined();
    // Played in turn to a model that can hear, and named so it knows which it is hearing.
    expect(result.clips).toMatchObject([{ name: "Each sound in turn (Drone, Chime, Chime 2, Thud)", mediaType: "audio/wav" }]);
    const wav = Buffer.from(result.clips![0]!.data, "base64");
    const heard = measureSound(samplesFromPcm(new Int16Array(wav.buffer.slice(wav.byteOffset + 44, wav.byteOffset + wav.length)), 1, wav.readUInt32LE(24)));
    expect(heard.seconds).toBeCloseTo(result.timeline!.duration, 1);
    expect(heard.pitchHz!.start / 110).toBeCloseTo(1, 1);
  });

  it("says which track could not be read", async () => {
    fs.writeFileSync(path.join(workspace, "sfx", "broken.mp3"), "not a sound");
    const result = await render({ type: "script", content: `import { sound } from "blacksite/stage"; import broken from "./sfx/broken.mp3"; sound({ tracks: [{ name: "Rain", src: broken }] });` });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("\"Rain\"") });
  });
});

/** A crate in metres, and the same idea in centimetres, both built in code. */
const MODELS = `
import * as THREE from "three";
import { showModels } from "blacksite/models";
const crate = new THREE.Group();
crate.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ name: "Wood", color: "#a9743f" })));
const lamp = new THREE.Group();
const post = new THREE.Mesh(new THREE.CylinderGeometry(4, 6, 180, 24), new THREE.MeshStandardMaterial({ name: "Iron", color: "#555c66", metalness: 0.8, roughness: 0.4 }));
post.position.y = 90;
lamp.add(post);
lamp.animations = [new THREE.AnimationClip("Sway", 2, [new THREE.QuaternionKeyframeTrack(".quaternion", [0, 1, 2], [0, 0, 0, 1, 0, 0, 0.1, 0.995, 0, 0, 0, 1])])];
const urn = new THREE.Mesh(new THREE.SphereGeometry(0.4, 32, 24), new THREE.MeshStandardMaterial({ name: "Clay", color: "#c96f4a" }));
await showModels({ Crate: crate, Lamp: lamp, Urn: urn });`;

describe("several models at once", () => {
  const written = (name: string) => path.join(workspace, "models", `${name}.glb`);

  it("shows them apart and to scale, measures each, and notices different units", async () => {
    const result = await render({ type: "script", content: MODELS, width: 700 });
    save("models", result.dataUrl);
    expect(result.error).toBeUndefined();
    expect(result.previewErrors).toBeUndefined();
    expect(result.timeline!.shots.map(({ name }) => name)).toEqual(["Each on its own", "To scale"]);
    expect((result.facts as { models: unknown[] }).models).toMatchObject([
      { name: "Crate", size: [1, 1, 1], triangles: 12, materials: ["Wood"] },
      { name: "Lamp", size: [12, 180, 12], clips: [{ name: "Sway", seconds: 2 }] },
      { name: "Urn", size: [0.8, 0.8, 0.8] },
    ]);
    expect(result.findings!.join(" ")).toMatch(/Lamp: It is 180 times larger than the others/);
  });

  it("saves each to a file of its own, which can be loaded together again", async () => {
    const built = await buildSandboxPreview(workspace, { type: "script", content: MODELS });
    if (!built.ok) throw new Error(built.error);
    expect(await exportPreview(runner, built, { file: written("all") }, {})).toMatchObject({ ok: false, error: expect.stringContaining("{name}") });
    expect(await exportPreview(runner, built, { file: written("{name}") }, {})).toMatchObject({ ok: true, files: [{ name: "Crate", file: written("crate") }, { name: "Lamp", file: written("lamp") }, { name: "Urn", file: written("urn") }] });
    expect(await exportPreview(runner, built, { file: written("one"), only: "urn" }, {})).toMatchObject({ ok: true, files: [{ name: "Urn", file: written("one") }] });
    expect(await exportPreview(runner, built, { file: written("one"), only: "Ship" }, {})).toMatchObject({ ok: false, error: expect.stringContaining("Crate, Lamp, Urn") });

    const scene = await render({ type: "script", content: `
      import * as THREE from "three";
      import { loadModels, modelFacts } from "blacksite/models";
      import { stage } from "blacksite/stage";
      import crate from "./models/crate.glb"; import lamp from "./models/lamp.glb"; import urn from "./models/urn.glb";
      const models = await loadModels({ crate, lamp, urn });
      models.lamp.object.scale.setScalar(0.01);
      models.lamp.object.position.x = -1.2; models.urn.object.position.set(1.1, 0, 0);
      const renderer = new THREE.WebGLRenderer({ antialias: true }); const scene = new THREE.Scene(); scene.background = new THREE.Color("#20303c");
      const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 50); camera.position.set(0, 1.6, 5); camera.lookAt(0, 0.5, 0);
      scene.add(new THREE.HemisphereLight("#fff", "#432", 3), ...Object.values(models).map((m) => m.object));
      stage({ duration: 4, view: renderer.domElement, resize({ width, height, pixelRatio }) { renderer.setPixelRatio(pixelRatio); renderer.setSize(width, height); camera.aspect = width / height; camera.updateProjectionMatrix(); },
        draw(t) { models.lamp.pose(t); models.crate.object.rotation.y = t; renderer.render(scene, camera); }, facts: () => ({ models: Object.values(models).map(modelFacts), urnMiddle: Math.round(models.urn.center.y * 100) }) });` });
    save("models-placed", scene.dataUrl);
    expect(scene.error).toBeUndefined();
    expect(scene.previewErrors).toBeUndefined();
    expect((scene.facts as { models: Array<{ name: string }> }).models.map(({ name }) => name)).toEqual(["crate", "lamp", "urn"]);
    // Saved as they were made: not mid-sway, and not stood on the floor they were shown on.
    expect((scene.facts as { models: unknown[] }).models[1]).toMatchObject({ size: [12, 180, 12], clips: [{ name: "Sway" }] });
    expect((scene.facts as { urnMiddle: number }).urnMiddle).toBeCloseTo(0);
    expect(scene.moments!.slice(1).some((moment) => moment.changed! > 0.005)).toBe(true);
  });

  it("names the model it could not read", async () => {
    fs.mkdirSync(path.join(workspace, "models"), { recursive: true });
    fs.writeFileSync(written("broken"), "glTF nonsense");
    const result = await render({ type: "script", content: `import { showModels } from "blacksite/models"; import broken from "./models/broken.glb"; await showModels({ Ship: broken });` });
    expect(result.previewErrors!.join(" ")).toMatch(/The model "Ship" could not be read/);
  });

  it("folds in the files a .gltf keeps beside it", async () => {
    const triangle = Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]).buffer);
    fs.mkdirSync(path.join(workspace, "models"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "models", "tri.bin"), triangle);
    fs.writeFileSync(path.join(workspace, "models", "tri.gltf"), JSON.stringify({ asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }], buffers: [{ uri: "tri.bin", byteLength: 36 }], bufferViews: [{ buffer: 0, byteLength: 36 }], accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] }] }));
    const result = await render({ type: "script", content: `import { showModels } from "blacksite/models"; import tri from "./models/tri.gltf"; await showModels({ Tri: tri });` });
    expect(result.previewErrors).toBeUndefined();
    expect(result.facts).toMatchObject({ models: [{ name: "Tri", triangles: 1, size: [1, 1, 0] }] });
  });
});

describe("anything else that moves", () => {
  it("is played through to each moment, CSS animations included", async () => {
    const result = await render({
      type: "html",
      moments: [0, 1, 2],
      content: "<style>i{display:block;width:60px;height:60px;background:#f55;animation:m 2s linear forwards}@keyframes m{to{transform:translateX(280px)}}</style><i></i><p id=n>0</p><script>var n=0;setInterval(function(){document.getElementById('n').textContent=++n},500)</script>",
    });
    save("css", result.dataUrl);
    expect(result.error).toBeUndefined();
    expect(result.moments!.map(({ time }) => time)).toEqual([0, 1, 2]);
    expect(result.moments!.slice(1).every((moment) => moment.changed! > 0.02)).toBe(true);
  });

  it("notices a canvas nobody drew on", async () => {
    const result = await render({ type: "script", content: "const c = document.createElement('canvas'); c.getContext('2d'); document.body.appendChild(c);" });
    expect(result.blank).toBe(true);
  });
});

describe("a kit the agent wrote", () => {
  it("is listed, imported by name, and mounted with different props", async () => {
    expect(new Library(workspace).list()).toMatchObject([{ name: "dot", kind: "kit", source: `${LIBRARY_DIR}/dot.ts`, about: "A dot that crosses the stage.", exports: ["dot"] }]);
    const imported = await render({ type: "script", content: `import { dot } from "library/dot"; dot(document.body, { colour: "#5af" });` });
    const mounted = await render({ type: "component", mount: { entry: `${LIBRARY_DIR}/dot.ts`, export: "dot", renderer: "dom", props: { colour: "#fa5", seconds: 4 } } });
    save("kit", mounted.dataUrl);
    expect(imported).toMatchObject({ ok: true, timeline: { duration: 2 } });
    expect(mounted).toMatchObject({ ok: true, timeline: { duration: 4 } });
  });

  it("can be a whole scene that runs on its own", async () => {
    fs.writeFileSync(path.join(workspace, LIBRARY_DIR, "opening.ts"), SCENE);
    const result = await render({ type: "component", mount: { entry: `${LIBRARY_DIR}/opening.ts` }, moments: [1] });
    expect(result).toMatchObject({ ok: true, timeline: { duration: 6 } });
    fs.rmSync(path.join(workspace, LIBRARY_DIR, "opening.ts"));
  });

  it("is named in the error when it does not exist", async () => {
    const result = await render({ type: "script", content: `import { x } from "library/missing"; x();` });
    expect(result.error).toMatch(/There is nothing called "missing".*It has: dot/s);
  });
});

/** What a saved file really holds, read back by the browser rather than taken on trust. */
async function play(file: string): Promise<{ seconds: number; width: number; height: number; middle: number[] }> {
  const { chromium } = await import("playwright-core");
  const browser = await chromium.launch({ headless: true, executablePath: chrome });
  try {
    const page = await browser.newPage();
    return await page.evaluate(async (url) => {
      const video = document.createElement("video");
      video.muted = true;
      video.src = url;
      await new Promise((resolve, reject) => { video.onloadeddata = resolve; video.onerror = () => reject(new Error(video.error?.message)); });
      video.currentTime = video.duration / 2;
      await new Promise((resolve) => { video.onseeked = resolve; });
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const pen = canvas.getContext("2d")!;
      // A slow machine says it has moved before it has the picture, and draws nothing until then.
      let middle = [0, 0, 0, 0];
      for (let tries = 0; tries < 100 && !middle[3]; tries++) {
        if (tries) await new Promise((resolve) => { setTimeout(resolve, 50); });
        pen.drawImage(video, 0, 0);
        middle = [...pen.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data];
      }
      return { seconds: video.duration, width: video.videoWidth, height: video.videoHeight, middle };
    }, `data:video/${path.extname(file).slice(1)};base64,${fs.readFileSync(file).toString("base64")}`);
  } finally { await browser.close(); }
}

describe("a graphics card that drops what it was drawing", () => {
  /** The runner, with the first `times` previews losing their graphics as they are looked at. */
  const dropping = (times: number): { opened: () => number; runner: BrowserRunner } => {
    let opened = 0;
    return {
      opened: () => opened,
      runner: {
        dispatch: runner.dispatch.bind(runner), dispose: async () => undefined,
        withDocument: (request, use, signal) => runner.withDocument(request, async (document) => {
          const drop = opened++ < times;
          const page = Object.create(document) as typeof document;
          page.screenshot = async (how) => {
            if (drop) await document.evaluate("new Promise(function (done) { var canvas = document.querySelector('canvas'); canvas.addEventListener('webglcontextlost', function () { setTimeout(done, 50); }); (canvas.getContext('webgl2').getExtension('WEBGL_lose_context') || { loseContext: done }).loseContext(); setTimeout(done, 1000); })", "frame");
            return document.screenshot(how);
          };
          return use(page);
        }, signal),
      },
    };
  };
  const look = (on: BrowserRunner) => renderPreview(on, { type: "script", content: SCENE, moments: ["1", "4"] }, { workspaceRoot: workspace });

  it("is asked again, and nobody hears of it", async () => {
    const once = dropping(1);
    const result = await look(once.runner);
    expect(once.opened()).toBe(2);
    expect(result).toMatchObject({ ok: true });
    expect(result.findings).toBeUndefined();
    expect(result.previewWarnings).toBeUndefined();
    expect(result.moments![1]!.changed).toBeGreaterThan(0.05);
  });

  it("is named when it does it again", async () => {
    const always = dropping(Infinity);
    const result = await look(always.runner);
    expect(always.opened()).toBe(2);
    expect(result.previewWarnings?.join()).toContain("graphics card dropped this preview");
  });
});

describe("saving a preview to a file", () => {
  const save = async (preview: Parameters<typeof buildSandboxPreview>[1], request: Omit<PreviewExportRequest, "file">, name: string) => {
    const built = await buildSandboxPreview(workspace, preview);
    if (!built.ok) throw new Error(built.error);
    const file = path.join(workspace, "out", name);
    return { file, result: await exportPreview(runner, built, { ...request, file }, {}) };
  };

  it("writes a video with its soundtrack, at the size and rate asked for", async () => {
    for (const name of ["scene.webm", "scene.mp4"]) {
      const { file, result } = await save({ type: "script", content: SCENE }, { width: 640, fps: 24, from: 2, to: 4 }, name);
      expect(result).toMatchObject({ ok: true, width: 640, height: 360, fps: 24, frames: 48, seconds: 2, sound: true });
      if (keep) fs.copyFileSync(file, path.join(keep, name));
      const played = await play(file);
      expect(played).toMatchObject({ width: 640, height: 360 });
      expect(played.seconds).toBeCloseTo(2, 1);
      // The subject is orange and fills the middle of the frame.
      expect(played.middle[0]).toBeGreaterThan(played.middle[2]! + 20);
    }
  }, 60_000);

  it("writes a video of something that only knows how to play", async () => {
    const { file, result } = await save(
      { type: "html", content: "<style>body{background:#fff}i{position:fixed;left:0;top:0;width:50vw;height:100vh;background:#f00;animation:m 1s linear forwards}@keyframes m{to{transform:translateX(50vw)}}</style><i></i>" },
      { width: 320, height: 180, fps: 10, to: 1 }, "css.webm",
    );
    expect(result).toMatchObject({ ok: true, frames: 10, sound: false });
    expect((await play(file)).middle[0]).toBeGreaterThan(200);
  });

  it("writes a still and a sound, and says what it cannot write", async () => {
    const still = await save({ type: "script", content: SCENE }, { width: 1280, moment: "Orbit" }, "still.png");
    expect(still.result).toMatchObject({ ok: true, width: 1280, height: 720, seconds: 4.5 });
    if (keep) fs.copyFileSync(still.file, path.join(keep, "still.png"));
    const wav = await save({ type: "script", content: SCENE }, { to: 1.5 }, "track.wav");
    expect(wav.result).toMatchObject({ ok: true, seconds: 1.5, files: [{ file: wav.file, bytes: 44 + 1.5 * 48_000 * 4 }] });
    expect((await save({ type: "html", content: "<p>Still</p>" }, {}, "page.mp4")).result).toMatchObject({ ok: false, error: expect.stringContaining("how many seconds") });
    expect((await save({ type: "html", content: "<p>Quiet</p>" }, {}, "page.wav")).result).toMatchObject({ ok: false, error: expect.stringContaining("no sound") });
    expect((await save({ type: "html", content: "<p>What</p>" }, {}, "page.gif")).result).toMatchObject({ ok: false, error: expect.stringContaining(".webm") });
  });
});
