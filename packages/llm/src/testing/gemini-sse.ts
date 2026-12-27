/** Builders for the Gemini Interactions API's event stream, in the shapes Google documents. */

export function geminiSseStream(events: Array<Record<string, unknown>>, options: { done?: boolean } = {}): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(`event: ${String(event["event_type"])}\ndata: ${JSON.stringify(event)}\n\n`));
      if (options.done !== false) controller.enqueue(encoder.encode("event: done\ndata: [DONE]\n\n"));
      controller.close();
    },
  });
}

export interface GeminiTurnOptions {
  /** A thought before the answer: its summary, in the pieces it arrives in, and its signature. */
  thought?: { summary?: string[]; signature?: string };
  text?: string[];
  calls?: Array<{ id: string; name: string; args: Record<string, unknown>; signature?: string }>;
  status?: string;
  usage?: Record<string, number>;
}

/** The events of one turn: a thought, some text and some calls, each only if asked for. */
export function geminiTurnEvents(turn: GeminiTurnOptions): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [
    { interaction: { id: "v1_test", status: "in_progress", object: "interaction", model: "gemini-helium" }, event_type: "interaction.created" },
    { interaction_id: "v1_test", status: "in_progress", event_type: "interaction.status_update" },
  ];
  let index = 0;
  const step = (start: Record<string, unknown>, deltas: Array<Record<string, unknown>>): void => {
    events.push({ index, step: start, event_type: "step.start" });
    for (const delta of deltas) events.push({ index, delta, event_type: "step.delta" });
    events.push({ index, event_type: "step.stop" });
    index++;
  };
  if (turn.thought) {
    const [first, ...rest] = turn.thought.summary ?? [];
    // The first piece of a summary comes with the event that opens the step.
    step({ type: "thought", signature: "", ...(first ? { summary: [{ type: "text", text: first }] } : {}) }, [
      ...rest.map((text) => ({ type: "thought_summary", content: { type: "text", text } })),
      ...(turn.thought.signature ? [{ type: "thought_signature", signature: turn.thought.signature }] : []),
    ]);
  }
  if (turn.text?.length) step({ type: "model_output" }, turn.text.map((text) => ({ type: "text", text })));
  for (const call of turn.calls ?? []) {
    const json = JSON.stringify(call.args);
    const half = Math.ceil(json.length / 2);
    step(
      { type: "function_call", id: call.id, name: call.name, arguments: {}, ...(call.signature ? { signature: call.signature } : {}) },
      [json.slice(0, half), json.slice(half)].map((text) => ({ type: "arguments_delta", arguments: text })),
    );
  }
  events.push({
    interaction: {
      id: "v1_test",
      status: turn.status ?? (turn.calls?.length ? "requires_action" : "completed"),
      usage: { total_input_tokens: 1000, total_cached_tokens: 0, total_output_tokens: 50, total_thought_tokens: 0, ...turn.usage },
    },
    event_type: "interaction.completed",
  });
  return events;
}

export const geminiTurn = (turn: GeminiTurnOptions): ReadableStream<Uint8Array> => geminiSseStream(geminiTurnEvents(turn));
