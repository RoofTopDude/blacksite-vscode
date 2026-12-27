/*
  Google Gemini's Interactions API: what a conversation, a tool list and a finished stream look like
  on its wire. Pure functions; the request itself is in providers/gemini.ts.

  The API is used in its stateless mode (`store: false`), where the whole history goes out with every
  request as a list of steps. Its one hard rule is that the model's own `thought` steps come back
  exactly as they were received and where they were received, because each carries the signature that
  lets the model pick its reasoning up again. They are kept in history as provider-native blocks,
  which hold their place between the text and the calls around them; other providers skip them.
*/
import { mediaFormat } from "../media.js";
import { ProviderStreamError, isRetryableStatus } from "../provider-retry.js";
import type { CompletionUsage } from "../complete-text.js";
import type {
  AgentMessage,
  AudioBlock,
  ContentBlock,
  ModelStopReason,
  ProviderNativeBlock,
  ToolSchema,
  VideoBlock,
} from "../types.js";

/** One entry of a request's `input`, or of a response's `steps`. */
export type GeminiStep = Record<string, unknown> & { type: string };

/** Sent with every request, as Google asks of tools other people use. Names the product only. */
export const GEMINI_CLIENT_HEADERS = {
  "content-type": "application/json",
  "Api-Revision": "2026-05-20",
  "x-goog-api-client": "blacksite-vscode/1.0",
} as const;

/** Steps only Gemini can read back, kept in history exactly as they came. */
const REPLAYED_STEPS = new Set(["thought", "google_search_call", "google_search_result"]);

/** A function call's own signature, kept next to the call it belongs to. See {@link toGeminiSteps}. */
const CALL_SIGNATURE = "function_call_signature";

export function geminiCallSignatureBlock(id: string, signature: string): ProviderNativeBlock {
  return { type: "provider_native", provider: "gemini", block: { type: CALL_SIGNATURE, id, signature } };
}

// ── Tools ─────────────────────────────────────────────────────────────────────

/** Keywords Gemini reads. Anything else is dropped: the API answers an unknown one with a 400. */
const SCHEMA_KEYWORDS = new Set([
  "type", "title", "description", "properties", "required", "additionalProperties", "items",
  "prefixItems", "enum", "format", "minimum", "maximum", "minItems", "maxItems", "anyOf",
]);
const STRING_FORMATS = new Set(["date-time", "date", "time"]);
type Schema = Record<string, unknown>;

const isSchema = (value: unknown): value is Schema => !!value && typeof value === "object" && !Array.isArray(value);

/** Combine a schema with one it is also subject to: properties and required lists add up, and for
 *  everything else the schema's own value wins. */
function mergeSchema(into: Schema, from: Schema): Schema {
  const out: Schema = { ...from, ...into };
  if (isSchema(from["properties"]) && isSchema(into["properties"])) out["properties"] = { ...from["properties"], ...into["properties"] };
  if (Array.isArray(from["required"]) && Array.isArray(into["required"])) out["required"] = [...new Set([...into["required"], ...from["required"]])];
  return out;
}

/** The part of a schema document a local `$ref` names. */
function resolveRef(root: Schema, ref: string): Schema | undefined {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) return undefined;
  let node: unknown = root;
  for (const part of ref.slice(2).split("/")) {
    if (!isSchema(node)) return undefined;
    node = node[part.replace(/~1/g, "/").replace(/~0/g, "~")];
  }
  return isSchema(node) ? node : undefined;
}

function toGeminiSchemaNode(source: Schema, root: Schema, refs: readonly string[]): Schema {
  let node = source;
  let path = refs;
  // References are written out in place. One that leads back to itself becomes "anything", since a
  // schema that contains itself cannot be written out.
  while (typeof node["$ref"] === "string") {
    const ref = node["$ref"];
    const { $ref: _dropped, ...own } = node;
    const target = path.includes(ref) ? undefined : resolveRef(root, ref);
    path = [...path, ref];
    node = target ? mergeSchema(own, target) : own;
  }
  if (Array.isArray(node["allOf"])) {
    const { allOf, ...own } = node;
    node = (allOf as unknown[]).filter(isSchema).reduce<Schema>((merged, part) => mergeSchema(merged, toGeminiSchemaNode(part, root, path)), own);
  }
  if (node["anyOf"] === undefined && Array.isArray(node["oneOf"])) node = { ...node, anyOf: node["oneOf"] };
  if (node["enum"] === undefined && node["const"] !== undefined) node = { ...node, enum: [node["const"]] };

  const out: Schema = {};
  for (const [key, value] of Object.entries(node)) {
    if (!SCHEMA_KEYWORDS.has(key) || value === undefined) continue;
    if (key === "properties") {
      if (!isSchema(value)) continue;
      out[key] = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, isSchema(child) ? toGeminiSchemaNode(child, root, path) : {}]));
    } else if (key === "items" || key === "additionalProperties") {
      if (isSchema(value)) out[key] = toGeminiSchemaNode(value, root, path);
      else if (key === "additionalProperties" && typeof value === "boolean") out[key] = value;
    } else if (key === "anyOf" || key === "prefixItems") {
      if (Array.isArray(value)) out[key] = value.filter(isSchema).map((child) => toGeminiSchemaNode(child, root, path));
    } else if (key === "format") {
      if (typeof value === "string" && STRING_FORMATS.has(value)) out[key] = value;
    } else {
      out[key] = value;
    }
  }
  if (Array.isArray(out["required"])) {
    // Naming a property the schema does not define is an error on Gemini and merely odd elsewhere.
    const known = isSchema(out["properties"]) ? out["properties"] : {};
    const required = (out["required"] as unknown[]).filter((name): name is string => typeof name === "string" && Object.hasOwn(known, name));
    if (required.length) out["required"] = required;
    else delete out["required"];
  }
  return out;
}

/**
 * A tool's input schema in the part of JSON Schema that Gemini reads. Rules it has no word for
 * (patterns, lengths, conditionals) are left out rather than sent and refused; the tool still checks
 * its input. The outermost schema has to be a plain object, so a tool described as a choice between
 * several shapes gets every property of all of them, required only when all of them require it.
 */
export function toGeminiSchema(schema: unknown): Schema {
  if (!isSchema(schema)) return { type: "object", properties: {} };
  const { anyOf, ...top } = toGeminiSchemaNode(schema, schema, []);
  const branches = Array.isArray(anyOf) ? (anyOf as Schema[]).filter((branch) => isSchema(branch["properties"])) : [];
  if (!branches.length) return { ...top, type: "object", properties: isSchema(top["properties"]) ? top["properties"] : {} };

  const properties = Object.assign({}, ...branches.map((branch) => branch["properties"]), top["properties"]) as Schema;
  const inEvery = Object.keys(properties).filter((name) => branches.every((branch) => Array.isArray(branch["required"]) && branch["required"].includes(name)));
  const required = [...new Set([...(Array.isArray(top["required"]) ? top["required"] as string[] : []), ...inEvery])];
  const { required: _own, ...rest } = top;
  return { ...rest, type: "object", properties, ...(required.length ? { required } : {}) };
}

export function toGeminiTools(tools: readonly ToolSchema[]): Array<Record<string, unknown>> {
  return tools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: toGeminiSchema(tool.input_schema),
  }));
}

// ── Conversation ──────────────────────────────────────────────────────────────

/** Gemini names a clip's type by its short format: `video/mov`, not `video/quicktime`. */
function clipPart(clip: AudioBlock | VideoBlock): Record<string, unknown> {
  const format = mediaFormat(clip.type, clip.source.media_type);
  return { type: clip.type, mime_type: format ? `${clip.type}/${format}` : clip.source.media_type, data: clip.source.data };
}

function userParts(blocks: readonly ContentBlock[]): Array<Record<string, unknown>> {
  const parts: Array<Record<string, unknown>> = [];
  for (const block of blocks) {
    if (block.type === "text") {
      if (block.text) parts.push({ type: "text", text: block.text });
    } else if (block.type === "image") {
      parts.push({ type: "image", mime_type: block.source.media_type, data: block.source.data });
    } else if (block.type === "audio" || block.type === "video") {
      if (block.name) parts.push({ type: "text", text: `${block.name}:` });
      parts.push(clipPart(block));
    }
  }
  return parts;
}

/**
 * The conversation as Gemini's steps. Expects history that has been through `normalizeForProvider`.
 *
 * A thought from an earlier turn goes back even when another Gemini model wrote it: Google asks for
 * that, and sorts out what the new model can use. One without a signature is a turn that was cut
 * off while thinking; there is nothing in it to resume, so it is left out. A search goes back as its
 * call and its result together, or not at all.
 */
export function toGeminiSteps(messages: readonly AgentMessage[]): GeminiStep[] {
  const steps: GeminiStep[] = [];
  // A result whose call is not in this request, or that answers a call twice, is a 400.
  const callNames = new Map<string, string>();
  const answered = new Set<string>();

  for (const message of messages) {
    const blocks: ContentBlock[] = typeof message.content === "string"
      ? (message.content ? [{ type: "text", text: message.content }] : [])
      : message.content;

    if (message.role === "user") {
      for (const block of blocks) {
        if (block.type !== "tool_result") continue;
        const name = callNames.get(block.tool_use_id);
        if (name === undefined || answered.has(block.tool_use_id)) continue;
        answered.add(block.tool_use_id);
        steps.push({ type: "function_result", name, call_id: block.tool_use_id, result: [{ type: "text", text: block.content || "(no output)" }] });
      }
      const content = userParts(blocks);
      if (content.length) steps.push({ type: "user_input", content });
      continue;
    }

    const signatures = new Map<string, string>();
    const searched = new Set<string>();
    const pairedSearches = new Set<string>();
    for (const block of blocks) {
      if (block.type !== "provider_native" || block.provider !== "gemini") continue;
      const step = block.block;
      if (step["type"] === CALL_SIGNATURE) signatures.set(String(step["id"]), String(step["signature"]));
      else if (step["type"] === "google_search_call") searched.add(String(step["id"]));
      else if (step["type"] === "google_search_result" && searched.has(String(step["call_id"]))) pairedSearches.add(String(step["call_id"]));
    }
    for (const block of blocks) {
      if (block.type === "text") {
        if (block.text) steps.push({ type: "model_output", content: [{ type: "text", text: block.text }] });
      } else if (block.type === "tool_use") {
        callNames.set(block.id, block.name);
        const signature = signatures.get(block.id);
        steps.push({ type: "function_call", id: block.id, name: block.name, arguments: block.input, ...(signature ? { signature } : {}) });
      } else if (block.type === "provider_native" && block.provider === "gemini" && REPLAYED_STEPS.has(String(block.block["type"]))) {
        const step = block.block as GeminiStep;
        const usable = step.type === "thought" ? !!step["signature"] : pairedSearches.has(String(step.type === "google_search_call" ? step["id"] : step["call_id"]));
        if (usable) steps.push(structuredClone(step));
      }
    }
  }
  return steps;
}

/** Put the block that changes on every request last, so everything before it can be read from cache. */
export function appendGeminiContextTail(steps: GeminiStep[], tail: string): GeminiStep[] {
  if (!tail.trim() || steps.length === 0) return steps;
  return [...steps, { type: "user_input", content: [{ type: "text", text: tail }] }];
}

// ── Responses ─────────────────────────────────────────────────────────────────

/**
 * Gemini's token counts in the four billed categories. Its input total includes the cached part, and
 * its output total leaves out the thinking, which is billed at the output rate all the same. What a
 * Google search brought in is counted apart (`total_tool_use_tokens`) and left out here: Google
 * charges for the search, not for those tokens.
 */
export function geminiUsage(usage: unknown): CompletionUsage | undefined {
  if (!isSchema(usage)) return undefined;
  const count = (key: string): number => {
    const value = Number(usage[key] ?? 0);
    return Number.isFinite(value) && value > 0 ? value : 0;
  };
  const input = count("total_input_tokens");
  const cached = Math.min(count("total_cached_tokens"), input);
  return {
    inputTokens: input - cached,
    outputTokens: count("total_output_tokens") + count("total_thought_tokens"),
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
  };
}

/** Why the model stopped. A reply that made a call always waits on it, whatever the status says. */
export function geminiStopReason(status: string, madeCall: boolean): ModelStopReason {
  if (madeCall) return "tool_use";
  switch (status) {
    case "completed": return "end_turn";
    case "incomplete":
    case "requires_continuation": return "max_tokens";
    case "cancelled": return "cancelled";
    default: return "protocol_violation";
  }
}

/** Codes for a reply Google's own rules stopped. Asking again would end the same way. */
const BLOCKED_CODES = new Set(["safety", "recitation", "language", "prohibited_content", "spii", "blocklist", "content_blocked"]);
/** Codes for a request that will fail identically every time. */
const FATAL_CODES = new Set([
  "invalid_request", "invalid_argument", "failed_precondition", "out_of_range", "parameter_unknown", "authentication",
  "unauthenticated", "payment_required", "permission_denied", "not_found", "model_not_found", "already_exists",
  "quota_exceeded", "cancelled", "unimplemented",
]);

/** The text of a Gemini error, whichever of its shapes it comes in. */
export function geminiErrorDetails(body: unknown): { code: string; message: string } | undefined {
  const holder = Array.isArray(body) ? body[0] : body;
  const error = isSchema(holder) ? holder["error"] : undefined;
  if (!isSchema(error)) return undefined;
  const details = Array.isArray(error["details"]) ? error["details"].filter(isSchema) : [];
  // The reason ("API_KEY_INVALID") says more than the status it came with ("INVALID_ARGUMENT").
  const reason = details.map((detail) => detail["reason"]).find((value) => typeof value === "string");
  const code = reason ?? error["status"] ?? error["code"];
  return { code: code == null ? "" : String(code), message: String(error["message"] ?? "").trim() };
}

/** What an `error` event inside a stream means: a refusal, or a failure worth or not worth a retry. */
export function geminiStreamError(event: unknown): { blocked: string } | ProviderStreamError {
  const { code, message } = geminiErrorDetails(event) ?? { code: "", message: "" };
  const key = code.toLowerCase();
  if (BLOCKED_CODES.has(key)) return { blocked: message || `Google stopped this reply (${code}).` };
  const status = Number(code);
  // The request was accepted, so an unnamed failure this late is the service's.
  const retryable = code !== "" && Number.isFinite(status) ? isRetryableStatus(status) : !FATAL_CODES.has(key);
  return new ProviderStreamError(`Gemini stream error${code ? ` (${code})` : ""}: ${message || "Google reported a stream error."}`, retryable);
}
