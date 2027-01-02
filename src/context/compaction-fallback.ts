import type { CompressionProvider } from "../agent/contracts.js";
import { describeRunProblem, type RunProblemKind } from "../run-problem.js";

/** Failures that trying the same helper again cannot fix: its account, its key or its model. */
const LASTING: ReadonlySet<RunProblemKind> = new Set(["billing", "credentials", "model", "usage_limit"]);

/** Why this summary failure will repeat, in words for the user, or undefined when it may pass. */
export function lastingCompactionProblem(error: unknown, who: { provider: string; model: string }): string | undefined {
  const problem = describeRunProblem(error instanceof Error ? error.message : String(error), who);
  return LASTING.has(problem.kind) ? problem.title : undefined;
}

/**
 * The summariser the user chose, with the chat's own model behind it.
 *
 * A helper that is out of credit fails every pass, and without summaries the chat falls back to
 * dropping old output, which costs far more. The chat's own provider already holds the
 * conversation, so handing it the summary discloses nothing new. Once switched, the chat stays
 * switched: a new session starts with the chosen helper again.
 */
export function withOwnModelFallback(
  helper: { provider: string; model: string; compression: CompressionProvider },
  own: CompressionProvider,
  switched: (reason: string) => void,
): CompressionProvider {
  let useOwn = false;
  return {
    handlesRetries: helper.compression.handlesRetries && own.handlesRetries,
    compress: async (messages) => {
      if (!useOwn) {
        try {
          return await helper.compression.compress(messages);
        } catch (error) {
          const reason = lastingCompactionProblem(error, helper);
          if (!reason) throw error;
          useOwn = true;
          switched(reason);
        }
      }
      return own.compress(messages);
    },
  };
}
