import fs from "node:fs";
import type { SpawnPlan } from "./security.js";

const PE_HEADER_OFFSET = 0x3c;
/** From the start of the "PE\0\0" signature to the subsystem field, the same for 32 and 64 bit. */
const SUBSYSTEM_OFFSET = 24 + 68;
const WINDOWS_GUI = 2;

/**
 * Whether a Windows program is built to open windows rather than run in a console, read from its
 * header. Undefined when it is not a program file that can be read.
 */
export function isWindowedProgram(file: string): boolean | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const at = Buffer.alloc(4);
    if (fs.readSync(fd, at, 0, 4, PE_HEADER_OFFSET) < 4) return undefined;
    const header = Buffer.alloc(SUBSYSTEM_OFFSET + 2);
    if (fs.readSync(fd, header, 0, header.length, at.readUInt32LE(0)) < header.length) return undefined;
    if (header.toString("latin1", 0, 4) !== "PE\0\0") return undefined;
    return header.readUInt16LE(SUBSYSTEM_OFFSET) === WINDOWS_GUI;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** What the user can see of a program that was started. */
export type WindowState = "shown" | "hidden" | "no_display";

export interface WindowChoice {
  window: WindowState;
  /** Windows only. It hides a console window, and a windowed program's first window with it. */
  windowsHide: boolean;
}

/**
 * Whether a started program's windows reach the screen. On Windows hiding is all or nothing, so a
 * program built to open windows is shown unless told otherwise, and one that runs in a console,
 * which is every dev server, is hidden unless asked for. Elsewhere nothing is ever hidden.
 */
export function chooseWindow(
  plan: SpawnPlan,
  visible: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): WindowChoice {
  if (platform !== "win32") {
    const display = platform === "darwin" || !!env["DISPLAY"] || !!env["WAYLAND_DISPLAY"];
    return { window: display ? "shown" : "no_display", windowsHide: true };
  }
  const show = visible ?? (!plan.shell && isWindowedProgram(plan.command) === true);
  return { window: show ? "shown" : "hidden", windowsHide: !show };
}
