import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RenderGuardStore } from "../../src/render-guard-store.js";

let dir = "";
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-guard-")); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe("RenderGuardStore", () => {
  it("has an armed key on disk before arm returns", () => {
    const guard = new RenderGuardStore(dir);
    expect(guard.arm(["k1", "k2"])).toEqual(["k1", "k2"]);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, "render-guard.json"), "utf8"));
    expect(saved.pending).toEqual(["k1", "k2"]);
  });

  it("quarantines what was still drawing when the last host stopped", () => {
    const before = new RenderGuardStore(dir);
    before.arm(["crashed", "finished"]);
    before.release(["finished"]);
    // The window dies here: no clearPending, no release.
    const after = new RenderGuardStore(dir);
    expect(after.quarantined()).toEqual(["crashed"]);
    expect(after.pendingCount).toBe(0);
  });

  it("does not quarantine anything after a clean shutdown", () => {
    const before = new RenderGuardStore(dir);
    before.arm(["interrupted-on-purpose"]);
    before.clearPending();
    expect(new RenderGuardStore(dir).quarantined()).toEqual([]);
  });

  it("quarantines a webview's pending keys when a new webview loads in the same host", () => {
    const guard = new RenderGuardStore(dir);
    guard.arm(["drawing"]);
    guard.promotePending();
    expect(guard.quarantined()).toEqual(["drawing"]);
  });

  it("lifts a quarantine on request, and survives a restart", () => {
    const guard = new RenderGuardStore(dir);
    guard.arm(["a", "b"]);
    guard.promotePending();
    guard.unquarantine("a");
    expect(new RenderGuardStore(dir).quarantined()).toEqual(["b"]);
  });

  it("caps the quarantine list and ignores malformed keys", () => {
    const guard = new RenderGuardStore(dir);
    expect(guard.arm([1, "", "x".repeat(65), "ok", null])).toEqual(["ok"]);
    for (let i = 0; i < 60; i++) {
      guard.arm([`k${i}`]);
      guard.promotePending();
    }
    const list = guard.quarantined();
    expect(list).toHaveLength(50);
    expect(list.at(-1)).toBe("k59");
  });

  it("works in memory when there is no storage directory", () => {
    const guard = new RenderGuardStore(undefined);
    guard.arm(["m"]);
    guard.promotePending();
    expect(guard.quarantined()).toEqual(["m"]);
  });

  it("starts clean from an unreadable file", () => {
    fs.writeFileSync(path.join(dir, "render-guard.json"), "{torn");
    expect(new RenderGuardStore(dir).quarantined()).toEqual([]);
  });
});
