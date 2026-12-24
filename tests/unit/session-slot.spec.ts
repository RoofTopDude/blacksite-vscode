import { describe, expect, it } from "vitest";
import { SessionSlot } from "../../src/chat/session-slot.js";

function slot() {
  const state = { busy: false };
  return { state, slot: new SessionSlot<{ id: string }>(() => state.busy) };
}

describe("SessionSlot", () => {
  it("drops the session at once when settings change between turns", () => {
    const { slot: s } = slot();
    s.adopt({ id: "a" });
    s.invalidate();
    expect(s.current).toBeNull();
  });

  it("keeps the session until the run ends when settings change during it", () => {
    const { slot: s, state } = slot();
    const session = s.adopt({ id: "a" });
    state.busy = true;
    s.invalidate();
    expect(s.current).toBe(session);
    expect(s.stale).toBe(true);
    s.settle();
    expect(s.current).toBe(session); // still running
    state.busy = false;
    s.settle();
    expect(s.current).toBeNull();
  });

  it("says once that a change is waiting, and once that the wait is over", () => {
    const heard: boolean[] = [];
    let busy = true;
    const s = new SessionSlot<{ id: string }>(() => busy, (waiting) => heard.push(waiting));
    s.adopt({ id: "a" });
    s.invalidate();
    s.invalidate();
    expect(heard).toEqual([true]);
    busy = false;
    s.settle();
    expect(heard).toEqual([true, false]);
    s.adopt({ id: "b" });
    s.invalidate(); // between turns there is nothing to wait for
    expect(heard).toEqual([true, false]);
  });

  it("keeps a session no setting changed under", () => {
    const { slot: s } = slot();
    const session = s.adopt({ id: "a" });
    s.settle();
    expect(s.current).toBe(session);
  });

  it("knows a session was built from settings replaced while it was being built", () => {
    const { slot: s } = slot();
    const before = s.generation;
    s.invalidate();
    s.adopt({ id: "a" }, before);
    expect(s.stale).toBe(true);
    s.adopt({ id: "b" });
    expect(s.stale).toBe(false);
  });

  it("drops an abandoned conversation even mid-run, and remembers it", () => {
    const { slot: s, state } = slot();
    const session = s.adopt({ id: "a" });
    state.busy = true;
    s.abandon();
    expect(s.current).toBeNull();
    expect(s.isAbandoned(session)).toBe(true);
    expect(s.isAbandoned(s.adopt({ id: "b" }))).toBe(false);
  });
});
