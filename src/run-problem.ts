/* Says what went wrong with a run in plain words, and what the user can do about it.
 *
 * Failures reach the host as text: "Anthropic 401: {"type":"error",...}", "fetch failed", a sentence
 * from the harness. The original is kept so the details stay available; everything shown first is
 * written here. Anything not recognized keeps the provider's own message under a neutral title.
 */

export type RunProblemKind =
  | "credentials" | "billing" | "usage_limit" | "rate_limit" | "overloaded" | "network" | "timeout"
  | "model" | "too_long" | "spend_limit" | "rejected" | "incomplete" | "unknown";

/** What a button on the card does. The webview owns the labels and the behaviour. */
export type RunProblemAction = "api_key" | "sign_in" | "set_up" | "model" | "spend_limit" | "continue" | "new_chat";

export interface RunProblem {
  kind: RunProblemKind;
  title: string;
  detail: string;
  /** Most useful first. */
  actions: RunProblemAction[];
  /** The original text, when it says more than `detail` does. */
  raw?: string;
}

export interface RunProblemContext {
  provider?: string;
  model?: string;
  /** Signed in to a plan (ChatGPT, or a Google account) rather than using an API key. */
  subscription?: boolean;
}

const PROVIDER_NAMES: Record<string, string> = { anthropic: "Anthropic", openrouter: "OpenRouter", openai: "OpenAI", bedrock: "Amazon Bedrock", gemini: "Google Gemini" };
/** What a provider goes by when it is used through a plan. */
const PLAN_NAMES: Record<string, string> = { gemini: "Antigravity" };

interface Parsed { status?: number; text: string }

/** Reads the status and the human sentence out of "<label> <status>: <body>", JSON or not. */
function parse(message: string): Parsed {
  const head = /^(?:[A-Za-z][\w ()/.-]{0,40}\s)?(\d{3})\b\s*:?\s*([\s\S]*)$/.exec(message.trim());
  const status = head && Number(head[1]) >= 400 ? Number(head[1]) : undefined;
  const body = status ? head![2]!.trim() : message.trim();
  return { status, text: sentenceFrom(body) || (status ? "" : body) };
}

/** The message inside a JSON error body. Bodies are cut at a few hundred characters upstream, so
 *  this reads the text rather than parsing the document. */
function sentenceFrom(body: string): string {
  if (!body.startsWith("{") && !body.startsWith("[")) return body;
  const found = [...body.matchAll(/"(?:message|Message|detail)"\s*:\s*"((?:[^"\\]|\\.)*)/g)].map((match) => unescapeJson(match[1]!)).filter(Boolean);
  // OpenRouter wraps the upstream provider's message: the outer one says only that it failed.
  const specific = found.find((text) => !/^provider returned error$/i.test(text));
  return (specific ?? found[0] ?? "").trim();
}

function unescapeJson(text: string): string {
  try { return JSON.parse(`"${text}"`) as string; } catch { return text; }
}

const NETWORK = /fetch failed|network|socket hang up|ECONN|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|UND_ERR|other side closed|premature close|connection error|certificate/i;

export function describeRunProblem(message: string, context: RunProblemContext = {}): RunProblem {
  const { status, text } = parse(message);
  const provider = context.subscription ? PLAN_NAMES[context.provider ?? ""] ?? "ChatGPT" : PROVIDER_NAMES[context.provider ?? ""] ?? "the provider";
  const Provider = provider === "the provider" ? "The provider" : provider;
  const model = context.model ? `${context.model}` : "this model";
  const all = `${message}\n${text}`;
  const problem = (kind: RunProblemKind, title: string, detail: string, actions: RunProblemAction[]): RunProblem => {
    const shown = `${title} ${detail}`;
    return { kind, title, detail, actions, ...(message.trim() && !shown.includes(message.trim()) ? { raw: message.trim() } : {}) };
  };

  if (/^session spend is \$/i.test(message)) return problem("spend_limit", "Spending limit reached", message, ["spend_limit"]);
  if (/no api key|credentials are not configured/i.test(message)) {
    return problem("credentials", context.provider === "bedrock" ? "AWS credentials needed" : `No API key for ${provider}`, "Add one in Settings to start chatting.", ["api_key", "model"]);
  }
  if (/^Antigravity CLI is not installed/.test(message)) {
    return problem("credentials", "Antigravity CLI is not installed", "Gemini with a Google account runs through Google's Antigravity CLI. Install it from Settings, or switch Gemini to an API key.", ["set_up"]);
  }
  if (/^Codex was not found on this computer/.test(message)) {
    return problem("credentials", "Codex is not installed", "ChatGPT plans run through OpenAI's Codex. Install the Codex CLI or the Codex VS Code extension, or give its location in the setting blacksite.chatgpt.codexPath.", ["set_up"]);
  }
  if (/^Codex could not start/.test(message)) return problem("credentials", "Codex could not start", message, ["set_up"]);
  if (/^Antigravity could not switch to the model/.test(message)) {
    return problem("model", `Antigravity doesn't offer ${model} to this account`, "Choose one of the models your Google account has.", ["model"]);
  }
  if (/^Antigravity is not signed in/.test(message) || (context.subscription && context.provider === "gemini" && status === 401)) {
    return problem("credentials", "Sign in to Google", "Antigravity needs you to sign in with your Google account before it can answer.", ["sign_in"]);
  }
  if (/sign in with chatgpt|not signed in/i.test(message) || (context.subscription && (status === 401 || /unauthorized|token.*expired/i.test(all)))) {
    return problem("credentials", "Sign in to ChatGPT", "Blacksite needs you to sign in again before it can use your plan.", ["sign_in"]);
  }
  if (/usage limit|usage_limit|plan limit/i.test(all) || (context.subscription && context.provider === "gemini" && /quota|RESOURCE_EXHAUSTED|resource exhausted/i.test(all))) {
    return problem("usage_limit", `${Provider} usage limit reached`, text || "Your plan's allowance is used up for now.", ["model", "continue"]);
  }
  // Google words every limit, per minute as well as per day, as a used-up quota and a billing matter.
  if (status === 429 && context.provider === "gemini") {
    return problem("rate_limit", `${Provider} is limiting requests`, "You have reached a per-minute or a daily limit of your key. Wait a minute, then continue, or choose another model.", ["continue", "model"]);
  }
  if (status === 402 || /insufficient[ _](?:credits?|quota|funds|balance)|credit balance|exceeded your current quota|payment required|more credits/i.test(all)) {
    return problem("billing", `Your ${provider === "the provider" ? "provider" : provider} account is out of credit`, "Add credit with the provider, or switch to another model.", ["continue", "model"]);
  }
  if (/context window|context length|maximum context|prompt is too long|prompt tokens limit|too many tokens/i.test(all)) {
    return problem("too_long", "This conversation is too long for the model", "Start a new chat, or switch to a model with a larger context window.", ["new_chat", "model"]);
  }
  if (status === 401 || /invalid[ _-]?(?:x-)?api[ _-]?key|API_KEY_INVALID|api key (?:not valid|expired)|incorrect api key|authentication_error|UnrecognizedClient|InvalidSignature|security token.*(?:invalid|expired)|ExpiredToken/i.test(all)) {
    return problem("credentials", `${Provider} didn't accept your ${context.provider === "bedrock" ? "AWS credentials" : "API key"}`, "It may be mistyped, expired or revoked.", ["api_key"]);
  }
  if (status === 404 || /model_not_found|model[^.]{0,80}(?:not found|does not exist|is not available|not supported)|not a valid model|no endpoints found/i.test(all)) {
    return problem("model", `${Provider} doesn't offer ${model} to this account`, text || "Choose another model to carry on.", ["model"]);
  }
  if (status === 403) return problem("model", `Your account can't use ${model}`, text || `${Provider} refused access.`, ["model", "api_key"]);
  if (status === 429 || /rate.?limit|too many requests|throttl/i.test(all)) {
    return problem("rate_limit", `${Provider} is limiting requests`, "Blacksite tried several times. Wait a minute, then continue.", ["continue", "model"]);
  }
  if ((status && status >= 500) || /overloaded|unavailable|internal server|server_error|internal_error/i.test(all)) {
    return problem("overloaded", `${Provider} is having trouble`, "Blacksite tried several times. Your conversation is saved; continue when it recovers.", ["continue", "model"]);
  }
  if (/idle timeout|timed out|timeout/i.test(all)) {
    return problem("timeout", `${Provider} stopped responding`, "Your conversation is saved. You can continue from here.", ["continue", "model"]);
  }
  if (NETWORK.test(all)) {
    return problem("network", `Couldn't reach ${provider}`, "Check your connection, VPN or proxy, then continue.", ["continue"]);
  }
  if (/without a valid terminal event|stream ended|incomplete event|no response body|finish_reason "error"/i.test(all)) {
    return problem("incomplete", "The reply was cut short", `${Provider} ended it before it was complete. You can continue from here.`, ["continue", "model"]);
  }
  if (status) return problem("rejected", `${Provider} rejected the request`, text || `It answered with status ${status}.`, ["model", "continue"]);
  return problem("unknown", "The run stopped", text || "Something went wrong.", ["continue"]);
}
