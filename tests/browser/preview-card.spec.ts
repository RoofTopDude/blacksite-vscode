import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { ChromiumRunner } from "../../src/chromium-runner.js";
import { exportPreview } from "../../src/preview-export.js";
import { buildSandboxPreview } from "../../src/preview-render.js";
import { preparePreview } from "../../src/question-previews.js";
import type { LibraryPageItem } from "../../src/shared/library-item.js";
import type { QCardPreview } from "../../src/shared/questions.js";

/* What the user can do with a preview that has a timeline: play it, stop it, hear it, go to a
   moment and say something about it. On a question card, and on the Assets page. */

type Sent = { type?: string; [key: string]: unknown };
const root = path.resolve("out/webview");
const workspace = path.resolve(`.tmp-preview-card-${process.pid}`);
const keep = process.env["KEEP_PREVIEWS"];
const chrome = process.platform === "win32"
  ? ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(fs.existsSync)
  : undefined;

const SCENE = `
import * as THREE from "three";
import { stage } from "blacksite/stage";
const renderer = new THREE.WebGLRenderer({ antialias: true });
const scene = new THREE.Scene(); scene.background = new THREE.Color("#22303c");
const camera = new THREE.PerspectiveCamera(40, 16 / 9, 0.1, 50);
scene.add(new THREE.HemisphereLight("#fff", "#445", 2.5));
scene.add(new THREE.Mesh(new THREE.TorusKnotGeometry(0.8, 0.26, 160, 24), new THREE.MeshStandardMaterial({ color: "#d79b5b", roughness: 0.4 })));
const tone = (hz) => (ctx, out) => { const o = ctx.createOscillator(), g = ctx.createGain(); g.gain.value = 0.1; o.frequency.value = hz; o.connect(g).connect(out); o.start(0); };
stage({
  duration: 8, shots: [{ name: "Wide", at: 0 }, { name: "Push in", at: 3 }, { name: "Orbit", at: 5.5 }], view: renderer.domElement,
  resize: ({ width, height, pixelRatio }) => { renderer.setPixelRatio(pixelRatio); renderer.setSize(width, height, false); renderer.domElement.style.cssText = "width:100%;height:100%"; },
  draw: (t) => { camera.position.set(Math.sin(t / 3) * 5, 1.4, Math.cos(t / 3) * 5); camera.lookAt(0, 0, 0); renderer.render(scene, camera); },
  tracks: [{ name: "Wind", render: tone(220) }, { name: "Chime", at: 3, render: tone(880), duration: 1 }],
});`;
const CHIME = (hz: number) => `
import { sound } from "blacksite/stage";
sound({ duration: 6, render: (ctx, out) => { const o = ctx.createOscillator(), g = ctx.createGain(); g.gain.value = 0.1; o.frequency.value = ${hz}; o.connect(g).connect(out); o.start(0); o.stop(6); } });`;

let browser: Browser;
let page: Page;
let server: http.Server;
let scene: QCardPreview;
let chimes: QCardPreview[];
let video: QCardPreview;
let turn = 0;

const post = (message: Sent): Promise<void> => page.evaluate((m) => window.postMessage(m, "*"), message);
const sent = (type: string): Promise<Sent[]> => page.evaluate((wanted) => (window as unknown as { __messages: Sent[] }).__messages.filter((message) => message.type === wanted), type);
const position = (label: string) => page.getByRole("slider", { name: `Position in ${label}` });
const time = async (label: string): Promise<number> => Number(await position(label).inputValue());
const shot = async (name: string): Promise<void> => { if (keep) await page.screenshot({ path: path.join(keep, `${name}.png`) }); };

async function open(app: string, width: number, height = 900): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/?app=${app}`);
}
async function ask(question: Record<string, unknown>): Promise<string> {
  const id = `turn-${++turn}`;
  const toolCallId = `question-${turn}`;
  await post({ type: "stream_start", id });
  await post({ type: "stream_tool_call", id, toolCallId, toolName: "question_card", input: { questions: [question] } });
  await post({ type: "stream_question_card", id, toolCallId, questions: [question] });
  await page.locator(".question-form").waitFor();
  return toolCallId;
}
async function prepared(preview: QCardPreview): Promise<QCardPreview> {
  expect(await preparePreview(preview, { workspaceRoot: workspace })).toBeNull();
  return preview;
}

async function record(runner: ChromiumRunner, content: string) {
  const built = await buildSandboxPreview(workspace, { type: "script", content });
  if (!built.ok) throw new Error(built.error);
  return exportPreview(runner, built, { file: path.join(workspace, "clip.webm"), width: 320 }, {});
}

beforeAll(async () => {
  if (!fs.existsSync(path.join(root, "library.js"))) throw new Error("Run npm run build before npm run test:browser.");
  fs.mkdirSync(workspace, { recursive: true });
  if (keep) fs.mkdirSync(keep, { recursive: true });
  const runner = new ChromiumRunner();
  const [first, low, high, saved] = await Promise.all([
    prepared({ type: "script", content: SCENE }),
    prepared({ type: "script", content: CHIME(330) }),
    prepared({ type: "script", content: CHIME(660) }),
    record(runner, `import { stage } from "blacksite/stage"; stage({ duration: 2, fps: 10, draw: (t, { canvas }) => { const c = canvas.getContext("2d"); c.fillStyle = t < 1 ? "#b43" : "#34b"; c.fillRect(0, 0, canvas.width, canvas.height); } });`),
  ]).finally(() => runner.dispose());
  expect(saved).toMatchObject({ ok: true });
  scene = first; chimes = [low, high];
  video = await prepared({ type: "video", content: "clip.webm" });
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture");
    if (url.pathname === "/") {
      res.setHeader("content-type", "text/html");
      res.end(fs.readFileSync(path.join(root, "shell.html"), "utf8")
        .replaceAll("{{cspSource}}", "'self'").replaceAll("{{nonce}}", "testnonce")
        .replaceAll("{{fontsBase}}", "/fonts").replaceAll("{{scriptUri}}", `/${url.searchParams.get("app") ?? "webview"}.js`));
      return;
    }
    const target = path.resolve(root, `.${url.pathname}`);
    if (!target.startsWith(root + path.sep) || !fs.existsSync(target)) { res.writeHead(404); res.end(); return; }
    res.setHeader("content-type", target.endsWith(".js") ? "text/javascript" : target.endsWith(".css") ? "text/css" : "application/octet-stream");
    res.end(fs.readFileSync(target));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  browser = await chromium.launch({ headless: true, executablePath: chrome, args: ["--enable-unsafe-swiftshader"] });
  page = await browser.newPage();
  await page.addInitScript(() => {
    const win = window as unknown as { __messages: Sent[]; acquireVsCodeApi: unknown };
    win.__messages = [];
    let state: unknown;
    win.acquireVsCodeApi = () => ({ postMessage: (m: Sent) => win.__messages.push(m), getState: () => state, setState: (next: unknown) => { state = next; } });
  });
}, 90_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("a preview with a timeline, on a question card", () => {
  beforeEach(async () => {
    await open("webview", 420);
    await page.getByRole("button", { name: "Settings", exact: true }).waitFor();
  });

  it("plays, pauses and goes to a moment", async () => {
    await ask({ question: "Which opening?", options: [{ key: "a", label: "Slow", preview: scene }, { key: "b", label: "None" }] });
    await expect.poll(() => time("Slow"), { timeout: 15_000 }).toBeGreaterThan(0.2);
    await page.getByRole("button", { name: "Pause Slow" }).click();
    // The scene says where it stopped, and only then does the button offer to play again.
    await page.getByRole("button", { name: "Play Slow" }).waitFor();
    const held = await time("Slow");
    await page.waitForTimeout(250);
    expect(await time("Slow")).toBe(held);
    await position("Slow").fill("3.5");
    await page.locator(".transport-shot", { hasText: "Push in" }).waitFor();
    // Three shots, of which the first starts where the line does.
    expect(await page.locator(".transport-track > i").count()).toBe(2);
    await shot("card-scene");
  });

  it("puts a remark about a moment into the answer, beside the pick", async () => {
    const id = await ask({ question: "Which opening?", options: [{ key: "a", label: "Slow", preview: scene }, { key: "b", label: "None" }] });
    await page.getByRole("button", { name: "Pause Slow" }).click({ timeout: 15_000 });
    await position("Slow").fill("6");
    await page.locator(".transport-shot", { hasText: "Orbit" }).waitFor();
    await page.getByRole("button", { name: "Comment on this moment of Slow" }).click();
    await page.getByRole("radio", { name: /Slow/, checked: true }).waitFor();
    await page.keyboard.type("too fast");
    const box = page.getByLabel("Answer in your own words");
    expect(await box.inputValue()).toBe("Slow at 0:06.0 (Orbit): too fast");
    await shot("card-remark");
    // Changing the pick keeps what was said.
    await page.getByRole("radio", { name: /None/ }).click();
    await page.getByRole("radio", { name: /None/, checked: true }).waitFor();
    await page.getByRole("button", { name: "Answer", exact: true }).click();
    await expect.poll(async () => (await sent("question_card_answer")).find((message) => message.toolCallId === id)?.answer).toEqual({ keys: ["b"], text: "Slow at 0:06.0 (Orbit): too fast" });
  });

  it("mutes one track and leaves the others", async () => {
    await ask({ question: "Which mix?", options: [{ key: "a", label: "Slow", preview: scene }] });
    await page.getByRole("button", { name: "Turn the sound of Slow on" }).click({ timeout: 15_000 });
    await page.getByRole("button", { name: "Turn the sound of Slow off" }).waitFor();
    await page.getByRole("button", { name: "Tracks of Slow" }).click();
    const chime = page.getByRole("switch", { name: "Play Chime" });
    await chime.click();
    expect(await chime.getAttribute("aria-checked")).toBe("false");
    expect(await page.getByRole("switch", { name: "Play Wind" }).getAttribute("aria-checked")).toBe("true");
    await shot("card-tracks");
  });

  it("is heard one at a time", async () => {
    await ask({ question: "Which chime?", options: [{ key: "a", label: "Low", preview: chimes[0] }, { key: "b", label: "High", preview: chimes[1] }] });
    await page.getByRole("button", { name: "Play Low" }).click({ timeout: 15_000 });
    await page.getByRole("button", { name: "Pause Low" }).waitFor();
    await page.getByRole("button", { name: "Play High" }).click();
    await page.getByRole("button", { name: "Pause High" }).waitFor();
    await page.getByRole("button", { name: "Play Low" }).waitFor();
    await shot("card-sounds");
  });

  it("does what was asked of it before it had finished loading", async () => {
    const slow = await prepared({ type: "script", content: SCENE.replace("stage({", "stage({ load: () => new Promise((done) => setTimeout(done, 700)),") });
    await ask({ question: "Which opening?", options: [{ key: "a", label: "Slow", preview: slow }] });
    // The scene would play by itself once loaded; told to go to a moment and stay there, it does.
    await position("Slow").fill("4");
    await page.evaluate(() => document.querySelector("iframe")!.contentWindow!.postMessage({ __qcardTransport: "pause" }, "*"));
    await page.locator(".transport-shot", { hasText: "Push in" }).waitFor();
    await page.waitForTimeout(1_000);
    expect(await time("Slow")).toBeCloseTo(4, 0);
    await page.getByRole("button", { name: "Play Slow" }).waitFor();
  });

  it("gives a video file the same controls", async () => {
    await ask({ question: "Is this the cut?", preview: video, options: [{ key: "y", label: "Yes" }, { key: "n", label: "No" }] });
    const label = "Is this the cut?";
    await page.getByRole("button", { name: `Play ${label}` }).click();
    await expect.poll(() => time(label)).toBeGreaterThan(0.2);
    await page.getByRole("button", { name: `Pause ${label}` }).click();
    await position(label).fill("1.5");
    await expect.poll(() => page.locator("video").evaluate((el: HTMLVideoElement) => el.currentTime)).toBeCloseTo(1.5, 1);
    await page.getByRole("button", { name: `Comment on this moment of ${label}` }).click();
    await expect.poll(() => page.getByLabel("Answer in your own words").inputValue()).toBe("At 0:01.5: ");
    await shot("card-video");
  });
});

describe("a storyboard in a plan", () => {
  it("shows its shots as pictures that open live", async () => {
    await open("planning", 360);
    const shotOf = (name: string, title: string, colour: string) => ({ name, title, kind: "scene", tags: [], path: "", files: [], choices: [], created: "2026-12-22T10:00:00.000Z", updated: "2026-12-22T10:00:00.000Z", pictureUri: `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="${colour}"/></svg>`)}` });
    const phase = { id: "p1", title: "Block the shots", status: "in_progress", steps: [{ id: "s1", title: "Wide", status: "in_progress" }], notes: [], docs: [], blocks: [{ id: "b", kind: "storyboard", body: "Two shots, one move.", library: ["wide", "push", "lost"] }] };
    await expect.poll(async () => (await sent("ready")).length).toBeGreaterThan(0);
    await post({ type: "planning_state", document: { plans: [{ id: "plan", title: "Opening sequence", status: "active", activePhaseId: "p1", phases: [phase], blocks: [], docs: [], notes: [], createdAt: "", updatedAt: "" }], todoRuns: [] }, library: { wide: shotOf("wide", "1. Wide", "#22303c"), push: shotOf("push", "2. Push in", "#5c2d2d") } });
    await page.locator(".library-strip [data-item='push']").waitFor();
    expect(await page.locator(".library-gone").allTextContents()).toEqual(["lost"]);
    await shot("plan-storyboard");
    await page.locator(".library-strip [data-item='wide']").click();
    await post({ type: "library_preview", name: "wide", preview: scene, projectCss: "" });
    await page.getByRole("dialog", { name: "1. Wide" }).waitFor();
    await expect.poll(() => time("1. Wide"), { timeout: 15_000 }).toBeGreaterThan(0.2);
    await shot("plan-storyboard-open");
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "detached" });
  });
});

describe("the Assets page", () => {
  const item = (name: string, extra: Partial<LibraryPageItem> = {}): LibraryPageItem => ({
    name, title: name, kind: "interface", tags: [], path: `.blacksite/library/${name}`, files: [], choices: [],
    created: "2026-12-20T10:00:00.000Z", updated: "2026-12-22T10:00:00.000Z", ...extra,
  });
  const picture = (colour: string) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="320" height="180" fill="${colour}"/></svg>`)}`;
  const at = "2026-12-22T10:00:00.000Z";
  const items = [
    item("opening-slow", { title: "Slow opening", kind: "scene", about: "A long push in on the lighthouse, then an orbit.", pictureUri: picture("#22303c"), source: ".blacksite/library/opening-slow/source.tsx", choices: [{ question: "Which opening?", outcome: "chosen", at, note: "Slow at 0:06.0 (Orbit): too fast", beside: ["Quick opening"] }] }),
    item("opening-quick", { title: "Quick opening", kind: "scene", pictureUri: picture("#5c2d2d"), choices: [{ question: "Which opening?", outcome: "passed", at }] }),
    item("door", { title: "Heavy door", kind: "sound", files: [{ name: "Door", path: "assets/sfx/door.wav" }] }),
    item("rig", { title: "rig", kind: "kit", about: "Camera moves shared by every shot.", exports: ["orbit", "pushIn"], path: ".blacksite/library/rig.ts", source: ".blacksite/library/rig.ts" }),
  ];

  async function show(width: number): Promise<void> {
    await open("library", width);
    await expect.poll(async () => (await sent("ready")).length).toBeGreaterThan(0);
    await post({ type: "library_state", items, workspace: true });
    await page.locator(".library-card").first().waitFor();
  }
  const cards = () => page.locator(".library-card").evaluateAll((all) => all.map((el) => (el as HTMLElement).dataset["item"]));

  it("shows what was kept, with what was passed over out of the way", async () => {
    await show(300);
    expect(await cards()).toEqual(["opening-slow", "door", "rig"]);
    expect(await page.locator("[data-item='opening-slow']").getByLabel("You chose this").count()).toBe(1);
    await shot("library-300");
    await page.getByRole("button", { name: "Show 1 option you did not choose" }).click();
    expect(await cards()).toEqual(["opening-slow", "opening-quick", "door", "rig"]);
    await page.getByLabel("Search assets").fill("pushin");
    await expect.poll(cards).toEqual(["rig"]);
    await page.getByLabel("Search assets").fill("");
    // Nothing on the page may be wider than the narrowest sidebar.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(300);
  });

  it("plays an item, says what was decided, and hands it to the chat", async () => {
    await show(420);
    await page.locator("[data-item='opening-slow']").click();
    await expect.poll(() => sent("library_show")).toEqual([{ type: "library_show", name: "opening-slow" }]);
    await post({ type: "library_preview", name: "opening-slow", preview: scene, projectCss: "" });
    await expect.poll(() => time("Slow opening"), { timeout: 15_000 }).toBeGreaterThan(0.2);
    await page.getByText("“Slow at 0:06.0 (Orbit): too fast”").waitFor();
    await page.getByText("library/opening-slow", { exact: true }).waitFor();
    // There is no answer to comment into here.
    expect(await page.getByRole("button", { name: /Comment on this moment/ }).count()).toBe(0);
    await shot("library-detail");
    await page.getByRole("button", { name: "Use in chat" }).click();
    await page.getByRole("button", { name: "Remove from the library" }).click();
    expect(await sent("library_use")).toEqual([{ type: "library_use", name: "opening-slow" }]);
    expect(await sent("library_remove")).toEqual([{ type: "library_remove", name: "opening-slow" }]);
    // Removed by the host: the page goes back to the rest by itself.
    await post({ type: "library_state", items: items.slice(1), workspace: true });
    await expect.poll(cards).toEqual(["door", "rig"]);
  });

  it("says why an item cannot be shown, and shows a module as its code", async () => {
    await show(900);
    await shot("library-wide");
    await page.locator("[data-item='door']").click();
    await post({ type: "library_preview", name: "door", problem: "\"door\" shows assets/sfx/door.wav, which is no longer in the project." });
    await page.getByText("no longer in the project").waitFor();
    await page.getByRole("button", { name: "Back to all" }).click();
    await page.locator("[data-item='rig']").click();
    await post({ type: "library_preview", name: "rig", preview: { type: "code", content: "export const orbit = 1;", language: "ts" } });
    // Drawn as code once the renderer has loaded, not left as the text it was written in.
    await page.locator("pre code", { hasText: "export const orbit" }).waitFor();
    expect(await page.getByText("```").count()).toBe(0);
    await page.getByText("orbit, pushIn").waitFor();
    await shot("library-module");
  });
});
