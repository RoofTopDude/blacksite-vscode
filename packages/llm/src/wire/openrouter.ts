/*
  OpenRouter's `reasoning_details`: a model's reasoning in whatever form the provider behind it needs
  back (signed, encrypted, summarized or plain). A turn's details go back on its message exactly as
  they came. Without them a model starts each tool round without the reasoning that led to it, and
  Claude and GPT models lose the prompt cache with it.
*/
import type { AgentMessage, ProviderNativeBlock } from "../types.js";

type Detail = Record<string, unknown>;

const KIND = "reasoning_details";
/** The field each kind of detail streams in pieces. The rest arrive whole. */
const STREAMED_FIELD: Record<string, string> = { "reasoning.text": "text", "reasoning.summary": "summary" };

/** The company in an OpenRouter model id ("anthropic/claude-…", "~openai/gpt-sol-latest"). */
const vendorOf = (model: string): string => model.replace(/^~/, "").split("/")[0]!.toLowerCase();

/** Puts the details of one reply back together from the pieces they stream in. */
export class OpenRouterReasoning {
  private readonly details: Detail[] = [];

  push(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const detail = raw as Detail;
    // A search OpenRouter ran is reported here too, but it is not the model's reasoning.
    if (typeof detail["type"] !== "string" || detail["type"] === "reasoning.server_tool_call") return;
    const field = STREAMED_FIELD[detail["type"]];
    const last = this.details.at(-1);
    if (!field || !last || last["type"] !== detail["type"] || last["index"] !== detail["index"]) {
      this.details.push({ ...detail });
      return;
    }
    const text = String(last[field] ?? "") + String(detail[field] ?? "");
    for (const [key, value] of Object.entries(detail)) if (value !== null && value !== undefined) last[key] = value;
    last[field] = text;
  }

  /** What to keep in history, or undefined when the reply came without details. */
  block(model: string): ProviderNativeBlock | undefined {
    return this.details.length
      ? { type: "provider_native", provider: "openrouter", block: { type: KIND, vendor: vendorOf(model), details: this.details } }
      : undefined;
  }
}

const detailsOf = (block: ProviderNativeBlock): Detail[] => Array.isArray(block.block["details"]) ? block.block["details"] as Detail[] : [];

/** What identifies a turn's details, when they hold something only their provider can read. */
export function openRouterReasoningKey(block: ProviderNativeBlock): string | undefined {
  const sealed = detailsOf(block).map((detail) => detail["signature"] ?? detail["data"]).find((value) => typeof value === "string" && value);
  return sealed as string | undefined;
}

/** The details to send back with one assistant message. Another company's model cannot read them. */
export function openRouterDetailsFor(message: AgentMessage, model: string): Detail[] | undefined {
  if (typeof message.content === "string") return undefined;
  const vendor = vendorOf(model);
  const details = message.content.flatMap((block) =>
    block.type === "provider_native" && block.provider === "openrouter" && block.block["vendor"] === vendor ? detailsOf(block) : []);
  return details.length ? structuredClone(details) : undefined;
}
