import * as fs from "node:fs";
import * as path from "node:path";

/** Files that give a project a build, test or lint command of its own. */
const MANIFESTS = new Set([
  "package.json", "deno.json", "deno.jsonc", "cargo.toml", "go.mod", "pyproject.toml", "setup.py", "setup.cfg", "pytest.ini", "tox.ini", "noxfile.py",
  "project.godot", "makefile", "justfile", "cmakelists.txt", "meson.build", "pom.xml", "build.gradle", "build.gradle.kts", "gemfile", "rakefile", "composer.json",
  "mix.exs", "package.swift", "pubspec.yaml", "build.sbt", "dune-project", "stack.yaml", "project.clj",
]);
const MANIFEST_EXTENSIONS = new Set([".sln", ".slnx", ".csproj", ".fsproj", ".vbproj", ".cabal", ".xcodeproj"]);

/**
 * Whether a folder holds anything that could check the code in it. Only its absence is used: where
 * there is none, asking the agent for a check it cannot run wastes a step and teaches it nothing.
 */
export function hasProjectCheck(folder: string): boolean {
  try {
    return fs.readdirSync(folder).some((name) => MANIFESTS.has(name.toLowerCase()) || MANIFEST_EXTENSIONS.has(path.extname(name).toLowerCase()));
  } catch {
    return true; // unreadable: do not conclude that nothing is there
  }
}

/** The project a folder belongs to, relative to the workspace ("" for its root): the nearest one above with a manifest. */
export function nearestProject(workspaceRoot: string, folder: string): string {
  const inside = path.relative(workspaceRoot, folder).replace(/\\/g, "/");
  if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) return "";
  const parts = inside.split("/");
  for (; parts.length; parts.pop()) {
    const at = path.join(workspaceRoot, ...parts);
    if (fs.existsSync(at) && hasProjectCheck(at)) return parts.join("/");
  }
  return "";
}
