/**
 * The attached context on a route that must be sent the same history every time.
 *
 * Everywhere else the block rides at the end of each request and moves along with the
 * conversation. Newer Claude and OpenAI models tie their reasoning to exactly what came before it,
 * so for them a block that is there on one request and gone on the next costs the model its own
 * reasoning, or fails the request. Here the whole block is attached once, to the message it was
 * first sent with, and stays there; later messages carry only the parts that have changed.
 *
 * The copies live on the messages themselves (`AgentMessage.attached`), so they are saved, rewound
 * and compacted with the conversation. This class only remembers what each copy said, and starts
 * over with a whole block whenever the history no longer holds the copies it knows.
 */
import { contextUpdate, type AgentMessage, type ContentBlock, type ContextSection } from "@blacksite-agent/llm";

interface Copy {
  text: string;
  /** What the model knew after this copy; undefined for one restored from a saved chat. */
  sections?: readonly ContextSection[];
}

/** What the next request attaches. `commit` records it as sent; until then nothing has changed. */
export interface AttachmentPlan {
  /** The message it goes on: always the newest, or -1 when that is a reply and takes nothing. */
  index: number;
  /** Absent when the model already holds everything. */
  text?: string;
  commit(): void;
}

export class AttachedCopies {
  private _sent: Copy[] = [];

  /**
   * What to attach to the newest message.
   *
   * A copy already on the newest message is planned afresh: it has had no reply yet, so nothing
   * depends on it, and a retry should say what is true now.
   */
  plan(messages: readonly AgentMessage[], sections: readonly ContextSection[], whole: string): AttachmentPlan {
    const index = messages.length - 1;
    const newest = messages[index];
    if (newest?.role !== "user") return { index: -1, commit: () => { /* nothing to attach to */ } };
    const held = messages.slice(0, index).flatMap((message) => (message.attached ? [message.attached] : []));
    const known = held.length <= this._sent.length && held.every((text, i) => text === this._sent[i]!.text);
    const history: Copy[] = known ? this._sent.slice(0, held.length) : held.map((text) => ({ text }));
    const base = known ? history[history.length - 1]?.sections : undefined;
    const update = base ? contextUpdate(base, sections) : undefined;
    // A change that touches nearly everything is clearer, and no longer, as a whole new block.
    const text = base ? (update && update.length >= whole.length && whole ? whole : update) : whole || undefined;
    return {
      index,
      ...(text ? { text } : {}),
      commit: () => {
        if (text) newest.attached = text;
        else delete newest.attached;
        this._sent = text ? [...history, { text, sections }] : history;
      },
    };
  }

  clear(): void {
    this._sent = [];
  }
}

function withText(message: AgentMessage, text: string): AgentMessage {
  const content: ContentBlock[] = typeof message.content === "string"
    ? (message.content ? [{ type: "text", text: message.content }] : [])
    : message.content;
  return { role: message.role, content: [...content, { type: "text", text }] };
}

/** The history as `plan` would send it: every copy in the message it was sent with. */
export function withAttachedCopies(messages: readonly AgentMessage[], plan: AttachmentPlan): AgentMessage[] {
  return messages.map((message, index) => {
    const text = index === plan.index ? plan.text : message.attached;
    if (text) return withText(message, text);
    return message.attached === undefined ? message : { role: message.role, content: message.content };
  });
}

/** The history for a route that is sent a fresh block each time: any copies left from another
 *  model stay out. Returns the same array when there are none. */
export function withoutAttachedCopies(messages: AgentMessage[]): AgentMessage[] {
  if (!messages.some((message) => message.attached !== undefined)) return messages;
  return messages.map((message) => (message.attached === undefined ? message : { role: message.role, content: message.content }));
}
