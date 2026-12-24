/* Turning the chat page's state into text and back.

   Blacksite's pages share one view, so leaving the chat unloads it. The page hands its state to the
   host on the way out and gets it back on return (src/chat/page-handoff.ts). Plain JSON would lose
   what the model relies on: `byId` and `turns` must hold the same Turn objects, `toolCalls` is a
   Map, and an absent value is not a null one. So objects are written to a table once each and
   referred to by number. */

/** A value in the table: a plain JSON primitive, or one of these. */
type Encoded = string | number | boolean | null | { r: number } | { u: 1 } | { n: string };
type Row = { a: Encoded[] } | { o: Record<string, Encoded> } | { m: [Encoded, Encoded][] } | { s: Encoded[] };

export function encodePageState(value: unknown): string {
  const rows: Row[] = [];
  const seen = new Map<object, number>();
  const encode = (item: unknown): Encoded => {
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    if (typeof item === "number") return Number.isFinite(item) ? item : { n: String(item) };
    // Functions and symbols have no meaning in the next page either.
    if (typeof item !== "object") return { u: 1 };
    const known = seen.get(item);
    if (known !== undefined) return { r: known };
    const at = rows.length;
    seen.set(item, at);
    rows.push({ a: [] }); // holds the place, so something that refers back to this can be written
    rows[at] = Array.isArray(item) ? { a: item.map(encode) }
      : item instanceof Map ? { m: [...item].map(([key, entry]) => [encode(key), encode(entry)]) }
        : item instanceof Set ? { s: [...item].map(encode) }
          : { o: Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, encode(entry)])) };
    return { r: at };
  };
  const root = encode(value);
  return JSON.stringify({ root, rows });
}

/** Undefined when the text is not something `encodePageState` wrote. */
export function decodePageState(text: string): unknown {
  let parsed: { root: Encoded; rows: Row[] };
  try { parsed = JSON.parse(text) as typeof parsed; } catch { return undefined; }
  if (!parsed || !Array.isArray(parsed.rows)) return undefined;
  const { rows } = parsed;
  const made: unknown[] = rows.map((row) => "a" in row ? [] : "m" in row ? new Map() : "s" in row ? new Set() : {});
  const decode = (item: Encoded): unknown => {
    if (item === null || typeof item !== "object") return item;
    if ("r" in item) return made[item.r];
    return "n" in item ? Number(item.n) : undefined;
  };
  rows.forEach((row, at) => {
    const target = made[at];
    if ("a" in row) (target as unknown[]).push(...row.a.map(decode));
    else if ("m" in row) for (const [key, entry] of row.m) (target as Map<unknown, unknown>).set(decode(key), decode(entry));
    else if ("s" in row) for (const entry of row.s) (target as Set<unknown>).add(decode(entry));
    else for (const [key, entry] of Object.entries(row.o)) (target as Record<string, unknown>)[key] = decode(entry);
  });
  return decode(parsed.root);
}
