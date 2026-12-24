import path from "path";

/** A command's identity: its file name, lowercased, without a Windows executable extension. */
export function normalizeCommandName(command: string): string {
  return path.basename(String(command || "").replace(/\\/g, "/")).toLowerCase().replace(/\.(exe|cmd|bat|com|ps1)$/i, "");
}

export function hasExecutablePath(command: string): boolean {
  const raw = String(command ?? "").trim();
  return path.isAbsolute(raw) || /[/\\]/.test(raw);
}
