/*
 * Tells the relationship detectors which parts of a source file are code.
 *
 * The detectors are regular expressions over file text. Without this, a commented-out `fetch`,
 * an `@Get()` in a doc comment, or a sample program held in a string literal each read as a real
 * call, and each becomes a link between two services that do not talk to each other.
 *
 * This is a lexer for comments and string literals only, not a parser. It errs towards calling
 * something code: a quote that never closes ends at its line, so a misread cannot hide the rest
 * of a file.
 */

export interface SourceRegions {
  /** The file with every comment replaced by spaces. Offsets and line breaks are unchanged. */
  code: string;
  /** Whether an offset lies inside a string literal, past its opening quote. Always false for
   *  files whose strings carry the configuration itself (YAML, JSON, Terraform, shell). */
  inString(offset: number): boolean;
}

interface Dialect {
  /** Line comment openers. */
  line: readonly string[];
  /** `#` opens a comment only at the start of a line or after a space. */
  hashAfterSpace?: boolean;
  /** `#[` opens an attribute (PHP 8), not a comment. */
  attributes?: boolean;
  block?: boolean;
  html?: boolean;
  /** Quote characters whose literal may hold `\` escapes and ends at its line. */
  quotes: string;
  /** `'` is a character literal here, so a lone one (a Rust lifetime) opens nothing. */
  charQuote?: boolean;
  triple?: boolean;
  /** Template literals with `${…}` interpolation. */
  template?: boolean;
  /** Go's backtick raw string. */
  rawBacktick?: boolean;
  regex?: boolean;
  /** Strings here are program text, so a call written inside one is not a call. */
  program?: boolean;
}

const JS: Dialect = { line: ["//"], block: true, quotes: `"'`, template: true, regex: true, program: true };
const C_LIKE: Dialect = { line: ["//"], block: true, quotes: `"`, charQuote: true, triple: true, program: true };
const HASH: Dialect = { line: ["#"], hashAfterSpace: true, quotes: `"'` };

const DIALECTS: Readonly<Record<string, Dialect>> = {
  js: JS, jsx: JS, mjs: JS, cjs: JS, ts: JS, tsx: JS, mts: JS, cts: JS,
  vue: { ...JS, html: true }, svelte: { ...JS, html: true }, astro: { ...JS, html: true },
  java: C_LIKE, kt: C_LIKE, kts: C_LIKE, scala: C_LIKE, swift: C_LIKE,
  cs: C_LIKE, rs: C_LIKE,
  go: { ...C_LIKE, triple: false, rawBacktick: true },
  php: { line: ["//", "#"], attributes: true, block: true, quotes: `"'`, program: true },
  py: { line: ["#"], quotes: `"'`, triple: true, program: true },
  rb: { line: ["#"], quotes: `"'`, program: true },
  gd: { line: ["#"], quotes: `"'`, triple: true, program: true },
  sh: HASH, bash: HASH, zsh: HASH, yml: HASH, yaml: HASH, toml: HASH,
  tf: { ...HASH, line: ["#", "//"], block: true },
  tfvars: { ...HASH, line: ["#", "//"], block: true },
  hcl: { ...HASH, line: ["#", "//"], block: true },
  proto: { line: ["//"], block: true, quotes: `"'` },
  sql: { line: ["--"], block: true, quotes: `"'` },
  graphql: { line: ["#"], quotes: `"`, triple: true },
  graphqls: { line: ["#"], quotes: `"`, triple: true },
  gql: { line: ["#"], quotes: `"`, triple: true },
};

type Range = readonly [start: number, end: number];

/** After these, a `/` starts a regular expression rather than dividing. `<` and `>` are left out
 *  on purpose: in JSX they are tags. */
const BEFORE_REGEX = new Set(["", "(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "~", "^"]);
const KEYWORD_BEFORE_REGEX = /(?:^|[^\w$.])(?:return|typeof|case|of|in|new|delete|void|throw|yield|await|else|do|instanceof)$/;

/** The offset after the regex literal that opens at `start`, or -1 when this line holds none. */
function regexEnd(text: string, start: number): number {
  let inClass = false;
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\n") return -1;
    if (ch === "\\") i += 1;
    else if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) return i + 1;
  }
  return -1;
}

/** The offset after a quoted literal opening at `start`; an unclosed one ends with its line. */
function quoteEnd(text: string, start: number, quote: string): number {
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\") i += 1;
    else if (ch === quote) return i + 1;
    else if (ch === "\n") return i;
  }
  return text.length;
}

function closing(text: string, from: number, marker: string): number {
  const at = text.indexOf(marker, from);
  return at < 0 ? text.length : at + marker.length;
}

function lex(text: string, dialect: Dialect): { comments: Range[]; strings: Range[] } {
  const comments: Range[] = [];
  const strings: Range[] = [];
  /* One entry per open `${`, counting the braces opened inside it. */
  const holes: number[] = [];
  let previous = "";
  let i = 0;

  /* Reads template text from `from`, stopping after the closing backtick or at a `${`. */
  const template = (from: number): number => {
    let j = from;
    while (j < text.length) {
      if (text[j] === "\\") { j += 2; continue; }
      if (text[j] === "`") { strings.push([from - 1, j + 1]); return j + 1; }
      if (text[j] === "$" && text[j + 1] === "{") { strings.push([from - 1, j + 1]); holes.push(0); return j + 2; }
      j += 1;
    }
    strings.push([from - 1, text.length]);
    return text.length;
  };

  while (i < text.length) {
    const ch = text[i]!;
    if (dialect.html && text.startsWith("<!--", i)) {
      const end = closing(text, i + 4, "-->");
      comments.push([i, end]);
      i = end;
      continue;
    }
    if (dialect.block && ch === "/" && text[i + 1] === "*") {
      const end = closing(text, i + 2, "*/");
      comments.push([i, end]);
      i = end;
      continue;
    }
    const opener = dialect.line.find((marker) => text.startsWith(marker, i)
      && !(marker === "#" && dialect.hashAfterSpace && i > 0 && !/\s/.test(text[i - 1]!))
      && !(marker === "#" && dialect.attributes && text[i + 1] === "["));
    if (opener) {
      const newline = text.indexOf("\n", i);
      const end = newline < 0 ? text.length : newline;
      comments.push([i, end]);
      i = end;
      continue;
    }
    if (dialect.triple && (text.startsWith(`"""`, i) || text.startsWith(`'''`, i))) {
      const end = closing(text, i + 3, text.slice(i, i + 3));
      strings.push([i, end]);
      i = end;
      previous = ch;
      continue;
    }
    if (dialect.template && ch === "`") {
      i = template(i + 1);
      previous = "`";
      continue;
    }
    if (dialect.rawBacktick && ch === "`") {
      const end = closing(text, i + 1, "`");
      strings.push([i, end]);
      i = end;
      previous = ch;
      continue;
    }
    if (dialect.charQuote && ch === "'") {
      const literal = /^'(?:\\[^\n]{1,8}|[^\\'\n])'/.exec(text.slice(i, i + 12));
      i += literal ? literal[0].length : 1;
      previous = "'";
      continue;
    }
    if (dialect.quotes.includes(ch)) {
      const end = quoteEnd(text, i, ch);
      strings.push([i, end]);
      i = end;
      previous = ch;
      continue;
    }
    if (dialect.regex && ch === "/" && (BEFORE_REGEX.has(previous) || KEYWORD_BEFORE_REGEX.test(text.slice(Math.max(0, i - 12), i).trimEnd()))) {
      const end = regexEnd(text, i);
      if (end > 0) {
        strings.push([i, end]);
        i = end;
        previous = "/";
        continue;
      }
    }
    if (holes.length > 0) {
      if (ch === "{") holes[holes.length - 1]! += 1;
      else if (ch === "}") {
        if (holes[holes.length - 1] === 0) {
          holes.pop();
          i = template(i + 1);
          previous = "`";
          continue;
        }
        holes[holes.length - 1]! -= 1;
      }
    }
    if (!/\s/.test(ch)) previous = ch;
    i += 1;
  }
  return { comments, strings };
}

function blank(text: string, ranges: readonly Range[]): string {
  if (ranges.length === 0) return text;
  const parts: string[] = [];
  let at = 0;
  for (const [start, end] of ranges) {
    parts.push(text.slice(at, start), text.slice(start, end).replace(/[^\r\n]/g, " "));
    at = end;
  }
  parts.push(text.slice(at));
  return parts.join("");
}

const NOT_IN_STRING = (): boolean => false;

export function sourceRegions(path: string, content: string): SourceRegions {
  const dialect = DIALECTS[path.slice(path.lastIndexOf(".") + 1).toLowerCase()];
  if (!dialect) return { code: content, inString: NOT_IN_STRING };
  const { comments, strings } = lex(content, dialect);
  const code = blank(content, comments);
  if (!dialect.program) return { code, inString: NOT_IN_STRING };
  return {
    code,
    inString(offset) {
      let lo = 0;
      let hi = strings.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (strings[mid]![0] < offset) lo = mid + 1;
        else hi = mid;
      }
      const range = strings[lo - 1];
      return range !== undefined && offset < range[1] - 1;
    },
  };
}

/* Comments the import scanner reads on purpose. */
const SHELL_DIRECTIVE = /^#\s*shellcheck\s+source=/;
/** A JSDoc type import is how a plain JavaScript file states a type dependency. */
const JSDOC_TYPE_IMPORT = /@(?:type|param|returns?|typedef|template|extends|implements)\b[^\n]*\{[^}\n]*\bimport\s*\(/;

/**
 * The file as the import scanner should see it: comments blanked, and Python docstrings, which
 * often hold example imports. Other strings are left alone. An import's own path is written in
 * one, and a JavaScript template literal is sometimes a module that really is bundled and run.
 */
export function codeForImports(path: string, content: string): string {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  const dialect = DIALECTS[ext];
  if (!dialect) return content;
  const { comments, strings } = lex(content, dialect);
  const plainJs = ext === "js" || ext === "jsx" || ext === "mjs" || ext === "cjs";
  const hidden = comments.filter(([start, end]) => {
    const text = content.slice(start, end);
    return !SHELL_DIRECTIVE.test(text) && !(plainJs && JSDOC_TYPE_IMPORT.test(text));
  });
  if (ext !== "py") return blank(content, hidden);
  /* Keep the quotes, so what follows the docstring still parses as following a string. */
  const docstrings = strings
    .filter(([start]) => content.startsWith('"""', start) || content.startsWith("'''", start))
    .map(([start, end]): Range => [start + 3, Math.max(start + 3, end - 3)]);
  return blank(content, [...hidden, ...docstrings].sort((a, b) => a[0] - b[0]));
}
