/* Reading and reporting what a tool returned. */
import { suggestToolName } from "../tools/definitions.js";

export function isConfirmationRequired(result: unknown): boolean {
  return result !== null && typeof result === "object" && "requiresConfirmation" in result
    && (result as Record<string, unknown>)["requiresConfirmation"] === true;
}

/**
 * Extract the tool result from a runtime JSON-RPC response, converting the *error* shape
 * (which carries no `result`) into a clean `{ ok: false, error }` the model can act on —
 * rather than letting `undefined` propagate into JSON.stringify and crash the turn. A
 * JSON-RPC "method not found" (-32601) means the model called a tool this session doesn't
 * expose (typically a hallucinated name), so it gets a targeted, self-correcting message.
 */
export function runtimeResultOrError(resp: unknown, toolName: string, advertisedNames?: () => string[]): unknown {
  const r = resp as { result?: unknown; error?: { code?: number; message?: string } } | null;
  if (r && r.result !== undefined) return r.result;
  if (r && r.error) {
    if (r.error.code === -32601) {
      // Suggest only from the tools this session actually advertises — recommending a
      // disabled/unavailable tool would send the model straight into a second rejection.
      const suggestion = suggestToolName(toolName, advertisedNames?.());
      return {
        ok: false,
        error: `Unknown tool "${toolName}" — it is not available in this session.`
          + (suggestion ? ` Did you mean "${suggestion}"?` : "")
          + " Re-check the tool list and call one of the advertised tools by its exact name.",
      };
    }
    return { ok: false, error: r.error.message ?? "Tool runtime error." };
  }
  return { ok: false, error: "Tool returned no result." };
}

export function isOk(result: unknown): boolean {
  return typeof result === "object" && result !== null
    && (result as Record<string, unknown>)["ok"] === true;
}

export function summarizeResult(result: unknown): string {
  if (typeof result !== "object" || result === null) return "Done";
  const r = result as Record<string, unknown>;
  if (typeof r["progress"] === "string") return r["progress"] as string;
  if (typeof r["planId"] === "string") return `plan ${r["planId"] as string}`;
  if (typeof r["todoId"] === "string") return `task items ${r["todoId"] as string}`;
  if (typeof r["content"]  === "string") return `${(r["content"] as string).slice(0, 80)}…`;
  if (typeof r["path"]     === "string") return r["path"] as string;
  if (typeof r["exitCode"] === "number") return `exit ${r["exitCode"] as number}`;
  // A shell_run/process spawn failure (ENOENT, EACCES, …) resolves exitCode to null rather
  // than a number — see runShellCommand's "error" listener in packages/local-runtime/src/shell.ts.
  // Without this branch that falls through to the generic "OK" below, indistinguishable from a
  // command that actually ran and succeeded. A timeout kill also yields exitCode: null, but is
  // already self-describing via timedOut, so it's excluded here rather than double-reported.
  if (r["exitCode"] === null && r["timedOut"] !== true && typeof r["stderr"] === "string") {
    const stderr = (r["stderr"] as string).trim();
    return stderr ? `spawn failed: ${stderr.slice(0, 80)}` : "spawn failed";
  }
  if (typeof r["planCount"] === "number") return `${r["planCount"] as number} plan(s)`;
  if (typeof r["runCount"] === "number") return `${r["runCount"] as number} task run(s)`;
  if (Array.isArray(r["results"])) return `${(r["results"] as unknown[]).length} result(s)`;
  if (Array.isArray(r["entries"])) return `${(r["entries"] as unknown[]).length} entries`;
  if (Array.isArray(r["commits"])) return `${(r["commits"] as unknown[]).length} commit(s)`;
  return "OK";
}
