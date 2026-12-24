import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import type { ProcessResult } from "../../packages/local-runtime/src/run-process.js";

/* What runTests concludes from how the runner ended. A run is only a pass when the runner says so:
   a file that fails to import, a fixture that errors, a package that does not compile and a runner
   that is not installed all used to be reported as passing, because none of them leaves a failed
   test to count. */
const runShellCommand = vi.fn();
vi.mock("../../packages/local-runtime/src/run-process.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runShellCommand: (...args: unknown[]) => runShellCommand(...args) as unknown,
}));

const { runTests } = await import("../../packages/local-runtime/src/test-harness.js");

let dir: string;
const project = (file: string): string => { fs.writeFileSync(path.join(dir, file), ""); return dir; };
const ended = (over: Partial<ProcessResult>): ProcessResult => ({ stdout: "", stderr: "", exitCode: 0, timedOut: false, cancelled: false, ...over });
const missing = (command: string) => ended({ exitCode: null, spawnError: Object.assign(new Error(`spawn ${command} ENOENT`), { code: "ENOENT" }) });

/** Stands in for Vitest: writes the report where the harness asked for it. */
const vitestRun = (report: unknown, over: Partial<ProcessResult>) => (plan: { command: string; args: string[] }) => {
  const outFile = /--outputFile=([^"\s]+)/.exec([plan.command, ...plan.args].join(" "))?.[1];
  if (outFile && report) fs.writeFileSync(outFile, JSON.stringify(report));
  return Promise.resolve(ended(over));
};

beforeEach(() => {
  runShellCommand.mockReset();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-test-harness-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("a runner that does not start", () => {
  it("is named, rather than reported as unreadable output", async () => {
    runShellCommand.mockResolvedValue(missing("npx"));
    const result = await runTests(project("vitest.config.ts"));
    expect(result.ok).toBe(false);
    expect(result.failures[0]?.message).toContain('Could not start "npx"');
  });

  it("falls back from python to python3", async () => {
    runShellCommand.mockResolvedValueOnce(missing("python")).mockResolvedValueOnce(ended({ stdout: "2 passed in 0.01s" }));
    const result = await runTests(project("pytest.ini"));
    expect(runShellCommand).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ ok: true, passed: 2, exitCode: 0 });
  });

  it("is an error when neither Python is there", async () => {
    runShellCommand.mockResolvedValue(missing("python"));
    const result = await runTests(project("pytest.ini"));
    expect(runShellCommand).toHaveBeenCalledTimes(2);
    expect(result.ok).toBe(false);
    expect(result.failures[0]?.message).toContain('Could not start "python3"');
  });
});

describe("a run that did not succeed", () => {
  it("fails when pytest is not installed", async () => {
    runShellCommand.mockResolvedValue(ended({ exitCode: 1, stderr: "python: No module named pytest" }));
    const result = await runTests(project("pytest.ini"));
    expect(result.ok).toBe(false);
    expect(result.failures[0]?.message).toContain("No module named pytest");
  });

  it("counts a pytest error alongside a passing test", async () => {
    runShellCommand.mockResolvedValue(ended({ exitCode: 1, stdout: "ERROR tests/test_a.py::test_b - RuntimeError: no db\n1 passed, 1 error in 0.02s" }));
    const result = await runTests(project("pytest.ini"));
    expect(result).toMatchObject({ ok: false, passed: 1, failed: 1 });
    expect(result.failures).toEqual([{ test: "tests/test_a.py::test_b", message: "RuntimeError: no db" }]);
  });

  it("fails when a Vitest file cannot be imported although another file passed", async () => {
    runShellCommand.mockImplementation(vitestRun({
      numPassedTests: 3, numFailedTests: 0,
      testResults: [
        { name: "/p/good.spec.ts", status: "passed", assertionResults: [{ fullName: "good", status: "passed" }] },
        { name: "/p/bad.spec.ts", status: "failed", message: "Cannot find module './gone'", assertionResults: [] },
      ],
    }, { exitCode: 1 }));
    const result = await runTests(project("vitest.config.ts"));
    expect(result).toMatchObject({ ok: false, passed: 3, failed: 0 });
    expect(result.failures).toEqual([{ test: "(test file failed to run)", message: "Cannot find module './gone'", location: "/p/bad.spec.ts" }]);
  });

  it("lists Jest's failures from the fields Jest writes", async () => {
    const report = {
      numPassedTests: 0, numFailedTests: 1,
      testResults: [{ name: "/p/a.test.js", status: "failed", assertionResults: [{ fullName: "adds", status: "failed", failureMessages: ["Expected 2"] }] }],
    };
    runShellCommand.mockResolvedValue(ended({ exitCode: 1, stdout: JSON.stringify(report) }));
    const result = await runTests(project("jest.config.js"));
    expect(result.failures).toEqual([{ test: "adds", message: "Expected 2", location: "/p/a.test.js" }]);
  });

  it("fails a Go package that does not compile", async () => {
    runShellCommand.mockResolvedValue(ended({
      exitCode: 1,
      stdout: "=== RUN   TestOk\n--- PASS: TestOk (0.00s)\nPASS\nok  \texample.com/a\t0.1s\n# example.com/b\nb/b.go:4:2: undefined: nope\nFAIL\texample.com/b [build failed]\nFAIL\n",
    }));
    const result = await runTests(project("go.mod"));
    expect(result).toMatchObject({ ok: false, passed: 1, failed: 0 });
    expect(result.failures[0]).toMatchObject({ test: "example.com/b", message: expect.stringContaining("undefined: nope") });
  });

  it("says a run was stopped rather than calling it failed tests", async () => {
    runShellCommand.mockResolvedValue(ended({ exitCode: null, timedOut: true, stdout: "RUN" }));
    const result = await runTests(project("pytest.ini"), { timeoutMs: 5000 });
    expect(result).toMatchObject({ ok: false, timedOut: true });
    expect(result.failures[0]?.message).toContain("stopped after 5 seconds");
  });
});

it("reads the verdict at the end of a very long run", async () => {
  const noise = "tests/test_x.py .......... [ 50%]\n".repeat(4000);
  runShellCommand.mockResolvedValue(ended({ exitCode: 1, stdout: `${noise}FAILED tests/test_z.py::test_last - assert 1 == 2\n1 failed, 40000 passed in 9.1s` }));
  const result = await runTests(project("pytest.ini"));
  expect(result).toMatchObject({ ok: false, passed: 40000, failed: 1 });
  expect(result.failures[0]?.test).toBe("tests/test_z.py::test_last");
  expect(result.rawOutput.length).toBeLessThan(33_000);
  expect(result.rawOutput).toContain("1 failed, 40000 passed");
});
