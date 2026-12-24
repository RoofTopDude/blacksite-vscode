import { describe, expect, it } from "vitest";
import { toneColor } from "../../src/webview/react/components/chat/signal.js";
import { TONE_COLOR_VAR, toneOfStatus, type SignalTone } from "../../src/webview/react/lib/status-tone.js";

/* One word has to look the same in the chat, on a plan and on a run. */
describe("the tone of a status", () => {
  it("separates work in progress, good and bad ends, and waiting", () => {
    for (const status of ["running", "in_progress", "live"]) expect(toneOfStatus(status), status).toBe("info");
    for (const status of ["completed", "done", "ok"]) expect(toneOfStatus(status), status).toBe("ok");
    for (const status of ["failed", "blocked", "error"]) expect(toneOfStatus(status), status).toBe("err");
    for (const status of ["paused", "needs_you", "partial", "timed_out"]) expect(toneOfStatus(status), status).toBe("warn");
  });

  it("has nothing to say about a status it does not know", () => {
    expect(toneOfStatus("cancelled")).toBe("idle");
    expect(toneOfStatus("whatever")).toBe("idle");
    expect(toneOfStatus(undefined)).toBe("idle");
    expect(toneOfStatus("Running")).toBe("info");
  });

  it("takes every colour from the theme", () => {
    for (const tone of ["idle", "info", "ok", "warn", "err"] as SignalTone[]) {
      expect(toneColor(tone)).toBe(TONE_COLOR_VAR[tone]);
      expect(toneColor(tone)).toMatch(/^var\(--/);
    }
  });
});
