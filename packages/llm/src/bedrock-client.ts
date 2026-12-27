/**
 * AWS Bedrock Converse API client with SigV4 request signing.
 *
 * Signing uses Web Crypto (`crypto.subtle`), so it runs in Node 20+, browsers and workers alike;
 * that makes signBedrockRequest async. Streaming is exposed as an async generator of decoded
 * frames; the contentBlock state machine lives in the Converse transport.
 */

import type {
  BedrockCredentials,
  BedrockCachePoint,
  BedrockConverseRequest,
  BedrockConverseResponse,
  BedrockConverseStreamEvent,
  BedrockMessage,
  BedrockToolDef,
} from "./bedrock-types.js";
import type { BedrockThinkingConfig } from "./bedrock-types.js";
import { FLEX_STREAM_IDLE_TIMEOUT_MS, HttpError, parseRetryAfter, ProviderStreamError, STREAM_IDLE_TIMEOUT_MS, StreamIdleTimeoutError } from "./provider-retry.js";

const ALGORITHM = "AWS4-HMAC-SHA256";

// ── AWS SigV4 signing ───────────────────────────────────────────────────────

const UTF8 = new TextEncoder();

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(data: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", UTF8.encode(data)));
}

async function hmac(key: ArrayBuffer | string, data: string): Promise<ArrayBuffer> {
  const raw = typeof key === "string" ? UTF8.encode(key) : key;
  const cryptoKey = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", cryptoKey, UTF8.encode(data));
}

async function getSigningKey(secretKey: string, dateStamp: string, region: string, service: string): Promise<ArrayBuffer> {
  const kDate = await hmac("AWS4" + secretKey, dateStamp);
  const kRegion = await hmac(kDate, region);
  const kService = await hmac(kRegion, service);
  return hmac(kService, "aws4_request");
}

function getAmzDate(): { amzDate: string; dateStamp: string } {
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  return { amzDate, dateStamp };
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function canonicalizePathname(pathname: string): string {
  if (!pathname) return "/";
  return pathname
    .split("/")
    .map((segment) => encodeRfc3986(segment))
    .join("/") || "/";
}

function canonicalizeQuery(searchParams: URLSearchParams): string {
  const entries: Array<[string, string]> = [];
  searchParams.forEach((value, key) => entries.push([key, value]));
  return entries
    .sort(([aKey, aValue], [bKey, bValue]) => {
      if (aKey === bKey) return aValue.localeCompare(bValue);
      return aKey.localeCompare(bKey);
    })
    .map(([key, value]) => `${encodeRfc3986(key)}=${encodeRfc3986(value)}`)
    .join("&");
}

/** The services a Bedrock API key opens. Any other AWS service needs a signed request. */
const API_KEY_SERVICES = new Set(["bedrock", "bedrock-mantle"]);

/** Authorize a request with AWS Signature Version 4, or with the Bedrock API key when there is one.
 *  Returns the headers to send. Pass `service = "bedrock-mantle"` for the Mantle Messages endpoint. */
export async function signBedrockRequest(
  creds: BedrockCredentials,
  method: string,
  url: string,
  headers: Record<string, string>,
  body: string,
  service = "bedrock",
): Promise<Record<string, string>> {
  if (creds.apiKey && API_KEY_SERVICES.has(service)) return { ...headers, Authorization: `Bearer ${creds.apiKey}` };
  if (!creds.accessKeyId || !creds.secretAccessKey) throw new Error("AWS credentials are incomplete: an access key ID and a secret access key are both needed.");

  const { amzDate, dateStamp } = getAmzDate();
  const parsed = new URL(url);

  const signedHeadersList = ["content-type", "host", "x-amz-date"];
  if (creds.sessionToken) signedHeadersList.push("x-amz-security-token");
  signedHeadersList.sort();

  const allHeaders: Record<string, string> = {
    ...headers, host: parsed.host, "x-amz-date": amzDate,
  };
  if (creds.sessionToken) allHeaders["x-amz-security-token"] = creds.sessionToken;

  const canonicalHeaders = signedHeadersList.map((h) => `${h}:${allHeaders[h]?.trim() ?? ""}`).join("\n") + "\n";
  const signedHeaders = signedHeadersList.join(";");
  const payloadHash = await sha256Hex(body);
  const canonicalUri = canonicalizePathname(parsed.pathname);
  const canonicalQuery = canonicalizeQuery(parsed.searchParams);

  const canonicalRequest = [method, canonicalUri, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const credentialScope = `${dateStamp}/${creds.region}/${service}/aws4_request`;
  const stringToSign = [ALGORITHM, amzDate, credentialScope, await sha256Hex(canonicalRequest)].join("\n");
  const signingKey = await getSigningKey(creds.secretAccessKey, dateStamp, creds.region, service);
  const signature = toHex(await hmac(signingKey, stringToSign));

  const result: Record<string, string> = {
    ...headers, "x-amz-date": amzDate,
    Authorization: `${ALGORITHM} Credential=${creds.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (creds.sessionToken) result["x-amz-security-token"] = creds.sessionToken;
  return result;
}

// ── Converse request building ───────────────────────────────────────────────


export interface ConverseOptions {
  /** Disable all cache markers after a model rejects prompt caching. */
  cacheEnabled?: boolean;
  credentials: BedrockCredentials;
  modelId: string;
  messages: BedrockMessage[];
  systemPrompt?: string;
  /** Attached state that changes rarely. A second system block, with the system cache point moved
   *  after it (Bedrock allows four cache points and all four are in use). */
  stableContext?: string;
  /** Growing compressed-history summary — kept as a separate, uncached system block
   *  so mutations never bust the stable system-prompt cache entry. */
  compressedSummary?: string;
  /** Null sends no limit: Nova 2 refuses one at its deepest reasoning. */
  maxTokens?: number | null;
  /** Omitted entirely when undefined. The modern Claude generation (Opus 4.7+, Sonnet 5+, Fable)
   *  rejects `temperature` with a 400 even when thinking is off, so "no temperature" has to be
   *  expressible — a default would reintroduce the error it exists to avoid. */
  temperature?: number;
  topP?: number;
  tools?: Array<BedrockToolDef | BedrockCachePoint>;
  thinking?: BedrockThinkingConfig;
  /** Effort rung for models that accept `output_config.effort` (Opus 4.5+, the 4.6 pair, and the
   *  modern generation). Resolved per-model by the caller (resolveEffort) — undefined means the
   *  model takes no effort parameter and the field is omitted entirely. Forwarded through
   *  `additionalModelRequestFields` exactly like `thinking`. */
  effort?: string;
  /** The reasoning setting of a model that is not Claude (see bedrockReasoningFields). */
  reasoningFields?: BedrockConverseRequest["additionalModelRequestFields"];
  /** "1h" asks for the one-hour cache TTL on the system cache point. The caller decides whether
   *  the model accepts it (see bedrockSupportsCacheTtl1h); absent keeps the 5-minute default. */
  cacheTtl?: "1h";
  serviceTier?: "flex" | "priority";
}

/** Exported for direct unit testing of the request shape (mirrors readEventFrame/parseEventHeaders
 *  below, which are exported for the same reason — the wire shape is exactly what a regression
 *  test needs to pin, since a malformed field here fails silently rather than erroring). */
export function buildRequestBody(opts: ConverseOptions): BedrockConverseRequest {
  const body: BedrockConverseRequest = {
    modelId: opts.modelId,
    messages: opts.cacheEnabled === false
      ? opts.messages.map((message) => ({ ...message, content: message.content.filter((block) => !("cachePoint" in block)) }))
      : opts.messages,
    inferenceConfig: opts.maxTokens === null ? {} : { maxTokens: opts.maxTokens ?? 4096 },
  };

  // Temperature is resolved by the caller (planThinking): it comes back undefined when thinking is
  // on (Anthropic requires temperature 1 / absent) or when the model rejects sampling parameters
  // outright. Sending a default here would defeat both rules.
  if (opts.temperature !== undefined) {
    body.inferenceConfig!.temperature = opts.temperature;
  }
  if (opts.topP !== undefined) body.inferenceConfig!.topP = opts.topP;

  // The CACHE_POINT sentinel — typed once here for reuse in system + messages.
  const CACHE_POINT: BedrockCachePoint = { cachePoint: { type: "default", ...(opts.cacheTtl ? { ttl: opts.cacheTtl } : {}) } };

  if (opts.systemPrompt) {
    // Stable system prompt → cache-eligible (marked with a cachePoint after it).
    // Growing compressed summary → separate uncached block appended after the
    // cachePoint, so its mutations never invalidate the cached system-prompt entry.
    // Mirrors the Anthropic path's buildAnthropicSystemBlocks design.
    const systemBlocks: Array<{ text: string } | BedrockCachePoint> = [
      { text: opts.systemPrompt },
      ...(opts.stableContext ? [{ text: opts.stableContext }] : []),
      ...(opts.cacheEnabled === false ? [] : [CACHE_POINT]),
    ];
    if (opts.compressedSummary) {
      systemBlocks.push({
        text: `---\n[COMPRESSED CONVERSATION HISTORY — earlier messages summarised for context efficiency]\n${opts.compressedSummary}\n---`,
      });
    }
    body.system = systemBlocks;
  }

  if (opts.tools?.length) {
    const tools = opts.cacheEnabled === false ? opts.tools.filter((tool) => !("cachePoint" in tool)) : opts.tools;
    if (tools.length) body.toolConfig = { tools };
  }

  if (opts.serviceTier) body.serviceTier = { type: opts.serviceTier };

  if (opts.thinking || opts.effort || opts.reasoningFields) {
    // Real Bedrock Converse field: additionalModelRequestFields is forwarded verbatim to the
    // model, so this carries Anthropic's native `thinking` object. (`performanceConfig` is a real
    // Converse field too, but only for `{ latency }` — sending `thinking` under it doesn't enable
    // thinking at all, which is why no thinking blocks were ever produced via Bedrock.)
    //
    // `display: "summarized"` matters here as much as on the Messages API: the modern generation
    // defaults it to "omitted", and Converse's `reasoningContent` deltas then carry empty text —
    // the reasoning panel would sit blank while the model thought.
    //
    // `output_config.effort` rides the same pass-through. It was previously dropped on this path
    // (only Mantle sent it), so the same effort setting behaved differently across the two
    // Bedrock APIs — Converse-path Claude always ran at the server default ("high").
    body.additionalModelRequestFields = {
      ...(opts.thinking ? { thinking: opts.thinking } : {}),
      ...(opts.effort ? { output_config: { effort: opts.effort } } : {}),
      ...opts.reasoningFields,
    };
  }

  return body;
}

export function bedrockRuntimeEndpoint(region: string): string {
  return `https://bedrock-runtime.${region}.amazonaws.com`;
}

export function mantleEndpoint(region: string): string {
  return `https://bedrock-mantle.${region}.api.aws`;
}

export interface MantleMessageOptions {
  credentials: BedrockCredentials;
  model: string;
  system?: string;
  messages: Array<{ role: "user" | "assistant"; content: string | Array<Record<string, unknown>> }>;
  maxTokens?: number;
  /** Anthropic's native `thinking` object, forwarded verbatim — Mantle speaks the Messages API.
   *  Undefined omits the field, which is the only legal "off" for budget-era and Fable models. */
  thinking?: BedrockThinkingConfig;
  /** `output_config.effort`, resolved per-model by the caller; undefined omits it entirely. */
  effort?: string;
}

export interface MantleMessageResponse {
  content: Array<{ type: string; text?: string }>;
  stop_reason: string;
  usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
}

/** One-shot non-streaming POST to the Bedrock Mantle (Messages) API. Throws on non-OK. */
export async function mantleMessage(opts: MantleMessageOptions, signal?: AbortSignal): Promise<MantleMessageResponse> {
  const url = `${mantleEndpoint(opts.credentials.region)}/anthropic/v1/messages`;
  const reqBody: Record<string, unknown> = {
    model: opts.model,
    max_tokens: opts.maxTokens ?? 4096,
    messages: opts.messages,
  };
  if (opts.system) reqBody["system"] = opts.system;
  if (opts.thinking) reqBody["thinking"] = opts.thinking;
  if (opts.effort) reqBody["output_config"] = { effort: opts.effort };

  const body = JSON.stringify(reqBody);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "anthropic-version": "2023-06-01",
  };
  const signedHeaders = await signBedrockRequest(opts.credentials, "POST", url, headers, body, "bedrock-mantle");

  const response = await fetch(url, { method: "POST", headers: signedHeaders, body, signal });
  if (!response.ok) throw await readBedrockHttpError(response);
  return (await response.json()) as MantleMessageResponse;
}

async function readBedrockError(response: Response): Promise<string> {
  const errorText = await response.text().catch(() => "");
  try {
    const ej = JSON.parse(errorText) as { message?: string; Message?: string };
    return `Bedrock ${response.status}: ${ej.message ?? ej.Message ?? errorText}`;
  } catch {
    return `Bedrock ${response.status}: ${errorText}`;
  }
}

export async function readBedrockHttpError(response: Response): Promise<HttpError> {
  return new HttpError(response.status, await readBedrockError(response), parseRetryAfter(response.headers?.get("retry-after")));
}

// ── Streaming Converse ────────────────────────────────────────────────────────

/**
 * Stream a Bedrock Converse call, yielding one decoded frame per event. Bedrock
 * returns AWS's binary event protocol (vnd.amazon.eventstream); we parse the
 * frames and surface each JSON payload tagged with its event type. Non-OK
 * responses throw so the caller can surface the error like any other provider.
 */
export async function* streamBedrockConverse(
  opts: ConverseOptions,
  signal?: AbortSignal,
): AsyncGenerator<BedrockConverseStreamEvent> {
  const url = `${bedrockRuntimeEndpoint(opts.credentials.region)}/model/${encodeURIComponent(opts.modelId)}/converse-stream`;
  const body = JSON.stringify(buildRequestBody(opts));
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/vnd.amazon.eventstream",
  };
  const signedHeaders = await signBedrockRequest(opts.credentials, "POST", url, headers, body);

  const response = await fetch(url, { method: "POST", headers: signedHeaders, body, signal });
  if (!response.ok) throw await readBedrockHttpError(response);
  if (!response.body) throw new Error("No response body from Bedrock");

  yield* parseEventStream(response.body, opts.serviceTier === "flex" ? FLEX_STREAM_IDLE_TIMEOUT_MS : STREAM_IDLE_TIMEOUT_MS);
}

/** decode() without `{stream: true}` keeps no state between calls, so one decoder serves every frame. */
const TEXT_DECODER = new TextDecoder();
/** Prelude ([total_length:4][headers_length:4][prelude_crc:4]) plus the trailing message CRC. */
const MIN_FRAME_BYTES = 16;
/** Bedrock frames are well under this; a larger length means the read head is desynced. */
const MAX_FRAME_BYTES = 16 * 1024 * 1024;

/** Outcome of one decode step. `consumed` is always > 0, so a decode loop cannot stall. */
export type EventFrameStep =
  | { status: "need_more" }
  | { status: "frame"; consumed: number; event: BedrockConverseStreamEvent | null };

/**
 * Decode the frame at the head of `buffer`.
 *
 * Each frame: [total_length:4][headers_length:4][prelude_crc:4]
 *             [headers:headers_length][payload:...][message_crc:4]
 *
 * Exported for the fuzz suite, which asserts the invariant a decode loop depends on:
 * every "frame" outcome consumes at least one byte. A step that consumed zero would
 * leave the buffer unchanged and spin the loop forever, blocking the extension host.
 */
export function readEventFrame(buffer: Uint8Array): EventFrameStep {
  if (buffer.length < 12) return { status: "need_more" };

  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const totalLength = view.getUint32(0);
  const headersLength = view.getUint32(4);

  // A desynced read head decodes a nonsense length. Advancing by it would either stall the
  // loop (0 leaves the buffer unchanged) or slice past the frame. The AWS protocol carries no
  // resync marker, so the stream is unrecoverable — fail the turn rather than spin or guess.
  if (
    totalLength < MIN_FRAME_BYTES ||
    totalLength > MAX_FRAME_BYTES ||
    headersLength > totalLength - MIN_FRAME_BYTES
  ) {
    throw new Error(
      `Bedrock event stream desynced (frame length ${totalLength}, headers length ${headersLength})`,
    );
  }

  if (buffer.length < totalLength) return { status: "need_more" };

  // Skip prelude CRC (4 bytes at offset 8).
  const headerBytes = buffer.slice(12, 12 + headersLength);
  const payloadBytes = buffer.slice(12 + headersLength, totalLength - 4); // exclude message CRC

  const eventHeaders = parseEventHeaders(headerBytes);
  const eventType = eventHeaders[":event-type"] ?? eventHeaders[":exception-type"];
  if (!eventType || payloadBytes.length === 0) return { status: "frame", consumed: totalLength, event: null };

  try {
    const data = JSON.parse(TEXT_DECODER.decode(payloadBytes)) as Record<string, unknown>;
    return { status: "frame", consumed: totalLength, event: { eventType, data } };
  } catch {
    throw new ProviderStreamError("Bedrock sent an invalid JSON event frame", true);
  }
}

/** Parse the AWS event stream binary protocol into decoded frames.
 *
 * Bedrock holds a successful HTTP response open while it generates. Without a read deadline,
 * a half-open connection (or a service-side stream that never sends its first frame) leaves
 * `reader.read()` pending forever: the agent has no terminal event and the VS Code send button
 * remains disabled. Time out both the first and subsequent frames. The caller retries safely
 * before the first frame; after output has started it surfaces a normal, actionable error. */
async function* parseEventStream(body: ReadableStream<Uint8Array>, idleMs: number): AsyncGenerator<BedrockConverseStreamEvent> {
  const reader = body.getReader();
  let buffer = new Uint8Array(0);

  try {
    while (true) {
      const read = reader.read();
      // `cancel()` below releases a pending read after the timer wins. Suppress the late
      // rejection so the timeout cannot turn into an unhandled extension-host rejection.
      void read.catch(() => { /* settled by the timeout/cancel path */ });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const idle = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new StreamIdleTimeoutError(`Bedrock stream produced no data for ${Math.round(idleMs / 1000)}s`)),
          idleMs,
        );
      });
      let result: Awaited<ReturnType<typeof reader.read>>;
      try {
        result = await Promise.race([read, idle]);
      } finally {
        if (timer) clearTimeout(timer);
      }
      const { done, value } = result;
      if (done) {
        if (buffer.length) throw new ProviderStreamError("Bedrock stream ended with an incomplete event frame", true);
        break;
      }

      const merged = new Uint8Array(buffer.length + value.length);
      merged.set(buffer);
      merged.set(value, buffer.length);
      buffer = merged;

      for (;;) {
        const step = readEventFrame(buffer);
        if (step.status === "need_more") break;
        if (step.event) yield step.event;
        buffer = buffer.slice(step.consumed);
      }
    }
  } finally {
    try { await reader.cancel(); } catch { /* stream may already be closed */ }
    reader.releaseLock();
  }
}

/** Parse AWS event stream headers (binary key-value pairs). Exported for the fuzz suite. */
export function parseEventHeaders(bytes: Uint8Array): Record<string, string> {
  const headers: Record<string, string> = {};
  const decoder = TEXT_DECODER;
  let offset = 0;

  while (offset < bytes.length) {
    // Header name: [name_length:1][name:name_length]
    const nameLength = bytes[offset]!;
    offset += 1;
    const name = decoder.decode(bytes.slice(offset, offset + nameLength));
    offset += nameLength;

    // Header value type: [type:1]
    const valueType = bytes[offset]!;
    offset += 1;

    if (valueType === 7) {
      // Type 7 = string: [value_length:2][value:value_length]
      const valueLength = (bytes[offset]! << 8) | bytes[offset + 1]!;
      offset += 2;
      headers[name] = decoder.decode(bytes.slice(offset, offset + valueLength));
      offset += valueLength;
    } else {
      // Unknown value type — shouldn't happen for event stream headers.
      break;
    }
  }

  return headers;
}

// ── Non-streaming Converse (used by compression) ───────────────────────────────

/** One-shot Converse call. Throws on a non-OK response. */
export async function converseBedrock(opts: ConverseOptions, signal?: AbortSignal): Promise<BedrockConverseResponse> {
  const url = `${bedrockRuntimeEndpoint(opts.credentials.region)}/model/${encodeURIComponent(opts.modelId)}/converse`;
  const body = JSON.stringify(buildRequestBody(opts));
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  const signedHeaders = await signBedrockRequest(opts.credentials, "POST", url, headers, body);

  const response = await fetch(url, { method: "POST", headers: signedHeaders, body, signal });
  if (!response.ok) throw await readBedrockHttpError(response);
  return (await response.json()) as BedrockConverseResponse;
}
