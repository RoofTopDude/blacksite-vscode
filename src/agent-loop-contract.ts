/* How the agent loop drives a provider turn. The message, block and event types it uses live in
   @blacksite-agent/llm. */
import type { MediaBlock, ProviderTurnResult, ProviderTurnSink, ToolResultBlock } from "@blacksite-agent/llm";

export interface ProviderTurnSession {
  runTurn(sink: ProviderTurnSink): Promise<ProviderTurnResult>;
  /** `media`, when present, become sibling content blocks in the same user turn so the
   *  model sees user-attached pictures directly (vision-capable providers only). */
  appendUserText(text: string, media?: MediaBlock[]): void;
  /** `media`, when present, are appended as sibling content in the same tool-result
   *  user turn (never a separate message — providers reject consecutive same-role turns). */
  appendToolResults(results: ToolResultBlock[], media?: MediaBlock[]): void;
  exportState?(): Record<string, unknown> | undefined;
  importState?(state?: Record<string, unknown>): void;
}
