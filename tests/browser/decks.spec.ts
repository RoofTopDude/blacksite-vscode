import * as fs from "node:fs";
import * as path from "node:path";
import JSZip from "jszip";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChromiumRunner } from "../../src/chromium-runner.js";
import { renderPreview } from "../../src/preview-render.js";
import { loadDeck, readDeckSource, type LoadedDeck } from "../../src/deck/prepare.js";
import { writeHtml, writePdf } from "../../src/deck/outputs.js";
import { writePptx } from "../../src/deck/pptx.js";
import { withVideos } from "../../src/video/video-files.js";
import { writeSample } from "./helpers/sample-deck.js";

/* A presentation, from the file it is written in to everything it becomes. */

const workspace = path.resolve(`.tmp-decks-${process.pid}`);
const runner = new ChromiumRunner();
const keep = process.env["KEEP_PREVIEWS"];
function save(name: string, dataUrl: string | undefined): void {
  if (!keep || !dataUrl) return;
  fs.mkdirSync(keep, { recursive: true });
  fs.writeFileSync(path.join(keep, `${name}.${dataUrl.startsWith("data:image/png") ? "png" : "jpg"}`), Buffer.from(dataUrl.split(",")[1]!, "base64"));
}
const look = (content: string, moments?: string[]) => renderPreview(runner, { type: "deck", content, ...(moments ? { moments } : {}) }, { workspaceRoot: workspace });

async function sample(name = "review.deck.md"): Promise<LoadedDeck> {
  const source = readDeckSource(workspace, name);
  if ("error" in source) throw new Error(source.error);
  const loaded = await loadDeck(source, { workspaceRoot: workspace, runner });
  if (!loaded.ok) throw new Error(loaded.error);
  return loaded.deck;
}
const at = (name: string): string => path.join(workspace, name);
async function kindOf(base64: string): Promise<unknown> {
  fs.writeFileSync(at("taken-out.mp4"), Buffer.from(base64, "base64"));
  return withVideos(runner, [at("taken-out.mp4")], undefined, (videos) => videos.facts(0));
}
const keepFile = (name: string): void => { if (keep) fs.copyFileSync(at(name), path.join(keep, name)); };

beforeAll(() => { fs.mkdirSync(workspace, { recursive: true }); writeSample(workspace); });
afterAll(async () => {
  await runner.dispose();
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("a presentation", () => {
  it("is looked at slide by slide, with nothing wrong on any of them", async () => {
    const seen = await look("review.deck.md");
    save("deck", seen.dataUrl);
    if (keep) for (const at of ["2", "3", "4", "5", "6", "10"]) save(`slide-${at}`, (await look("review.deck.md", [at])).dataUrl);
    expect(seen.error).toBeUndefined();
    expect(seen.slides?.map(({ layout }) => layout)).toEqual(["title", "split", "split", "visual", "split", "visual", "columns", "section", "statement", "split"]);
    expect(seen.findings).toBeUndefined();
  }, 60_000);

  /* Where text goes is worked out before any font is known, so a wide one takes more lines than planned. */
  it("keeps a title clear of the words under it in a font much wider than usual", async () => {
    const words = "\n\nWhat we learned in twelve weeks, and what we ask of you now";
    const seen = await look(`---\ntitle: Wide\nfont: Verdana\n---\n\n# Moving search off the monolith${words}\n\n---\n\n<!-- layout: section -->\n# Moving every search query off the old monolith now and for good${words}`);
    save("deck-wide", seen.dataUrl);
    expect(seen.error).toBeUndefined();
    expect(seen.slides?.map(({ layout }) => layout)).toEqual(["title", "section"]);
    expect(seen.findings).toBeUndefined();
  }, 60_000);

  it("becomes a PowerPoint file made of PowerPoint's own things", async () => {
    const said: string[] = [];
    const made = await writePptx(runner, await sample(), at("review.pptx"), { workspaceRoot: workspace, onProgress: (line) => said.push(line) });
    keepFile("review.pptx");
    expect(made).toMatchObject({ charts: 1, videos: 1, pictures: ["Slide 4 (How a query travels now): the diagram", "Slide 10 (Two decisions today): the diagram"] });
    const zip = await JSZip.loadAsync(fs.readFileSync(at("review.pptx")));
    const read = (name: string): Promise<string> => zip.file(name)!.async("string");
    const slide = await read("ppt/slides/slide3.xml");
    expect(slide).toContain('<p:ph');
    expect(slide).toContain("took out repeated work in week 4");
    // The title stands on its last line there too, for a computer that lacks the font.
    expect(/type="title"[\s\S]*?<a:bodyPr[^>]*anchor="(\w+)"/.exec(await read("ppt/slides/slide1.xml"))?.[1]).toBe("b");
    expect(await read("ppt/slides/slide6.xml")).toContain("<a:tbl>");
    expect(await read("ppt/notesSlides/notesSlide1.xml")).toContain("Two asks at the end");
    const chart = await read(Object.keys(zip.files).find((name) => /charts\/chart\d+\.xml$/.test(name))!);
    expect(chart).toContain("Cache on");
    expect(chart).toContain('<a:prstDash val="dash"/>');
    expect(Object.keys(zip.files).filter((name) => name.endsWith(".mp4"))).toHaveLength(1);
  }, 60_000);

  it("becomes a PDF with a page for each slide, and a page that plays it", async () => {
    const loaded = await sample();
    await writePdf(runner, loaded, at("review.pdf"));
    await writeHtml(runner, loaded, at("review.html"), { workspaceRoot: workspace });
    for (const name of ["review.pdf", "review.html"]) keepFile(name);
    expect(fs.readFileSync(at("review.pdf"), "latin1").match(/\/Type\s*\/Page\b/g)).toHaveLength(10);
    // Chromium has no AAC encoder of its own: it uses the one in Windows or macOS, and Linux has none.
    expect(await kindOf(fs.readFileSync(at("review.html"), "utf8").match(/data:video\/mp4;base64,([^"]+)/)![1]!)).toMatchObject({ video: "avc", audio: process.platform === "linux" ? "opus" : "aac" });
  }, 60_000);

  /* VS Code plays H.264 in .mp4 and hears only sound that is not compressed. Chrome, where these tests
     run, plays everything, so what a clip is made of is all that can be checked here. */
  it("has clips on it that VS Code can play, with their sound", async () => {
    const clip = [...(await sample()).slides[4]!.loaded.values()].find((item) => item.kind === "video")!;
    if (clip.kind !== "video") throw new Error("no clip");
    expect(clip).toMatchObject({ mime: "video/mp4", sound: true });
    expect(await withVideos(runner, [clip.file], undefined, (videos) => videos.facts(0))).toMatchObject({ video: "avc", audio: "pcm-s16" });
  }, 60_000);
});
