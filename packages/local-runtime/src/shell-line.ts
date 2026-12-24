/* Splits a shell command line (`bash -lc "…"`, `cmd /c …`, a package.json script) into the simple
 * commands it runs, so each can be judged on its own.
 *
 * Only lines whose meaning is plain from the text are split. Anything the shell would compute —
 * variables, substitutions, loops, groups — makes the line opaque: the caller then treats it as a
 * program it cannot see into, never as a harmless one.
 */
import os from "os";
import path from "path";
import { isWithinWorkspace } from "./path-policy.js";

export type ShellDialect = "posix" | "cmd" | "powershell";

export interface SimpleCommand {
  words: string[];
  /** Where it runs, after any `cd` before it. */
  cwd: string;
  /** Environment assignments in front of it (`CI=1 npm test`). */
  env: Record<string, string>;
  /** Files its output is redirected into. */
  writes: string[];
  /** Files its input is redirected from. */
  reads: string[];
  /** It reads the previous command's output. */
  piped: boolean;
}

export type ShellLine = { opaque: false; commands: SimpleCommand[] } | { opaque: true };

const OPAQUE: ShellLine = { opaque: true };
const KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac", "function", "select", "eval", "source", ".", "!", "{", "}", "[[", "foreach", "param", "try", "trap", "alias", "set", "setlocal", "goto", "call"]);
const NULL_DEVICES = new Set(["/dev/null", "nul", "$null"]);

interface Token { text: string; op?: true; quoted?: true }

function tokenize(line: string, dialect: ShellDialect): Token[] | null {
  const tokens: Token[] = [];
  let word = "";
  let open = false; // a word has started (possibly an empty quoted one)
  let quoted = false;
  const flush = (): void => {
    if (open) tokens.push({ text: word, ...(quoted ? { quoted: true as const } : {}) });
    word = ""; open = false; quoted = false;
  };
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i]!;
    const next = line[i + 1];
    if (c === "'" && dialect !== "cmd") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) return null;
      word += line.slice(i + 1, end); open = true; quoted = true; i = end; continue;
    }
    if (c === '"') {
      open = true; quoted = true;
      let closed = false;
      for (i += 1; i < line.length; i += 1) {
        const q = line[i]!;
        if (q === '"') { closed = true; break; }
        if (dialect === "posix" && q === "\\" && /["\\$`]/.test(line[i + 1] ?? "")) { word += line[i + 1]; i += 1; continue; }
        if (dialect !== "cmd" && (q === "$" || q === "`")) return null;
        if (dialect === "cmd" && q === "%") return null;
        word += q;
      }
      if (!closed) return null;
      continue;
    }
    if (c === "\\" && dialect === "posix") {
      if (next === undefined) return null;
      if (next !== "\n") { word += next; open = true; quoted = true; }
      i += 1; continue;
    }
    if (dialect === "cmd" ? c === "%" || c === "^" || c === "!" : c === "$" || c === "`") return null;
    if (/[(){}]/.test(c)) return null;
    if (dialect === "powershell" && /[@[\]]/.test(c)) return null;
    if (c === "#" && !open && dialect !== "cmd") { while (i < line.length && line[i] !== "\n") i += 1; i -= 1; continue; }
    if (c === "\n" || (c === ";" && dialect !== "cmd")) { flush(); tokens.push({ text: ";", op: true }); continue; }
    if (/\s/.test(c)) { flush(); continue; }
    if (c === "&" && next === ">" && dialect === "posix") { flush(); tokens.push({ text: "&>", op: true }); i += 1; continue; }
    if (c === "&" || c === "|") {
      flush();
      if (next === c) { tokens.push({ text: c + c, op: true }); i += 1; } else tokens.push({ text: c, op: true });
      continue;
    }
    if (c === ">" || c === "<") {
      // A digit directly before the arrow is a descriptor (`2>`), not a word.
      const descriptor = open && !quoted && /^\d$/.test(word);
      if (descriptor) { word = ""; open = false; } else flush();
      if (c === "<" && next === "<") return null; // here-document
      if (next === c) i += 1;
      if (line[i + 1] === "&") {
        const target = /^&(\d|-)/.exec(line.slice(i + 1));
        if (!target) return null;
        i += target[0].length; continue; // `2>&1`
      }
      tokens.push({ text: c, op: true });
      continue;
    }
    word += c; open = true;
  }
  flush();
  return tokens;
}

/** `/c/Users/x` as Git Bash writes it, and `~`, as the paths they mean. */
function shellPath(text: string, platform: NodeJS.Platform): string | null {
  if (text === "~" || /^~[\\/]/.test(text)) return path.join(os.homedir(), text.slice(1));
  if (text.startsWith("~")) return null;
  const drive = platform === "win32" ? /^\/([A-Za-z])(\/.*)?$/.exec(text) : null;
  return drive ? `${drive[1]!.toUpperCase()}:${drive[2] ?? "/"}` : text;
}

export function parseShellLine(
  line: string,
  options: { dialect: ShellDialect; cwd: string; workspaceRoot?: string; platform?: NodeJS.Platform },
): ShellLine {
  const platform = options.platform ?? process.platform;
  const tokens = tokenize(line, options.dialect);
  if (!tokens) return OPAQUE;
  const commands: SimpleCommand[] = [];
  let cwd = options.cwd;
  let index = 0;
  let piped = false;
  while (index < tokens.length) {
    const command: SimpleCommand = { words: [], cwd, env: {}, writes: [], reads: [], piped };
    let separator = "";
    for (; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      if (token.op && [">", "<", "&>"].includes(token.text)) {
        const target = tokens[index + 1];
        if (!target || target.op) return OPAQUE;
        index += 1;
        if (NULL_DEVICES.has(target.text.toLowerCase())) continue;
        const resolved = shellPath(target.text, platform);
        if (resolved === null) return OPAQUE;
        (token.text === "<" ? command.reads : command.writes).push(resolved);
        continue;
      }
      if (token.op) { separator = token.text; index += 1; break; }
      const assignment = command.words.length === 0 && options.dialect === "posix" ? /^([A-Za-z_]\w*)=(.*)$/s.exec(token.text) : null;
      if (assignment) { command.env[assignment[1]!] = assignment[2]!; continue; }
      if (command.words.length === 0 && !token.quoted && KEYWORDS.has(token.text.toLowerCase())) return OPAQUE;
      const resolved = token.quoted ? token.text : shellPath(token.text, platform);
      if (resolved === null) return OPAQUE;
      command.words.push(resolved);
    }
    piped = separator === "|";
    if (command.words.length === 0) {
      if (command.writes.length || command.reads.length || Object.keys(command.env).length) return OPAQUE;
      continue;
    }
    const base = command.words[0]!.toLowerCase();
    if (base === "cd" || base === "pushd" || base === "chdir" || base === "set-location") {
      const target = command.words.slice(1).filter((word) => word.toLowerCase() !== "/d");
      if (target.length !== 1 || target[0]!.startsWith("-") || piped || command.piped) return OPAQUE;
      const next = path.resolve(cwd, target[0]!);
      if (options.workspaceRoot && !isWithinWorkspace(options.workspaceRoot, next)) return OPAQUE;
      cwd = next;
      continue;
    }
    commands.push(command);
  }
  return { opaque: false, commands };
}
