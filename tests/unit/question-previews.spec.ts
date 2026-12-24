/**
 * Getting previews ready before the card appears. Every preview is checked where the user will see
 * it, and a broken one is named to the agent instead of being shown.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as path from "path";
import type { BrowserRunner, DocumentRequest } from "../../src/chromium-runner.js";
import { describePreviewProblems, prepareQuestionPreviews } from "../../src/question-previews.js";
import { readQuestions } from "../../src/shared/questions.js";
import { fakeWithDocument } from "./helpers/fake-document.js";

const workspace = path.join(path.resolve(__dirname, "..", ".."), ".tmp-question-previews-test");
beforeAll(() => {
  fs.mkdirSync(path.join(workspace, "src"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "shot.png"), Buffer.from("89504e47", "hex"));
});
afterAll(() => fs.rmSync(workspace, { recursive: true, force: true }));

/** Draws nothing; reports whatever the given document should have reported. */
function runner(report: (html: string) => Record<string, unknown> = () => ({ blank: false }), seen: DocumentRequest[] = []): BrowserRunner {
  return {
    dispatch: async () => { throw new Error("must not touch the agent's own page"); },
    dispose: async () => undefined,
    withDocument: fakeWithDocument(report, seen),
  };
}

function options(...previews: unknown[]) {
  return readQuestions({ questions: [{ question: "Which?", options: previews.map((preview, i) => ({ label: `Option ${i + 1}`, preview })) }] });
}

describe("prepareQuestionPreviews", () => {
  it("leaves the card finished markup, with nothing left to build", async () => {
    const questions = options({ type: "html", content: "<p>One</p>" }, { type: "script", content: "document.body.textContent = 'two'" });
    expect(await prepareQuestionPreviews(questions, { workspaceRoot: workspace, runner: runner() })).toEqual([]);
    const [first, second] = questions[0]!.options.map((option) => option.preview!);
    expect(first).toMatchObject({ type: "html", html: "<p>One</p>" });
    expect(second!.code).toContain("two");
    for (const preview of [first, second]) for (const field of ["content", "mount", "resolveFrom", "problem"]) expect(preview).not.toHaveProperty(field);
  });

  it("names the option whose preview throws, and keeps the others", async () => {
    const questions = options("<p>Fine</p>", { type: "script", content: "missing()" });
    const problems = await prepareQuestionPreviews(questions, {
      workspaceRoot: workspace, runner: runner((html) => (html.includes("missing()") ? { errors: ["missing is not defined"] } : {})),
    });
    expect(problems).toEqual([{ where: "option \"Option 2\"", problem: "missing is not defined" }]);
    expect(describePreviewProblems(problems)).toBe("- option \"Option 2\": missing is not defined");
    expect(questions[0]!.options[0]!.preview!.html).toBe("<p>Fine</p>");
    expect(questions[0]!.options[1]!.preview).toEqual({ type: "script", problem: "missing is not defined" });
  });

  it("counts a preview that draws nothing as broken", async () => {
    const problems = await prepareQuestionPreviews(options("<div></div>"), { workspaceRoot: workspace, runner: runner(() => ({ blank: true })) });
    expect(problems[0]!.problem).toMatch(/nothing visible/);
  });

  it("draws a preview at the width the card will give it", async () => {
    const seen: DocumentRequest[] = [];
    await prepareQuestionPreviews(options("<p>a</p>", { type: "html", content: "<p>b</p>", width: 1200, height: 700 }), { workspaceRoot: workspace, runner: runner(undefined, seen) });
    expect(seen).toEqual(expect.arrayContaining([expect.objectContaining({ width: 380 }), expect.objectContaining({ width: 1200, height: 700 })]));
  });

  it("reports a script that cannot be built without opening a browser", async () => {
    const withDocument = vi.fn();
    const problems = await prepareQuestionPreviews(options({ type: "script", content: "const = ;" }), { workspaceRoot: workspace, runner: { ...runner(), withDocument } });
    expect(problems).toHaveLength(1);
    expect(withDocument).not.toHaveBeenCalled();
  });

  /* Only a preview known to be broken is a problem; the frame speaks for itself if it fails later. */
  it("shows a preview unchecked when there is no browser or the check itself fails", async () => {
    const broken: BrowserRunner = { ...runner(), withDocument: async () => { throw new Error("No Chrome"); } };
    for (const browser of [undefined, broken]) {
      const questions = options("<p>One</p>");
      expect(await prepareQuestionPreviews(questions, { workspaceRoot: workspace, runner: browser })).toEqual([]);
      expect(questions[0]!.options[0]!.preview!.html).toBe("<p>One</p>");
    }
  });

  it("parses a diagram before showing it", async () => {
    const checkDiagram = vi.fn(async (source: string) => (source.includes("???") ? { ok: false, line: 2, error: "Parse error" } : { ok: true }));
    const problems = await prepareQuestionPreviews(options("graph TD\nA-->B", "graph TD\n???"), { workspaceRoot: workspace, checkDiagram });
    expect(problems).toEqual([{ where: "option \"Option 2\"", problem: "The diagram does not parse (line 2): Parse error" }]);
  });

  it("carries an image from the workspace, and says why it cannot carry another", async () => {
    const images = ["shot.png", "missing.png", "../outside.png", "https://example.com/a.png", "notes.txt"].map((content) => ({ type: "image", content }));
    const questions = options(...images);
    const problems = await prepareQuestionPreviews(questions, { workspaceRoot: workspace });
    expect(questions[0]!.options[0]!.preview!.src).toMatch(/^data:image\/png;base64,/);
    expect(problems.map((found) => found.problem)).toEqual([
      expect.stringMatching(/does not exist/), expect.stringMatching(/outside the workspace/), expect.stringMatching(/no network/), expect.stringMatching(/not an image type/),
    ]);
  });

  it("stops adding previews once the card carries more than a page can hold", async () => {
    fs.writeFileSync(path.join(workspace, "clip.mp4"), Buffer.alloc(20 * 1024 * 1024));
    const questions = options(...["clip.mp4", "clip.mp4", "clip.mp4", "shot.png"].map((content) => ({ type: content.endsWith("png") ? "image" : "video", content })));
    const problems = await prepareQuestionPreviews(questions, { workspaceRoot: workspace });
    expect(problems).toEqual([{ where: "option \"Option 3\"", problem: expect.stringMatching(/more than 64 MB together/) }]);
    expect(questions[0]!.options.map((option) => !!option.preview!.src)).toEqual([true, true, false, true]);
  });

  it("checks the preview above a question as well as those on its options", async () => {
    const questions = readQuestions({ questions: [{ question: "How round?", kind: "scale", max: 20, preview: { type: "colors", content: "none" } }] });
    expect(await prepareQuestionPreviews(questions, { workspaceRoot: workspace })).toEqual([{ where: "question 1", problem: expect.stringMatching(/No colours/) }]);
  });
});
