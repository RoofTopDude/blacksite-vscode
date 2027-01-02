import type { AgentEvent } from "./agent-session.js";
import { LOG_FORMAT } from "./log-condenser.js";
import { redactSecretsInText as redactPromptPreview, sanitizeForLogging } from "./shared/redaction.js";

export interface TurnLogMetadata {
  inputChars: number;
  promptPreview: string;
  mentionCount?: number;
  contextLabel?: string;
}

export interface StructuredLogContext {
  ts: string;
  sessionId?: string;
  provider?: string;
  model?: string;
  workspaceRoot?: string;
  turnId?: string;
  turnCount?: number;
}

export interface StructuredLogEntry {
  ts: string;
  /** `script` is code a model wrote to call tools with; `environment` says what changed about the setup. */
  kind: "session_start" | "environment" | "turn_start" | "turn_end" | "event" | "script";
  sessionId?: string;
  provider?: string;
  model?: string;
  workspaceRoot?: string;
  turnId?: string;
  turnCount?: number;
  lane?: string;
  eventType?: AgentEvent["type"];
  ok?: boolean;
  elapsedMs?: number;
  error?: string;
  data?: unknown;
}


export function buildPromptPreview(text: string, limit = 160): string {
  const collapsed = redactPromptPreview(text).replace(/\s+/g, " ").trim();
  if (!collapsed) return "(empty)";
  if (collapsed.length <= limit) return collapsed;
  return `${collapsed.slice(0, Math.max(0, limit)).trimEnd()}...`;
}

export function createSessionStartEntry(
  ctx: StructuredLogContext,
  environment: Record<string, unknown> = {},
): StructuredLogEntry {
  return {
    ts: ctx.ts,
    kind: "session_start",
    sessionId: ctx.sessionId,
    provider: ctx.provider,
    model: ctx.model,
    workspaceRoot: ctx.workspaceRoot,
    data: { format: LOG_FORMAT, ...environment },
  };
}

export function createTurnStartEntry(
  ctx: StructuredLogContext,
  meta: TurnLogMetadata,
): StructuredLogEntry {
  return {
    ts: ctx.ts,
    kind: "turn_start",
    sessionId: ctx.sessionId,
    provider: ctx.provider,
    model: ctx.model,
    workspaceRoot: ctx.workspaceRoot,
    turnId: ctx.turnId,
    turnCount: ctx.turnCount,
    data: {
      inputChars: meta.inputChars,
      promptPreview: buildPromptPreview(meta.promptPreview),
      mentionCount: meta.mentionCount ?? 0,
      contextLabel: meta.contextLabel,
    },
  };
}

export function createTurnEndEntry(
  ctx: StructuredLogContext,
  ok: boolean,
  elapsedMs: number,
  error?: string,
): StructuredLogEntry {
  return {
    ts: ctx.ts,
    kind: "turn_end",
    sessionId: ctx.sessionId,
    provider: ctx.provider,
    model: ctx.model,
    workspaceRoot: ctx.workspaceRoot,
    turnId: ctx.turnId,
    turnCount: ctx.turnCount,
    ok,
    elapsedMs,
    error: error ? buildPromptPreview(error, 200) : undefined,
  };
}

export function createStructuredEventEntry(
  ctx: StructuredLogContext,
  event: AgentEvent,
  lane?: string,
): StructuredLogEntry {
  const privateLspResult = event.type === "tool_call_result" && event.toolName.startsWith("code_");
  return {
    ts: ctx.ts,
    kind: "event",
    sessionId: ctx.sessionId,
    provider: ctx.provider,
    model: ctx.model,
    workspaceRoot: privateLspResult ? undefined : ctx.workspaceRoot,
    turnId: ctx.turnId,
    turnCount: ctx.turnCount,
    lane,
    eventType: event.type,
    data: sanitizeEvent(event),
  };
}

function sanitizeEvent(event: AgentEvent): unknown {
  switch (event.type) {
    case "tool_call_start":
      return {
        type: event.type,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        inputPreview: buildPromptPreview(event.inputPreview, 200),
        input: sanitizeUnknown(event.input, {
          maxDepth: 4,
          maxStringChars: 300,
          maxArrayItems: 10,
          maxObjectKeys: 24,
        }),
      };

    case "tool_call_result":
      if (event.toolName.startsWith("code_")) {
        return {
          type: event.type,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          ok: event.ok,
          summary: event.ok ? "Code-intelligence operation completed." : "Code-intelligence operation failed.",
          elapsedMs: event.elapsedMs,
          lsp: lspExecutionTelemetry(event.toolName, event.result),
        };
      }
      return {
        type: event.type,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        ok: event.ok,
        summary: buildPromptPreview(event.summary, 200),
        elapsedMs: event.elapsedMs,
        result: sanitizeUnknown(event.result, {
          maxDepth: 4,
          maxStringChars: 400,
          maxArrayItems: 10,
          maxObjectKeys: 24,
        }),
      };

    // Counts, ids, tool names and paths only — no file contents or model text — but nested deeper
    // than the generic limit, which would cut every per-class figure off. Its keys are fixed by
    // ContextReport and none holds a secret, while the default key filter would blank every
    // `*Tokens` figure and the `session` totals. String values are still redacted, since a path
    // can name a home directory.
    // Same reason: every field is a count, a price or a model name.
    case "usage_update":
    case "context_report":
      return sanitizeUnknown(event, {
        maxDepth: 8,
        maxStringChars: 300,
        maxArrayItems: 20,
        maxObjectKeys: 24,
        sensitiveKeyPattern: /(?!)/,
      });

    default:
      return sanitizeUnknown(event, {
        maxDepth: 4,
        maxStringChars: 300,
        maxArrayItems: 12,
        maxObjectKeys: 24,
      });
  }
}

function lspExecutionTelemetry(toolName: string, value: unknown): Record<string, unknown> {
  const result = objectRecord(value);
  const diagnostics = objectRecord(result?.["diagnostics"] ?? (toolName === "code_diagnostics" ? result : undefined));
  const coverage = objectRecord(diagnostics?.["coverage"]);
  const mutation = objectRecord(result?.["mutation"]);
  const arrays = ["locations", "symbols", "results", "actions", "hints", "problems"];
  const resultArray = arrays.map((key) => result?.[key]).find(Array.isArray);
  const resourceOperations = Array.isArray(mutation?.["resourceOperations"])
    ? mutation["resourceOperations"].length
    : undefined;
  return {
    operation: toolName,
    providerStatus: stringOrUndefined(result?.["providerStatus"]),
    durationMs: numberOrUndefined(result?.["durationMs"]),
    attempts: numberOrUndefined(result?.["attempts"]),
    warmedUp: booleanOrUndefined(result?.["warmedUp"]),
    resultCount: Array.isArray(resultArray) ? resultArray.length : numberOrUndefined(result?.["totalFound"]),
    truncated: booleanOrUndefined(result?.["truncated"]),
    diagnosticStatus: stringOrUndefined(diagnostics?.["status"]),
    diagnosticScope: stringOrUndefined(diagnostics?.["scope"]),
    diagnosticUris: numberOrUndefined(coverage?.["diagnosticUris"]),
    requestedFiles: numberOrUndefined(coverage?.["requestedFiles"]),
    activatedFiles: numberOrUndefined(coverage?.["activatedFiles"]),
    coverageCapped: booleanOrUndefined(coverage?.["capped"]),
    mutationStatus: stringOrUndefined(mutation?.["status"]),
    textEdits: numberOrUndefined(mutation?.["textEdits"]),
    resourceOperations,
    saved: booleanOrUndefined(mutation?.["saved"]),
  };
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanOrUndefined(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function sanitizeUnknown(
  value: unknown,
  options: Parameters<typeof sanitizeForLogging>[1],
): unknown {
  return redactSanitizedStrings(sanitizeForLogging(value, options));
}

function redactSanitizedStrings(value: unknown): unknown {
  if (typeof value === "string") return redactPromptPreview(value);
  if (Array.isArray(value)) return value.map((entry) => redactSanitizedStrings(entry));
  if (!value || typeof value !== "object") return value;

  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    output[key] = redactSanitizedStrings(entry);
  }
  return output;
}
