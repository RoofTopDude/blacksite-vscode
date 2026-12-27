import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "playwright-core";
import { ChromiumRunner } from "../../src/chromium-runner.js";
import { renderPreview } from "../../src/preview-render.js";
import { preparePreview } from "../../src/question-previews.js";
import type { PreviewDirection } from "../../src/shared/preview-direction.js";
import { answerForAgent, describeAnswer, readAnswer, type QCardPreview, type QCardQuestion, type QuestionAnswer } from "../../src/shared/questions.js";

/* Directing a scene by hand on a card: real pointer movement on the picture, and then the numbers
   that reach the agent, drawn again by the host, have to give back the picture the user left. */

type Sent = { type?: string; [key: string]: unknown };
const root = path.resolve("out/webview");
const workspace = path.resolve(`.tmp-preview-hands-${process.pid}`);
const keep = process.env["KEEP_PREVIEWS"];
const chrome = process.platform === "win32"
  ? ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find(fs.existsSync)
  : undefined;

const PLACE = `
const scene = new THREE.Scene(); scene.background = new THREE.Color("#31465a");
scene.add(new THREE.HemisphereLight("#ffffff", "#445566", 2.5));
const put = (geometry, colour, x, y, z) => { const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: colour, roughness: 0.6 })); mesh.position.set(x, y, z); scene.add(mesh); return mesh; };
put(new THREE.BoxGeometry(9, 0.2, 9), "#6d7a62", 0, -0.1, 0);
const hero = put(new THREE.BoxGeometry(1, 1.6, 1), "#d79b5b", 0, 0.8, 0);
put(new THREE.SphereGeometry(0.4, 32, 16), "#b04040", 1.6, 0.4, 0.8);
put(new THREE.ConeGeometry(0.5, 1.4, 32), "#4a86c0", -1.7, 0.7, -0.6);
const camera = new THREE.PerspectiveCamera(40, 16 / 9, 0.1, 80);
const SHOTS = [{ name: "Wide", at: 0 }, { name: "Reveal", at: 2 }];
const film_it = (t) => { camera.position.set(Math.sin(t / 3) * 6, 1.8, Math.cos(t / 3) * 6); camera.lookAt(0, 0.8, 0); };`;
/** Nothing here mentions the camera to the stage. */
const PLAIN = `import * as THREE from "three"; import { stage } from "blacksite/stage"; ${PLACE}
const renderer = new THREE.WebGLRenderer({ antialias: true });
stage({ duration: 6, shots: SHOTS, view: renderer.domElement,
  resize: ({ width, height, pixelRatio }) => { renderer.setPixelRatio(pixelRatio); renderer.setSize(width, height); camera.aspect = width / height; camera.updateProjectionMatrix(); },
  draw: (t) => { film_it(t); renderer.render(scene, camera); } });`;
const FILM = `import * as THREE from "three/webgpu"; import { stage } from "blacksite/stage"; import { film } from "blacksite/look"; ${PLACE}
stage({ duration: 6, shots: SHOTS, controls: { sky: { label: "Sky", min: 0, max: 6, value: 2.5 }, turn: { min: 0, max: 360, value: 0, step: 5, unit: "°" } },
  ...film({ scene, camera, webgl: true, grain: 0, update: (t, { controls }) => { film_it(t); scene.children[0].intensity = controls.sky; hero.rotation.y = controls.turn * Math.PI / 180; } }) });`;

let browser: Browser;
let page: Page;
let server: http.Server;
let runner: ChromiumRunner;
let plain: QCardPreview;
let filmed: QCardPreview;
let turn = 0;

const post = (message: Sent): Promise<void> => page.evaluate((m) => window.postMessage(m, "*"), message);
const sent = (type: string): Promise<Sent[]> => page.evaluate((wanted) => (window as unknown as { __messages: Sent[] }).__messages.filter((message) => message.type === wanted), type);
const position = (label: string) => page.getByRole("slider", { name: `Position in ${label}` });
const time = async (label: string): Promise<number> => Number(await position(label).inputValue());
const save = (name: string, picture: Buffer): void => { if (keep) fs.writeFileSync(path.join(keep, name), picture); };
const shot = async (name: string): Promise<void> => { if (keep) save(`${name}.png`, await page.screenshot()); };

async function ask(question: QCardQuestion): Promise<string> {
  const id = `turn-${++turn}`;
  const toolCallId = `question-${turn}`;
  await post({ type: "stream_start", id });
  await post({ type: "stream_tool_call", id, toolCallId, toolName: "question_card", input: { questions: [question] } });
  await post({ type: "stream_question_card", id, toolCallId, questions: [question] });
  await page.locator(".question-form").waitFor();
  return toolCallId;
}
const which = (preview: QCardPreview, extra: Partial<QCardQuestion> = {}): QCardQuestion => ({ question: "Which opening?", options: [{ key: "a", label: "Slow", preview }, { key: "b", label: "None" }], ...extra });

/** Hold a scene still at a moment. */
async function stop(label: string, at: number): Promise<void> {
  await page.getByRole("button", { name: `Pause ${label}` }).click({ timeout: 20_000 });
  await position(label).fill(String(at));
  await expect.poll(() => time(label)).toBeCloseTo(at, 1);
}
/** Drag across the picture, from its middle, by shares of its height. */
async function drag(across: number, down: number, button: "left" | "right" = "left"): Promise<void> {
  const box = (await page.locator("iframe").last().boundingBox())!;
  const from = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await page.mouse.move(from.x, from.y);
  await page.mouse.down({ button });
  await page.mouse.move(from.x + across * box.height, from.y + down * box.height, { steps: 8 });
  await page.mouse.up({ button });
}
async function answered(toolCallId: string, question: QCardQuestion): Promise<QuestionAnswer> {
  await page.getByRole("button", { name: "Answer", exact: true }).click();
  await expect.poll(async () => (await sent("question_card_answer")).some((message) => message.toolCallId === toolCallId)).toBe(true);
  return readAnswer(question, (await sent("question_card_answer")).find((message) => message.toolCallId === toolCallId)!.answer)!;
}
/** What the card shows, without the edges, where the sizes of the two pictures round differently. */
async function difference(card: Buffer, drawn: string): Promise<number> {
  return page.evaluate(async ([a, b]) => {
    const pixels = async (url: string): Promise<Uint8ClampedArray> => {
      const image = await createImageBitmap(await (await fetch(url)).blob());
      const canvas = new OffscreenCanvas(160, 90);
      const pen = canvas.getContext("2d")!;
      pen.drawImage(image, 0, 0, 160, 90);
      return pen.getImageData(4, 4, 152, 82).data;
    };
    const [one, two] = await Promise.all([pixels(a!), pixels(b!)]);
    let sum = 0;
    for (let i = 0; i < one.length; i++) sum += Math.abs(one[i]! - two[i]!);
    return sum / one.length / 255;
  }, [`data:image/png;base64,${card.toString("base64")}`, drawn]);
}
const onCard = (): Promise<Buffer> => page.locator("iframe").last().screenshot();
/** The card once it has drawn something else than `before` and come to rest. However long that
 *  takes: without a graphics card one picture of a scene can take seconds. */
async function redrawn(before: Buffer): Promise<Buffer> {
  const url = (picture: Buffer): string => `data:image/png;base64,${picture.toString("base64")}`;
  let last = before;
  await expect.poll(async () => {
    const now = await onCard();
    const settled = await difference(before, url(now)) > 0.01 && await difference(last, url(now)) < 0.002;
    last = now;
    return settled;
  }, { timeout: 20_000, interval: 200 }).toBe(true);
  return last;
}
/** The host's picture, from the numbers alone. */
async function drawnAgain(content: string, direction: PreviewDirection | undefined, at: number): Promise<string> {
  const drawn = await renderPreview(runner, { type: "script", content, direction, moments: [at], width: 640 }, { workspaceRoot: workspace });
  expect(drawn.error).toBeUndefined();
  return drawn.still!;
}

beforeAll(async () => {
  if (!fs.existsSync(path.join(root, "webview.js"))) throw new Error("Run npm run build before npm run test:browser.");
  fs.mkdirSync(workspace, { recursive: true });
  if (keep) fs.mkdirSync(keep, { recursive: true });
  runner = new ChromiumRunner();
  const prepared = async (content: string): Promise<QCardPreview> => {
    const preview: QCardPreview = { type: "script", content };
    expect(await preparePreview(preview, { workspaceRoot: workspace, runner })).toBeNull();
    return preview;
  };
  [plain, filmed] = await Promise.all([prepared(PLAIN), prepared(FILM)]) as [QCardPreview, QCardPreview];
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture");
    if (url.pathname === "/") {
      res.setHeader("content-type", "text/html");
      // The page itself reads pictures back to compare them, which the real policy has no need of.
      res.end(fs.readFileSync(path.join(root, "shell.html"), "utf8").replace("connect-src", "connect-src data:")
        .replaceAll("{{cspSource}}", "'self'").replaceAll("{{nonce}}", "testnonce")
        .replaceAll("{{fontsBase}}", "/fonts").replaceAll("{{scriptUri}}", "/webview.js"));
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
  await runner?.dispose();
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  fs.rmSync(workspace, { recursive: true, force: true });
});

beforeEach(async () => {
  await page.setViewportSize({ width: 420, height: 900 });
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}/`);
  await page.getByRole("button", { name: "Settings", exact: true }).waitFor();
});

describe("a scene on a card, set by hand", () => {
  it("gives the agent the framing the user left, though the scene never mentioned its camera", async () => {
    const question = which(plain);
    const id = await ask(question);
    await stop("Slow", 3);
    const before = await onCard();
    const camera = page.getByRole("button", { name: "Move the camera of Slow" });
    await camera.click();
    await page.getByRole("group", { name: "Camera of Slow" }).waitFor();
    await expect.poll(() => page.getByLabel("Lens").isEnabled()).toBe(true);
    // Taking hold of it changes nothing, and is not an answer.
    expect(await page.getByRole("radio", { name: /Slow/ }).getAttribute("aria-checked")).toBe("false");
    await drag(0.5, 0.2);
    await page.mouse.wheel(0, -300);
    await drag(0.1, -0.05, "right");
    await shot("hands-taken");
    await page.getByRole("radio", { name: /Slow/, checked: true }).waitFor();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    const left = await redrawn(before);
    save("hands-card.png", left);
    const answer = await answered(id, question);
    expect(answer).toMatchObject({ keys: ["a"], directions: [{ key: "a", direction: { cameras: [{ shot: "Reveal", from: { at: [expect.any(Number), expect.any(Number), expect.any(Number)] } }] } }] });
    const { direction } = answer.directions![0]!;
    expect(direction.time).toBeCloseTo(3, 1);
    const again = await drawnAgain(PLAIN, direction, 3);
    save("hands-again.jpg", Buffer.from(again.split(",")[1]!, "base64"));
    expect(await difference(before, again)).toBeGreaterThan(0.05);
    expect(await difference(left, again)).toBeLessThan(0.012);
    expect(describeAnswer(question, answer)).toBe("Slow — camera set by hand (Reveal)");
    expect(answerForAgent(question, answer)).toMatchObject({ selectedLabels: ["Slow"], setByHand: [{ option: "Slow", cameras: direction.cameras }] });
  }, 40_000);

  it("moves between a start and an end, with the lens and the scene's own sliders", async () => {
    const question = which(filmed);
    const id = await ask(question);
    await stop("Slow", 2.5);
    await page.getByRole("button", { name: "Move the camera of Slow" }).click();
    await expect.poll(() => page.getByLabel("Lens").isEnabled()).toBe(true);
    await drag(-0.3, 0);
    await page.getByRole("button", { name: "End", exact: true }).click();
    await expect.poll(() => time("Slow")).toBeGreaterThan(5.9);
    await page.waitForTimeout(150);
    await page.mouse.wheel(0, 400);
    await page.getByLabel("Lens").fill("70");
    await page.getByText("It moves from Start to End.").waitFor();
    await shot("hands-film");
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await page.getByRole("button", { name: "Adjust Slow" }).click();
    await page.getByRole("slider", { name: "Sky" }).fill("5");
    await page.getByRole("slider", { name: "turn" }).fill("35");
    await shot("hands-sliders");
    await page.keyboard.press("Escape");
    const atEnd = await onCard();
    await position("Slow").fill("4");
    const left = await redrawn(atEnd);
    save("hands-film-card.png", left);
    const answer = await answered(id, question);
    const { direction } = answer.directions![0]!;
    expect(direction.controls).toEqual({ sky: 5, turn: 35 });
    expect(direction.cameras).toHaveLength(1);
    expect(direction.cameras![0]!.to!.fov).toBeCloseTo(19.5, 0);
    const again = await drawnAgain(FILM, direction, 4);
    save("hands-film-again.jpg", Buffer.from(again.split(",")[1]!, "base64"));
    expect(await difference(left, again)).toBeLessThan(0.02);
    expect(await difference(left, await drawnAgain(FILM, undefined, 4))).toBeGreaterThan(0.05);
    // The other shot is still filmed as it was written.
    expect(await difference(Buffer.from((await drawnAgain(FILM, undefined, 1)).split(",")[1]!, "base64"), await drawnAgain(FILM, { cameras: direction.cameras }, 1))).toBeLessThan(0.004);
  }, 60_000);

  it("puts the camera back, and is worked from the keyboard", async () => {
    const question = which(plain);
    const id = await ask(question);
    await stop("Slow", 1);
    const before = await onCard();
    await page.getByRole("button", { name: "Move the camera of Slow" }).click();
    await expect.poll(() => page.getByLabel("Lens").isEnabled()).toBe(true);
    const pad = page.frameLocator("iframe").getByRole("application");
    await pad.focus();
    for (const key of ["ArrowLeft", "ArrowLeft", "ArrowUp", "Shift+ArrowRight", "+"]) await page.keyboard.press(key);
    await page.getByRole("radio", { name: /Slow/, checked: true }).waitFor();
    await page.getByRole("button", { name: "Put the camera back" }).click();
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await page.waitForTimeout(200);
    expect(await difference(before, `data:image/png;base64,${(await onCard()).toString("base64")}`)).toBeLessThan(0.002);
    expect(await answered(id, question)).toEqual({ keys: ["a"] });
  }, 40_000);

  it("is one draft on the card and at full size", async () => {
    const question = which(plain);
    const id = await ask(question);
    await stop("Slow", 3);
    await page.locator(".group\\/preview").first().hover();
    await page.getByRole("button", { name: "View Slow full size" }).click();
    const large = page.getByRole("dialog", { name: "Slow" });
    await large.getByRole("button", { name: "Pause Slow" }).click({ timeout: 20_000 });
    await large.getByRole("slider", { name: "Position in Slow" }).fill("3");
    await large.getByRole("button", { name: "Move the camera of Slow" }).click();
    await expect.poll(() => large.getByLabel("Lens").isEnabled()).toBe(true);
    await drag(0.4, 0.1);
    await shot("hands-full-size");
    await large.getByRole("button", { name: "Comment on this moment of Slow" }).click();
    await large.waitFor({ state: "detached" });
    await page.keyboard.type("this one");
    await page.waitForTimeout(300);
    const left = await onCard();
    const answer = await answered(id, question);
    expect(answer).toMatchObject({ keys: ["a"], text: "Slow at 0:03.0 (Reveal): this one" });
    expect(await difference(left, await drawnAgain(PLAIN, answer.directions![0]!.direction, 3))).toBeLessThan(0.012);
  }, 40_000);

  it("shows a picture at once, and the scenes one after another", async () => {
    expect(filmed.poster).toMatch(/^data:image\/jpeg/);
    await ask({ question: "Which light?", options: ["One", "Two", "Three"].map((label) => ({ key: label, label, preview: filmed })) });
    expect(await page.locator(".preview-poster").count()).toBe(3);
    expect(await page.locator("iframe").count()).toBe(1);
    await shot("hands-posters");
    await expect.poll(() => page.locator("iframe").count(), { timeout: 30_000 }).toBe(3);
    await expect.poll(() => page.locator(".preview-poster-over").count(), { timeout: 30_000 }).toBe(3);
  }, 60_000);
});
