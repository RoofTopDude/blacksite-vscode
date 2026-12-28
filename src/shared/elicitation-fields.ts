/** Reading a form that a server or an agent asks the user to fill in ("elicitation"). */

const MAX_FIELDS = 20;

export type Value = string | number | boolean | string[];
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
export function plain(text: string, max: number): string {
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
