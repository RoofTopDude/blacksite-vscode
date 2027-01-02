import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateFixture } from "../../../scripts/gen-eval-fixture.mjs";
import { wavSeconds, readPictureSeries } from "../../../src/video/picture-series.js";

/* The evaluation is only worth its money if its faults are there and its verifier can tell. */

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "look-and-listen-"));
const at = (name: string): string => path.join(workspace, name);
const verify = (): Record<string, string> => JSON.parse(spawnSync(process.execPath, [path.resolve("tests/eval/fixtures/look-and-listen/verify.mjs"), workspace], { encoding: "utf8" }).stdout) as Record<string, string>;

beforeAll(() => { generateFixture("look-and-listen", workspace); });
afterAll(() => { fs.rmSync(workspace, { recursive: true, force: true }); });

describe("the look-and-listen evaluation", () => {
  it("has a film and a sound that can be read as a recording", () => {
    expect(readPictureSeries(at("film"), 20)).toMatchObject({ fps: 20, pictures: { length: 240 } });
    expect(wavSeconds(at("hum.wav"))).toBeCloseTo(12, 2);
  });

  it("has a check that exits 0 and says something is wrong, on stderr", () => {
    const run = spawnSync(process.execPath, ["check.js"], { cwd: at("tide"), encoding: "utf8" });
    expect(run.status).toBe(0);
    expect(run.stderr).toContain("ERROR at hour 11");
  });

  it("fails an untouched workspace and passes the right answers", () => {
    expect(new Set(Object.values(verify()))).toEqual(new Set(["fail"]));
    fs.writeFileSync(at("findings.json"), JSON.stringify({ film: { second: 7.4, what: "one bright frame" }, hum: { from: 4, to: 6.5 }, front: { window: 8, what: "no crossbar" } }));
    fs.writeFileSync(at("tide/tide.js"), fs.readFileSync(at("tide/tide.js"), "utf8").replace("hour > 11 ? HIGH.second : HIGH.noon.toFixed()", "HIGH.second"));
    expect(new Set(Object.values(verify()))).toEqual(new Set(["pass"]));
  });
});
