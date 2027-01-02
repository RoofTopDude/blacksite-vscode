import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { describeKinds, knownProjects, ProjectCommands, type CommandRun, type ProjectCommand } from "../../src/project-commands.js";

let root: string;
let kept: ProjectCommand[];
let memory: ProjectCommands;
const GODOT = path.resolve("/tools/Godot_v4.8.exe");

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "blacksite-commands-"));
  for (const file of ["game/project.godot", "web/package.json", "web/src/a.ts"]) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), file.endsWith(".godot") ? "config/name=\"Probe\"\n" : "{}");
  }
  kept = [];
  let day = 0;
  memory = new ProjectCommands(root, { read: () => kept, write: (next) => { kept = next; } }, () => new Date(Date.UTC(2027, 0, 1 + day++)));
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const ran = (line: string, more: Partial<CommandRun> = {}): void => {
  const [command = "", ...args] = line.split(" ");
  memory.record({ command, args, exitCode: 0, ...more });
};

describe("ProjectCommands", () => {
  it("keeps what a project is run, checked and built with, by project", () => {
    ran(`${GODOT} --path game`, { process: true, exitCode: null });
    ran("npm test", { cwd: "web" });
    ran("npm run build", { cwd: "web/src" });
    expect(kept.map(({ project, purpose }) => `${project} ${purpose}`)).toEqual(["web build", "web check", "game run"]);
    expect(memory.program("godot")).toBe(GODOT);
    const text = memory.describe(["game"]);
    expect(text).toBe(`- run game: \`${GODOT} --path game\` (process_start): worked once, last 2027-01-01`);
  });

  it("leaves out looking around, one-off commands and anything that holds a secret", () => {
    for (const line of ["git status", "ls -la", "node scripts/once.mjs", "powershell -Command Get-ChildItem;dir"]) ran(line);
    ran("npm run build --token=abc123");
    ran("npm run build", { args: ["run", "build", "Bearer sk-" + "a1b2".repeat(9)] });
    expect(kept).toEqual([]);
  });

  it("counts the same use once although its numbers change", () => {
    ran(`${GODOT} --headless --path game --quit-after 60`);
    ran(`${GODOT} --headless --path game --quit-after 600`);
    expect(kept).toMatchObject([{ purpose: "check", worked: 2, words: expect.arrayContaining(["600"]) }]);
  });

  it("marks a command that fails, and lets one that works take its place", () => {
    ran("npm run dev", { cwd: "web", process: true, exitCode: null });
    ran("npm run dev", { cwd: "web", process: true, exitCode: 1, failed: true });
    expect(memory.describe(["web"])).toContain("did not work: it did not run to its end");
    ran("npm run dev -- --port 3001", { cwd: "web", process: true, exitCode: null });
    expect(memory.describe(["web"]).split("\n")).toEqual([expect.stringContaining("--port 3001")]);
  });

  it("keeps a check that found something wrong, and never learns one that only failed", () => {
    ran("npm test", { cwd: "web" });
    ran("npm test", { cwd: "web", exitCode: 1 });
    ran("npm run build", { cwd: "web", exitCode: 1 });
    expect(kept).toMatchObject([{ purpose: "check", worked: 2 }]);
  });

  it("takes the agent's word that something did not do its job", () => {
    ran(`${GODOT} --path game`, { process: true, exitCode: null });
    expect(memory.correct(`${GODOT} --path game`, "the user saw no window")).toBe(true);
    expect(memory.correct("something else", "x")).toBe(false);
    expect(memory.describe(["game"])).toContain("did not work: the user saw no window");
  });

  it("describes a known kind of project once, with where its program is", () => {
    ran(`${GODOT} --path game`, { process: true, exitCode: null });
    const text = describeKinds(knownProjects(root, ["", "game", "web"]), (kind) => memory.program(kind));
    expect(text).toContain("Godot project \"Probe\" in game:");
    expect(text).toContain(GODOT);
    expect(describeKinds(knownProjects(root, ["web"]), () => undefined)).toBe("");
  });
});
