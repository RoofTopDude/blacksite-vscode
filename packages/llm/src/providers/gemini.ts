/*
  Google Gemini with an API key, over the Interactions API: the streaming route for conversation
  turns, and the plain one-answer request small helper calls use.
*/
import type { CompletionUsage } from "../complete-text.js";
import { dropSearches, normalizeForProvider } from "../history.js";
import { geminiSearchQueries, geminiSearchResults, openRouterCitations } from "../hosted-search.js";
import { GEMINI_MEDIA } from "../media.js";
import { resolveGeminiThinkingLevel, resolvePriorityTier, supportedGeminiThinkingLevels } from "../model-limits.js";
import { FLEX_STREAM_IDLE_TIMEOUT_MS, HttpError, ProviderStreamError, STREAM_IDLE_TIMEOUT_MS, parseRetryAfter } from "../provider-retry.js";
import { fetchWithRetry } from "../transport/fetch-retry.js";
import { PROVIDER_BASE_URLS, resolveCredential, type ModelRequest, type TransportContext } from "../transport/request.js";
import { readResponseLines } from "../transport/sse.js";
import type { HostedSearchResult, ProviderNativeBlock, ProviderTurnStreamEvent } from "../types.js";
import {
  GEMINI_CLIENT_HEADERS,
  appendGeminiContextTail,
  geminiCallSignatureBlock,
  geminiErrorDetails,
  geminiStopReason,
  geminiStreamError,
  geminiUsage,
  toGeminiSteps,
  toGeminiTools,
  type GeminiStep,
} from "../wire/gemini.js";

/** An error response as one line: `Gemini 400 (API_KEY_INVALID): API key not valid. …` */
async function geminiHttpError(response: Response): Promise<HttpError> {
  const text = await response.text().catch(() => "");
  let details: ReturnType<typeof geminiErrorDetails>;
  try { details = geminiErrorDetails(JSON.parse(text)); } catch { /* not JSON: a proxy's page, or nothing */ }
  const summary = details ? `${details.code ? ` (${details.code})` : ""}: ${details.message.slice(0, 600)}` : `: ${text.slice(0, 400)}`;
  return new HttpError(response.status, `Gemini ${response.status}${summary}`, parseRetryAfter(response.headers.get("retry-after")));
}

const REJECTS_THINKING = /thinking[_ ]?(?:level|summar|config|budget)|thinking is not supported|does not support thinking/i;

const REJECTS_SEARCH = /google[_ ]?search|grounding|built-?in tool|tool combination|tool context/i;
const isGeminiSearch = (block: ProviderNativeBlock): boolean => block.provider === "gemini" && /^google_search_/.test(String(block.block["type"]));

export async function* streamGemini(ctx: TransportContext, req: ModelRequest): AsyncGenerator<ProviderTurnStreamEvent> {
  const apiKey = await resolveCredential(ctx.config.apiKey);
  const url = ctx.config.baseUrl ?? PROVIDER_BASE_URLS.gemini;
  const base = req.contextStable ? `${req.system}\n\n${req.contextStable}` : req.system;
  const system = req.systemSummary ? `${base}\n\n---\n[COMPRESSED CONVERSATION HISTORY]\n${req.systemSummary}\n---` : base;

  const generation: Record<string, unknown> = { max_output_tokens: req.thinking.maxTokens };
  if (supportedGeminiThinkingLevels(req.model).length > 0) {
    const level = resolveGeminiThinkingLevel(req.model, ctx.config.reasoningEffort);
    if (level) generation["thinking_level"] = level;
    generation["thinking_summaries"] = "auto";
  }
  const tier = ctx.latches.modelsWithoutTier.has(req.model) ? undefined : resolvePriorityTier(ctx.config.serviceTier);
  const declared = toGeminiTools(req.tools.wire);
  const history = normalizeForProvider(req.messages, GEMINI_MEDIA);
  /** The parts of the request that hold Google's own search, or the same without it. */
  const conversation = (searches: boolean): Record<string, unknown> => {
    const tools = [...(searches && req.hostedSearch?.provider === "gemini" ? [{ type: "google_search" }] : []), ...declared];
    return {
      input: appendGeminiContextTail(toGeminiSteps(searches ? history : dropSearches(history, isGeminiSearch)), req.contextTail),
      ...(tools.length ? { tools } : {}),
    };
  };
  const body: Record<string, unknown> = {
    model: req.model,
    // Blacksite keeps the conversation itself; Google's copy would be a second one the user never asked for.
    store: false,
    stream: true,
    ...(system ? { system_instruction: system } : {}),
    ...conversation(!ctx.latches.modelsWithoutSearch.has(req.model)),
    generation_config: generation,
    ...(tier ? { service_tier: tier } : {}),
  };

  const send = (signal: AbortSignal | undefined): Promise<Response> => fetch(url, {
    method: "POST",
    headers: { ...GEMINI_CLIENT_HEADERS, "x-goog-api-key": apiKey ?? "" },
    body: JSON.stringify(body),
    signal,
  });

  let response = yield* fetchWithRetry(ctx, "Gemini", send);
  // Each answer removes what it is about, so none can be given twice.
  while (!response.ok) {
    const error = await geminiHttpError(response);
    const { status } = response;
    // Flex runs on spare capacity and is turned away, not queued, when there is none.
    const noRoom = body["service_tier"] === "flex" && (status === 429 || status === 503);
    if (noRoom || (status === 400 && "service_tier" in body && /service[_ ]?tier|\b(?:flex|priority)\b/i.test(error.message))) {
      if (!noRoom) ctx.latches.modelsWithoutTier.add(req.model);
      yield { type: "notice", level: "warn", message: noRoom
        ? "Google has no spare capacity for the Flex tier right now. This reply runs at the standard tier."
        : `${req.model} is not offered at the "${tier}" tier. This chat runs at the standard tier.` };
      delete body["service_tier"];
    } else if (status === 400 && REJECTS_SEARCH.test(error.message) && !ctx.latches.modelsWithoutSearch.has(req.model)) {
      // The model does not take search beside other tools, or a search in the history back.
      ctx.latches.modelsWithoutSearch.add(req.model);
      yield { type: "notice", level: "warn", message: `Google did not accept web search in this request, so this chat continues without it. ${error.message}` };
      delete body["tools"];
      Object.assign(body, conversation(false));
    } else if (status === 400 && "thinking_summaries" in generation && REJECTS_THINKING.test(error.message)) {
      // A model newer than this build's list of thinking levels.
      yield { type: "notice", level: "info", message: `${req.model} did not accept the thinking level. This reply uses the model's own setting.` };
      delete generation["thinking_level"];
      delete generation["thinking_summaries"];
    } else {
      throw new Error(error.message);
    }
    response = yield* fetchWithRetry(ctx, "Gemini", send);
  }
  if (!response.body) throw new Error("No response body from Gemini");
  const idleMs = body["service_tier"] === "flex" ? FLEX_STREAM_IDLE_TIMEOUT_MS : STREAM_IDLE_TIMEOUT_MS;
  yield* parseGeminiSSE(readResponseLines(response.body, { idleMs }), typeof body["service_tier"] === "string" ? body["service_tier"] : undefined);
}

/** A Google search under way: its row is shown at once and completed when its sources are known. */
interface OpenSearch { id: string; query: string; results: HostedSearchResult[]; citations: unknown[]; suggestionsHtml?: string; error?: string }

function searchEvent(search: OpenSearch): ProviderTurnStreamEvent {
  return {
    type: "hosted_search",
    id: search.id,
    query: search.query,
    // The step itself rarely names the pages. What the reply cites does.
    results: search.results.length ? search.results : openRouterCitations(search.citations),
    ...(search.suggestionsHtml ? { suggestionsHtml: search.suggestionsHtml } : {}),
    ...(search.error ? { error: search.error } : {}),
  };
}

/** A step being streamed: what `step.start` said, and the argument text collected since. */
interface OpenStep { step: GeminiStep; argumentText: string }

type Part = Record<string, unknown>;
const partText = (part: unknown): string => {
  const text = part && typeof part === "object" ? (part as Part)["text"] : undefined;
  return typeof text === "string" ? text : "";
};
const parts = (value: unknown): Part[] => Array.isArray(value) ? value as Part[] : [];

/**
 * Read a streamed interaction. Steps arrive one after another, each opened, added to and closed; the
 * opening event may already hold the first piece of its content. A step counts only once it is
 * closed, so a call cut off halfway is never run.
 */
export async function* parseGeminiSSE(lines: AsyncIterable<string>, requestedTier?: string): AsyncGenerator<ProviderTurnStreamEvent> {
  const open = new Map<number, OpenStep>();
  let search: OpenSearch | undefined;
  // Google bills each different query, and reports no count of its own.
  const queries = new Set<string>();
  let finished = false;
  let madeCall = false;
  let brokenCall: string | undefined;

  for await (const line of lines) {
    if (!line.startsWith("data:")) continue;
    const json = line.slice(5).trim();
    if (!json || json === "[DONE]") continue;
    let event: Record<string, unknown>;
    try { event = JSON.parse(json) as Record<string, unknown>; } catch { continue; }
    const kind = String(event["event_type"] ?? event["type"] ?? "");
    const index = Number(event["index"] ?? 0);

    if (kind === "step.start") {
      const step = structuredClone(event["step"] ?? {}) as GeminiStep;
      open.set(index, { step, argumentText: "" });
      if (step.type === "thought") {
        yield { type: "provider_activity", phase: "thinking", message: "gemini is reasoning" };
        const text = parts(step["summary"]).map(partText).join("");
        if (text) yield { type: "thinking_delta", text };
      } else if (step.type === "function_call") {
        yield { type: "provider_activity", phase: "tool_input", message: `gemini is preparing ${String(step["name"] || "a tool call")}` };
      } else if (step.type === "model_output") {
        const text = parts(step["content"]).map(partText).join("");
        if (text) yield { type: "text_delta", text };
        search?.citations.push(...parts(step["content"]).flatMap((part) => parts(part["annotations"])));
      } else if (step.type === "google_search_call") {
        yield { type: "provider_activity", phase: "thinking", message: "gemini is searching the web" };
      }
    } else if (kind === "step.delta") {
      const current = open.get(index);
      const delta = event["delta"] as Part | undefined;
      if (!current || !delta) continue;
      const { step } = current;
      if (delta["type"] === "text") {
        const text = partText(delta);
        if (text) yield { type: "text_delta", text };
      } else if (delta["type"] === "thought_summary") {
        const content = delta["content"] as Part | undefined;
        const text = partText(content);
        const summary = parts(step["summary"]).slice();
        const last = summary.at(-1);
        // Pieces of one text are one text: it goes back as the single part it was, not as fragments.
        if (text && last?.["type"] === "text") summary[summary.length - 1] = { ...last, text: partText(last) + text };
        else if (content) summary.push(structuredClone(content));
        step["summary"] = summary;
        if (text) yield { type: "thinking_delta", text };
      } else if (delta["type"] === "thought_signature") {
        step["signature"] = delta["signature"];
      } else if (delta["type"] === "arguments_delta") {
        current.argumentText += String(delta["arguments"] ?? "");
      } else if (delta["type"] === "text_annotation_delta") {
        search?.citations.push(...parts(delta["annotations"]));
      } else if (delta["type"] === "google_search_call" || delta["type"] === "google_search_result") {
        const { type: _type, ...fields } = delta;
        Object.assign(step, structuredClone(fields));
      }
    } else if (kind === "step.stop") {
      const current = open.get(index);
      if (!current) continue;
      open.delete(index);
      const { step, argumentText } = current;
      if (step.type === "thought") {
        yield { type: "provider_native_block", block: { type: "provider_native", provider: "gemini", block: step } };
      } else if (step.type === "google_search_call") {
        if (search) yield searchEvent(search);
        const asked = geminiSearchQueries(step["arguments"]);
        for (const query of asked) queries.add(query.toLowerCase());
        search = { id: String(step["id"] || `google-search-${index}`), query: asked.join(" · "), results: [], citations: [] };
        yield { type: "provider_native_block", block: { type: "provider_native", provider: "gemini", block: step } };
        yield { type: "hosted_search", id: search.id, query: search.query, results: [], pending: true };
      } else if (step.type === "google_search_result") {
        yield { type: "provider_native_block", block: { type: "provider_native", provider: "gemini", block: step } };
        if (search) {
          Object.assign(search, geminiSearchResults(step["result"]), step["is_error"] ? { error: "unavailable" } : {});
        }
      } else if (step.type === "function_call") {
        const id = String(step["id"] ?? "");
        const name = String(step["name"] ?? "");
        let input: unknown = step["arguments"] ?? {};
        if (argumentText.trim()) {
          try { input = JSON.parse(argumentText); } catch { input = undefined; }
        }
        if (!id || !name || !input || typeof input !== "object" || Array.isArray(input)) {
          brokenCall = name || "a tool";
          continue;
        }
        madeCall = true;
        if (typeof step["signature"] === "string" && step["signature"]) yield { type: "provider_native_block", block: geminiCallSignatureBlock(id, step["signature"]) };
        yield { type: "tool_use_block", block: { type: "tool_use", id, name, input: input as Record<string, unknown> } };
      }
    } else if (kind === "error") {
      const problem = geminiStreamError(event);
      if (problem instanceof ProviderStreamError) throw problem;
      finished = true;
      yield { type: "notice", level: "warn", message: problem.blocked };
      yield { type: "stop_reason", reason: "refusal" };
      return;
    } else if (kind === "interaction.completed") {
      const interaction = (event["interaction"] ?? {}) as Record<string, unknown>;
      const status = String(interaction["status"] ?? "");
      if (search) yield searchEvent(search);
      search = undefined;
      const usage = geminiUsage(interaction["usage"]);
      const servedTier = typeof interaction["service_tier"] === "string" ? interaction["service_tier"] : requestedTier;
      if (usage) {
        yield {
          type: "usage_update",
          ...usage,
          ...(queries.size ? { webSearchRequests: queries.size } : {}),
          ...(servedTier ? { serviceTier: servedTier } : {}),
        };
      }
      if (status === "failed") throw new ProviderStreamError(`Gemini stream error: ${geminiErrorDetails(interaction)?.message || "Google could not finish this reply."}`, true);
      if (brokenCall && !madeCall && status !== "incomplete") throw new ProviderStreamError(`Gemini sent a call to ${brokenCall} that could not be read.`, true);
      finished = true;
      yield { type: "stop_reason", reason: geminiStopReason(status, madeCall) };
    }
  }
  if (!finished) throw new ProviderStreamError("Gemini stream ended before the reply was complete", true);
}

export interface GeminiTextRequest {
  apiKey: string;
  baseUrl?: string;
  model: string;
  system: string;
  prompt: string;
  image?: { mediaType: string; data: string };
  maxTokens: number;
}

/** Room for the thinking that happens even at the shallowest level, which counts as output. */
const HELPER_THINKING_TOKENS = 4096;

/** One plain answer: no tools, no stream, as little thinking as the model allows. */
export async function completeGeminiText(
  req: GeminiTextRequest,
  signal?: AbortSignal,
): Promise<{ text: string; status: string; usage?: CompletionUsage }> {
  const level = supportedGeminiThinkingLevels(req.model)[0];
  const send = (thinking: Record<string, unknown>): Promise<Response> => fetch(req.baseUrl?.trim() || PROVIDER_BASE_URLS.gemini, {
    method: "POST",
    headers: { ...GEMINI_CLIENT_HEADERS, "x-goog-api-key": req.apiKey },
    body: JSON.stringify({
      model: req.model,
      store: false,
      system_instruction: req.system,
      input: [{
        type: "user_input",
        content: [
          ...(req.image ? [{ type: "image", mime_type: req.image.mediaType, data: req.image.data }] : []),
          { type: "text", text: req.prompt },
        ],
      }],
      generation_config: { max_output_tokens: req.maxTokens + HELPER_THINKING_TOKENS, ...thinking },
    }),
    signal,
  });
  let response = await send(level ? { thinking_level: level } : {});
  if (!response.ok) {
    const error = await geminiHttpError(response);
    if (response.status !== 400 || !level || !REJECTS_THINKING.test(error.message)) throw error;
    response = await send({});
    if (!response.ok) throw await geminiHttpError(response);
  }
  const data = await response.json() as { status?: string; steps?: GeminiStep[]; usage?: unknown };
  const text = (data.steps ?? [])
    .filter((step) => step.type === "model_output")
    .flatMap((step) => parts(step["content"]))
    .map(partText)
    .join("");
  return { text: text.trim(), status: data.status ?? "", usage: geminiUsage(data.usage) };
}
