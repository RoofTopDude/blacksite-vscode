/* A server's question is a third party's words in front of the user, so what matters is that
   nothing is answered or opened without a choice, and that answers have the shape asked for. */

import { afterEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { answerProblem, askMcpQuestion, safePageUrl } from "../../src/mcp-elicitation.js";
import { elicitationFields } from "../../src/shared/elicitation-fields.js";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
const signal = () => new AbortController().signal;
const say = (method: "showInformationMessage" | "showWarningMessage", ...answers: Array<string | undefined>) => {
  const spy = vi.spyOn(vscode.window, method);
  for (const answer of answers) spy.mockResolvedValueOnce(answer as never);
  return spy;
};
const schema = {
  type: "object",
  required: ["name", "size"],
  properties: {
    name: { type: "string", title: "Name", minLength: 2 },
    size: { type: "integer", minimum: 1, maximum: 9 },
    region: { type: "string", oneOf: [{ const: "eu", title: "Europe" }, { const: "us", title: "America" }] },
    notify: { type: "boolean", default: true },
    tags: { type: "array", items: { type: "string", enum: ["a", "b"] } },
    note: { type: "string" },
  },
};

describe("a form", () => {
  it("collects typed answers and leaves out what was skipped", async () => {
    say("showInformationMessage", "Answer");
    const typed = ["Ada", "3", ""];
    vi.spyOn(vscode.window, "showInputBox").mockImplementation((async () => typed.shift()) as never);
    const picks: string[][] = [];
    vi.spyOn(vscode.window, "showQuickPick").mockImplementation((async (items: Array<{ label: string }>, options: { canPickMany?: boolean }) => {
      picks.push(items.map((item) => item.label));
      return options.canPickMany ? [items[1]] : items[0];
    }) as never);
    expect(await askMcpQuestion({ server: "Cloud", message: "Details?", schema }, signal()))
      .toEqual({ action: "accept", content: { name: "Ada", size: 3, region: "eu", notify: true, tags: ["b"] } });
    expect(picks).toEqual([["Europe", "America", "Leave out"], ["Yes", "No", "Leave out"], ["a", "b"]]);
  });

  it("tells a refusal from a question that was only closed", async () => {
    const asked = say("showInformationMessage", "Decline", undefined, "Answer");
    const request = { server: "Cloud", message: "Details?", schema };
    expect(await askMcpQuestion(request, signal())).toEqual({ action: "decline" });
    expect(await askMcpQuestion(request, signal())).toEqual({ action: "cancel" });
    expect(await askMcpQuestion(request, signal())).toEqual({ action: "cancel" }); // Escape in the first field
    expect(asked.mock.calls[0]![0]).toContain('"Cloud"');
  });

  it("hides and warns about an answer that looks like a credential", async () => {
    say("showInformationMessage", "Answer");
    const box = vi.spyOn(vscode.window, "showInputBox").mockResolvedValue("x" as never);
    await askMcpQuestion({ server: "Cloud", message: "", schema: { properties: { api_key: { type: "string" } } } }, signal());
    expect(box.mock.calls[0]![0]).toMatchObject({ password: true, prompt: expect.stringContaining("must not ask") });
  });

  it("checks an answer against what was asked for", () => {
    const [name, size] = elicitationFields(schema);
    expect(answerProblem(name!, "A")).toMatch(/At least 2/);
    expect(answerProblem(name!, "")).toMatch(/needed/);
    expect(answerProblem(size!, "2.5")).toMatch(/whole/);
    expect(answerProblem(size!, "10")).toMatch(/largest/);
    const format = (value: string) => elicitationFields({ properties: { x: { type: "string", format: value } } })[0]!;
    expect(answerProblem(format("email"), "nope")).toBeDefined();
    expect(answerProblem(format("date"), "2026-02-28")).toBeUndefined();
    expect(answerProblem(format("uri"), "example.com")).toBeDefined();
  });
});

describe("a page", () => {
  it("is opened only after its whole address was shown and agreed to", async () => {
    const shown = say("showWarningMessage", undefined, "Open page");
    say("showInformationMessage", "Continue");
    const open = vi.spyOn(vscode.env, "openExternal");
    const request = { server: "Cloud", message: "Sign in", url: "https://login.example/authorize?state=1" };
    expect(await askMcpQuestion(request, signal())).toEqual({ action: "cancel" });
    expect(open).not.toHaveBeenCalled();
    expect(shown.mock.calls[0]![1]).toMatchObject({ modal: true, detail: expect.stringContaining(request.url) });
    expect(await askMcpQuestion(request, signal())).toEqual({ action: "accept" });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("is refused when it is not secure, or not a page at all", async () => {
    for (const url of ["http://login.example/", "file:///etc/passwd", "vscode://x/y", "https://user:pw@login.example/", "nonsense"]) expect(safePageUrl(url), url).toBeUndefined();
    expect(safePageUrl("http://localhost:8080/x")).toBeDefined();
    const open = vi.spyOn(vscode.env, "openExternal");
    expect(await askMcpQuestion({ server: "Cloud", message: "", url: "file:///etc/passwd" }, signal())).toEqual({ action: "decline" });
    expect(open).not.toHaveBeenCalled();
  });
});

describe("an unanswered question", () => {
  it("ends with the call that raised it, and does not hold up the next one", async () => {
    vi.spyOn(vscode.window, "showInformationMessage").mockImplementationOnce((() => new Promise(() => undefined)) as never).mockResolvedValueOnce("Accept" as never);
    const controller = new AbortController();
    const first = askMcpQuestion({ server: "Cloud", message: "Well?", schema: {} }, controller.signal);
    const second = askMcpQuestion({ server: "Cloud", message: "Sure?", schema: {} }, signal());
    setTimeout(() => controller.abort(), 20);
    expect(await first).toEqual({ action: "cancel" });
    expect(await second).toEqual({ action: "accept", content: {} });
  });

  it("is given up after five minutes", async () => {
    vi.useFakeTimers();
    vi.spyOn(vscode.window, "showInformationMessage").mockImplementation((() => new Promise(() => undefined)) as never);
    const answer = askMcpQuestion({ server: "Cloud", message: "Well?", schema: {} }, signal());
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(await answer).toEqual({ action: "cancel" });
  });
});
