import os from "os";
import fs from "fs";
import path from "path";
import { buildCommandEnv } from "./process-env.js";
import { confirmationReply, handleShell, prepareShell, ProcessManager, buildEnv, type OutputListener } from "./shell.js";
import {
  listDirectory, readFile, writeFile, deletePath, createDirectory, copyPath,
  type ReadAccess, type SearchOutputMode,
} from "./file-ops.js";
import { handleGitOp } from "./git.js";
import { listMcpTools, callMcpTool, listMcpResources, readMcpResource, maskSecrets } from "./mcp-client.js";
import { isToolAllowed, unknownToolError } from "./mcp-protocol.js";
import {
  buildDescription, inspectCommand, resolveCommandForSpawn, resolveShellConfirmation, validateArgs,
  type CommandAccess, type CommandPolicy, type ShellConfirmationOutcome,
} from "./security.js";
import { computeToolchainRoots, type ToolchainRoots } from "./toolchain-roots.js";
import { runTests, detectFramework } from "./test-harness.js";
import { handleWorktreeOp } from "./subagent-runner.js";
import { SearchHost } from "./search-host.js";
import { handleGithub, handleGitlab, handleJira, handleConfluence, handleSalesforce } from "./service-tools.js";
import { PROJECT_ROUTINE_RULE } from "./command-effects.js";
import { normalizeCommandName } from "./command-name.js";
import type { ConfirmationRequired, McpServer, ShellPayload } from "./types.js";
import { isWithinWorkspace, normalizeWorkspaceRoot, resolveWorkspacePath } from "./path-policy.js";

type JsonRpcResponse = { jsonrpc: "2.0"; id: 1; result?: unknown; error?: { code: number; message: string } };

/** Approval prompts name the destination, because "an MCP server" is not enough for a user to
 *  judge whether contacting it is fine — a remote origin and a local command line are very
 *  different decisions. */
function describeMcpTarget(server: McpServer, action: string): string {
  if (/^https?:\/\//i.test(server.url)) {
    let origin = server.url;
    try { origin = new URL(server.url).origin; } catch { /* keep the raw string */ }
    return `Connect to the configured MCP server at ${origin} and ${action}`;
  }
  return `Launch the configured local MCP process \`${maskSecrets(server.url, server.secrets)}\` and ${action}`;
}

/** How much an outcome holds a command back, for picking the strictest of several readings. */
function severity(outcome: ShellConfirmationOutcome): number {
  if (outcome.kind === "denied") return 50;
  const tier = ["read", "write", "network", "destructive"].indexOf(outcome.tier);
  if (outcome.kind === "proceed") return tier;
  if (outcome.level === "irreversible") return 40 + tier;
  // What no saved rule covers, whatever the program is: inline code, and reaching outside the project.
  if (/^inline:|:outside$/.test(outcome.family?.id ?? "")) return 30 + tier;
  return (outcome.unrecognizedCommand ? 20 : 10) + tier;
}

function canonicalDirectory(candidate: string, label: string): string {
  let resolved: string;
  try { resolved = fs.realpathSync.native(candidate); }
  catch { throw new Error(`${label} does not exist or cannot be accessed: ${candidate}`); }
  if (!fs.statSync(resolved).isDirectory()) throw new Error(`${label} is not a directory: ${candidate}`);
  return resolved;
}

function resolveTestPaths(
  workspaceRoot: string,
  requestedRoot: unknown,
  requestedCwd?: unknown,
): { root: string; cwd: string; displayRoot: string } {
  const canonicalWorkspace = canonicalDirectory(workspaceRoot, "Workspace root");
  const lexicalRoot = resolveWorkspacePath(workspaceRoot, String(requestedRoot ?? ""), {
    label: "test root",
    defaultToRoot: true,
  });
  const root = canonicalDirectory(lexicalRoot, "Test root");
  if (!isWithinWorkspace(canonicalWorkspace, root)) {
    throw new Error("Test root resolves outside the workspace root.");
  }

  const rawCwd = String(requestedCwd ?? "").trim();
  const lexicalCwd = rawCwd ? path.resolve(root, rawCwd) : root;
  const cwd = canonicalDirectory(lexicalCwd, "Test working directory");
  if (!isWithinWorkspace(root, cwd)) {
    throw new Error("Test working directory resolves outside the selected test root.");
  }
  const relative = path.relative(canonicalWorkspace, root);
  return { root, cwd, displayRoot: relative || "." };
}

function validateTestFilter(raw: unknown): string | undefined {
  const filter = String(raw ?? "").trim();
  if (!filter) return undefined;
  if (filter.length > 500) throw new Error("Test filter is too long.");
  if (filter.startsWith("-")) throw new Error("Test filter must not be a command-line option.");
  if (path.isAbsolute(filter) || filter.split(/[/\\]/).includes("..")) {
    throw new Error("Test filter must not reference a path outside the selected test root.");
  }
  return filter;
}

/** How long a started process gets to fail before the call returns. */
const START_GRACE_MS = 400;
const WINDOW_NOTES = {
  shown: "If this program opens a window, the user can see it. Nothing here confirms that it did.",
  hidden: "Started out of sight: no window it opens reaches the user. To show one, stop it and start it with visible: true.",
  no_display: "This machine has no display, so no window can appear.",
} as const;

export interface LocalRuntimeOptions {
  /** The built search worker (out/search-worker.js). Without it searches run on the calling thread. */
  searchWorkerScript?: string;
}

export class LocalRuntime {
  readonly processes: ProcessManager;
  readonly workspaceRoot: string;

  /** Where the program of a kind of project (by kind id) ran from before, as the host remembers it. */
  knownProgram?: (kind: string) => string | undefined;

  private policy: CommandPolicy;
  private _toolchains: ToolchainRoots | undefined;
  private readonly _search: SearchHost;

  constructor(workspaceRoot?: string, policy: CommandPolicy = {}, options: LocalRuntimeOptions = {}) {
    this._search = new SearchHost(options.searchWorkerScript);
    this.workspaceRoot = normalizeWorkspaceRoot(workspaceRoot ?? os.homedir());
    this.policy = policy;
    this.processes = new ProcessManager(this.workspaceRoot, policy);
  }

  /** End the threads and the unseen processes this runtime started. */
  dispose(): void {
    this._search.dispose();
    this.processes.stopHidden();
  }

  /** Update the user command-permission policy in place (e.g. after a settings change). */
  setPolicy(policy: CommandPolicy): void {
    this.policy = policy;
    this.processes.setPolicy(policy);
    this._toolchains = undefined;
  }

  /**
   * Installed toolchains outside the workspace that tools may read without asking — PATH
   * directories and their install libraries, plus user-configured roots (toolchain-roots.ts).
   * Computed once from the PATH commands run with, and again whenever the policy changes.
   */
  toolchainRoots(): ToolchainRoots {
    this._toolchains ??= computeToolchainRoots({
      workspaceRoot: this.workspaceRoot,
      pathValue: buildEnv().PATH,
      extraRoots: this.policy.readableRoots,
      includePath: this.policy.readToolchains !== false,
    });
    return this._toolchains;
  }

  /** Where a command would reach outside the workspace, for its approval decision. */
  commandAccess(command: string, args: string[], cwd?: string): CommandAccess {
    const resolvedCwd = this.processes.resolveCwd(cwd ?? "");
    const workingDirectory = resolvedCwd.ok ? resolvedCwd.cwd : this.workspaceRoot;
    const env = buildEnv();
    const roots = this.toolchainRoots();
    return inspectCommand(command, args, {
      workspaceRoot: this.workspaceRoot,
      cwd: workingDirectory,
      readableRoots: roots.readable,
      resolvedCommand: resolveCommandForSpawn(command, workingDirectory, this.workspaceRoot, env),
      env,
      executableDirs: roots.executableDirs,
    });
  }

  private _testConfirmation(displayRoot: string): ConfirmationRequired {
    return {
      ok: true, requiresConfirmation: true, tier: "write", level: "routine", rule: PROJECT_ROUTINE_RULE,
      family: { id: "routine", label: "this project's tests, builds and linters" },
      description: `Run the project's tests in ${displayRoot === "." ? "the workspace folder" : `\`${displayRoot}\``}`,
    };
  }

  /**
   * What running this command, process or test run would ask, without running anything. Undefined
   * when it would not ask (or would be refused). Lets a caller review a batch ahead of time without
   * reviewing calls that need no review.
   */
  confirmationFor(message: { type: string; payload?: Record<string, unknown> }): ConfirmationRequired | undefined {
    const payload = message.payload ?? {};
    try {
      if (message.type === "test.run") {
        return this.policy.trustProject === true ? undefined
          : this._testConfirmation(resolveTestPaths(this.workspaceRoot, payload["root"], payload["cwd"]).displayRoot);
      }
      if (message.type !== "system.shell" && message.type !== "system.process.start") return undefined;
      const roots = this.toolchainRoots();
      const prepared = prepareShell(payload as unknown as ShellPayload, this.workspaceRoot, this.policy, { readableRoots: roots.readable, executableDirs: roots.executableDirs });
      return "reply" in prepared && prepared.reply.ok ? prepared.reply : undefined;
    } catch {
      return undefined; // the call itself reports what is wrong with it
    }
  }

  /**
   * What this project's command rules say about a line that another program is about to run in a
   * shell of its own. Which shell that is is not known, so the line is read the way each of them
   * would, and the strictest reading counts: a rule settles the line only when it does so in all,
   * and an "allow similar" answer covers only lines that every shell reads as the same kinds of
   * thing. A shell the project denies is refused where the line itself starts one, not for being
   * what the line is read as.
   */
  shellLineOutcome(line: string, cwd?: string): ShellConfirmationOutcome {
    const outcomes: ShellConfirmationOutcome[] = [];
    for (const [shell, flag] of [["bash", "-c"], ["cmd", "/c"], ["powershell", "-Command"]] as const) {
      const access = this.commandAccess(shell, [flag, line], cwd);
      // A part's last spelling is the shell it is read in here; any before that are in the line.
      const started = access.assessment!.parts.some((part) => part.spellings.slice(0, -1).some(([program = ""]) => normalizeCommandName(program) === shell));
      const deniedCommands = (this.policy.deniedCommands ?? []).filter((name) => started || normalizeCommandName(name) !== shell);
      const outcome = resolveShellConfirmation(shell, [flag, line], false, undefined, { ...this.policy, deniedCommands }, access);
      if (outcome.kind === "confirm" && !outcome.family?.id.startsWith("inline:")) {
        outcome.description = buildDescription(shell, [flag, line], outcome.unrecognizedCommand, access, line);
      }
      outcomes.push(outcome);
    }
    const strictest = outcomes.reduce((worst, outcome) => (severity(outcome) > severity(worst) ? outcome : worst));
    if (strictest.kind !== "confirm" || !strictest.family) return strictest;
    const asking = outcomes.filter((outcome) => outcome.kind === "confirm");
    const families = [...new Set(asking.map((outcome) => outcome.family?.id))].sort();
    const { rule, ...asked } = strictest;
    return {
      ...asked, family: { ...strictest.family, id: families.join("|") },
      ...(rule && asking.every((outcome) => outcome.rule === rule) ? { rule } : {}),
    };
  }

  private readAccess(payload: Record<string, unknown>): ReadAccess {
    return { readableRoots: this.toolchainRoots().readable, confirmed: payload["confirmed"] === true };
  }

  async handleMessage(
    message: { type: string; payload?: Record<string, unknown> },
    signal?: AbortSignal,
    /** Live output while a command, test run or git write is going; other message types ignore it. */
    hooks?: { onOutput?: OutputListener },
  ): Promise<JsonRpcResponse> {
    const payload = message.payload ?? {};

    try {
      let result: unknown;
      switch (message.type) {
        // ── Shell ──────────────────────────────────────────────────────────────
        case "system.shell": {
          const roots = this.toolchainRoots();
          result = await handleShell(
            payload as unknown as Parameters<typeof handleShell>[0],
            this.workspaceRoot,
            this.policy,
            signal,
            { readableRoots: roots.readable, executableDirs: roots.executableDirs },
            hooks?.onOutput,
          );
          break;
        }

        // ── Long-running processes ─────────────────────────────────────────────
        case "system.process.start": {
          const command = String(payload["command"] ?? "").trim();
          const args = (Array.isArray(payload["args"]) ? payload["args"] : []).map((a) => String(a));
          const allowStdin = payload["allowStdin"] === true;
          const confirmed = payload["confirmed"] === true;
          if (!command) { result = { ok: false, error: "Missing command." }; break; }
          const cwdResult = this.processes.resolveCwd(String(payload["cwd"] ?? ""));
          if (!cwdResult.ok) { result = cwdResult; break; }
          // Refused flags fail before the prompt, as for one-shot commands — approving a command
          // only to have it rejected afterwards wastes the user's decision.
          try { validateArgs(command, args, { policy: this.policy }); }
          catch (err) { result = { ok: false, error: err instanceof Error ? err.message : String(err) }; break; }
          const outcome = resolveShellConfirmation(
            command, args, confirmed, payload["allowedBinaries"] as string[] | undefined, this.policy,
            this.commandAccess(command, args, cwdResult.cwd),
          );
          if (outcome.kind === "denied") { result = { ok: false, error: outcome.error }; break; }
          if (outcome.kind === "confirm") {
            result = confirmationReply(outcome); break;
          }
          let record;
          try {
            record = this.processes.launch({ command, args, cwd: cwdResult.cwd, allowStdin, ...(typeof payload["visible"] === "boolean" ? { visible: payload["visible"] } : {}) });
          } catch (err) {
            result = { ok: false, error: err instanceof Error ? err.message : String(err) };
            break;
          }
          await this.processes.settle(record.handleId, START_GRACE_MS);
          const started = this.processes.serialize(record.handleId);
          result = {
            ok: true, process: started, tier: outcome.tier,
            ...(started?.status === "running" ? { note: WINDOW_NOTES[started.window] }
              : { note: "It ended straight away.", output: this.processes.readOutput(record.handleId) }),
          };
          break;
        }
        case "system.process.status": {
          const handleId = String(payload["handleId"] ?? "").trim();
          if (!handleId) { result = { ok: false, error: "Missing handleId." }; break; }
          const s = this.processes.serialize(handleId);
          result = s ? { ok: true, process: s } : { ok: false, error: `Unknown process: ${handleId}` };
          break;
        }
        case "system.process.read_output": {
          const handleId = String(payload["handleId"] ?? "").trim();
          if (!handleId) { result = { ok: false, error: "Missing handleId." }; break; }
          const s = this.processes.serialize(handleId);
          if (!s) { result = { ok: false, error: `Unknown process: ${handleId}` }; break; }
          result = {
            ok: true, process: s,
            output: this.processes.readOutput(handleId, payload["cursor"] as number | undefined, payload["limit"] as number | undefined),
          };
          break;
        }
        case "system.process.send_input": {
          const handleId = String(payload["handleId"] ?? "").trim();
          const input = typeof payload["input"] === "string" ? payload["input"] : "";
          const r = this.processes.sendInput(handleId, input);
          result = { ...r, process: this.processes.serialize(handleId) };
          break;
        }
        case "system.process.stop": {
          const handleId = String(payload["handleId"] ?? "").trim();
          const stopped = this.processes.kill(handleId);
          result = { ok: true, stopped, process: this.processes.serialize(handleId) };
          break;
        }

        // ── File ops ───────────────────────────────────────────────────────────
        case "system.list_directory":
          result = listDirectory(this.workspaceRoot, String(payload["path"] ?? ""), payload["limit"] as number | undefined, this.readAccess(payload));
          break;
        case "system.read_file":
          result = readFile(this.workspaceRoot, String(payload["path"] ?? ""), {
            offset: payload["offset"] as number | undefined,
            limit: payload["limit"] as number | undefined,
            lineNumbers: payload["lineNumbers"] as boolean | undefined,
            maxLineChars: payload["maxLineChars"] as number | undefined,
          }, this.readAccess(payload));
          break;
        case "system.write_file":
          result = writeFile(
            this.workspaceRoot,
            String(payload["path"] ?? ""),
            String(payload["content"] ?? ""),
            payload["confirmed"] === true,
            { mode: payload["mode"] === "append" ? "append" : "overwrite" },
          );
          break;
        case "system.copy_path":
          result = copyPath(
            this.workspaceRoot,
            String(payload["source"] ?? ""),
            String(payload["destination"] ?? ""),
            payload["overwrite"] === true,
            payload["confirmed"] === true,
            { readableRoots: this.toolchainRoots().readable },
          );
          break;
        case "system.delete_path":
          result = deletePath(this.workspaceRoot, String(payload["path"] ?? ""), payload["confirmed"] === true);
          break;
        case "system.create_project":
          result = createDirectory(this.workspaceRoot, String(payload["path"] ?? payload["name"] ?? ""));
          break;
        case "system.mount_directory": {
          const dirPath = String(payload["path"] ?? "").trim();
          if (!dirPath) { result = { ok: false, error: "Missing path." }; break; }
          const check = listDirectory(this.workspaceRoot, dirPath, 1);
          result = check.ok ? { ok: true, path: check.path } : { ok: false, error: `Not a directory: ${dirPath}` };
          break;
        }
        case "system.glob":
          result = await this._search.run({ op: "glob", args: [
            this.workspaceRoot,
            String(payload["path"] ?? ""),
            String(payload["pattern"] ?? ""),
            payload["maxResults"] as number | undefined,
            {
              includeExcluded: payload["includeExcluded"] === true,
              extraExcludes: Array.isArray(payload["extraExcludes"]) ? (payload["extraExcludes"] as unknown[]).map(String) : undefined,
            },
            this.readAccess(payload),
          ] }, signal);
          break;
        case "system.search_files":
          result = await this._search.run({ op: "search", args: [this.workspaceRoot, String(payload["path"] ?? ""), String(payload["pattern"] ?? ""), {
            caseSensitive: payload["caseSensitive"] as boolean | undefined,
            include: payload["include"] as string | undefined,
            maxResults: payload["maxResults"] as number | undefined,
            contextLines: payload["contextLines"] as number | undefined,
            outputMode: payload["outputMode"] as SearchOutputMode | undefined,
            multiline: payload["multiline"] as boolean | undefined,
            maxFileBytes: payload["maxFileBytes"] as number | undefined,
            includeExcluded: payload["includeExcluded"] === true,
            extraExcludes: Array.isArray(payload["extraExcludes"]) ? (payload["extraExcludes"] as unknown[]).map(String) : undefined,
          }, this.readAccess(payload)] }, signal);
          break;

        // ── Git ────────────────────────────────────────────────────────────────
        case "workspace.git":
          result = await handleGitOp(this.workspaceRoot, payload, buildCommandEnv("git"), signal, hooks?.onOutput, this.policy);
          break;

        // ── MCP ────────────────────────────────────────────────────────────────
        case "mcp.list_tools": {
          const server = payload["server"] as McpServer;
          if (!server?.url) { result = { ok: false, error: "Missing server.url." }; break; }
          if (payload["confirmed"] !== true) {
            result = {
              ok: true,
              requiresConfirmation: true,
              tier: "network",
              description: describeMcpTarget(server, "list its tools"),
            };
            break;
          }
          result = await listMcpTools(server);
          break;
        }
        case "mcp.call_tool": {
          const server = payload["server"] as McpServer;
          if (!server?.url) { result = { ok: false, error: "Missing server.url." }; break; }
          const toolName = String(payload["toolName"] ?? "");
          if (!toolName) { result = { ok: false, error: "Missing toolName." }; break; }
          // Answered before the approval prompt, so a withheld tool cannot be inferred from
          // the existence of a confirmation dialog naming it.
          if (!isToolAllowed(toolName, server.toolPolicy)) { result = unknownToolError(toolName); break; }
          if (payload["confirmed"] !== true) {
            result = {
              ok: true,
              requiresConfirmation: true,
              tier: "network",
              description: describeMcpTarget(server, `call the tool '${toolName}'`),
            };
            break;
          }
          const toolArgs = (payload["args"] && typeof payload["args"] === "object"
            ? payload["args"]
            : {}) as Record<string, unknown>;
          result = await callMcpTool(server, toolName, toolArgs, signal, hooks?.onOutput && ((text) => hooks.onOutput?.("stdout", `${text}\n`)));
          break;
        }
        case "mcp.list_resources": {
          const server = payload["server"] as McpServer;
          if (!server?.url) { result = { ok: false, error: "Missing server.url." }; break; }
          if (payload["confirmed"] !== true) {
            result = {
              ok: true,
              requiresConfirmation: true,
              tier: "network",
              description: describeMcpTarget(server, "list its resources"),
            };
            break;
          }
          result = await listMcpResources(server);
          break;
        }
        case "mcp.read_resource": {
          const server = payload["server"] as McpServer;
          if (!server?.url) { result = { ok: false, error: "Missing server.url." }; break; }
          const uri = String(payload["uri"] ?? "").trim();
          if (!uri) { result = { ok: false, error: "Missing uri." }; break; }
          if (payload["confirmed"] !== true) {
            result = {
              ok: true,
              requiresConfirmation: true,
              tier: "network",
              description: describeMcpTarget(server, `read the resource \`${uri.slice(0, 200)}\``),
            };
            break;
          }
          result = await readMcpResource(server, uri, signal);
          break;
        }

        // ── Test runner ───────────────────────────────────────────────────────
        case "test.run": {
          const testPaths = resolveTestPaths(this.workspaceRoot, payload["root"], payload["cwd"]);
          const filter = validateTestFilter(payload["filter"]);
          if (payload["confirmed"] !== true && this.policy.trustProject !== true) {
            result = this._testConfirmation(testPaths.displayRoot);
            break;
          }
          result = await runTests(
            testPaths.root,
            {
              signal,
              onOutput: hooks?.onOutput,
              knownProgram: this.knownProgram,
              filter,
              timeoutMs: payload["timeoutMs"] ? Number(payload["timeoutMs"]) : undefined,
              cwd:       testPaths.cwd,
            },
          );
          break;
        }
        case "test.detect": {
          const testPaths = resolveTestPaths(this.workspaceRoot, payload["root"]);
          result = { ok: true, framework: detectFramework(testPaths.root) };
          break;
        }

        // ── Git worktrees ──────────────────────────────────────────────────────
        case "worktree.op":
          result = await handleWorktreeOp(this.workspaceRoot, payload);
          break;

        // ── Service tools (token injected by agent-session before dispatch) ───
        case "service.github":
          result = await handleGithub(String(payload["_token"] ?? ""), payload);
          break;
        case "service.gitlab":
          result = await handleGitlab(String(payload["_token"] ?? ""), payload);
          break;
        case "service.jira":
          result = await handleJira(
            String(payload["_email"] ?? ""),
            String(payload["_token"] ?? ""),
            payload,
          );
          break;
        case "service.confluence":
          result = await handleConfluence(
            String(payload["_email"] ?? ""),
            String(payload["_token"] ?? ""),
            payload,
          );
          break;
        case "service.salesforce":
          result = await handleSalesforce(String(payload["_token"] ?? ""), payload);
          break;

        // ── Health ─────────────────────────────────────────────────────────────
        case "health.ping":
          result = { status: "ready", version: "0.1.0", runtime: "local-runtime" };
          break;

        default:
          return { jsonrpc: "2.0", id: 1, error: { code: -32601, message: `Unsupported message type: ${String(message.type ?? "")}` } };
      }
      return { jsonrpc: "2.0", id: 1, result };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { jsonrpc: "2.0", id: 1, error: { code: -32000, message: msg } };
    }
  }
}
