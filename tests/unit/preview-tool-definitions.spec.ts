/**
 * What the agent is told about asking a question and showing a choice.
 *
 * The agent cannot use what it is not told about, and a preview it finds laborious to write is one
 * it will not write. These pin the parts that make a selection easy to produce (light preview
 * types, a worked example, forgiving input) and the parts that keep it honest.
 */
import { describe, expect, it } from "vitest";
import { UI_TOOLS, coerceToolInput, resolveToolDispatch, validateToolInput } from "../../src/tools/definitions.js";
import { PREVIEW_TYPES, QUESTION_KINDS, readQuestions, validateQuestions } from "../../src/shared/questions.js";

const byName = (name: string) => UI_TOOLS.find((tool) => tool.name === name);
const questionCard = byName("question_card")!;
const designTokens = byName("ui_design_tokens")!;
const previewRender = byName("ui_preview_render")!;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const questionSchema = (questionCard.input_schema.properties as Record<string, any>).questions.items;
const optionSchema = questionSchema.properties.options.items;
const previewSchema = optionSchema.properties.preview;

/** The path a real call takes from the model to the card. */
function received(input: Record<string, unknown>) {
  const coerced = coerceToolInput("question_card", input);
  const issues = validateToolInput("question_card", coerced);
  const questions = readQuestions(coerced);
  return { issues, questions, invalid: validateQuestions(questions) };
}

describe("question_card schema", () => {
  it("needs only a question, and only a label for each option", () => {
    expect(questionSchema.required).toEqual(["question"]);
    expect(optionSchema.required).toEqual(["label"]);
  });

  it("offers every way of answering and every kind of preview the card can draw", () => {
    expect(questionSchema.properties.kind.enum).toEqual([...QUESTION_KINDS]);
    expect(previewSchema.properties.type.enum).toEqual([...PREVIEW_TYPES]);
    for (const kind of QUESTION_KINDS) expect(questionCard.description).toContain(`"${kind}"`);
  });

  it("explains how to write each kind of preview where the content goes", () => {
    for (const type of PREVIEW_TYPES) expect(previewSchema.properties.content.description, type).toContain(`- ${type}:`);
  });

  it("does not force content, so a preview of the real component is valid", () => {
    expect(previewSchema.required ?? []).not.toContain("content");
    expect(previewSchema.properties.mount.required).toEqual(["entry"]);
    expect(previewSchema.properties.mount.properties.patch.items.required).toEqual(["file", "find", "replace"]);
    expect(previewSchema.properties.mount.properties.patch.items.properties.find.description).toMatch(/verbatim/i);
    expect(previewSchema.properties.mount.description).toMatch(/files on disk are not touched/i);
  });

  it("lets a preview use installed packages from the right package of a monorepo", () => {
    expect(previewSchema.properties.content.description).toMatch(/installed packages/i);
    expect(previewSchema.properties.resolveFrom.description).toMatch(/monorepo/i);
  });
});

describe("question_card description", () => {
  /* Copying a worked example is the easiest way to a first correct call, so it has to be one. */
  it("carries an example that is itself a card the user could answer", () => {
    const source = /For example: (\{[\s\S]*\})\. Every preview/.exec(questionCard.description)?.[1];
    const example = received(JSON.parse(source!) as Record<string, unknown>);
    expect(example.issues).toEqual([]);
    expect(example.invalid).toBeNull();
    expect(example.questions[0]!.options.map((option) => option.preview?.type)).toEqual(["html", "html"]);
    expect(example.questions[0]!.options.filter((option) => option.recommended)).toHaveLength(1);
  });

  it("asks for options that differ in substance, and names the lightest preview that shows it", () => {
    expect(questionCard.description).toMatch(/differ in substance/i);
    expect(questionCard.description).toMatch(/lightest type that shows the difference/i);
  });

  it("says a broken preview comes back to the agent instead of reaching the user", () => {
    expect(questionCard.description).toMatch(/nothing is shown and you are told why/i);
  });
});

describe("ui_design_tokens", () => {
  it("dispatches to its own runtime type and needs no arguments", () => {
    expect(resolveToolDispatch("ui_design_tokens")?.runtimeType).toBe("ui.design_tokens");
    expect(designTokens.input_schema.required ?? []).toEqual([]);
    expect(designTokens.input_schema.properties).toHaveProperty("filter");
  });

  /** Whose design system it is decides whether a preview is faithful or misleading. */
  it("explains what each origin means, and that a name it does not list does nothing", () => {
    for (const origin of ["workspace", "configured", "extension", "none"]) expect(designTokens.description).toContain(`"${origin}"`);
    expect(designTokens.description).toMatch(/not listed do nothing/i);
    expect(designTokens.description).toMatch(/loaded into every preview/i);
  });
});

describe("ui_preview_render", () => {
  it("takes the same fields as an option's preview, so the rehearsal matches the real thing", () => {
    expect(resolveToolDispatch("ui_preview_render")?.runtimeType).toBe("ui.preview_render");
    expect(Object.keys(previewRender.input_schema.properties)).toEqual(expect.arrayContaining(Object.keys(previewSchema.properties)));
    expect(previewRender.input_schema.properties).toHaveProperty("settleMs");
  });

  it("asks for the picture to be looked at, not only for ok", () => {
    expect(previewRender.description).toMatch(/not only at `ok`/i);
    expect(previewRender.description).toMatch(/needs a local browser/i);
  });
});

describe("a question on its way to the card", () => {
  it("accepts a component preview with a patch", () => {
    const { issues, invalid } = received({
      questions: [{
        question: "Which spacing?",
        options: [{ label: "Tight", preview: { type: "component", mount: { entry: "src/Card.tsx", patch: [{ file: "src/Card.tsx", find: "p-4", replace: "p-2" }] } } }],
      }],
    });
    expect(issues).toEqual([]);
    expect(invalid).toBeNull();
  });

  it("still accepts the older `code` preview", () => {
    const { issues, questions } = received({ questions: [{ question: "Which layout?", options: [{ key: "a", label: "A", preview: { code: "document.body.textContent='x'" } }] }] });
    expect(issues).toEqual([]);
    expect(questions[0]!.options[0]!.preview).toEqual({ type: "script", content: "document.body.textContent='x'" });
  });

  it("refuses a component preview that names no component", () => {
    expect(received({ questions: [{ question: "Q", options: [{ label: "A", preview: { type: "component" } }] }] }).invalid).toMatch(/mount\.entry/);
    expect(validateToolInput("ui_preview_render", { mount: { export: "Button" } }).length).toBeGreaterThan(0);
  });
});
