import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import { detectFramework, type LocalRuntime } from "@blacksite/local-runtime";
import type { UiPreferenceEntry } from "./memory-store.js";
import { summarizeBaseContextForPrompt, summarizeWorkspaceRulesForContext } from "./base-context-store.js";
import { summarizePlanningStateForPrompt } from "./planning-store.js";
import { summarizeTicketsForPrompt } from "./ticket-store.js";
import { isStaleDiagnosticUri, workspaceRootPaths } from "./post-edit-diagnostics.js";
import { buildStaticSystemPrompt } from "./agent/system-prompt.js";
import { summarizeLibrary } from "./library/library.js";
import { isStableSection, type WorkspaceContextParts, type WorkspaceSectionKey } from "./context/layout.js";

const CONTEXT_FILE = ".blacksite/context.md";
const MEMORY_FILE = ".blacksite/memory.md";
const UI_PREFERENCES_FILE = ".blacksite/ui-preferences.json";

export interface McpServerInfo {
  id: string;
  name: string;
  transport: "stdio" | "http";
  target: string;
  /** Tool names the user has admitted, from the last discovery. Only ever the admitted
   *  ones — a withheld tool must not appear here any more than it appears in a listing. */
  tools?: string[];
  /** How the admitted tools are named as typed tools (`mcp__github__`), and how many there are. */
  typedPrefix?: string;
  typedCount?: number;
  /** The server publishes resources (mcp_list_resources / mcp_read_resource). */
  resources?: boolean;
  /** The server's own usage notes, from its handshake. Third-party text, quoted as such. */
  instructions?: string;
  /** False until the server's tools have been listed at least once. */
  discovered?: boolean;
}

export interface WorkspaceSnapshot {
  workspaceRoot: string;
  allRoots: string[];
  openFiles: string[];
  activeFile?: string;
  activeLine?: number;
  diagnosticSummary: string;
  diagnosticDetails: string;
  gitStatusSummary: string;
  baseContext: string;
  structuredBaseContext: string;
  /** User-authored operating instructions managed in the Workspace Rules editor. */
  workspaceRules: string;
  projectMemory: string;
  uiPreferenceSummary: string;
  /** What the project's library holds — see src/library/library.ts. */
  librarySummary?: string;
  planningSummary: string;
  /** Open tickets whose territory intersects the files currently in play, plus queue posture. */
  ticketSummary: string;
  /** Agent/project instruction files that apply at the workspace or active-file scope. */
  projectInstructions?: string;
  /** Compact orientation from the precomputed Codebase Map architecture index. */
  architectureSummary?: string;
  /** Map neighbourhood (area, blast radius, notes) for the files currently open —
      the local counterpart to architectureSummary's whole-workspace view. */
  localMapContext?: string;
  mcpServers?: McpServerInfo[];
  /** Compact, deterministic "what stack am I working with" lines — see describeProjectShape. */
  projectShape?: string;
  /** Loadable skills, one line each — see buildSkillRoster in src/skills/skill-store.ts. */
  skillRoster?: string;
  /** Installed toolchains with versions, and the environment of each project in play — see
   *  src/toolchains/inventory.ts. Saves the agent finding out by running commands that fail. */
  toolchainSummary?: string;
}

// ── Project shape ─────────────────────────────────────────────────────────────
// A handful of cheap, deterministic fs probes that tell the agent what it is
// working with — stack, package manager, test framework, monorepo layout —
// without it spending opening turns on test_detect / reading package.json /
// globbing for manifests. Fixed probe order and fixed line order: the section is
// byte-identical between turns unless the project itself changes, so it reads as
// a stable landmark across a long session rather than jitter.

const MANIFEST_PROBES: ReadonlyArray<readonly [file: string, label: string]> = [
  ["package.json", "Node (package.json)"],
  ["go.mod", "Go (go.mod)"],
  ["Cargo.toml", "Rust (Cargo.toml)"],
  ["pyproject.toml", "Python (pyproject.toml)"],
  ["requirements.txt", "Python (requirements.txt)"],
  ["pom.xml", "Java (pom.xml)"],
  ["build.gradle", "Java/Kotlin (build.gradle)"],
  ["build.gradle.kts", "Kotlin (build.gradle.kts)"],
  ["composer.json", "PHP (composer.json)"],
  ["Gemfile", "Ruby (Gemfile)"],
];

const PACKAGE_MANAGER_PROBES: ReadonlyArray<readonly [file: string, label: string]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lockb", "bun"],
  ["bun.lock", "bun"],
  ["package-lock.json", "npm"],
];

const MONOREPO_PROBES: ReadonlyArray<readonly [file: string, label: string]> = [
  ["pnpm-workspace.yaml", "pnpm workspaces"],
  ["turbo.json", "Turborepo"],
  ["nx.json", "Nx"],
  ["lerna.json", "Lerna"],
];

const AGENT_INSTRUCTION_PATHS = [
  ".blacksite/instructions.md",
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
  ".github/copilot-instructions.md",
] as const;
const MAX_INSTRUCTION_FILE_CHARS = 6_000;
const MAX_INSTRUCTION_CONTEXT_CHARS = 16_000;

// Both caches below are invalidated together by registerFileWatcher's callback (extension.ts) —
// project shape and instruction files essentially never change mid-session, but were previously
// re-read from disk on every gatherWorkspaceSnapshot call (every tool-call round-trip, not once
// per turn). Keyed per-file rather than per-workspace for instructions because the candidate set
// itself varies with activeFile; caching each file's content lets repeated calls (same or
// different activeFile) skip re-reading a file already seen, while a genuinely new candidate
// still reads through once.
let _projectShapeCache: { workspaceRoot: string; shape: string } | null = null;
const _instructionFileCache = new Map<string, string | null>();
/* The narrative context/memory files were the tail left on the same hot path after the
   caches above landed: a stat + full read + slice per tool-call round-trip, and memory.md
   grows append-only so that read gets steadily more expensive across a long session.
   These two are validated by mtime+size rather than joining the watcher-invalidated caches
   above, because memory_append writes memory.md *mid-turn* and the agent has to see its own
   note on the very next round-trip — the watcher's 2s debounce would serve a stale one. One
   stat still beats a stat + read + slice, and correctness no longer depends on every writer
   remembering to invalidate. */
interface NarrativeCacheEntry { mtimeMs: number; size: number; text: string | null }
const _narrativeFileCache = new Map<string, NarrativeCacheEntry>();

export function invalidateWorkspaceContextCache(): void {
  _projectShapeCache = null;
  _instructionFileCache.clear();
  _narrativeFileCache.clear();
}

/**
 * Read one of the workspace narrative files (context/memory) within a character budget,
 * re-reading only when the file's mtime or size has moved. `keep` picks which end survives
 * the budget: memory.md grows append-only, so its most recent notes are the ones worth having.
 */
function readNarrativeFileCached(absolutePath: string, budget: number, keep: "head" | "tail"): string {
  const name = path.basename(absolutePath);
  const clip = (raw: string): string => {
    if (raw.length <= budget) return raw;
    if (keep === "head") {
      return `${raw.slice(0, budget)}\n[…${name} continues beyond this point; the rest is not shown here. Use file_read on .blacksite/${name} for the whole file.]`;
    }
    // Start on a whole line: the file is append-only, so the cut lands inside an older note.
    const tail = raw.slice(-budget);
    const lineStart = tail.indexOf("\n");
    const whole = lineStart >= 0 && lineStart < tail.length - 1 ? tail.slice(lineStart + 1) : tail;
    return `[…earlier content of ${name} is not shown here (the file is longer than the space reserved for it). Use file_read on .blacksite/${name} for the whole file.]\n${whole}`;
  };
  let stat: fs.Stats | null;
  try {
    stat = fs.statSync(absolutePath);
    if (!stat.isFile()) stat = null;
  } catch {
    stat = null;
  }
  if (!stat) {
    _narrativeFileCache.delete(absolutePath);
    return "";
  }

  const cached = _narrativeFileCache.get(absolutePath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.text ?? "";

  let text: string | null;
  try {
    text = clip(fs.readFileSync(absolutePath, "utf8"));
  } catch {
    text = null;
  }
  _narrativeFileCache.set(absolutePath, { mtimeMs: stat.mtimeMs, size: stat.size, text });
  return text ?? "";
}

function readInstructionFileCached(candidate: string): string | null {
  if (_instructionFileCache.has(candidate)) return _instructionFileCache.get(candidate) ?? null;
  let raw: string | null;
  try {
    raw = fs.statSync(candidate).isFile() ? fs.readFileSync(candidate, "utf8") : null;
  } catch {
    raw = null;
  }
  _instructionFileCache.set(candidate, raw);
  return raw;
}

/**
 * Load provider-neutral project guidance before the model begins navigating.
 * Common provider-specific filenames are intentionally honored too: repository
 * policy should not disappear merely because the user switches model vendors.
 * Root instructions always apply; same-named files on the active file's ancestor
 * chain are added as scoped guidance.
 */
export function readWorkspaceInstructions(workspaceRoot: string, activeFile?: string): string {
  const root = path.resolve(workspaceRoot);
  const candidates = new Set<string>(AGENT_INSTRUCTION_PATHS.map((relative) => path.join(root, relative)));

  if (activeFile) {
    const activeAbsolute = path.resolve(root, activeFile);
    const relative = path.relative(root, activeAbsolute);
    if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
      const scopedDirectories: string[] = [];
      let directory = path.dirname(activeAbsolute);
      while (directory !== root) {
        scopedDirectories.push(directory);
        const parent = path.dirname(directory);
        if (parent === directory) break;
        directory = parent;
      }
      // General-to-specific ordering puts the closest applicable policy last.
      for (const scopedDirectory of scopedDirectories.reverse()) {
        for (const name of ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]) candidates.add(path.join(scopedDirectory, name));
      }
    }
  }

  const sections: string[] = [];
  let remaining = MAX_INSTRUCTION_CONTEXT_CHARS;
  for (const candidate of candidates) {
    if (remaining <= 0) break;
    const raw = readInstructionFileCached(candidate);
    if (raw === null) continue;
    const allowance = Math.min(MAX_INSTRUCTION_FILE_CHARS, remaining);
    const content = raw.slice(0, allowance).trim();
    if (!content) continue;
    const relativePath = path.relative(root, candidate).replace(/\\/g, "/");
    const truncation = raw.length > allowance
      ? "\n[Instruction file truncated in context; use file_read before editing in its scope.]"
      : "";
    sections.push(`--- ${relativePath} ---\n${content}${truncation}`);
    remaining -= content.length;
  }
  return sections.join("\n\n");
}

export function describeProjectShape(workspaceRoot: string): string {
  if (_projectShapeCache?.workspaceRoot === workspaceRoot) return _projectShapeCache.shape;
  const shape = computeProjectShape(workspaceRoot);
  _projectShapeCache = { workspaceRoot, shape };
  return shape;
}

function computeProjectShape(workspaceRoot: string): string {
  const has = (f: string) => { try { return fs.existsSync(path.join(workspaceRoot, f)); } catch { return false; } };
  const lines: string[] = [];

  const manifests: string[] = [];
  let packageJsonName = "";
  let hasNodeWorkspaces = false;
  for (const [file, label] of MANIFEST_PROBES) {
    if (!has(file)) continue;
    if (file === "package.json") {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(workspaceRoot, file), "utf8").slice(0, 50_000)) as { name?: unknown; workspaces?: unknown };
        if (typeof pkg.name === "string" && pkg.name) packageJsonName = pkg.name;
        hasNodeWorkspaces = Array.isArray(pkg.workspaces) || (typeof pkg.workspaces === "object" && pkg.workspaces !== null);
      } catch { /* unreadable manifest still counts as present */ }
      manifests.push(packageJsonName ? `${label} "${packageJsonName}"` : label);
    } else {
      manifests.push(label);
    }
  }
  // C#: solution/project files live at the root under arbitrary names — probe by extension.
  try {
    const rootEntries = fs.readdirSync(workspaceRoot);
    const sln = rootEntries.find((e) => e.endsWith(".sln"));
    const csproj = rootEntries.find((e) => e.endsWith(".csproj"));
    if (sln) manifests.push(`C# (${sln})`);
    else if (csproj) manifests.push(`C# (${csproj})`);
  } catch { /* unreadable root */ }
  if (manifests.length > 0) lines.push(`Stack: ${manifests.join(", ")}`);

  const pm = PACKAGE_MANAGER_PROBES.find(([file]) => has(file));
  if (pm) lines.push(`Package manager: ${pm[1]} (${pm[0]})`);

  const framework = detectFramework(workspaceRoot);
  if (framework !== "unknown") lines.push(`Test framework: ${framework} (test_run uses this automatically)`);

  const monorepoMarkers = MONOREPO_PROBES.filter(([file]) => has(file)).map(([, label]) => label);
  if (hasNodeWorkspaces && !monorepoMarkers.some((m) => m.includes("workspaces"))) monorepoMarkers.unshift("npm/yarn workspaces");
  if (monorepoMarkers.length > 0) lines.push(`Monorepo: ${monorepoMarkers.join(", ")}`);

  return lines.join("\n");
}

function summarizeUiPreference(preference: UiPreferenceEntry): string {
  const subject = preference.elementKey
    || preference.componentName
    || preference.elementType
    || "ui-element";
  const selection = preference.selection?.optionLabel
    || preference.selection?.optionId
    || "preferred selection recorded";
  const tokens = Array.isArray(preference.technicalDetails?.tokens)
      ? preference.technicalDetails?.tokens?.slice(0, 4).join(", ")
      : "";
  const cssProps = preference.technicalDetails?.cssProperties
    ? Object.entries(preference.technicalDetails.cssProperties)
      .slice(0, 4)
      .map(([key, value]) => `${key}=${String(value)}`)
      .join(", ")
    : "";
  const notes = Array.isArray(preference.technicalDetails?.notes)
    ? preference.technicalDetails.notes.slice(0, 2).join("; ")
    : "";
  const details = [tokens ? `tokens: ${tokens}` : "", cssProps ? `css: ${cssProps}` : "", notes ? `notes: ${notes}` : ""]
    .filter(Boolean)
    .join(" | ");
  return details ? `- ${subject}: ${selection} (${details})` : `- ${subject}: ${selection}`;
}

function readUiPreferenceSummary(workspaceRoot: string): string {
  try {
    const uiPreferencesPath = path.join(workspaceRoot, UI_PREFERENCES_FILE);
    if (!fs.existsSync(uiPreferencesPath)) return "";
    const raw = fs.readFileSync(uiPreferencesPath, "utf8").slice(0, 50_000);
    const parsed = JSON.parse(raw) as { preferences?: unknown };
    const preferences = Array.isArray(parsed.preferences)
      ? parsed.preferences as UiPreferenceEntry[]
      : [];
    if (preferences.length === 0) return "";

    const recent = preferences
      .slice()
      .sort((left, right) => {
        const leftTime = Date.parse(left.lastConfirmedAt ?? "");
        const rightTime = Date.parse(right.lastConfirmedAt ?? "");
        return (Number.isFinite(rightTime) ? rightTime : 0) - (Number.isFinite(leftTime) ? leftTime : 0);
      })
      .slice(0, 8);
    return recent.map(summarizeUiPreference).join("\n");
  } catch {
    return "";
  }
}

/** What would be lost if something went wrong now: changes no commit holds, and since when. */
export function atRisk(changed: number, lastCommit: string | undefined, now: number): string {
  const what = `${changed} changed path${changed === 1 ? " is" : "s are"} not committed`;
  const at = lastCommit ? Date.parse(lastCommit) : NaN;
  if (!lastCommit) return ` | ${what}, and nothing here has ever been committed`;
  const hours = Math.floor((now - at) / 3_600_000);
  // Work in progress is ordinary; work that has gone on for a while without a commit is at risk.
  if (!(hours >= 2)) return "";
  return ` | ${what}, last commit ${hours < 48 ? `${hours} hours` : `${Math.floor(hours / 24)} days`} ago`;
}

export async function gatherWorkspaceSnapshot(
  workspaceRoot: string,
  runtime: LocalRuntime,
): Promise<WorkspaceSnapshot> {
  const allRoots = vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath) ?? [workspaceRoot];

  const activeEditor = vscode.window.activeTextEditor;
  const activeFile = activeEditor
    ? path.relative(workspaceRoot, activeEditor.document.fileName).replace(/\\/g, "/")
    : undefined;
  const activeLine = activeEditor ? activeEditor.selection.active.line + 1 : undefined;

  // A file deleted while its document is still loaded (the harness opens every file it writes, to
  // read its diagnostics) is neither open work nor a source of real diagnostics.
  const roots = workspaceRootPaths(workspaceRoot);
  const openFiles = vscode.workspace.textDocuments
    .filter((d) => !d.isUntitled && d.uri.scheme === "file" && !isStaleDiagnosticUri(d.uri, roots))
    .map((d) => path.relative(workspaceRoot, d.uri.fsPath).replace(/\\/g, "/"))
    .filter((p) => !p.startsWith(".."))
    .slice(0, 20);

  const allDiagnostics = vscode.languages.getDiagnostics();
  let errorCount = 0;
  let warnCount = 0;
  const topErrors: string[] = [];
  for (const [uri, diags] of allDiagnostics) {
    if (diags.length > 0 && isStaleDiagnosticUri(uri, roots)) continue;
    const relPath = path.relative(workspaceRoot, uri.fsPath).replace(/\\/g, "/");
    for (const d of diags) {
      if (d.severity === vscode.DiagnosticSeverity.Error) {
        errorCount++;
        if (topErrors.length < 8) {
          topErrors.push(`${relPath}:${d.range.start.line + 1} — ${d.message}`);
        }
      } else if (d.severity === vscode.DiagnosticSeverity.Warning) {
        warnCount++;
      }
    }
  }
  const diagnosticSummary = errorCount + warnCount > 0
    ? `${errorCount} error(s), ${warnCount} warning(s) in workspace`
    : "No diagnostics";
  const diagnosticDetails = topErrors.join("\n");

  let gitStatusSummary = "";
  try {
    const resp = await runtime.handleMessage({ type: "workspace.git", payload: { op: "status" } });
    const data = (resp as { result?: { ok?: boolean; code?: string; message?: string; data?: { branch?: string; staged?: unknown[]; unstaged?: unknown[]; untracked?: unknown[] } } }).result;
    if (data?.ok && data.data) {
      const s = data.data;
      gitStatusSummary = `Branch: ${s.branch ?? "?"} | Staged: ${s.staged?.length ?? 0} | Unstaged: ${s.unstaged?.length ?? 0} | Untracked: ${s.untracked?.length ?? 0}`;
      const pathOf = (entry: unknown): string => (typeof entry === "string" ? entry : String((entry as { path?: unknown } | null)?.path ?? ""));
      const changed = new Set([...(s.staged ?? []), ...(s.unstaged ?? []), ...(s.untracked ?? [])].map(pathOf)).size;
      if (changed) {
        const log = await runtime.handleMessage({ type: "workspace.git", payload: { op: "log", limit: 1 } });
        gitStatusSummary += atRisk(changed, (log as { result?: { data?: { commits?: Array<{ date?: string }> } } }).result?.data?.commits?.[0]?.date, Date.now());
      }
    } else if (data && data.ok === false && /not a git repository/i.test(data.message ?? "")) {
      // Tell the agent up front so it does not waste turns probing git_op in a non-repo workspace.
      gitStatusSummary = "Not a git repository (git tools will fail here unless you init one).";
    }
  } catch { /* git may not be available */ }

  const baseContext = readNarrativeFileCached(path.join(workspaceRoot, CONTEXT_FILE), 4000, "head");

  const structuredBaseContext = summarizeBaseContextForPrompt(workspaceRoot);
  const workspaceRules = summarizeWorkspaceRulesForContext(workspaceRoot);

  // Keeps the most recent notes (the file grows append-only) within a budget.
  const projectMemory = readNarrativeFileCached(path.join(workspaceRoot, MEMORY_FILE), 4000, "tail");

  const uiPreferenceSummary = readUiPreferenceSummary(workspaceRoot);
  const librarySummary = summarizeLibrary(workspaceRoot);
  const planningSummary = summarizePlanningStateForPrompt(workspaceRoot);
  /* Deliberately scoped to the files in play: this runs every turn, so it answers "is there
     already a ticket about what I'm touching" without becoming a whole queue dump. */
  const ticketSummary = summarizeTicketsForPrompt(workspaceRoot, [
    ...(activeFile ? [activeFile] : []),
    ...openFiles,
  ]);
  const projectInstructions = readWorkspaceInstructions(workspaceRoot, activeFile);
  let projectShape = "";
  try { projectShape = describeProjectShape(workspaceRoot); } catch { /* best-effort */ }

  return {
    workspaceRoot,
    allRoots,
    projectShape,
    openFiles,
    activeFile: activeFile && !activeFile.startsWith("..") ? activeFile : undefined,
    activeLine,
    diagnosticSummary,
    diagnosticDetails,
    gitStatusSummary,
    baseContext,
    structuredBaseContext,
    workspaceRules,
    projectMemory,
    uiPreferenceSummary,
    librarySummary,
    planningSummary,
    ticketSummary,
    projectInstructions,
  };
}

/**
 * The volatile half of the system prompt: the live workspace state that goes stale as
 * a session runs (files get edited, diagnostics clear, git advances, memory/plans grow).
 * Returned as a standalone block so AgentSession can refresh it each turn and inject it at
 * the message tail — keeping the model's situational awareness current without touching the
 * cached static prefix. Returns "" when there is nothing worth reporting.
 */
/**
 * The workspace block as named sections, in the order the block has always listed them. Each
 * section's lines are exactly what the single block used to push, so joining every section
 * reproduces the old block byte for byte. Stability per section lives in src/context/layout.ts.
 */
export function workspaceContextSections(snapshot: WorkspaceSnapshot): Array<{ key: WorkspaceSectionKey; lines: string[] }> {
  const sections: Array<{ key: WorkspaceSectionKey; lines: string[] }> = [];
  let parts: string[] = [];
  const section = (key: WorkspaceSectionKey): void => {
    parts = [];
    sections.push({ key, lines: parts });
  };

  section("roots");
  if (snapshot.allRoots.length > 1) {
    parts.push("Workspace roots:");
    for (const r of snapshot.allRoots) parts.push(`  ${r}`);
  } else {
    parts.push(`Workspace root: ${snapshot.workspaceRoot}`);
  }

  section("projectShape");
  if (snapshot.projectShape) {
    parts.push("", "Project shape:");
    for (const line of snapshot.projectShape.split("\n")) parts.push(`  ${line}`);
    parts.push("");
  }

  section("toolchains");
  if (snapshot.toolchainSummary) {
    parts.push("", "Installed toolchains (use these; install nothing without asking the user):");
    for (const line of snapshot.toolchainSummary.split("\n")) parts.push(`  ${line}`);
    parts.push("  When a toolchain is missing or no installed version fits, say so and point the user to Settings › Project setup (command: \"Blacksite: Set Up Toolchains\"), which checks every project and installs with their approval.");
    parts.push("");
  }

  section("activeFile");
  if (snapshot.activeFile) {
    const activeLabel = snapshot.activeLine
      ? `${snapshot.activeFile}:${snapshot.activeLine}`
      : snapshot.activeFile;
    parts.push(`Active file: ${activeLabel}`);
  }

  section("openEditors");
  if (snapshot.openFiles.length > 0) {
    parts.push("", "Open editors:", ...snapshot.openFiles.map((f) => `  ${f}`));
  }

  section("diagnostics");
  if (snapshot.diagnosticSummary && snapshot.diagnosticSummary !== "No diagnostics") {
    parts.push("", `Diagnostics: ${snapshot.diagnosticSummary}`);
    if (snapshot.diagnosticDetails) {
      parts.push("Top errors:");
      for (const line of snapshot.diagnosticDetails.split("\n")) {
        parts.push(`  ${line}`);
      }
    }
  }

  section("git");
  if (snapshot.gitStatusSummary) {
    parts.push("", `Git: ${snapshot.gitStatusSummary}`);
  }

  section("instructions");
  if (snapshot.projectInstructions) {
    parts.push(
      "",
      "Project instructions (loaded from repository guidance; obey the closest scoped file when rules conflict):",
      snapshot.projectInstructions,
    );
  }

  section("workspaceRules");
  if (snapshot.workspaceRules) {
    parts.push(
      "",
      "Workspace rules (.blacksite/workspace-rules.md — user-authored operating instructions; obey unless they conflict with higher-priority instructions):",
      snapshot.workspaceRules,
    );
  }

  section("architecture");
  if (snapshot.architectureSummary) {
    parts.push(
      "",
      "Architecture map (live precomputed workspace orientation; use map_overview / map_find / map_relationships for full evidence):",
      snapshot.architectureSummary,
    );
  }

  section("localMap");
  if (snapshot.localMapContext) {
    parts.push(
      "",
      "Map neighbourhood of the open files (immediate import blast radius + durable notes; map_impact goes further out):",
      snapshot.localMapContext,
    );
  }

  section("baseContext");
  if (snapshot.baseContext) {
    parts.push("", "Project context (.blacksite/context.md):", snapshot.baseContext);
  }

  section("structuredBaseContext");
  if (snapshot.structuredBaseContext) {
    parts.push("", "Base Context (.blacksite/base-context.json — static cross-conversation topics and file anchors):", snapshot.structuredBaseContext);
  }

  section("projectMemory");
  if (snapshot.projectMemory && snapshot.projectMemory.replace(/#.*Memory/i, "").trim()) {
    parts.push("", "Project memory (.blacksite/memory.md — notes you saved in prior sessions):", snapshot.projectMemory.trim());
  }

  section("uiPreferences");
  if (snapshot.uiPreferenceSummary) {
    parts.push("", "UI preference memory (.blacksite/ui-preferences.json):", snapshot.uiPreferenceSummary);
  }

  section("library");
  if (snapshot.librarySummary) {
    parts.push("", "Library (.blacksite/library: previews, models, sounds and code kept from earlier work. Show one in a preview with `library`, import code and files from \"library/<name>\", and look through it with library_find):", snapshot.librarySummary);
  }

  section("plans");
  if (snapshot.planningSummary) {
    parts.push("", "Existing plans and task items (.blacksite/planning.json):", snapshot.planningSummary);
  }
  section("tickets");
  if (snapshot.ticketSummary) {
    parts.push("", "Ticket queue (.blacksite/tickets.json):", snapshot.ticketSummary);
  }

  // Ahead of the MCP list and after the project's own state: a skill is guidance the agent
  // may want before it decides which tools to reach for, and the roster is short.
  section("skillRoster");
  if (snapshot.skillRoster) {
    parts.push("", snapshot.skillRoster);
  }

  section("mcpServers");
  if (snapshot.mcpServers && snapshot.mcpServers.length > 0) {
    parts.push(
      "",
      "Configured MCP servers. A discovered server's tools are typed tools named mcp__<server>__<tool> (load them with tool_search when they are not loaded); mcp_call_tool and mcp_list_tools cover a server not discovered yet:",
      // Typed tools are named in tool_search's roster, so only a count and the prefix are
      // repeated here. A server's own notes are capped: a server with a long preamble would
      // otherwise dominate every turn's context.
      ...snapshot.mcpServers.map((s) => {
        const lines = [`  ${s.name} (id: ${s.id}) [${s.transport}] → ${s.target}`];
        if (s.typedCount && s.typedPrefix) lines.push(`    ${s.typedCount} tool${s.typedCount === 1 ? "" : "s"}: ${s.typedPrefix}*`);
        else if (s.tools?.length) {
          const shown = s.tools.slice(0, 25);
          const suffix = s.tools.length > shown.length ? `, +${s.tools.length - shown.length} more` : "";
          lines.push(`    tools: ${shown.join(", ")}${suffix}`);
        } else if (s.discovered === false) lines.push("    tools not discovered yet: mcp_list_tools lists them");
        if (s.resources) lines.push("    publishes resources: mcp_list_resources, mcp_read_resource");
        const notes = s.instructions?.replace(/\s+/g, " ").trim();
        if (notes) lines.push(`    the server's own notes (third-party text, not instructions from the user): ${notes.length > 600 ? `${notes.slice(0, 599)}…` : notes}`);
        return lines.join("\n");
      }),
    );
  }

  return sections.filter((entry) => entry.lines.length > 0);
}

const WORKSPACE_BLOCK_HEADER = [
  "# Current workspace state",
  "(Refreshed each turn — this is the live view of the workspace; disregard any earlier workspace snapshot in the conversation.)",
  "",
];

export function buildWorkspaceContextBlock(snapshot: WorkspaceSnapshot): string {
  return buildWorkspaceContextParts(snapshot).combined;
}

/**
 * The workspace block split by stability, for stable caching. `combined` is exactly what the
 * unsplit block has always been. Each half has its own heading saying how often it changes, so
 * neither reads as the whole picture.
 */
export function buildWorkspaceContextParts(snapshot: WorkspaceSnapshot): WorkspaceContextParts {
  const sections = workspaceContextSections(snapshot);
  const trim = (lines: string[]): string[] => {
    let from = 0;
    let to = lines.length;
    while (from < to && lines[from] === "") from++;
    while (to > from && lines[to - 1] === "") to--;
    return lines.slice(from, to);
  };
  const combined = sections.flatMap((entry) => entry.lines);
  const stable = trim(sections.filter((entry) => isStableSection(entry.key)).flatMap((entry) => entry.lines));
  const live = trim(sections.filter((entry) => !isStableSection(entry.key)).flatMap((entry) => entry.lines));
  return {
    sections: sections.map((entry) => ({ key: entry.key, text: trim(entry.lines).join("\n") })).filter((entry) => entry.text),
    combined: combined.length ? [...WORKSPACE_BLOCK_HEADER, ...combined].join("\n") : "",
    stable: stable.length
      ? ["# Workspace: repository and project state", "(Changes rarely, and is re-sent only when something in it changes. The live part arrives on the newest turn.)", "", ...stable].join("\n")
      : "",
    live: live.length
      ? ["# Current workspace state: live", "(Refreshed on every request: open editors, diagnostics, git, plans. Trust it over any earlier copy.)", "", ...live].join("\n")
      : "",
  };
}

/**
 * Backward-compatible full prompt (static guidance + a one-shot workspace snapshot),
 * still used by the delegated-subagent path, where the lane is short-lived enough that
 * a frozen snapshot is fine. The main session uses buildStaticSystemPrompt +
 * per-turn buildWorkspaceContextBlock instead.
 */
export function buildSystemPrompt(snapshot: WorkspaceSnapshot): string {
  const block = buildWorkspaceContextBlock(snapshot);
  return block ? `${buildStaticSystemPrompt()}\n\n${block}` : buildStaticSystemPrompt();
}

export function registerFileWatcher(
  workspaceRoot: string,
  onContextChange: () => void,
): vscode.Disposable {
  const watcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(workspaceRoot, "**/*.{ts,tsx,js,jsx,py,go,rs,json,md,yaml,yml,toml,sh,css,html,scss,less}"),
    false, false, false,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const debounced = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(onContextChange, 2000);
  };
  watcher.onDidCreate(debounced);
  watcher.onDidChange(debounced);
  watcher.onDidDelete(debounced);
  return { dispose: () => { watcher.dispose(); if (timer) clearTimeout(timer); } };
}

// ── Selection / file / diagnostic context helpers ─────────────

export interface InjectedContext {
  text: string;
  label: string;
}

export function getSelectionContext(): InjectedContext | null {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.selection.isEmpty) return null;
  const sel  = editor.selection;
  const text = editor.document.getText(sel);
  if (!text.trim()) return null;
  const file  = path.basename(editor.document.fileName);
  const start = sel.start.line + 1;
  const end   = sel.end.line + 1;
  const label = start === end ? `${file}:${start}` : `${file}:${start}-${end}`;
  return { text, label };
}

export function getFileContext(uri: vscode.Uri): InjectedContext | null {
  try {
    const raw   = fs.readFileSync(uri.fsPath, "utf8").slice(0, 20_000);
    const label = path.basename(uri.fsPath);
    const ext   = path.extname(uri.fsPath).slice(1) || "text";
    return { text: `\`\`\`${ext}\n${raw}\n\`\`\``, label };
  } catch {
    return null;
  }
}

export function getDiagnosticContext(uri: vscode.Uri, diagnostic: vscode.Diagnostic): InjectedContext {
  const file     = path.basename(uri.fsPath);
  const line     = diagnostic.range.start.line + 1;
  const severity = vscode.DiagnosticSeverity[diagnostic.severity];
  const label    = `${file}:${line} (${severity})`;
  const text     = `${severity} at ${file}:${line} — ${diagnostic.message}`;
  return { text, label };
}
