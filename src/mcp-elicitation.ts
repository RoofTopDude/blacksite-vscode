/* Puts an MCP server's questions to the user ("elicitation" in the protocol).
 *
 * The server is a third party and so is its wording. Every step names the server, nothing is
 * answered or opened without the user choosing to, and a page is opened only after its whole
 * address has been shown. The agent never sees a question or its answer. */

import * as vscode from "vscode";
import type { McpElicitation, McpElicitationAnswer } from "@blacksite/local-runtime";

/** How long a question may stay open. The tool call behind it waits as long. */
const ANSWER_TIMEOUT_MS = 5 * 60_000;
const MAX_MESSAGE_CHARS = 600;
const MAX_FIELDS = 20;
/** The protocol forbids servers to ask for these in a form; some will anyway. */
const CREDENTIAL = /(password|passwd|passcode|secret|token|api[-_ ]?key|credential|private[-_ ]?key|\bpin\b|\bcvv\b)/i;

type Value = string | number | boolean | string[];
interface Choice { value: string; label: string }

export interface ElicitationField {
  name: string;
  title: string;
  description?: string;
  kind: "text" | "number" | "integer" | "boolean" | "choice" | "choices";
  required: boolean;
  choices: Choice[];
  default?: Value;
  schema: Record<string, unknown>;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/** One line, of bounded length: a notification is no place for a server's essay. */
function plain(text: string, max = MAX_MESSAGE_CHARS): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

/** The choices of an enumeration, in any of the ways the protocol has had of writing one. */
function choicesOf(schema: Record<string, unknown>): Choice[] {
  const titled = schema["oneOf"] ?? schema["anyOf"];
  if (Array.isArray(titled)) {
    return titled.flatMap((item) => {
      const value = str(record(item)["const"]);
      return value ? [{ value, label: str(record(item)["title"]) ?? value }] : [];
    });
  }
  const names = Array.isArray(schema["enumNames"]) ? schema["enumNames"] : [];
  return Array.isArray(schema["enum"])
    ? schema["enum"].flatMap((value, index) => (typeof value === "string" ? [{ value, label: str(names[index]) ?? value }] : []))
    : [];
}

export function elicitationFields(schema: Record<string, unknown> | undefined): ElicitationField[] {
  const required = Array.isArray(schema?.["required"]) ? schema["required"] : [];
  return Object.entries(record(schema?.["properties"])).slice(0, MAX_FIELDS).map(([name, raw]) => {
    const property = record(raw);
    const type = property["type"];
    const choices = choicesOf(type === "array" ? record(property["items"]) : property);
    const kind = type === "array" ? "choices"
      : choices.length ? "choice"
        : type === "boolean" || type === "integer" || type === "number" ? type : "text";
    const fallback = property["default"];
    return {
      name, kind, choices, schema: property,
      title: plain(str(property["title"]) ?? name, 80),
      ...(str(property["description"]) ? { description: plain(str(property["description"])!, 300) } : {}),
      required: required.includes(name),
      ...(["string", "number", "boolean"].includes(typeof fallback) || Array.isArray(fallback) ? { default: fallback as Value } : {}),
    };
  });
}

/** What is wrong with an answer typed for a field, or undefined when it will do. */
export function answerProblem(field: ElicitationField, typed: string): string | undefined {
  const text = typed.trim();
  if (!text) return field.required ? "An answer is needed here." : undefined;
  const limit = (key: string): number | undefined => (typeof field.schema[key] === "number" ? field.schema[key] as number : undefined);
  if (field.kind === "number" || field.kind === "integer") {
    const value = Number(text);
    if (!Number.isFinite(value)) return "This has to be a number.";
    if (field.kind === "integer" && !Number.isInteger(value)) return "This has to be a whole number.";
    const [min, max] = [limit("minimum"), limit("maximum")];
    if (min !== undefined && value < min) return `The smallest value is ${min}.`;
    if (max !== undefined && value > max) return `The largest value is ${max}.`;
    return undefined;
  }
  const [min, max] = [limit("minLength"), limit("maxLength")];
  if (min !== undefined && typed.length < min) return `At least ${min} characters.`;
  if (max !== undefined && typed.length > max) return `At most ${max} characters.`;
  const invalidDate = Number.isNaN(Date.parse(text));
  switch (field.schema["format"]) {
    case "email": return /^[^\s@]+@[^\s@]+$/.test(text) ? undefined : "This has to be an email address.";
    case "uri": return URL.canParse(text) ? undefined : "This has to be a full address, such as https://example.com.";
    case "date": return /^\d{4}-\d{2}-\d{2}$/.test(text) && !invalidDate ? undefined : "Write the date as YYYY-MM-DD.";
    case "date-time": return /^\d{4}-\d{2}-\d{2}T/.test(text) && !invalidDate ? undefined : "Write the time as YYYY-MM-DDThh:mm:ssZ.";
    default: return undefined;
  }
}

/** An address a server may send the user to: encrypted, or on this computer. */
export function safePageUrl(value: string): URL | undefined {
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  if (url.username || url.password) return undefined;
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return url.protocol === "https:" || (url.protocol === "http:" && local) ? url : undefined;
}

class Cancelled extends Error {}

/** Ask about one field. Undefined leaves an optional one out. */
async function askField(field: ElicitationField, title: string, token: vscode.CancellationToken): Promise<Value | undefined> {
  const note = CREDENTIAL.test(`${field.name} ${field.title}`) ? " Servers must not ask for passwords or keys this way. Only answer if you are sure." : "";
  const prompt = `${field.description ?? field.title}${note}`;
  if (field.kind === "boolean" || field.kind === "choice" || field.kind === "choices") {
    const choices = field.kind === "boolean" ? [{ value: "true", label: "Yes" }, { value: "false", label: "No" }] : field.choices;
    const preset = new Set([field.default ?? []].flat().map(String));
    const items = choices.map((choice) => ({ label: choice.label, value: choice.value as string | undefined, picked: preset.has(choice.value), description: preset.has(choice.value) ? "suggested" : undefined }));
    if (field.kind === "choices") {
      const [min, max] = [Number(field.schema["minItems"] ?? (field.required ? 1 : 0)), Number(field.schema["maxItems"] ?? Infinity)];
      for (let hint = ""; ; hint = ` Pick ${max < Infinity ? `${min} to ${max}` : `at least ${min}`}.`) {
        const picked = await vscode.window.showQuickPick(items, { title, placeHolder: prompt + hint, canPickMany: true, ignoreFocusOut: true }, token);
        if (!picked) throw new Cancelled();
        if (!picked.length && !field.required) return undefined;
        if (picked.length >= min && picked.length <= max) return picked.map((item) => item.value!);
      }
    }
    if (!field.required) items.push({ label: "Leave out", value: undefined, picked: false, description: undefined });
    // The suggested choice first, where Enter takes it.
    items.sort((a, b) => Number(b.picked) - Number(a.picked));
    const picked = await vscode.window.showQuickPick(items, { title, placeHolder: prompt, ignoreFocusOut: true }, token);
    if (!picked) throw new Cancelled();
    return field.kind === "boolean" && picked.value !== undefined ? picked.value === "true" : picked.value;
  }
  const typed = await vscode.window.showInputBox({
    title,
    prompt: `${prompt}${field.required ? "" : " Leave empty to skip."}`,
    value: field.default === undefined ? "" : String(field.default),
    password: !!note,
    ignoreFocusOut: true,
    validateInput: (value) => answerProblem(field, value),
  }, token);
  if (typed === undefined) throw new Cancelled();
  if (!typed.trim()) return undefined;
  return field.kind === "text" ? typed : Number(typed);
}

async function answerForm(request: McpElicitation, token: vscode.CancellationToken): Promise<McpElicitationAnswer> {
  const fields = elicitationFields(request.schema);
  const go = fields.length ? "Answer" : "Accept";
  const choice = await vscode.window.showInformationMessage(`The MCP server "${request.server}" asks: ${plain(request.message) || "for more information."}`, go, "Decline");
  if (choice !== go) return { action: choice === "Decline" ? "decline" : "cancel" };
  const content: NonNullable<McpElicitationAnswer["content"]> = {};
  for (const [index, field] of fields.entries()) {
    if (token.isCancellationRequested) return { action: "cancel" };
    const value = await askField(field, `${request.server}: ${field.title}${fields.length > 1 ? ` (${index + 1} of ${fields.length})` : ""}`, token);
    if (value !== undefined) content[field.name] = value;
  }
  return { action: "accept", content };
}

async function answerPage(request: McpElicitation, token: vscode.CancellationToken): Promise<McpElicitationAnswer> {
  const url = safePageUrl(request.url ?? "");
  if (!url) {
    void vscode.window.showWarningMessage(`The MCP server "${request.server}" asked to open an address that is not secure. It was not opened.`);
    return { action: "decline" };
  }
  const choice = await vscode.window.showWarningMessage(
    `Open a page at ${url.host} for the MCP server "${request.server}"?`,
    { modal: true, detail: `${plain(request.message)}\n\n${url.href}\n\nWhat you enter there goes to that site, not to Blacksite or the agent.` },
    "Open page", "Decline",
  );
  if (choice !== "Open page") return { action: choice === "Decline" ? "decline" : "cancel" };
  if (token.isCancellationRequested || !await vscode.env.openExternal(vscode.Uri.parse(url.href, true))) return { action: "cancel" };
  const done = await vscode.window.showInformationMessage(`Finish in your browser, then continue. "${request.server}" is waiting.`, "Continue", "Cancel");
  return { action: done === "Continue" ? "accept" : "cancel" };
}

let queue: Promise<unknown> = Promise.resolve();

/** Ask one question at a time, and give up on it when the call behind it ends. */
export function askMcpQuestion(request: McpElicitation, signal: AbortSignal): Promise<McpElicitationAnswer> {
  const turn = queue.then(async (): Promise<McpElicitationAnswer> => {
    if (signal.aborted) return { action: "cancel" };
    const source = new vscode.CancellationTokenSource();
    let stop = (): void => undefined;
    // A notification cannot be taken back, so the wait for it is what ends.
    const stopped = new Promise<McpElicitationAnswer>((resolve) => { stop = () => { source.cancel(); resolve({ action: "cancel" }); }; });
    const timer = setTimeout(stop, ANSWER_TIMEOUT_MS);
    signal.addEventListener("abort", stop, { once: true });
    const asked = (request.url ? answerPage(request, source.token) : answerForm(request, source.token))
      .catch((error: unknown): McpElicitationAnswer => {
        if (error instanceof Cancelled) return { action: "cancel" };
        throw error;
      });
    try { return await Promise.race([asked, stopped]); } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      source.dispose();
    }
  });
  queue = turn.catch(() => undefined);
  return turn;
}
