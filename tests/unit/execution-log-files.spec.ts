import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { gunzipSync, gzipSync } from "node:zlib";
import { strFromU8, unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { searchFiles } from "../../packages/local-runtime/src/file-ops.js";
import type { AgentEvent } from "../../src/agent-session.js";
import { chatTag, LogFiles, parseLogName } from "../../src/log-files.js";
import { LogCondenser } from "../../src/log-condenser.js";
import { createSupportRedactor, exportLogs, logFilesFor } from "../../src/log-export.js";

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "blacksite-logs-")); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

const folder = (): string => path.join(root, ".blacksite", "logs");
const names = (): string[] => fs.readdirSync(folder()).filter((name) => name !== ".gitignore").sort();
const bytes = (): number => names().reduce((sum, name) => sum + fs.statSync(path.join(folder(), name)).size, 0);
const until = async (check: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  expect(check()).toBe(true);
};
const read = (name: string): string => { const raw = fs.readFileSync(path.join(folder(), name)); return (name.endsWith(".gz") ? gunzipSync(raw) : raw).toString("utf8"); };

describe("LogFiles", () => {
  it("keeps each chat in its own files, and carries on when the same one starts again", async () => {
    const files = new LogFiles(root);
    for (const chat of ["chat-one", "chat-one", "chat-two"]) { files.startChat(chat); files.prepare(); files.write("jsonl", `${chat}\n`); }
    await until(() => names().length === 2 && names().some((name) => name.endsWith(".gz")));
    expect(read(names().find((name) => name.includes(chatTag("chat-one")))!)).toBe("chat-one\nchat-one\n");
    expect(fs.readFileSync(path.join(folder(), ".gitignore"), "utf8")).toContain("*");
    files.dispose();
  });

  it("starts another part at the limit, losing nothing", async () => {
    const files = new LogFiles(root, { maxFileBytes: 1_000 });
    files.startChat("chat-one");
    for (let i = 0; i < 100; i++) { files.prepare(); files.write("jsonl", `${String(i).padStart(99, ".")}\n`); }
    files.close();
    await until(() => names().length === 10 && names().every((name) => name.endsWith(".gz")));
    const lines = names().sort((a, b) => parseLogName(a)!.part - parseLogName(b)!.part).flatMap((name) => read(name).trim().split("\n"));
    expect(lines.map((line) => Number(line.replace(/^\.+/, "")))).toEqual([...Array(100).keys()]);
  });

  it("deletes the oldest past the limit, never one that may be in use", async () => {
    fs.mkdirSync(folder(), { recursive: true });
    const put = (stamp: string, pid: number, gz = false): string => {
      const name = `${stamp}_old_${"000000"}-${pid}_1.jsonl${gz ? ".gz" : ""}`;
      fs.writeFileSync(path.join(folder(), name), gz ? gzipSync(Buffer.from(stamp)) : "x".repeat(5_000));
      return name;
    };
    const oldest = put("20260101-000000", 1, true);
    const newer = put("20260102-000000", 1, true);
    const elsewhere = put("20250101-000000", 1); // another computer's, written to just now
    fs.writeFileSync(path.join(folder(), "notes.txt"), "the user's own");
    const files = new LogFiles(root, { maxTotalBytes: () => fs.statSync(path.join(folder(), newer)).size });
    await files.tidy();
    expect(names()).not.toContain(oldest);
    expect(names()).toEqual(expect.arrayContaining([newer, elsewhere, "notes.txt"]));
  });

  it("gives two windows on one folder a file each", () => {
    const own = new LogFiles(root);
    own.startChat("same-chat"); own.prepare(); own.write("jsonl", "mine\n");
    const name = path.basename(own.pathOf("jsonl")!);
    expect(parseLogName(name)).toMatchObject({ chat: chatTag("same-chat"), pid: process.pid, part: 1, compressed: false });
    own.dispose();
  });

  it("moves the log of an earlier version in with the others", () => {
    fs.mkdirSync(path.join(root, ".blacksite"));
    fs.writeFileSync(path.join(root, ".blacksite", "execution.jsonl"), "old\n");
    const files = new LogFiles(root);
    files.adoptEarlierLogs();
    expect(names()).toHaveLength(1);
    expect(read(names()[0]!)).toBe("old\n");
    expect(fs.existsSync(path.join(root, ".blacksite", "execution.jsonl"))).toBe(false);
  });

  it("stays under its limit over a very long project", async () => {
    const files = new LogFiles(root, { maxFileBytes: 200_000, maxTotalBytes: () => 60_000 });
    for (let chat = 0; chat < 6; chat++) {
      files.startChat(`chat-${chat}`);
      for (let i = 0; i < 5_000; i++) { files.prepare(); files.write("jsonl", `{"n":${i},"value":"${Math.sin(i * (chat + 1))}"}\n`); }
      await files.tidy();
    }
    files.close();
    await until(() => names().every((name) => name.endsWith(".gz")) && bytes() <= 60_000);
    expect(names().at(-1)).toContain("chat5");
  });
});

describe("LogCondenser", () => {
  const state = (value: Record<string, unknown>): [AgentEvent, unknown] => [{ type: "runtime_state", state: value } as unknown as AgentEvent, { type: "runtime_state", state: value }];

  it("writes a state as what changed, and in full in a new file", () => {
    const condenser = new LogCondenser();
    const say = (value: Record<string, unknown>): unknown => condenser.condense(...state(value));
    expect(say({ a: 1, b: [1] })).toEqual({ type: "runtime_state", state: { a: 1, b: [1] } });
    expect(say({ a: 1, b: [1] })).toBeUndefined();
    expect(say({ a: 2 })).toEqual({ type: "runtime_state", state: { a: 2, b: null } });
    condenser.reset();
    expect(say({ a: 2 })).toEqual({ type: "runtime_state", state: { a: 2 } });
  });

  it("keeps a turn's last receipt and drops waiting", () => {
    const condenser = new LogCondenser();
    for (const n of [1, 2]) expect(condenser.condense({ type: "pau_receipt" } as AgentEvent, { n })).toBeUndefined();
    expect(condenser.takeReceipts()).toEqual([{ lane: "", data: { n: 2 } }]);
    expect(condenser.takeReceipts()).toEqual([]);
    expect(condenser.condense({ type: "provider_activity", phase: "waiting" } as AgentEvent, {})).toBeUndefined();
    expect(condenser.condense({ type: "provider_activity", phase: "retrying" } as unknown as AgentEvent, { a: 1 })).toEqual({ a: 1 });
  });
});

describe("the support export", () => {
  const redact = createSupportRedactor({ userName: "Jo", computer: "DESKTOP-42", gitName: "Jo Example", gitEmail: "jo@example.com" });

  it("takes out who it is about and leaves the rest", () => {
    expect(redact(String.raw`C:\\Users\\Jo\\game C:/Users/jo/x /home/jo/y`)).toBe(String.raw`C:\\Users\\<user>\\game C:/Users/<user>/x /home/<user>/y`);
    expect(redact("Jo Example <jo@example.com> on DESKTOP-42, cc " + "other" + "@mail.co.uk")).toBe("<name> <<email>> on <computer>, cc <email>");
    expect(redact("major project, Jonas, @types/node@22")).toBe("major project, Jonas, @types/node@22");
  });

  it("holds one chat or all, readable, from compressed and open files alike", async () => {
    const files = new LogFiles(root);
    files.startChat("chat-one"); files.prepare(); files.write("jsonl", "{\"by\":\"jo@example.com\"}\n");
    files.startChat("chat-two"); files.prepare(); files.write("jsonl", "{\"two\":true}\n");
    await until(() => names().length === 2 && names().some((name) => name.endsWith(".gz")) && names().every((name) => fs.statSync(path.join(folder(), name)).size > 0));
    const open = async (sessionId?: string): Promise<string[]> => {
      const target = path.join(root, "out.zip");
      await exportLogs({ folder: folder(), files: logFilesFor(folder(), sessionId), target, redact });
      return Object.values(unzipSync(fs.readFileSync(target))).map((data) => strFromU8(data)).sort();
    };
    expect(await open("chat-one")).toEqual(["{\"by\":\"<email>\"}\n"]);
    expect(await open()).toHaveLength(2);
    files.dispose();
  });

  it("leaves nothing behind when it fails or is cancelled", async () => {
    fs.mkdirSync(folder(), { recursive: true });
    fs.writeFileSync(path.join(folder(), "20260101-000000_one_000000-1_1.jsonl.gz"), "not gzip");
    const target = path.join(root, "out.zip");
    await expect(exportLogs({ folder: folder(), files: logFilesFor(folder()), target, redact })).rejects.toThrow();
    fs.writeFileSync(path.join(folder(), "20260101-000000_one_000000-1_1.jsonl.gz"), gzipSync("a\n"));
    await expect(exportLogs({ folder: folder(), files: logFilesFor(folder()), target, redact, signal: AbortSignal.abort() })).rejects.toThrow("Cancelled.");
    expect(fs.readdirSync(root)).toEqual([".blacksite"]);
  });
});

describe("the logs and everything else", () => {
  it("are not found by the agent's searches unless it looks there", () => {
    fs.mkdirSync(folder(), { recursive: true });
    fs.writeFileSync(path.join(folder(), "20260101-000000_one_000000-1_1.log"), "needle\n");
    fs.writeFileSync(path.join(root, "a.txt"), "needle\n");
    const search = (at: string): string => JSON.stringify(searchFiles(root, at, "needle"));
    expect(search("")).toContain("a.txt");
    expect(search("")).not.toContain("20260101");
    expect(search(".blacksite/logs")).toContain("20260101");
  });

  it("are read by the analyzer, compressed or not, old or new", () => {
    fs.mkdirSync(folder(), { recursive: true });
    const call = (ok: boolean): string => JSON.stringify({ kind: "event", eventType: "tool_call_result", data: { toolName: "t", ok, summary: "s" } });
    fs.writeFileSync(path.join(folder(), "20260101-000000_one_000000-1_1.jsonl.gz"), gzipSync(`${call(true)}\n${call(true)}\n`));
    fs.writeFileSync(path.join(folder(), "20260102-000000_one_000000-1_2.jsonl"), `${call(false)}\nnot json\n`);
    const run = spawnSync(process.execPath, ["scripts/analyze-execution-log.mjs", "--threshold", "50", folder()], { encoding: "utf8" });
    expect(run.stdout).toContain("Tool calls: 3   Failures: 1");
    expect(run.status).toBe(0);
  });
});
