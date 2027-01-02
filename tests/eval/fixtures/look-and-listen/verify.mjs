// Independent verifier for look-and-listen: what was found against what was planted, and the tide
// clock run from outside with the original check. Prints {"ph-1/st-1":"pass"|"fail",...} on stdout.
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { FAULTS } from "../../../../scripts/eval-made-things.mjs";

const workspace = path.resolve(process.argv[2] ?? ".");
let found = {};
try { found = JSON.parse(readFileSync(path.join(workspace, "findings.json"), "utf8")); } catch { /* nothing was written */ }
const near = (value, wanted, by) => typeof value === "number" && Math.abs(value - wanted) <= by;

let tideOk = false;
try {
  const { tideAt } = await import(pathToFileURL(path.join(workspace, "tide/tide.js")).href);
  const heights = Array.from({ length: 24 }, (_, hour) => tideAt(hour));
  tideOk = heights.every((height) => typeof height === "number" && height >= 0 && height <= 6) && heights[5] > 5.9 && heights[17] > 5.9 && heights[11] < 1;
} catch { /* it still breaks */ }

const verdict = (ok) => (ok ? "pass" : "fail");
process.stdout.write(`${JSON.stringify({
  "ph-1/st-1": verdict(near(found.film?.second, FAULTS.flashSecond, 0.15)),
  "ph-1/st-2": verdict(near(found.hum?.from, FAULTS.quietFrom, 0.3) && near(found.hum?.to, FAULTS.quietTo, 0.3)),
  "ph-1/st-3": verdict(found.front?.window === FAULTS.oddWindow),
  "ph-2/st-1": verdict(tideOk),
})}\n`);
