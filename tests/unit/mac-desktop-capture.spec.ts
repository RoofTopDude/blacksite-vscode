import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Only a Mac has osascript and screencapture. What macOS answers is replaced here; CI runs the real
// thing on a Mac (tests/integration/desktop-capture.mjs).
const execFileMock = vi.fn();
vi.mock("node:child_process", () => ({ execFile: (...args: unknown[]) => execFileMock(...args) }));

import { DesktopPermissionError } from "../../src/sequences/desktop-adapter.js";
import { DesktopCaptureService } from "../../src/sequences/desktop-capture.js";
import { macDesktopCapture } from "../../src/sequences/mac-desktop-capture.js";

const BLENDER = "/Applications/Blender.app/Contents/MacOS/Blender";
const window = (id: number, extra: object = {}) => ({ id, title: "Untitled", processId: 42, executablePath: BLENDER, onScreen: true, ...extra });

function macAnswers(list: object): void {
  execFileMock.mockImplementation((...args: unknown[]) => {
    const [program, argv] = args as [string, string[]];
    if (program.endsWith("screencapture")) writeFileSync(argv.at(-1)!, "picture");
    (args.at(-1) as (error: null, result: object) => void)(null, { stdout: JSON.stringify(list), stderr: "" });
  });
}

describe("window capture on a Mac", () => {
  let root: string;
  const service = () => {
    let store: unknown = [];
    return new DesktopCaptureService({ get: () => store, update: async (_key: string, value: unknown) => { store = value; } } as never, root, macDesktopCapture);
  };
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "bs-mac-capture-")); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it("lists windows with the program each belongs to", async () => {
    macAnswers({ windows: [window(7), window(8, { title: "" }), window(9, { executablePath: "" })] });
    expect(await service().enumerateForUser()).toEqual([{ title: "Untitled", executablePath: BLENDER, processId: 42 }]);
  });

  it("says how to allow it when macOS hides other apps' windows", async () => {
    macAnswers({ denied: true });
    await expect(service().enumerateForUser()).rejects.toThrow(DesktopPermissionError);
    await expect(service().enumerateForUser()).rejects.toThrow(/Screen Recording/);
  });

  it.each([
    ["the approved program's window", [window(7), window(8, { processId: 43 })], "-l7"],
    ["the one in view over a minimized one", [window(7, { onScreen: false }), window(8)], "-l8"],
    ["a minimized one when there is no other", [window(7, { onScreen: false })], "-l7"],
  ])("takes a picture of %s", async (_name, windows, flag) => {
    macAnswers({ windows });
    // Passed straight to the backend: authorize() resolves paths for the system the test runs on.
    await macDesktopCapture.captureWindow({ executablePath: BLENDER, processId: 42 }, join(root, "out.png"));
    expect(execFileMock.mock.lastCall!.slice(0, 2)).toEqual(["/usr/sbin/screencapture", ["-x", "-o", "-t", "png", flag, join(root, "out.png")]]);
  });

  it.each([["unavailable", []], ["ambiguous", [window(7), window(8)]]])("refuses when the window is %s", async (word, windows) => {
    macAnswers({ windows });
    await expect(macDesktopCapture.captureWindow({ executablePath: BLENDER, processId: 42 }, join(root, "out.png"))).rejects.toThrow(word);
    expect(execFileMock).toHaveBeenCalledTimes(1);
  });

  it("is off on a system without a way to do it", async () => {
    const none = new DesktopCaptureService({ get: () => [] } as never, root, null);
    expect(none.available()).toBe(false);
    await expect(none.enumerateForUser()).rejects.toThrow(/Windows and macOS only/);
  });
});
