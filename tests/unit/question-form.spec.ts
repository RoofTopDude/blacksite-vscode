import { describe, expect, it } from "vitest";
import { questionForm } from "../../src/external-agent/question-form.js";
import { validateQuestions } from "../../src/shared/questions.js";

/** As Antigravity CLI 1.6.4 sends it for one single and one multiple choice. */
const SCHEMA = {
  type: "object",
  properties: {
    q1: { type: "string", title: "Which database should the new service use for its primary store, given the traffic we expect?", oneOf: [{ const: "1", title: "(Recommended) Postgres" }, { const: "2", title: "SQLite" }] },
    q1_other: { type: "string", title: "Other" },
    q2: { type: "array", title: "Which regions?", items: { anyOf: [{ const: "1", title: "EU" }, { const: "2", title: "US" }] } },
    q2_other: { type: "string", title: "Other" },
  },
};

describe("a form as a question card", () => {
  it("is one question for each choice, with its own words beside it", () => {
    const form = questionForm("2 questions", SCHEMA)!;
    expect(form.questions).toEqual([
      { question: "Which database should the new service use for its primary store, given the traffic we expect?", options: [{ key: "1", label: "Postgres", recommended: true }, { key: "2", label: "SQLite" }] },
      { question: "Which regions?", options: [{ key: "1", label: "EU" }, { key: "2", label: "US" }], multiSelect: true },
    ]);
    expect(validateQuestions(form.questions)).toBeFalsy();
    expect(form.content([{ keys: ["1"] }, { keys: ["1", "2"] }])).toEqual({ q1: "1", q2: ["1", "2"] });
    expect(form.content([{ keys: [], text: "MySQL" }, { keys: [], declined: true }])).toEqual({ q1_other: "MySQL" });
    expect(form.content([{ keys: [], declined: true }, { keys: [], declined: true }])).toBeUndefined();
  });

  it("asks for text, numbers and yes or no", () => {
    const form = questionForm("Where to?", { properties: { host: { type: "string", title: "Host", description: "Without the port" }, port: { type: "integer" }, tls: { type: "boolean" } }, required: ["host"] })!;
    expect(form.questions).toEqual([
      { question: "Host", kind: "text", options: [], context: "Without the port" },
      { question: "port", kind: "text", options: [] },
      { question: "tls", options: [{ key: "true", label: "Yes" }, { key: "false", label: "No" }] },
    ]);
    expect(form.content([{ keys: [], text: "db" }, { keys: [], text: "5432" }, { keys: ["false"] }])).toEqual({ host: "db", port: 5432, tls: false });
    expect(form.content([{ keys: [], text: "db" }, { keys: [], text: "soon" }, { keys: [] }])).toEqual({ host: "db" });
  });

  it("is left to the chat when a card cannot hold it", () => {
    const choices = (count: number) => ({ type: "string", oneOf: Array.from({ length: count }, (_, index) => ({ const: String(index), title: `Option ${index}` })) });
    expect(questionForm("", { properties: { a: choices(9) } })).toBeUndefined();
    expect(questionForm("", { properties: Object.fromEntries(Array.from({ length: 7 }, (_, index) => [`q${index}`, choices(2)])) })).toBeUndefined();
    expect(questionForm("", undefined)).toBeUndefined();
  });
});
