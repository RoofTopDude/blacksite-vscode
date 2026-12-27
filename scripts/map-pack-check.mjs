#!/usr/bin/env node
/* Map SDK, Phase 5 exit check: the four Map packages work when installed from packed tarballs into
   a clean project, as a consumer would get them.

     npm run build:map && node scripts/map-pack-check.mjs

   Packs map-core, map-node, map-mcp and map-cli, installs the tarballs into a new temporary
   project (their third-party dependencies come from the registry), checks `npx blacksite-map`,
   and runs scripts/map-cli-smoke.mjs against the installed CLI. */

import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const npx = process.platform === "win32" ? "npx.cmd" : "npx";
const shell = process.platform === "win32";
const work = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "map-pack-")));
const tarballs = path.join(work, "tarballs");
const project = path.join(work, "project");
fs.mkdirSync(tarballs);
fs.mkdirSync(project);

let ok = false;
try {
  const packed = [];
  for (const pkg of ["map-core", "map-node", "map-mcp", "map-cli"]) {
    const out = execFileSync(npm, ["pack", `--workspace=@blacksite-agent/${pkg}`, "--pack-destination", tarballs, "--json"], { cwd: repoRoot, encoding: "utf8", shell });
    const [info] = JSON.parse(out);
    packed.push(path.join(tarballs, info.filename));
    console.log(`packed ${info.filename}: ${info.entryCount} files, ${(info.size / 1024).toFixed(0)} KB${info.files.some((file) => file.path === "LICENSE") ? ", with LICENSE" : ", NO LICENSE"}`);
  }

  fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "map-pack-check", private: true, type: "module" }, null, 2));
  execFileSync(npm, ["install", "--no-audit", "--no-fund", ...packed], { cwd: project, stdio: "inherit", shell });

  const version = spawnSync(npx, ["--no-install", "blacksite-map", "--version"], { cwd: project, encoding: "utf8", shell });
  console.log(`npx blacksite-map --version: ${version.stdout.trim()} (exit ${version.status})`);
  if (version.status !== 0 || version.stdout.trim() !== "0.1.0") throw new Error("npx blacksite-map failed");

  const cli = path.join(project, "node_modules", "@blacksite-agent", "map-cli", "dist", "cli.js");
  const linked = fs.lstatSync(path.join(project, "node_modules", "@blacksite-agent", "map-core")).isSymbolicLink();
  console.log(`installed copies, not links back into the repository: ${!linked}`);
  const smoke = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "map-cli-smoke.mjs"), "--cli", cli], { stdio: "inherit" });
  ok = smoke.status === 0 && !linked;
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
console.log(ok ? "\nPack check passed." : "\nPack check FAILED.");
process.exit(ok ? 0 : 1);
