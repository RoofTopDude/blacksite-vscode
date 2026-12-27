import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChromiumRunner } from "../../src/chromium-runner.js";
import { exportPreview } from "../../src/preview-export.js";
import { buildSandboxPreview, renderPreview } from "../../src/preview-render.js";
import { preparePreview } from "../../src/question-previews.js";
import type { QCardPreview } from "../../src/shared/questions.js";
import { clipVideo } from "../../src/video/clip-video.js";
import { forEditor } from "../../src/video/playable.js";
import { withVideos } from "../../src/video/video-files.js";
import { lookAtDrawing } from "../../src/visuals/drawing.js";

/* What the agent is shown of its own charts, diagrams and videos, and cutting a video. In a real
   browser: sizes, text and frames are only true there. */

const workspace = path.resolve(`.tmp-visuals-${process.pid}`);
const runner = new ChromiumRunner();
const keep = process.env["KEEP_PREVIEWS"];
function save(name: string, dataUrl: string | undefined): void {
  if (!keep || !dataUrl) return;
  fs.mkdirSync(keep, { recursive: true });
  fs.writeFileSync(path.join(keep, `${name}.${dataUrl.startsWith("data:image/png") ? "png" : "jpg"}`), Buffer.from(dataUrl.split(",")[1]!, "base64"));
}

/** Twelve seconds in which the brightness of the picture says what time it is, with a tone. */
const CLOCK = `
import { stage } from "blacksite/stage";
stage({
  duration: 12, fps: 25, aspect: 2, shots: [{ name: "Dark", at: 0 }, { name: "Bright", at: 6 }],
  draw(t, { canvas, width, height, pixelRatio }) {
    const pen = canvas.getContext("2d");
    pen.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    const level = Math.round(20 + t * 18);
    pen.fillStyle = "rgb(" + level + "," + level + "," + level + ")";
    pen.fillRect(0, 0, width, height);
    pen.fillStyle = "#c00"; pen.font = "600 40px sans-serif"; pen.fillText(t.toFixed(2), 20, 60);
  },
  sound(ctx, out) { const o = ctx.createOscillator(); const g = ctx.createGain(); g.gain.value = 0.2; o.connect(g).connect(out); o.start(0); o.stop(12); },
});`;
/** What time the picture says it is, from its brightness in a corner away from the numbers. */
const timeIn = async (videos: { document: { evaluate(expression: string): Promise<unknown> } }, url: string): Promise<number> => {
  const level = await videos.document.evaluate(`new Promise(function (done) { var i = new Image(); i.onload = function () { var c = document.createElement("canvas"); c.width = i.width; c.height = i.height; var p = c.getContext("2d"); p.drawImage(i, 0, 0); done(p.getImageData(i.width - 12, i.height - 12, 1, 1).data[0]); }; i.src = ${JSON.stringify(url)}; })`) as number;
  return (level - 20) / 18;
};

beforeAll(() => { fs.mkdirSync(path.join(workspace, "media"), { recursive: true }); });
afterAll(async () => {
  await runner.dispose();
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const boxes = (count: number): string => `flowchart LR\n${Array.from({ length: count }, (_, index) => `  n${index}[Service number ${index}] --> n${index + 1}[Service number ${index + 1}]`).join("\n")}`;

describe("looking at charts and diagrams", () => {
  it("draws a chart at the size of the chat and returns what it was warned about", async () => {
    fs.writeFileSync(path.join(workspace, "latency.csv"), `day,p95,region\n${Array.from({ length: 40 }, (_, index) => `2026-01-${String(1 + (index % 28)).padStart(2, "0")},${100 + index},${index < 28 ? "eu" : "us"}`).join("\n")}`);
    const seen = await lookAtDrawing(runner, "chart", JSON.stringify({ type: "line", title: "p95 latency", x: "day", y: "p95", series: "region", file: "latency.csv", colour: "red" }), { workspaceRoot: workspace });
    if (!seen.ok) throw new Error(seen.error);
    save("chart", seen.dataUrl);
    expect(seen).toMatchObject({ engine: "chart", width: 420 });
    expect(seen.smallestText).toBeGreaterThanOrEqual(9);
    expect(seen.findings?.join(" ")).toContain("colour");
  });

  it("says when a Mermaid diagram is far wider than the chat, and nothing about one that fits", async () => {
    const [wide, small] = await Promise.all([lookAtDrawing(runner, "diagram", boxes(12)), lookAtDrawing(runner, "diagram", "flowchart TD\n a[Client] --> b[Server]")]);
    if (!wide.ok || !small.ok) throw new Error("not drawn");
    save("wide", wide.dataUrl);
    expect(wide.width).toBeGreaterThan(1_500);
    expect(wide.findings?.[0]).toMatch(/px wide, and the chat is about 420px/);
    expect(small.findings).toBeUndefined();
  });

  it("draws the same shape as a `diagram` block without needing to scroll", async () => {
    const nodes = Array.from({ length: 13 }, (_, index) => ({ id: `n${index}`, label: `Service number ${index}` }));
    const seen = await lookAtDrawing(runner, "diagram", JSON.stringify({ nodes, links: nodes.slice(1).map((node, index) => [`n${index}`, node.id]) }));
    if (!seen.ok) throw new Error(seen.error);
    expect(seen).toMatchObject({ engine: "diagram", width: 420 });
    expect(seen.findings).toBeUndefined();
  });

  it("says what is wrong with the layout of a page", async () => {
    const seen = await renderPreview(runner, { type: "html", content: `<p style="font-size:7px;margin:0">Tiny words</p><div style="width:120px;overflow:hidden;white-space:nowrap">A long label that is cut short</div><p style="color:#333;background:#222;margin:0">Faint words</p><div style="white-space:nowrap;width:900px"><span style="margin-left:300px">Runs far off the right</span></div><div style="width:90px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">Shortened on purpose here</div>` }, { workspaceRoot: workspace });
    const said = seen.findings!.join("\n");
    expect(said).toMatch(/too small to read here: "Tiny words" \(7/);
    expect(said).toMatch(/cut off: "A long label/);
    expect(said).toMatch(/"Faint words" \(contrast 1/);
    expect(said).toMatch(/runs off the page: "Runs far off/);
    expect(said).not.toContain("on purpose");
  });
});

describe("video files", () => {
  const video = path.join(workspace, "media", "clock.mp4");
  beforeAll(async () => {
    const built = await buildSandboxPreview(workspace, { type: "script", content: CLOCK });
    if (!built.ok) throw new Error(built.error);
    const made = await exportPreview(runner, built, { file: video, width: 640 }, {});
    if (!made.ok) throw new Error(made.error);
  }, 60_000);

  it("shows exactly the moments asked for", async () => {
    const times = [0.4, 3.32, 7.8, 11.6];
    const found = await withVideos(runner, [video], undefined, async (videos) => {
      const pictures = await videos.frames(0, times, 640);
      return { facts: await videos.facts(0), at: await Promise.all(pictures.map((picture) => timeIn(videos, picture))) };
    });
    expect(found.facts).toMatchObject({ width: 640, height: 320, fps: 25, video: "avc" });
    expect(found.facts.duration).toBeCloseTo(12, 1);
    found.at.forEach((time, index) => expect(Math.abs(time - times[index]!)).toBeLessThan(0.12));
  });

  it("is looked at like a scene, with its sound measured", async () => {
    const seen = await renderPreview(runner, { type: "video", content: "media/clock.mp4", moments: [1, "50%"] }, { workspaceRoot: workspace });
    save("video", seen.dataUrl);
    expect(seen).toMatchObject({ ok: true, timeline: { kind: "scene", sound: true }, moments: [{ time: 1 }, { time: 6 }] });
    expect(seen.sound?.peakDb).toBeLessThan(-6);
  });

  it("cuts a part that begins and ends where it was asked to, with its sound", async () => {
    const out = path.join(workspace, "media", "cut.mp4");
    const made = await clipVideo(runner, { output: out, parts: [{ file: video, from: 7.2, to: "0:09.2" }] });
    if (!made.ok) throw new Error(made.error);
    save("cut", made.dataUrl);
    expect(made.files).toMatchObject([{ from: 7.2, to: 9.2, seconds: 2 }]);
    expect(made).toMatchObject({ sound: true, fps: 25, width: 640 });
    const [facts, first, last] = await withVideos(runner, [out], undefined, async (videos) => {
      const [a, b] = await videos.frames(0, [0, 1.95], 640);
      return [await videos.facts(0), await timeIn(videos, a!), await timeIn(videos, b!)] as const;
    });
    expect(facts.duration).toBeCloseTo(2, 1);
    expect(facts.audio).toBeDefined();
    expect(Math.abs(first - 7.2)).toBeLessThan(0.12);
    expect(Math.abs(last - 9.15)).toBeLessThan(0.12);
  });

  it("joins parts, writes parts to files of their own, and takes a still", async () => {
    const folder = path.join(workspace, "media");
    const parts = [{ file: video, from: 1, to: 2, name: "Early" }, { file: video, from: 10, to: 11.5, name: "Late" }];
    const joined = await clipVideo(runner, { output: path.join(folder, "joined.webm"), parts, width: 320, mute: true });
    if (!joined.ok) throw new Error(joined.error);
    expect(joined).toMatchObject({ width: 320, height: 160, sound: false, files: [{ seconds: 2.5 }] });
    const times = await withVideos(runner, [joined.files[0]!.file], undefined, async (videos) => Promise.all((await videos.frames(0, [0.5, 1.5], 320)).map((picture) => timeIn(videos, picture))));
    expect(Math.abs(times[0]! - 1.5)).toBeLessThan(0.15);
    expect(Math.abs(times[1]! - 10.5)).toBeLessThan(0.15);
    const [apart, picture] = await Promise.all([
      clipVideo(runner, { output: path.join(folder, "{name}.webm"), parts }),
      clipVideo(runner, { output: path.join(folder, "still.png"), parts: [{ file: video, from: "50%" }] }),
    ]);
    expect(apart).toMatchObject({ ok: true, files: [{ name: "early" }, { name: "late" }] });
    expect(fs.existsSync(path.join(folder, "late.webm"))).toBe(true);
    expect(picture.ok && fs.readFileSync(picture.files[0]!.file).subarray(1, 4).toString()).toBe("PNG");
  });

  it("is copied for a card in a form VS Code plays, once", async () => {
    const webm = path.join(workspace, "media", "card.webm");
    const made = await clipVideo(runner, { output: webm, parts: [{ file: video, from: 0, to: 1.2 }], width: 320 });
    if (!made.ok) throw new Error(made.error);
    const preview: QCardPreview = { type: "video", content: "media/card.webm" };
    expect(await preparePreview(preview, { workspaceRoot: workspace, runner })).toBeNull();
    expect(preview.src).toMatch(/^data:video\/mp4;base64,/);
    const copy = await forEditor(runner, workspace, webm);
    if ("error" in copy) throw new Error(copy.error);
    expect(await withVideos(runner, [copy.file], undefined, (videos) => videos.facts(0))).toMatchObject({ video: "avc", audio: "pcm-s16", width: 320 });
    expect(await forEditor(runner, workspace, copy.file)).toEqual({ file: copy.file });
    expect(await forEditor(runner, workspace, webm)).toEqual(copy);
    // Without a browser to copy it, the card gets the file and says itself if it cannot play.
    const plain: QCardPreview = { type: "video", content: "media/card.webm" };
    expect(await preparePreview(plain, { workspaceRoot: workspace })).toBeNull();
    expect(plain.src).toMatch(/^data:video\/webm;/);
  });

  it("says why nothing was cut", async () => {
    const cut = (part: { from?: number | string; to?: number | string }, output = "x.mp4") => clipVideo(runner, { output: path.join(workspace, output), parts: [{ file: video, ...part }] }).then((made) => (made.ok ? "" : made.error));
    expect(await cut({ from: 14, to: 16 })).toMatch(/begins at 14 s, and the video ends at 12/);
    expect(await cut({ from: 5, to: 4 })).toMatch(/not after 5 s/);
    expect(await cut({ from: "soon" })).toMatch(/"soon" is not a time/);
    expect(await cut({}, "x.gif")).toMatch(/one of these endings/);
    fs.writeFileSync(path.join(workspace, "not.mp4"), "words");
    expect(await clipVideo(runner, { output: path.join(workspace, "x.mp4"), parts: [{ file: path.join(workspace, "not.mp4") }] })).toMatchObject({ ok: false, error: expect.stringContaining("not a video file") });
  });
});
