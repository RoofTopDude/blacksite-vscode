/* openMapEngine (@blacksite-agent/map-node) must index exactly what the extension indexes. The
   polyglot fixture goes through both: the extension's wiring (the golden harness, which builds the
   pipeline the way extension.ts does) and openMapEngine with Node's own ports. The index, the
   service relationships, structure, hierarchy and the wording-free query results must match. */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openMapEngine } from "@blacksite-agent/map-node";
import type { MapEngine } from "@blacksite-agent/map-core";
import { POLYGLOT_FILES, POLYGLOT_HISTORY } from "../golden/map/polyglot-fixture.js";
import {
  buildPipeline,
  captureIndex,
  GOLDEN_CONTEXT,
  materializeFixture,
  removeDir,
  type MapPipeline,
} from "../golden/map/map-harness.js";

describe("openMapEngine indexes what the extension indexes", () => {
  let extensionDir = "";
  let engineDir = "";
  let pipeline: MapPipeline;
  let engine: MapEngine;

  beforeAll(async () => {
    extensionDir = materializeFixture("equiv-ext", POLYGLOT_FILES, POLYGLOT_HISTORY);
    engineDir = materializeFixture("equiv-sdk", POLYGLOT_FILES, POLYGLOT_HISTORY);
    pipeline = buildPipeline([{ name: "poly", path: extensionDir }]);
    engine = await openMapEngine(engineDir, { workerScript: null, watch: false });
    await pipeline.rebuild();
    await engine.rebuild();
    await engine.relationships.fullAsync();
  }, 60_000);

  afterAll(() => {
    pipeline?.dispose();
    engine?.dispose();
    if (extensionDir) removeDir(extensionDir);
    if (engineDir) removeDir(engineDir);
  });

  it("produces the same index, relationships, structure and hierarchy", async () => {
    const engineAsPipeline = {
      indexer: engine.index,
      relationships: engine.relationships,
      structure: engine.structure,
      hierarchy: engine.hierarchy,
    } as unknown as MapPipeline;
    expect(await captureIndex(engineAsPipeline, true)).toEqual(await captureIndex(pipeline, true));
  });

  it("answers the same impact, routes and find queries", async () => {
    const queries: Array<[string, Record<string, unknown>]> = [
      ["impact", { path: "packages/shared/src/format.ts", depth: 3 }],
      ["impact", { path: "services/orders/src/orders/app.py", direction: "both", layers: ["import", "service", "history"] }],
      ["routes", { from: "apps/web/src/main.ts", to: "services/users/main.go" }],
      ["find", { sortBy: "churn", limit: 5 }],
    ];
    for (const [op, payload] of queries) {
      const viaExtension = await pipeline.gateway.dispatch(op, payload, GOLDEN_CONTEXT);
      const viaEngine = op === "impact" ? await engine.query.impact(payload)
        : op === "routes" ? await engine.query.routes(payload)
          : await engine.query.find(payload);
      expect(viaEngine, `${op} ${JSON.stringify(payload)}`).toEqual(viaExtension);
    }
  });
});
