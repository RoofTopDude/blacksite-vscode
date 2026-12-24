import { describe, expect, it } from "vitest";
import { estimateChatGptCredits } from "@blacksite-agent/llm";
import { readChatGptChatUsage } from "../../src/session-state.js";
import { attachedContextSections } from "../../src/context/layout.js";
import { chatCredits, planLeft } from "../../src/webview/react/lib/chatgpt-usage.js";

const usage = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

describe("ChatGPT credits", () => {
  it("applies the published rate, and the plan's multiplier for Fast", () => {
    expect(estimateChatGptCredits("gpt-6.3-astra", usage)).toBe(200);
    expect(estimateChatGptCredits("gpt-6.3-astra", usage, "priority")).toBe(400);
    expect(estimateChatGptCredits("gpt-6.1-sol", usage, "priority")).toBe(125);
    expect(estimateChatGptCredits("gpt-6.1-sol", usage, "default")).toBe(50);
  });

  it("gives no figure where OpenAI publishes none", () => {
    expect(estimateChatGptCredits("gpt-9", usage)).toBeUndefined();
    expect(estimateChatGptCredits("gpt-5.6-sol", usage, "priority")).toBeUndefined();
  });

  it("reads back only a sound stored figure", () => {
    expect(readChatGptChatUsage({ credits: 3, partial: true })).toEqual({ credits: 3, partial: true });
    for (const bad of [undefined, null, {}, { credits: -1 }, { credits: "3" }]) expect(readChatGptChatUsage(bad)).toBeUndefined();
  });

  it("says what a chat used and what the plan has left", () => {
    expect(chatCredits({ credits: 1234.4, partial: false })).toBe("about 1,234 credits");
    expect(chatCredits({ credits: 2.34, partial: true })).toBe("at least 2.3 credits");
    expect(chatCredits({ credits: 0.01, partial: false })).toBe("under 0.1 credits");
    expect(chatCredits({ credits: 0, partial: true })).toBe("no rate known");
    const window = (usedPercent: number, windowDurationMins: number | null) => ({ usedPercent, windowDurationMins, resetsAt: null });
    expect(planLeft([{ limitId: "other", primary: window(0, 60) }, { limitId: "codex", primary: window(38, 300), secondary: window(19, 10080) }])).toBe("62% of 5-hour · 81% of 7-day");
    expect(planLeft([])).toBe("");
  });
});

describe("attached context in parts", () => {
  const pieces = { requestProfile: "", skills: "S", runNotice: "", contextStatus: "", checklist: "C" };
  it("names each part and leaves out the empty ones", () => {
    const sections = [{ key: "git", text: "Git: clean" }];
    expect(attachedContextSections({ ...pieces, workspace: { combined: "x", stable: "", live: "", sections } }).map((s) => s.key)).toEqual(["skills", "git", "checklist"]);
    expect(attachedContextSections({ ...pieces, workspace: { combined: "x", stable: "", live: "x" } }).map((s) => s.key)).toEqual(["skills", "workspace", "checklist"]);
  });
});
