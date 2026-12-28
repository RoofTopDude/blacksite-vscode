/**
 * An agent that runs its own loop, with its own tools, in its own program. Blacksite is its
 * interface: it sends the user's message, shows what the agent does, and answers its questions
 * about permission. Contrast a provider, which Blacksite's own loop calls for one model turn.
 */

import type { MediaBlock } from "@blacksite-agent/llm";
import type { AcpPermissionOption, AcpStopReason, AcpToolCall } from "./acp-protocol.js";
import type { OfferedResult, OfferedTool } from "./tool-server.js";

export interface ExternalTurnInput {
  /** The agent's own conversation to carry on with, when this chat's last turn left one. */
  sessionId?: string;
  /** The chat so far, for an agent conversation that has not seen it. Empty for a new chat. */
  transcript: () => string;
  text: string;
  media?: MediaBlock[];
  /** Empty: the agent's own default. */
  model: string;
  planMode: boolean;
  /** Blacksite's tools the agent may call. An agent that cannot be given any works with its own. */
  tools?: readonly OfferedTool[];
  /** How to go about a request of this kind, in the user's chosen mode. Empty: nothing special. */
  guidance?: string;
}

/** Tokens spent since the last report. `input` leaves out what was read from or written to a cache. */
export interface ExternalUsage { input: number; output: number; cacheRead: number; cacheWrite: number }

/** What the user said to a form, or undefined when it could not be shown to them. */
export type FormAnswer = { action: "accept"; content: Record<string, unknown> } | { action: "decline" | "cancel" } | undefined;

export type ExternalTurnEvent =
  /** The agent conversation this turn runs in. */
  | { type: "session"; sessionId: string }
  | { type: "text"; text: string }
  | { type: "thought"; text: string }
  /** A tool call as it now stands, after every update so far. */
  | { type: "tool"; call: AcpToolCall }
  | { type: "permission"; id: number; call: AcpToolCall; options: AcpPermissionOption[] }
  /** One of Blacksite's own tools, to be run here and answered with `answerTool`. */
  | { type: "host_tool"; id: number; name: string; input: Record<string, unknown> }
  /** A form for the user to fill in, answered with `answerQuestion`. */
  | { type: "question"; id: number; toolCallId?: string; message: string; schema: Record<string, unknown> | undefined }
  | { type: "context"; used: number; size: number }
  | { type: "usage"; usage: ExternalUsage }
  /** The agent has stopped, having dealt with this many of the turn's messages. It can be prompted
   *  again on the same turn. */
  | { type: "idle"; stopReason: AcpStopReason; answered: number }
  /** Nothing from the agent: the caller asked to look at its own state again. */
  | { type: "wake" };

export type PermissionAnswer = { optionId: string } | "cancelled";

export interface ExternalTurn extends AsyncIterable<ExternalTurnEvent> {
  /** Sends another message: into the running work, or to continue once idle. */
  prompt(text: string, media?: MediaBlock[]): void;
  answer(permissionId: number, answer: PermissionAnswer): void;
  /** False when the agent is no longer waiting for it, so it has to be told another way. */
  answerTool(id: number, result: OfferedResult): boolean;
  answerQuestion(id: number, answer: FormAnswer): void;
  /** Asks the agent to stop. An `idle` event follows, soon, whatever the agent does. */
  cancel(): void;
  wake(): void;
  /** The caller has read all it wants. */
  close(): void;
}

export interface ExternalAgent {
  /** What the agent is called in messages. */
  readonly name: string;
  startTurn(input: ExternalTurnInput): ExternalTurn;
}
