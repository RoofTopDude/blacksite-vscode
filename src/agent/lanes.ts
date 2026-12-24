/* Delegated lanes: what the agent asked for, the plan step a lane is linked to, and running one. */
import type { ToolUseBlock } from "@blacksite-agent/llm";
import type {
  AgentEvent, SubagentFailureKind, SubagentFollowUpInput, SubagentProviderMessage, SubagentSpawnFailureResult,
  SubagentSpawnInput, SubagentSpawnToolResult,
} from "./contracts.js";
import type { ReceiptSummary } from "../orchestration/work-receipt.js";
import { resolveToolDispatch } from "../tools/definitions.js";
import type { ToolCall, ToolHost } from "./tool-host.js";

type LaneResult = { ok: false; error: string; failureKind?: SubagentFailureKind } | SubagentSpawnToolResult;
const NO_RESULT = "Delegated lane did not return a result.";

/** Runs a lane for `subagent_spawn`, opening and closing the plan step it is linked to. */
export async function* spawnLane(host: ToolHost, { tc, payload }: Pick<ToolCall, "tc" | "payload">): AsyncGenerator<AgentEvent, unknown> {
  const provider = host.opts.subagentProvider;
  if (!provider) return { ok: false, error: "Subagents are not available in this context." };
  const input = normalizeSubagentSpawnInput(payload);
  const start = await startLinkedStep(host, input);
  if (!start.canStart) return { ok: false, error: `Linked plan step is not ready to delegate: ${start.error ?? "execution is not approved."}` };
  let result: LaneResult = { ok: false, error: NO_RESULT };
  try {
    result = (yield* relay(host, provider.spawn({
      parentSessionId: host.sessionId, requestMode: host.requestMode, parentToolCallId: tc.id, input, signal: host.signal,
    }))) ?? result;
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) };
  } finally {
    await endLinkedStep(host, input, result);
  }
  return result;
}

/** Reopens a finished lane for `subagent_followup`. No plan step is touched: the spawn that began
 *  the lane already opened and closed the one it was linked to. */
export async function* followUpLane(host: ToolHost, { tc, payload }: ToolCall): AsyncGenerator<AgentEvent, unknown> {
  const provider = host.opts.subagentProvider;
  if (!provider?.followUp) return { ok: false, error: "Subagent follow-up is not available in this context." };
  const input = normalizeSubagentFollowUpInput(payload);
  try {
    const result = yield* relay(host, provider.followUp({
      parentSessionId: host.sessionId, requestMode: host.requestMode, parentToolCallId: tc.id, input, signal: host.signal,
    }));
    return result ?? ({
      ok: false,
      subRequestId: input.subRequestId,
      error: NO_RESULT,
      failureKind: "error",
      budget: { complexity: "standard", idleTimeoutSeconds: 0, maxRuntimeSeconds: 0, maxToolRounds: 0 },
      toolRounds: 0,
      elapsedMs: 0,
      stopReason: "",
      partialAnswer: "",
      executionTrace: [],
      executionTraceTruncated: false,
      filesTouched: [],
      nextStep: "The lane produced no result. Spawn a fresh lane with the context you already have.",
    } satisfies SubagentSpawnFailureResult);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Passes a lane's events on to the session and the user, and hands back its last word. */
async function* relay(host: ToolHost, events: AsyncGenerator<SubagentProviderMessage>): AsyncGenerator<AgentEvent, (SubagentProviderMessage & { type: "subagent_tool_result" })["result"] | undefined> {
  const inputs = new Map<string, Record<string, unknown>>();
  let result: (SubagentProviderMessage & { type: "subagent_tool_result" })["result"] | undefined;
  for await (const event of events) {
    if (event.type === "subagent_tool_result") { result = event.result; continue; }
    if (event.type === "subagent_lane_event") host.relayLaneEvent(event.event, inputs);
    yield event;
  }
  return result;
}

/**
 * When a subagent_spawn call links to a plan step (planId/phaseId/stepId all set), mark that
 * step in_progress the moment the lane actually starts — the observable, unambiguous fact of
 * "this step's work has been delegated," recorded automatically so the orchestrating agent
 * doesn't have to remember a separate plan_update call just to say a lane is running. A linked
 * lane must honor the plan's execution gate: if the status update is explicitly rejected (for
 * example because execution is still awaiting approval), the lane must not start and thereby
 * bypass the guard. Transport/storage failures remain best-effort so a bookkeeping outage never
 * blocks valid delegated work.
 */
async function startLinkedStep(host: ToolHost, input: SubagentSpawnInput): Promise<{ canStart: boolean; error?: string }> {
  if (!host.opts.planningProvider || !input.planId || !input.phaseId || !input.stepId) return { canStart: true };
  try {
    const result = await host.opts.planningProvider.dispatch("update", {
      planId: input.planId,
      phaseId: input.phaseId,
      stepId: input.stepId,
      stepStatus: "in_progress",
      stepNote: `Delegated to a subagent lane${input.label ? ` ("${input.label}")` : ""}.`,
    }, { sessionId: host.sessionId, requestId: undefined });
    if (result.ok === false) {
      return { canStart: false, error: typeof result.error === "string" ? result.error : "The linked plan step could not be started." };
    }
  } catch {
    // Best-effort bookkeeping only: an unavailable store is not execution approval denial.
  }
  return { canStart: true };
}

/**
 * Counterpart to startLinkedStep, called once the lane finishes. A timeout or
 * cancellation is an execution interruption, not evidence that the underlying work is
 * blocked, so those return the step to pending for a clean retry. Other lane failures mark
 * it blocked. A successful lane only gets a note with its answer — actually marking the step
 * completed is left to the orchestrating agent once it reviews the answer against acceptance
 * criteria (the same discipline plan_update asks for around maxIterations steps).
 */
async function endLinkedStep(host: ToolHost, input: SubagentSpawnInput, finalResult: LaneResult): Promise<void> {
  if (!host.opts.planningProvider || !input.planId || !input.phaseId || !input.stepId) return;
  try {
    if (finalResult.ok === true) {
      await host.opts.planningProvider.dispatch("update", {
        planId: input.planId,
        phaseId: input.phaseId,
        stepId: input.stepId,
        stepNote: `Subagent lane finished: ${String(finalResult.answer ?? "").slice(0, 400)}${receiptNote(finalResult)}`,
      }, { sessionId: host.sessionId, requestId: undefined });
    } else {
      const interrupted = finalResult.failureKind === "timeout" || finalResult.failureKind === "cancelled";
      await host.opts.planningProvider.dispatch("update", {
        planId: input.planId,
        phaseId: input.phaseId,
        stepId: input.stepId,
        stepStatus: interrupted ? "pending" : "blocked",
        stepNote: `${interrupted ? "Subagent lane interrupted" : "Subagent lane failed"}: ${String(finalResult.error ?? "unknown error").slice(0, 400)}${receiptNote(finalResult)}`,
      }, { sessionId: host.sessionId, requestId: undefined });
    }
  } catch { /* best-effort bookkeeping only */ }
}
/** The receipt line a linked plan step's note carries, so the step shows evidence, not just the answer. */
export function receiptNote(result: unknown): string {
  const receipt = result && typeof result === "object" ? (result as { receipt?: ReceiptSummary }).receipt : undefined;
  if (!receipt) return "";
  const label = receipt.status === "verified" ? "verified" : receipt.status === "succeeded_unverified" ? "not verified" : receipt.status.replace(/_/g, " ");
  return ` [receipt ${receipt.id}: ${label}]`;
}

export function normalizeSubagentSpawnInput(payload: Record<string, unknown>): SubagentSpawnInput {
  const complexity = String(payload["complexity"] ?? "").trim().toLowerCase();
  const profileId = payload["profileId"] != null ? String(payload["profileId"]).trim() : undefined;
  const planId = payload["planId"] != null ? String(payload["planId"]).trim() : "";
  const phaseId = payload["phaseId"] != null ? String(payload["phaseId"]).trim() : "";
  const stepId = payload["stepId"] != null ? String(payload["stepId"]).trim() : "";
  return {
    task: String(payload["task"] ?? ""),
    context: payload["context"] != null ? String(payload["context"]) : undefined,
    complexity: complexity === "standard" || complexity === "complex" || complexity === "deep"
      ? complexity
      : "auto",
    label: payload["label"] != null ? String(payload["label"]) : undefined,
    parallel: payload["parallel"] === true || payload["parallel"] === "true",
    profileId: profileId || undefined,
    // Only meaningful as a complete triple — a partial link (e.g. planId with no stepId)
    // can't identify a step, so it's dropped rather than silently syncing the wrong thing.
    planId: planId && phaseId && stepId ? planId : undefined,
    phaseId: planId && phaseId && stepId ? phaseId : undefined,
    stepId: planId && phaseId && stepId ? stepId : undefined,
    ...(payload["contract"] !== undefined && payload["contract"] !== null ? { contract: payload["contract"] } : {}),
  };
}

export function normalizeSubagentFollowUpInput(payload: Record<string, unknown>): SubagentFollowUpInput {
  const complexity = String(payload["complexity"] ?? "").trim().toLowerCase();
  return {
    subRequestId: String(payload["subRequestId"] ?? "").trim(),
    message: String(payload["message"] ?? ""),
    complexity: complexity === "standard" || complexity === "complex" || complexity === "deep"
      ? complexity
      : "auto",
  };
}

export function isParallelSubagent(tc: ToolUseBlock): boolean {
  const dispatch = resolveToolDispatch(tc.name, tc.input);
  if (dispatch.runtimeType !== "subagent.spawn") return false;
  const input = normalizeSubagentSpawnInput(dispatch.payload);
  return input.parallel === true;
}

/**
 * Interleave several lanes into one stream, ending as soon as any lane throws.
 *
 * Ending early is the whole point on a failure — but the lanes that did *not* fail have to be
 * closed on the way out, and closing them is easy to forget because abandoning an async
 * generator looks like it stops it. It does not: a lane left open keeps running its subagent,
 * which keeps calling tools (edits, shell commands) and keeps spending tokens against a turn
 * that has already reported failure. Same story when the consumer walks away early.
 */
export async function* mergeAsyncGenerators<T>(generators: AsyncGenerator<T>[]): AsyncGenerator<T> {
  const queue: T[] = [];
  let resolveNext: (() => void) | null = null;
  let activeCount = generators.length;
  let errorOccurred: unknown = null;

  const startGenerator = async (gen: AsyncGenerator<T>) => {
    try {
      for await (const val of gen) {
        queue.push(val);
        if (resolveNext) {
          resolveNext();
          resolveNext = null;
        }
      }
    } catch (err) {
      errorOccurred = err;
      if (resolveNext) {
        resolveNext();
        resolveNext = null;
      }
    } finally {
      activeCount--;
      if (resolveNext) {
        resolveNext();
        resolveNext = null;
      }
    }
  };

  // Deliberately not awaited: each generator's own try/catch/finally funnels
  // completion and errors into activeCount/errorOccurred/queue for the loop below.
  generators.forEach((gen) => void startGenerator(gen));

  try {
    while (activeCount > 0 || queue.length > 0) {
      if (errorOccurred) {
        throw errorOccurred;
      }
      if (queue.length > 0) {
        yield queue.shift()!;
      } else {
        await new Promise<void>((resolve) => {
          resolveNext = resolve;
        });
      }
    }
    if (errorOccurred) {
      throw errorOccurred;
    }
  } finally {
    // Runs on every exit: the throw above, the consumer abandoning us, and the ordinary
    // drained-everything case (where each return() is a no-op on an already-finished lane).
    //
    // Not awaited, deliberately. return() unwinds a lane at its next suspension point, which
    // is what stops the work; awaiting it would mean a lane blocked in a provider call that
    // ignores the abort signal could hold up reporting the failure indefinitely. Losing a few
    // milliseconds of overlap is the right trade against a wedged turn.
    for (const gen of generators) {
      void Promise.resolve(gen.return(undefined as never)).catch(() => undefined);
    }
  }
}
