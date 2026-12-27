/*
  The Bedrock Converse route: AWS's own message format over its binary event stream.
*/
import { streamBedrockConverse, type ConverseOptions } from "../bedrock-client.js";
import type { BedrockConverseStreamEvent } from "../bedrock-types.js";
import { dropReasoning, normalizeForProvider } from "../history.js";
import { BEDROCK_MEDIA } from "../media.js";
import { bedrockReasoningIsUnbounded, bedrockSupportsCacheTtl1h, resolvePriorityTier, takesBedrockSampling } from "../model-limits.js";
import { HttpError, ProviderStreamError } from "../provider-retry.js";
import { normalizeSamplingValue } from "../sampling-parameters.js";
import { parseClaudeVersion } from "../thinking-modes.js";
import { toBedrockThinking } from "../thinking-plan.js";
import type { ModelStopReason, ProviderTurnStreamEvent } from "../types.js";
import {
  appendBedrockWorkspaceContextTail,
  bedrockReasoningFields,
  bedrockStreamFrameError,
  isBedrockCacheValidationError,
  normalizeBedrockStopReason,
  REDACTED_REASONING,
  toBedrockMessages,
  toBedrockTools,
  withBedrockRollingCacheBreakpoint,
  withBedrockToolsCacheBreakpoint,
} from "../wire/bedrock.js";
import { makeAbortError, resolveCredential, type ModelRequest, type TransportContext } from "../transport/request.js";
import { forgetRefusedReasoning } from "./anthropic.js";

export async function* streamBedrockConverseTurn(ctx: TransportContext, req: ModelRequest): AsyncGenerator<ProviderTurnStreamEvent> {
  const credentials = await resolveCredential(ctx.config.bedrock);
  if (!credentials) throw new Error("Bedrock provider selected but AWS credentials are not configured.");

  const plan = req.thinking;
  const thinking = toBedrockThinking(plan.thinking);

  // Inject the live workspace block at the message tail, kept out of the systemPrompt field
  // so the Bedrock system/tools cache breakpoints stay stable. Critically, the block is
  // appended AFTER the rolling cache breakpoint (see appendBedrockWorkspaceContextTail).
  const wireMessages = () => toBedrockMessages(dropReasoning(normalizeForProvider(req.messages, BEDROCK_MEDIA), ctx.latches.refusedReasoning));
  let baseBedrockMessages = wireMessages();
  const isClaude = parseClaudeVersion(req.model) !== null;
  // The session's cache TTL used to stop at the Anthropic and Mantle paths: Converse sent bare
  // cache points, so a "1h" session (the default) quietly ran on 5-minute entries and paid to
  // rewrite the cache after any pause. Sent only where AWS lists support, and withdrawn for the
  // session on its own if Bedrock still rejects it, before caching as a whole is given up.
  const wantsHourCache = ctx.config.cacheTtl === "1h" && bedrockSupportsCacheTtl1h(req.model);

  // What the request that finally went through carried. The TTL decides what a cache write costs
  // (2x input for an hour, 1.25x for five minutes), and only this function knows it: the session's
  // setting still says "1h" after a fallback below.
  let sentTtl: "1h" | undefined;
  let serviceTier: "flex" | "priority" | undefined;
  let reasoningFields: ConverseOptions["reasoningFields"];
  const buildConverseOpts = (): ConverseOptions => {
    const useCache = !ctx.latches.bedrockCacheUnsupported;
    sentTtl = useCache && wantsHourCache && !ctx.latches.bedrockCacheTtlUnsupported ? "1h" : undefined;
    serviceTier = ctx.latches.modelsWithoutTier.has(req.model) ? undefined : resolvePriorityTier(ctx.config.serviceTier);
    reasoningFields = ctx.latches.modelsWithoutReasoningSetting.has(req.model) ? undefined : bedrockReasoningFields(req.model, ctx.config.reasoningEffort);
    const unbounded = !!reasoningFields && bedrockReasoningIsUnbounded(req.model, ctx.config.reasoningEffort);
    const samples = !unbounded && takesBedrockSampling(req.model);
    return {
      cacheEnabled: useCache,
      cacheTtl: sentTtl,
      credentials,
      modelId: req.model,
      messages: appendBedrockWorkspaceContextTail(
        useCache ? withBedrockRollingCacheBreakpoint(baseBedrockMessages, { anchorPreviousTurn: isClaude, ttl: sentTtl }) : baseBedrockMessages,
        req.contextTail,
      ),
      systemPrompt: req.system,
      stableContext: req.contextStable || undefined,
      compressedSummary: req.systemSummary || undefined,
      maxTokens: unbounded ? null : plan.maxTokens,
      temperature: samples ? plan.temperature : undefined,
      // Not for Claude, whose newer models refuse a request that names both.
      topP: samples && !isClaude ? normalizeSamplingValue("topP", ctx.config.sampling?.topP) : undefined,
      tools: useCache
        ? withBedrockToolsCacheBreakpoint(toBedrockTools(req.tools.wire), sentTtl)
        : toBedrockTools(req.tools.wire),
      thinking,
      effort: plan.effort,
      reasoningFields,
      serviceTier,
    };
  };

  /**
   * What to leave out after a refusal, as the notice to show, or undefined when nothing here
   * explains it. Each part is remembered for the rest of the session, so it is refused once and the
   * retries below come to an end.
   */
  const recoverFrom = (err: unknown): Extract<ProviderTurnStreamEvent, { type: "notice" }> | undefined => {
    const refused = err instanceof HttpError && err.status === 400 ? err.message : "";
    if (serviceTier && /service[ _-]?tier|\b(?:flex|priority)\b/i.test(refused)) {
      ctx.latches.modelsWithoutTier.add(req.model);
      return { type: "notice", level: "warn", message: `${req.model} is not offered at the "${serviceTier}" tier. This chat runs at the standard tier.` };
    }
    const unread = err instanceof HttpError ? forgetRefusedReasoning(ctx, req, err.status, err.message) : undefined;
    if (unread) {
      baseBedrockMessages = wireMessages();
      return { type: "notice", level: "info", message: unread };
    }
    if (isBedrockCacheValidationError(err) && !ctx.latches.bedrockCacheUnsupported) {
      // Try the 5-minute cache before no cache: the TTL is the newer, narrower feature, and a
      // model that takes cache points at all is far better off keeping them.
      if (sentTtl) {
        ctx.latches.bedrockCacheTtlUnsupported = true;
        return { type: "notice", level: "info", message: "This Bedrock model rejected the 1-hour cache duration. Retrying with the 5-minute cache." };
      }
      ctx.latches.bedrockCacheUnsupported = true;
      return { type: "notice", level: "info", message: "This Bedrock model rejected prompt caching. Retrying without cache markers." };
    }
    if (reasoningFields && /reasoning|additionalModelRequestFields/i.test(refused)) {
      ctx.latches.modelsWithoutReasoningSetting.add(req.model);
      return { type: "notice", level: "warn", message: `${req.model} did not accept the reasoning setting. This chat uses the model's own.` };
    }
    return undefined;
  };

  // Transient failures — including the in-band throttle/overload frames that are unique to
  // Converse — are retried uniformly by ProviderTurnRunner.run, which re-runs this whole
  // generator from scratch. What is left to handle here is what a model turns out not to take:
  // some model/region/quota combinations reject cachePoint blocks, a tier or a setting, and that
  // can't be determined from the model id. Issuing the first frame forces the request, and because
  // nothing has been yielded to the caller yet, trying again without that part is invisible.
  if (ctx.signal?.aborted) throw makeAbortError();
  let iterator!: AsyncIterator<BedrockConverseStreamEvent>;
  let firstResult!: IteratorResult<BedrockConverseStreamEvent>;
  for (;;) {
    try {
      iterator = streamBedrockConverse(buildConverseOpts(), ctx.signal)[Symbol.asyncIterator]();
      firstResult = await iterator.next();
      break;
    } catch (err) {
      const notice = recoverFrom(err);
      if (!notice) throw err;
      yield notice;
    }
  }

  async function* replay(): AsyncGenerator<BedrockConverseStreamEvent> {
    try {
      if (firstResult.done) return;
      yield firstResult.value;
      while (true) {
        const next = await iterator.next();
        if (next.done) return;
        yield next.value;
      }
    } finally {
      await iterator.return?.();
    }
  }
  const stream = replay();

  // State keyed by Bedrock's contentBlockIndex. A reasoning block has no
  // contentBlockStart event (AWS documents starts as tool-use-only), so inferring it from
  // the start event loses its text/signature when the matching stop arrives. Keep the
  // per-index accumulators just like the Anthropic SSE parser above.
  const thinkingAcc = new Map<number, { text: string; signature?: string; redacted?: string }>();
  const toolUseAcc = new Map<number, { id: string; name: string; input: string }>();
  let stopReason: ModelStopReason | undefined;
  let servedTier: string | undefined;
  let usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; cacheWrite1hTokens: number } | null = null;

  for await (const { eventType, data } of stream) {
    switch (eventType) {
      case "contentBlockStart": {
        const event = data["contentBlockStart"] as { start?: Record<string, unknown>; contentBlockIndex?: unknown } | undefined;
        const start = event?.start
          ?? (data["start"] as Record<string, unknown> | undefined);
        const index = Number(event?.contentBlockIndex ?? data["contentBlockIndex"] ?? 0);
        if (start?.["toolUse"]) {
          const tu = start["toolUse"] as { toolUseId?: string; name?: string };
          toolUseAcc.set(index, { id: tu.toolUseId ?? "", name: tu.name ?? "", input: "" });
          yield { type: "provider_activity", phase: "tool_input", message: `${ctx.config.provider} is preparing ${tu.name || "a tool call"}` };
        }
        break;
      }
      case "contentBlockDelta": {
        const event = data["contentBlockDelta"] as { delta?: Record<string, unknown>; contentBlockIndex?: unknown } | undefined;
        const delta = event?.delta
          ?? (data["delta"] as Record<string, unknown> | undefined);
        const index = Number(event?.contentBlockIndex ?? data["contentBlockIndex"] ?? 0);
        if (delta?.["reasoningContent"]) {
          yield { type: "provider_activity", phase: "thinking", message: `${ctx.config.provider} is reasoning` };
          // Converse splits reasoning across three delta shapes on the same index: `text`,
          // `signature`, and `redactedContent` (the safety-encrypted variant). All three must be
          // accumulated — a block whose payload arrives only as redactedContent still has to be
          // replayed, or the next turn leads with toolUse and Bedrock rejects it.
          const rc = delta["reasoningContent"] as Record<string, unknown>;
          const text = String(rc["text"] ?? "");
          const previous = thinkingAcc.get(index) ?? { text: "" };
          const redactedDelta = typeof rc["redactedContent"] === "string" ? rc["redactedContent"] : undefined;
          thinkingAcc.set(index, {
            text: previous.text + text,
            signature: typeof rc["signature"] === "string" ? rc["signature"] : previous.signature,
            redacted: redactedDelta !== undefined ? (previous.redacted ?? "") + redactedDelta : previous.redacted,
          });
          if (text && text !== REDACTED_REASONING) yield { type: "thinking_delta", text };
        } else if (delta?.["toolUse"]) {
          const toolUse = toolUseAcc.get(index);
          if (toolUse) toolUse.input += String((delta["toolUse"] as { input?: string }).input ?? "");
        } else if (typeof delta?.["text"] === "string") {
          yield { type: "text_delta", text: delta["text"] as string };
        }
        break;
      }
      case "contentBlockStop": {
        const event = data["contentBlockStop"] as { contentBlockIndex?: unknown } | undefined;
        const index = Number(event?.contentBlockIndex ?? data["contentBlockIndex"] ?? 0);
        const thinking = thinkingAcc.get(index);
        if (thinking) {
          if (thinking.redacted) {
            yield { type: "redacted_thinking_block", data: thinking.redacted };
          } else if (thinking.signature || (thinking.text && thinking.text !== REDACTED_REASONING)) {
            // Signature-without-text is emitted too: on Claude 4.7+ the default display is
            // "omitted", so reasoning arrives with an empty text field but still occupies a
            // structural slot the next request has to replay.
            yield { type: "thinking_block", text: thinking.text, signature: thinking.signature };
          }
          thinkingAcc.delete(index);
        } else {
          const toolUse = toolUseAcc.get(index);
          if (!toolUse) break;
          let input: Record<string, unknown> = {};
          try { if (toolUse.input) input = JSON.parse(toolUse.input) as Record<string, unknown>; } catch { /* ignore */ }
          yield { type: "tool_use_block", block: { type: "tool_use", id: toolUse.id, name: toolUse.name, input } };
          toolUseAcc.delete(index);
        }
        break;
      }
      case "messageStop": {
        const raw = (data["messageStop"] as { stopReason?: string } | undefined)?.stopReason
          ?? (data["stopReason"] as string | undefined);
        stopReason = normalizeBedrockStopReason(String(raw ?? "end_turn"), { extendedStopReasons: ctx.config.bedrockExtendedStopReasons?.() });
        break;
      }
      case "metadata": {
        const tier = ((data["metadata"] ?? data) as { serviceTier?: { type?: unknown } }).serviceTier?.type;
        servedTier = typeof tier === "string" ? tier : serviceTier;
        type BedrockStreamUsage = {
          inputTokens?: number;
          outputTokens?: number;
          cacheReadInputTokens?: number;
          cacheWriteInputTokens?: number;
          /** Cache writes by TTL. Empty when nothing was written. */
          cacheDetails?: Array<{ ttl?: string; inputTokens?: number }>;
        };
        const u = (data["metadata"] as { usage?: BedrockStreamUsage } | undefined)?.usage
          ?? (data["usage"] as BedrockStreamUsage | undefined);
        if (u) {
          const cacheWriteTokens = Number(u.cacheWriteInputTokens ?? 0);
          // Bedrock's own breakdown when it sends one, else the TTL this request was sent with.
          const details = Array.isArray(u.cacheDetails) ? u.cacheDetails.filter((d) => d && typeof d === "object") : [];
          const written1h = details.length > 0
            ? details.reduce((sum, d) => sum + (d.ttl === "1h" ? Number(d.inputTokens ?? 0) : 0), 0)
            : sentTtl === "1h" ? cacheWriteTokens : 0;
          usage = {
            inputTokens: Number(u.inputTokens ?? 0),
            outputTokens: Number(u.outputTokens ?? 0),
            cacheReadTokens: Number(u.cacheReadInputTokens ?? 0),
            cacheWriteTokens,
            cacheWrite1hTokens: Math.min(Math.max(0, written1h), cacheWriteTokens),
          };
        }
        break;
      }
      default:
        // Bedrock surfaces a mid-stream failure as a regular protocol frame tagged via the
        // `:exception-type` header (readEventFrame folds it into `eventType` — see
        // bedrock-client.ts), not as an HTTP error. Previously this had no case: the frame
        // was silently dropped, the stream ended right after with no messageStop, and the
        // turn completed as an apparently-successful but silently EMPTY end_turn — the
        // agent looked like it just said nothing, with no error surfaced anywhere. Throwing
        // here routes it through the turn-level retry (throttling/overload → backoff and
        // replay) or, if fatal, the turn error handling — instead of presenting a failure
        // as a normal empty response.
        {
          const frameError = bedrockStreamFrameError(eventType, data);
          if (frameError) throw frameError;
        }
        break;
    }
  }

  if (stopReason === undefined || toolUseAcc.size > 0 || thinkingAcc.size > 0) {
    throw new ProviderStreamError("Bedrock stream ended before the response was complete", true);
  }
  yield { type: "stop_reason", reason: stopReason };
  if (usage) {
    yield { type: "usage_update", ...usage, ...(servedTier ? { serviceTier: servedTier } : {}) };
  }
}
