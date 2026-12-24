/*
  What a ChatGPT-plan call costs, in OpenAI's credits. Codex reports tokens for each call but no
  charge for a conversation, so this applies the published rates to them. Always an estimate.
  Rates: https://developers.openai.com/codex/pricing, read 2026-12-24.
*/
import type { CompletionUsage } from "./complete-text.js";

interface CreditRate {
  /** Credits per million tokens at Standard speed. */
  input: number;
  cached: number;
  output: number;
  /** How much faster Fast uses up a plan's included allowance; absent where none is published. */
  fast?: number;
}

const RATES: Readonly<Record<string, CreditRate>> = {
  "gpt-6.3-astra": { input: 200, cached: 10, output: 1000, fast: 2 },
  "gpt-6.2-astra": { input: 200, cached: 10, output: 1000, fast: 2 },
  "gpt-6.2-sol": { input: 50, cached: 2.5, output: 250, fast: 2 },
  "gpt-6.1-sol": { input: 50, cached: 2.5, output: 250, fast: 2.5 },
  "gpt-6.1-terra": { input: 25, cached: 1.25, output: 125, fast: 2.5 },
  "gpt-6-astra": { input: 250, cached: 25, output: 1250, fast: 2.5 },
  "gpt-6-sol": { input: 50, cached: 5, output: 250, fast: 2.5 },
  "gpt-6-luna": { input: 2.5, cached: 0.25, output: 12.5, fast: 2.5 },
  "gpt-5.6-sol": { input: 125, cached: 12.5, output: 750 },
  "gpt-5.6-terra": { input: 50, cached: 5, output: 300 },
  "gpt-5.6-luna": { input: 5, cached: 0.5, output: 30 },
};

/** Estimated credits for one call, or undefined when no rate is published for the model or tier. */
export function estimateChatGptCredits(model: string, usage: CompletionUsage, serviceTier?: string): number | undefined {
  const rate = RATES[model.toLowerCase().replace(/-\d{4}-\d{2}-\d{2}$/, "")];
  if (!rate) return undefined;
  const fast = serviceTier === "priority" || serviceTier === "fast";
  if (fast && !rate.fast) return undefined;
  const count = (value: number): number => (Number.isFinite(value) && value > 0 ? value : 0);
  // Plans have no separate charge for writing the cache: those tokens are ordinary input.
  const credits = ((count(usage.inputTokens) + count(usage.cacheWriteTokens)) * rate.input
    + count(usage.cacheReadTokens) * rate.cached
    + count(usage.outputTokens) * rate.output) / 1_000_000;
  return credits * (fast ? rate.fast! : 1);
}
