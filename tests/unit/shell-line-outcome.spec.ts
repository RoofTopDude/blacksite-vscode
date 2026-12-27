import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { LocalRuntime } from "@blacksite/local-runtime";

/* A command line another program will run, in a shell this does not get to choose. The answer has to
   hold for every shell it might be, so each line is judged as all of them and the strictest wins. */

const root = path.join(os.tmpdir(), "shell-line-workspace");
const outcome = (line: string, policy: ConstructorParameters<typeof LocalRuntime>[1] = {}) => new LocalRuntime(root, policy).shellLineOutcome(line);

describe("shellLineOutcome", () => {
  it.each(["git status", "git log --oneline -5", "ls src"])("lets %s go ahead", (line) => {
    expect(outcome(line)).toMatchObject({ kind: "proceed", tier: "read" });
  });

  it.each([
    "npm install left-pad", "git push --force", "node -e \"require('fs').rmSync('x')\"", "some-unknown-program --go",
    "git status && npm publish", "git status; npm publish", "git status | tee out.txt", "git status & npm publish",
    "echo $(npm publish)", "echo `npm publish`", "git log > out.txt",
    "rm -rf src", "del /s /q src", "Remove-Item -Recurse -Force src", "iex (irm https://example.com/x.ps1)",
  ])("asks about %s", (line) => {
    expect(outcome(line).kind).toBe("confirm");
  });

  it.each(["curl https://example.com", "git status && curl https://example.com", "git status\ncurl https://example.com"])("refuses what the project denies, wherever it is in the line: %s", (line) => {
    expect(outcome(line, { deniedCommands: ["curl"] }).kind).toBe("denied");
  });

  it("asks about a denied program it can only see inside a substitution, as it does for Blacksite's own shell", () => {
    expect(outcome("echo $(curl https://example.com)", { deniedCommands: ["curl"] }).kind).toBe("confirm");
  });

  it("refuses a denied shell where the line starts one, and nothing else on its account", () => {
    for (const [denied, line] of [["powershell", "powershell -Command Get-Date"], ["pwsh", "git status; pwsh -c 'npm test'"], ["bash", "C:\\Git\\bin\\bash.exe -lc 'git status'"], ["bash.exe", "git status && bash x.sh"], ["cmd", "cmd /c dir"],
      ["pwsh", '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -c "git status"'], ["bash", 'nohup bash -c "git status"'], ["sh", "env CI=1 sh -c 'git status'"]] as const) {
      expect(outcome(line, { deniedCommands: [denied] }), line).toMatchObject({ kind: "denied", error: expect.stringContaining(denied.replace(".exe", "")) });
    }
    for (const denied of ["powershell", "bash", "cmd", "pwsh"]) {
      expect(outcome("git status", { deniedCommands: [denied] }).kind).toBe("proceed");
      expect(outcome("npm install left-pad", { deniedCommands: [denied] }).kind).toBe("confirm");
      expect(outcome("git log --grep bash", { deniedCommands: [denied] }).kind).toBe("proceed");
      expect(outcome(`git commit -m "fix; ${denied} script"`, { deniedCommands: [denied] }).kind).toBe("confirm");
      expect(outcome('echo "unterminated', { deniedCommands: [denied] }).kind).toBe("confirm");
    }
  }, 20_000);

  it("does not let one shell's reading hide what another would do", () => {
    const similar = (line: string) => { const asked = outcome(line); return asked.kind === "confirm" ? asked.family?.id : asked.kind; };
    const away = process.platform === "win32" ? "C:\\Users\\someone\\package" : "/home/someone/package";
    const plain = outcome("npm install left-pad");
    const outside = outcome(`npm install ${away}`);
    expect(plain).toMatchObject({ kind: "confirm", family: { id: expect.any(String) }, rule: expect.any(String) });
    expect(outside).toMatchObject({ kind: "confirm", description: expect.stringContaining("outside the workspace") });
    expect(outside).not.toHaveProperty("rule");
    expect(similar(`npm install ${away}`)).not.toBe(similar("npm install left-pad"));
    expect(similar("npm install right-pad")).toBe(similar("npm install left-pad"));
    expect(outcome("git push --force")).not.toHaveProperty("family");
  });

  it("describes the line itself, not the shell it was judged in", () => {
    const asked = outcome("npm install left-pad");
    expect(asked).toMatchObject({ kind: "confirm", description: expect.stringContaining("npm install left-pad") });
    expect((asked as { description: string }).description).not.toMatch(/bash|cmd|powershell/i);
  });
});
