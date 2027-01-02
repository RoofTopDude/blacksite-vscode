# Blacksite

An AI coding agent for VS Code that can see more than the open file: the shape of the codebase,
the plan, follow-up work, project context, and the actions it has taken.

Blacksite is **bring-your-own-key**. You connect your own Anthropic, OpenAI, Google Gemini, OpenRouter, or AWS Bedrock account, and your tokens are billed by that provider directly. Blacksite never proxies your requests through a server of ours, because there isn't one.

## What's in it

**Chat** — an agentic loop with a large tool surface: file reads and surgical edits, shell execution, search, LSP-backed code intelligence (symbols, navigation, hierarchies, diagnostics, rename, code actions), browser automation, and MCP server support. Edits are previewed and approved before they touch disk.

**Diagrams and charts** — the agent draws flows, call sequences, state machines, schemas and plans as
Mermaid diagrams, and scatter, stacked-bar, histogram, heatmap and box-plot charts with its own
`chart` block, in chat and in the documents it writes. It checks a diagram with Mermaid's parser
before sending it, and keeps a large one as a file it patches in place instead of redrawing. Open any
of them in a full-size viewer with pan, zoom, a minimap, live source editing, and SVG or PNG export.

**Presentations** — ask for a deck and get slides with charts, diagrams, 3D renders and video clips on
them. The agent checks every slide as a picture. Present from VS Code or a browser, or save an editable
PowerPoint file, a PDF or a video. Clips can be cut from any longer video. All of it is made locally.

**Codebase Map** — a rendered star-field of your repository. Files are stars, relationships are
arcs, and folders form territories; a separate Services lens shows deployable units and typed
routes. The agent queries the same graph for impact analysis, path finding, and neighborhood lookup.

**Plans** — durable multi-phase plans with per-step state, so long-running work survives session boundaries and the agent can pick up where it left off.

**Tickets & Board** — a local queue for follow-up work that matters but should not derail the
current task. Triage it in the sidebar, move it across a full-width board, connect it to a plan, and
see the affected territory on the map.

**Base Context** — curated topics and file snippets that ride along in every request, for the project knowledge that doesn't live in any one file.

**External Data** — connect your own PostgreSQL databases, browse and query them, and choose which tables and columns the agent may read. Your database enforces it, and the agent never sees a password.

**Data** — browse, query, and search what Blacksite stores for the project.

**Map Notes** — durable annotations on files and relationships, with git history and diffs.

**Browser & Research** — web search through your model provider's built-in search (Claude, OpenAI, ChatGPT, Gemini, OpenRouter, AWS) or Brave, domain-scoped HTTPS reads, exact-value input review, structured local-browser forms and optional independent reviewer delegation. Public Chromium rendering remains unavailable pending a proven network boundary. [Setup and limitations](docs/guide/browser-research.md).

**Execution Runs** — retained, seekable evidence for bounded browser and local-tool sequences.
Scrub synchronized actions, screenshots, DOM/accessibility state, console/network events, and
partial failures in Run Explorer; compare iterations or replay file activity on the Codebase Map.

**Ticket Loops** — supervised unattended queue execution. Watch parallel subagent lanes use tools
in real time, inspect continuation-review decisions, track spend separately for every execution,
and hand a lane back to Chat for help. Routine scoped edits can proceed while you are away; risky
or ambiguous work blocks only its ticket so the rest of the queue keeps moving.

## Requirements

- VS Code 1.139 or newer
- An API key for at least one supported provider: Anthropic, OpenAI, Google Gemini, OpenRouter, or AWS Bedrock. A ChatGPT subscription or a Google account can stand in for a key

## Install

Download the latest `.vsix` from [Releases](https://github.com/RoofTopDude/blacksite-vscode/releases) and install it:

```bash
code --install-extension blacksite-vscode-<version>.vsix
```

Or in VS Code: **Extensions → ⋯ → Install from VSIX…**

Then run **Blacksite: Set API Key** from the command palette and pick your provider.

Blacksite checks for updates on startup and every three hours after that, and can install them in place. Turn that off with `blacksite.updates.checkOnStartup` if you'd rather manage versions yourself.

## Getting started

1. Open the Blacksite icon in the activity bar.
2. **Blacksite: Set API Key** — choose a provider and paste your key. Keys are stored in VS Code's `SecretStorage`, never in settings files.
3. Ask for something in the Chat panel.
4. Open **Blacksite: Open Codebase Map** to watch the index build.

Settings under the `blacksite.*` namespace cover provider selection, model and generation controls,
tool groups, map performance, permissions, data tools, and update behavior. The
[public documentation](https://blacksite-agent.com/docs/) explains the defaults before listing
advanced options.

## Privacy

Blacksite is a tool that reads your code and sends portions of it to a third-party language model provider of your choosing. That is the entire point of it, and you should understand the shape of it before you install:

- **What is sent:** the files, selections, diagnostics, terminal output, and workspace context relevant to your request, plus whatever a tool call retrieves, to the provider you configured.
- **Where it goes:** directly from your machine to that provider's API. There is no Blacksite server in the path, and no telemetry is collected.
- **What stays local:** the codebase index, plans, tickets, base context, map annotations,
  Execution Runs, execution logs, and the embedded database all live in `.blacksite/` in your
  workspace. Ticket Loop definitions, lane traces, and per-execution spend ledgers stay there too.
- **Your keys:** stored in VS Code's `SecretStorage` (OS keychain), never written to settings or logs.

Your provider's own data-retention and training policies apply to everything Blacksite sends them. Read those too.

## Licensing

Blacksite is **source-available, not open source**. The source is public so you can read exactly what the agent does with your code before you trust it with your repository — public access to the source does not grant commercial-use rights.

**Free** for personal projects, research, study, hobby use, and qualifying noncommercial organizations, under the [PolyForm Noncommercial License 1.0.0](LICENSE.md). That file contains the controlling PolyForm license text for noncommercial rights.

**Commercial use requires a separate written license.** That includes work for a for-profit company, client work, internal business operations, and CI or unattended agent workflows for a business — whether or not Blacksite ships in the resulting product.

**One exception:** the Codebase Map's packages, [`map-core`](packages/map-core), [`map-node`](packages/map-node), [`map-mcp`](packages/map-mcp) and [`map-cli`](packages/map-cli) under `packages/`, are open source under the Apache License 2.0. Their own LICENSE and NOTICE files cover them; the rest of this repository is under the license above.

| Document | What it covers |
| --- | --- |
| [LICENSE.md](LICENSE.md) | PolyForm Noncommercial 1.0.0 — the canonical noncommercial grant |
| [COMMERCIAL-LICENSING.md](COMMERCIAL-LICENSING.md) | A plain-language boundary, flexible pricing approach, and how to start a conversation |
| [EVALUATION-LICENSE.md](EVALUATION-LICENSE.md) | The 30-day commercial evaluation grant |
| [COMMERCIAL-LICENSE-AGREEMENT.md](COMMERCIAL-LICENSE-AGREEMENT.md) | The paid commercial agreement and Order Form template |
| [CONTRIBUTOR-LICENSE-AGREEMENT.md](CONTRIBUTOR-LICENSE-AGREEMENT.md) | Rights granted with contributions |

Commercial licensing enquiries: **[mgriffith@blacksite-agent.com](mailto:mgriffith@blacksite-agent.com)**

Security controls and the zero-cost local/CI scanning pipeline are documented in
[`docs/security.md`](docs/security.md). Run `npm run security` before publishing.

There is no one-size-fits-all public commercial price. We would love to talk with interested people
and negotiate pricing that fits their use case, team, automation, deployment, and support needs.

> The commercial, evaluation, and contributor agreements are drafts pending legal review; governing law, venue, and the licensing entity are not yet set. They describe the intended terms but should not be executed until counsel has reviewed them.

## Building from source

```bash
npm install
npm run build          # webview bundles + extension host
npm run test:unit      # 3500+ unit tests
npm run test:coverage  # the same suite, with coverage thresholds
npm run package:vsix   # produces a .vsix
```

`packages/` holds three vendored workspace libraries (`local-runtime`, `file-content`, `browser-bridge-protocol`) that are aliased and bundled into `out/extension.js` at build time.

[ARCHITECTURE.md](ARCHITECTURE.md) maps the codebase — the host/webview split, the agent loop, where
durable state lives, and the known rough edges. [CONTRIBUTING.md](CONTRIBUTING.md) covers setup, the
checks CI runs, and house style. Security issues go through [SECURITY.md](SECURITY.md), not the
public issue tracker.

## Changelog

See [CHANGELOG.md](CHANGELOG.md).
