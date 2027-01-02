/* A statement with its values taken out, for anything that is written to disk: the chat's saved copy,
   the activity list and the logs. Reads the text the way Postgres does, and when something is left open
   it drops the rest instead of guessing. */

const DOLLAR = /^\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/;
const WORD = /^[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/;
const NUMBER = /^(?:0[xob][\da-f_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:e[+-]?\d+)?)/i;

export function statementShape(sql: string, max = 2000): string {
  let out = "";
  let at = 0;
  const space = (): void => { if (out && !out.endsWith(" ")) out += " "; };
  while (at < sql.length) {
    const rest = sql.slice(at, at + 200);
    const char = sql[at]!;
    if (/\s/.test(char)) { space(); at++; continue; }
    if (rest.startsWith("--")) {
      const end = sql.indexOf("\n", at);
      if (end < 0) break;
      space(); at = end + 1; continue;
    }
    if (rest.startsWith("/*")) {
      let depth = 1;
      at += 2;
      while (at < sql.length && depth) {
        if (sql.startsWith("/*", at)) { depth++; at += 2; }
        else if (sql.startsWith("*/", at)) { depth--; at += 2; }
        else at++;
      }
      space(); continue;
    }
    const prefixed = /^(?:[eE]|[bBxXnN]|[uU]&)?'/.exec(rest);
    if (prefixed) {
      const escapes = /^[eE]/.test(prefixed[0]);
      at += prefixed[0].length;
      while (at < sql.length) {
        if (escapes && sql[at] === "\\") { at += 2; continue; }
        if (sql[at] !== "'") { at++; continue; }
        if (sql[at + 1] === "'") { at += 2; continue; }
        break;
      }
      at++; out += "?"; continue;
    }
    if (char === '"') {
      let end = at + 1;
      while (end < sql.length) {
        if (sql[end] !== '"') { end++; continue; }
        if (sql[end + 1] === '"') { end += 2; continue; }
        break;
      }
      out += sql.slice(at, end + 1); at = end + 1; continue;
    }
    const dollar = DOLLAR.exec(rest);
    if (dollar) {
      const end = sql.indexOf(dollar[0], at + dollar[0].length);
      out += "?";
      if (end < 0) break;
      at = end + dollar[0].length; continue;
    }
    const placeholder = /^\$\d+/.exec(rest);
    if (placeholder) { out += placeholder[0]; at += placeholder[0].length; continue; }
    const word = WORD.exec(sql.slice(at, at + 2000));
    if (word) { out += word[0]; at += word[0].length; continue; }
    const number = NUMBER.exec(rest);
    if (number) { out += "?"; at += number[0].length; continue; }
    out += char; at++;
  }
  out = out.trim().replace(/\(\s*\?(?:\s*,\s*\?)+\s*\)/g, "(?, …)");
  return out.length <= max ? out : `${out.slice(0, max - 1)}…`;
}
