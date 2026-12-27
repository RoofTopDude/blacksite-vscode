#!/usr/bin/env node
/* Score a Map export of the multi-project fixture against truth.json.

   Usage: node scripts/map-fixture/score.mjs <export.json> <truth.json> [--verbose]

   Everything is compared as an unordered pair of projects, because the question is "does the Map
   say these two projects are connected", not which way an arrow points. Co-change edges are left
   out: they say two files change together, not that one project depends on the other. */

import { readFileSync } from "node:fs";

const [exportPath, truthPath] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const verbose = process.argv.includes("--verbose");
if (!exportPath || !truthPath) {
  console.error("usage: score.mjs <export.json> <truth.json> [--verbose]");
  process.exit(2);
}

const graph = JSON.parse(readFileSync(exportPath, "utf8"));
const truth = JSON.parse(readFileSync(truthPath, "utf8"));

const projectOf = (id) => String(id ?? "").replace(/^svc:/, "").split("/")[0];
const pair = (a, b) => (a < b ? a + "|" + b : b + "|" + a);

/** Found pairs: pair -> { kinds:Set, examples:[] } */
const found = new Map();
for (const e of graph.edges) {
  if (e.kind === "cochange" || e.kind === "project_ref") continue;
  const isService = ["api", "event", "data", "config"].includes(e.kind);
  const a = projectOf(isService ? (e.serviceFrom ?? e.from) : e.from);
  const b = projectOf(isService ? (e.serviceTo ?? e.to) : e.to);
  if (!a || !b || a === b) continue;
  const key = pair(a, b);
  const entry = found.get(key) ?? { kinds: new Set(), examples: [] };
  entry.kinds.add(e.kind);
  if (entry.examples.length < 2) entry.examples.push(e.kind + ": " + (e.label ?? e.from + " -> " + e.to));
  found.set(key, entry);
}

/** Truth pairs: pair -> the links behind it. */
const expected = new Map();
for (const l of truth.links) {
  const key = pair(l.from, l.to);
  const entry = expected.get(key) ?? { links: [], detectable: false };
  entry.links.push(l);
  if (l.detectable) entry.detectable = true;
  expected.set(key, entry);
}
const trapPairs = new Map(truth.traps.map((t) => [pair(t.a, t.b), t]));

const indexedProjects = new Set(graph.nodes.map((n) => projectOf(n.id)));
const missingProjects = Object.keys(truth.projects).filter((p) => !indexedProjects.has(p));

const detectablePairs = [...expected].filter(([, v]) => v.detectable);
const hit = detectablePairs.filter(([k]) => found.has(k));
const missed = detectablePairs.filter(([k]) => !found.has(k));
const trapHits = [...found].filter(([k]) => trapPairs.has(k));
const unexpected = [...found].filter(([k]) => !expected.has(k) && !trapPairs.has(k));
const bonus = [...found].filter(([k]) => expected.has(k) && !expected.get(k).detectable);

const pct = (n, d) => (d ? Math.round((100 * n) / d) + "%" : "n/a");
const line = (s = "") => console.log(s);

line("projects in truth: " + Object.keys(truth.projects).length + "   indexed: " + indexedProjects.size);
if (missingProjects.length) line("not indexed at all (no files in the export): " + missingProjects.join(", "));
line();
line("true project pairs (detectable): " + detectablePairs.length);
line("  found:   " + hit.length + "  (recall " + pct(hit.length, detectablePairs.length) + ")");
line("  missed:  " + missed.length);
line("pairs the Map reports: " + found.size);
line("  correct:                 " + hit.length + (bonus.length ? " + " + bonus.length + " that truth marks undetectable" : ""));
line("  trap pairs (false link): " + trapHits.length + " of " + trapPairs.size + " traps");
line("  other unexpected pairs:  " + unexpected.length);
const reported = found.size;
line("precision (not trap, not unexpected): " + pct(hit.length + bonus.length, reported));

const kindOf = (links) => [...new Set(links.map((l) => l.kind))].join("+");
if (missed.length) {
  line("\nMISSED");
  for (const [k, v] of missed) line("  " + k.replace("|", " <-> ") + "   [" + kindOf(v.links) + "] " + v.links.map((l) => l.how).join("; "));
}
if (trapHits.length) {
  line("\nTRAP HITS (false links)");
  for (const [k, v] of trapHits) line("  " + k.replace("|", " <-> ") + "   " + [...v.kinds].join("+") + "   | " + trapPairs.get(k).why + "   | " + v.examples.join(" ; "));
}
if (unexpected.length) {
  line("\nUNEXPECTED (not in truth, not a declared trap)");
  for (const [k, v] of unexpected) line("  " + k.replace("|", " <-> ") + "   " + [...v.kinds].join("+") + "   | " + v.examples.join(" ; "));
}
if (verbose) {
  line("\nFOUND");
  for (const [k] of hit) line("  " + k.replace("|", " <-> "));
}
process.exit(0);
