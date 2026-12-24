/* Files an MCP server hands back inside a result: a generated sound, a video, a 3D model.
 *
 * The model cannot use base64 and would pay for every character of it, so the bytes used to be
 * dropped and the call was wasted. They are written to Blacksite's scratch folder instead, where a
 * preview, the library or a script can take them by path. */
import * as fs from "node:fs";
import * as path from "node:path";
import { extensionForMime } from "../chat/attachments.js";

export interface ReceivedFile { mimeType: string; data: string }
export interface SavedFile { path: string; mimeType: string; bytes: number }

const RECEIVED_DIR = ".blacksite/scratch/received";

/** Write them out, named after the tool that made them. Never replaces an earlier file. */
export function saveReceived(workspaceRoot: string, toolName: string, files: readonly ReceivedFile[]): SavedFile[] {
  const stem = toolName.replace(/^mcp__/, "").replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "file";
  const folder = path.join(workspaceRoot, RECEIVED_DIR);
  fs.mkdirSync(folder, { recursive: true });
  let number = 1;
  return files.map(({ mimeType, data }) => {
    const bytes = Buffer.from(data, "base64");
    for (;; number += 1) {
      const name = `${stem}-${number}.${extensionForMime(mimeType)}`;
      try { fs.writeFileSync(path.join(folder, name), bytes, { flag: "wx" }); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
      return { path: `${RECEIVED_DIR}/${name}`, mimeType, bytes: bytes.length };
    }
  });
}
