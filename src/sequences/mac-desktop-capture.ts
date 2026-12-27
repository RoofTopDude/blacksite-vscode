/** macOS: the window list through the system's own scripting host, the picture through `screencapture`. */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DesktopPermissionError, type DesktopCaptureBackend, type DesktopWindowCandidate } from "./desktop-adapter.js";

const execFileAsync = promisify(execFile);

/** The pane where the user allows screen recording. */
export const SCREEN_RECORDING_SETTINGS = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

/* JavaScript for Automation, which every Mac has. Without screen recording permission macOS leaves the
   titles out of the list, so that is checked first; asking for it adds the editor to the pane above. */
const LIST_WINDOWS = String.raw`
ObjC.import("AppKit");
ObjC.import("CoreGraphics");
ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]);
ObjC.bindFunction("CGRequestScreenCaptureAccess", ["bool", []]);
function run(argv) {
  const asking = argv[0] === "ask";
  if (!$.CGPreflightScreenCaptureAccess()) {
    if (asking) $.CGRequestScreenCaptureAccess();
    return JSON.stringify({ denied: true });
  }
  const EXCLUDE_DESKTOP = 16, ON_SCREEN = 1;
  const listed = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(EXCLUDE_DESKTOP | (asking ? ON_SCREEN : 0), 0))) || [];
  const programs = {};
  const programOf = (pid) => {
    if (!(pid in programs)) {
      const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
      programs[pid] = app.isNil() || app.executableURL.isNil() ? "" : ObjC.unwrap(app.executableURL.path);
    }
    return programs[pid];
  };
  return JSON.stringify({ windows: listed
    .filter((w) => w.kCGWindowLayer === 0 && w.kCGWindowName && w.kCGWindowAlpha > 0)
    .map((w) => ({ id: w.kCGWindowNumber, onScreen: !!w.kCGWindowIsOnscreen, title: w.kCGWindowName, processId: w.kCGWindowOwnerPID, executablePath: programOf(w.kCGWindowOwnerPID) })) });
}`;

interface MacWindow extends DesktopWindowCandidate { id: number; onScreen: boolean }

async function windows(purpose: "ask" | "find", signal?: AbortSignal): Promise<MacWindow[]> {
  const { stdout } = await execFileAsync("/usr/bin/osascript", ["-l", "JavaScript", "-e", LIST_WINDOWS, purpose], {
    maxBuffer: 4 * 1024 * 1024, timeout: 30_000, ...(signal ? { signal } : {}),
  });
  const result = JSON.parse(stdout) as { denied?: boolean; windows?: MacWindow[] };
  if (result.denied) {
    throw new DesktopPermissionError("macOS has not allowed this editor to see other apps' windows. Turn it on in System Settings > Privacy & Security > Screen Recording, then restart the editor.");
  }
  return (result.windows ?? []).filter((window) => window.title && window.executablePath && Number.isSafeInteger(window.id) && Number.isSafeInteger(window.processId));
}

export const macDesktopCapture: DesktopCaptureBackend = {
  async listWindows(signal) {
    return (await windows("ask", signal)).map(({ title, executablePath, processId }) => ({ title, executablePath, processId }));
  },
  async captureWindow(target, output, signal) {
    const own = (await windows("find", signal)).filter((window) =>
      window.executablePath === target.executablePath && (!target.processId || window.processId === target.processId));
    // Minimized windows and those in another Space count only when the app has none in view.
    const inView = own.filter((window) => window.onScreen);
    const matches = inView.length > 0 ? inView : own;
    if (matches.length !== 1) throw new Error(matches.length === 0 ? "Target window is unavailable or unauthorized." : "Target window is ambiguous.");
    // -x: no shutter sound, -o: no shadow around the window, -l: this window only, even behind others.
    await execFileAsync("/usr/sbin/screencapture", ["-x", "-o", "-t", "png", `-l${matches[0]!.id}`, output], { timeout: 30_000, ...(signal ? { signal } : {}) });
  },
};
