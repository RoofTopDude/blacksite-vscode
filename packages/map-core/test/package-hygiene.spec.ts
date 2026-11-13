import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/* The Map packages are meant to be published on their own one day, so nothing in their sources may
   be specific to the extension. Lint already keeps out imports of the extension and of vscode; this
   catches what lint cannot see: the product's name in code, messages and comments. The in-repo
   placeholder names are the allowed mentions: the package scope (@blacksite-agent/map-*) and the
   blacksite-map command and cache folder. All of them are renamed when the packages publish. */

const packagesDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SOURCE_DIRS = ["map-core/src", "map-node/src", "map-mcp/src", "map-cli/src"].map((dir) => path.join(packagesDir, dir));
const PRODUCT_NAME = /blacksite(?!-agent\/map-|-map\b)/i;

function sourceFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith(".ts") ? [full] : [];
  });
}

describe("Map package sources", () => {
  it("name nothing specific to the extension", () => {
    const offenders: string[] = [];
    for (const file of SOURCE_DIRS.flatMap(sourceFiles)) {
      fs.readFileSync(file, "utf8").split("\n").forEach((line, index) => {
        if (PRODUCT_NAME.test(line)) offenders.push(`${path.relative(packagesDir, file)}:${index + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it("finds the sources it checks", () => {
    expect(SOURCE_DIRS.flatMap(sourceFiles).length).toBeGreaterThan(40);
  });
});
