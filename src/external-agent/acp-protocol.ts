/**
 * The parts of the Agent Client Protocol (https://agentclientprotocol.com, version 1) this client
 * uses. Everything an agent sends is optional here: it comes from another program, and a field that
 * is missing or odd must degrade one row of the transcript, never the run.
 */

export const ACP_PROTOCOL_VERSION = 1;

/** The agent has no signed-in account. */
export const ACP_AUTH_REQUIRED = -32000;
/** The session named in a request does not exist (any more). */
export const ACP_NOT_FOUND = -32002;

export interface AcpMessage {
  jsonrpc?: "2.0";
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

export type AcpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType?: string; blob: string } };

export interface AcpToolContent {
  type?: string;
  /** `type: "content"` */
  content?: { type?: string; text?: string };
  /** `type: "diff"` */
  path?: string;
  oldText?: string | null;
  newText?: string;
}

export type AcpToolKind = "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other";

/** A tool call, or an update to one: an update names only what changed. */
export interface AcpToolCall {
  toolCallId: string;
  title?: string | null;
  name?: string | null;
  kind?: AcpToolKind | string | null;
  status?: "pending" | "in_progress" | "completed" | "failed" | string | null;
  content?: AcpToolContent[] | null;
  locations?: Array<{ path?: string; line?: number | null }> | null;
  rawInput?: unknown;
  rawOutput?: unknown;
}

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface AcpSelectOption { value?: string; name?: string; options?: AcpSelectOption[] }

export interface AcpConfigOption {
  id: string;
  category?: string | null;
  type?: string;
  currentValue?: unknown;
  options?: AcpSelectOption[];
}

/** What `initialize` answers. */
export interface AcpAgentInfo {
  protocolVersion?: number;
  agentInfo?: { version?: string };
  agentCapabilities?: {
    mcpCapabilities?: { http?: boolean };
    _meta?: { antigravity?: { systemPrompt?: { append?: boolean } } };
  };
}

/** What `session/new` and `session/resume` answer. */
export interface AcpSessionSetup {
  sessionId?: string;
  models?: { currentModelId?: string; availableModels?: Array<{ modelId?: string; name?: string; description?: string | null }> } | null;
  modes?: { currentModeId?: string; availableModes?: Array<{ id?: string; name?: string }> } | null;
  configOptions?: AcpConfigOption[] | null;
}

export type AcpStopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";
