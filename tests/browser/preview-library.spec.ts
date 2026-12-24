import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isEventStream, toolHandlerFor } from "../../src/agent/tool-handlers.js";
import type { ToolHost } from "../../src/agent/tool-host.js";
import { ChromiumRunner } from "../../src/chromium-runner.js";
import { Library, LIBRARY_DIR } from "../../src/library/library.js";
import { prepareQuestionPreviews } from "../../src/question-previews.js";
import type { QuestionAnswer } from "../../src/shared/questions.js";
import { resolveToolDispatch } from "../../src/tools/definitions.js";

/* The agent's side of previews, called the way a session calls it: look at files and scenes, keep
   what a question settled, find it later, build on it, and save the result into the project. */

const workspace = path.resolve(`.tmp-preview-library-${process.pid}`);
const runner = new ChromiumRunner();
const keep = process.env["KEEP_PREVIEWS"];
type Result = Record<string, any>;

let answer: QuestionAnswer = { keys: [] };
let allow = true;
const asked: string[] = [];
const host = {
  opts: {
    workspaceRoot: workspace, browserRunner: runner,
    questionCardProvider: async () => ({ answers: [answer] }),
  },
  signal: undefined,
  takes: () => false,
  editsAllowed: () => false,
  // eslint-disable-next-line require-yield -- it never has to ask here
  async *approve(_call: unknown, _scope: unknown, description: string) { asked.push(description); return { granted: allow, deniedByPolicy: false }; },
  journalBeforeApply: () => undefined,
  projectCss: () => ({ css: "", origin: "none" }),
  noteBrowserResult: () => undefined,
  browserUnavailable: () => false,
  setPendingGate: () => ({ type: "gate" }),
  saveCheckpoint: () => undefined,
  async prepareQuestionPreviews(questions: Parameters<typeof prepareQuestionPreviews>[0]) {
    const pictures = questions.map(() => new Map<string, string>());
    const problems = await prepareQuestionPreviews(questions, { workspaceRoot: workspace, runner, onPicture: (question, option, dataUrl) => pictures[question]!.set(option ?? "", dataUrl) });
    return { problems, reject: problems.length > 0, pictures };
  },
} as unknown as ToolHost;

async function call(name: string, input: Result): Promise<Result> {
  const dispatch = resolveToolDispatch(name)!;
  const value = await toolHandlerFor(dispatch.runtimeType)(host, { tc: { type: "tool_use", id: "t", name, input }, runtimeType: dispatch.runtimeType, payload: input, mcpDestructive: false, batch: { descriptions: new Map() } });
  if (!isEventStream(value)) return value as Result;
  for (;;) {
    const next = await value.next();
    if (next.done) return next.value as Result;
  }
}
function save(name: string, dataUrl: string | undefined): void {
  if (!keep || !dataUrl) return;
  fs.mkdirSync(keep, { recursive: true });
  fs.writeFileSync(path.join(keep, `${name}.${dataUrl.startsWith("data:image/png") ? "png" : "jpg"}`), Buffer.from(dataUrl.split(",")[1]!, "base64"));
}

const SOUNDS = `
import { sound } from "blacksite/stage";
const hit = (hz, decay) => (ctx, out) => { const o = ctx.createOscillator(), g = ctx.createGain(); o.type = "triangle"; o.frequency.setValueAtTime(hz, 0); o.frequency.exponentialRampToValueAtTime(hz / 3, decay); g.gain.setValueAtTime(0.5, 0); g.gain.exponentialRampToValueAtTime(0.0001, decay); o.connect(g).connect(out); o.start(0); };
sound({ snippets: [{ name: "Heavy door", render: hit(160, 0.8), duration: 0.8 }, { name: "Latch", render: hit(1400, 0.15), duration: 0.15 }] });`;
const CRATE = `
import * as THREE from "three";
import { showModels } from "blacksite/models";
const crate = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ name: "Wood", color: "#a9743f" }));
const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.4, 0.4, 1.1, 32), new THREE.MeshStandardMaterial({ name: "Oak", color: "#7c5230" }));
await showModels({ Crate: crate, Barrel: barrel });`;
const swatch = (colour: string) => ({ type: "html", content: `<div style="height:120px;background:${colour}">${colour}</div>` });

beforeAll(async () => {
  fs.mkdirSync(workspace, { recursive: true });
  expect(await call("ui_preview_export", { path: "assets/sfx/{name}.wav", type: "script", content: SOUNDS })).toMatchObject({ ok: true, files: [{ path: "assets/sfx/heavy-door.wav", name: "Heavy door" }, { path: "assets/sfx/latch.wav" }] });
  expect(await call("ui_preview_export", { path: "assets/models/{name}.glb", type: "script", content: CRATE })).toMatchObject({ ok: true, files: [{ path: "assets/models/crate.glb" }, { path: "assets/models/barrel.glb" }] });
}, 60_000);
afterAll(async () => {
  await runner.dispose();
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("files in the project", () => {
  it("shows several models by their paths, measured", async () => {
    const result = await call("ui_preview_render", { type: "model", content: "Crate: assets/models/crate.glb\nBarrel: assets/models/barrel.glb" });
    save("model-files", result.dataUrl);
    expect(result.error).toBeUndefined();
    expect(result.facts.models.map((model: Result) => [model.name, model.size])).toEqual([["Crate", [1, 1, 1]], ["Barrel", [0.8, 1.1, 0.8]]]);
    expect(result.still).toBeUndefined();
  });

  it("compares several sounds by their paths", async () => {
    const result = await call("ui_preview_render", { type: "audio", content: ["assets/sfx/heavy-door.wav", "assets/sfx/latch.wav"] });
    save("sound-files", result.dataUrl);
    expect(result.tracks.map((track: Result) => track.name)).toEqual(["heavy-door", "latch"]);
    expect(result.tracks[0].sound.pitchHz.start).toBeLessThan(200);
    expect(await call("ui_preview_render", { type: "audio", content: "assets/sfx/none.wav" })).toMatchObject({ ok: false, error: expect.stringContaining("does not exist") });
  });

  it("saves a clip, asking first, and can look back at any moment of it", async () => {
    const clip = { type: "script", content: `import { stage } from "blacksite/stage"; import door from "./assets/sfx/heavy-door.wav";
      stage({ duration: 2, aspect: 2, tracks: [{ name: "Door", src: door, at: 0.5 }], draw(t, { canvas }) { const c = canvas.getContext("2d"); c.fillStyle = t < 1 ? "#c33" : "#33c"; c.fillRect(0, 0, canvas.width, canvas.height); c.fillStyle = "#fff"; c.fillRect(t * canvas.width / 2, 20, 40, 40); } });` };
    asked.length = 0;
    expect(await call("ui_preview_export", { ...clip, path: "clips/open.webm", width: 320, fps: 12 })).toMatchObject({ ok: true, path: "clips/open.webm", width: 320, height: 160, sound: true });
    expect(asked).toEqual(["Save clips/open.webm with a video drawn from a preview"]);
    const seen = await call("ui_preview_render", { type: "video", content: "clips/open.webm", at: ["0.5", "75%"] });
    save("video-file", seen.dataUrl);
    expect(seen.error).toBeUndefined();
    expect(seen.timeline).toMatchObject({ kind: "scene", sound: true });
    expect(seen.timeline.duration).toBeCloseTo(2, 1);
    expect(seen.moments).toHaveLength(2);
    expect(seen.moments[1].changed).toBeGreaterThan(0.9);
    allow = false;
    expect(await call("ui_preview_export", { ...clip, path: "clips/other.webm" })).toMatchObject({ ok: false, error: expect.stringContaining("denied") });
    allow = true;
    expect(await call("ui_preview_export", { ...clip, path: "../out.webm" })).toMatchObject({ ok: false, error: expect.stringContaining("outside the workspace") });
  }, 30_000);
});

describe("the library", () => {
  it("keeps every option of an answered question, with its picture and what was decided", async () => {
    answer = { keys: ["warm"], text: "a little darker" };
    const result = await call("question_card", { questions: [{ question: "Which background?", preferenceKey: "hero.background", options: [{ key: "warm", label: "Warm", description: "Late sun.", preview: swatch("#b5651d") }, { key: "cold", label: "Cold", preview: swatch("#1d65b5") }] }] });
    expect(result).toMatchObject({ ok: true, answers: [{ selectedLabels: ["Warm"], keptInLibrary: ["hero-background-warm"] }] });

    const found = await call("library_find", { query: "background" });
    expect(found.items).toMatchObject([
      { name: "hero-background-warm", kind: "interface", about: "Late sun.", decided: [expect.stringMatching(/^Chosen for "Which background\?" on .*: a little darker$/)], show: { library: "hero-background-warm" }, picture: `${LIBRARY_DIR}/hero-background-warm/picture.png` },
      { name: "hero-background-cold", decided: [expect.stringMatching(/^Not chosen/)] },
    ]);
    expect(fs.statSync(path.join(workspace, found.items[0].picture)).size).toBeGreaterThan(100);
  });

  it("puts an earlier option beside a new one, and adds to its history", async () => {
    answer = { keys: ["old"] };
    const result = await call("question_card", { questions: [{ question: "Better?", options: [{ key: "old", label: "As before", preview: { library: "hero-background-cold" } }, { key: "new", label: "Green", preview: swatch("#1db565") }] }] });
    expect(result.answers[0].keptInLibrary).toEqual(["hero-background-cold"]);
    expect(new Library(workspace).read("hero-background-cold")!.choices.map(({ question, outcome }) => [question, outcome])).toEqual([["Better?", "chosen"], ["Which background?", "passed"]]);
    expect(await call("question_card", { questions: [{ question: "And?", options: [{ label: "A", preview: "library/nope" }, { label: "B" }] }] })).toMatchObject({ ok: false, error: expect.stringContaining("nothing called \"nope\"") });
  });

  it("keeps models, sounds and code, and builds one scene out of all of them", async () => {
    expect(await call("library_save", { name: "barrel", title: "Oak barrel", preview: { type: "model", content: "assets/models/barrel.glb" } })).toMatchObject({ ok: true, kind: "model", import: "library/barrel", files: ["assets/models/barrel.glb"], facts: { models: [{ name: "barrel" }] } });
    expect(await call("library_save", { name: "door", preview: { type: "audio", content: "assets/sfx/heavy-door.wav" } })).toMatchObject({ ok: true, kind: "sound", import: "library/door", picture: expect.any(String) });
    expect(await call("library_save", { name: "broken", preview: { type: "script", content: "throw new Error('no rig')" } })).toMatchObject({ ok: false, error: expect.stringContaining("no rig") });
    fs.writeFileSync(path.join(workspace, LIBRARY_DIR, "orbit.ts"), "/** Circles a camera round the middle. */\nimport { Vector3, type PerspectiveCamera } from \"three\";\nexport function orbit(camera: PerspectiveCamera, turn: number, far = 4): void { camera.position.copy(new Vector3(Math.sin(turn) * far, 1.8, Math.cos(turn) * far)); camera.lookAt(0, 0.5, 0); }\n");

    const scene = { type: "script", width: 640, content: `
      import * as THREE from "three";
      import { stage } from "blacksite/stage"; import { loadModels } from "blacksite/models";
      import { orbit } from "library/orbit"; import barrel from "library/barrel"; import crate from "./assets/models/crate.glb"; import door from "library/door";
      const { a, b } = await loadModels({ a: barrel, b: crate });
      const renderer = new THREE.WebGLRenderer({ antialias: true }); const scene = new THREE.Scene(); scene.background = new THREE.Color("#2b3a44");
      const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 50);
      a.object.position.set(-0.8, 0.55, 0); b.object.position.set(0.7, 0.5, 0);
      const sun = new THREE.DirectionalLight("#fff", 3); sun.position.set(2, 4, 3);
      scene.add(a.object, b.object, sun, new THREE.HemisphereLight("#bcd", "#432", 1.2));
      stage({ duration: 4, view: renderer.domElement, tracks: [{ name: "Door", src: door, at: 1 }, { name: "Door, far off", src: door, at: 2.5, gain: 0.3, rate: 0.8, pan: -0.5 }],
        resize({ width, height, pixelRatio }) { renderer.setPixelRatio(pixelRatio); renderer.setSize(width, height); camera.aspect = width / height; camera.updateProjectionMatrix(); },
        draw(t) { orbit(camera, t * 0.6); renderer.render(scene, camera); } });` };
    const seen = await call("ui_preview_render", scene);
    save("library-scene", seen.dataUrl);
    expect(seen.error).toBeUndefined();
    expect(seen.previewErrors).toBeUndefined();
    expect(seen.blank).toBeUndefined();
    expect(seen.tracks.map((track: Result) => track.name)).toEqual(["Door", "Door, far off"]);
    expect(await call("library_save", { name: "yard", title: "The yard", preview: scene })).toMatchObject({ ok: true, kind: "scene", show: { library: "yard" } });
    expect(await call("ui_preview_render", { library: "yard", at: ["3"] })).toMatchObject({ ok: true, moments: [{ time: 3 }] });
    expect(await call("ui_preview_export", { library: "yard", at: "2", path: `${LIBRARY_DIR}/yard/still.png`, width: 640 })).toMatchObject({ ok: true, height: 360 });
  }, 30_000);
});
