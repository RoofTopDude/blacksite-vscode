/*
  OpenAI / OpenRouter / Responses-API wire format: message and tool-item shaping, the
  explicit prompt-cache breakpoint placement each of the three APIs wants, streamed
  tool-call reassembly, and stop-reason normalization.

  Extracted from agent-session.ts, which re-exports every symbol here so existing call sites
  and specs keep importing them from there. Pure functions and one accumulator class — no
  session state, so each piece is testable without driving a provider turn.
*/
/* OpenRouter proxies Anthropic-family models, which expect Anthropic's own cache_control
   object on the wire — so the marker is built by the Anthropic module, not duplicated here. */
import { cacheControlFor } from "./anthropic.js";
import { isTimedMedia, mediaFormat } from "../media.js";
import { openRouterDetailsFor } from "./openrouter.js";
import type {
  AgentMessage,
  AudioBlock,
  ContentBlock,
  ImageBlock,
  TextBlock,
  ToolResultBlock,
  ToolUseBlock,
} from "../types.js";
import type { CacheTtl, ModelStopReason } from "../types.js";

export interface OAIToolCall { id: string; type: "function"; function: { name: string; arguments: string } }
/** OpenAI's explicit prompt-cache marker (GPT-5.6+). Placed on a content block, it declares
 *  that block — and everything rendered before it — the end of a reusable prefix. */
export interface OAICacheBreakpoint { mode: "explicit" }
export type OAIContentPart =
  | { type: "text"; text: string; cache_control?: { type: "ephemeral" }; prompt_cache_breakpoint?: OAICacheBreakpoint }
  | { type: "image_url"; image_url: { url: string } }
  | { type: "input_audio"; input_audio: { data: string; format: string } }
  | { type: "video_url"; video_url: { url: string } };
export interface OAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | OAIContentPart[] | null;
  tool_calls?: OAIToolCall[];
  tool_call_id?: string;
  /** OpenRouter only. See wire/openrouter.ts. */
  reasoning_details?: Array<Record<string, unknown>>;
}

/**
 * Reassembles streamed OpenAI/OpenRouter tool-call fragments into complete tool_use blocks.
 *
 * The wire protocol keys each fragment by `index` (its slot in the `tool_calls` array): the
 * first fragment for an index carries `id` + `function.name`, later fragments append
 * `function.arguments`. But several OpenAI-compatible backends routed via OpenRouter omit
 * `index` (or send it inconsistently). The previous accumulator did `Number(index ?? 0)`,
 * collapsing every index-less fragment onto slot 0 — which merged two distinct parallel tool
 * calls into one corrupt call and dropped any call that never carried an id. This accumulator:
 *   - keys by `index` when present,
 *   - starts a new call whenever an `id` arrives (an id always marks a call boundary),
 *   - otherwise appends to the call currently in progress (the index-less streaming case),
 * and synthesizes an id at the end when a provider never supplied one, so downstream
 * tool_result pairing still works.
 */
export class OpenAIToolCallAccumulator {
  private readonly calls: Array<{ id: string; name: string; args: string }> = [];
  private readonly indexToPos = new Map<number, number>();
  private activePos = -1;

  push(delta: Record<string, unknown>): void {
    const idx = normalizeToolCallIndex(delta["index"]);
    const id = delta["id"] != null && delta["id"] !== "" ? String(delta["id"]) : undefined;
    const fn = delta["function"] as Record<string, unknown> | undefined;
    const name = fn?.["name"] != null ? String(fn["name"]) : undefined;
    const argFragment = fn?.["arguments"] != null ? String(fn["arguments"]) : "";

    let pos: number;
    if (idx !== undefined && this.indexToPos.has(idx)) {
      pos = this.indexToPos.get(idx)!;
    } else if (id !== undefined) {
      pos = this.calls.length;
      this.calls.push({ id, name: name ?? "", args: "" });
      if (idx !== undefined) this.indexToPos.set(idx, pos);
      this.activePos = pos;
    } else if (idx !== undefined) {
      pos = this.calls.length;
      this.calls.push({ id: "", name: name ?? "", args: "" });
      this.indexToPos.set(idx, pos);
      this.activePos = pos;
    } else if (this.activePos >= 0) {
      pos = this.activePos;
    } else {
      return; // fragment arrived before any call was established and carries no id — nothing to attach to
    }

    const call = this.calls[pos]!;
    if (id && !call.id) call.id = id;
    if (name && !call.name) call.name = name;
    call.args += argFragment;
  }

  finish(): ToolUseBlock[] {
    const blocks: ToolUseBlock[] = [];
    this.calls.forEach((call, i) => {
      if (!call.name) return; // no function name ever arrived — unusable, drop it
      let input: Record<string, unknown> = {};
      try { if (call.args) input = JSON.parse(call.args) as Record<string, unknown>; } catch { /* partial/invalid JSON → empty; handled by the loop's truncation recovery */ }
      blocks.push({ type: "tool_use", id: call.id || `oai_call_${Date.now().toString(36)}_${i}`, name: call.name, input });
    });
    return blocks;
  }
}

function normalizeToolCallIndex(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() !== "" && Number.isFinite(Number(raw))) return Number(raw);
  return undefined;
}

/**
 * True when an OpenRouter model id routes to a provider that honours explicit
 * `cache_control` breakpoints (Anthropic and Gemini). Deliberately a conservative
 * allowlist: OpenRouter simply strips the field for providers that don't support it, so a
 * false positive is harmless, and a false negative just means today's status quo (no
 * explicit caching). OpenAI models cache automatically server-side either way.
 */
export function openRouterSupportsCacheControl(model: string): boolean {
  return /\b(anthropic|claude|gemini)\b/i.test(model);
}

/**
 * True when an OpenRouter model should also get a rolling breakpoint on a trailing tool result
 * (see {@link withOpenRouterCacheControl}'s `anchorToolTail`). Claude only: Anthropic honours up to
 * four breakpoints and reads the longest cached prefix, so the extra anchor is pure gain. Gemini is
 * left out on purpose — OpenRouter uses only its *last* breakpoint, so moving that breakpoint onto
 * each new tool result would mint a fresh explicit cache every iteration instead of reusing one.
 */
export function openRouterAnchorsToolResults(model: string): boolean {
  return /\b(anthropic|claude)\b/i.test(model);
}

// ── Strict tool use (Anthropic Messages API + Bedrock Mantle) ─────────────────


export function appendOpenAIWorkspaceContextTail(messages: OAIMessage[], workspaceContext: string): OAIMessage[] {
  if (!workspaceContext.trim() || messages.length === 0) return messages;
  return [...messages, { role: "user", content: workspaceContext }];
}

/**
 * True when a direct-OpenAI model speaks the GPT-5.6-era explicit prompt-cache dialect
 * (`prompt_cache_options` + per-block `prompt_cache_breakpoint`).
 *
 * Threshold-shaped rather than an id list, for the same reason as {@link supportedReasoningEfforts}:
 * a model released after this code was written should get the current generation's caching
 * behaviour instead of silently falling back to the legacy path. A wrong guess is recoverable —
 * `streamOpenAIChat` retries once without the cache parameters if the endpoint rejects them.
 */
export function openAISupportsExplicitPromptCache(model: string): boolean {
  return gptAtLeast(model, 5, 6); // o-series and anything unrecognised: legacy caching only
}

function gptAtLeast(model: string, major: number, minor: number): boolean {
  const gpt = /^gpt-(\d+)(?:\.(\d+))?/.exec(model.trim().toLowerCase());
  if (!gpt) return false;
  const [actualMajor, actualMinor] = [Number(gpt[1]), Number(gpt[2] ?? 0)];
  return actualMajor > major || (actualMajor === major && actualMinor >= minor);
}

/**
 * From GPT-6.2 the Responses API places top-level `instructions` *after* the input, past every cache
 * breakpoint, and bills them at the uncached rate on each request. Lasting instructions have to be
 * the first developer message instead, where they are cached with the rest of the prefix.
 */
export function responsesInstructionsBelongInInput(model: string): boolean {
  return gptAtLeast(model, 6, 2);
}

/**
 * Request-level prompt-cache configuration for the direct OpenAI provider. Mutates `body` in
 * place; shared by the Chat Completions and Responses paths, which take identical fields here.
 *
 * Two dialects, split at GPT-5.6:
 *  - 5.6+ takes `prompt_cache_options.mode: "explicit"`, which suppresses the automatic
 *    breakpoint OpenAI would otherwise place on the newest message. That default is actively
 *    wrong for this harness — the newest message is the volatile workspace tail, so the implicit
 *    breakpoint re-writes it into the cache at the 1.25x premium every single turn and none of
 *    those tokens can ever come back as a read. Explicit mode makes the stable breakpoints from
 *    {@link withOpenAICacheBreakpoints} the only ones that write, which is what moves those
 *    tokens out of `cache_write_tokens` and into `cached_tokens` on the following turn.
 *    `ttl` is left unset: "30m" is currently both the default and the only accepted value, so
 *    naming it would only add a field to break on when that changes.
 *  - Older models take `prompt_cache_retention: "24h"`, which is deprecated for 5.6+ and would
 *    be rejected there. Without it, a ZDR-enabled organisation silently gets the `in_memory`
 *    policy — 5–10 minutes of idle tolerance — and an agent run pauses for a code review or a
 *    long tool call comes back to a cold cache.
 *
 * `breakpointsPlaced` guards the one way this could backfire: explicit mode with no breakpoints
 * in the payload disables caching outright. A caller that could not anchor one stays on implicit
 * mode, which is merely wasteful rather than useless.
 */
export function applyOpenAICacheParams(body: Record<string, unknown>, model: string, breakpointsPlaced: boolean): void {
  if (!openAISupportsExplicitPromptCache(model)) { body["prompt_cache_retention"] = "24h"; return; }
  if (breakpointsPlaced) body["prompt_cache_options"] = { mode: "explicit" };
}

/** Strip everything {@link applyOpenAICacheParams}, {@link withOpenAICacheBreakpoints} and
 *  {@link withResponsesCacheBreakpoints} put on a request, for the one-shot retry after an
 *  endpoint rejects them. Returns true if anything was actually removed, so the caller only
 *  retries when there is a change to retry with. Both payload shapes are swept: `messages` for
 *  Chat Completions and `input` for Responses. Sweeping only `messages` — as this did while the
 *  Responses path carried no breakpoints — would now retry a rejected Responses request with the
 *  very breakpoints that were rejected still on it, turning the one-shot recovery into a
 *  guaranteed second failure. */
export function stripOpenAICacheParams(body: Record<string, unknown>): boolean {
  let changed = false;
  for (const key of ["prompt_cache_options", "prompt_cache_retention"]) {
    if (key in body) { delete body[key]; changed = true; }
  }
  const messages = body["messages"];
  if (Array.isArray(messages)) {
    body["messages"] = (messages as OAIMessage[]).map((msg) => {
      if (!Array.isArray(msg.content)) return msg;
      if (!msg.content.some((part) => part.type === "text" && part.prompt_cache_breakpoint)) return msg;
      changed = true;
      return {
        ...msg,
        content: msg.content.map((part) =>
          part.type === "text" && part.prompt_cache_breakpoint
            ? { type: "text" as const, text: part.text, ...(part.cache_control ? { cache_control: part.cache_control } : {}) }
            : part),
      };
    });
  }
  const input = body["input"];
  if (Array.isArray(input)) {
    const clean = (value: unknown): unknown => {
      if (!Array.isArray(value)) return value;
      const parts = value as Array<Record<string, unknown>>;
      if (!parts.some((part) => part["prompt_cache_breakpoint"])) return value;
      changed = true;
      return parts.map((part) => {
        const { prompt_cache_breakpoint: _dropped, ...rest } = part;
        return rest;
      });
    };
    body["input"] = (input as Array<Record<string, unknown>>).map((item) => ({
      ...item,
      ...("content" in item ? { content: clean(item["content"]) } : {}),
      ...("output" in item ? { output: clean(item["output"]) } : {}),
    }));
  }
  return changed;
}

/** True for a 400 plausibly caused by a prompt-cache parameter this build sent — the trigger for
 *  the one-shot retry without them. OpenAI names the offending parameter in the error body, so
 *  this stays narrow: an unrelated 400 still surfaces as a real error. */
export function looksLikePromptCacheRejection(status: number, text: string): boolean {
  return status === 400 && /prompt_cache_(?:options|retention|breakpoint)/i.test(text);
}

/**
 * How many of the newest message endings are anchored. In explicit mode OpenAI looks for a cached
 * prefix only at breakpoints present in the *new* request, so the ending the previous request was
 * anchored on has to be marked again or its cache entry is never found. One round adds at most a
 * batch of tool results and a message from the user, so three endings always include it; with the
 * anchor on the static prefix that makes the four writes a request may create.
 */
const ROLLING_ANCHORS = 3;

/**
 * Mark the reusable prompt prefix for OpenAI's explicit prompt caching (GPT-5.6+).
 *
 * GPT-5.6 changed the economics enough that the previous "send `prompt_cache_key` and let
 * implicit caching sort it out" approach actively worked against this harness. Implicit mode
 * auto-places a breakpoint on the *latest* message, and the latest message here is the volatile
 * per-turn workspace-context tail — so every request wrote the entire prompt into a cache entry
 * keyed on content that never recurs, at the 1.25x write premium 5.6 introduced, while the
 * stable conversation prefix never got a breakpoint of its own to be re-read from. The result
 * was the observed near-zero hit rate on Sol/Terra/Luna alongside a write charge on every turn.
 *
 * Two kinds of breakpoint, mirroring the direct Anthropic path's economics (see
 * {@link withOpenRouterCacheControl}, which does the same job in OpenRouter's dialect):
 *  - the system message — the large static system+tools prefix, stable for the whole session, and
 *  - the newest endings of the real conversation (rolling, see {@link ROLLING_ANCHORS}) — so
 *    everything up to this turn is a cache read on the next one.
 *
 * MUST be called before {@link appendOpenAIWorkspaceContextTail}: a breakpoint on the volatile
 * tail is precisely the failure this exists to avoid. OpenAI allows up to four new cache writes
 * per request, which these fill. Never mutates the input array or its messages.
 */
export function withOpenAICacheBreakpoints(messages: OAIMessage[]): OAIMessage[] {
  const markLastTextPart = (msg: OAIMessage): OAIMessage => {
    const breakpoint: OAICacheBreakpoint = { mode: "explicit" };
    if (typeof msg.content === "string") {
      // A bare string has no block to hang the marker on; promote it to the one-part form.
      // Empty strings are left alone — an empty text block is not a valid cache anchor.
      return msg.content
        ? { ...msg, content: [{ type: "text", text: msg.content, prompt_cache_breakpoint: breakpoint }] }
        : msg;
    }
    if (!Array.isArray(msg.content)) return msg;
    const parts = msg.content.slice();
    for (let i = parts.length - 1; i >= 0; i--) {
      const part = parts[i]!;
      if (part.type === "text") {
        parts[i] = { ...part, prompt_cache_breakpoint: breakpoint };
        return { ...msg, content: parts };
      }
    }
    return msg;
  };

  const out = messages.slice();
  const systemIdx = out.findIndex((m) => m.role === "system");
  if (systemIdx >= 0) out[systemIdx] = markLastTextPart(out[systemIdx]!);
  // Rolling breakpoints on the newest message endings (see ROLLING_ANCHORS). Deliberately not
  // restricted to user messages (unlike the OpenRouter twin, where the provider only documents
  // breakpoints on system/user): an agent turn usually ends on a tool result, and anchoring
  // further back would leave the whole tool round-trip re-billed as fresh input every iteration.
  let placed = 0;
  for (let i = out.length - 1; i > systemIdx && placed < ROLLING_ANCHORS; i--) {
    if (messages[i]!.role === "assistant") continue;
    // Results of one parallel batch arrive together, so only the last of them ends a request.
    if (messages[i]!.role === "tool" && messages[i + 1]?.role === "tool") continue;
    const marked = markLastTextPart(out[i]!);
    if (marked !== out[i]) { out[i] = marked; placed++; }
  }
  return out;
}

/** Whether any message carries an explicit prompt-cache breakpoint. Gates `mode: "explicit"`,
 *  which disables caching entirely if the payload turns out to have nothing anchored. */
export function hasOpenAICacheBreakpoint(messages: OAIMessage[]): boolean {
  return messages.some((msg) =>
    Array.isArray(msg.content) && msg.content.some((part) => part.type === "text" && part.prompt_cache_breakpoint));
}

/**
 * Responses-API twin of {@link withOpenAICacheBreakpoints}: anchor the reusable prefix of the
 * `input` array so it comes back as a cache *read* instead of being rewritten every turn.
 *
 * This path was left on implicit caching, and measurement says that was expensive. Across a real
 * 635-iteration session: 68.7% of all input tokens were `cache_write_tokens` against 24% reads —
 * a 2.87:1 write:read ratio, on a model family where a write bills at 1.25x fresh input. The
 * cause is exactly the one {@link applyOpenAICacheParams} already documents for Chat Completions:
 * implicit mode auto-anchors the *newest* item, the newest item here is the per-turn workspace
 * tail from {@link appendResponsesWorkspaceContextTail}, and a breakpoint keyed on content that
 * never recurs can only ever be written. The reads that did land were the one cold prefix cached
 * before any tail existed, which is why cacheR sat flat near 30k while cacheW climbed all session.
 *
 * Anchors go on user and developer messages and on tool results, which take a breakpoint once their
 * `output` is a list of `input_text` parts rather than a bare string. Every one of them is sent in
 * that form, anchored or not, so an item does not change shape when its anchor moves on.
 *
 * MUST be called before {@link appendResponsesWorkspaceContextTail}, for the same reason its Chat
 * Completions twin must: anchoring the volatile tail is the failure being fixed, not the fix.
 * Never mutates the input array or its items.
 */
export function withResponsesCacheBreakpoints(items: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const isResult = (item: Record<string, unknown> | undefined): boolean => item?.["type"] === "function_call_output";
  const field = (item: Record<string, unknown>): "output" | "content" | undefined =>
    isResult(item) ? "output" : item["type"] === "message" && item["role"] !== "assistant" ? "content" : undefined;
  const out = items.map((item) => {
    const key = field(item);
    return key && typeof item[key] === "string" && item[key] ? { ...item, [key]: [{ type: "input_text", text: item[key] }] } : item;
  });
  const anchor = (index: number): boolean => {
    const item = out[index]!;
    const key = field(item);
    if (!key) return false;
    const value = item[key];
    // An empty string stayed a string above, and is not a valid anchor.
    const parts: Array<Record<string, unknown>> = Array.isArray(value) ? (value as Array<Record<string, unknown>>).slice() : [];
    const last = parts.map((part) => part["type"] === "input_text").lastIndexOf(true);
    if (last < 0) return false;
    parts[last] = { ...parts[last], prompt_cache_breakpoint: { mode: "explicit" } };
    out[index] = { ...item, [key]: parts };
    return true;
  };

  // First anchorable item: caches the static prefix ahead of it — the instructions and the tool
  // schemas, which on this harness is the single largest stable block in the request.
  let first = 0;
  while (first < out.length && !anchor(first)) first++;
  let placed = 0;
  for (let i = out.length - 1; i > first && placed < ROLLING_ANCHORS; i--) {
    // Results of one parallel batch arrive together, so only the last of them ends a request.
    if (isResult(out[i]) && isResult(out[i + 1])) continue;
    if (anchor(i)) placed++;
  }
  return placed || first < out.length ? out : items;
}

/** Responses twin of {@link hasOpenAICacheBreakpoint} — gates `mode: "explicit"`, which caches
 *  nothing at all if the payload turned out to have no anchor. */
export function hasResponsesCacheBreakpoint(items: Array<Record<string, unknown>>): boolean {
  return items.some((item) => [item["content"], item["output"]].some((value) =>
    Array.isArray(value) && (value as Array<Record<string, unknown>>).some((part) => part["prompt_cache_breakpoint"])));
}

/**
 * Add Anthropic-style prompt-cache breakpoints to an OpenAI-format message array for
 * OpenRouter, which forwards `cache_control` on multipart text content to providers that
 * support it. Without this, a Claude/Gemini model driven through OpenRouter re-bills the
 * entire prompt every turn — the direct Anthropic/Bedrock paths have had these breakpoints
 * all along, and OpenRouter runs were paying full freight for the same tokens.
 *
 * Two breakpoints, mirroring the direct path's economics:
 *  - the system message (Anthropic orders tools before system, so this one breakpoint
 *    caches the entire static tools+system prefix), and
 *  - the last user message (rolling; everything before it — most of a long conversation —
 *    is re-read from cache on the next turn).
 * Tool-role messages are left untouched by default: OpenRouter only documents breakpoints on
 * system/user multipart text content.
 *
 * `anchorToolTail` adds a third breakpoint on the final message when it is a tool result. Inside an
 * agent loop the conversation ends on tool messages, and the last *user* message is the prompt that
 * started the turn — so without it every tool round since that prompt was re-sent at full price on
 * every iteration, a cost that grows with the square of the turn's length. The caller probes it
 * live and drops it for the session if the endpoint rejects the array-form tool content it needs
 * (see `streamOpenAIChat`); if a provider merely ignores it, the user-message anchor still holds.
 * Never mutates the input array or its messages.
 */
export function withOpenRouterCacheControl(
  messages: OAIMessage[],
  cacheTtl?: CacheTtl,
  options: { anchorToolTail?: boolean } = {},
): OAIMessage[] {
  const markLastTextPart = (msg: OAIMessage): OAIMessage => {
    if (typeof msg.content === "string") {
      return { ...msg, content: [{ type: "text", text: msg.content, cache_control: cacheControlFor(cacheTtl) }] };
    }
    if (!Array.isArray(msg.content)) return msg;
    const parts = msg.content.slice();
    for (let i = parts.length - 1; i >= 0; i--) {
      const part = parts[i]!;
      if (part.type === "text") {
        parts[i] = { ...part, cache_control: cacheControlFor(cacheTtl) };
        return { ...msg, content: parts };
      }
    }
    return msg;
  };

  const out = messages.slice();
  const systemIdx = out.findIndex((m) => m.role === "system");
  if (systemIdx >= 0) out[systemIdx] = markLastTextPart(out[systemIdx]!);
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i]!.role === "user") {
      out[i] = markLastTextPart(out[i]!);
      break;
    }
  }
  const tail = out[out.length - 1];
  // An empty text block cannot carry a breakpoint, so an empty result is left as it is.
  if (options.anchorToolTail && tail?.role === "tool" && typeof tail.content === "string" && tail.content) {
    out[out.length - 1] = { ...tail, content: [{ type: "text", text: tail.content, cache_control: cacheControlFor(cacheTtl) }] };
  }
  return out;
}

/** Whether {@link withOpenRouterCacheControl} anchored a tool result — the one marker the live
 *  probe in `streamOpenAIChat` may need to withdraw. */
export function hasOpenRouterToolTailAnchor(messages: OAIMessage[]): boolean {
  return messages.some((msg) => msg.role === "tool" && Array.isArray(msg.content));
}

/** `openRouterModel` names the model behind OpenRouter, whose reasoning then goes back with its turns. */
export function toOpenAIMessages(messages: AgentMessage[], systemPrompt: string, openRouterModel?: string): OAIMessage[] {
  const result: OAIMessage[] = [{ role: "system", content: systemPrompt }];
  // OpenAI/OpenRouter reject a tool message ("function call output") whose tool_call_id has
  // no matching assistant tool_call — a fatal 400 that ends the whole run (observed in the
  // execution log as a protocol_violation). Track which call ids the assistant has actually
  // emitted, and which we've already answered, so a stray or duplicated tool_result can never
  // reach the provider. sanitizeToolMessages runs before this; these guards are defense-in-depth.
  const emittedCallIds = new Set<string>();
  const answeredCallIds = new Set<string>();

  for (const msg of messages) {
    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        result.push({ role: "user", content: msg.content });
      } else {
        // May be a mix of tool_result + text + image blocks
        const toolResults = (msg.content as ContentBlock[]).filter((b): b is ToolResultBlock => b.type === "tool_result");
        const textBlocks  = (msg.content as ContentBlock[]).filter((b): b is TextBlock => b.type === "text");
        const imageBlocks = (msg.content as ContentBlock[]).filter((b): b is ImageBlock => b.type === "image");
        const clips = (msg.content as ContentBlock[]).filter(isTimedMedia);
        for (const tr of toolResults) {
          if (!emittedCallIds.has(tr.tool_use_id) || answeredCallIds.has(tr.tool_use_id)) continue;
          answeredCallIds.add(tr.tool_use_id);
          result.push({ role: "tool", content: tr.content, tool_call_id: tr.tool_use_id });
        }
        // Media can never live inside a tool-role message (OpenAI requires tool content
        // to be a plain string) — send it as a sibling user-role message instead.
        if (imageBlocks.length || clips.length) {
          const parts: OAIContentPart[] = imageBlocks.map((ib) => ({
            type: "image_url",
            image_url: { url: `data:${ib.source.media_type};base64,${ib.source.data}` },
          }));
          for (const clip of clips) {
            if (clip.name) parts.push({ type: "text", text: `${clip.name}:` });
            parts.push(clip.type === "audio"
              ? { type: "input_audio", input_audio: { data: clip.source.data, format: mediaFormat("audio", clip.source.media_type) ?? "" } }
              : { type: "video_url", video_url: { url: `data:${clip.source.media_type};base64,${clip.source.data}` } });
          }
          if (textBlocks.length) parts.push({ type: "text", text: textBlocks.map((t) => t.text).join("\n") });
          result.push({ role: "user", content: parts });
        } else if (textBlocks.length) {
          result.push({ role: "user", content: textBlocks.map((t) => t.text).join("\n") });
        }
      }
    } else {
      if (typeof msg.content === "string") {
        result.push({ role: "assistant", content: msg.content });
      } else {
        const textBlocks = (msg.content as ContentBlock[]).filter((b): b is TextBlock => b.type === "text");
        const toolBlocks = (msg.content as ContentBlock[]).filter((b): b is ToolUseBlock => b.type === "tool_use");
        const content = joinAssistantText(textBlocks) || null;
        const tool_calls = toolBlocks.length > 0 ? toolBlocks.map((tb) => {
          emittedCallIds.add(tb.id);
          return {
            id:       tb.id,
            type:     "function" as const,
            function: { name: tb.name, arguments: JSON.stringify(tb.input) },
          };
        }) : undefined;
        // A bare {role:assistant, content:null} with no tool calls contributes nothing and can
        // desync tool pairing on some providers — skip it entirely.
        if (content === null && !tool_calls) continue;
        const details = openRouterModel ? openRouterDetailsFor(msg, openRouterModel) : undefined;
        result.push({ role: "assistant", content, tool_calls, ...(details ? { reasoning_details: details } : {}) });
      }
    }
  }

  return result;
}

// ── OpenAI Responses API conversion ─────────────────────────────────────────
//
// The Responses API's `input`/`output` are flat arrays of heterogeneous items (message |
// function_call | function_call_output | reasoning | ...) rather than Chat Completions' nested
// per-turn message objects — a tool call and its result are each their own top-level item,
// matched by `call_id` (this harness's `tool_use.id` / `tool_result.tool_use_id`).

/** One assistant message from the text blocks of a turn. A cited sentence arrives as blocks of its own
 *  that run on from each other; other blocks are separate paragraphs. */
export function joinAssistantText(blocks: readonly TextBlock[]): string {
  return blocks.reduce((text, block, index) =>
    index === 0 ? block.text : text + (block.citations || blocks[index - 1]!.citations ? "" : "\n") + block.text, "");
}

/** Flat function-tool shape: `{type, name, description, parameters}`, not Chat Completions'
 *  `{type:"function", function:{name,...}}` nesting. No `strict` — OpenAI's strict-mode schema
 *  rules differ from Anthropic's (see toStrictToolSchema) and are out of scope here. */
export function toResponsesTools(
  tools: ReadonlyArray<{ name: string; description: string; input_schema: Record<string, unknown> }>,
): Array<Record<string, unknown>> {
  return tools.map(({ name, description, input_schema }) => ({
    type: "function",
    name,
    description,
    parameters: input_schema,
  }));
}

/**
 * Convert session history into the Responses API's flat `input` item array.
 *
 * An assistant turn goes out in the order it happened: a reasoning item is only accepted in front of
 * the message, search or call it led to.
 *
 * Reasoning items only round-trip when they carry a `reasoningItemId` — the discriminator for
 * "this came from the Responses API itself" versus an Anthropic-origin thinking block (which
 * carries `signature` instead and means nothing to this API). Compaction blocks are similarly
 * Anthropic-only and are silently skipped. This mirrors toOpenAIMessages' existing "OpenAI-
 * compatible paths do not round-trip foreign thinking" behavior, narrowed to recognize this
 * path's own reasoning items as the one exception worth replaying.
 */
export function toResponsesInputItems(messages: AgentMessage[], options: { codexNative?: boolean; mediaLabel?: (block: ImageBlock | AudioBlock) => string | undefined } = {}): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];
  // Same defense-in-depth as toOpenAIMessages: never emit a function_call_output whose call_id
  // wasn't actually emitted by a function_call item in this same converted array, and never
  // answer the same call_id twice.
  const emittedCallIds = new Set<string>();
  const answeredCallIds = new Set<string>();

  for (const msg of messages) {
    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        if (msg.content) items.push({ type: "message", role: "user", content: msg.content });
        continue;
      }
      const blocks = msg.content as ContentBlock[];
      const toolResults = blocks.filter((b): b is ToolResultBlock => b.type === "tool_result");
      const textBlocks  = blocks.filter((b): b is TextBlock => b.type === "text");
      const imageBlocks = blocks.filter((b): b is ImageBlock => b.type === "image");
      // Sound only: nothing that speaks this format takes video, so none gets this far (media.ts).
      const clips = blocks.filter((b): b is AudioBlock => b.type === "audio");
      for (const tr of toolResults) {
        if (!emittedCallIds.has(tr.tool_use_id) || answeredCallIds.has(tr.tool_use_id)) continue;
        answeredCallIds.add(tr.tool_use_id);
        items.push({ type: "function_call_output", call_id: tr.tool_use_id, output: tr.content });
      }
      if (imageBlocks.length || clips.length) {
        const content: Array<Record<string, unknown>> = [];
        for (const ib of imageBlocks) {
          const label = options.mediaLabel?.(ib);
          if (label) content.push({ type: "input_text", text: label });
          content.push({ type: "input_image", image_url: `data:${ib.source.media_type};base64,${ib.source.data}`, detail: "auto" });
        }
        for (const clip of clips) {
          const label = options.mediaLabel?.(clip) ?? (clip.name ? `${clip.name}:` : undefined);
          if (label) content.push({ type: "input_text", text: label });
          content.push({ type: "input_audio", audio_url: `data:${clip.source.media_type};base64,${clip.source.data}` });
        }
        if (textBlocks.length) content.push({ type: "input_text", text: textBlocks.map((t) => t.text).join("\n") });
        items.push({ type: "message", role: "user", content });
      } else if (textBlocks.length) {
        items.push({ type: "message", role: "user", content: textBlocks.map((t) => t.text).join("\n") });
      }
    } else {
      if (typeof msg.content === "string") {
        if (msg.content) items.push({ type: "message", role: "assistant", content: msg.content });
        continue;
      }
      // Text waiting for its message: neighbours with the same phase are one.
      let pending: TextBlock[] = [];
      const flush = (): void => {
        const content = joinAssistantText(pending);
        const phase = pending[0]?.phase;
        if (content) items.push({ type: "message", role: "assistant", content, ...(phase ? { phase } : {}) });
        pending = [];
      };
      for (const block of msg.content as ContentBlock[]) {
        if (block.type === "text") {
          if (pending.length && pending[0]!.phase !== block.phase) flush();
          pending.push(block);
        } else if (block.type === "thinking" && block.reasoningItemId) {
          flush();
          items.push({
            type: "reasoning",
            id: block.reasoningItemId,
            summary: block.thinking ? [{ type: "summary_text", text: block.thinking }] : [],
            ...(block.encryptedContent ? { encrypted_content: block.encryptedContent } : {}),
          });
        } else if (block.type === "tool_use") {
          flush();
          emittedCallIds.add(block.id);
          items.push({ type: "function_call", call_id: block.id, name: block.name, arguments: JSON.stringify(block.input) });
        } else if (block.type === "provider_native" && block.provider === (options.codexNative ? "codex" : "openai")) {
          // A search the endpoint ran itself. Codex and the API each read back only their own.
          flush();
          items.push(structuredClone(block.block));
        }
      }
      flush();
    }
  }

  return items;
}

/** Responses-API twin of appendOpenAIWorkspaceContextTail: append the live workspace block as
 *  a trailing user input item, after history conversion. */
export function appendResponsesWorkspaceContextTail(items: Array<Record<string, unknown>>, workspaceContext: string): Array<Record<string, unknown>> {
  if (!workspaceContext.trim() || items.length === 0) return items;
  return [...items, { type: "message", role: "user", content: workspaceContext }];
}

/**
 * Map a terminal Responses API `response` object to a harness stop reason. Priority mirrors
 * the Chat Completions/Anthropic paths: any function_call output means "tool_use" regardless
 * of what else is present, a refusal (either a `content_filter` incomplete reason or a
 * `refusal`-typed message content part) is terminal-but-declined, `max_output_tokens` maps to
 * the truncation-recovery path, and anything else unrecognized fails open into
 * protocol_violation rather than silently reporting success.
 */
export function normalizeResponsesStopReason(resp: Record<string, unknown>): ModelStopReason {
  const status = String(resp["status"] ?? "");
  const output = Array.isArray(resp["output"]) ? (resp["output"] as Array<Record<string, unknown>>) : [];
  const hasFunctionCall = output.some((item) => item["type"] === "function_call");
  const hasRefusal = output.some((item) =>
    item["type"] === "message"
    && Array.isArray(item["content"])
    && (item["content"] as Array<Record<string, unknown>>).some((part) => part["type"] === "refusal"));

  if (hasFunctionCall) return "tool_use";
  if (hasRefusal) return "refusal";
  if (status === "incomplete") {
    const reason = (resp["incomplete_details"] as Record<string, unknown> | undefined)?.["reason"];
    if (reason === "max_output_tokens") return "max_tokens";
    if (reason === "content_filter") return "refusal";
    return "protocol_violation";
  }
  if (status === "completed") return "end_turn";
  if (status === "cancelled") return "cancelled";
  return "protocol_violation";
}

