import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EditDiffJournal } from "../../src/edit-diff-journal.js";
import * as vscodeMock from "./helpers/vscode-mock.js";

/* The journal reads through vscode.workspace.fs and the open-document list, which the shared mock
   does not model. Both are attached per test and removed afterwards. */
type MockWorkspace = typeof vscodeMock.workspace & {
  textDocuments?: unknown[];
  fs?: { readFile(uri: { fsPath: string }): Promise<Uint8Array>; stat(uri: { fsPath: string }): Promise<unknown> };
};
const workspace = vscodeMock.workspace as MockWorkspace;

interface JournalInternals {
  _bytes: number;
  _entries: Map<string, { bytes: number }>;
}

function accounted(journal: EditDiffJournal): { total: number; sum: number } {
  const state = journal as unknown as JournalInternals;
  return { total: state._bytes, sum: [...state._entries.values()].reduce((acc, entry) => acc + entry.bytes, 0) };
}

let root: string;
let gate: Promise<void> | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "bls-diff-journal-"));
  gate = undefined;
  workspace.textDocuments = [];
  workspace.fs = {
    async readFile(uri) {
      if (gate) await gate;
      return fs.promises.readFile(uri.fsPath);
    },
    stat: (uri) => fs.promises.stat(uri.fsPath),
  };
});

afterEach(() => {
  delete workspace.textDocuments;
  delete workspace.fs;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("EditDiffJournal", () => {
  it("reports the files a call changed, with line stats", async () => {
    const file = path.join(root, "a.txt");
    fs.writeFileSync(file, "one\ntwo\n");
    const journal = new EditDiffJournal(root);

    await journal.captureBefore("call-1", "file_write", { path: "a.txt" });
    fs.writeFileSync(file, "one\nTWO\nthree\n");
    const diffs = await journal.captureAfter("call-1", true);

    expect(diffs).toEqual([{ path: "a.txt", additions: 2, deletions: 1, kind: "modified", line: 2 }]);
    expect(journal.has("call-1", "a.txt")).toBe(true);
    const { total, sum } = accounted(journal);
    expect(total).toBe(sum);
    journal.dispose();
  });

  /* A program that writes files itself is ahead of the editor: the buffer of an open file still
     holds the old text for a moment after the write. */
  describe("a file that is open in the editor", () => {
    const open = (file: string, text: string, isDirty = false) => {
      const uri = vscodeMock.Uri.file(file);
      workspace.textDocuments = [{ uri, isDirty, getText: () => text }];
    };
    const change = async (before: string | Buffer, buffer: string, after: string | Buffer | null, isDirty = false) => {
      const file = path.join(root, "a.txt");
      fs.writeFileSync(file, before);
      open(file, buffer, isDirty);
      const journal = new EditDiffJournal(root);
      await journal.captureBefore("call-1", "file_write", { path: "a.txt" });
      if (after === null) fs.rmSync(file); else fs.writeFileSync(file, after);
      const summaries = await journal.captureAfter("call-1", true);
      journal.dispose();
      return summaries.map(({ additions, deletions }) => ({ additions, deletions }));
    };

    it("shows what was written to disk before the editor has caught up", async () => {
      expect(await change("one\n", "one\n", "one\ntwo\n")).toEqual([{ additions: 1, deletions: 0 }]);
      expect(await change("one\n", "one\n", null)).toEqual([{ additions: 0, deletions: 2 }]);
    });

    it("starts from the disk when an earlier write has not reached the editor yet", async () => {
      expect(await change("one\ntwo\n", "one\n", "one\ntwo\nthree\n")).toEqual([{ additions: 1, deletions: 0 }]);
    });

    it("keeps to the buffer when it is unsaved, or says the same as the disk", async () => {
      expect(await change("one\n", "unsaved\n", "two\n", true)).toEqual([]);
      expect(await change("\uFEFFone\r\ntwo\n", "one\ntwo\n", "\uFEFFone\r\ntwo\r\n")).toEqual([]);
      expect(await change(Buffer.from([0x63, 0x61, 0x66, 0xe9]), "café", Buffer.from([0x63, 0x61, 0x66, 0xe8]))).toEqual([]);
    });
  });

  /* A retried call (or another lane's eviction) can drop the entry while captureAfter is reading
     the file. Its bytes were already subtracted, so adding the read afterwards inflated the total
     permanently — and every later eviction pass then emptied the whole journal. */
  it("keeps the byte total honest when the entry is replaced mid-read", async () => {
    const file = path.join(root, "a.txt");
    fs.writeFileSync(file, "before\n");
    const journal = new EditDiffJournal(root);
    await journal.captureBefore("call-1", "file_write", { path: "a.txt" });
    fs.writeFileSync(file, "after, and considerably longer than before\n");

    let release!: () => void;
    gate = new Promise<void>((resolve) => { release = resolve; });
    const pending = journal.captureAfter("call-1", true);
    // The retry snapshots again while the first pass is still waiting on its read.
    gate = undefined;
    await journal.captureBefore("call-1", "file_write", { path: "a.txt" });
    release();

    await expect(pending).resolves.toEqual([]);
    const { total, sum } = accounted(journal);
    expect(total).toBe(sum);
    journal.dispose();
  });
});
