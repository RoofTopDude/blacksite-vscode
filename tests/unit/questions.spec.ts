/**
 * Reading a question the way a model actually writes one.
 *
 * A selection that does not appear is the worst outcome a question can have: the user never sees
 * it, and the agent goes on without the answer. Every loosely written shape here is one somebody
 * could answer, so it has to become a question rather than an error.
 */
import { describe, expect, it } from "vitest";
import {
  answerForAgent, describeAnswer, formatScaleValue, guessPreviewType, MAX_OPTIONS, parseLeadingJson, parseSwatches,
  readAnswer, readQuestions, repairQuestionInput, toAnswer, validateQuestions,
  type QCardOption, type QCardQuestion,
} from "../../src/shared/questions.js";

const ask = (input: Record<string, unknown>) => readQuestions(input);
const only = (question: unknown) => ask({ questions: [question] })[0]!;
const option = (raw: unknown): QCardOption => only({ question: "Q", options: [raw] }).options[0]!;
const preview = (raw: unknown) => option({ label: "A", preview: raw }).preview;

describe("repairing a question", () => {
  it("leaves a well-formed one as it is, however often it is read", () => {
    const input = {
      questions: [{
        question: "Which store?", context: "Used by every request.", multiSelect: true,
        options: [
          { key: "pg", label: "Postgres", description: "Boring", recommended: true, pros: ["Known"], cons: ["Heavy"], files: ["src/db.ts"], preview: { type: "code", content: "SELECT 1", language: "sql" } },
          { key: "lite", label: "SQLite" },
        ],
      }],
    };
    const once = repairQuestionInput(input);
    expect(once).toEqual(input);
    expect(repairQuestionInput(once)).toEqual(once);
  });

  it("reads options written as plain strings, and as a map", () => {
    expect(only({ question: "Q", options: ["Split view", "Tabs"] }).options).toEqual([
      { key: "split-view", label: "Split view" }, { key: "tabs", label: "Tabs" },
    ]);
    expect(only({ question: "Q", options: { postgres: "Proven", sqlite: { description: "Small" } } }).options).toEqual([
      { key: "postgres", label: "postgres", description: "Proven" }, { key: "sqlite", label: "sqlite", description: "Small" },
    ]);
  });

  it("reads the names people use for the same thing", () => {
    expect(only({ title: "Pick", choices: [{ title: "One", detail: "First", tradeoffs: "Slow\nDear" }] })).toMatchObject({
      question: "Pick", options: [{ key: "one", label: "One", description: "First", cons: ["Slow", "Dear"] }],
    });
  });

  it("reads a question at the top level, a single object, and one layer too many", () => {
    const expected = [{ question: "Go?", options: [{ key: "yes", label: "Yes" }] }];
    const question = { question: "Go?", options: ["Yes"] };
    for (const input of [question, { questions: question }, { questions: [{ questions: [question] }] }]) {
      expect(ask(input as Record<string, unknown>)).toMatchObject(expected);
    }
  });

  /* Long hand-escaped arguments go wrong at the very end; everything before that is intact. */
  it("reads arguments wrapped in a string, with a stray brace at the end", () => {
    const list = JSON.stringify([{ question: "Go?", options: [{ label: "Yes" }] }]);
    expect(ask({ questions: list })).toHaveLength(1);
    expect(ask({ questions: `${list}}` })).toHaveLength(1);
    expect(ask({ questions: "[\"First?\", \"Second?\"]" }).map((question) => question.kind)).toEqual(["text", "text"]);
  });

  it("refuses a value that never closes, instead of guessing at the rest", () => {
    expect(parseLeadingJson("[{\"question\": \"Go?\", \"options\": [{\"label\": \"Y")).toBeUndefined();
    expect(parseLeadingJson("{\"a\": \"}\"} trailing")).toEqual({ a: "}" });
  });

  it("never gives two options the same key", () => {
    const keys = only({ question: "Q", options: ["Blue", "Blue", { key: "blue", label: "Navy" }] }).options.map((entry) => entry.key);
    expect(new Set(keys).size).toBe(3);
  });

  it("takes a recommendation out of the label", () => {
    expect(option("Postgres (Recommended)")).toEqual({ key: "postgres", label: "Postgres", recommended: true });
    expect(option({ label: "Recommended", recommended: "true" })).toMatchObject({ label: "Recommended", recommended: true });
  });

  it("works out how a question is answered", () => {
    expect(only({ question: "What should it be called?" }).kind).toBe("text");
    expect(only({ question: "Q", type: "checkbox", options: ["a", "b"] })).toMatchObject({ multiSelect: true });
    expect(only({ question: "Q", kind: "slider", min: 4, max: 0 })).toMatchObject({ kind: "scale", scale: { min: 0, max: 4, step: 1 } });
    expect(only({ question: "Q", scale: { min: 0, max: 1 } })).toMatchObject({ kind: "scale", scale: { step: 0.05 } });
    expect(only({ question: "Q", kind: "ranking", options: ["a", "b"] }).kind).toBe("rank");
  });
});

describe("repairing a preview", () => {
  it("takes a bare string and works out what it is", () => {
    expect(preview("<div>x</div>")).toEqual({ type: "html", content: "<div>x</div>" });
    expect(preview("flowchart LR\n  A --> B")).toMatchObject({ type: "diagram" });
    expect(preview("```mermaid\nsequenceDiagram\nA->>B: hi\n```")).toEqual({ type: "diagram", content: "sequenceDiagram\nA->>B: hi" });
    expect(preview("```ts\nconst a = 1;\n```")).toEqual({ type: "code", content: "const a = 1;", language: "ts" });
    expect(preview("```diff\n-a\n+b\n```")).toEqual({ type: "code", content: "-a\n+b", language: "diff" });
  });

  /* A sample that is run instead of shown draws nothing, and takes the whole card down with it. */
  it("shows a fenced sample instead of running it, unless it draws something", () => {
    for (const language of ["js", "tsx", "css"]) expect(preview({ content: `\`\`\`${language}\na\n\`\`\`` })).toEqual({ type: "code", content: "a", language });
    expect(preview("```js\ndocument.body.append(1)\n```")).toMatchObject({ type: "script" });
    expect(preview({ type: "tsx", content: "export default () => null" })).toMatchObject({ type: "script" });
  });

  it.each([
    ["#fff, #000", "colors"],
    ["docs/shot.png", "image"],
    ["{\"type\":\"bar\",\"series\":[]}", "chart"],
    ["document.body.append('x')", "script"],
    ["---\ntitle: T\n---\ngraph TD\nA-->B", "diagram"],
    ["function a() {}", "code"],
  ])("recognises %j as %s", (content, type) => {
    expect(guessPreviewType(content)).toBe(type);
  });

  it("reads content written under its own name, on the preview or on the option", () => {
    expect(preview({ mermaid: "graph TD\nA-->B" })).toMatchObject({ type: "diagram" });
    expect(preview({ type: "palette", colors: ["#111", "#222"] })).toEqual({ type: "colors", content: "#111\n#222" });
    expect(preview({ type: "chart", content: { type: "bar", series: [1] } })).toEqual({ type: "chart", content: "{\"type\":\"bar\",\"series\":[1]}" });
    expect(option({ label: "A", diagram: "graph TD\nA-->B" }).preview).toMatchObject({ type: "diagram" });
  });

  it("keeps html alone as the preview, and html beside code as the page it draws into", () => {
    expect(preview({ html: "<p>x</p>" })).toEqual({ type: "html", content: "<p>x</p>" });
    expect(preview({ html: "<canvas></canvas>", code: "draw()" })).toEqual({ type: "script", content: "draw()", html: "<canvas></canvas>" });
  });

  it("reads a component however its mount is nested", () => {
    const mount = { entry: "src/Card.tsx", props: { title: "A" } };
    expect(preview({ mount })).toEqual({ type: "component", mount });
    expect(preview({ type: "component", ...mount })).toMatchObject({ type: "component", mount });
  });
});

describe("questions that cannot be asked", () => {
  const why = (question: unknown) => validateQuestions(ask({ questions: [question] }));

  it("says exactly what is missing", () => {
    expect(validateQuestions([])).toMatch(/empty/);
    expect(why({ question: "", options: ["a"] })).toMatch(/no text/);
    expect(why({ question: "Q", options: [] })).toMatch(/no options/);
    expect(why({ question: "Q", kind: "rank", options: ["a"] })).toMatch(/at least two/);
    expect(why({ question: "Q", kind: "scale", min: 3, max: 3 })).toMatch(/scale\.min/);
    expect(why({ question: "Q", options: [{ description: "x" }] })).toMatch(/no label/);
    expect(why({ question: "Q", options: [{ label: "A", preview: { type: "html" } }] })).toMatch(/preview for option "A" is empty/);
    expect(why({ question: "Q", options: Array.from({ length: MAX_OPTIONS + 1 }, (_, i) => `o${i}`) })).toMatch(/at most 8/);
  });

  it("has nothing against one option, eight options, or an open question", () => {
    for (const question of [{ question: "Q", options: ["a"] }, { question: "Q", options: "abcdefgh".split("") }, { question: "Q" }]) expect(why(question)).toBeNull();
  });
});

describe("answers", () => {
  const choose: QCardQuestion = { question: "Q", options: [{ key: "a", label: "Alpha" }, { key: "b", label: "Beta" }] };
  const rank: QCardQuestion = { ...choose, kind: "rank" };
  const scale: QCardQuestion = { question: "Q", kind: "scale", options: [], scale: { min: 0, max: 10, step: 1, unit: "px" } };
  const text: QCardQuestion = { question: "Q", kind: "text", options: [] };

  it("accepts what the question asked for and nothing else", () => {
    expect(readAnswer(choose, { keys: ["a"] })).toEqual({ keys: ["a"] });
    expect(readAnswer(choose, ["a"])).toEqual({ keys: ["a"] });
    expect(readAnswer(choose, { keys: ["a", "b"] })).toBeNull();
    expect(readAnswer({ ...choose, multiSelect: true }, { keys: ["a", "b"] })).toEqual({ keys: ["a", "b"] });
    expect(readAnswer(choose, { keys: ["ghost"] })).toBeNull();
    expect(readAnswer(choose, { keys: [] })).toBeNull();
    expect(readAnswer(rank, { keys: ["b"] })).toBeNull();
    expect(readAnswer(rank, { keys: ["b", "a"] })).toEqual({ keys: ["b", "a"] });
    expect(readAnswer(scale, { value: 11 })).toBeNull();
    expect(readAnswer(scale, { value: 4 })).toEqual({ keys: [], value: 4 });
    expect(readAnswer(text, { text: "  " })).toBeNull();
  });

  it("always takes the user's own words, or no answer at all", () => {
    for (const question of [choose, rank, scale, text]) {
      expect(readAnswer(question, { text: " Neither " })).toEqual({ keys: [], text: "Neither" });
      expect(readAnswer(question, { declined: true, keys: ["a"] })).toEqual({ keys: [], declined: true });
    }
  });

  it("reads the bare key lists older runs saved", () => {
    expect(toAnswer(["a"])).toEqual({ keys: ["a"] });
    expect(toAnswer([])).toEqual({ keys: [], declined: true });
    expect(toAnswer(null)).toEqual({ keys: [], declined: true });
  });

  it("describes an answer in a line", () => {
    expect(describeAnswer(choose, { keys: ["b"], text: "for now" })).toBe("Beta — for now");
    expect(describeAnswer(rank, { keys: ["b", "a"] })).toBe("1. Beta  2. Alpha");
    expect(describeAnswer(scale, { keys: [], value: 4 })).toBe("4px");
    expect(describeAnswer(choose, { keys: [], declined: true })).toBe("No answer");
    expect(formatScaleValue({ min: 0, max: 60, step: 5, unit: "minutes" }, 15)).toBe("15 minutes");
  });

  it("tells the agent what was chosen and leaves out what was not", () => {
    expect(answerForAgent(choose, { keys: ["a"] })).toEqual({ question: "Q", selectedKeys: ["a"], selectedLabels: ["Alpha"] });
    expect(answerForAgent(rank, { keys: ["b", "a"] })).toEqual({ question: "Q", ranking: ["Beta", "Alpha"] });
    expect(answerForAgent(scale, { keys: [], value: 0 })).toEqual({ question: "Q", value: 0 });
    expect(answerForAgent(text, { keys: [], text: "Neither" })).toEqual({ question: "Q", text: "Neither" });
    expect(answerForAgent(choose, { keys: [], declined: true })).toMatchObject({ question: "Q", declined: true, meaning: expect.stringContaining("left the decision to you") });
  });
});

describe("parseSwatches", () => {
  it("reads lines, commas, maps and lists, named or not", () => {
    expect(parseSwatches("Accent: #7c5cff\nSurface - rgb(12, 14, 20)\n#fff")).toEqual([
      { name: "Accent", value: "#7c5cff" }, { name: "Surface", value: "rgb(12, 14, 20)" }, { value: "#fff" },
    ]);
    expect(parseSwatches("#111, rgb(1, 2, 3), var(--accent)").map((swatch) => swatch.value)).toEqual(["#111", "rgb(1, 2, 3)", "var(--accent)"]);
    expect(parseSwatches("{\"bg\":\"#000\",\"fg\":{\"hex\":\"#fff\"}}")).toEqual([{ name: "bg", value: "#000" }, { name: "fg", value: "#fff" }]);
    expect(parseSwatches("[{\"name\":\"Ink\",\"value\":\"#123456\"}]")).toEqual([{ name: "Ink", value: "#123456" }]);
    expect(parseSwatches("no colours here")).toEqual([]);
  });
});
