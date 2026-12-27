import { describe, expect, it } from "vitest";
import { describeRunProblem } from "../../src/run-problem.js";

/* The first column is what the provider code really throws (packages/llm/src/providers). */
const anthropic = { provider: "anthropic", model: "claude-opus-5-6" };

describe("describeRunProblem", () => {
  it.each([
    ['Anthropic 401: {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}', "credentials", "Anthropic didn't accept your API key", "api_key"],
    ["No API key for anthropic. Set it in Settings.", "credentials", "No API key for Anthropic", "api_key"],
    ['Anthropic 400: {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}', "billing", "Your Anthropic account is out of credit", "continue"],
    ['Anthropic 404: {"type":"error","error":{"type":"not_found_error","message":"model: claude-nope"}}', "model", "Anthropic doesn't offer claude-opus-5-6 to this account", "model"],
    ['Anthropic 429: {"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded"}}', "rate_limit", "Anthropic is limiting requests", "continue"],
    ["Anthropic stream error (overloaded_error): Overloaded", "overloaded", "Anthropic is having trouble", "continue"],
    ['Anthropic 529: {"type":"error"}', "overloaded", "Anthropic is having trouble", "continue"],
    ["fetch failed", "network", "Couldn't reach Anthropic", "continue"],
    ["Stream idle timeout", "timeout", "Anthropic stopped responding", "continue"],
    ["Provider turn ended without a valid terminal event.", "incomplete", "The reply was cut short", "continue"],
    ["Prompt exceeds the model's context window and cannot be reduced further. Start a new session, or choose a model with a larger context window.", "too_long", "This conversation is too long for the model", "new_chat"],
    ["Session spend is $5.02, at or above the $5.00 ceiling. Raise or disable the ceiling in Settings to continue.", "spend_limit", "Spending limit reached", "spend_limit"],
  ])("explains %s", (message, kind, title, action) => {
    const problem = describeRunProblem(message, anthropic);
    expect(problem).toMatchObject({ kind, title });
    expect(problem.actions[0]).toBe(action);
    expect(`${problem.title} ${problem.detail}`).not.toMatch(/[{}]/);
  });

  it("reads the upstream message out of an OpenRouter wrapper, even when the body was cut", () => {
    const body = '{"error":{"message":"Provider returned error","code":400,"metadata":{"raw":"{\\"message\\":\\"x\\"}","detail":"tools.3.custom: extra inputs are not permitted and the rest was cu';
    const problem = describeRunProblem(`openrouter 400: ${body}`, { provider: "openrouter", model: "x/y" });
    expect(problem).toMatchObject({ kind: "rejected", title: "OpenRouter rejected the request" });
    expect(problem.detail).toContain("extra inputs are not permitted");
    expect(problem.raw).toContain("openrouter 400");
  });

  it("sends a ChatGPT plan to sign-in, not to an API key", () => {
    expect(describeRunProblem("ChatGPT 401: unauthorized", { provider: "openai", subscription: true })).toMatchObject({ title: "Sign in to ChatGPT", actions: ["sign_in"] });
    expect(describeRunProblem("You've hit your usage limit. Try again in 3 hours.", { provider: "openai", subscription: true }))
      .toMatchObject({ kind: "usage_limit", detail: "You've hit your usage limit. Try again in 3 hours." });
  });

  it.each([
    ["Codex was not found on this computer. Install the Codex CLI.", "Codex is not installed"],
    ["Codex could not start (/opt/homebrew/bin/codex): env: node: No such file or directory", "Codex could not start"],
  ])("sends a ChatGPT plan without a working Codex to its setup: %s", (message, title) => {
    expect(describeRunProblem(message, { provider: "openai", model: "gpt-x", subscription: true })).toMatchObject({ kind: "credentials", title, actions: ["set_up"] });
  });

  it("keeps an unknown failure's own words and adds no second copy of them", () => {
    const problem = describeRunProblem("Blocked by a hook: no commits on Fridays");
    expect(problem).toEqual({ kind: "unknown", title: "The run stopped", detail: "Blocked by a hook: no commits on Fridays", actions: ["continue"] });
  });

  it("does not take a number in a sentence for a status", () => {
    expect(describeRunProblem("Unexpected error during tool execution: 500 items are too many").kind).toBe("unknown");
  });
});
