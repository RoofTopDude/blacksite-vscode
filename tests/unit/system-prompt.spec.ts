import { describe, expect, it } from "vitest";
import { buildStaticSystemPrompt } from "../../src/agent/system-prompt.js";
import * as definitions from "../../src/tools/definitions.js";
import { buildSystemPrompt, type WorkspaceSnapshot } from "../../src/workspace-context.js";
import { buildDelegatedSystemPrompt } from "../../src/chat/subagent-lanes.js";

function snapshot(overrides: Partial<WorkspaceSnapshot> = {}): WorkspaceSnapshot {
  return {
    workspaceRoot: "/ws",
    allRoots: ["/ws"],
    openFiles: [],
    diagnosticSummary: "No diagnostics",
    diagnosticDetails: "",
    gitStatusSummary: "",
    baseContext: "",
    structuredBaseContext: "",
    projectMemory: "",
    uiPreferenceSummary: "",
    planningSummary: "",
    ticketSummary: "",
    ...overrides,
  };
}

/** Every tool in the catalog, by name. */
const catalog = new Map(
  Object.entries(definitions)
    .filter(([key, value]) => key.endsWith("_TOOLS") && Array.isArray(value))
    .flatMap(([, value]) => value as definitions.ToolDefinition[])
    .map((tool) => [tool.name, tool]),
);

const describeTool = (name: string): string => {
  const tool = catalog.get(name);
  if (!tool) throw new Error(`No tool named ${name}`);
  return tool.description;
};

describe("the system prompt", () => {
  const prompt = buildSystemPrompt(snapshot());

  /* It is paid for on every request of every session. How to use a tool belongs in the tool's own
     description, which only arrives when the tool is loaded; raise this limit only for judgement or
     environment facts that no description can carry. */
  it("stays small", () => {
    expect(buildStaticSystemPrompt().length).toBeLessThan(20_000);
  });

  it("names only tools that exist", () => {
    const families = [...new Set([...catalog.keys()].map((name) => name.split("_")[0]!))];
    const mentioned = [...prompt.matchAll(/\b[a-z]+(?:_[a-z]+)+\b/g)].map((match) => match[0])
      .filter((word) => families.includes(word.split("_")[0]!));
    expect([...new Set(mentioned)].filter((name) => !catalog.has(name))).toEqual([]);
  });

  it("sets the harness-aligned framing", () => {
    expect(prompt).toContain("one system with this harness");
  });

  it("says when to reach for each family", () => {
    expect(prompt).toContain("## Your toolset");
    for (const tool of [
      "code_symbols", "code_navigate", "code_rename", "code_replace", "code_replace_batch", "json_edit",
      "code_diagnostics", "test_run", "report_problems", "subagent_spawn", "subagent_followup",
      "map_overview", "map_find", "map_relationships", "map_impact", "map_path",
      "question_card", "plan_list", "plan_update", "ticket_file", "ticket_next", "memory_append",
      "loop_propose", "transcript_document", "diagram_check", "diagram_save",
    ]) {
      expect(prompt).toContain(tool);
    }
    expect(prompt).toContain("cannot see this conversation");
    expect(prompt).toContain("Database writes are never run silently");
  });

  it("does not over-promise: capabilities are gated on tool availability", () => {
    expect(prompt).toContain("if a tool is not in your list");
  });

  it("tells apart the places work is tracked, and who closes a ticket", () => {
    expect(prompt).toContain("Use plans deliberately, not ceremonially");
    expect(prompt).toContain("A new plan is not a green light");
    expect(prompt).toContain("only after checking its acceptance criteria");
    expect(prompt).toContain("phaseRationale");
    expect(prompt).toContain("on_hold");
    expect(prompt).toContain("an outcome that should become true");
    expect(prompt).toContain("call ticket_next rather than picking from the queue summary by eye");
    expect(prompt).toContain("Closing is the user's call");
  });

  it("asks for a map note only when something was learned", () => {
    // Notes are for knowledge the automatic change record cannot hold, not a per-edit chore.
    expect(prompt).toContain("What changed is recorded for you");
    expect(prompt).not.toContain("a note is required");
    expect(prompt).toContain("Refine, don't duplicate");
  });

  it("nudges the agent to narrate progress during longer tool sequences", () => {
    expect(prompt).toContain("narrate briefly between steps");
    expect(prompt).toContain("reads as stuck");
  });

  it("teaches evidence-driven adaptation to the live environment", () => {
    expect(prompt).toContain("Operate in evidence loops");
    expect(prompt).toContain("Reconcile the environment");
    expect(prompt).toContain("strategy signal");
    expect(prompt).toContain("existing analogous implementations");
  });

  it("describes the approval rules as they are", () => {
    expect(prompt).toContain("normally run without asking");
    expect(prompt).toContain("A refusal is an answer");
    expect(prompt).not.toContain("allowed list");
  });

  it("asks consequential questions, and points at the preview guide before one is drawn", () => {
    expect(prompt).toContain("Ask at the altitude of the real decision");
    expect(prompt).toContain("when a choice can be seen, show it");
  });

  it("defines request profiles as specializations of the stable core contract", () => {
    expect(prompt).toContain("Active request profile");
    expect(prompt).toContain("neither ever overrides the user's explicit scope");
  });

  it("treats repository instructions and the architecture index as first-class context", () => {
    expect(prompt).toContain("Project instructions");
    expect(prompt).toContain("closest scoped instruction file wins");
    expect(prompt).toContain("start broad or architectural work with map_overview");
  });

  /* Concrete behaviours rather than exhortation: each habit is checkable in a transcript. */
  it("teaches engineering judgement as concrete, checkable habits", () => {
    expect(prompt).toContain("## Engineering judgement");
    expect(prompt).toContain("Define done before the first edit");
    expect(prompt).toContain("Find the cause, not the symptom");
    expect(prompt).toContain("Follow a change to its consumers");
    expect(prompt).toContain("Never make a check pass by weakening it");
    expect(prompt).toContain("should fail without the fix");
    expect(prompt).toContain("never present unverified work as done");
  });

  it("puts judgement ahead of the tool mechanics it governs", () => {
    expect(prompt.indexOf("## Engineering judgement")).toBeLessThan(prompt.indexOf("## Guidelines"));
  });

  it("leaves delegation out for a session that cannot delegate", () => {
    expect(buildStaticSystemPrompt({ delegation: false })).not.toContain("subagent_");
  });
});

/* The how-to that used to sit in the prompt. It has to be somewhere the agent reads before the
   first call, and a description is the one place that loads with the tool on every route. */
describe("guidance that lives with the tool", () => {
  it("plans: the approval gate, acceptance criteria and territory", () => {
    expect(describeTool("plan_create")).toContain("does not authorize you to start building it");
    expect(describeTool("plan_update")).toContain("plan_update refuses to advance any step or phase");
    expect(JSON.stringify(catalog.get("plan_create")!.input_schema)).toMatch(/map territory/);
  });

  it("tickets: duplicates, findings, blocked work and status ownership", () => {
    expect(describeTool("ticket_file")).toContain("call ticket_list on the same area");
    expect(describeTool("ticket_comment")).toContain("where investigation findings belong");
    expect(describeTool("ticket_get")).toContain("before starting work on a ticket");
    expect(describeTool("ticket_next")).toContain("everything is blocked on BLK-9");
    expect(describeTool("ticket_update")).toContain("takes its status from that plan automatically");
    expect(describeTool("ticket_sweep")).toContain("only file the ones they accept");
  });

  it("the Map: direction, limits and the one-hop trap", () => {
    expect(describeTool("map_relationships")).toContain("means the peer depends on it");
    expect(describeTool("map_impact")).toContain("Check `truncated`");
    expect(describeTool("map_note_add")).toContain("relation note");
  });

  it("Execution Runs: when one is worth it, and that its result is not a verdict", () => {
    const run = describeTool("sequence_execute");
    expect(run).toContain("answers a simpler question more cheaply");
    expect(run).toContain("sequence_search");
    expect(run).toContain("an index, not a verdict");
  });

  it("browser entry: keeps the user's edits and never replays", () => {
    expect(describeTool("browser_fill_form")).toContain("executedValues");
    expect(describeTool("browser_fill_form")).toContain("never repeat an entry that may have gone through");
    expect(describeTool("browser_type")).toContain("browser_fill_form");
  });

  it("diagrams and charts: every type, and the whole chart format", () => {
    const check = describeTool("diagram_check");
    for (const word of ["architecture-beta", "sankey-beta", "quadrantChart", "layout: elk", "heatmap", "percent", "2,000 rows"]) {
      expect(check).toContain(word);
    }
  });
});

describe("buildDelegatedSystemPrompt", () => {
  it("asks a lane to separate what it verified from what it inferred", () => {
    const lane = buildDelegatedSystemPrompt("BASE", { complexity: "standard", maxToolRounds: 10, maxRuntimeSeconds: 60, idleTimeoutSeconds: 30 } as never);
    expect(lane).toContain("separate what you verified (and how) from what you inferred");
    expect(lane.endsWith("BASE")).toBe(true);
  });
});
