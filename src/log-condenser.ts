import type { AgentEvent } from "./agent-session.js";

/** What the structured log's lines mean. Readers of older files find no such number. */
export const LOG_FORMAT = 2;

/**
 * Leaves out of the structured log what it already says.
 *
 * Status made up most of it: the whole runtime state after every step, a receipt for every request,
 * and a line for each moment the provider was waited for. A state is now written as what changed
 * since the last one, and a turn's last receipt stands for the turn.
 */
export class LogCondenser {
  private readonly states = new Map<string, Map<string, string>>();
  private readonly receipts = new Map<string, unknown>();

  /** Say everything in full again, at the start of a file. */
  reset(): void { this.states.clear(); }

  /** What to write for an event whose data is ready, or undefined when nothing needs writing. */
  condense(event: AgentEvent, data: unknown, lane = ""): unknown {
    switch (event.type) {
      case "runtime_state": {
        const changed = this.changes(lane, (data as { state?: Record<string, unknown> }).state ?? {});
        return changed && { type: event.type, state: changed };
      }
      case "pau_receipt":
        this.receipts.set(lane, data);
        return undefined;
      case "provider_activity":
        return event.phase === "idle" || event.phase === "waiting" ? undefined : data;
      // The lane's own event is logged by itself, under the lane's name.
      case "subagent_lane_event":
        return undefined;
      default:
        return data;
    }
  }

  /** The last receipt of each lane, once. */
  takeReceipts(): Array<{ lane: string; data: unknown }> {
    const out = [...this.receipts].map(([lane, data]) => ({ lane, data }));
    this.receipts.clear();
    return out;
  }

  private changes(lane: string, state: Record<string, unknown>): Record<string, unknown> | undefined {
    const before = this.states.get(lane) ?? new Map<string, string>();
    const after = new Map<string, string>();
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(state)) {
      if (value === undefined) continue;
      const text = JSON.stringify(value);
      after.set(key, text);
      if (before.get(key) !== text) out[key] = value;
    }
    for (const key of before.keys()) if (!after.has(key)) out[key] = null;
    this.states.set(lane, after);
    return Object.keys(out).length ? out : undefined;
  }
}
