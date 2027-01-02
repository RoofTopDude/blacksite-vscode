import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freshLook, type FreshLookProvider } from "../../src/agent/fresh-look.js";
import { ChromiumRunner } from "../../src/chromium-runner.js";
import { renderPreview, type PreviewRenderRequest } from "../../src/preview-render.js";
import { madeThings } from "../../scripts/eval-made-things.mjs";
import { clipVideo } from "../../src/video/clip-video.js";
import { forEditor } from "../../src/video/playable.js";
import { withVideos } from "../../src/video/video-files.js";
import { png, record } from "./helpers/recording.js";

/* A recording as numbered pictures with its sound, which is how engines and test tools write one.
   Each has one fault, and the agent is not told where: what comes back has to say it. */

const workspace = path.resolve(`.tmp-recordings-${process.pid}`);
const at = (name: string): string => path.join(workspace, name);
const runner = new ChromiumRunner();
const keep = process.env["KEEP_PREVIEWS"];

async function look(name: string, content: string, more: Partial<PreviewRenderRequest> = {}) {
  const seen = await renderPreview(runner, { type: "video", content, ...more }, { workspaceRoot: workspace });
  if (keep && seen.dataUrl) {
    fs.mkdirSync(keep, { recursive: true });
    fs.writeFileSync(path.join(keep, `${name}.jpg`), Buffer.from(seen.dataUrl.split(",")[1]!, "base64"));
  }
  expect(seen.error).toBeUndefined();
  return seen;
}

const across = (frame: number): number => 10 + frame * 2;

beforeAll(() => { fs.mkdirSync(workspace, { recursive: true }); });
afterAll(async () => {
  await runner.dispose();
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("a recording in numbered pictures", () => {
  it("is watched and heard, and a good one has nothing said against it", async () => {
    record(at("good"), { frames: 100, fps: 20, x: across, sound: () => 0.3 });
    const seen = await look("good", "good");
    expect(seen.facts).toMatchObject({ duration: 5, fps: 20, width: 320, height: 180, video: "pictures" });
    expect(seen.moments?.length).toBe(6);
    expect(seen.sound?.seconds).toBeCloseTo(5, 1);
    expect(seen.findings).toBeUndefined();
  }, 60_000);

  it("says where a picture flashes, jumps, or stops moving", async () => {
    record(at("flash"), { frames: 90, fps: 30, x: across, repaint: (frame) => (frame === 41 ? () => [250, 250, 250] : undefined) });
    const flash = await look("flash", "flash");
    expect(flash.findings?.join("\n")).toMatch(/single frame does not belong .* at 1\.37s/);
    expect(flash.moments?.map(({ shot }) => shot)).toContain("a frame that does not belong");

    record(at("stuck"), { frames: 160, fps: 20, x: (frame) => across(Math.min(frame, 40) + Math.max(0, frame - 120)) });
    expect((await look("stuck", "stuck", { fps: 20 })).findings).toEqual(["Nothing visibly moves from 2s to 6s."]);

    // The whole ground changes under it, as when a camera is put somewhere else.
    record(at("jump"), { frames: 90, fps: 30, x: across, repaint: (frame) => (frame >= 45 ? (x, y) => (x >= across(frame) && x < across(frame) + 40 && y > 70 ? [30, 30, 30] : [150, 160, 170]) : undefined) });
    const jump = await look("jump", "jump");
    expect(jump.findings?.join("\n")).toContain("The picture jumps at 1.5s");
    expect(jump.moments?.map(({ shot }) => shot)).toEqual(expect.arrayContaining(["before the jump", "after the jump"]));
  }, 90_000);

  it("says when an animation is updated less often than it is drawn", async () => {
    record(at("stutter"), { frames: 120, fps: 60, x: (frame) => 10 + Math.floor(frame / 6) * 12 });
    expect((await look("stutter", "stutter", { fps: 60 })).findings?.join("\n")).toMatch(/updated only about (?:9\.\d|10(?:\.\d)?) times a second/);
  }, 60_000);

  it("says what is wrong with the sound", async () => {
    record(at("loud"), { frames: 60, fps: 20, x: across, sound: () => 1.6 });
    expect((await look("loud", "loud")).findings?.join("\n")).toMatch(/clip/i);
  }, 60_000);

  it("shows a small part from the picture's own pixels, and two versions side by side", async () => {
    // One row of three pixels is missing from a grid: nothing to see at a third of the size.
    const grid = (broken: boolean) => png(1920, 1080, (x, y) => (x % 8 < 2 && !(broken && y > 500 && y < 503 && x > 1200 && x < 1210) ? [220, 220, 220] : [40, 40, 44]));
    fs.writeFileSync(at("before.png"), grid(false));
    fs.writeFileSync(at("after.png"), grid(true));
    const close = await look("close", "after.png", { type: "image", close: [{ x: 0.6, y: 0.44, width: 0.08 }] });
    expect(close.moments?.[0]?.shot).toContain("154 px of 1920");
    const pair = await look("against", "after.png", { type: "image", against: "before.png", close: [{ x: 0.6, y: 0.44, width: 0.08 }] });
    expect(pair.moments?.map(({ shot }) => shot?.split(" · ")[0])).toEqual(["earlier", "now"]);

    record(at("slower"), { frames: 100, fps: 20, x: (frame) => 10 + frame, sound: () => 0.3 });
    const compared = await look("versions", "slower", { against: "good", moments: ["0", "4"] });
    expect(compared.differs).toHaveLength(2);
    expect(compared.differs![0]!.share).toBeLessThan(0.01);
    expect(compared.differs![1]!.share).toBeGreaterThan(0.05);
    expect((await look("same", "good", { against: "good" })).findings).toContain("Nothing visibly differs between the two at these moments.");
  }, 90_000);

  it("spreads the pictures over a stretch, to follow a movement", async () => {
    expect((await look("stretch", "good", { moments: ["1-2"] })).moments?.map(({ time }) => time)).toEqual([1, 1.091, 1.182, 1.273, 1.364, 1.455, 1.545, 1.636, 1.727, 1.818, 1.909, 2]);
  }, 60_000);

  it("becomes a video file, with its sound", async () => {
    const made = await clipVideo(runner, { output: at("good.mp4"), parts: [{ file: at("good"), from: 1, to: 3 }] });
    expect(made).toMatchObject({ ok: true, width: 320, height: 180, fps: 20, sound: true });
    expect(await withVideos(runner, [at("good.mp4")], undefined, (videos) => videos.facts(0))).toMatchObject({ duration: 2, video: "avc" });
    const card = await forEditor(runner, workspace, at("good"));
    expect("file" in card && card.file.endsWith(".mp4")).toBe(true);
    expect(await forEditor(runner, workspace, at("good"))).toEqual(card);
  }, 90_000);

  it("says what is missing instead of guessing", async () => {
    fs.mkdirSync(at("empty"), { recursive: true });
    const render = (content: string) => renderPreview(runner, { type: "video", content }, { workspaceRoot: workspace });
    expect((await render("empty")).error).toMatch(/holds no numbered pictures/);
    fs.cpSync(at("good"), at("cut"), { recursive: true });
    fs.truncateSync(at("cut/shot00000050.png"), 200);
    expect((await render("cut")).error).toMatch(/Picture 51 of 100 cannot be read/);
  }, 60_000);

  it("is shown to somebody who took no part, with what was measured and nothing else", async () => {
    let given: { prompt: string; picture: { mediaType: string; data: string } } | undefined;
    const weak = { where: "stuck", what: "nothing happens for four seconds", why: "one stops watching", better: "something has to move" };
    const freshLookProvider: FreshLookProvider = {
      enabled: () => true, requests: () => ["make it gripping"],
      look: async (_system, prompt, picture) => { given = { prompt, picture }; return { text: JSON.stringify({ impression: "A square", weakest: [weak] }), cost: "about $0.01" }; },
    };
    const host = { opts: { workspaceRoot: workspace, browserRunner: runner, freshLookProvider }, browserUnavailable: () => false };
    const answer = await freshLook(host as never, { payload: { target: "A gripping film", captures: ["stuck", "after.png"] } } as never);
    expect(answer).toMatchObject({ ok: true, weakest: [weak], cost: "about $0.01" });
    expect(given!.prompt).toContain("stuck: Nothing visibly moves from");
    if (keep) fs.writeFileSync(path.join(keep, "fresh.jpg"), Buffer.from(given!.picture.data, "base64"));
    expect(given!.picture.data.length).toBeGreaterThan(10_000);
  }, 60_000);

  it("finds what the look-and-listen evaluation planted in its film", async () => {
    const files = Object.entries(madeThings()).filter(([name]) => name.startsWith("film/"));
    fs.mkdirSync(at("film"), { recursive: true });
    for (const [name, contents] of files) fs.writeFileSync(at(name), contents);
    expect((await look("film", "film", { fps: 20 })).findings).toEqual(["A single frame does not belong between its neighbours at 7.35s."]);
  }, 60_000);

  const engine = process.env["GODOT_RECORDING"];
  it.skipIf(!engine)("reads what a real engine wrote", async () => {
    fs.cpSync(engine!, at("engine"), { recursive: true });
    const seen = await look("engine", "engine");
    console.log(JSON.stringify({ facts: seen.facts, motion: seen.motion, findings: seen.findings }, null, 1));
    expect(seen.facts).toMatchObject({ fps: 10 });
  }, 60_000);
});
