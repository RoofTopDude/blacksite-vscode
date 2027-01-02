/* Videos made from other videos and from scenes, kept so that they are made once. */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { readPictureSeries } from "./picture-series.js";

export const CLIP_CACHE_DIR = ".blacksite/cache/clips";
const CACHE_DAYS = 30;

/** Kept between runs: a clip takes seconds to make and is needed every time its deck or card is opened. */
export class ClipCache {
  readonly directory: string;
  constructor(workspaceRoot: string) { this.directory = path.join(workspaceRoot, CLIP_CACHE_DIR); }

  async file(parts: readonly unknown[], extension: string, make: (file: string) => Promise<string | undefined>): Promise<{ file: string } | { error: string }> {
    const name = createHash("sha256").update(JSON.stringify([3, ...parts])).digest("hex").slice(0, 24);
    const file = path.join(this.directory, `${name}${extension}`);
    if (fs.existsSync(file)) {
      const now = new Date();
      await fs.promises.utimes(file, now, now).catch(() => undefined);
      return { file };
    }
    await fs.promises.mkdir(this.directory, { recursive: true });
    await fs.promises.writeFile(path.join(this.directory, ".gitignore"), "# Clips for presentations and previews. Made again when they are needed.\n*\n").catch(() => undefined);
    // Written under another name first, so a run that is stopped leaves nothing that looks finished.
    const partial = path.join(this.directory, `${name}.${process.pid}.part${extension}`);
    const failed = await make(partial);
    if (failed) { await fs.promises.rm(partial, { force: true }); return { error: failed }; }
    await fs.promises.rename(partial, file);
    await this.forget();
    return { file };
  }

  private async forget(): Promise<void> {
    const oldest = Date.now() - CACHE_DAYS * 86_400_000;
    for (const name of await fs.promises.readdir(this.directory).catch(() => [])) {
      const file = path.join(this.directory, name);
      const stat = name === ".gitignore" ? undefined : await fs.promises.stat(file).catch(() => undefined);
      if (stat && stat.mtimeMs < oldest) await fs.promises.rm(file, { force: true }).catch(() => undefined);
    }
  }
}

export function stampOf(file: string): [string, number, number] {
  const series = readPictureSeries(file);
  // A folder says nothing about the pictures in it being written again under the same names.
  const from = series && "pictures" in series ? [series.pictures[0]!, series.pictures.at(-1)!, ...(series.sound ? [series.sound] : [])] : [file];
  const stats = from.map((each) => fs.statSync(each));
  return [file, stats.reduce((sum, { size }) => sum + size, series && "pictures" in series ? series.pictures.length : 0), Math.round(Math.max(...stats.map(({ mtimeMs }) => mtimeMs)))];
}
