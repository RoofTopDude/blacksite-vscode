import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChromiumRunner } from "../../src/chromium-runner.js";
import { renderPreview } from "../../src/preview-render.js";
import { lintSkill, parseSkillFile } from "../../src/skills/skill-format.js";
import { lookAtDrawing } from "../../src/visuals/drawing.js";
import { SCENE } from "./helpers/sample-deck.js";

/* Both skills teach by example, and an agent copies the examples. So each one is drawn here and has to
   come out with nothing to correct. */

const workspace = path.resolve(`.tmp-visuals-skills-${process.pid}`);
const runner = new ChromiumRunner();
const keep = process.env["KEEP_PREVIEWS"];
const read = (skill: string): string => fs.readFileSync(path.resolve("skills", skill, "SKILL.md"), "utf8").replaceAll("\r\n", "\n");
const save = (name: string, url: string | undefined): void => {
  if (!keep || !url) return;
  fs.mkdirSync(keep, { recursive: true });
  fs.writeFileSync(path.join(keep, `${name}.${url.startsWith("data:image/png") ? "png" : "jpg"}`), Buffer.from(url.split(",")[1]!, "base64"));
};
const drawings = [...read("visuals").matchAll(/^```(chart|diagram)\n([\s\S]*?)^```$/gm)].map(([, type, source], index) => ({ type: type as "chart" | "diagram", source: source!, index }));
const deck = /^````markdown\n([\s\S]*?)^````$/m.exec(read("presentations"))![1]!;
const video = /^```video\n[\s\S]*?^```$/m.exec(read("presentations").replace(deck, ""))![0];

beforeAll(() => {
  fs.mkdirSync(path.join(workspace, "scenes"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "scenes", "cluster.ts"), SCENE);
  fs.writeFileSync(path.join(workspace, "review.deck.md"), `${deck}\n---\n\n## Inside the cluster\n\n${video}\n`);
});
afterAll(async () => {
  await runner.dispose();
  fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe("the skills for charts, diagrams and presentations", () => {
  it.each(["visuals", "presentations", "interactive-work"])("%s is a well-formed skill", (skill) => {
    const { frontmatter, body, issues } = parseSkillFile(read(skill));
    expect([...issues, ...lintSkill(frontmatter, body)]).toEqual([]);
  });

  it("draws every example of a chart and a diagram without a finding", async () => {
    expect(drawings.map(({ type }) => type)).toEqual(["chart", "chart", "chart", "diagram"]);
    for (const { type, source, index } of drawings) {
      const seen = await lookAtDrawing(runner, type, source, { workspaceRoot: workspace });
      if (!seen.ok) throw new Error(seen.error);
      save(`skill-visual-${index}`, seen.dataUrl);
      expect(seen.findings, source).toBeUndefined();
    }
  }, 60_000);

  it("draws the example deck, with a clip on it, without a finding", async () => {
    const seen = await renderPreview(runner, { type: "deck", content: "review.deck.md" }, { workspaceRoot: workspace });
    save("skill-deck", seen.dataUrl);
    expect(seen.error).toBeUndefined();
    expect(seen.findings).toBeUndefined();
    expect(seen.slides).toHaveLength(6);
  }, 60_000);
});
