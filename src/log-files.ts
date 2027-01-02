import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

/**
 * The files the execution log is written to, and how much of the disk they may take.
 *
 * Each VS Code window writes its own file for each chat, so two windows on one folder never share
 * one, and a report about one chat does not carry every other. A file that reaches its limit is
 * closed and followed by another part. Closed files are compressed, and the oldest are deleted once
 * the folder is over its limit. A file that may still be in use is never touched.
 */
export type LogKind = "log" | "jsonl";
const KINDS: readonly LogKind[] = ["log", "jsonl"];

export const LOG_FOLDER = ".blacksite/logs";
const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_LOG_LIMIT_MB = 50;
const DAY_MS = 24 * 60 * 60_000;
/** A file of a window on another computer counts as in use for this long after its last line. */
const ELSEWHERE_IDLE_MS = 7 * DAY_MS;
/** Written by a version that kept one file per project, and perhaps still being written by it. */
const EARLIER = "earlier";

/** start _ chat _ computer-process _ part . kind [.gz] */
const NAME = /^(\d{8}-\d{6})_([A-Za-z0-9-]+)_([0-9a-f]{6})-(\d+)_(\d+)\.(log|jsonl)(\.gz)?$/;

export interface LogFile { file: string; started: string; chat: string; host: string; pid: number; part: number; kind: LogKind; compressed: boolean }

export function parseLogName(name: string): LogFile | undefined {
  const match = NAME.exec(name);
  return match ? { file: name, started: match[1]!, chat: match[2]!, host: match[3]!, pid: Number(match[4]), part: Number(match[5]), kind: match[6] as LogKind, compressed: !!match[7] } : undefined;
}

/** The part of a chat's id that its files are named by. */
export function chatTag(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9]/g, "").slice(-10) || "chat";
}

const stamp = (at: Date): string => at.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
const thisHost = (): string => crypto.createHash("sha256").update(os.hostname()).digest("hex").slice(0, 6);

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export interface LogFilesOptions {
  /** Total size of closed files, read each time the folder is tidied. */
  maxTotalBytes?: () => number;
  maxFileBytes?: number;
}

interface Open { chat: string; base: string; part: number; bytes: number; paths: Record<LogKind, string>; streams: Partial<Record<LogKind, fs.WriteStream>> }

export class LogFiles {
  readonly folder: string;
  /** Goes up with every new file, so that what a file says once can be said again in the next. */
  generation = 0;
  private open?: Open;
  private readonly host = thisHost();
  private tidying: Promise<void> = Promise.resolve();
  private disposed = false;
  /** Files whose last lines are still being written. */
  private readonly closing = new Set<string>();

  constructor(private readonly workspaceRoot: string, private readonly options: LogFilesOptions = {}) {
    this.folder = path.join(workspaceRoot, ...LOG_FOLDER.split("/"));
  }

  /** Later lines belong to this chat. The same chat again carries on in the same file. */
  startChat(sessionId: string): void {
    const chat = chatTag(sessionId);
    if (this.open?.chat === chat) return;
    this.close();
    this.begin(chat, `${stamp(new Date())}_${chat}_${this.host}-${process.pid}`, 1);
  }

  /** Makes sure there is a file with room, so that what follows lands in one `generation`. */
  prepare(): void {
    if (!this.open) this.startChat("window");
    const open = this.open!;
    if (open.bytes < (this.options.maxFileBytes ?? MAX_FILE_BYTES)) return;
    this.close();
    this.begin(open.chat, open.base, open.part + 1);
  }

  write(kind: LogKind, line: string): void {
    const open = this.open;
    if (!open || this.disposed) return;
    const stream = open.streams[kind] ?? this.stream(open, kind);
    if (!stream?.writable) return;
    try { stream.write(line); open.bytes += Buffer.byteLength(line); } catch { /* logging is best effort */ }
  }

  /** The file lines of this kind go to, once there is one. */
  pathOf(kind: LogKind): string | undefined {
    return this.open?.streams[kind] ? this.open.paths[kind] : undefined;
  }

  /** Ends the current files. Each is compressed once its last lines are on disk, not before. */
  close(): void {
    const open = this.open;
    this.open = undefined;
    for (const kind of KINDS) {
      const stream = open?.streams[kind];
      if (!stream || stream.closed) continue;
      const name = path.basename(open!.paths[kind]);
      this.closing.add(name);
      stream.once("close", () => { this.closing.delete(name); if (!this.closing.size && !this.disposed) void this.tidy(); });
      try { stream.end(); } catch { /* already gone */ }
    }
  }

  dispose(): void { this.close(); this.disposed = true; }

  private begin(chat: string, base: string, part: number): void {
    // Opening the same chat twice within a second must not reuse a file that is being compressed.
    while (KINDS.some((kind) => [`${base}_${part}.${kind}`, `${base}_${part}.${kind}.gz`].some((name) => fs.existsSync(path.join(this.folder, name))))) part++;
    this.open = { chat, base, part, bytes: 0, streams: {}, paths: { log: path.join(this.folder, `${base}_${part}.log`), jsonl: path.join(this.folder, `${base}_${part}.jsonl`) } };
    this.generation++;
  }

  private stream(open: Open, kind: LogKind): fs.WriteStream | undefined {
    try {
      this.ensureFolder();
      const stream = fs.createWriteStream(open.paths[kind], { flags: "a", encoding: "utf8" });
      // An unhandled stream error would take the extension host down.
      stream.on("error", () => { stream.destroy(); });
      open.streams[kind] = stream;
      return stream;
    } catch { return undefined; }
  }

  private ensureFolder(): void {
    fs.mkdirSync(this.folder, { recursive: true });
    const marker = path.join(this.folder, ".gitignore");
    if (!fs.existsSync(marker)) fs.writeFileSync(marker, "# Execution logs of the Blacksite agent. Not part of the project.\n*\n");
  }

  /** Compresses closed files and deletes the oldest past the limit. One pass at a time. */
  tidy(): Promise<void> {
    this.tidying = this.tidying.then(() => this.tidyOnce()).catch(() => { /* best effort */ });
    return this.tidying;
  }

  /** Moves the single log that earlier versions kept for the whole project in with the others. */
  adoptEarlierLogs(): void {
    for (const kind of KINDS) {
      const old = path.join(this.workspaceRoot, ".blacksite", `execution.${kind}`);
      try {
        const { mtime, size } = fs.statSync(old);
        if (!size) { fs.unlinkSync(old); continue; }
        this.ensureFolder();
        let part = 1;
        const name = (): string => path.join(this.folder, `${stamp(mtime)}_${EARLIER}_000000-0_${part}.${kind}`);
        while (fs.existsSync(name()) || fs.existsSync(`${name()}.gz`)) part++;
        fs.renameSync(old, name());
      } catch { /* none, or held by something: it stays where it is */ }
    }
  }

  private inUse(entry: LogFile, idleMs: number): boolean {
    if (entry.compressed) return false;
    if (this.closing.has(entry.file)) return true;
    if (Object.values(this.open?.paths ?? {}).some((file) => path.basename(file) === entry.file)) return true;
    if (entry.chat === EARLIER) return idleMs < DAY_MS;
    if (entry.host !== this.host) return idleMs < ELSEWHERE_IDLE_MS;
    return entry.pid !== process.pid && processAlive(entry.pid);
  }

  private async tidyOnce(): Promise<void> {
    let names: string[];
    try { names = await fs.promises.readdir(this.folder); } catch { return; }
    const now = Date.now();
    const closed: Array<LogFile & { bytes: number }> = [];
    for (const name of names) {
      const file = path.join(this.folder, name);
      const entry = parseLogName(name);
      try {
        const stat = await fs.promises.stat(file);
        if (!entry) { if (name.endsWith(".tmp") && now - stat.mtimeMs > DAY_MS) await fs.promises.unlink(file); continue; }
        if (this.inUse(entry, now - stat.mtimeMs)) continue;
        if (entry.compressed) { closed.push({ ...entry, bytes: stat.size }); continue; }
        const packed = await this.compress(file);
        closed.push({ ...entry, file: packed ? `${name}.gz` : name, compressed: packed, bytes: packed ? (await fs.promises.stat(`${file}.gz`)).size : stat.size });
      } catch { /* another window got to it first */ }
    }
    closed.sort((a, b) => (a.started < b.started ? -1 : a.started > b.started ? 1 : a.part - b.part));
    let total = closed.reduce((sum, entry) => sum + entry.bytes, 0);
    const limit = this.options.maxTotalBytes?.() ?? DEFAULT_LOG_LIMIT_MB * 1024 * 1024;
    for (const entry of closed) {
      if (total <= limit) break;
      try { await fs.promises.unlink(path.join(this.folder, entry.file)); total -= entry.bytes; } catch { /* already gone */ }
    }
  }

  /** The original goes only once its compressed copy is complete under its final name. */
  private async compress(file: string): Promise<boolean> {
    const partial = `${file}.${process.pid}.tmp`;
    try {
      await pipeline(fs.createReadStream(file), createGzip(), fs.createWriteStream(partial));
      await fs.promises.rename(partial, `${file}.gz`);
      await fs.promises.unlink(file);
      return true;
    } catch {
      await fs.promises.unlink(partial).catch(() => {});
      return fs.existsSync(`${file}.gz`) && !fs.existsSync(file);
    }
  }
}
