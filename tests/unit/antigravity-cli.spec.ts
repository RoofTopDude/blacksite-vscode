import { describe, expect, it } from "vitest";
import { antigravityCandidates, antigravityEnv, installCommand, locateAntigravity } from "../../src/external-agent/antigravity-cli.js";

describe("Antigravity CLI", () => {
  it("looks on the PATH, then where Google's installer puts it", () => {
    expect(antigravityCandidates("win32", { PATH: "C:\\tools;relative;;D:\\bin", LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" }, "C:\\Users\\a")).toEqual([
      "C:\\tools\\agy.exe", "D:\\bin\\agy.exe", "C:\\Users\\a\\AppData\\Local\\agy\\bin\\agy.exe",
    ]);
    expect(antigravityCandidates("darwin", { PATH: "/usr/bin:/opt/homebrew/bin" }, "/Users/a")).toEqual(["/usr/bin/agy", "/opt/homebrew/bin/agy", "/Users/a/.local/bin/agy"]);
  });

  it("uses a configured path as it is", () => {
    expect(locateAntigravity("  /opt/agy  ", "/home/a")).toBe("/opt/agy");
  });

  it("never passes on a key that would be billed instead of the signed-in account", () => {
    expect(antigravityEnv({ PATH: "/bin", GEMINI_API_KEY: "a", GOOGLE_API_KEY: "b", HTTPS_PROXY: "p", ELECTRON_RUN_AS_NODE: "1" })).toEqual({ PATH: "/bin", HTTPS_PROXY: "p" });
  });

  it("installs only with Google's own command", () => {
    for (const platform of ["win32", "darwin", "linux"] as const) expect(installCommand(platform).command).toMatch(/https:\/\/antigravity\.google\/cli\/install\.(ps1|sh)\b/);
  });
});
