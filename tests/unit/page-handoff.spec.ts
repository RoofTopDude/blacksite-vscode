import { describe, expect, it } from "vitest";
import { PageHandoff } from "../../src/chat/page-handoff.js";
import { decodePageState, encodePageState } from "../../src/webview/react/lib/page-state.js";

describe("PageHandoff", () => {
  const parked = (max?: number): PageHandoff => { const handoff = new PageHandoff(max); handoff.accept("state"); return handoff; };

  it("replays the page's state, then what it missed, in order", () => {
    const handoff = parked();
    handoff.record({ type: "stream_tool_call", id: "t1", toolCallId: "a" });
    handoff.record({ type: "stream_tool_result", id: "t1", toolCallId: "a" });
    expect(handoff.replay()).toEqual([
      { type: "page_resume", state: "state" },
      { type: "stream_tool_call", id: "t1", toolCallId: "a" },
      { type: "stream_tool_result", id: "t1", toolCallId: "a" },
    ]);
  });

  it("joins a streamed reply, but never across a tool call, another lane or another turn", () => {
    const handoff = parked();
    for (const text of ["He", "llo"]) handoff.record({ type: "stream_delta", id: "t1", text });
    handoff.record({ type: "stream_tool_call", id: "t1", toolCallId: "a" });
    handoff.record({ type: "stream_delta", id: "t1", text: " again" });
    handoff.record({ type: "stream_delta", id: "t1", laneId: "l1", text: "lane" });
    handoff.record({ type: "stream_delta", id: "t2", text: "next" });
    expect(handoff.replay()!.slice(1)).toEqual([
      { type: "stream_delta", id: "t1", text: "Hello" },
      { type: "stream_tool_call", id: "t1", toolCallId: "a" },
      { type: "stream_delta", id: "t1", text: " again" },
      { type: "stream_delta", id: "t1", laneId: "l1", text: "lane" },
      { type: "stream_delta", id: "t2", text: "next" },
    ]);
  });

  it("keeps only the latest of a message that carries a whole state", () => {
    const handoff = parked();
    handoff.record({ type: "session_runtime", runtime: { spentUsd: 1 } });
    handoff.record({ type: "stream_delta", id: "t1", text: "x" });
    handoff.record({ type: "session_runtime", runtime: { spentUsd: 2 } });
    expect(handoff.replay()!.slice(1)).toEqual([
      { type: "stream_delta", id: "t1", text: "x" },
      { type: "session_runtime", runtime: { spentUsd: 2 } },
    ]);
  });

  it("does not run out of room on states that replace each other, and gives up on text that does", () => {
    const busy = parked(2_000);
    for (let i = 0; i < 1_000; i += 1) busy.record({ type: "session_runtime", runtime: { spentUsd: i } });
    expect(busy.overflowed).toBe(false);
    busy.record({ type: "stream_delta", id: "t1", text: "x".repeat(2_000) });
    expect(busy.overflowed).toBe(true);
    expect(busy.replay()).toBeUndefined();
  });

  it("has nothing to replay when the page never answered", async () => {
    const handoff = new PageHandoff();
    await handoff.wait(5);
    handoff.record({ type: "stream_delta", id: "t1", text: "x" });
    expect(handoff.usable).toBe(false);
    expect(handoff.replay()).toBeUndefined();
  });
});

describe("page state", () => {
  it("comes back with shared objects still shared, and every kind of value intact", () => {
    const call = { id: "c1", result: undefined, elapsedMs: null, output: "line\n\"quoted\" ◈" };
    const turn = { id: "t1", toolCalls: new Map([["c1", call]]), toolCallList: [call], lanes: [] as unknown[] };
    turn.lanes.push({ id: "l1", parent: turn });
    const back = decodePageState(encodePageState({ turns: [turn], byId: new Map([["t1", turn]]), keys: new Set(["a"]), limit: Infinity, off: false, fn: () => 1 })) as {
      turns: (typeof turn)[]; byId: Map<string, typeof turn>; keys: Set<string>; limit: number; off: boolean; fn: unknown;
    };
    expect(back.byId.get("t1")).toBe(back.turns[0]);
    expect(back.turns[0]!.toolCalls.get("c1")).toBe(back.turns[0]!.toolCallList[0]);
    expect(back.turns[0]!.toolCallList[0]).toEqual(call);
    expect("result" in back.turns[0]!.toolCallList[0]!).toBe(true);
    expect((back.turns[0]!.lanes[0] as { parent: unknown }).parent).toBe(back.turns[0]);
    expect(back.keys).toEqual(new Set(["a"]));
    expect([back.limit, back.off, back.fn]).toEqual([Infinity, false, undefined]);
  });

  it("refuses text it did not write", () => {
    for (const text of ["", "{", "null", "{\"a\":1}"]) expect(decodePageState(text)).toBeUndefined();
  });
});
