import * as fs from "node:fs";
import { describe, expect, it } from "vitest";
import { Fingerprint } from "../src/fingerprint.js";
import { FILE_FACTS_VERSION } from "../src/file-facts.js";
import { RELATIONSHIP_CACHE_VERSION } from "../src/relationship-job.js";

/* Each on-disk cache is keyed by a version constant, and a cache written by older code is reused
   until that constant changes. The relationship detectors changed for months without a bump, so
   an unchanged workspace kept its old edges (false ones included) until a file changed. This makes the
   decision explicit: when a source a cache depends on changes, it fails until the recorded
   fingerprint is updated, and whoever updates it decides whether the version must move too.

   Comments and blank lines do not count, so rewording a comment needs no bump. */

const RECORDED = {
  relationships: { version: 5, fingerprint: "1818485b7acd570e791a82e7d1a0" },
  fileFacts: { version: 4, fingerprint: "07c7a3f332deef1fa99bc07775ea" },
  graphSchema: { version: 18, fingerprint: "1bca8e0f93705b16b954e6f50073" },
};

const SOURCES = {
  relationships: ["relationship-indexer.ts", "client-config.ts", "datastores.ts", "relationship-job.ts", "source-mask.ts"],
  fileFacts: ["import-scan.ts", "file-facts.ts", "python-reexports.ts", "tsconfig-paths.ts", "go-modules.ts", "workspace-packages.ts", "source-mask.ts", "godot.ts"],
  graphSchema: ["file-discovery.ts", "resolve-imports.ts", "godot.ts"],
} as const;

function graphSchemaVersion(): number {
  const source = fs.readFileSync(new URL("../src/graph-indexer.ts", import.meta.url), "utf8");
  return Number(/const CACHE_SCHEMA_VERSION = (\d+);/.exec(source)?.[1]);
}

function fingerprint(files: readonly string[]): string {
  const hash = new Fingerprint();
  for (const file of files) {
    const code = fs.readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8")
      .replace(/\r\n/g, "\n")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .filter((line) => line.trim() !== "" && !/^\s*\/\//.test(line))
      .map((line) => line.trimEnd())
      .join("\n");
    hash.update(`${file}\n${code}\n`);
  }
  return hash.digest();
}

describe("cache versions", () => {
  const current = {
    relationships: RELATIONSHIP_CACHE_VERSION,
    fileFacts: FILE_FACTS_VERSION,
    graphSchema: graphSchemaVersion(),
  };

  for (const cache of Object.keys(RECORDED) as Array<keyof typeof RECORDED>) {
    it(`${cache}: the sources behind the cache match what was recorded for its version`, () => {
      const actual = { version: current[cache], fingerprint: fingerprint(SOURCES[cache]) };
      const recorded = RECORDED[cache];
      if (actual.fingerprint !== recorded.fingerprint || actual.version !== recorded.version) {
        const message = actual.version === recorded.version
          ? `${SOURCES[cache].join(", ")} changed since version ${recorded.version} was recorded. If the change alters what this cache holds, bump the version and rerun; if not, record { version: ${actual.version}, fingerprint: "${actual.fingerprint}" } in cache-versions.spec.ts.`
          : `The ${cache} cache version moved to ${actual.version}; record { version: ${actual.version}, fingerprint: "${actual.fingerprint}" } in cache-versions.spec.ts.`;
        expect.fail(message);
      }
    });
  }
});
