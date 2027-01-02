import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChromiumRunner } from "../../src/chromium-runner.js";
import { LIBRARY_DIR } from "../../src/library/library.js";
import { exportPreview } from "../../src/preview-export.js";
import { buildSandboxPreview, renderPreview } from "../../src/preview-render.js";
import { lintSkill, parseSkillFile } from "../../src/skills/skill-format.js";

/* The scenes-and-sound skill teaches by example, and an agent copies the examples. So every block
   of code in it is run here the way an agent would run it: a block that begins with the path of a
   library module is saved there, and every other one is shown as a preview. */

const SKILL = path.resolve("skills/scenes-and-sound");
const workspace = path.resolve(`.tmp-preview-skill-${process.pid}`);
const runner = new ChromiumRunner();
const keep = process.env["KEEP_PREVIEWS"];

interface Example { file: string; heading: string; code: string; module?: string }
const read = (file: string): string => fs.readFileSync(path.join(SKILL, file), "utf8").replaceAll("\r\n", "\n");
const examples: Example[] = ["SKILL.md", "reference/scenes.md", "reference/look.md", "reference/sound.md", "reference/models.md"].flatMap((file) => {
  const text = read(file);
  return [...text.matchAll(/^```ts\n([\s\S]*?)^```$/gm)].map((match) => {
    const code = match[1]!;
    const heading = [...text.slice(0, match.index).matchAll(/^#+ (.+)$/gm)].at(-1)![1]!;
    const module = /^\/\/ \.blacksite\/library\/([\w-]+\.ts)$/m.exec(code.split("\n", 1)[0]!)?.[1];
    return { file, heading, code, ...(module ? { module } : {}) };
  });
});
const previews = examples.filter(({ module }) => !module);

beforeAll(async () => {
  fs.mkdirSync(path.join(workspace, LIBRARY_DIR), { recursive: true });
  for (const { module, code } of examples) if (module) fs.writeFileSync(path.join(workspace, LIBRARY_DIR, module), code);
  // The scene example loads a file; make it the way the skill says to, from the animated example.
  const animated = previews.find(({ heading }) => heading === "Giving it an animation")!;
  const built = await buildSandboxPreview(workspace, { type: "script", content: animated.code });
  if (!built.ok) throw new Error(built.error);
  const made = await exportPreview(runner, built, { file: path.join(workspace, "assets", "crate.glb") }, {});
  expect(made).toMatchObject({ ok: true });
});
afterAll(async () => {
  await runner.dispose();
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe("the scenes-and-sound skill", () => {
  it("is a well-formed skill whose reference files exist", () => {
    const { frontmatter, body, issues } = parseSkillFile(read("SKILL.md"));
    expect([...issues, ...lintSkill(frontmatter, body)]).toEqual([]);
    for (const [, file] of body.matchAll(/`(reference\/[\w-]+\.md)`/g)) expect(fs.existsSync(path.join(SKILL, file!))).toBe(true);
    expect(examples.filter(({ module }) => module).map(({ module }) => module)).toEqual(["camera.ts", "headland.ts", "materials.ts", "sfx.ts", "crate.ts", "stalker.ts"]);
  });

  it.each(previews.map((example, index) => ({ ...example, index })))("$file: $heading ($index)", async ({ code, heading, index }) => {
    const result = await renderPreview(runner, { type: "script", content: code }, { workspaceRoot: workspace });
    if (keep && result.dataUrl) {
      fs.mkdirSync(keep, { recursive: true });
      fs.writeFileSync(path.join(keep, `skill-${index}-${heading.toLowerCase().replace(/\W+/g, "-")}.${result.dataUrl.startsWith("data:image/png") ? "png" : "jpg"}`), Buffer.from(result.dataUrl.split(",")[1]!, "base64"));
      fs.writeFileSync(path.join(keep, `skill-${index}.json`), JSON.stringify({ ...result, dataUrl: undefined }, null, 1));
    }
    expect(result.error).toBeUndefined();
    expect(result.previewErrors).toBeUndefined();
    expect(result.findings).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.timeline).toBeDefined();
  });
});
