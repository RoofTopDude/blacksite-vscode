import { estimateMediaTokens, type AudioBlock, type VideoBlock } from "@blacksite-agent/llm";
import { estimateTokens } from "./model.js";
import { IMAGE_TOKEN_ESTIMATE } from "./ledger.js";

/** A pass that frees less than this share of the trigger did not address what fills the context. */
const FUTILE_FREED_SHARE = 0.05;
/** How much the context must grow, as a share of the trigger, before a futile pass is retried. */
const RETRY_GROWTH_SHARE = 0.1;

/**
 * How full the context is right now.
 *
 * The provider's count is the only exact figure, but it describes the last request: it knows
 * nothing about what was added or removed since, and some routes go many rounds without sending
 * one. Reading it on its own made compaction repeat for as long as no new count arrived, because
 * finishing a pass never lowered the number that had started it.
 *
 * So the count is adjusted by estimates of what came and went since, and replaced whole by the
 * next one. It also remembers a pass that freed next to nothing: when the instructions, tools or
 * the protected recent messages are what fill the window, summarising older history again
 * cannot help, and only costs a model call and the prompt cache.
 */
export class ContextPressure {
  private _reported = 0;
  private _grown = 0;
  private _freedDuringRequest = 0;
  private _futileAt: number | undefined;

  /** The last reported size less what has been freed since. What the usage meter shows. */
  get reported(): number { return this._reported; }

  /** Best estimate of the next request's size. Zero until a provider has reported anything. */
  get size(): number { return this._reported > 0 ? this._reported + this._grown : 0; }

  /** Start over from a stored figure (a restored or rewound conversation). */
  reset(reported: number): void {
    this._reported = Math.max(0, reported);
    this._grown = 0;
    this._freedDuringRequest = 0;
    this._futileAt = undefined;
  }

  /** A request is about to be built from the history as it stands. */
  requestStarted(): void { this._freedDuringRequest = 0; }

  /** The provider counted the request in progress. Anything freed since it was sent is still in
   *  that count, so it comes off again. */
  report(tokens: number): void {
    this._reported = Math.max(0, tokens - this._freedDuringRequest);
    this._freedDuringRequest = 0;
    this._grown = 0;
  }

  grow(tokens: number): void { this._grown += Math.max(0, tokens); }

  free(tokens: number): void {
    const freed = Math.max(0, tokens);
    this._freedDuringRequest += freed;
    const fromGrown = Math.min(freed, this._grown);
    this._grown -= fromGrown;
    // Never to zero: that would read as "nothing reported yet" and switch the checks off.
    if (this._reported > 0) this._reported = Math.max(1, this._reported - (freed - fromGrown));
  }

  /** A compaction pass finished, having freed this much against the trigger it was started by. */
  passFinished(freedTokens: number, thresholdTokens: number): void {
    this._futileAt = freedTokens < thresholdTokens * FUTILE_FREED_SHARE ? this.size : undefined;
  }

  /** Whether another pass now would repeat one that just freed almost nothing. */
  futile(thresholdTokens: number): boolean {
    return this._futileAt !== undefined && this.size < this._futileAt + thresholdTokens * RETRY_GROWTH_SHARE;
  }
}

/** Fields that ride along with a block but are not text the model is charged for by length. */
const OPAQUE_KEYS = new Set(["signature", "data", "encrypted_content", "encryptedContent"]);

/** Rough token cost of a message's content: characters, with images at a flat figure. */
export function estimateContentTokens(content: unknown): number {
  if (typeof content === "string") return estimateTokens(content.length);
  if (!Array.isArray(content)) return 0;
  let tokens = 0;
  for (const block of content as Array<Record<string, unknown>>) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "image") { tokens += IMAGE_TOKEN_ESTIMATE; continue; }
    if (block.type === "audio" || block.type === "video") { tokens += estimateMediaTokens(block as unknown as AudioBlock | VideoBlock); continue; }
    if (block.type === "tool_result") { tokens += estimateContentTokens(block.content); continue; }
    tokens += estimateTokens(JSON.stringify(block, (key, value: unknown) => (OPAQUE_KEYS.has(key) ? undefined : value)).length);
  }
  return tokens;
}
