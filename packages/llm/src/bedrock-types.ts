/**
 * AWS Bedrock Converse API types — including streaming and extended thinking.
 *
 * Ported from the chrome extension (src/shared/bedrock-types.ts). The VS Code
 * extension splits the long-lived AWS credentials (BedrockCredentials, stored in
 * SecretStorage) from the per-call model id, which travels with the session's
 * `model` field.
 */

/** AWS credentials + region, stored as a JSON blob in VS Code SecretStorage. */
export interface BedrockCredentials {
  region: string;
  /** An access key pair, which signs each request. */
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  /** A Bedrock API key (a bearer token). Used for the models in place of the pair when both are set,
   *  as in AWS's own SDKs. */
  apiKey?: string;
}

/** Whether these credentials can reach the models: a region, and a key of either kind. */
export function hasBedrockAccess(credentials: Partial<BedrockCredentials> | undefined): credentials is BedrockCredentials {
  return !!credentials?.region && (!!credentials.apiKey || (!!credentials.accessKeyId && !!credentials.secretAccessKey));
}

export interface BedrockMessage {
  role: "user" | "assistant";
  content: BedrockContentBlock[];
}

export type BedrockImageFormat = "png" | "jpeg" | "gif" | "webp";

export interface BedrockImageBlock {
  image: {
    format: BedrockImageFormat;
    source: { bytes: string };
  };
}

export interface BedrockAudioBlock {
  audio: { format: string; source: { bytes: string } };
}

export interface BedrockVideoBlock {
  video: { format: string; source: { bytes: string } };
}

export type BedrockToolResultContentBlock =
  | { text: string }
  | BedrockImageBlock;

/**
 * A Bedrock Converse `cachePoint` content block. Insert one after a stable prefix
 * (system text, tool list, or conversation history) to mark that prefix as
 * cache-eligible. Bedrock reads the cache point from the position it is inserted
 * and caches everything before it in that array.
 */
export interface BedrockCachePoint {
  /** `ttl: "1h"` (Bedrock, January 2026) on the Claude models that accept it; absent = 5 minutes. */
  cachePoint: { type: "default"; ttl?: "1h" };
}

export type BedrockContentBlock =
  | { text: string }
  | BedrockImageBlock
  | BedrockAudioBlock
  | BedrockVideoBlock
  | BedrockCachePoint
  | { reasoningContent: { reasoningText: { text: string; signature?: string } } }
  /** Converse's shape for a safety-encrypted thinking block. Opaque, but replayed verbatim —
   *  an assistant turn that made tool calls must still lead with its reasoning. */
  | { reasoningContent: { redactedContent: string } }
  | { toolUse: { toolUseId: string; name: string; input: unknown } }
  | { toolResult: { toolUseId: string; content: BedrockToolResultContentBlock[] } };

export interface BedrockConverseRequest {
  modelId: string;
  messages: BedrockMessage[];
  system?: Array<{ text: string } | BedrockCachePoint>;
  inferenceConfig?: {
    maxTokens?: number;
    temperature?: number;
    topP?: number;
    stopSequences?: string[];
  };
  /**
   * Model-specific request fields Bedrock passes through to the underlying model largely
   * verbatim. Anthropic extended thinking lives here — NOT under `performanceConfig` (that
   * field exists on the real Converse API but only for `{ latency: "standard"|"optimized" }`;
   * it has no `thinking` member, and a prior version of this type invented one). Bedrock
   * forwards `additionalModelRequestFields` close to Anthropic's native Messages API shape,
   * so the key is `budget_tokens` (snake_case), not `budgetTokens`.
   *
   * `adaptive` is the on-mode for Claude 4.6 and later — those models reject `budget_tokens` with
   * a 400, and the pre-4.6 models reject `adaptive`, so the variant is chosen per model rather
   * than per preference (see planThinking in agent-session).
   */
  additionalModelRequestFields?: {
    thinking?: BedrockThinkingConfig;
    /** Messages-API `output_config` forwarded verbatim, exactly like `thinking` above — the
     *  effort rung (Opus 4.5+/4.6+ vocabulary). Without this, Converse-path Claude always ran
     *  at the server default while the Mantle path honored the user's effort setting. */
    output_config?: { effort: string };
    /** Amazon Nova 2. Absent leaves its extended thinking off. */
    reasoningConfig?: { type: "enabled"; maxReasoningEffort: string };
    /** GLM 5 and GPT-OSS. */
    reasoning_effort?: string;
    /** OpenAI's GPT models. Without `summary` the reply's reasoning is empty. */
    reasoning?: { effort?: string; summary?: "auto" };
  };
  /** The processing tier. Absent runs at the standard one. */
  serviceTier?: { type: "flex" | "priority" };
  toolConfig?: {
    // A cachePoint may appear as its own entry after the stable tool list to mark
    // the tool schema block as cache-eligible.
    tools: Array<BedrockToolDef | BedrockCachePoint>;
    toolChoice?: { auto: Record<string, never> };
  };
}

export interface BedrockToolDef {
  toolSpec: {
    name: string;
    description: string;
    inputSchema: {
      json: Record<string, unknown>;
    };
  };
}

export interface BedrockUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
}

export interface BedrockConverseResponse {
  output: {
    message: BedrockMessage;
  };
  stopReason: "end_turn" | "tool_use" | "max_tokens" | "stop_sequence";
  usage: BedrockUsage;
  metrics?: {
    latencyMs: number;
  };
}

/**
 * One decoded frame from the Bedrock ConverseStream event stream. `eventType`
 * comes from the frame's `:event-type` (or `:exception-type`) header; `data` is
 * the JSON payload (e.g. contentBlockStart, contentBlockDelta, messageStop).
 */
export interface BedrockConverseStreamEvent {
  eventType: string;
  data: Record<string, unknown>;
}

/**
 * The `thinking` object exactly as Anthropic's native API expects it — Converse forwards
 * `additionalModelRequestFields` straight through to the model, so this is the Messages-API shape
 * (snake_case `budget_tokens`), not a Converse-shaped one.
 *
 * Which variant a model accepts is not a caller preference — it's a hard per-model constraint
 * (adaptive-era models 400 on `budget_tokens`, budget-era models 400 on `adaptive`). The caller
 * resolves it via `planThinking`; this type just carries the decision.
 */
export type BedrockThinkingConfig =
  | { type: "adaptive"; display?: "summarized" }
  | { type: "enabled"; budget_tokens: number }
  | { type: "disabled" }
  /** Sonnet 5.5's off switch. Carries no other field. */
  | { type: "between_tools" };
