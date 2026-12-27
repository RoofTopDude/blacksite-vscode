/* Reads the TOML that Codex keeps its MCP servers in (~/.codex/config.toml).
 *
 * Read-only and tolerant: a line it cannot make sense of is skipped, so an unrelated setting in
 * the same file never hides the servers. Dates are returned as text, which no server field uses. */

type Table = Record<string, unknown>;

class Reader {
  at = 0;
  constructor(readonly text: string) {}

  /** Skip blanks and comments, and line breaks too inside brackets. */
  skip(lines: boolean): void {
    for (;;) {
      const char = this.text[this.at];
      if (char === " " || char === "\t" || (lines && (char === "\n" || char === "\r"))) this.at += 1;
      else if (char === "#") while (this.at < this.text.length && this.text[this.at] !== "\n") this.at += 1;
      else return;
    }
  }

  nextLine(): void {
    while (this.at < this.text.length && this.text[this.at] !== "\n") this.at += 1;
    this.at += 1;
  }

  take(char: string): boolean {
    if (!this.text.startsWith(char, this.at)) return false;
    this.at += char.length;
    return true;
  }

  expect(char: string): void {
    if (!this.take(char)) throw new SyntaxError(`expected ${char}`);
  }

  key(): string[] {
    const path: string[] = [];
    do {
      this.skip(false);
      const quote = this.text[this.at];
      if (quote === "\"" || quote === "'") path.push(this.string());
      else {
        const bare = /^[\w-]+/.exec(this.text.slice(this.at, this.at + 200))?.[0];
        if (!bare) throw new SyntaxError("expected a key");
        this.at += bare.length;
        path.push(bare);
      }
      this.skip(false);
    } while (this.take("."));
    return path;
  }

  string(): string {
    const quote = this.text[this.at]!;
    const long = this.text.startsWith(quote.repeat(3), this.at);
    const end = long ? quote.repeat(3) : quote;
    this.at += end.length;
    if (long && this.text[this.at] === "\r") this.at += 1;
    if (long && this.text[this.at] === "\n") this.at += 1;
    let out = "";
    while (!this.text.startsWith(end, this.at)) {
      const char = this.text[this.at++];
      if (char === undefined || (char === "\n" && !long)) throw new SyntaxError("unterminated string");
      if (char !== "\\" || quote === "'") { out += char; continue; }
      const escaped = this.text[this.at++] ?? "";
      const digits = escaped === "u" ? 4 : escaped === "U" ? 8 : 0;
      if (digits) {
        out += String.fromCodePoint(parseInt(this.text.slice(this.at, this.at + digits), 16));
        this.at += digits;
      } else if (/\s/.test(escaped)) while (/\s/.test(this.text[this.at] ?? "")) this.at += 1;
      else out += ({ n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", e: "\x1b" } as Record<string, string>)[escaped] ?? escaped;
    }
    this.at += end.length;
    return out;
  }

  value(): unknown {
    this.skip(false);
    const char = this.text[this.at];
    if (char === "\"" || char === "'") return this.string();
    if (this.take("[")) {
      const items: unknown[] = [];
      for (this.skip(true); !this.take("]"); this.skip(true)) {
        items.push(this.value());
        this.skip(true);
        if (!this.take(",")) { this.expect("]"); break; }
      }
      return items;
    }
    if (this.take("{")) {
      const table: Table = Object.create(null) as Table;
      for (this.skip(true); !this.take("}"); this.skip(true)) {
        this.pair(table);
        this.skip(true);
        if (!this.take(",")) { this.expect("}"); break; }
      }
      return table;
    }
    const word = /^[^\s,\]}#]+/.exec(this.text.slice(this.at, this.at + 200))?.[0];
    if (!word) throw new SyntaxError("expected a value");
    this.at += word.length;
    if (word === "true" || word === "false") return word === "true";
    const number = Number(word.replace(/_/g, ""));
    return Number.isNaN(number) ? word : number;
  }

  pair(into: Table): void {
    const path = this.key();
    this.expect("=");
    const value = this.value();
    const table = tableAt(into, path.slice(0, -1));
    table[path[path.length - 1]!] = value;
  }
}

/** The table at `path`, made if it is not there. In a list of tables, the last one. */
function tableAt(root: Table, path: string[]): Table {
  let table = root;
  for (const key of path) {
    const next = table[key];
    const inner = Array.isArray(next) ? next[next.length - 1] : next;
    if (inner && typeof inner === "object") table = inner as Table;
    else table = table[key] = Object.create(null) as Table;
  }
  return table;
}

export function parseToml(text: string): Table {
  const root: Table = Object.create(null) as Table;
  const reader = new Reader(text.replace(/^\uFEFF/, ""));
  let current = root;
  while (reader.at < reader.text.length) {
    reader.skip(true);
    if (reader.at >= reader.text.length) break;
    try {
      if (reader.take("[")) {
        const list = reader.take("[");
        const path = reader.key();
        reader.expect(list ? "]]" : "]");
        if (list) {
          const parent = tableAt(root, path.slice(0, -1));
          const name = path[path.length - 1]!;
          current = Object.create(null) as Table;
          if (Array.isArray(parent[name])) (parent[name] as unknown[]).push(current);
          else parent[name] = [current];
        } else current = tableAt(root, path);
      } else reader.pair(current);
    } catch { /* not something this reader knows; the next line may be */ }
    reader.nextLine();
  }
  return root;
}
