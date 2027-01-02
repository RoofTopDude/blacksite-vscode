import type { Cell, ReadResult } from "./types.js";

const field = (value: Cell): string => {
  if (value === null) return "";
  const text = String(value);
  // Quoted when empty, so that it differs from NULL.
  return text === "" || /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

export const toCsv = ({ columns, rows }: Pick<ReadResult, "columns" | "rows">): string =>
  [columns.map((column) => field(column.name)), ...rows.map((row) => row.map(field))].map((line) => `${line.join(",")}\r\n`).join("");
