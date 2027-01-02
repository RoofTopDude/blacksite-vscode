import fs from "fs";
import os from "os";
import path from "path";
import { buildSanitizedProcessEnv } from "./process-env.js";
import { runShellCommand, type OutputListener, type ProcessResult } from "./run-process.js";
import { planSpawn } from "./security.js";
import { findProjectVenv, venvExecutable } from "./project-interpreter.js";
import { detectMissingCommand } from "./missing-command.js";
import { projectKindOf } from "./project-kinds/index.js";

/**
 * Extract the reporter JSON object from mixed stdout. With `--reporter=json` and
 * `--reporter=default` both active, the default reporter's decorative output (which
 * can contain `{` characters) surrounds the JSON, so a naive `indexOf("{")` slice
 * fails to parse — the cause of the "Could not parse test output" failures in the
 * logs. Scan each `{` and return the first that opens a balanced, parseable object.
 */
export function extractReporterJson(stdout: string): string {
  for (let i = stdout.indexOf("{"); i >= 0; i = stdout.indexOf("{", i + 1)) {
    const candidate = sliceBalancedObject(stdout, i);
    if (candidate) {
      try { JSON.parse(candidate); return candidate; } catch { /* not the JSON report; keep scanning */ }
    }
  }
  return "";
}

/** Slice the balanced `{…}` span starting at `start`, honouring string literals, or null if unbalanced. */
function sliceBalancedObject(s: string, start: number): string | null {
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return s.slice(start, i + 1);
  }
  return null;
}

export type TestFramework = "jest" | "vitest" | "pytest" | "go" | "godot" | "unknown";

export interface TestFailure {
  test: string;
  message: string;
  location?: string;
}

export interface TestResult {
  ok: boolean;
  framework: TestFramework;
  passed: number;
  failed: number;
  skipped: number;
  failures: TestFailure[];
  rawOutput: string;
  durationMs: number;
  /** The runner's exit code; null when it was stopped or never started. */
  exitCode?: number | null;
  timedOut?: boolean;
  cancelled?: boolean;
  /** What a pass does and does not show, when it is not a suite of tests that ran. */
  note?: string;
}

export interface TestRunOptions {
  /** Where the program of a kind of project was found before, by kind id. */
  knownProgram?: (kind: string) => string | undefined;
  filter?: string;
  timeoutMs?: number;
  cwd?: string;
  signal?: AbortSignal;
  onOutput?: OutputListener;
}

// ── Framework detection ────────────────────────────────────────────────────────

export function detectFramework(root: string): TestFramework {
  const has = (f: string) => fs.existsSync(path.join(root, f));

  // Go
  if (has("go.mod")) return "go";

  // pytest
  if (has("pytest.ini") || has("setup.cfg")) return "pytest";
  if (has("pyproject.toml")) {
    try {
      const txt = fs.readFileSync(path.join(root, "pyproject.toml"), "utf8");
      if (txt.includes("[tool.pytest") || txt.includes("[tool.pytest.ini_options]")) return "pytest";
    } catch { /* ignore */ }
  }

  // vitest (check before jest — vitest configs are unambiguous)
  for (const f of ["vitest.config.ts", "vitest.config.js", "vitest.config.mjs"]) {
    if (has(f)) return "vitest";
  }

  // jest
  for (const f of ["jest.config.js", "jest.config.ts", "jest.config.mjs", "jest.config.cjs"]) {
    if (has(f)) return "jest";
  }
  if (has("package.json")) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
        jest?: unknown; scripts?: Record<string, string>;
      };
      if (pkg.jest) return "jest";
      const test = pkg.scripts?.["test"] ?? "";
      if (test.includes("jest")) return "jest";
      if (test.includes("vitest")) return "vitest";
    } catch { /* ignore */ }
  }

  // A project kind that can check itself, after any suite of real tests.
  const found = projectKindOf(root);
  if (found?.kind.check) return found.kind.id as TestFramework;

  return "unknown";
}

// ── Test execution ─────────────────────────────────────────────────────────────

const DEFAULT_TIMEOUT_MS = 120_000;
/** What is read from the runner. Counts and failures are parsed from all of it; only the copy handed
 *  to the model is clipped. */
const OUTPUT_LIMITS = { stdout: 8 * 1024 * 1024, stderr: 2 * 1024 * 1024 };
const RAW_OUTPUT_CHARS = 32_000;

/**
 * Run the project's tests with whichever framework it uses.
 *
 * The runner's exit code decides whether the run passed. Counting failures out of the report is not
 * enough: a file that fails to import, a fixture that errors, a package that does not compile and a
 * runner that is not installed all finish with no failed test to count.
 */
export async function runTests(root: string, opts: TestRunOptions = {}): Promise<TestResult> {
  const framework = detectFramework(root);
  const run: Run = {
    framework,
    root,
    cwd: opts.cwd ? path.resolve(root, opts.cwd) : root,
    timeoutMs: opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS,
    start: Date.now(),
    signal: opts.signal,
    onOutput: opts.onOutput,
  };
  switch (framework) {
    case "jest":    return runJest(run, opts.filter);
    case "vitest":  return runVitest(run, opts.filter);
    case "pytest":  return runPytest(run, opts.filter);
    case "go":      return runGo(run, opts.filter);
    case "godot":   return runKindCheck(run, opts);
    default:        return unknownFramework(root, run.start);
  }
}

interface Run {
  framework: TestFramework;
  root: string;
  cwd: string;
  timeoutMs: number;
  start: number;
  signal?: AbortSignal;
  onOutput?: OutputListener;
}

/** Counts and failures read from a runner's report, before its exit code is considered. */
type Report = Pick<TestResult, "passed" | "failed" | "skipped" | "failures">;

const EMPTY: Report = { passed: 0, failed: 0, skipped: 0, failures: [] };

/**
 * Spawn a test-runner binary through `planSpawn`: `npx`, `vitest` and the rest resolve to `.cmd`
 * shims on Windows, which Node refuses to start without a shell (CVE-2024-27980 hardening).
 */
function spawnRunner(run: Run, command: string, args: string[]): Promise<ProcessResult> {
  return runShellCommand(planSpawn(command, args), run.cwd, run.timeoutMs, run.signal, buildSanitizedProcessEnv(), run.onOutput, OUTPUT_LIMITS);
}

/** The first and last part of the output: runners print progress first and the verdict last. */
function clipOutput(raw: string): string {
  if (raw.length <= RAW_OUTPUT_CHARS) return raw;
  const half = RAW_OUTPUT_CHARS / 2;
  return `${raw.slice(0, half)}\n… ${(raw.length - RAW_OUTPUT_CHARS).toLocaleString("en-US")} characters left out …\n${raw.slice(-half)}`;
}

/** Without the terminal colour codes runners print. */
function stripColor(text: string): string {
  // eslint-disable-next-line no-control-regex -- ANSI escapes are exactly what is being removed.
  return text.replace(/\u001b\[[0-9;]*m/g, "");
}

function lastLines(raw: string, count: number): string {
  return stripColor(raw).trimEnd().split("\n").slice(-count).join("\n").slice(-1500);
}

/** Turn what the runner reported and how it ended into a result. */
function finish(run: Run, tool: string, res: ProcessResult, report: Report): TestResult {
  const raw = res.stdout + res.stderr;
  const failures = [...report.failures];
  let note = "";
  if (res.spawnError) note = `Could not start "${tool}": ${res.spawnError.message}`;
  else if (res.cancelled) note = "The test run was stopped before it finished.";
  else if (res.timedOut) note = `The test run was stopped after ${Math.round(run.timeoutMs / 1000)} seconds without finishing. Narrow it with filter, or raise timeoutMs.`;
  else if (res.exitCode !== 0 && report.failed === 0 && failures.length === 0) {
    note = `The test command exited with code ${res.exitCode ?? "unknown"} without reporting a failed test, so the run did not succeed. Its last output:\n${lastLines(raw, 15)}`;
  }
  if (note) failures.unshift({ test: "(runner)", message: note });
  return {
    ok: res.exitCode === 0 && report.failed === 0 && failures.length === 0,
    framework: run.framework,
    passed: report.passed, failed: report.failed, skipped: report.skipped,
    failures,
    rawOutput: clipOutput(raw),
    durationMs: Date.now() - run.start,
    exitCode: res.exitCode,
    ...(res.timedOut ? { timedOut: true } : {}),
    ...(res.cancelled ? { cancelled: true } : {}),
  };
}

// ── Project kinds that check themselves ────────────────────────────────────────

async function runKindCheck(run: Run, opts: TestRunOptions): Promise<TestResult> {
  const { kind, info } = projectKindOf(run.root)!;
  const known = opts.knownProgram?.(kind.id);
  for (const program of [...(known ? [known] : []), ...kind.programs()]) {
    const { result, report } = await kind.check!(info, program, (command, args) => spawnRunner(run, command, args), opts.filter);
    if (result.spawnError || isMissing(result)) continue;
    const done = finish(run, program, result, report ? { passed: report.checked - report.failures.length, failed: report.failures.length, skipped: 0, failures: report.failures } : EMPTY);
    return report ? { ...done, note: report.note } : { ...done, ok: false };
  }
  return {
    ok: false, framework: run.framework, passed: 0, failed: 0, skipped: 0, rawOutput: "", durationMs: Date.now() - run.start,
    failures: [{ test: "(runner)", message: `The ${kind.label} program was not found, so nothing was checked. Run it once by its full path with shell_run (\`--version\` will do) and test_run will use it from then on.` }],
  };
}

/** A shell on Windows starts, and only then finds that the program does not exist. */
const isMissing = (result: ProcessResult): boolean => (result.exitCode === 1 || result.exitCode === 127 || result.exitCode === 9009) && !!detectMissingCommand(result.stderr);

// ── Jest and Vitest ────────────────────────────────────────────────────────────

interface JsReportSuite {
  name?: string;
  testFilePath?: string;
  status?: string;
  message?: string;
  assertionResults?: Array<{ fullName?: string; status?: string; failureMessages?: string[] }>;
  testResults?: Array<{ fullName?: string; status?: string; failureMessages?: string[] }>;
}

/** Read the JSON report Jest and Vitest share. Null when there is none to read. */
export function parseJsReport(json: string): Report | null {
  let report: { numPassedTests?: number; numFailedTests?: number; numPendingTests?: number; numTodoTests?: number; testResults?: JsReportSuite[] };
  try { report = JSON.parse(json) as typeof report; } catch { return null; }
  if (!report || typeof report !== "object" || !Array.isArray(report.testResults)) return null;
  const failures: TestFailure[] = [];
  for (const suite of report.testResults) {
    const file = suite.name ?? suite.testFilePath;
    const failed = (suite.assertionResults ?? suite.testResults ?? []).filter((test) => test.status === "failed");
    for (const test of failed) {
      failures.push({ test: test.fullName ?? "(unknown)", message: (test.failureMessages ?? []).join("\n").slice(0, 2000), location: file });
    }
    // The file itself broke (an import that does not resolve, a syntax error), so it has no failed
    // test to show for it.
    if (suite.status === "failed" && failed.length === 0) {
      failures.push({ test: "(test file failed to run)", message: (suite.message || "The file failed before any of its tests could run.").slice(0, 2000), location: file });
    }
  }
  return {
    passed: report.numPassedTests ?? 0,
    failed: report.numFailedTests ?? 0,
    skipped: (report.numPendingTests ?? 0) + (report.numTodoTests ?? 0),
    failures,
  };
}

/** Counts from the human summary, for when the JSON report could not be read. */
function parseJsSummary(raw: string): Report {
  const plain = stripColor(raw);
  const line = /^\s*Tests:?\s+(.+)$/m.exec(plain)?.[1] ?? "";
  const count = (word: string): number => Number(new RegExp(`(\\d+)\\s+${word}`, "i").exec(line)?.[1] ?? 0);
  const failed = count("failed");
  const unreadable = "The structured report could not be read; see rawOutput for the run itself.";
  return {
    passed: count("passed"), failed, skipped: count("skipped"),
    failures: failed > 0 || !line ? [{ test: line ? "(summary)" : "(runner)", message: unreadable }] : [],
  };
}

async function runJest(run: Run, filter?: string): Promise<TestResult> {
  const args = ["--no-install", "jest", "--json", "--passWithNoTests", "--no-coverage"];
  if (filter) args.push("--testPathPattern", filter);
  const res = await spawnRunner(run, "npx", args);
  if (res.spawnError || res.cancelled || res.timedOut) return finish(run, "npx", res, EMPTY);
  // Jest writes the JSON to stdout even when tests fail, with other text possibly around it.
  return finish(run, "npx", res, parseJsReport(extractReporterJson(res.stdout)) ?? parseJsSummary(res.stdout + res.stderr));
}

async function runVitest(run: Run, filter?: string): Promise<TestResult> {
  // The JSON goes to a file so the default reporter's coloured output can never land in it. The
  // default reporter stays on for output a person can read.
  const outFile = path.join(os.tmpdir(), `bs-vitest-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  const args = ["--no-install", "vitest", "run", "--reporter=json", `--outputFile=${outFile}`, "--reporter=default"];
  if (filter) args.push(filter);
  const res = await spawnRunner(run, "npx", args);
  let json = "";
  try { json = fs.readFileSync(outFile, "utf8"); } catch { /* no report: the run ended before writing it */ }
  try { fs.unlinkSync(outFile); } catch { /* best-effort cleanup */ }
  if (res.spawnError || res.cancelled || res.timedOut) return finish(run, "npx", res, EMPTY);
  return finish(run, "npx", res, parseJsReport(json) ?? parseJsReport(extractReporterJson(res.stdout)) ?? parseJsSummary(res.stdout + res.stderr));
}

// ── Pytest ─────────────────────────────────────────────────────────────────────

async function runPytest(run: Run, filter?: string): Promise<TestResult> {
  const args = ["-m", "pytest", "--tb=short", "-q"];
  if (filter) args.push("-k", filter);

  /* The project's own environment first: that is where its pytest and its dependencies are. The
     machine's interpreter usually has neither, and ran the suite into import errors. */
  const venv = findProjectVenv(run.cwd, run.root);
  const projectPython = venv ? venvExecutable(venv, "python") : undefined;
  // Otherwise "python" (the usual Windows name), then "python3": macOS and some Linux
  // distributions ship only that one.
  const candidates = projectPython ? [projectPython] : ["python", "python3"];
  let tool = candidates[0]!;
  let res = await spawnRunner(run, tool, args);
  if (candidates[1] && res.spawnError?.code === "ENOENT") {
    tool = candidates[1];
    res = await spawnRunner(run, tool, args);
  }
  return finish(run, tool, res, parsePytestOutput(res.stdout + res.stderr));
}

/** Counts and failures from pytest's quiet output. Errors (a fixture or import that raised) count as
 *  failures: the test they belong to did not pass. */
export function parsePytestOutput(raw: string): Report {
  // The verdict is the last line with counts; earlier output can contain anything a test printed.
  const verdict = stripColor(raw).split("\n").reverse()
    .find((line) => /\b\d+ (?:passed|failed|errors?|skipped|deselected|xfailed|xpassed)\b/.test(line)) ?? "";
  const count = (word: string): number => Number(new RegExp(`\\b(\\d+) ${word}\\b`).exec(verdict)?.[1] ?? 0);
  // "FAILED tests/test_foo.py::test_bar - AssertionError: ..." and the same for ERROR.
  const failures: TestFailure[] = [];
  for (const match of raw.matchAll(/^(FAILED|ERROR) (\S.*?)(?: - (.+))?$/gm)) {
    if (match[1] === "ERROR" && /^(?:at|collecting)\b/.test(match[2]!)) continue; // a section heading
    failures.push({ test: match[2]!.trim(), message: match[3]?.trim() ?? (match[1] === "ERROR" ? "Errored before it could run." : "") });
  }
  return { passed: count("passed"), failed: count("failed") + count("errors?"), skipped: count("skipped"), failures };
}

// ── Go ─────────────────────────────────────────────────────────────────────────

async function runGo(run: Run, filter?: string): Promise<TestResult> {
  const args = ["test", "./...", "-v", "-count=1"];
  if (filter) args.push("-run", filter);
  const res = await spawnRunner(run, "go", args);
  return finish(run, "go", res, parseGoTestOutput(res.stdout + res.stderr, run.framework, run.start));
}

/** Pass/fail/skip counts and per-failure output from `go test -v`. Exported for tests. */
export function parseGoTestOutput(raw: string, fw: TestFramework, start: number): TestResult {
  let passed = 0, failed = 0, skipped = 0;
  const failures: TestFailure[] = [];

  for (const line of raw.split("\n")) {
    if (/^--- PASS:/.test(line))  passed++;
    if (/^--- SKIP:/.test(line))  skipped++;
    if (/^--- FAIL:/.test(line)) {
      failed++;
      const m = line.match(/^--- FAIL: (\S+)/);
      failures.push({ test: m?.[1] ?? line, message: "" });
    }
  }

  // Capture failure output: lines between "--- FAIL:" and the next "--- " or "FAIL\t", or the end
  // of the output. (`(?![\s\S])` is the end of input; JavaScript has no `\z`, which there matches
  // a literal "z" — so the last failure's block, with nothing after it, used to be dropped.)
  const failBlocks = raw.match(/--- FAIL:[\s\S]+?(?=--- (?:PASS|FAIL|SKIP)|^FAIL\t|(?![\s\S]))/gm) ?? [];
  for (let i = 0; i < failures.length && i < failBlocks.length; i++) {
    const f = failures[i];
    if (f) f.message = (failBlocks[i] ?? "").slice(0, 2000);
  }

  // A package that does not compile, or a test that panics, ends in "FAIL <package>" with no
  // "--- FAIL:" line, so counting tests alone reads it as clean.
  const named = new Set(failures.map((failure) => failure.test));
  for (const match of raw.matchAll(/^FAIL\t(\S+)(?:[ \t]+(.*))?$/gm)) {
    const [line, pkg, detail] = match;
    if (failures.length > 0 && !/\[(?:build|setup) failed\]/.test(line)) continue;
    if (!pkg || named.has(pkg)) continue;
    named.add(pkg);
    const compile = new RegExp(`^# ${pkg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?: .*)?\\n((?:(?!^#|^FAIL|^ok|^---|^===).*\\n?)*)`, "m").exec(raw)?.[1]?.trim();
    const panic = /^panic: [\s\S]{0,1500}/m.exec(raw)?.[0];
    failures.push({ test: pkg, message: (compile || panic || detail || "The package failed without naming a test.").slice(0, 2000) });
  }

  return { ok: failed === 0 && failures.length === 0, framework: fw, passed, failed, skipped, failures, rawOutput: clipOutput(raw), durationMs: Date.now() - start };
}

function unknownFramework(root: string, start: number): TestResult {
  return {
    ok: false, framework: "unknown", passed: 0, failed: 0, skipped: 0,
    failures: [{ test: "(detection)", message: `No tests were found in ${root}, so nothing was run. test_run knows Jest, Vitest, pytest, Go and Godot; run any other kind of check with shell_run.` }],
    rawOutput: "",
    durationMs: Date.now() - start,
  };
}
