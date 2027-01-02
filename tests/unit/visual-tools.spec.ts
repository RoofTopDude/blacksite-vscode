import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exportUiPreview, showUi } from "../../src/agent/preview-handlers.js";
import { NO_BROWSER } from "../../src/agent/handler-parts.js";
import type { ToolCall, ToolHost } from "../../src/agent/tool-host.js";
import { videoClip } from "../../src/agent/video-handlers.js";
import type { BrowserRunner } from "../../src/chromium-runner.js";
import { libraryCard } from "../../src/library/library-page.js";
import { kindOfPreview, Library } from "../../src/library/library.js";
import { describeSave, savePreview, SAVED_AS } from "../../src/preview-save.js";
import { clipFormat, clipSeconds } from "../../src/video/clip-video.js";

/* The tools that show and save finished pieces, up to where a browser begins: what they accept, what
   they refuse and in which words, and that a file of the project is only written when allowed. */

let root = "";
const approve = vi.fn();
const runner = { withDocument: vi.fn(async () => { throw new Error("the browser was opened"); }) } as unknown as BrowserRunner;
const host = (more: { browser?: boolean; granted?: boolean } = {}): ToolHost => ({
  opts: { workspaceRoot: root, ...(more.browser === false ? {} : { browserRunner: runner }) },
  signal: undefined,
  editsAllowed: () => false,
  browserUnavailable: () => more.browser === false,
  journalBeforeApply: () => undefined,
  projectCss: () => ({ css: "", origin: "" }),
  approve: (...asked: unknown[]) => { approve(...asked); return (async function* () { yield* []; return { granted: more.granted !== false, deniedByPolicy: false }; })(); },
}) as unknown as ToolHost;
const call = (name: string, payload: Record<string, unknown>): ToolCall => ({ tc: { type: "tool_use", id: "t1", name, input: payload }, runtimeType: name, payload, mcpDestructive: false }) as unknown as ToolCall;
async function finish(events: AsyncGenerator<unknown, unknown>): Promise<unknown> {
  for (;;) { const step = await events.next(); if (step.done) return step.value; }
}
const clip = (payload: Record<string, unknown>, more?: Parameters<typeof host>[0]) => finish(videoClip(host(more), call("video_clip", payload)));

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "visual-tools-")));
  fs.writeFileSync(path.join(root, "run.mp4"), "not really");
  fs.writeFileSync(path.join(root, "a.deck.md"), "# A\n\n---\n\n## B\n\ntext");
  approve.mockClear();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("cutting a video", () => {
  it("reads times the ways people say them", () => {
    expect([83.5, "83.5", "1:23.5", "1:02:03", "50%", "12s"].map((time) => clipSeconds(time, 100))).toEqual([83.5, 83.5, 83.5, 3_723, 50, 12]);
    expect([-1, "soon", "1:2:3:4"].map((time) => clipSeconds(time, 100))).toEqual([undefined, undefined, undefined]);
    expect(["a.MP4", "a.jpeg", "a.gif"].map(clipFormat)).toEqual(["mp4", "jpg", undefined]);
  });

  it("says what is wrong before asking for anything", async () => {
    expect(await clip({ path: "out.gif", video: "run.mp4" })).toMatchObject({ ok: false, error: expect.stringContaining(".webm") });
    expect(await clip({ path: "out.mp4" })).toMatchObject({ ok: false, error: expect.stringContaining("`video`") });
    expect(await clip({ path: "out.mp4", video: "gone.mp4" })).toMatchObject({ ok: false, error: expect.stringContaining("does not exist") });
    expect(await clip({ path: "out.mp4", video: "a.deck.md" })).toMatchObject({ ok: false, error: expect.stringContaining("not a video") });
    expect(await clip({ path: "../out.mp4", video: "run.mp4" })).toMatchObject({ ok: false, error: expect.stringContaining("outside") });
    expect(await clip({ path: "out.mp4", video: "../run.mp4" })).toMatchObject({ ok: false, error: expect.stringContaining("outside") });
    expect(await clip({ path: "out.mp4", video: "run.mp4" }, { browser: false })).toEqual({ ok: false, error: NO_BROWSER });
    expect(approve).not.toHaveBeenCalled();
  });

  it("says that part of a scene is better drawn than cut", async () => {
    new Library(root).save({ name: "fly", title: "Fly", preview: { type: "html", content: "<canvas></canvas><script type=module>import { stage } from 'blacksite/stage'; stage({ duration: 4 });</script>" } });
    const kind = new Library(root).read("fly")!.kind;
    expect(await clip({ path: "out.mp4", video: "library/fly" })).toMatchObject({ ok: false, error: expect.stringMatching(kind === "scene" ? /ui_preview_export/ : /not a video file/) });
  });

  it("asks before it writes in the project, and not in Blacksite's own folders", async () => {
    expect(await clip({ path: "media/out.mp4", video: "run.mp4", from: 1, to: 2 }, { granted: false })).toMatchObject({ ok: false, error: expect.stringContaining("denied") });
    expect(approve).toHaveBeenCalledTimes(1);
    expect(String(approve.mock.calls[0]![2])).toMatch(/^Save media\/out\.mp4 with a clip cut from run\.mp4/);
    expect(fs.existsSync(path.join(root, "media"))).toBe(false);
    approve.mockClear();
    await clip({ path: ".blacksite/scratch/out.mp4", video: "run.mp4" }).catch(() => undefined);
    expect(approve).not.toHaveBeenCalled();
  });
});

describe("showing a piece in the reply", () => {
  const show = (payload: Record<string, unknown>, more?: Parameters<typeof host>[0]) => Promise.resolve(showUi(host(more), call("ui_show", payload)));

  it("shows what the library has by its name", async () => {
    new Library(root).save({ name: "review", title: "Search review", about: "For Thursday.", preview: { type: "deck", content: "# A\n\n---\n\n## B\n\ntext" } });
    expect(await show({ library: "review" })).toMatchObject({ ok: true, shown: true, library: "review", title: "Search review", kind: "deck", type: "deck", about: "For Thursday.", note: expect.stringContaining("no second showing") });
    expect(await show({ library: "nobody" })).toMatchObject({ ok: false, error: expect.stringContaining("nobody") });
  });

  it("asks for a title, and leaves text to the reply itself", async () => {
    expect(await show({ type: "html", content: "<b>x</b>" })).toMatchObject({ ok: false, error: expect.stringContaining("`title`") });
    expect(await show({ type: "code", content: "x", title: "Code" })).toMatchObject({ ok: false, error: expect.stringContaining("fenced block") });
    expect(await show({ title: "Nothing" })).toMatchObject({ ok: false, error: expect.stringContaining("Nothing to show") });
  });
});

describe("what a piece is kept and saved as", () => {
  it("is a deck, a diagram or a chart in the library", () => {
    expect(kindOfPreview({ type: "deck", content: "# A" })).toBe("deck");
    expect(kindOfPreview({ type: "diagram", content: "flowchart TD\nA-->B" })).toBe("diagram");
    expect(SAVED_AS.deck).toEqual(expect.arrayContaining(["pptx", "pdf", "html", "mp4"]));
    expect(SAVED_AS.chart).toContain("svg");
  });

  it("travels with its picture to the card in the chat", () => {
    const picture = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    new Library(root).save({ name: "hero", title: "Hero", preview: { type: "html", content: "<b>x</b>" }, picture: `data:image/jpeg;base64,${picture.toString("base64")}` });
    expect(libraryCard(root, "hero")).toMatchObject({ name: "hero", item: { title: "Hero" }, picture: `data:image/jpeg;base64,${picture.toString("base64")}` });
    expect(libraryCard(root, "gone")).toEqual({ name: "gone" });
  });

  it("is refused in a format it has no sense in, naming those it has", async () => {
    const save = (type: "deck" | "chart" | "code", file: string) => savePreview(runner, { type, content: "x" }, { file: path.join(root, file) }, { workspaceRoot: root });
    expect(await save("deck", "a.svg")).toMatchObject({ ok: false, error: expect.stringContaining(".pptx") });
    expect(await save("chart", "a.mp4")).toMatchObject({ ok: false, error: expect.stringContaining(".svg") });
    expect(await save("code", "a.png")).toMatchObject({ ok: false });
    expect(describeSave("a.pptx")).toBe("a PowerPoint presentation");
  });

  it("is drawn without a browser when it is one of our own drawings", async () => {
    const content = JSON.stringify({ type: "bar", title: "T", x: "k", y: "v", data: [{ k: "a", v: 1 }, { k: "b", v: 2 }] });
    expect(await savePreview(runner, { type: "chart", content }, { file: path.join(root, "out", "a.svg") }, { workspaceRoot: root })).toMatchObject({ ok: true });
    expect(fs.readFileSync(path.join(root, "out", "a.svg"), "utf8")).toMatch(/^<svg[^>]*xmlns/);
  });

  it("is not saved outside the workspace", async () => {
    expect(await finish(exportUiPreview(host(), call("ui_preview_export", { type: "deck", content: "a.deck.md", path: "../a.pptx" })))).toMatchObject({ ok: false, error: expect.stringContaining("outside") });
    expect(approve).not.toHaveBeenCalled();
  });
});
