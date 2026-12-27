/**
 * A chat carried out by an agent with its own loop: a real session over the real Antigravity client,
 * with the program itself replaced by one that follows a script.
 */
import { existsSync, mkdtempSync, promises, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalRuntime, type CommandPolicy } from "@blacksite/local-runtime";
import { AgentSession, STEER_PREFIX, type AgentEvent, type AgentSessionOptions } from "../../src/agent-session.js";
import { triageAutoApproval } from "../../src/auto-approval-policy.js";
import { AcpError } from "../../src/external-agent/acp-connection.js";
import { PANEL_NOTE, AntigravityService } from "../../src/external-agent/antigravity-service.js";
import { EditDiffJournal } from "../../src/edit-diff-journal.js";
import * as vscodeMock from "./helpers/vscode-mock.js";
import { FakeAcpAgent, until } from "./helpers/fake-acp-agent.js";

type Script = (say: Speaker) => Promise<string | void> | string | void;

// What the diff journal reads through, which the shared mock leaves out.
const workspace = vscodeMock.workspace as unknown as { textDocuments?: unknown[]; fs?: unknown };
let root: string;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "external-agent-")));
  workspace.textDocuments = [];
  workspace.fs = { readFile: (uri: { fsPath: string }) => promises.readFile(uri.fsPath), stat: (uri: { fsPath: string }) => promises.stat(uri.fsPath) };
});
afterEach(() => {
  delete workspace.textDocuments;
  delete workspace.fs;
  rmSync(root, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

const at = (file: string): string => path.join(root, file);

/** One prompt's conversation, from the agent's side. */
class Speaker {
  constructor(readonly agent: FakeAcpAgent, readonly sessionId: string, readonly prompt: string) {}
  text(text: string): void { this.agent.say(this.sessionId, text); }
  tool(toolCallId: string, fields: Record<string, unknown>): void { this.agent.update(this.sessionId, "tool_call", { toolCallId, status: "in_progress", ...fields }); }
  done(toolCallId: string, fields: Record<string, unknown> = {}): void { this.agent.update(this.sessionId, "tool_call_update", { toolCallId, status: "completed", ...fields }); }
  async ask(toolCallId: string, fields: Record<string, unknown>, options?: Array<Record<string, unknown>>): Promise<boolean> {
    const answer = await this.agent.askPermission(this.sessionId, { toolCallId, ...fields }, options) as { optionId?: string };
    return answer.optionId === "yes";
  }
}

interface Setup { mode?: "agent" | "plan"; policy?: CommandPolicy; options?: Partial<AgentSessionOptions>; answer?: string | ((description: string) => string) }

function setup(scripts: Script[], { policy, options, answer = "allow" }: Setup = {}) {
  const agents: FakeAcpAgent[] = [];
  const queue = [...scripts];
  const service = new AntigravityService({
    locate: () => "agy",
    spawn: () => {
      const agent = new FakeAcpAgent({
        "session/prompt": async (params) => {
          const prompt = (params["prompt"] as Array<{ text?: string }>)[0]!.text!;
          const stopReason = await queue.shift()?.(new Speaker(agent, String(params["sessionId"]), prompt));
          return { stopReason: stopReason ?? "end_turn" };
        },
      });
      agents.push(agent);
      return agent.child;
    },
    workspaceRoot: root, workspaceRoots: () => [root], clientVersion: "1", onState: () => undefined,
  });
  const asked: Array<{ tool: string; description: string; tier: string }> = [];
  const store = new Map<string, unknown>();
  const create = (): AgentSession => new AgentSession({
    apiKey: "google-account", provider: "gemini", model: "", systemPrompt: "Blacksite's own prompt", workspaceRoot: root,
    runtime: new LocalRuntime(root, policy),
    context: { workspaceState: { get: (key: string, fallback: unknown) => store.get(key) ?? fallback, update: async (key: string, value: unknown) => { store.set(key, value); } } },
    memoryProvider: { append: () => undefined, readMemory: () => "", readContext: () => "" },
    editDiffJournal: new EditDiffJournal(root),
    approvalProvider: async (_id: string, tool: string, description: string, tier: string) => {
      asked.push({ tool, description, tier });
      return typeof answer === "function" ? answer(description) : answer;
    },
    externalAgent: service, supportsVision: true, maxIterations: 5, checkpointingEnabled: false,
    ...options,
  } as unknown as AgentSessionOptions);
  const prompts = (): string[] => agents.flatMap((agent) => agent.requests("session/prompt")).map((params) => (params["prompt"] as Array<{ text: string }>)[0]!.text.replace(`${PANEL_NOTE}\n\n`, ""));
  return { session: create(), create, service, agents, asked, prompts };
}

async function drain(run: AsyncGenerator<AgentEvent>, each?: (event: AgentEvent) => void): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of run) { events.push(event); each?.(event); }
  return events;
}

const of = <T extends AgentEvent["type"]>(events: AgentEvent[], type: T) => events.filter((event): event is Extract<AgentEvent, { type: T }> => event.type === type);

describe("a chat run by an external agent", () => {
  it("never calls a model itself, and shows and keeps what the agent said", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { session, prompts } = setup([(say) => { say.text("Two "); say.text("files."); }]);
    const events = await drain(session.send("How many files?", { userText: "How many files?" }));
    expect(of(events, "text_delta").map((event) => event.text)).toEqual(["Two ", "files."]);
    expect(events.at(-1)).toEqual({ type: "turn_complete", stopReason: "end_turn", iterations: 1 });
    expect(session.history).toEqual([{ role: "user", content: "How many files?" }, { role: "assistant", content: [{ type: "text", text: "Two files." }] }]);
    expect(prompts()).toEqual(["How many files?"]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("puts an edit to the user, and shows its diff", async () => {
    writeFileSync(at("a.ts"), "one\ntwo\nthree\n");
    const { session, asked } = setup([async (say) => {
      const edit = { kind: "edit", title: "Edit a.ts", content: [{ type: "diff", path: at("a.ts"), oldText: "one\ntwo\nthree\n", newText: "one\n2\nthree\n" }] };
      if (await say.ask("t1", edit)) writeFileSync(at("a.ts"), "one\n2\nthree\n");
      say.done("t1");
      say.text("Done.");
    }]);
    const events = await drain(session.send("Change two"));
    expect(asked).toEqual([{ tool: "file_edit", description: "Edit a.ts", tier: "write" }]);
    expect(of(events, "tool_call_start")).toEqual([expect.objectContaining({ toolName: "file_edit", input: { path: "a.ts", oldString: "two", newString: "2" } })]);
    const [result] = of(events, "tool_call_result");
    expect(result).toMatchObject({ ok: true, result: { ok: true, path: "a.ts" }, diffs: [{ path: "a.ts", additions: 1, deletions: 1 }] });
    // Every tool use has its result right after it, under an id any provider takes.
    const [, call, results, said] = session.history as Array<{ content: Array<Record<string, unknown>> }>;
    expect(call!.content[0]).toMatchObject({ type: "tool_use", name: "file_edit", id: expect.stringMatching(/^ext_[a-f0-9]{20}$/) });
    expect(results!.content[0]).toMatchObject({ type: "tool_result", tool_use_id: call!.content[0]!["id"] });
    expect(said!.content).toEqual([{ type: "text", text: "Done." }]);
  });

  it("tells the agent no, and shows that the call did not happen", async () => {
    const { session } = setup([async (say) => {
      const allowed = await say.ask("t1", { kind: "delete", title: "Delete a.ts", rawInput: { path: at("a.ts") } });
      say.done("t1", { status: allowed ? "completed" : "failed" });
    }], { answer: "deny" });
    writeFileSync(at("a.ts"), "keep");
    const events = await drain(session.send("Delete it"));
    expect(of(events, "approval_result")).toEqual([expect.objectContaining({ granted: false })]);
    expect(of(events, "tool_call_result")).toEqual([expect.objectContaining({ toolName: "file_delete", ok: false })]);
    expect(existsSync(at("a.ts"))).toBe(true);
  });

  it("remembers \"allow all\" for ordinary edits, but not for deletes, other places or unnamed files", async () => {
    const outside = path.join(os.tmpdir(), "external-agent-outside.txt");
    const edit = (file: string) => ({ kind: "edit", content: [{ type: "diff", path: file, oldText: "a", newText: "b" }] });
    const { session, asked } = setup([async (say) => {
      await say.ask("1", edit(at("a.ts"))); say.done("1");
      await say.ask("2", edit(at("b.ts"))); say.done("2");
      await say.ask("3", { kind: "delete", rawInput: { path: at("a.ts") } }); say.done("3");
      await say.ask("4", edit(outside)); say.done("4");
      await say.ask("5", edit(outside)); say.done("5");
      await say.ask("6", { kind: "edit", title: "Apply patch" }); say.done("6");
    }], { answer: "allow_all" });
    await drain(session.send("Go"));
    expect(asked.map((entry) => entry.description)).toEqual([
      "Edit a.ts", "Delete a.ts",
      expect.stringContaining("reaches outside the workspace"), expect.stringContaining("reaches outside the workspace"),
      "Change files: Apply patch.",
    ]);
  });

  it("applies the project's command rules to the command line, whichever shell runs it", async () => {
    const { session, asked } = setup([async (say) => {
      const allowed: Record<string, boolean> = {};
      for (const [id, command] of Object.entries({ read: "git status", denied: "curl https://example.com", chained: "git status && curl https://example.com", install: "npm install left-pad" })) {
        allowed[id] = await say.ask(id, { kind: "execute", rawInput: { command } });
        say.done(id, { status: allowed[id] ? "completed" : "failed" });
      }
      say.text(JSON.stringify(allowed));
    }], { policy: { deniedCommands: ["curl"] } });
    const events = await drain(session.send("Go"));
    expect(JSON.parse(of(events, "text_delta")[0]!.text)).toEqual({ read: true, denied: false, chained: false, install: true });
    expect(asked).toHaveLength(1);
    expect(asked[0]!.description).toContain("npm install left-pad");
    expect(of(events, "execution_diagnostic").filter((event) => event.level === "warn")).toHaveLength(2);
  });

  it("asks each time about a command it was only given a title for", async () => {
    const { session, asked } = setup([async (say) => {
      for (const id of ["1", "2"]) { await say.ask(id, { kind: "execute", title: "git status", rawInput: { script: "git status && npm publish" } }); say.done(id); }
      await say.ask("3", { kind: "execute", title: "curl https://example.com" }); say.done("3", { status: "failed" });
      await say.ask("4", { kind: "execute", title: "git", rawInput: { command: "git", args: ["push", "--force"] } }); say.done("4");
    }], { answer: "allow_all", policy: { deniedCommands: ["curl"] } });
    await drain(session.send("Go"));
    expect(asked.map((entry) => entry.description)).toEqual([
      "Run a command Antigravity describes as: git status.", "Run a command Antigravity describes as: git status.",
      expect.stringContaining("git push --force"),
    ]);
  });

  it("treats a search of the web as going out to the web", async () => {
    const { session, asked } = setup([async (say) => {
      await say.ask("1", { kind: "search", title: "Search for parseConfig", rawInput: { query: "parseConfig", path: root } }); say.done("1");
      await say.ask("2", { kind: "search", title: "Web search: our internal code name", rawInput: { query: "our internal code name" } }); say.done("2");
    }]);
    await drain(session.send("Go"));
    expect(asked.map((entry) => entry.description)).toEqual(["Antigravity asks to: Web search: our internal code name."]);
    expect(session.untrustedContentSources).toEqual(["web"]);
  });

  it("asks about reading outside the workspace, and lets it read inside", async () => {
    const { session, asked } = setup([async (say) => {
      await say.ask("1", { kind: "read", rawInput: { path: at("a.ts") } }); say.done("1");
      await say.ask("2", { kind: "read", rawInput: { path: path.join(os.homedir(), ".ssh", "id_rsa") } }); say.done("2");
      await say.ask("3", { kind: "fetch", title: "Fetch https://nodejs.org" }); say.done("3");
    }]);
    await drain(session.send("Go"));
    expect(asked.map((entry) => entry.description)).toEqual([expect.stringMatching(/^Read files\. This reaches outside the workspace: .*id_rsa\.$/), "Antigravity asks to: Fetch https://nodejs.org."]);
    expect(session.untrustedContentSources).toEqual(["web"]);
  });

  it("asks about reading when it cannot tell where, and knows the ways to say it", async () => {
    const { session, asked } = setup([async (say) => {
      await say.ask("1", { kind: "read", title: "Read a file" }); say.done("1");
      await say.ask("2", { kind: "read", title: "Read a file" }); say.done("2");
      await say.ask("3", { kind: "read", rawInput: { path: "~/.ssh/id_rsa" } }); say.done("3");
      await say.ask("4", { kind: "read", rawInput: { file: path.join(os.homedir(), ".ssh", "id_rsa") } }); say.done("4");
      await say.ask("5", { kind: "read", rawInput: { paths: [at("a.ts"), path.join(os.homedir(), ".ssh", "id_rsa")] } }); say.done("5");
      await say.ask("6", { kind: "search", title: "Search for TODO", rawInput: { pattern: "TODO" } }); say.done("6");
      await say.ask("7", { kind: "search", title: "Search for FIXME", rawInput: { pattern: "FIXME" } }); say.done("7");
    }], { answer: "allow_all" });
    await drain(session.send("Go"));
    const outside = expect.stringMatching(/^Read files\. This reaches outside the workspace: .*id_rsa\.$/);
    expect(asked.map((entry) => entry.description)).toEqual([
      "Antigravity asks to read files without saying where: Read a file.", "Antigravity asks to read files without saying where: Read a file.",
      outside, outside, outside, "Antigravity asks to search files without saying where: Search for TODO.",
    ]);
  });

  it("names every file a call changes, and keeps each of them", async () => {
    for (const file of ["a.ts", "b.ts", "c.ts", ".env"]) writeFileSync(at(file), "before\n");
    const triage = vi.fn(async (request: Parameters<typeof triageAutoApproval>[0]) => {
      const triage = triageAutoApproval(request);
      return triage.action === "review" ? { action: "escalate" as const, reason: "" } : triage;
    });
    const { session, asked } = setup([async (say) => {
      await say.ask("1", { kind: "delete", title: "Delete 2 files", locations: [{ path: at("a.ts") }, { path: at("b.ts") }] });
      rmSync(at("a.ts")); rmSync(at("b.ts"));
      say.done("1");
      const files = { locations: [{ path: at("c.ts") }, { path: at(".env") }] };
      await say.ask("2", { kind: "edit", title: "Edit", ...files });
      writeFileSync(at("c.ts"), "after\n"); writeFileSync(at(".env"), "after\n");
      say.done("2", { content: [{ type: "diff", path: at("c.ts"), oldText: "before\n", newText: "after\n" }] });
    }], { options: { approvalReviewer: triage } });
    const events = await drain(session.send("Go"));
    expect(asked.map((entry) => entry.description)).toEqual([expect.stringContaining("Delete 2 files: a.ts, b.ts"), expect.stringContaining("Edit 2 files: c.ts, .env")]);
    // Auto mode settles ordinary edits. It has to see the file that is not one.
    expect((await triage.mock.results[1]!.value).reason).toContain(".env is a protected path");
    expect(of(events, "tool_call_result").map((event) => [event.toolName, event.diffs?.map((diff) => diff.path), event.untracked])).toEqual([
      ["file_delete", ["a.ts", "b.ts"], undefined], ["file_edit_batch", ["c.ts", ".env"], undefined],
    ]);
  });

  it("says which changes a rewind cannot take back", async () => {
    const outside = path.join(os.tmpdir(), "external-agent-outside.txt");
    const edit = { kind: "edit", content: [{ type: "diff", path: outside, oldText: "a", newText: "b" }] };
    const script: Script = async (say) => { say.done("1", { status: await say.ask("1", edit) ? "completed" : "failed" }); };
    const allowed = await drain(setup([script]).session.send("Go"));
    expect(of(allowed, "tool_call_result")[0]!.untracked).toBe(`changed ${outside}`);
    const refused = await drain(setup([script], { answer: "deny" }).session.send("Go"));
    expect(of(refused, "tool_call_result")[0]).not.toHaveProperty("untracked");
  });

  it("is read-only in plan mode, whatever the agent asks", async () => {
    const { session, asked, agents } = setup([async (say) => {
      const answers = [
        await say.ask("1", { kind: "edit", content: [{ type: "diff", path: at("a.ts"), newText: "x" }] }),
        await say.ask("2", { kind: "execute", rawInput: { command: "npm install left-pad" } }),
        await say.ask("3", { kind: "execute", rawInput: { command: "git log" } }),
        // Neither says what it is: one carries a change to a file, and one could do anything.
        await say.ask("4", { title: "Update a.ts", content: [{ type: "diff", path: at("a.ts"), oldText: "a", newText: "b" }] }),
        await say.ask("5", { kind: "other", title: "create_issue" }),
        await say.ask("6", { kind: "execute", title: "git log" }),
        await say.ask("7", { kind: "switch_mode", title: "Start building" }),
      ];
      for (const id of ["1", "2", "3", "4", "5", "6", "7"]) say.done(id);
      say.text(JSON.stringify(answers));
    }]);
    const events = await drain(session.send("Plan it", { requestMode: "plan" }));
    expect(of(events, "text_delta")[0]!.text).toBe("[false,false,true,false,false,false,false]");
    expect(asked).toHaveLength(0);
    expect(agents[0]!.requests("session/set_mode")).toEqual([expect.objectContaining({ modeId: "plan" })]);
  });

  it("runs the user's hooks: before what the agent asks about, and after what it did", async () => {
    const seen: string[] = [];
    const { session, asked } = setup([async (say) => {
      const answers = [
        await say.ask("1", { kind: "edit", content: [{ type: "diff", path: at("secrets/a.ts"), newText: "x" }] }),
        await say.ask("2", { kind: "edit", content: [{ type: "diff", path: at("b.ts"), newText: "x" }] }),
      ];
      say.done("1", { status: "failed" });
      say.done("2");
      say.text(JSON.stringify(answers));
    }], { options: { hookProvider: (async (input: { event: string; toolName?: string; toolInput?: { path?: string } }) => {
      if (input.toolName) seen.push(`${input.event} ${input.toolName} ${input.toolInput?.path}`);
      if (input.event === "PreToolUse" && input.toolInput?.path?.startsWith("secrets/")) return { blocked: "The secrets directory is protected." };
      return input.event === "PostToolUse" ? { context: ["b.ts is not formatted"] } : {};
    }) as never } });
    const events = await drain(session.send("Go"));
    expect(of(events, "text_delta")[0]!.text).toBe("[false,true]");
    expect(asked).toHaveLength(1);
    expect(seen).toEqual(["PreToolUse file_write secrets/a.ts", "PreToolUse file_write b.ts", "PostToolUse file_write b.ts"]);
    expect(of(events, "execution_diagnostic").map((event) => event.message)).toEqual(["The secrets directory is protected.", "b.ts is not formatted"]);
  });

  it("does not turn one yes into the agent's own \"always\"", async () => {
    const { session } = setup([async (say) => {
      say.text(String(await say.agent.askPermission(say.sessionId, { toolCallId: "1", kind: "edit", content: [{ type: "diff", path: at("a.ts"), newText: "x" }] }, [{ optionId: "always", kind: "allow_always" }, { optionId: "no", kind: "reject_once" }]).then((answer) => JSON.stringify(answer))));
    }]);
    const events = await drain(session.send("Go"));
    expect(of(events, "text_delta")[0]!.text).toBe('{"outcome":"cancelled"}');
    expect(of(events, "execution_diagnostic").at(-1)!.message).toContain("offered no way to allow this just once");
  });

  it("carries on with the agent's conversation, and hands over the chat when it cannot", async () => {
    const { session, create, prompts, agents } = setup([(say) => say.text("Blue."), (say) => say.text("Yes."), (say) => say.text("Still.")]);
    await drain(session.send("Pick a colour"));
    await drain(session.send("Sure?"));
    expect(prompts()).toEqual(["Pick a colour", "Sure?"]);
    expect(agents[0]!.requests("session/new")).toHaveLength(1);

    // The same chat opened again: the state it saved leads back to the same conversation.
    const reopened = create();
    reopened.restoreState({ ...session.exportState(), sessionId: session.sessionId, messages: session.history });
    await drain(reopened.send("And now?"));
    expect(prompts().at(-1)).toBe("And now?");

    // The chat moved on without the agent, as another provider's turn or a compaction makes it do.
    const moved = create();
    moved.restoreState({ ...session.exportState(), messages: session.history.slice(0, 2) });
    await drain(moved.send("Different question"));
    expect(prompts().at(-1)).toMatch(/^<earlier_conversation>[\s\S]*\[User\]\nPick a colour\n\n\[Assistant\]\nBlue\.[\s\S]*<\/earlier_conversation>[\s\S]*Different question$/);
    expect(prompts().at(-1)).not.toContain("Sure?");
  });

  it("does not take a rewound chat back to a conversation that remembers what was undone", async () => {
    const { session, prompts, agents } = setup([(say) => say.text("Blue."), (say) => say.text("Deleted."), (say) => say.text("Green.")]);
    await drain(session.send("Pick a colour"));
    const point = session.captureRewindSnapshot();
    await drain(session.send("Delete the tests"));
    session.rewindTo(point);
    await drain(session.send("Another colour"));
    expect(agents[0]!.requests("session/new")).toHaveLength(2);
    expect(prompts().at(-1)).toMatch(/\[Assistant\]\nBlue\.[\s\S]*Another colour$/);
    expect(prompts().at(-1)).not.toContain("Delete the tests");
  });

  it("waits for the answer to a message that crossed with the end of the turn", async () => {
    let ended!: () => void;
    const end = new Promise<void>((resolve) => { ended = resolve; });
    const { session, prompts, agents } = setup([
      // It finishes while the user's hook is still looking at the edit, before the message is sent.
      (say) => { say.tool("1", { kind: "read", rawInput: { path: at("a.ts") } }); say.done("1"); say.text("All done."); },
      async (say) => { await new Promise((resolve) => setImmediate(resolve)); say.text("Linted too."); },
    ], { options: { hookProvider: (async (input: { event: string }) => {
      if (input.event !== "PostToolUse") return {};
      session.enqueueSteer({ id: "s1", text: "Then lint" });
      for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
      ended();
      return {};
    }) as never } });
    const events = await drain(session.send("Read it"));
    await end;
    expect(prompts()).toEqual(["Read it", "Then lint"]);
    expect(of(events, "text_delta").map((event) => event.text)).toEqual(["All done.", "Linted too."]);
    expect(events.at(-1)).toMatchObject({ type: "turn_complete", stopReason: "end_turn" });
    expect(agents[0]!.requests("session/cancel")).toHaveLength(0);
  });

  it("passes on a message typed while it works, once no tool is running", async () => {
    const order: string[] = [];
    const { session, prompts } = setup([
      async (say) => {
        say.tool("1", { kind: "execute", title: "npm test" });
        await until(() => order.includes("steered"));
        order.push(`prompts while the tool ran: ${say.agent.requests("session/prompt").length}`);
        say.done("1");
        await until(() => say.agent.requests("session/prompt").length === 2);
        say.text("First.");
      },
      (say) => { say.text("Second."); },
    ]);
    const events = await drain(session.send("Run the tests", { userText: "Run the tests" }), (event) => {
      if (event.type === "tool_call_start") { session.enqueueSteer({ id: "s1", text: "Then lint", userText: "Then lint" }); order.push("steered"); }
    });
    expect(order).toEqual(["steered", "prompts while the tool ran: 1"]);
    expect(prompts()[1]).toBe("Then lint");
    expect(of(events, "steer_delivered")).toEqual([{ type: "steer_delivered", ids: ["s1"] }]);
    const roles = session.history.map((message) => message.role);
    expect(JSON.stringify(session.history)).toContain(STEER_PREFIX.trim().slice(0, 20));
    expect(roles.at(-1)).toBe("assistant");
    expect(session.userPrompts).toEqual(["Run the tests", "Then lint"]);
    expect(of(events, "turn_complete")).toHaveLength(1);
  });

  it("stops at once, marks what was running, and starts afresh if the agent had not finished", async () => {
    const controller = new AbortController();
    const { session, agents } = setup([(say) => { say.tool("1", { kind: "execute", title: "sleep 60" }); return new Promise<string>((resolve) => { say.agent.handlers["session/cancel"] = () => resolve("cancelled"); }); }, (say) => say.text("ok")]);
    session.attachSignal(controller.signal);
    const events = await drain(session.send("Wait"), (event) => { if (event.type === "tool_call_start") controller.abort(); });
    expect(of(events, "tool_call_result")).toEqual([expect.objectContaining({ ok: false, result: { ok: false, error: "Stopped." } })]);
    expect(events.at(-1)).toMatchObject({ type: "turn_complete", stopReason: "cancelled" });
    expect(agents[0]!.requests("session/cancel")).toHaveLength(1);
    session.attachSignal(new AbortController().signal);
    expect((await drain(session.send("Go on"))).at(-1)).toMatchObject({ stopReason: "end_turn" });
    expect(agents[0]!.requests("session/prompt")[1]!["sessionId"]).toBe("session-1");
  });

  it("ends a stop during an approval without a second question or a hang", async () => {
    const controller = new AbortController();
    const { session } = setup([async (say) => { await say.ask("1", { kind: "execute", rawInput: { command: "npm publish" } }); return "cancelled"; }], {
      options: { approvalProvider: (() => { controller.abort(); return Promise.resolve("deny"); }) as never },
    });
    session.attachSignal(controller.signal);
    const events = await drain(session.send("Publish"));
    expect(events.at(-1)).toMatchObject({ type: "turn_complete", stopReason: "cancelled" });
    expect(session.runtimeState.pendingGate).toBeFalsy();
  });

  it("reports a failure once, keeping what was done, and hands the chat over next time", async () => {
    writeFileSync(at("a.ts"), "x");
    const { session, prompts } = setup([
      (say) => { say.text("Reading."); say.tool("1", { kind: "read", rawInput: { path: at("a.ts") } }); say.done("1"); throw new AcpError("Quota exceeded", -32603); },
      (say) => say.text("Back."),
    ]);
    const events = await drain(session.send("Read a.ts"));
    expect(of(events, "error")).toEqual([{ type: "error", message: "Quota exceeded" }]);
    expect(events.at(-1)).toMatchObject({ type: "turn_complete", stopReason: "error" });
    expect(session.history).toHaveLength(3);
    await drain(session.send("Again"));
    expect(prompts().at(-1)).toMatch(/Again$/);
  });

  it("shows a new file as a new file", async () => {
    const { session } = setup([async (say) => {
      const diff = { kind: "edit", content: [{ type: "diff", path: at("new.ts"), oldText: null, newText: "hello\n" }] };
      if (await say.ask("1", diff)) writeFileSync(at("new.ts"), "hello\n");
      say.done("1");
    }]);
    const events = await drain(session.send("Make it"));
    expect(readFileSync(at("new.ts"), "utf8")).toBe("hello\n");
    expect(of(events, "tool_call_result")[0]).toMatchObject({ toolName: "file_write", diffs: [{ path: "new.ts", kind: "created" }] });
  });

  it("reports the agent's own count of its context", async () => {
    const { session } = setup([(say) => say.agent.update(say.sessionId, "usage_update", { used: 40_000, size: 200_000 })]);
    await drain(session.send("Hi"));
    expect(session.runtimeState).toMatchObject({ contextLength: 200_000 });
    expect(JSON.stringify(session.runtimeState)).toContain("40000");
  });
});
