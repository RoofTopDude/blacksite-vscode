/* Notes as a JSON file, written atomically (a temp file renamed over the target), so a crash
   mid-write never leaves a truncated document. An unreadable file reads as no notes. */

import * as fs from "fs";
import * as path from "path";
import type { NoteStorage } from "@blacksite-agent/map-core";
import { ensureGitIgnoredDir } from "./node-ports.js";

/** With `ignoreDirInGit`, the notes folder is kept out of git when first created. */
export function fileNoteStorage(filePath: () => string | null, ignoreDirInGit = false): NoteStorage {
  return {
    read() {
      const location = filePath();
      if (!location) return null;
      try {
        return JSON.parse(fs.readFileSync(location, "utf8")) as unknown;
      } catch {
        return null;
      }
    },
    write(document) {
      const location = filePath();
      if (!location) return;
      if (ignoreDirInGit) ensureGitIgnoredDir(path.dirname(location));
      else fs.mkdirSync(path.dirname(location), { recursive: true });
      const temp = `${location}.${process.pid}.tmp`;
      fs.writeFileSync(temp, `${JSON.stringify(document, null, 2)}\n`, "utf8");
      fs.renameSync(temp, location);
    },
  };
}
