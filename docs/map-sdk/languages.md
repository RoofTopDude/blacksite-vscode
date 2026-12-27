# What the Map resolves, per language

The Map reads each file's text and extracts what it imports with per-language patterns. It then
resolves each specifier against the files actually in the workspace. It needs no build, compiler
or language server. An optional symbol layer (call, reference and inheritance edges) can be added
by a host that has language servers; the VS Code extension does this.

## Imports

| Language | What becomes an edge |
| --- | --- |
| TypeScript / JavaScript (`ts`, `tsx`, `js`, `jsx`, `mjs`, `cjs`), Vue, Svelte | Relative imports and re-exports, `require`, dynamic `import()`. `tsconfig`/`jsconfig` `paths` and `baseUrl` (with `extends`). Workspace packages by name, through `package.json` `exports`, `imports`, `main`, `types` and `source`, with `dist` → `src` twins, across every root. |
| Python | Dotted and relative imports, submodules, source roots from `pyproject.toml` / `setup.cfg` (a `src` layout included), and `__init__.py` re-exports |
| Go | Module imports through `go.mod` (and `go.work`); a package import reaches every file in the package |
| Rust | `mod` and `use`, and sibling workspace crates by name |
| C# | `using` and `using static`, matched to the types a namespace declares |
| PHP | `use`, matched to declared namespaces and types |
| Java | Fully qualified imports |
| C / C++ | `#include` |
| Ruby | `require` and `require_relative` |
| CSS / SCSS | `@import` and `@use` |
| HTML, Razor / Blazor | Script, style and asset references; partials and components |
| Markdown | Links and code spans that name a file in the workspace |
| Manifests | `package.json` entry points, Cargo, `requirements.txt`, Makefiles, docker-compose build contexts |

## Projects and services

- **Projects** come from about twenty manifest kinds: `package.json` workspaces, pnpm, Lerna, Nx,
  Turbo, Rush, Cargo, `go.mod` / `go.work`, `pyproject.toml`, `setup.cfg`, Maven, Gradle,
  `.csproj` / `.sln`, Bazel. Declared dependencies between projects become `project_ref` edges.
  The overview compares them with the imports that actually exist.
- **Service relationships** (`api`, `event`, `data`, `config`) match routes declared by
  providers against calls made by clients:
  - Providers: Express, Nest, Flask, Django, FastAPI, Spring, JAX-RS, ASP.NET, Laravel, Symfony,
    Go routers (net/http, gin, echo, chi, gorilla), Rust (actix, axum, rocket), gRPC, GraphQL.
  - Clients: `fetch`, axios, `requests`, httpx, Guzzle, reqwest, `java.net.http`.
  - Route prefixes compose. docker-compose ports and service hostnames resolve `localhost` and
    service URLs. Environment variables in `.env` files resolve the hosts they name.
  - Each edge carries a confidence and the evidence that supports it.
- **Co-change** comes from git history: files that keep changing in the same commits. It covers
  every language.

## Measured on this repository

Specifiers that resolved to an indexed file, at commit `a60475f` (Phase 1 baselines, 2026-11-12).
The unresolved ones are mostly external packages (`vscode`, `react`, Node built-ins). The "relative
misses" column counts the true misses: `./` or `/` specifiers that did not resolve.

| Lang | Files | Specifiers | Resolved | % | Relative misses |
| --- | --- | --- | --- | --- | --- |
| ts | 774 | 3,591 | 2,275 | 63.4 | 16 |
| md | 49 | 957 | 602 | 62.9 | 53 |
| tsx | 120 | 857 | 665 | 77.6 | 0 |
| json | 97 | 398 | 22 | 5.5 | 15 |
| mjs | 20 | 82 | 4 | 4.9 | 0 |
| html | 5 | 26 | 5 | 19.2 | 0 |

`node scripts/map-baseline.mjs` re-measures these numbers.
