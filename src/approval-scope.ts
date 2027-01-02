/**
 * What an approval answer is allowed to cover.
 *
 * "Allow All" used to flip one session-wide flag. It never reset, so a click on an edit diff in
 * the first turn silently pre-approved destructive commands, code execution and external service
 * mutations for the rest of the conversation. A grant is now keyed by what was actually approved:
 * its category (file edits, commands, service mutations, sequences) and its tier, and it lasts
 * until the current turn ends. Approving all *edits* this turn says nothing about `git push`.
 *
 * A command is keyed by its family when the runtime names one ("git pushes", "installs with npm"),
 * so one answer covers the similar calls that follow and nothing else. Without a family an
 * unrecognized command is pinned to that executable, because its tier is only a guess.
 *
 * An irreversible command (`once`) is never covered by an earlier answer and never becomes one.
 */

import { inlineCodeSnippet, normalizeCommandName, type CommandFamily, type CommandLevel } from "@blacksite/local-runtime";

/** `scope`: a write outside a delegated lane's work contract (src/orchestration). */
export type ApprovalCategory = "edit" | "command" | "service" | "sequence" | "mcp" | "database" | "scope";

/** Runtime-backed file operations. They reach the gate through the same confirmation protocol as
 *  shell commands, but approving them is approving an edit, so they share the edit grants. */
const RUNTIME_FILE_TOOLS = new Set(["file_write", "file_delete", "file_copy", "file_mkdir", "file_move"]);

export function approvalCategory(toolName: string, runtimeType: string): ApprovalCategory {
  if (runtimeType.startsWith("editor.") || runtimeType.startsWith("lsp.")) return "edit";
  if (runtimeType.startsWith("service.")) return "service";
  if (runtimeType.startsWith("sequence.")) return "sequence";
  if (runtimeType.startsWith("mcp.")) return "mcp";
  if (runtimeType.startsWith("database.")) return "database";
  if (RUNTIME_FILE_TOOLS.has(toolName)) return "edit";
  return "command";
}

export interface ApprovalScope {
  category: ApprovalCategory;
  tier: string;
  /** Set for an unrecognized executable: the normalized binary name the grant is pinned to. */
  unrecognizedBinary?: string;
  /** Set for inline code (`python -c "…"`): the interpreter the grant is pinned to. A grant for
   *  ordinary commands never covers a snippet, whose code is only visible in its own prompt. */
  inlineCodeBinary?: string;
  /** Set for an MCP call: `<server id>/<tool or operation>`. MCP calls used to share the
   *  `command:network` grant with git push, npm install and curl, so "Allow all this turn" on one
   *  read-only MCP tool also approved every network command and every tool on every server.
   *  A grant now covers repeat calls of the same tool on the same server only. */
  mcpTarget?: string;
  /** Set for a command the runtime sorted into a family: the family the grant is pinned to. */
  family?: string;
  /** The answer applies to this call only, whatever button was pressed. */
  once?: boolean;
}

/** What the runtime said about the command, beyond its tier. */
export interface CommandScopeDetail {
  level?: CommandLevel;
  family?: CommandFamily;
}

export function approvalGrantKey(scope: ApprovalScope): string {
  if (scope.family) return `${scope.category}:${scope.family}`;
  const base = `${scope.category}:${scope.tier || "unknown"}`;
  if (scope.mcpTarget) return `${base}:${scope.mcpTarget}`;
  if (scope.inlineCodeBinary) return `${base}:inline:${scope.inlineCodeBinary}`;
  return scope.unrecognizedBinary ? `${base}:unrecognized:${scope.unrecognizedBinary}` : base;
}

/** The grant key for an approval raised by a command-style tool call. */
export function commandApprovalScope(
  toolName: string,
  runtimeType: string,
  tier: string,
  payload: Record<string, unknown>,
  unrecognizedCommand: boolean | undefined,
  detail: CommandScopeDetail = {},
): ApprovalScope {
  const category = approvalCategory(toolName, runtimeType);
  if (category === "mcp") {
    const server = payload["server"] && typeof payload["server"] === "object" ? payload["server"] as { id?: unknown; url?: unknown } : {};
    const serverKey = String(server.id ?? server.url ?? payload["serverId"] ?? "unknown");
    const operation = runtimeType === "mcp.call_tool" ? String(payload["toolName"] ?? "") : runtimeType;
    return { category, tier, mcpTarget: `${serverKey}/${operation}` };
  }
  if (detail.level === "irreversible") return { category, tier, once: true };
  if (detail.family) return { category, tier, family: detail.family.id };
  const command = String(payload["command"] ?? "");
  const args = Array.isArray(payload["args"]) ? payload["args"].map((arg) => String(arg)) : [];
  if (inlineCodeSnippet(command, args) !== undefined) return { category, tier, inlineCodeBinary: normalizeCommandName(command) };
  if (!unrecognizedCommand) return { category, tier };
  return { category, tier, unrecognizedBinary: executableIdentity(String(payload["command"] ?? "")) };
}

/**
 * The identity an unrecognized-command grant is pinned to. A path-style command keeps its whole
 * normalized path — `./build.sh` and `vendor/build.sh` are different programs — while a bare name
 * uses the same normalization as the command allowlists. An empty command gets a key that can
 * never match another call.
 */
function executableIdentity(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) return `unnamed-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  if (/[\\/]/.test(trimmed)) return trimmed.replace(/\\/g, "/").toLowerCase();
  return normalizeCommandName(trimmed);
}

/** "Allow All" answers granted during one turn. Cleared when the next turn starts. */
export class TurnApprovalGrants {
  private readonly _keys = new Set<string>();

  has(scope: ApprovalScope): boolean {
    return !scope.once && this._keys.has(approvalGrantKey(scope));
  }

  grant(scope: ApprovalScope): void {
    if (!scope.once) this._keys.add(approvalGrantKey(scope));
  }

  clear(): void {
    this._keys.clear();
  }

  get size(): number {
    return this._keys.size;
  }
}
