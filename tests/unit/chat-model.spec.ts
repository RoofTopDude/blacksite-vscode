import { describe, expect, it } from "vitest";
import {
  createChatState,
  createUserTurn,
  createAssistantTurn,
  artifactCallsOf,
  artifactKey,
  ensureToolCall,
  applyToolResult,
  applyApprovalPending,
  applyApprovalResult,
  addQuestionCard,
  answerQuestionCard,
  expireOpenGates,
  expireQuestionCard,
  questionCardResolved,
  questionCardSettled,
  setQuestionDraft,
  appendText,
  appendThinking,
  MAX_LIVE_TEXT_CHARS,
  finalizeThinking,
  thinkingElapsedMs,
  thinkingTextOf,
  thinkingTickerLine,
  finalizeTurn,
  restoreConversation,
  conversationChangeLedger,
  conversationStats,
  turnChrome,
  turnIsLive,
  toolCallLiveElapsedMs,
  placeholderText,
  toolStateClass,
  latestAssistantTurn,
  lastUserPrompt,
  lastUserRequest,
  userPromptHistory,
  resetConversation,
  ensureLaneTurn,
  currentRoundHasText,
  pendingItemsOf,
  boundRetainedResult,
  MAX_RETAINED_RESULT_CHARS,
  turnNarrative,
  checkpointLiveResponse,
  resetLiveResponse,
  searchesOf,
  applyProviderActivity,
  toolDiffFor,
} from "../../src/webview/react/lib/chat-model.js";

/* ── helpers ──────────────────────────────────────────────────────────────── */

function freshState() {
  return createChatState();
}

describe("what a web search found", () => {
  it("keeps the links and Google's chips for the answer, and the chips out of the row's result", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "turn-1");
    const call = ensureToolCall(state, turn, { toolCallId: "s1", toolName: "web_search", input: { query: "node lts" } });
    applyToolResult(turn, call, {
      ok: true, hosted: "Google", query: "node lts", suggestionsHtml: "<div>chips</div>",
      results: [{ title: "Node", url: "https://nodejs.org/", snippet: "v24" }, { title: "Node again", url: "https://nodejs.org/" }, { url: "javascript:alert(1)" }],
    }, 5);
    expect(searchesOf(turn)).toEqual([{ sources: [{ url: "https://nodejs.org/", title: "Node", snippet: "v24" }], suggestionsHtml: "<div>chips</div>" }]);
    expect(JSON.stringify(call.result)).not.toContain("chips");
  });
});

describe("provider activity", () => {
  it("updates the live phase timer without inserting assistant text or diagnostics", () => {
    const turn = createAssistantTurn(freshState(), "turn-1");
    applyProviderActivity(turn, "waiting", "Waiting for Bedrock", 100);
    expect(turn.providerActivity).toEqual({ phase: "waiting", message: "Waiting for Bedrock", startedAt: 100 });
    applyProviderActivity(turn, "retrying", "Retrying in 3s", 200);
    expect(turn.providerActivity?.startedAt).toBe(200);
    expect(turn.raw).toBe("");
    expect(turn.diagnostics).toEqual([]);
    applyProviderActivity(turn, "idle", "", 300);
    expect(turn.providerActivity).toBeUndefined();
  });

  it("clears activity on completion and ignores late activity events", () => {
    const turn = createAssistantTurn(freshState(), "turn-1");
    applyProviderActivity(turn, "thinking", "Bedrock is reasoning");
    finalizeTurn(turn, { status: "complete" });
    expect(turn.providerActivity).toBeUndefined();
    applyProviderActivity(turn, "waiting", "Stale update");
    expect(turn.providerActivity).toBeUndefined();
  });
});

/* ── createUserTurn ───────────────────────────────────────────────────────── */

describe("createUserTurn", () => {
  it("appends a user turn with the correct text", () => {
    const state = freshState();
    const turn = createUserTurn(state, "hello", null);
    expect(state.turns).toHaveLength(1);
    expect(turn.role).toBe("user");
    expect(turn.text).toBe("hello");
    expect(turn.status).toBe("complete");
  });

  it("sets hasMessages to true", () => {
    const state = freshState();
    expect(state.hasMessages).toBe(false);
    createUserTurn(state, "hi", null);
    expect(state.hasMessages).toBe(true);
  });

  it("stores ctxLabel", () => {
    const state = freshState();
    const turn = createUserTurn(state, "hi", "some-label");
    expect(turn.ctxLabel).toBe("some-label");
  });

  it("registers turn in byId map", () => {
    const state = freshState();
    const turn = createUserTurn(state, "hi", null);
    expect(state.byId.get(turn.id)).toBe(turn);
  });
});

/* ── lastUserPrompt ───────────────────────────────────────────────────────── */

describe("lastUserPrompt", () => {
  it("returns null when there are no user turns", () => {
    const state = freshState();
    expect(lastUserPrompt(state)).toBeNull();
    createAssistantTurn(state, "a1");
    expect(lastUserPrompt(state)).toBeNull();
  });

  it("returns the most recent user turn's text", () => {
    const state = freshState();
    createUserTurn(state, "first", null);
    createAssistantTurn(state, "a1");
    createUserTurn(state, "second", null);
    expect(lastUserPrompt(state)).toBe("second");
  });

  it("skips blank user turns and trims", () => {
    const state = freshState();
    createUserTurn(state, "real prompt", null);
    createUserTurn(state, "   ", null);
    expect(lastUserPrompt(state)).toBe("real prompt");
  });
});

/* ── createAssistantTurn ──────────────────────────────────────────────────── */

describe("createAssistantTurn", () => {
  it("appends an assistant turn in streaming state", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "turn-1");
    expect(turn.role).toBe("assistant");
    expect(turn.status).toBe("streaming");
    expect(state.byId.get("turn-1")).toBe(turn);
  });

  it("increments assistantTurnCount", () => {
    const state = freshState();
    createAssistantTurn(state, "t1");
    createAssistantTurn(state, "t2");
    expect(state.assistantTurnCount).toBe(2);
  });
});

/* ── appendText / appendThinking ──────────────────────────────────────────── */

describe("appendText", () => {
  it("accumulates text on the turn", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    appendText(turn, "foo");
    appendText(turn, " bar");
    expect(turn.raw).toBe("foo bar");
  });

  it("bounds pathological live responses so the webview cannot exhaust its heap", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    appendText(turn, "x".repeat(MAX_LIVE_TEXT_CHARS + 100));
    appendText(turn, "y".repeat(100));
    expect(turn.raw.length).toBeLessThanOrEqual(MAX_LIVE_TEXT_CHARS);
    expect(turn.raw).toContain("live response truncated");
  });

  /* The segments are what the transcript renders and `raw` is what the copy action
     yields; if they ever disagree the user sees text they cannot copy, or copies text
     they never saw. The cap is the one place they could drift. */
  it("keeps the segments an exact partition of raw, even at the truncation cap", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    appendText(turn, "x".repeat(MAX_LIVE_TEXT_CHARS + 100));
    appendText(turn, "y".repeat(100));
    expect(turn.textSegments.map((s) => s.text).join("")).toBe(turn.raw);
  });
});

describe("turnNarrative", () => {
  it("treats a turn with no tool calls as a single reply and no updates", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    appendText(turn, "Here is the answer.");
    expect(turnNarrative(turn)).toEqual({ updates: [], reply: "Here is the answer." });
  });

  it("splits prose at each tool call so mid-run updates stay separate from the reply", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    appendText(turn, "Looking at the config first.");
    ensureToolCall(state, turn, { toolCallId: "c1", toolName: "file_read", input: {} });
    appendText(turn, "Found it — now running the tests.");
    ensureToolCall(state, turn, { toolCallId: "c2", toolName: "shell_run", input: {} });
    appendText(turn, "All green.");

    const { updates, reply } = turnNarrative(turn);
    expect(updates.map((s) => s.text)).toEqual([
      "Looking at the config first.",
      "Found it — now running the tests.",
    ]);
    expect(reply).toBe("All green.");
  });

  it("attributes each update to the tool call that ended it", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    appendText(turn, "Reading the file.");
    ensureToolCall(state, turn, { toolCallId: "c1", toolName: "file_read", input: {} });
    expect(turnNarrative(turn).updates[0]?.toolCallIds).toEqual(["c1"]);
  });

  /* A turn ending on a tool call never returned to prose, so its last stretch is still a
     status line. Promoting it to `reply` would present "Now I'll check the tests" as the
     turn's conclusion. */
  it("reports no reply when the turn ended on a tool call", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    appendText(turn, "Now I'll check the tests.");
    ensureToolCall(state, turn, { toolCallId: "c1", toolName: "shell_run", input: {} });

    const { updates, reply } = turnNarrative(turn);
    expect(updates.map((s) => s.text)).toEqual(["Now I'll check the tests."]);
    expect(reply).toBe("");
  });

  it("drops whitespace-only stretches rather than rendering an empty step", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    appendText(turn, "\n\n");
    ensureToolCall(state, turn, { toolCallId: "c1", toolName: "file_read", input: {} });
    appendText(turn, "Done.");
    expect(turnNarrative(turn).updates).toEqual([]);
  });

  it("has nothing to show for a turn that produced no text at all", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    ensureToolCall(state, turn, { toolCallId: "c1", toolName: "file_read", input: {} });
    expect(turnNarrative(turn)).toEqual({ updates: [], reply: "" });
  });

  it("clears segments alongside raw when a failed generation is retried", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    appendText(turn, "Partial answer that died mid-stream");
    resetLiveResponse(turn);
    expect(turn.textSegments).toEqual([]);
    expect(turnNarrative(turn)).toEqual({ updates: [], reply: "" });
  });

  it("rolls back only the failed provider iteration and removes tool calls that never ran", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    appendText(turn, "First I checked the source.");
    const completed = ensureToolCall(state, turn, { toolCallId: "ran", toolName: "file_read", input: {} });
    applyToolResult(turn, completed, { ok: true }, 20);

    checkpointLiveResponse(turn);
    appendText(turn, "Partial retry attempt");
    ensureToolCall(state, turn, { toolCallId: "ghost", toolName: "shell_run", input: {} });
    resetLiveResponse(turn);

    expect(turn.raw).toBe("First I checked the source.");
    expect(turn.toolCallList.map((call) => call.id)).toEqual(["ran"]);
    expect(turn.toolCalls.has("ghost")).toBe(false);
    expect(turnNarrative(turn).updates.map((segment) => segment.text)).toEqual(["First I checked the source."]);
  });

  it("restores a persisted conversation with the same seams a live turn had", () => {
    const state = freshState();
    restoreConversation(state, [
      { role: "user", content: "do the thing" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Checking the file." },
          { type: "tool_use", id: "c1", name: "file_read", input: {} },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: "ok" }] },
      { role: "assistant", content: [{ type: "text", text: "Here is what I found." }] },
    ] as never);

    const turn = latestAssistantTurn(state)!;
    const { updates, reply } = turnNarrative(turn);
    expect(updates.map((s) => s.text)).toEqual(["Checking the file."]);
    expect(reply).toBe("Here is what I found.");
  });
});

describe("appendThinking / finalizeThinking", () => {
  it("accumulates deltas of one burst into a single segment", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    appendThinking(turn, "step1");
    appendThinking(turn, " step2");
    expect(turn.thinkingSegments).toHaveLength(1);
    expect(thinkingTextOf(turn)).toBe("step1 step2");
    expect(turn.thinkingActive).toBe(true);
  });

  it("does not reopen a block the user collapsed mid-stream", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    appendThinking(turn, "step1");
    turn.thinkingOpen = false;
    appendThinking(turn, " step2");
    expect(turn.thinkingOpen).toBe(false);
  });

  it("starts a new segment after a tool call and attributes it", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    appendThinking(turn, "first thought");
    const call = ensureToolCall(state, turn, { toolCallId: "c1", toolName: "read_file", input: {} });
    appendThinking(turn, "second thought");

    expect(turn.thinkingSegments).toHaveLength(2);
    expect(turn.thinkingSegments[0]!.text).toBe("first thought");
    expect(turn.thinkingSegments[0]!.endedAt).not.toBeNull();
    expect(turn.thinkingSegments[0]!.toolCallIds).toEqual([call.id]);
    expect(turn.thinkingSegments[1]!.text).toBe("second thought");
    expect(turn.thinkingSegments[1]!.endedAt).toBeNull();
  });

  it("attributes parallel calls issued after one thought to that same thought", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    appendThinking(turn, "read both files");
    ensureToolCall(state, turn, { toolCallId: "c1", toolName: "read_file", input: {} });
    ensureToolCall(state, turn, { toolCallId: "c2", toolName: "read_file", input: {} });

    expect(turn.thinkingSegments).toHaveLength(1);
    expect(turn.thinkingSegments[0]!.toolCallIds).toEqual(["c1", "c2"]);
  });

  it("caps thinking across all segments, not per segment", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    appendThinking(turn, "x".repeat(MAX_LIVE_TEXT_CHARS - 10));
    ensureToolCall(state, turn, { toolCallId: "c1", toolName: "read_file", input: {} });
    appendThinking(turn, "y".repeat(5000));
    expect(turn.thinkingChars).toBeLessThanOrEqual(MAX_LIVE_TEXT_CHARS);
  });

  it("finalizeThinking seals the open burst, clears active and closes the block", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    appendThinking(turn, "thought");
    finalizeThinking(turn);
    expect(turn.thinkingActive).toBe(false);
    expect(turn.thinkingOpen).toBe(false);
    expect(turn.thinkingSegments[0]!.endedAt).not.toBeNull();
  });

  it("thinkingElapsedMs sums the bursts and excludes time spent in tools", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    turn.thinkingSegments = [
      { text: "a", toolCallIds: [], startedAt: 1000, endedAt: 3000 },
      { text: "b", toolCallIds: [], startedAt: 93000, endedAt: 96000 },
    ];
    // 2s + 3s of reasoning, straddling a 90s tool call that must not be counted.
    expect(thinkingElapsedMs(turn, 96000)).toBe(5000);
  });

  it("thinkingTickerLine returns the trailing line of the open burst", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    appendThinking(turn, "first line\nsecond line");
    expect(thinkingTickerLine(turn)).toBe("second line");
  });

  it("thinkingTickerLine holds the last thought across a burst boundary", () => {
    // A burst seals on every tool call. Going empty here would blank the collapsed row
    // for the whole duration of the tool and then repopulate it, which reads as flicker.
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    appendThinking(turn, "decide what to read");
    ensureToolCall(state, turn, { toolCallId: "c1", toolName: "file_read", input: {} });
    expect(thinkingTickerLine(turn)).toBe("decide what to read");
    finalizeThinking(turn);
    expect(thinkingTickerLine(turn)).toBe("decide what to read");
  });

  it("thinkingTickerLine skips back past a whitespace-only burst", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    appendThinking(turn, "real thought");
    ensureToolCall(state, turn, { toolCallId: "c1", toolName: "file_read", input: {} });
    appendThinking(turn, "   \n  ");
    expect(thinkingTickerLine(turn)).toBe("real thought");
  });

  it("thinkingTickerLine is empty only when nothing has been thought", () => {
    const state = freshState();
    expect(thinkingTickerLine(createAssistantTurn(state, "t1"))).toBe("");
  });
});

describe("artifactCallsOf", () => {
  it("returns only completed deliverable-producing calls", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    const doc = ensureToolCall(state, turn, { toolCallId: "d1", toolName: "transcript_document", input: {} });
    ensureToolCall(state, turn, { toolCallId: "f1", toolName: "file_read", input: {} });
    // Still running — nothing to surface yet.
    expect(artifactCallsOf(turn)).toHaveLength(0);

    applyToolResult(turn, doc, { title: "Report" }, 10);
    expect(artifactCallsOf(turn).map((c) => c.id)).toEqual(["d1"]);
  });

  it("keeps multiple documents in the order they were issued", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    const first = ensureToolCall(state, turn, { toolCallId: "d1", toolName: "transcript_document", input: {} });
    const second = ensureToolCall(state, turn, { toolCallId: "d2", toolName: "transcript_document", input: {} });
    applyToolResult(turn, second, { title: "Second" }, 10);
    applyToolResult(turn, first, { title: "First" }, 10);
    expect(artifactCallsOf(turn).map((c) => c.id)).toEqual(["d1", "d2"]);
  });

  describe("for pieces shown in the reply", () => {
    const shown = (library: string, title = library) => ({ ok: true, shown: true, library, title, kind: "scene", type: "script" });
    const turnShowing = (results: unknown[]) => {
      const state = freshState();
      const turn = createAssistantTurn(state, "t1");
      results.forEach((result, index) => {
        const call = ensureToolCall(state, turn, { toolCallId: `s${index}`, toolName: "ui_show", input: {} });
        if (result) applyToolResult(turn, call, result, 10);
      });
      return turn;
    };

    it("gives one shown twice a single card, where it first appeared", () => {
      const turn = turnShowing([shown("walk-v4"), shown("meadow"), shown("walk-v4", "Town walk, fitted")]);
      expect(artifactCallsOf(turn).map((call) => [artifactKey(call), call.result.title])).toEqual([["library/walk-v4", "Town walk, fitted"], ["library/meadow", "meadow"]]);
    });

    it("keeps the card while it is being shown again, and when that fails", () => {
      expect(artifactCallsOf(turnShowing([shown("walk-v4"), null])).map((call) => call.id)).toEqual(["s0"]);
      expect(artifactCallsOf(turnShowing([shown("walk-v4"), { ok: false, error: "It was not shown." }])).map(artifactKey)).toEqual(["library/walk-v4", "s1"]);
    });

    it("knows a piece whose result came back as text", () => {
      expect(artifactCallsOf(turnShowing([JSON.stringify(shown("walk-v4")), shown("walk-v4")]))).toHaveLength(1);
    });
  });
});

/* ── ensureToolCall ───────────────────────────────────────────────────────── */

describe("ensureToolCall", () => {
  it("creates a new tool call with correct shape", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    const call = ensureToolCall(state, turn, { toolCallId: "tc1", toolName: "file_read", input: { path: "." } });
    expect(call.toolName).toBe("file_read");
    expect(call.state).toBe("running");
    expect(turn.toolCalls.get("tc1")).toBe(call);
    expect(turn.toolCallList).toHaveLength(1);
  });

  it("is idempotent — returns the same call on re-invocation", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    const a = ensureToolCall(state, turn, { toolCallId: "tc1", toolName: "file_read", input: {} });
    const b = ensureToolCall(state, turn, { toolCallId: "tc1", toolName: "file_read", input: {} });
    expect(a).toBe(b);
    expect(turn.toolCallList).toHaveLength(1);
  });

  it("stamps startedAt so a running call can show a live-ticking duration", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    const before = Date.now();
    const call = ensureToolCall(state, turn, { toolCallId: "tc1", toolName: "shell_run", input: {} });
    expect(call.startedAt).not.toBeNull();
    expect(call.startedAt!).toBeGreaterThanOrEqual(before);
  });
});

/* ── toolCallLiveElapsedMs ─────────────────────────────────────────────────── */

describe("toolCallLiveElapsedMs", () => {
  it("prefers the recorded elapsedMs once the call has completed", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    const call = ensureToolCall(state, turn, { toolCallId: "tc1", toolName: "shell_run", input: {} });
    applyToolResult(turn, call, { ok: true }, 250);
    expect(toolCallLiveElapsedMs(call, Date.now() + 100_000)).toBe(250);
  });

  it("ticks live from startedAt while the call is still running", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    const call = ensureToolCall(state, turn, { toolCallId: "tc1", toolName: "shell_run", input: {} });
    const later = call.startedAt! + 4000;
    expect(toolCallLiveElapsedMs(call, later)).toBe(4000);
  });
});

/* ── applyToolResult ──────────────────────────────────────────────────────── */

describe("applyToolResult", () => {
  it("transitions call state from running to ok on success", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    const call = ensureToolCall(state, turn, { toolCallId: "tc1", toolName: "file_read", input: {} });
    applyToolResult(turn, call, { path: "src/foo.ts", sizeBytes: 100 }, 123);
    expect(call.state).toBe("ok");
    expect(call.elapsedMs).toBe(123);
  });

  it("marks call as fail when result has error", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    const call = ensureToolCall(state, turn, { toolCallId: "tc1", toolName: "file_read", input: {} });
    applyToolResult(turn, call, { error: "File not found" }, 50);
    expect(call.state).toBe("fail");
  });

  it("updates failureCount on the turn", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    const call = ensureToolCall(state, turn, { toolCallId: "tc1", toolName: "shell_run", input: {} });
    applyToolResult(turn, call, { error: "Command failed" }, 10);
    expect(turn.failureCount).toBe(1);
  });

  it("bounds a huge tool result it retains, while keeping the preview accurate", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    const call = ensureToolCall(state, turn, { toolCallId: "tc1", toolName: "file_read", input: { path: "big.ts" } });
    const content = "x".repeat(2_000_000); // a 2 MB file read
    applyToolResult(turn, call, { path: "big.ts", sizeBytes: content.length, content }, 5);
    // Preview is computed from the full result before bounding, so the size it reports is the
    // real one (2 MB), not the size of the truncated copy that gets retained below.
    expect(call.preview).toContain("1.9 MB");
    // …but the retained result is capped so the transcript can't accumulate the 2 MB.
    const retained = JSON.stringify(call.result);
    expect(retained.length).toBeLessThan(MAX_RETAINED_RESULT_CHARS + 200);
    expect(retained).toContain("truncated");
  });

  it("keeps small results structured (no truncation)", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    const call = ensureToolCall(state, turn, { toolCallId: "tc1", toolName: "file_read", input: {} });
    const small = { path: "a.ts", sizeBytes: 3, content: "hi" };
    applyToolResult(turn, call, small, 1);
    expect(call.result).toEqual(small);
  });
});

describe("boundRetainedResult", () => {
  it("passes small values through untouched (structured)", () => {
    expect(boundRetainedResult({ a: 1, b: "x" })).toEqual({ a: 1, b: "x" });
    expect(boundRetainedResult("short")).toBe("short");
    expect(boundRetainedResult(null)).toBeNull();
    expect(boundRetainedResult(42)).toBe(42);
  });

  it("truncates an oversized string and an oversized object to a bounded marker string", () => {
    const bigStr = "y".repeat(MAX_RETAINED_RESULT_CHARS + 5000);
    const outStr = boundRetainedResult(bigStr) as string;
    expect(outStr.length).toBeLessThan(MAX_RETAINED_RESULT_CHARS + 100);
    expect(outStr).toContain("truncated");

    const bigObj = { blob: "z".repeat(MAX_RETAINED_RESULT_CHARS + 5000) };
    const outObj = boundRetainedResult(bigObj);
    expect(typeof outObj).toBe("string");
    expect((outObj as string)).toContain("truncated");
  });

  it("leaves an unstringifiable (circular) object as-is rather than throwing", () => {
    const circular: any = {};
    circular.self = circular;
    expect(() => boundRetainedResult(circular)).not.toThrow();
    expect(boundRetainedResult(circular)).toBe(circular);
  });
});

/* ── applyApprovalPending / applyApprovalResult ──────────────────────────── */

describe("approval state machine", () => {
  it("pending sets approvalState and increments approvalCount", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    applyApprovalPending(state, turn, "tc1", "Wants to delete a file", "destructive");
    const call = turn.toolCalls.get("tc1")!;
    expect(call.approvalState).toBe("pending");
    expect(call.approvalDescription).toBe("Wants to delete a file");
    expect(call.approvalTier).toBe("destructive");
    expect(turn.approvalCount).toBe(1);
  });

  it("does not double-increment approvalCount on second pending call", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    applyApprovalPending(state, turn, "tc1", "desc", "");
    applyApprovalPending(state, turn, "tc1", "desc", "");
    expect(turn.approvalCount).toBe(1);
  });

  it("allow decision transitions call to granted", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    applyApprovalPending(state, turn, "tc1", "desc", "");
    applyApprovalResult(turn, "tc1", true, "allow");
    const call = turn.toolCalls.get("tc1")!;
    expect(call.approvalState).toBe("granted");
    expect(call.approvalDecision).toBe("allow");
  });

  it("deny decision marks call as fail", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    applyApprovalPending(state, turn, "tc1", "desc", "");
    applyApprovalResult(turn, "tc1", false, "deny");
    const call = turn.toolCalls.get("tc1")!;
    expect(call.approvalState).toBe("denied");
    expect(call.state).toBe("fail");
    expect(turn.failureCount).toBe(1);
  });

  it("toolStateClass returns pending when approval is pending", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    applyApprovalPending(state, turn, "tc1", "desc", "");
    const call = turn.toolCalls.get("tc1")!;
    expect(toolStateClass(call)).toBe("pending");
  });
});

/* ── addQuestionCard / answerQuestionCard ─────────────────────────────────── */

describe("question cards", () => {
  const opts = [{ key: "yes", label: "Yes" }, { key: "no", label: "No" }];
  const oneQuestion = [{ question: "Continue?", options: opts }];

  it("adds a question card", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    addQuestionCard(state, turn, "qc1", oneQuestion);
    expect(turn.questionCards).toHaveLength(1);
    expect(turn.questionCards[0]!.items[0]).toEqual({ question: oneQuestion[0], answer: null, draft: null });
  });

  it("is idempotent — does not duplicate on second add", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    addQuestionCard(state, turn, "qc1", oneQuestion);
    addQuestionCard(state, turn, "qc1", oneQuestion);
    expect(turn.questionCards).toHaveLength(1);
  });

  it("answerQuestionCard records the answer and drops the draft", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    addQuestionCard(state, turn, "qc1", oneQuestion);
    setQuestionDraft(turn, "qc1", 0, { keys: ["no"] });
    answerQuestionCard(turn, "qc1", 0, { keys: ["yes"], text: "but only once" });
    expect(turn.questionCards[0]!.items[0]).toMatchObject({ answer: { keys: ["yes"], text: "but only once" }, draft: null });
  });

  it("records an explicit decline as a resolved response", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    addQuestionCard(state, turn, "qc1", oneQuestion);

    answerQuestionCard(turn, "qc1", 0, { keys: [], declined: true });
    const card = turn.questionCards[0]!;
    expect(card.items[0]!.answer).toEqual({ keys: [], declined: true });
    expect(questionCardResolved(card)).toBe(true);
    expect(pendingItemsOf(state)).toEqual([]);
  });

  it("keeps drafted selections pending until the card is submitted", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    addQuestionCard(state, turn, "qc1", oneQuestion);

    setQuestionDraft(turn, "qc1", 0, { keys: ["yes"] });
    expect(turn.questionCards[0]!.items[0]).toMatchObject({ draft: { keys: ["yes"] }, answer: null });
    expect(pendingItemsOf(state)).toHaveLength(1);
  });

  it("holds multiple questions in one set, answered independently", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    addQuestionCard(state, turn, "qc1", [{ question: "First?", options: opts }, { question: "Second?", options: opts, multiSelect: true }]);
    expect(turn.questionCards[0]!.items).toHaveLength(2);
    answerQuestionCard(turn, "qc1", 1, { keys: ["yes", "no"] });
    expect(turn.questionCards[0]!.items[0]!.answer).toBeNull();
    expect(turn.questionCards[0]!.items[1]!.answer).toEqual({ keys: ["yes", "no"] });
  });

  it("stamps a monotonic pendingSeq on each new card", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    addQuestionCard(state, turn, "qc1", [{ question: "First?", options: opts }]);
    addQuestionCard(state, turn, "qc2", [{ question: "Second?", options: opts }]);
    expect(turn.questionCards[1]!.pendingSeq).toBeGreaterThan(turn.questionCards[0]!.pendingSeq);
  });

  /* An expired card is one the host can no longer receive an answer for. It must leave the
     action bar immediately: answering it would mark the question done on screen while the
     agent never hears the answer — the exact "my answers are ignored" failure. */
  it("expireQuestionCard removes the card from the pending queue without inventing an answer", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    addQuestionCard(state, turn, "qc1", oneQuestion);
    expect(pendingItemsOf(state)).toHaveLength(1);

    expect(expireQuestionCard(turn, "qc1", "The run was cancelled.")).toBe(true);

    const card = turn.questionCards[0]!;
    expect(card.expiredReason).toBe("The run was cancelled.");
    expect(card.items[0]!.answer).toBeNull();
    expect(questionCardResolved(card)).toBe(false);
    expect(questionCardSettled(card)).toBe(true);
    expect(pendingItemsOf(state)).toEqual([]);
  });

  it("expireQuestionCard leaves an already-answered card alone", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    addQuestionCard(state, turn, "qc1", oneQuestion);
    answerQuestionCard(turn, "qc1", 0, { keys: ["yes"] });

    expect(expireQuestionCard(turn, "qc1", "too late")).toBe(false);
    expect(turn.questionCards[0]!.expiredReason).toBeNull();
    expect(turn.questionCards[0]!.items[0]!.answer).toEqual({ keys: ["yes"] });
  });

  it("expireOpenGates closes open cards and approvals across a turn and its lanes", () => {
    const state = freshState();
    const lane = ensureLaneTurn(state, { laneId: "lane1", label: "Refactor tests", id: "t1" })!;
    const turn = state.byId.get(state.currentLiveTurnId!)!;
    addQuestionCard(state, turn, "qc1", oneQuestion);
    ensureToolCall(state, turn, { toolCallId: "sh1", toolName: "shell_run", input: { command: "rm -rf build" } });
    applyApprovalPending(state, turn, "sh1", "Run rm -rf build", "destructive", false);
    addQuestionCard(state, lane, "qc2", oneQuestion);

    expect(pendingItemsOf(state)).toHaveLength(3);
    expireOpenGates(turn, "The run ended before this was answered.");

    expect(pendingItemsOf(state)).toEqual([]);
    // "expired" must stay distinct from "denied" — nobody decided anything here.
    expect(turn.toolCalls.get("sh1")!.approvalState).toBe("expired");
    expect(turn.toolCalls.get("sh1")!.approvalDecision).toBeNull();
    expect(lane.questionCards[0]!.expiredReason).toBe("The run ended before this was answered.");
  });
});

/* ── subagent lanes and follow-ups ────────────────────────────────────────── */

describe("ensureLaneTurn follow-ups", () => {
  function spawnedLane() {
    const state = freshState();
    const lane = ensureLaneTurn(state, { laneId: "lane1", label: "Audit auth", task: "Audit auth", id: "t1" })!;
    appendText(lane, "Original answer.");
    finalizeTurn(lane, { status: "complete" });
    return { state, lane };
  }

  it("reuses the same lane rather than opening a second one for the same subagent", () => {
    const { state, lane } = spawnedLane();
    const resumed = ensureLaneTurn(state, { laneId: "lane1", task: "And the session cookie?", isFollowUp: true, id: "t2" });
    expect(resumed).toBe(lane);
    const parent = state.byId.get(state.currentLiveTurnId!)!;
    expect(parent.lanes.filter((l) => l.id === "lane1")).toHaveLength(1);
  });

  it("reopens a finished lane so the follow-up streams somewhere visible", () => {
    // The bug this covers: the lane stayed "complete", so everything the follow-up produced
    // was written into a tile the transcript still rendered as finished and collapsed.
    const { state, lane } = spawnedLane();
    ensureLaneTurn(state, { laneId: "lane1", task: "And the session cookie?", isFollowUp: true, id: "t2" });

    expect(lane.status).toBe("streaming");
    expect(lane.endedAt).toBeNull();
    expect(lane.rounds).toHaveLength(1);
    expect(lane.rounds![0]!.message).toBe("And the session cookie?");
    // Recorded at the length the lane had already reached, which is what lets the follow-up's
    // own answer be distinguished from the original one.
    expect(lane.rounds![0]!.rawOffset).toBe("Original answer.".length);
  });

  it("reports the follow-up's answer as missing until the follow-up actually produces one", () => {
    const { state, lane } = spawnedLane();
    expect(currentRoundHasText(lane)).toBe(true);

    ensureLaneTurn(state, { laneId: "lane1", task: "And the session cookie?", isFollowUp: true, id: "t2" });
    // The lane is full of the original answer, but this round has said nothing yet — the old
    // whole-lane check reported "already has text" here and dropped the follow-up's answer.
    expect(currentRoundHasText(lane)).toBe(false);

    appendText(lane, "It is HttpOnly.");
    expect(currentRoundHasText(lane)).toBe(true);
    expect(lane.raw).toBe("Original answer.It is HttpOnly.");
  });

  it("does not reopen the lane for the stream events that follow the follow-up's start", () => {
    const { state, lane } = spawnedLane();
    ensureLaneTurn(state, { laneId: "lane1", task: "And the session cookie?", isFollowUp: true, id: "t2" });
    // Lane deltas, tool calls and the lane-end message all arrive under the same laneId and
    // carry no follow-up marker; none of them may open another round.
    ensureLaneTurn(state, { laneId: "lane1", id: "t2" });
    ensureLaneTurn(state, { laneId: "lane1", label: "Audit auth", id: "t2" });
    expect(lane.rounds).toHaveLength(1);
  });

  it("keeps a plain spawn free of rounds", () => {
    const { lane } = spawnedLane();
    expect(lane.rounds ?? []).toEqual([]);
  });
});

/* ── finalizeTurn ─────────────────────────────────────────────────────────── */

describe("finalizeTurn", () => {
  it("transitions status and records stop reason", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    finalizeTurn(turn, { status: "complete", stopReason: "end_turn", iterations: 3 });
    expect(turn.status).toBe("complete");
    expect(turn.stopReason).toBe("end_turn");
    expect(turn.iterations).toBe(3);
    expect(turn.endedAt).not.toBeNull();
  });

  it("keeps the higher iteration count", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    turn.iterations = 5;
    finalizeTurn(turn, { iterations: 3 });
    expect(turn.iterations).toBe(5);
  });
});

/* ── resetConversation ────────────────────────────────────────────────────── */

describe("resetConversation", () => {
  it("clears all turns and maps", () => {
    const state = freshState();
    createUserTurn(state, "hi", null);
    createAssistantTurn(state, "t1");
    resetConversation(state);
    expect(state.turns).toHaveLength(0);
    expect(state.byId.size).toBe(0);
    expect(state.assistantTurnCount).toBe(0);
    expect(state.hasMessages).toBe(false);
  });
});

/* ── latestAssistantTurn ──────────────────────────────────────────────────── */

describe("latestAssistantTurn", () => {
  it("returns null for empty conversation", () => {
    expect(latestAssistantTurn(freshState())).toBeNull();
  });

  it("finds the last assistant turn", () => {
    const state = freshState();
    createUserTurn(state, "hi", null);
    const a = createAssistantTurn(state, "t1");
    createUserTurn(state, "follow-up", null);
    const b = createAssistantTurn(state, "t2");
    expect(latestAssistantTurn(state)).toBe(b);
    void a; // suppress unused warning
  });
});

/* ── conversationStats ────────────────────────────────────────────────────── */

describe("conversationStats", () => {
  it("counts tools and approvals across turns", () => {
    const state = freshState();
    const a = createAssistantTurn(state, "t1");
    ensureToolCall(state, a, { toolCallId: "tc1", toolName: "file_read", input: {} });
    applyApprovalPending(state, a, "tc2", "desc", "");
    const stats = conversationStats(state);
    expect(stats.assistantTurns).toBe(1);
    expect(stats.toolCalls).toBe(2);
    expect(stats.approvals).toBe(1);
  });
});

describe("conversationChangeLedger", () => {
  it("aggregates successful batch-edit files and excludes failed mutations", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    const batch = ensureToolCall(state, turn, {
      toolCallId: "batch",
      toolName: "file_edit_batch",
      input: { edits: [
        { path: "src/a.ts", oldString: "a", newString: "b\nc" },
        { path: "src/b.ts", oldString: "x\ny", newString: "x" },
      ] },
    });
    applyToolResult(turn, batch, { ok: true, files: 2, edits: 2, replacements: 2 }, 10);
    const failed = ensureToolCall(state, turn, {
      toolCallId: "failed",
      toolName: "file_edit",
      input: { path: "src/ignored.ts", oldString: "a", newString: "b" },
    });
    applyToolResult(turn, failed, { ok: false, error: "No match" }, 10);

    const ledger = conversationChangeLedger(state);
    expect(ledger.fileCount).toBe(2);
    expect(ledger.additions).toBe(2);
    expect(ledger.deletions).toBe(2);
    expect(ledger.files).toEqual([
      { path: "src/a.ts", additions: 2, deletions: 1 },
      { path: "src/b.ts", additions: 0, deletions: 1 },
    ]);
  });

  it("points each file at the most recent call that still holds a reviewable diff", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    const first = ensureToolCall(state, turn, {
      toolCallId: "call-1",
      toolName: "file_edit",
      input: { path: "src/a.ts", oldString: "a", newString: "b" },
    });
    applyToolResult(turn, first, { ok: true, path: "src/a.ts", replacements: 1 }, 10, [
      { path: "src/a.ts", additions: 1, deletions: 1, kind: "modified", line: 4 },
    ]);
    const second = ensureToolCall(state, turn, {
      toolCallId: "call-2",
      toolName: "file_edit",
      input: { path: "src/a.ts", oldString: "b", newString: "c" },
    });
    applyToolResult(turn, second, { ok: true, path: "src/a.ts", replacements: 1 }, 10, [
      { path: "src/a.ts", additions: 1, deletions: 1, kind: "modified", line: 9 },
    ]);

    const ledger = conversationChangeLedger(state);
    expect(ledger.files).toHaveLength(1);
    expect(ledger.files[0]!.diffToolCallId).toBe("call-2");
    expect(ledger.files[0]!.diffPath).toBe("src/a.ts");
  });

  it("leaves a file with no snapshot unreviewable rather than guessing a diff", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    const call = ensureToolCall(state, turn, {
      toolCallId: "call-1",
      toolName: "file_edit",
      input: { path: "src/a.ts", oldString: "a", newString: "b" },
    });
    applyToolResult(turn, call, { ok: true, path: "src/a.ts", replacements: 1 }, 10);

    const ledger = conversationChangeLedger(state);
    expect(ledger.files[0]!.diffToolCallId).toBeUndefined();
  });
});

/* ── tool diffs ───────────────────────────────────────────────────────────── */

describe("toolDiffFor", () => {
  function callWithDiffs(diffs: Parameters<typeof applyToolResult>[4]) {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    const call = ensureToolCall(state, turn, {
      toolCallId: "c1",
      toolName: "file_edit_batch",
      input: { edits: [{ path: "src/a.ts", oldString: "a", newString: "b" }] },
    });
    applyToolResult(turn, call, { ok: true, files: 1 }, 10, diffs);
    return call;
  }

  it("finds the diff for a requested path", () => {
    const call = callWithDiffs([
      { path: "src/a.ts", additions: 1, deletions: 0, kind: "modified", line: 3 },
      { path: "src/b.ts", additions: 2, deletions: 0, kind: "created", line: 0 },
    ]);
    expect(toolDiffFor(call, "src/b.ts")!.kind).toBe("created");
    expect(toolDiffFor(call)!.path).toBe("src/a.ts");
  });

  it("matches a path the transcript spells with backslashes or a leading ./", () => {
    const call = callWithDiffs([{ path: "src/a.ts", additions: 1, deletions: 0, kind: "modified", line: 1 }]);
    expect(toolDiffFor(call, ["src", "a.ts"].join("\\"))).toBeDefined();
    expect(toolDiffFor(call, "./SRC/a.ts")).toBeDefined();
  });

  it("returns nothing for a file the host never snapshotted", () => {
    const call = callWithDiffs([{ path: "src/a.ts", additions: 1, deletions: 0, kind: "modified", line: 1 }]);
    expect(toolDiffFor(call, "src/untouched.ts")).toBeUndefined();
  });

  it("keeps existing diffs when a replayed result arrives without them", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    const call = ensureToolCall(state, turn, {
      toolCallId: "c1",
      toolName: "file_edit",
      input: { path: "src/a.ts", oldString: "a", newString: "b" },
    });
    applyToolResult(turn, call, { ok: true, path: "src/a.ts" }, 10, [
      { path: "src/a.ts", additions: 1, deletions: 1, kind: "modified", line: 2 },
    ]);
    // The replay a reconnecting webview receives carries no diffs field.
    applyToolResult(turn, call, { ok: true, path: "src/a.ts" }, 10);
    expect(call.diffs).toHaveLength(1);
  });
});

/* ── turnChrome ───────────────────────────────────────────────────────────── */

describe("turnChrome", () => {
  const ended = (finish: Parameters<typeof finalizeTurn>[1]) => {
    const turn = createAssistantTurn(freshState(), "t1");
    finalizeTurn(turn, finish);
    return turnChrome(turn);
  };

  /* Progress belongs to the status bar, so a turn itself only speaks up when it did not simply
     finish. */
  it("has nothing to say about a turn that is working or that finished", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    expect(turnChrome(turn)).toEqual({ statusClass: "streaming", note: "" });
    applyApprovalPending(state, turn, "tc1", "desc", "");
    expect(turnChrome(turn)).toEqual({ statusClass: "pending", note: "" });
    expect(ended({ status: "complete", stopReason: "end_turn" })).toEqual({ statusClass: "complete", note: "" });
  });

  it("shows an iteration limit and a pause as unfinished work, not as a completion", () => {
    expect(ended({ status: "complete", stopReason: "max_iterations", iterations: 40 })).toEqual({ statusClass: "limit", note: "Iteration limit reached" });
    expect(ended({ status: "complete", stopReason: "paused" })).toEqual({ statusClass: "paused", note: "Paused at the end of a step" });
  });

  it("names any other way a turn stopped early", () => {
    expect(ended({ status: "complete", stopReason: "cancelled" }).note).toMatch(/cancelled|stopped/i);
  });

  it("marks a failed turn; its message is shown on its own", () => {
    expect(ended({ status: "error" })).toEqual({ statusClass: "error", note: "" });
  });
});

/* ── turnIsLive ────────────────────────────────────────────────────────────── */

describe("turnIsLive", () => {
  it("is true only while the turn is streaming", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    expect(turnIsLive(turn)).toBe(true);
    finalizeTurn(turn, { status: "complete" });
    expect(turnIsLive(turn)).toBe(false);
  });
});

/* ── placeholderText ──────────────────────────────────────────────────────── */

describe("placeholderText", () => {
  it("returns error message for errored turn", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    turn.status = "error";
    turn.errorMessage = "Something broke";
    expect(placeholderText(turn)).toBe("Something broke");
  });

  it("returns waiting text when approval is pending", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    applyApprovalPending(state, turn, "tc1", "desc", "");
    expect(placeholderText(turn)).toBe("Waiting on approval to continue.");
  });

  it("returns drafting text for empty streaming turn with no tools", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    expect(placeholderText(turn)).toBe("Drafting response…");
  });
});

/* ── restoreConversation ──────────────────────────────────────────────────── */

describe("restoreConversation", () => {
  it("restores user and assistant turns from messages", () => {
    const state = freshState();
    restoreConversation(state, [
      { role: "user", content: "Hello" },
      { role: "assistant", content: [{ type: "text", text: "Hi there" }] },
    ]);
    expect(state.turns).toHaveLength(2);
    expect(state.turns[0]!.role).toBe("user");
    expect(state.turns[0]!.text).toBe("Hello");
    expect(state.turns[1]!.role).toBe("assistant");
    expect(state.turns[1]!.raw).toBe("Hi there");
    expect(state.turns[1]!.status).toBe("complete");
    expect(state.running).toBe(false);
  });

  it("links tool_use blocks to tool_result blocks in the follow-up user message", () => {
    const state = freshState();
    restoreConversation(state, [
      { role: "user", content: "start" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "tc1", name: "file_read", input: { path: "." } }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "tc1", content: [{ type: "text", text: "contents" }] }],
      },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ]);
    // Two assistant turns merged into two groups
    const assistantTurns = state.turns.filter((t) => t.role === "assistant");
    // First assistant turn has the tool call
    expect(assistantTurns[0]!.toolCallList).toHaveLength(1);
    expect(assistantTurns[0]!.toolCallList[0]!.toolName).toBe("file_read");
  });

  it("restores thinking blocks from history", () => {
    const state = freshState();
    restoreConversation(state, [
      { role: "user", content: "think about it" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "let me reason..." },
          { type: "text", text: "Answer" },
        ],
      },
    ]);
    const assistantTurns = state.turns.filter((t) => t.role === "assistant");
    expect(thinkingTextOf(assistantTurns[0]!)).toBe("let me reason...");
    // After finalization, thinking should be closed
    expect(assistantTurns[0]!.thinkingActive).toBe(false);
    expect(assistantTurns[0]!.thinkingOpen).toBe(false);
  });

  it("clears prior state before restoring", () => {
    const state = freshState();
    createUserTurn(state, "old", null);
    restoreConversation(state, [{ role: "user", content: "new" }]);
    expect(state.turns).toHaveLength(1);
    expect(state.turns[0]!.text).toBe("new");
  });

  it("handles empty messages array gracefully", () => {
    const state = freshState();
    restoreConversation(state, []);
    expect(state.turns).toHaveLength(0);
    expect(state.running).toBe(false);
  });
});

/* ── pendingItemsOf — docked PendingBar source ────────────────────────────── */

describe("pendingItemsOf", () => {
  const opts = [{ key: "yes", label: "Yes" }, { key: "no", label: "No" }];

  it("returns nothing when there is no live conversation", () => {
    expect(pendingItemsOf(freshState())).toEqual([]);
  });

  it("includes a pending approval, keyed to the owning turn", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    applyApprovalPending(state, turn, "tc1", "Wants to run npm install", "network");
    const items = pendingItemsOf(state);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "approval", turnId: turn.id, toolCallId: "tc1", laneId: null, tier: "network" });
  });

  it("includes an unanswered question but excludes an answered one", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    addQuestionCard(state, turn, "qc1", [{ question: "Continue?", options: opts }]);
    const pending = pendingItemsOf(state);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ kind: "question", toolCallId: "qc1" });
    expect(pending[0]!.questions![0]!.question.options).toEqual(opts);

    answerQuestionCard(turn, "qc1", 0, { keys: ["yes"] });
    expect(pendingItemsOf(state)).toHaveLength(0);
  });

  it("excludes a granted or denied approval", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    applyApprovalPending(state, turn, "tc1", "desc", "write");
    applyApprovalResult(turn, "tc1", true, "allow");
    expect(pendingItemsOf(state)).toHaveLength(0);
  });

  it("orders items by creation order (pendingSeq) across separate turns", () => {
    const state = freshState();
    const turnA = createAssistantTurn(state, "t1");
    applyApprovalPending(state, turnA, "tc1", "first", "write");
    const turnB = createAssistantTurn(state, "t2");
    applyApprovalPending(state, turnB, "tc2", "second", "write");
    const items = pendingItemsOf(state);
    expect(items.map((i) => i.toolCallId)).toEqual(["tc1", "tc2"]);
  });

  it("carries the unrecognizedCommand flag through as `unrecognized`", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    applyApprovalPending(state, turn, "tc1", "Run an unknown binary", "write", true);
    expect(pendingItemsOf(state)[0]!.unrecognized).toBe(true);
  });

  it("offers the rule the runtime named, and none when it named none", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    ensureToolCall(state, turn, { toolCallId: "tc1", toolName: "shell_run", input: { command: "npm", args: ["install"] } });
    applyApprovalPending(state, turn, "tc1", "Installs dependencies", "network", false, "", "", [], { irreversible: false, similar: "package installs and updates", rule: "npm install" });
    expect(pendingItemsOf(state)[0]!).toMatchObject({ rule: "npm install", choices: { similar: "package installs and updates" } });
    applyApprovalPending(state, turn, "tc1", "Force-pushes", "destructive", false, "", "", [], { irreversible: true, similar: "", rule: "" });
    expect(pendingItemsOf(state)[0]!).toMatchObject({ rule: "", choices: { irreversible: true } });
  });

  it("scopes a lane-owned pending approval to the lane's own turn id, not the parent's", () => {
    const state = freshState();
    const lane = ensureLaneTurn(state, { laneId: "lane1", label: "Refactor tests", id: "parent1" })!;
    const parentTurnId = state.currentLiveTurnId!;
    applyApprovalPending(state, lane, "tc1", "Wants to delete a file", "destructive");

    const items = pendingItemsOf(state);
    expect(items).toHaveLength(1);
    expect(items[0]!.turnId).toBe("lane1");
    expect(items[0]!.turnId).not.toBe(parentTurnId);
    expect(items[0]).toMatchObject({ laneId: "lane1", laneLabel: "Refactor tests" });
  });
});

/* ── browser gates in the shared pending queue ────────────────────────────── */

describe("pendingItemsOf with browser gates", () => {
  const proposal = (id: string, over: Record<string, unknown> = {}) => ({
    id, digest: `d-${id}`, session: "s", version: 1, expiresAt: Date.now() + 300_000,
    kind: "domain" as const, operation: "read", origin: "https://docs.org", url: "https://docs.org/a",
    title: "docs.org", document: "", purpose: "Read source page", fields: [], ...over,
  });
  const gate = (id: string, pendingSeq: number, over: Record<string, unknown> = {}) =>
    ({ proposal: proposal(id, over), pendingSeq }) as never;

  it("shows an anchored proposal once, on the call it is blocking", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    ensureToolCall(state, turn, { toolCallId: "tc1", toolName: "web_read", input: { url: "https://docs.org/a" } });
    applyApprovalPending(state, turn, "tc1", "Waiting for your decision on a web access request.", "network", false, "", "prop-1");
    const items = pendingItemsOf(state, [gate("prop-1", 1)]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "browser", turnId: turn.id, toolCallId: "tc1" });
    expect(items[0]!.title).toBe("Allow research access to docs.org");
    expect(items[0]!.proposal!.id).toBe("prop-1");
  });

  it("still queues a proposal that no tool call claims", () => {
    const state = freshState();
    const items = pendingItemsOf(state, [gate("loose", 3)]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "browser", turnId: "", toolCallId: "loose", tier: "network" });
  });

  it("keeps the item while the proposal is still in flight, rather than dropping it", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    applyApprovalPending(state, turn, "tc1", "Waiting for your decision on a web access request.", "network", false, "", "not-here-yet");
    const items = pendingItemsOf(state, []);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "browser", proposal: null });
  });

  it("interleaves web approvals with questions and command approvals by arrival", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    applyApprovalPending(state, turn, "tc1", "Wants to run npm install", "network");
    applyApprovalPending(state, turn, "tc2", "Waiting for your decision on a web access request.", "network", false, "", "prop-2");
    const web = turn.toolCalls.get("tc2")!.pendingSeq;
    const items = pendingItemsOf(state, [gate("prop-2", web), gate("loose", web + 5)]);
    expect(items.map((i) => i.toolCallId)).toEqual(["tc1", "tc2", "loose"]);
    expect(items.map((i) => i.kind)).toEqual(["approval", "browser", "browser"]);
  });

  it("titles a batched grant by host count and an input card by what it sends", () => {
    const state = freshState();
    const batched = gate("b", 1, { urls: ["https://a.com/1", "https://b.com/2"] });
    const values = gate("v", 2, { kind: "input", url: "https://api.search.brave.com/x", fields: [{ target: "q", label: "q", type: "search", mode: "replace", value: "x" }] });
    const items = pendingItemsOf(state, [batched, values]);
    expect(items[0]!.title).toBe("Allow research access to 2 domains");
    expect(items[1]!.title).toBe("Send this exact value to api.search.brave.com");
  });

  it("drops the gate from the queue once the call is answered", () => {
    const state = freshState();
    const turn = createAssistantTurn(state, "t1");
    applyApprovalPending(state, turn, "tc1", "desc", "network", false, "", "prop-1");
    applyApprovalResult(turn, "tc1", true, "allow");
    expect(pendingItemsOf(state, [])).toHaveLength(0);
  });
});

/* ── lastUserRequest / userPromptHistory ──────────────────────────────────── */

describe("lastUserRequest", () => {
  it("carries the @-mentioned files, so a retry reissues the same request", () => {
    const state = freshState();
    createUserTurn(state, "explain this", null, false, ["src/a.ts", "src/b.ts"]);
    expect(lastUserRequest(state)).toEqual({ text: "explain this", mentions: ["src/a.ts", "src/b.ts"] });
  });

  it("reports no mentions rather than undefined for a plain message", () => {
    const state = freshState();
    createUserTurn(state, "hi", null);
    expect(lastUserRequest(state)).toEqual({ text: "hi", mentions: [] });
  });

  it("tolerates history restored before mentions were tracked", () => {
    const state = freshState();
    const turn = createUserTurn(state, "old message", null, true);
    delete turn.mentions;
    expect(lastUserRequest(state)).toEqual({ text: "old message", mentions: [] });
  });

  it("returns null with no user turns, matching lastUserPrompt", () => {
    const state = freshState();
    expect(lastUserRequest(state)).toBeNull();
    expect(lastUserPrompt(state)).toBeNull();
  });
});

describe("userPromptHistory", () => {
  const texts = (state: ReturnType<typeof freshState>) => userPromptHistory(state).map((entry) => entry.text);

  it("lists prompts oldest first so Up-arrow walks backwards from the end", () => {
    const state = freshState();
    createUserTurn(state, "first", null);
    createAssistantTurn(state, "a1");
    createUserTurn(state, "second", null);
    expect(texts(state)).toEqual(["first", "second"]);
  });

  it("collapses consecutive duplicates so a retry doesn't cost two presses", () => {
    const state = freshState();
    createUserTurn(state, "same", null);
    createUserTurn(state, "same", null);
    createUserTurn(state, "different", null);
    createUserTurn(state, "same", null);
    expect(texts(state)).toEqual(["same", "different", "same"]);
  });

  it("ignores blank and assistant turns", () => {
    const state = freshState();
    createUserTurn(state, "   ", null);
    createAssistantTurn(state, "a1");
    createUserTurn(state, " real ", null);
    expect(texts(state)).toEqual(["real"]);
  });

  it("is empty for a fresh conversation", () => {
    expect(userPromptHistory(freshState())).toEqual([]);
  });

  /* Recalling a prompt must be able to reissue the request that was made.
     Without the mentions the composer has no way to re-attach the files, and
     pressing Enter on a recalled "review @src/a.ts" sends a bare string. */
  it("carries each prompt's @-mentioned files", () => {
    const state = freshState();
    createUserTurn(state, "review this", null, false, ["src/a.ts"]);
    createUserTurn(state, "and this", null, false, ["src/b.ts", "src/c.ts"]);
    expect(userPromptHistory(state)).toEqual([
      { text: "review this", mentions: ["src/a.ts"] },
      { text: "and this", mentions: ["src/b.ts", "src/c.ts"] },
    ]);
  });

  it("keeps the newer mention set when a repeated prompt collapses", () => {
    const state = freshState();
    createUserTurn(state, "check it", null, false, ["src/old.ts"]);
    createUserTurn(state, "check it", null, false, ["src/new.ts"]);
    expect(userPromptHistory(state)).toEqual([{ text: "check it", mentions: ["src/new.ts"] }]);
  });

  it("reports no mentions for turns restored before they were tracked", () => {
    const state = freshState();
    const turn = createUserTurn(state, "old message", null, true);
    delete turn.mentions;
    expect(userPromptHistory(state)).toEqual([{ text: "old message", mentions: [] }]);
  });
});
