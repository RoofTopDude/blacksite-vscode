/* Pure specifier → workspace-file resolution against a known file set.
   Relative specifiers (plus Python dotted modules, Go module imports, and Java
   FQCNs) resolve to workspace files; bare npm/registry specifiers return null
   unless a tsconfig/jsconfig alias maps them back into the tree. */

import { dirOf, joinPosix, matchBySuffix, normalizeGraphPath } from "./graph-model.js";
import { aliasCandidates, type TsAliasTable } from "./tsconfig-paths.js";
import { resolveGoImport, type GoModule } from "./go-modules.js";
import type { CSharpIndex } from "./csharp-index.js";
import type { PhpIndex } from "./php-index.js";
import { GODOT_LANGS, resolveGodot, type GodotIndex } from "./godot.js";
import { workspacePackageCandidates, type WorkspacePackageIndex } from "./workspace-packages.js";

export { joinPosix };

const JSISH_EXTS = ["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "d.ts", "json", "css", "scss", "less", "vue", "svelte", "astro"];
const STYLE_EXTS = ["css", "scss", "less"];
const C_LANGS = new Set(["c", "h", "cpp", "hpp", "cc", "cxx", "hxx", "hh"]);
const JSISH_LANGS = new Set(["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "vue", "svelte", "astro"]);

function probeJsish(candidate: string, files: ReadonlySet<string>): string | null {
  if (files.has(candidate)) return candidate;
  /* TS sources import "./x.js" — probe the sibling .ts/.tsx before extensions. */
  const jsToTs = candidate.replace(/\.(m|c)?js$/, ".$1ts");
  if (jsToTs !== candidate) {
    if (files.has(jsToTs)) return jsToTs;
    const tsx = candidate.replace(/\.js$/, ".tsx");
    if (files.has(tsx)) return tsx;
  }
  for (const ext of JSISH_EXTS) {
    if (files.has(`${candidate}.${ext}`)) return `${candidate}.${ext}`;
  }
  for (const ext of JSISH_EXTS) {
    if (files.has(`${candidate}/index.${ext}`)) return `${candidate}/index.${ext}`;
  }
  return null;
}

function resolvePython(fromPath: string, spec: string, files: ReadonlySet<string>, ctx?: ResolveContext): string | null {
  let base: string;
  let rest = spec;
  const relative = spec.startsWith(".");
  if (relative) {
    /* ".mod" = sibling, "..mod" = parent, etc. */
    let dots = 0;
    while (dots < rest.length && rest[dots] === ".") dots += 1;
    rest = rest.slice(dots);
    base = dirOf(fromPath);
    for (let i = 1; i < dots; i += 1) {
      if (!base) return null;
      base = dirOf(base);
    }
  } else {
    base = ""; // absolute module path from workspace root
  }
  const relModule = rest.split(".").filter(Boolean).join("/");
  const joined = relModule ? (base ? `${base}/${relModule}` : relModule) : base;
  if (!joined) return null;
  if (files.has(`${joined}.py`)) return `${joined}.py`;
  if (files.has(`${joined}/__init__.py`)) return `${joined}/__init__.py`;
  if (!relative && relModule) {
    /* Multi-root: node ids carry the folder name, so "the workspace root" of an
       absolute module is the importing file's own root first. Then every
       source root a pyproject/setup.cfg declares (src/ layouts, poetry
       `from`) — most specific first. Both are exact probes, so they are tried
       before the fuzzier suffix fallback below. */
    /* The importing file's own source roots before anyone else's: in a folder of many Python
       projects, every project's folder is a source root, and trying them longest-name first
       bound `from gen.mod import x` to whichever other project also has a `gen/mod.py`. */
    const sourceRoots = ctx?.pythonSourceRoots ?? [];
    const containsImporter = (root: string): boolean => fromPath.startsWith(`${root}/`);
    const bases = [
      ...(rootPrefixOf(fromPath, ctx) ? [rootPrefixOf(fromPath, ctx)!] : []),
      ...sourceRoots.filter(containsImporter),
      ...sourceRoots.filter((root) => !containsImporter(root)),
    ];
    for (const root of bases) {
      const candidate = `${root}/${relModule}`;
      if (files.has(`${candidate}.py`)) return `${candidate}.py`;
      if (files.has(`${candidate}/__init__.py`)) return `${candidate}/__init__.py`;
    }
  }
  /* An absolute module path assumes its top-level package sits at the workspace
     root. When the package instead lives under a source root — `src/`, a service
     directory, a `packages/*` layout — the root-relative probe above misses.
     That gap is worst exactly where it hurts most: script/CLI entrypoint modules
     (the high-fan-out integration points) overwhelmingly use absolute imports.
     Retry the dotted path as a suffix so `myapp.services.foo` binds to
     `<any-source-root>/myapp/services/foo.py`. */
  if (!relative && ctx?.byBasename) {
    const parts = rest.split(".").filter(Boolean);
    const last = parts[parts.length - 1];
    if (last && parts.length >= 2) {
      const fileHits = matchBySuffix(ctx.byBasename.get(`${last.toLowerCase()}.py`) ?? [], `${parts.join("/")}.py`);
      if (fileHits.length > 0) return pickNearest(fileHits, fromPath);
      const pkgHits = matchBySuffix(ctx.byBasename.get("__init__.py") ?? [], `${parts.join("/")}/__init__.py`);
      if (pkgHits.length > 0) return pickNearest(pkgHits, fromPath);
    } else if (last && parts.length === 1) {
      /* A bare `import foo` (one segment) carries no path context at all —
         unlike the multi-segment case above, matchBySuffix on a single-segment
         target degenerates to "every file named foo.py anywhere," so there is
         no meaningful suffix to disambiguate with. A common generic name
         (utils.py, types.py, config.py) legitimately exists many times in a
         real codebase; guessing among them with pickNearest's "shortest path"
         tie-break would silently wire the file to the wrong one. Only resolve
         when the name is genuinely unique workspace-wide — a real recall win
         for distinctively-named local modules, with no new precision risk. */
      const fileHits = ctx.byBasename.get(`${last.toLowerCase()}.py`) ?? [];
      if (fileHits.length === 1) return fileHits[0]!;
      const pkgHits = ctx.byBasename.get("__init__.py")?.filter((p) => dirOf(p).split("/").pop()?.toLowerCase() === last.toLowerCase()) ?? [];
      if (pkgHits.length === 1) return pkgHits[0]!;
    }
  }
  return null;
}

function resolveStyle(fromPath: string, spec: string, files: ReadonlySet<string>): string | null {
  const joined = joinPosix(dirOf(fromPath), normalizeGraphPath(spec));
  if (joined === null) return null;
  if (files.has(joined)) return joined;
  for (const ext of STYLE_EXTS) {
    if (files.has(`${joined}.${ext}`)) return `${joined}.${ext}`;
  }
  /* scss partial: "dir/name" → "dir/_name.scss" */
  const idx = joined.lastIndexOf("/");
  const partial = idx === -1 ? `_${joined}` : `${joined.slice(0, idx)}/_${joined.slice(idx + 1)}`;
  for (const ext of STYLE_EXTS) {
    if (files.has(`${partial}.${ext}`)) return `${partial}.${ext}`;
  }
  return null;
}

const JSON_CONFIG_EXTS = ["json", "jsonc", "yaml", "yml"];

/** JSON config reference ($ref / extends / references path / relative or bare
    string): resolved relative to the referencing file's directory first. Probes
    the path as-is, then common config extensions, then a `tsconfig.json` inside
    a referenced directory (tsconfig project references point at a folder).

    A *bare* path ("src/popup.html", "scripts/gen.js") is additionally retried
    against each ancestor directory: configs routinely write paths relative to
    the project or workspace root rather than their own folder
    (.vscode/settings.json, nested manifests). A web-root-absolute path
    ("/icons/icon.png") retries workspace-root-relative. A bare package
    specifier (e.g. an `extends` naming an npm config) simply won't join to a
    workspace file, so it yields no edge. */
function resolveJson(fromPath: string, spec: string, files: ReadonlySet<string>, ctx?: ResolveContext): string | null {
  const clean = spec.replace(/[?#].*$/, "").trim();
  if (!clean) return null;
  const probe = (base: string | null): string | null => {
    if (!base) return null;
    if (files.has(base)) return base;
    for (const ext of JSON_CONFIG_EXTS) {
      if (files.has(`${base}.${ext}`)) return `${base}.${ext}`;
    }
    if (files.has(`${base}/tsconfig.json`)) return `${base}/tsconfig.json`;
    return null;
  };
  if (clean.startsWith("/")) {
    /* Web-root-absolute: in a multi-root workspace the "root" is the importing
       file's own folder, whose name prefixes every node id. */
    const rootPrefix = rootPrefixOf(fromPath, ctx);
    return (rootPrefix ? probe(`${rootPrefix}/${normalizeGraphPath(clean.slice(1))}`) : null)
      ?? probe(normalizeGraphPath(clean.slice(1)));
  }
  const normalized = normalizeGraphPath(clean);
  const direct = probe(joinPosix(dirOf(fromPath), normalized));
  if (direct) return direct;
  if (clean.startsWith(".")) return null; // explicitly dir-relative — no fallback
  let dir = dirOf(fromPath);
  while (dir) {
    dir = dirOf(dir);
    const hit = probe(dir ? `${dir}/${normalized}` : normalized);
    if (hit) return hit;
  }
  return null;
}

/* Manifest filenames a package/build-context directory reference points at,
   most-specific ecosystems first. A compose `build:` context often holds only a
   Dockerfile, so that's included too. */
const MANIFEST_DIR_TARGETS = [
  "Cargo.toml", "package.json", "pyproject.toml", "setup.py", "setup.cfg",
  "go.mod", "pom.xml", "build.gradle", "build.gradle.kts", "Dockerfile",
];

/** A `manifest-dir:` reference (a Cargo path dep, workspace member, editable
    requirements install, or compose build context) names a package/build
    directory. Resolve it dir-relative, then bind to the manifest that
    directory carries (or to the path itself when it already names a file).
    Glob members (`crates/*`) name no single file and yield no edge. */
function resolveManifestDir(fromPath: string, spec: string, files: ReadonlySet<string>): string | null {
  const clean = spec.replace(/[?#].*$/, "").trim().replace(/\/+$/, "");
  if (!clean || /[*?]/.test(clean)) return null;
  const joined = joinPosix(dirOf(fromPath), normalizeGraphPath(clean));
  if (joined === null) return null;
  /* A context that resolves to the workspace root joins to "" (e.g. `build: .`
     in a repo-root compose file); the manifest then sits at the root with no
     directory prefix, so probe the bare filename rather than "/<file>". */
  if (joined && files.has(joined)) return joined;
  for (const target of MANIFEST_DIR_TARGETS) {
    const probe = joined ? `${joined}/${target}` : target;
    if (files.has(probe)) return probe;
  }
  /* Manifests whose filename varies or that the fixed list leaves out: a .NET folder holds only
     `<Name>.csproj`, a Swift package `Package.swift`, and so on. Without this a compose
     `build: ../users-api` pointing at a C# project bound to nothing. */
  return filesByDir(files).get(joined)?.find((file) => MANIFEST_FALLBACK_RE.test(file)) ?? null;
}

const MANIFEST_FALLBACK_RE = /(?:\.(?:csproj|fsproj|vbproj|sln)|\/(?:Package\.swift|composer\.json|Gemfile|mix\.exs|pubspec\.yaml|build\.sbt|requirements\.txt|Makefile))$/i;

/** Files directly inside each directory, built once per corpus file set. A module or build
    directory reference names a directory, and resolving one by scanning the whole set for
    every reference would cost a corpus pass per reference. */
const dirIndexes = new WeakMap<ReadonlySet<string>, Map<string, string[]>>();

function filesByDir(files: ReadonlySet<string>): Map<string, string[]> {
  let index = dirIndexes.get(files);
  if (index) return index;
  index = new Map();
  for (const file of files) {
    const dir = dirOf(file);
    const list = index.get(dir);
    if (list) list.push(file);
    else index.set(dir, [file]);
  }
  for (const list of index.values()) list.sort();
  dirIndexes.set(files, index);
  return index;
}

/** A `tf-module:` reference (a Terraform `source` or Terragrunt `config_path`) names a module
    directory; a module is every .tf/.hcl file directly inside it. */
function resolveTerraformModule(fromPath: string, spec: string, files: ReadonlySet<string>): string[] {
  const joined = joinPosix(dirOf(fromPath), normalizeGraphPath(spec));
  if (joined === null || joined === dirOf(fromPath)) return [];
  return (filesByDir(files).get(joined) ?? []).filter((file) => /\.(?:tf|hcl)$/i.test(file));
}

/** A `path-up:` reference is a relative path whose base directory is not known: a shell script
    is usually run from its project's root, not from its own folder, so `../shared/x.proto` in
    `svc/scripts/gen.sh` means `shared/x.proto`. Try the file's own directory, then each
    ancestor; only an indexed file counts. */
function resolvePathUp(fromPath: string, spec: string, files: ReadonlySet<string>): string | null {
  const clean = normalizeGraphPath(spec.replace(/[?#].*$/, "").trim());
  if (!clean || /[*?$]/.test(clean)) return null;
  const self = normalizeGraphPath(fromPath);
  for (let dir = dirOf(self); ; dir = dirOf(dir)) {
    const joined = joinPosix(dir, clean);
    if (joined !== null && joined !== self && files.has(joined)) return joined;
    if (!dir) return null;
  }
}

/** A `path:` reference (a Makefile include, requirements `-r`, compose
    `dockerfile:`/`env_file:`) names a concrete file. Resolve dir-relative
    first, then workspace-root-relative (orchestration paths are frequently
    written from the repo root); only a real file becomes an edge. */
function resolvePathRef(fromPath: string, spec: string, files: ReadonlySet<string>): string | null {
  const clean = spec.replace(/[?#].*$/, "").trim();
  if (!clean || /[*?]/.test(clean)) return null;
  const joined = joinPosix(dirOf(fromPath), normalizeGraphPath(clean));
  if (joined !== null && files.has(joined)) return joined;
  if (!clean.startsWith("..")) {
    const rootRel = normalizeGraphPath(clean.replace(/^\.\//, ""));
    if (files.has(rootRel)) return rootRel;
  }
  return null;
}

/** C/C++ #include "x": relative to the including file's directory. Includes
    already carry an extension; probe the joined path as-is. */
function resolveInclude(fromPath: string, spec: string, files: ReadonlySet<string>): string | null {
  const joined = joinPosix(dirOf(fromPath), normalizeGraphPath(spec));
  if (joined === null) return null;
  return files.has(joined) ? joined : null;
}

/** Rust `mod foo;` (tagged "mod:foo") → sibling foo.rs or foo/mod.rs. */
function resolveRustMod(fromPath: string, name: string, files: ReadonlySet<string>): string | null {
  const dir = dirOf(fromPath);
  const base = dir ? `${dir}/${name}` : name;
  if (files.has(`${base}.rs`)) return `${base}.rs`;
  if (files.has(`${base}/mod.rs`)) return `${base}/mod.rs`;
  return null;
}

/** The crate root directory (where lib.rs/main.rs lives) for a Rust file:
    the nearest ancestor that holds one, falling back to the nearest `src/`
    ancestor. `crate::` paths resolve relative to this. */
function rustCrateSrc(fromPath: string, files: ReadonlySet<string>): string | null {
  let fallback: string | null = null;
  for (const dir of ancestorDirs(fromPath)) {
    const prefix = dir ? `${dir}/` : "";
    if (files.has(`${prefix}lib.rs`) || files.has(`${prefix}main.rs`)) return dir;
    if (fallback === null && (dir === "src" || dir.endsWith("/src"))) fallback = dir;
  }
  return fallback;
}

/** The directory a Rust file's own module owns (where its submodules live):
    `a/b.rs` and `a/b/mod.rs` both own `a/b`; a crate/module root file
    (lib/main/mod.rs) owns its containing directory. `self::` resolves here. */
function rustModuleDir(fromPath: string): string {
  const dir = dirOf(fromPath);
  const name = fromPath.slice(fromPath.lastIndexOf("/") + 1).replace(/\.rs$/, "");
  if (name === "mod" || name === "lib" || name === "main") return dir;
  return dir ? `${dir}/${name}` : name;
}

/** Rust `use crate::a::b::C;` / `use self::x;` / `use super::y::Z;` (tagged
    `use:<path>`). Only crate-internal prefixes resolve — an external crate path
    (`serde::…`, or a sibling workspace crate named by crate name) returns null
    rather than guessing a file. The last path segment is usually an item (type
    /fn), so resolution tries the full path as a module file, then drops
    trailing segments until a module file matches. */
function resolveRustUse(fromPath: string, path: string, files: ReadonlySet<string>, ctx?: ResolveContext): string | null {
  const segs = path.split("::").map((s) => s.trim()).filter(Boolean);
  if (segs.length === 0) return null;
  let base: string | null;
  let rest: string[];
  if (segs[0] === "crate") {
    base = rustCrateSrc(fromPath, files);
    rest = segs.slice(1);
  } else if (segs[0] === "self") {
    base = rustModuleDir(fromPath);
    rest = segs.slice(1);
  } else if (segs[0] === "super") {
    let b = rustModuleDir(fromPath);
    rest = segs.slice(1);
    while (rest[0] === "super") { b = dirOf(b); rest = rest.slice(1); }
    base = dirOf(b);
  } else if (ctx?.rustCrates?.has(segs[0]!)) {
    /* A sibling workspace crate named by its crate identifier. Only crates a
       Cargo.toml in the corpus declares resolve — registry crates never do. */
    base = ctx.rustCrates.get(segs[0]!)!;
    rest = segs.slice(1);
  } else {
    return null;
  }
  if (base === null) return null;
  for (let end = rest.length; end >= 0; end -= 1) {
    const stem = [base, ...rest.slice(0, end)].filter(Boolean).join("/");
    if (!stem) continue;
    if (files.has(`${stem}.rs`)) return `${stem}.rs`;
    if (files.has(`${stem}/mod.rs`)) return `${stem}/mod.rs`;
    if (end === 0) {
      if (files.has(`${stem}/lib.rs`)) return `${stem}/lib.rs`;
      if (files.has(`${stem}/main.rs`)) return `${stem}/main.rs`;
    }
  }
  return null;
}

/** Ruby require_relative / relative require: dir-relative, `.rb` optional. */
function resolveRuby(fromPath: string, spec: string, files: ReadonlySet<string>): string | null {
  const joined = joinPosix(dirOf(fromPath), normalizeGraphPath(spec));
  if (joined === null) return null;
  if (files.has(joined)) return joined;
  if (files.has(`${joined}.rb`)) return `${joined}.rb`;
  return null;
}

/** PHP require/include: dir-relative for ./ and ../, else try workspace-root
    relative (many projects require a repo-root-relative path). `.php` optional. */
function resolvePhp(fromPath: string, spec: string, files: ReadonlySet<string>): string | null {
  const clean = normalizeGraphPath(spec).replace(/^\.\//, "");
  const candidates = [
    joinPosix(dirOf(fromPath), clean),
    clean.startsWith("../") ? null : clean, // root-relative fallback
  ];
  for (const base of candidates) {
    if (base === null) continue;
    if (files.has(base)) return base;
    if (files.has(`${base}.php`)) return `${base}.php`;
  }
  return null;
}

/** HTML src/href: relative asset reference; the extension is written out, so
    probe the joined path as-is. */
function resolveHtmlAsset(fromPath: string, spec: string, files: ReadonlySet<string>): string | null {
  const withoutQuery = spec.replace(/[?#].*$/, "");
  const joined = joinPosix(dirOf(fromPath), normalizeGraphPath(withoutQuery));
  if (joined === null) return null;
  return files.has(joined) ? joined : null;
}

/** Razor view/component reference (tagged "view:..."): a Layout / partial /
    component named by path or by bare name. Paths resolve root- or dir-
    relative; bare names resolve against a basename index of .cshtml/.razor
    files (built once by the indexer), preferring a sibling, then a Shared view,
    then the shortest path. */
function resolveView(
  fromPath: string,
  raw: string,
  files: ReadonlySet<string>,
  ctx?: ResolveContext,
): string | null {
  const name = raw.replace(/^~\//, "").replace(/[?#].*$/, "").trim();
  if (!name) return null;
  if (name.includes("/")) {
    const bases = [normalizeGraphPath(name)];
    const rel = joinPosix(dirOf(fromPath), normalizeGraphPath(name));
    if (rel) bases.push(rel);
    for (const base of bases) {
      if (files.has(base)) return base;
      for (const ext of ["cshtml", "razor"]) if (files.has(`${base}.${ext}`)) return `${base}.${ext}`;
    }
    return null;
  }
  const index = ctx?.byBasename;
  if (!index) return null;
  const stripped = name.replace(/\.(cshtml|razor)$/i, "").toLowerCase();
  for (const ext of ["cshtml", "razor"]) {
    const candidates = index.get(`${stripped}.${ext}`);
    if (candidates && candidates.length > 0) return pickView(candidates, fromPath);
  }
  return null;
}

/** Pick among equally-valid candidates: a sibling in the importer's directory
    first (most likely the intended one), else the shortest path. */
/** Among same-suffix candidates, the one that shares the most leading folders with the importer
    (a sibling first), then the shortest path. Shortest-path alone picked another project's file
    whenever two projects in one workspace use the same package layout. */
function pickNearest(candidates: readonly string[], fromPath: string): string {
  const dir = dirOf(fromPath);
  const sibling = candidates.find((p) => dirOf(p) === dir);
  if (sibling) return sibling;
  const from = dir.split("/");
  const shared = (path: string): number => {
    const parts = dirOf(path).split("/");
    let n = 0;
    while (n < parts.length && n < from.length && parts[n] === from[n] && parts[n] !== "") n += 1;
    return n;
  };
  return [...candidates].sort((a, b) => shared(b) - shared(a) || a.length - b.length)[0] ?? candidates[0]!;
}

/** Razor-specific tie-break on top of pickNearest: a Shared/ view beats an
    arbitrary shortest-path guess when there's no same-directory sibling. */
function pickView(candidates: readonly string[], fromPath: string): string {
  const dir = dirOf(fromPath);
  return (
    candidates.find((p) => dirOf(p) === dir)
    ?? candidates.find((p) => /(?:^|\/)shared\//i.test(p))
    ?? [...candidates].sort((a, b) => a.length - b.length)[0]
    ?? candidates[0]!
  );
}

/** Java: a fully-qualified `import a.b.C;` maps to a file whose path ends in
    `a/b/C.java`, under whatever source root the project uses (src/main/java,
    src/, or none). Resolution is a suffix match against the basename index so
    source roots need no special-casing. `import a.b.*;` (a whole package) is
    skipped — it names a directory, not a file.

    A static import `import static a.b.C.member;` (tagged `static:a.b.C.member`
    by import-scan.ts) has an extra trailing segment; when the full name
    doesn't resolve, dropping the last segment recovers the class. That retry
    is gated on the static tag — without it, a plain `import a.b.C;` that fails
    to resolve is a genuine miss (an external/third-party class), not a
    static-member import, and retrying one segment up would silently wire the
    file to an unrelated class that merely shares a package prefix. */
function resolveJava(fromPath: string, spec: string, files: ReadonlySet<string>, ctx?: ResolveContext): string | null {
  const isStatic = spec.startsWith("static:");
  const dotted = (isStatic ? spec.slice(7) : spec).trim();
  if (!dotted || dotted.endsWith(".*")) return null;

  const tryFqcn = (fqcn: string): string | null => {
    const parts = fqcn.split(".").filter(Boolean);
    if (parts.length === 0) return null;
    const rel = `${parts.join("/")}.java`;
    if (files.has(rel)) return rel;
    const index = ctx?.byBasename;
    if (!index) return null;
    const candidates = index.get(`${parts[parts.length - 1]!.toLowerCase()}.java`);
    if (!candidates || candidates.length === 0) return null;
    const matches = matchBySuffix(candidates, rel);
    return matches.length > 0 ? pickNearest(matches, fromPath) : null;
  };

  const direct = tryFqcn(dotted);
  if (direct) return direct;
  if (!isStatic) return null;
  const parts = dotted.split(".");
  return parts.length >= 2 ? tryFqcn(parts.slice(0, -1).join(".")) : null;
}

const JVM_WORKSPACE_EXTS = ["kt", "kts", "scala", "java"];

/** Kotlin and Scala imports use JVM-style dotted names. Probe source-root
    suffixes rather than assuming `src/main/<lang>` so Gradle/Maven, generated
    trees, and mixed Java/Kotlin/Scala projects all share the same resolver. */
function resolveJvmWorkspaceImport(
  fromPath: string,
  spec: string,
  files: ReadonlySet<string>,
  ctx?: ResolveContext,
): string | null {
  let dotted = spec.trim().replace(/^_root_\./, "");
  if (!dotted || dotted.endsWith(".*") || dotted.endsWith("._")) return null;
  const tryDotted = (value: string): string | null => {
    const parts = value.split(".").filter(Boolean);
    if (parts.length === 0) return null;
    const stem = parts.join("/");
    for (const ext of JVM_WORKSPACE_EXTS) {
      const rel = `${stem}.${ext}`;
      if (files.has(rel)) return rel;
      const bucket = ctx?.byBasename?.get(`${parts[parts.length - 1]!.toLowerCase()}.${ext}`);
      if (!bucket) continue;
      const matches = matchBySuffix(bucket, rel);
      if (matches.length > 0) return pickNearest(matches, fromPath);
    }
    return null;
  };
  const direct = tryDotted(dotted);
  if (direct) return direct;
  /* Kotlin/Scala can import a nested type or object member. One conservative
     retry at the containing type recovers `pkg.Type.member` / `pkg.Outer.Inner`
     without walking arbitrary package prefixes. */
  const parts = dotted.split(".");
  const tail = parts[parts.length - 1] ?? "";
  const parent = parts[parts.length - 2] ?? "";
  const canBeMemberOrNestedType = /^[a-z_]/.test(tail) || (/^[A-Z]/.test(tail) && /^[A-Z]/.test(parent));
  if (!canBeMemberOrNestedType) return null;
  dotted = parts.length > 1 ? parts.slice(0, -1).join(".") : "";
  return dotted ? tryDotted(dotted) : null;
}

function probeFile(base: string | null, extensions: readonly string[], files: ReadonlySet<string>): string | null {
  if (!base) return null;
  if (files.has(base)) return base;
  for (const ext of extensions) if (files.has(`${base}.${ext}`)) return `${base}.${ext}`;
  return null;
}

function resolveDart(fromPath: string, spec: string, files: ReadonlySet<string>, ctx?: ResolveContext): string | null {
  const clean = spec.replace(/[?#].*$/, "").trim();
  if (!clean || clean.startsWith("dart:")) return null;
  if (!clean.startsWith("package:")) {
    return probeFile(joinPosix(dirOf(fromPath), normalizeGraphPath(clean)), ["dart"], files);
  }
  const uri = clean.slice("package:".length);
  const slash = uri.indexOf("/");
  if (slash <= 0 || slash === uri.length - 1) return null;
  const packageName = uri.slice(0, slash);
  const packageRel = normalizeGraphPath(uri.slice(slash + 1));
  const suffix = `lib/${packageRel}`;
  for (const direct of [`${packageName}/${suffix}`, suffix]) {
    const hit = probeFile(direct, ["dart"], files);
    /* Root-level lib/ is the current package only when the importer also lives
       under that root. A nested package URI must match its directory name. */
    if (hit && (direct !== suffix || fromPath.startsWith("lib/"))) return hit;
  }
  const targetName = packageRel.slice(packageRel.lastIndexOf("/") + 1).toLowerCase();
  const bucket = ctx?.byBasename?.get(targetName) ?? [];
  const suffixLower = `/${suffix.toLowerCase()}`;
  const matches = bucket.filter((candidate) => {
    const lower = candidate.toLowerCase();
    if (!(lower === suffix.toLowerCase() || lower.endsWith(suffixLower))) return false;
    const beforeLib = lower.slice(0, lower.length - suffixLower.length);
    return beforeLib === packageName.toLowerCase() || beforeLib.endsWith(`/${packageName.toLowerCase()}`);
  });
  return matches.length > 0 ? pickNearest(matches, fromPath) : null;
}

function ancestorDirs(fromPath: string): string[] {
  const out: string[] = [];
  let current = dirOf(fromPath);
  for (;;) {
    out.push(current);
    if (!current) break;
    current = dirOf(current);
  }
  return out;
}

function resolveLua(fromPath: string, spec: string, files: ReadonlySet<string>): string | null {
  const directFile = spec.startsWith("lua-file:");
  const module = spec.startsWith("lua:");
  const raw = spec.slice(directFile ? "lua-file:".length : module ? "lua:".length : 0).trim();
  if (!raw || /^[a-z]+:/i.test(raw)) return null;
  const modulePath = directFile || raw.startsWith(".") ? normalizeGraphPath(raw) : raw.replace(/\./g, "/");
  const bases = raw.startsWith(".")
    ? [joinPosix(dirOf(fromPath), modulePath)]
    : ancestorDirs(fromPath).map((dir) => dir ? `${dir}/${modulePath}` : modulePath);
  for (const base of bases) {
    const hit = probeFile(base, ["lua"], files);
    if (hit) return hit;
    if (base && files.has(`${base}/init.lua`)) return `${base}/init.lua`;
  }
  return null;
}

function snakeCaseModuleSegment(value: string): string {
  return value
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

function resolveElixir(fromPath: string, spec: string, files: ReadonlySet<string>, ctx?: ResolveContext): string | null {
  if (spec.startsWith("elixir-file:")) {
    const raw = spec.slice("elixir-file:".length).trim();
    return probeFile(joinPosix(dirOf(fromPath), normalizeGraphPath(raw)), ["ex", "exs"], files);
  }
  const raw = spec.slice(spec.startsWith("elixir:") ? "elixir:".length : 0).trim();
  if (!raw) return null;
  const parts = raw.split(".").filter(Boolean).map(snakeCaseModuleSegment);
  const tryParts = (segments: readonly string[]): string | null => {
    if (segments.length === 0) return null;
    const stem = segments.join("/");
    for (const ext of ["ex", "exs"]) {
      const rel = `${stem}.${ext}`;
      if (files.has(rel)) return rel;
      const bucket = ctx?.byBasename?.get(`${segments[segments.length - 1]}.${ext}`) ?? [];
      const matches = matchBySuffix(bucket, rel);
      if (matches.length > 0) return pickNearest(matches, fromPath);
    }
    return null;
  };
  const exact = tryParts(parts);
  if (exact) return exact;
  /* Nested modules are commonly declared in their parent's file. */
  return parts.length > 1 ? tryParts(parts.slice(0, -1)) : null;
}

function resolveShell(fromPath: string, spec: string, files: ReadonlySet<string>): string | null {
  const clean = normalizeGraphPath(spec.trim());
  if (!clean || spec.startsWith("/") || /[$`*?{}]/.test(spec)) return null;
  const extensions = ["sh", "bash", "zsh", "ksh", "fish"];
  const local = probeFile(joinPosix(dirOf(fromPath), clean), extensions, files);
  if (local) return local;
  /* `source lib/common.sh` is often workspace-root-relative because scripts are
     launched from the repository root; only accept it when that file exists. */
  return clean.startsWith("../") ? null : probeFile(clean.replace(/^\.\//, ""), extensions, files);
}

function normalizeCSharpRef(value: string): string {
  return value.trim().replace(/^global::/, "").replace(/<[^>]+>/g, "");
}

/** Namespaces at or below this many declaring files fan out to every file (the
    old behavior) — small namespaces are cheap and type-matching would miss
    legitimate edges (extension methods, generic-inferred usage). Larger
    namespaces require a referenced-type match so a `using` doesn't link to
    hundreds of unrelated files. */
const CSHARP_SMALL_NAMESPACE = 6;

function resolveCSharpTargets(_fromPath: string, spec: string, ctx?: ResolveContext, referenced?: ReadonlySet<string>): string[] {
  const index = ctx?.csharp;
  if (!index) return [];
  const take = (hits: readonly string[] | undefined): string[] => hits ? [...new Set(hits)] : [];
  if (spec.startsWith("csharp-type:")) {
    return take(index.byType.get(normalizeCSharpRef(spec.slice("csharp-type:".length))));
  }
  if (spec.startsWith("csharp-alias:")) {
    const target = normalizeCSharpRef(spec.slice("csharp-alias:".length));
    const typeHits = take(index.byType.get(target));
    if (typeHits.length > 0) return typeHits;
    return take(index.byNamespace.get(target));
  }
  if (spec.startsWith("csharp-ns:")) {
    const namespaceName = normalizeCSharpRef(spec.slice("csharp-ns:".length));
    const nsFiles = index.byNamespace.get(namespaceName);
    if (!nsFiles) return [];
    /* Precise resolution only when we know what the consuming file references
       AND the namespace is big enough that fanning out would be noise. */
    if (referenced && nsFiles.length > CSHARP_SMALL_NAMESPACE) {
      const declaredTypes = index.typesByNamespace.get(namespaceName);
      if (declaredTypes) {
        const hits = new Set<string>();
        for (const [shortName, typeFiles] of declaredTypes) {
          if (!referenced.has(shortName)) continue;
          for (const file of typeFiles) hits.add(file);
        }
        /* No referenced type matched: the `using` is unused, or is for extension
           methods / global usings. Linking every file would be the hairball
           we're avoiding, so contribute no edge for this namespace. */
        return [...hits];
      }
    }
    return take(nsFiles);
  }
  return [];
}

function normalizePhpRef(value: string): string {
  return value.trim().replace(/^\\/, "");
}

/** Same size-gated fan-out rationale as CSHARP_SMALL_NAMESPACE, applied to
    PHP's PSR-4 `use` statements via php-index.ts. */
const PHP_SMALL_NAMESPACE = 6;

/** PHP counterpart to resolveCSharpTargets: resolves `php-type:`/`php-ns:`
    tagged specifiers (see import-scan.ts's PHP_USE_RE/PHP_NAMESPACE_DECL_RE)
    against the whole-codebase namespace/type index (php-index.ts). */
function resolvePhpTargets(_fromPath: string, spec: string, ctx?: ResolveContext, referenced?: ReadonlySet<string>): string[] {
  const index = ctx?.php;
  if (!index) return [];
  const take = (hits: readonly string[] | undefined): string[] => hits ? [...new Set(hits)] : [];
  if (spec.startsWith("php-type:")) {
    return take(index.byType.get(normalizePhpRef(spec.slice("php-type:".length))));
  }
  if (spec.startsWith("php-ns:")) {
    const namespaceName = normalizePhpRef(spec.slice("php-ns:".length));
    const nsFiles = index.byNamespace.get(namespaceName);
    if (!nsFiles) return [];
    if (referenced && nsFiles.length > PHP_SMALL_NAMESPACE) {
      const declaredTypes = index.typesByNamespace.get(namespaceName);
      if (declaredTypes) {
        const hits = new Set<string>();
        for (const [shortName, typeFiles] of declaredTypes) {
          if (!referenced.has(shortName)) continue;
          for (const file of typeFiles) hits.add(file);
        }
        return [...hits];
      }
    }
    return take(nsFiles);
  }
  return [];
}

/** Optional resolution context for references that can't be resolved from the
    specifier and file set alone — name-based lookups (Razor partials, Java
    FQCNs), tsconfig path aliases, and Go module prefixes. Built once per
    rebuild from the file set + project config. */
export interface ResolveContext {
  /** Lowercased basename-with-extension → workspace paths carrying it. */
  byBasename?: ReadonlyMap<string, string[]>;
  /** tsconfig/jsconfig `paths` + `baseUrl` aliases, nearest-config-first. */
  aliases?: TsAliasTable;
  /** `go.mod` module prefixes for resolving Go package imports to local files. */
  goModules?: readonly GoModule[];
  /** Directory → its .go files, precomputed once per rebuild so resolving a Go
      package import doesn't rescan the whole workspace file set every time. */
  goDirIndex?: ReadonlyMap<string, string[]>;
  /** Namespace/type index for resolving C# `using` references back to files. */
  csharp?: CSharpIndex;
  /** Namespace/type index for resolving PHP PSR-4 `use` references back to
      files — see graph/php-index.ts. */
  php?: PhpIndex;
  /** Global names and uids of each Godot project — see godot.ts. */
  godot?: GodotIndex;
  /** Python package re-export index: `packageDir -> (exportedName -> files)`,
      so `from pkg import Name` can resolve to the concrete submodule that
      declares Name rather than stopping at pkg/__init__.py. */
  pyReExports?: ReadonlyMap<string, ReadonlyMap<string, readonly string[]>>;
  /** Python module-level name index (`filePath -> declared def/class names`),
      built once per rebuild — see graph/python-index.ts. Used to resolve
      `from .sub import *` in the re-export index above; kept on the shared
      context (rather than a private buildPyReExportIndex detail) so it's
      available to any future Python resolution refinement without a second
      whole-corpus scan. */
  pythonIndex?: ReadonlyMap<string, ReadonlySet<string>>;
  /** package.json names declared in the corpus (all roots), so a bare
      `@acme/ui` import reaches the package's source — see workspace-packages.ts. */
  workspacePackages?: WorkspacePackageIndex;
  /** Cargo crate identifier (underscored) → its source dir, for sibling-crate
      `use other_crate::…` paths. */
  rustCrates?: ReadonlyMap<string, string>;
  /** Python source roots declared by pyproject/setup.cfg, most specific first. */
  pythonSourceRoots?: readonly string[];
  /** Workspace folder names when more than one root is open (node ids are then
      folder-qualified). Empty/absent in a single-root workspace. */
  rootNames?: readonly string[];
}

/** The multi-root folder prefix of a node id ("web" for "web/src/a.ts"), or
    null in a single-root workspace. */
function rootPrefixOf(fromPath: string, ctx?: ResolveContext): string | null {
  const names = ctx?.rootNames;
  if (!names || names.length < 2) return null;
  const head = fromPath.split("/", 1)[0] ?? "";
  return names.includes(head) ? head : null;
}

/** Build the basename index a ResolveContext needs. */
export function buildBasenameIndex(files: Iterable<string>): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const file of files) {
    const base = file.slice(file.lastIndexOf("/") + 1).toLowerCase();
    const list = index.get(base);
    if (list) list.push(file);
    else index.set(base, [file]);
  }
  return index;
}

/** Resolve one specifier from a file to another workspace file, or null when
    external/unresolvable. `files` must contain normalized forward-slash
    workspace-relative paths. */
export function resolveSpecifier(
  fromPath: string,
  spec: string,
  files: ReadonlySet<string>,
  ctx?: ResolveContext,
): string | null {
  const from = normalizeGraphPath(fromPath);
  const lang = from.slice(from.lastIndexOf(".") + 1).toLowerCase();
  const trimmed = spec.trim();
  if (!trimmed) return null;

  /* Manifest/orchestration references are tagged by the scanner and carry their
     own semantics regardless of the source file's language (Cargo.toml,
     requirements.txt, Makefile, compose YAML all funnel through these two). */
  if (trimmed.startsWith("manifest-dir:")) return resolveManifestDir(from, trimmed.slice("manifest-dir:".length), files);
  if (trimmed.startsWith("path:")) return resolvePathRef(from, trimmed.slice("path:".length), files);
  if (trimmed.startsWith("path-up:")) return resolvePathUp(from, trimmed.slice("path-up:".length), files);
  if (trimmed.startsWith("tf-module:")) return resolveTerraformModule(from, trimmed.slice("tf-module:".length), files)[0] ?? null;
  if (lang === "tf" || lang === "hcl" || lang === "tfvars" || lang === "sql") return null;

  if (lang === "py") return resolvePython(from, trimmed, files, ctx);
  if (lang === "json" || lang === "jsonc" || lang === "webmanifest") return resolveJson(from, trimmed, files, ctx);
  if (STYLE_EXTS.includes(lang)) return resolveStyle(from, trimmed, files);
  if (C_LANGS.has(lang)) return resolveInclude(from, trimmed, files);
  if (lang === "rs") {
    if (trimmed.startsWith("mod:")) return resolveRustMod(from, trimmed.slice(4), files);
    if (trimmed.startsWith("use:")) return resolveRustUse(from, trimmed.slice(4), files, ctx);
    return null;
  }
  if (GODOT_LANGS.has(lang)) return resolveGodot(from, trimmed, files, ctx?.godot);
  if (lang === "rb") return resolveRuby(from, trimmed, files);
  if (lang === "php") {
    if (trimmed.startsWith("php-type:") || trimmed.startsWith("php-ns:")) {
      const hits = resolvePhpTargets(from, trimmed, ctx);
      return hits.length > 0 ? pickNearest(hits, from) : null;
    }
    return resolvePhp(from, trimmed, files);
  }
  if (lang === "java") return resolveJava(from, trimmed, files, ctx);
  if (lang === "kt" || lang === "kts" || lang === "scala" || lang === "sc") {
    return resolveJvmWorkspaceImport(from, trimmed, files, ctx);
  }
  if (lang === "dart") return resolveDart(from, trimmed, files, ctx);
  if (lang === "lua") return resolveLua(from, trimmed, files);
  if (lang === "ex" || lang === "exs") return resolveElixir(from, trimmed, files, ctx);
  if (lang === "sh" || lang === "bash" || lang === "zsh" || lang === "ksh" || lang === "fish") {
    return resolveShell(from, trimmed, files);
  }
  if (lang === "cs") {
    const hits = resolveCSharpTargets(from, trimmed, ctx);
    return hits.length > 0 ? pickNearest(hits, from) : null;
  }
  if (lang === "html" || lang === "htm") return resolveHtmlAsset(from, trimmed, files);
  if (lang === "cshtml" || lang === "razor") {
    return trimmed.startsWith("view:")
      ? resolveView(from, trimmed.slice(5), files, ctx)
      : resolveHtmlAsset(from, trimmed, files);
  }

  /* TS/JS + single-file components (.vue/.svelte, whose <script> is an ES
     module). Relative specifiers resolve directly (Vue/Svelte targets included
     because JSISH_EXTS covers those extensions); a non-relative specifier gets
     one more chance through the tsconfig/jsconfig alias table before giving up,
     so `@app/*` / `~/lib/*` / baseUrl imports become real edges. */
  if (!trimmed.startsWith("./") && !trimmed.startsWith("../")) {
    if (ctx?.aliases && JSISH_LANGS.has(lang)) {
      /* Strip query/hash before matching, not just before probing — an exact
         (non-wildcard) alias like "@ui" must still match "@ui?raw" verbatim. */
      const aliasSpec = trimmed.replace(/[?#].*$/, "");
      for (const base of aliasCandidates(from, aliasSpec, ctx.aliases)) {
        const hit = probeJsish(base, files);
        if (hit) return hit;
      }
    }
    /* Then a package declared by a package.json anywhere in the workspace —
       npm/pnpm/yarn workspace links and cross-root imports. */
    if (ctx?.workspacePackages && JSISH_LANGS.has(lang)) {
      for (const base of workspacePackageCandidates(from, trimmed, ctx.workspacePackages)) {
        const hit = probeJsish(base, files);
        if (hit && hit !== from) return hit;
      }
    }
    return null;
  }
  const withoutQuery = trimmed.replace(/[?#].*$/, "");
  const joined = joinPosix(dirOf(from), normalizeGraphPath(withoutQuery));
  if (joined === null) return null;
  return probeJsish(joined, files);
}

/** Resolve a specifier to every workspace file it points at. Most languages
    name a single file (thin wrapper over resolveSpecifier); Go imports name a
    package directory and fan out to all of its source files. This is the entry
    point the indexer uses so a Go import contributes every real edge. */
export function resolveSpecifierTargets(
  fromPath: string,
  spec: string,
  files: ReadonlySet<string>,
  ctx?: ResolveContext,
  /** For `.cs` files: the PascalCase identifiers referenced in the consuming
      file (from referencedTypeNames). When present, a `using` on a large
      namespace resolves only to files declaring a referenced type. */
  csharpReferencedNames?: ReadonlySet<string>,
  /** For `.php` files: the PascalCase-ish identifiers referenced in the
      consuming file (from phpReferencedTypeNames), same role as
      csharpReferencedNames above but for PSR-4 `use` fan-out. */
  phpReferencedNames?: ReadonlySet<string>,
): string[] {
  const from = normalizeGraphPath(fromPath);
  const lang = from.slice(from.lastIndexOf(".") + 1).toLowerCase();
  if (spec.trim().startsWith("tf-module:")) return resolveTerraformModule(from, spec.trim().slice("tf-module:".length), files);
  if (lang === "go") return resolveGoImport(from, spec.trim(), files, ctx?.goModules ?? [], ctx?.goDirIndex);
  if (lang === "cs") return resolveCSharpTargets(from, spec.trim(), ctx, csharpReferencedNames).filter((target) => files.has(target));
  if (lang === "php" && (spec.trim().startsWith("php-type:") || spec.trim().startsWith("php-ns:"))) {
    return resolvePhpTargets(from, spec.trim(), ctx, phpReferencedNames).filter((target) => files.has(target));
  }
  if (lang === "py") return resolvePythonTargets(from, spec.trim(), files, ctx);
  const one = resolveSpecifier(from, spec, files, ctx);
  return one ? [one] : [];
}

/** Python resolution that also follows a package's __init__.py re-exports. A
    `from pkg import Name` yields the specs `pkg` and `pkg.Name`; when `pkg.Name`
    isn't itself a submodule file, the re-export index maps `Name` to the
    concrete submodule that declares it, so the consumer wires to the real
    implementing file (not just the package initializer). */
function resolvePythonTargets(from: string, spec: string, files: ReadonlySet<string>, ctx?: ResolveContext): string[] {
  const targets: string[] = [];
  const direct = resolveSpecifier(from, spec, files, ctx);
  if (direct) targets.push(direct);
  const reexports = ctx?.pyReExports;
  const lastDot = spec.lastIndexOf(".");
  if (reexports && lastDot > 0) {
    const moduleSpec = spec.slice(0, lastDot);
    const name = spec.slice(lastDot + 1);
    const moduleFile = resolveSpecifier(from, moduleSpec, files, ctx);
    if (moduleFile && moduleFile.endsWith("/__init__.py")) {
      const pkgDir = moduleFile.slice(0, -"/__init__.py".length);
      for (const target of reexports.get(pkgDir)?.get(name) ?? []) {
        if (target !== from && !targets.includes(target)) targets.push(target);
      }
    }
  }
  return targets.filter((target) => files.has(target));
}
