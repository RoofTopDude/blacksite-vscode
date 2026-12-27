import { describe, expect, it, vi } from "vitest";
import { AttentionCenter } from "../../src/chat/attention.js";
import { PlanRunController, type RunControllerHost } from "../../src/chat/plan-run-controller.js";

/* The controller against a scripted chat: what an answer, an event or a stop turns into. */

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

function setup(options: { live?: boolean; run?: Record<string, unknown>; decision?: Record<string, unknown>; unavailable?: string } = {}) {
  const posts: Any[] = [];
  const steers: Any[] = [];
  const sent: Array<{ content: string; request: Any }> = [];
  const session = {
    sessionId: "s1", history: [], runtimeState: { verification: { status: "idle", mutations: [] } },
    enqueueSteer: (steer: Any) => { steers.push(steer); }, setRunNotice: vi.fn(), clearApprovalGrants: vi.fn(),
  };
  const view: Any = { visible: true };
  const icon: { badge?: { value: number } } = {};
  const host = {
    context: { workspaceState: { get: () => undefined, update: async () => undefined } },
    workspaceRoot: "/ws",
    planning: { read: () => ({ plans: [] }), dispatch: vi.fn(async () => ({ ok: true })) },
    graphAnnotations: undefined,
    steerLog: new Map<string, string>(),
    runner: () => ({ busy: false, setRunView() {}, acknowledgeRun() {} }),
    editDiffs: () => ({ sequence: 0 }),
    toolchains: () => ({ current: () => ({}) }),
    view: () => view,
    viewReady: () => true,
    setBadge: (badge: { value: number } | undefined) => { icon.badge = badge; },
    session: () => session,
    liveTurnId: () => (options.live ? "t1" : undefined),
    endTurn: () => undefined,
    post: (message: Any) => { posts.push(message); },
    settings: () => ({ provider: "anthropic", providerSettings: {}, maxIterations: 40 }),
    providerSettings: () => ({ model: "m" }),
    workspaceRoots: () => ["/ws"],
    approvalMode: () => "ask",
    laneContracts: () => ({}),
    spendCeilingMessage: () => undefined,
    postRunError: vi.fn(),
    postSessionState: () => undefined,
    modelCredential: async () => "key",
    unavailable: () => options.unavailable,
    ensureSession: async () => session,
    startSession: async () => session,
    restoreSession: () => undefined,
    send: async (content: string, _meta: unknown, _images: unknown, request: Any) => { sent.push({ content, request }); },
  } as unknown as RunControllerHost;
  const resolved: Any[] = [];
  const service: Any = {
    current: options.run, active: options.run,
    view: () => null, runBranch: () => undefined, pause: vi.fn(), settleSnapshots: vi.fn(async () => undefined),
    decision: () => options.decision,
    resolveDecision: (...args: unknown[]) => { resolved.push(args); },
    noteAgentEvent() {}, noteProgress() {}, noteToolFailure: vi.fn(), noteTurnEnd: () => undefined,
  };
  const attention = new AttentionCenter();
  const runs = new PlanRunController(host);
  runs.attach(service, attention);
  return { runs, posts, steers, sent, view, icon, attention, service, resolved, session };
}

const command = { id: "D1", kind: "command", status: "open", description: "npm publish", fingerprint: "fp1" };

describe("an answer to a queued decision", () => {
  it("joins the turn that is running", async () => {
    const { runs, steers, sent, resolved } = setup({ live: true, run: { status: "running" }, decision: command });
    await runs.decide("D1", "approve", []);
    expect(resolved).toEqual([["D1", "approved", "Approved"]]);
    expect(steers).toHaveLength(1);
    expect(steers[0].text).toContain("The user approved: npm publish");
    // The reviewers read typed requests as intent, so a relayed answer must not look like one.
    expect(steers[0].userText).toBe("");
    expect(sent).toHaveLength(0);
  });

  it("approves that one call, once", async () => {
    const { runs } = setup({ live: true, run: { status: "running" }, decision: command });
    await runs.decide("D1", "approve", []);
    expect(runs.takePreapproval("fp1")).toBe("D1");
    expect(runs.takePreapproval("fp1")).toBeUndefined();
  });

  it("starts the next turn when the run was only waiting for the user", async () => {
    const { runs, sent } = setup({ run: { status: "waiting_user" }, decision: command });
    await runs.decide("D1", "decline", []);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.content).toContain("The user declined: npm publish");
    expect(sent[0]!.content).toContain("Do not run it or reach the same result another way");
    expect(sent[0]!.request.preserveRequestMode).toBe(true);
  });

  it("waits for the next turn when the run is paused", async () => {
    const { runs, sent } = setup({ run: { status: "paused" }, decision: command });
    await runs.decide("D1", "approve", []);
    expect(sent).toHaveLength(0);
    expect(runs.takeDecisionNotes()).toContain("The user approved");
    expect(runs.takeDecisionNotes()).toBe("");
  });

  it("approves every queued command and edit at once when bypass is turned on, and leaves questions", async () => {
    const queued = [command, { ...command, id: "D2", kind: "question", fingerprint: undefined }, { ...command, id: "D3", kind: "edit", description: "Apply changes to 1 file(s)", fingerprint: "fp3" }];
    const { runs, sent, resolved, service } = setup({ run: { status: "waiting_user" } });
    service.openDecisions = () => queued;
    expect(runs.queuedApprovals().map((decision) => decision.id)).toEqual(["D1", "D3"]);
    runs.approveQueued();
    expect(resolved.map(([id, status]) => [id, status])).toEqual([["D1", "approved"], ["D3", "approved"]]);
    // One turn for all of them: a second launch would run beside the first.
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.content).toContain("The user approved: npm publish");
    expect(sent[0]!.content).toContain("Make the same edit again");
    expect([runs.takePreapproval("fp1"), runs.takePreapproval("fp3")]).toEqual(["D1", "D3"]);

    service.active = undefined;
    expect(runs.queuedApprovals()).toEqual([]);
  });

  it("says so when the decision has gone or was already answered", async () => {
    const gone = setup({ run: { status: "running" } });
    await gone.runs.decide("D9", "approve", []);
    expect(gone.posts.at(-1).message).toContain("no longer waiting");
    const done = setup({ run: { status: "running" }, decision: { ...command, status: "approved" } });
    await done.runs.decide("D1", "approve", []);
    expect(done.posts.at(-1).message).toContain("already been answered");
  });
});

describe("a chat that cannot carry out a plan run", () => {
  it("says so instead of starting one, and starts no turn of one", async () => {
    const { runs, posts, sent, service } = setup({ run: { status: "waiting_user" }, decision: command, unavailable: "Not with this provider." });
    await runs.start("p1", {});
    expect(posts).toContainEqual({ type: "plan_run_notice", level: "error", message: "Not with this provider." });
    await runs.decide("D1", "approve", []);
    await vi.waitFor(() => expect(service.pause).toHaveBeenCalled());
    expect(sent).toHaveLength(0);
  });
});

describe("what the agent's events raise", () => {
  it("shows an approval on the icon until it is settled", () => {
    const { runs, icon } = setup();
    runs.observe({ type: "approval_pending", toolCallId: "t1", description: "Run npm publish" } as Any);
    expect(icon.badge?.value).toBe(1);
    runs.observe({ type: "approval_result", toolCallId: "t1" } as Any);
    expect(icon.badge).toBeUndefined();
  });

  it("counts a real failure during a run, but not a gate that was queued", () => {
    const { runs, service } = setup({ run: { status: "running" } });
    runs.observe({ type: "tool_call_result", ok: false, toolCallId: "a", toolName: "shell_run", summary: "", result: { deferred: true } } as Any);
    expect(service.noteToolFailure).not.toHaveBeenCalled();
    runs.observe({ type: "tool_call_result", ok: false, toolCallId: "b", toolName: "shell_run", summary: "", result: { error: "exit 1" } } as Any);
    expect(service.noteToolFailure).toHaveBeenCalledWith("shell_run", "exit 1");
  });

  it("holds a finished step's answer until its restore point is taken", async () => {
    const { runs, service } = setup({ run: { status: "running" } });
    await runs.planning().dispatch("update", {}, { sessionId: "s1" } as Any);
    expect(service.settleSnapshots).toHaveBeenCalledOnce();
    await runs.planning().dispatch("list", {}, { sessionId: "s1" } as Any);
    expect(service.settleSnapshots).toHaveBeenCalledOnce();
  });
});
