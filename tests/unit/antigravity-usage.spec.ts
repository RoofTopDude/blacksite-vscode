import { describe, expect, it, vi } from "vitest";
import { AntigravityService } from "../../src/external-agent/antigravity-service.js";
import { limitGroups } from "../../src/external-agent/antigravity-usage.js";
import type { AntigravityState } from "../../src/external-agent/antigravity-state.js";
import { googlePlanLeft } from "../../src/webview/react/lib/antigravity-usage.js";
import { FakeAcpAgent } from "./helpers/fake-acp-agent.js";

/** From Antigravity CLI 1.6.4. */
const OUTPUT = { status: "SUCCESS", command: { name: "usage", data: { groups: [
  { name: "Gemini Models", description: "Models within this group: Gemini Neon, Gemini Hydrogen, Orchestrator (Neon)", buckets: [
    { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.9575, reset_time: "2027-01-02T14:23:59Z" }, { id: "gemini-5h", window: "5h", remaining_fraction: 0.004 }] },
  { name: "Claude and GPT models", description: "Models within this group: Claude Opus 5.5", buckets: [{ window: "weekly", remaining_fraction: 1 }, { window: "5h" }, null] },
  { name: "Odd" }, null] } } };

describe("a Google plan's allowance", () => {
  it("is read from what the CLI prints, leaving out what is odd", () => {
    const groups = limitGroups(OUTPUT);
    expect(groups.map(({ name, limits }) => [name, limits.length])).toEqual([["Gemini Models", 2], ["Claude and GPT models", 1]]);
    expect(groups[0]!.limits[0]).toEqual({ window: "weekly", percentLeft: 95.75, resetsAt: Date.parse("2027-01-02T14:23:59Z") });
    expect(limitGroups({ status: "ERROR" })).toEqual([]);
  });

  it("is told for the model in use", () => {
    const groups = limitGroups(OUTPUT);
    expect(googlePlanLeft(groups, "Gemini Neon (Low)")).toBe("1% of 5-hour · 96% of weekly");
    expect(googlePlanLeft(groups, "Claude Opus 5.5 (Medium)")).toBe("100% of weekly");
    expect(googlePlanLeft(groups, "")).toBe("1% of 5-hour · 96% of weekly");
    expect(googlePlanLeft([], "Gemini Neon")).toBe("");
  });

  it("is asked for once signed in and after every turn, and forgotten at sign-out", async () => {
    const usage = vi.fn(async () => limitGroups(OUTPUT));
    const states: AntigravityState[] = [];
    const service = new AntigravityService({ locate: () => "agy", spawn: () => new FakeAcpAgent().child, usage, workspaceRoot: "C:/w", workspaceRoots: () => ["C:/w"], clientVersion: "1", onState: (state) => states.push(state) });
    await service.refresh();
    await vi.waitFor(() => expect(service.state.limits).toHaveLength(2));
    const turn = service.startTurn({ transcript: () => "", text: "hi", model: "", planMode: false });
    for await (const event of turn) if (event.type === "idle") break;
    turn.close();
    await vi.waitFor(() => expect(usage).toHaveBeenCalledTimes(2));
    await service.signOut();
    expect(service.state.limits).toBeUndefined();
    service.dispose();
  });

  it("is simply missing where the CLI cannot say", async () => {
    const service = new AntigravityService({ locate: () => "agy", spawn: () => new FakeAcpAgent().child, usage: async () => { throw new Error("unknown command"); }, workspaceRoot: "C:/w", workspaceRoots: () => ["C:/w"], clientVersion: "1", onState: () => undefined });
    await service.refresh();
    await new Promise((resolve) => setImmediate(resolve));
    expect(service.state).toEqual({ status: "connected", version: "1.6.2" });
    service.dispose();
  });
});
