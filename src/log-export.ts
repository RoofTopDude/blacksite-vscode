import * as fs from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { createGunzip } from "node:zlib";
import { Zip, ZipDeflate } from "fflate";
import { chatTag, parseLogName, type LogFile } from "./log-files.js";

/** Who the logs are about, so that it can be taken out of them. */
export interface LogIdentity { userName?: string; computer?: string; gitName?: string; gitEmail?: string }

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;

/**
 * Takes the user's name, computer, git identity and every email address out of a line. A name is
 * removed from paths whatever its length, and from running text only when it is long enough not to
 * be part of ordinary words.
 */
export function createSupportRedactor(identity: LogIdentity): (text: string) => string {
  const rules: Array<[RegExp, string]> = [[EMAIL, "<email>"]];
  const word = (value: string | undefined, label: string, least: number): void => {
    const text = value?.trim();
    if (text && text.length >= least) rules.push([new RegExp(`(?<![A-Za-z0-9])${escape(text)}(?![A-Za-z0-9])`, "gi"), label]);
  };
  if (identity.gitEmail) rules.unshift([new RegExp(escape(identity.gitEmail.trim()), "gi"), "<email>"]);
  word(identity.gitName, "<name>", 3);
  const user = identity.userName?.trim();
  if (user) {
    // Paths come with one slash, two in JSON, and either kind; Windows also has a short form.
    const forms = [escape(user), ...(user.length > 6 ? [`${escape(user.replace(/[^A-Za-z0-9]/g, "").slice(0, 6))}~\\d`] : [])];
    rules.push([new RegExp(`((?:Users|home|Documents and Settings)(?:[\\\\/]+|%5C|%2F))(?:${forms.join("|")})(?![A-Za-z0-9])`, "gi"), "$1<user>"]);
    word(user, "<user>", 4);
  }
  word(identity.computer, "<computer>", 4);
  return (text) => rules.reduce((out, [pattern, label]) => out.replace(pattern, label), text);
}

/** The log files of one chat, or of every chat, oldest first. */
export function logFilesFor(folder: string, sessionId?: string): LogFile[] {
  let names: string[];
  try { names = fs.readdirSync(folder); } catch { return []; }
  const chat = sessionId && chatTag(sessionId);
  return names.map(parseLogName).filter((entry): entry is LogFile => !!entry && (!chat || entry.chat === chat))
    .sort((a, b) => (a.started < b.started ? -1 : a.started > b.started ? 1 : a.part - b.part || a.kind.localeCompare(b.kind)));
}

export interface LogExport { folder: string; files: readonly LogFile[]; target: string; redact: (text: string) => string; signal?: AbortSignal }

/** Writes the files to a zip, redacted line by line: together they can be larger than memory. */
export async function exportLogs({ folder, files, target, redact, signal }: LogExport): Promise<void> {
  const partial = `${target}.partial`;
  const out = fs.createWriteStream(partial);
  let failure: Error | undefined;
  out.on("error", (error) => { failure = error; });
  let drained: Promise<void> | undefined;
  const zip = new Zip((error, chunk) => {
    if (error) { failure = error; return; }
    if (!out.write(chunk)) drained ??= new Promise((resolve) => { const go = (): void => { drained = undefined; resolve(); }; out.once("drain", go).once("error", go); });
  });
  try {
    for (const entry of files) {
      const packed = new ZipDeflate(entry.file.replace(/\.gz$/, ""), { level: 6 });
      zip.add(packed);
      // It may have been compressed since it was listed.
      const source = [entry.file, `${entry.file}.gz`].map((name) => path.join(folder, name)).find((file) => fs.existsSync(file));
      if (!source) { packed.push(Buffer.from("This log was deleted before it could be exported.\n"), true); continue; }
      const raw = fs.createReadStream(source);
      const input = source.endsWith(".gz") ? raw.pipe(createGunzip()) : raw;
      const lines = createInterface({ input, crlfDelay: Infinity });
      // Waiting for lines does not end by itself when reading fails.
      const unreadable = (error: Error): void => { failure = error; lines.close(); };
      raw.on("error", unreadable);
      input.on("error", unreadable);
      let batch = "";
      for await (const line of lines) {
        if (signal?.aborted) throw new Error("Cancelled.");
        if (failure) throw failure;
        batch += `${redact(line)}\n`;
        if (batch.length < 256_000) continue;
        packed.push(Buffer.from(batch), false);
        batch = "";
        await (drained ?? new Promise((resolve) => setImmediate(resolve)));
      }
      if (failure) throw failure;
      packed.push(Buffer.from(batch), true);
    }
    zip.end();
    await new Promise<void>((resolve, reject) => { out.once("error", reject); out.end(() => resolve()); });
    if (failure) throw failure;
    await fs.promises.rename(partial, target);
  } catch (error) {
    out.destroy();
    await new Promise<void>((resolve) => { if (out.closed) resolve(); else out.once("close", () => resolve()); });
    await fs.promises.unlink(partial).catch(() => {});
    throw error;
  }
}
