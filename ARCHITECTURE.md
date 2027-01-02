# Architecture

How Blacksite is put together, for someone reading the source for the first time. For what the
extension *does*, read the [README](README.md) and [`docs/guide/`](docs/guide/); for the security
model, [`docs/security.md`](docs/security.md).

Line counts below are approximate and will drift. They are here to convey proportion — which parts
are large enough to need a map — not as figures to keep updated.

## The shape of it

Blacksite is a single VS Code extension, bundled by esbuild into one `out/extension.js`. There is
no server. Everything runs either in the **extension host** (Node) or in a **webview** (browser
context), and those two halves talk only by `postMessage`.

```
 VS Code extension host (Node)                    Webviews (browser)
┌────────────────────────────────┐               ┌──────────────────────────┐
│ extension.ts    activation     │               │ src/webview/react/       │
│   ├─ ChatProvider ─────────────┼─ postMessage ─┼→  apps/chat              │
│   ├─ GraphProvider ────────────┼───────────────┼→  apps/graph             │
│   ├─ PlanningProvider, …       │               │   apps/{plans,tickets,   │
│   │                            │               │    runs,loops,data,…}    │
│   ├─ AgentSession  ← the loop  │               └──────────────────────────┘
│   │    └─ tools ──┐            │
│   └─ stores (disk)│            │               packages/  (bundled in)
└───────────────────┼────────────┘                 llm             model transport (npm workspace,
                    │                                              published as @blacksite-agent/llm)
                    │                              llm-cli         blacksite-llm, its terminal client
                    │                              local-runtime   fs/shell/git/MCP
                    │                              file-content    PDF/CSV/XLSX extract
                    ▼                              browser-bridge-protocol
        provider APIs (Anthropic, OpenAI,
        OpenRouter, Bedrock, ChatGPT via Codex)
        — direct from the user's machine, no proxy
```

## The two halves

**Extension host.** Owns all state, all disk access, all credentials, and every network call.
Nothing in a webview is trusted with any of those.

**Webviews.** React apps under `src/webview/react/` (~34k lines), one bundle per surface, built by
Vite separately from the host bundle. They render and collect input; they never read the filesystem
or hold a key. Each is served by `webview-html.ts` under a strict CSP (`default-src 'none'`, a
per-render nonce, locally bundled fonts).

`src/webview/react/lib/protocol.ts` is the message contract between the halves. Host-side, each
provider's `onDidReceiveMessage` is the entry point — `ChatProvider._onMessage` and its two
siblings, `_onSettingsMessage` and `_onCredentialMessage`.

## The agent loop

`src/agent-session.ts` is the core. `AgentSession.send()` is the agentic loop: build a request,
stream a provider turn through `@blacksite-agent/llm`, run whatever tools the model called, feed
the results back, repeat until the model stops or a limit trips.

Around that loop sit the concerns that make long-horizon work survivable, each of which is why the
file is as large as it is: context compaction, tool-result overflow paging, verification and
map-note enforcement, duplicate-round detection, subagent lanes, checkpointing.

Extracted from it, and the right place to look first:

| Module | What it owns |
| --- | --- |
| `packages/llm/` | Everything that talks to a model provider: see below |
| `src/agent/contracts.ts` | The session's public types: its events, options and the providers the host hands it |
| `src/agent/system-prompt.ts` | The cached half of the system prompt. It holds judgement and the facts of the environment; how to use a tool belongs in that tool's description |
| `src/agent/tool-host.ts`, `tool-handlers.ts` | What a tool call may reach (`ToolHost`), and one handler per tool that the session runs itself |
| `src/agent/background-jobs.ts` | Calls that go on while the agent works: starting, stopping, what the agent is told |
| `src/agent/lanes.ts` | Subagent lanes, as the agent's tools see them |
| `src/context/pressure.ts` | How full the context is between provider reports, and whether another compaction would help |
| `src/agent/transcript-hygiene.ts` | The attached-context envelope, and the passes that shrink a transcript before it is persisted (image stubs, browser-payload redaction) |
| `src/agent/tool-output-store.ts` | Caps tool results for the model and serves `tool_output_page` / `tool_output_search` from the context archive |
| `src/context/` | The context ledger (what each request carries), the tool-result archive, the stable/live layout of attached context, and context reports. Pure apart from the archive's disk tier. See [`docs/context-economy-implementation-plan.md`](docs/context-economy-implementation-plan.md) |
| `src/tools/definitions.ts` | Every tool's schema and description — the agent's entire advertised surface |

**The chat host.** `src/chat-provider.ts` connects a chat view to a session: it builds the session,
relays its events, and answers the webview. The parts with a life of their own are separate:

| Module | What it owns |
| --- | --- |
| `src/chat/session-slot.ts` | The live session. A settings change during a run marks it stale; the run finishes on the settings it started with. Never set the session to null anywhere else |
| `src/chat/setting-updates.ts`, `settings-schema.ts` | Which webview messages change which setting, how each value is checked, and the settings' types and defaults |
| `src/chat/plan-run-controller.ts` | Plan runs: preflight, pausing, step snapshots, isolated copies, the report |
| `src/chat/attachment-intake.ts` | Files, images, folders and mentions added to a message |
| `src/run-problem.ts` | Turns a provider's error into the title, sentence and buttons on the error card |
| `src/shared/questions.ts` | What a `question_card` call means: repairs a loose call, checks it, reads the answer, and words it for the agent. The tool, the card and the editor tab all use it |
| `src/question-previews.ts`, `src/preview-render.ts` | Build each preview into a document and draw it out of sight in the same kind of sandbox the card uses. If the two sandboxes ever differ, a preview can pass the check and still fail in front of the user |
| `src/webview/react/preview-runtime/` | What a preview can import: `blacksite/stage` (a timeline with shots and tracks), `blacksite/models`, and `blacksite/look` (film rendering, materials and forms made in code). Every moment is drawn from its time alone, which is what lets one source be a card, a sheet of pictures and an exported video. `capture.ts` and `encode.ts` run in the hidden browser instead |
| `src/webview/react/preview-runtime/look/film.ts` | Draws a scene two ways. Live, each frame is drawn once and the effects are worked out from the picture. Saved, it is drawn many times with the lights, lens, shutter and pixel grid moved a little, and averaged. The renderer counts frames only when the browser shows one, so `nextFrame()` has to move the count on, or moments drawn back to back repeat the first one's effects |
| `src/shared/preview-direction.ts` | A camera and sliders set by hand. The card, the check before it, the library and the exporter all read this one shape, which is also the shape a scene's own source uses |
| `src/webview/react/preview-runtime/hand.ts` | Lets the user hold a scene's camera without the scene's code knowing: the held pose is applied where three.js works out the camera's matrix, so whatever the scene sets is still there when they let go |
| `src/preview-modules.ts` | How a preview's imports resolve: the project's packages first, then Blacksite's own copies of React and three.js, then `library/<name>`. A preview that uses `blacksite/look` gets Blacksite's three.js if the project's is another release |
| `src/shared/chart-spec.ts`, `chart-render.ts`, `diagram-spec.ts`, `diagram-layout.ts` | The `chart` and `diagram` blocks: read leniently, with a warning for every field that is not understood, then drawn as SVG without a browser. The chat, documents, slides and saved files all use the same drawing |
| `src/visuals/drawing.ts`, `src/webview/react/preview-runtime/measure.ts` | How the agent sees a chart, diagram, slide or page: a picture, and findings in words (cut off, too small, overlapping, faint) for models and routes that cannot take the picture. A finding must be true of what the user sees, so it is measured in the drawn page and not guessed from the source |
| `src/shared/deck.ts`, `deck-layout.ts`, `deck-html.ts` | A presentation. The parser reads `*.deck.md`; the layout gives every piece of a slide its place in a 1280 by 720 box; the page and the PowerPoint file are both made from those places, which is what keeps them alike. A new kind of block needs all of them, and `src/deck/pptx.ts` |
| `src/deck/` | What a deck needs from the host: its files and clips (`prepare.ts`), its outputs, its tab. `native-chart.ts` makes a chart PowerPoint can edit, or gives the reason it has to be a picture: a chart that says something else than the one on the slide is worse than one that cannot be edited |
| `src/video/` | Reads and cuts video files in the hidden browser. The browser fetches them from `src/loopback-page.ts` by byte range, so a file's size does not matter, and frames come from the decoder: a `<video>` element says `seeked` before the new picture is there. VS Code itself plays only H.264 in `.mp4`, and hears only uncompressed sound, so a video for a webview goes through `playable.ts`. Tests run in Chrome, which plays everything and does not notice |
| `src/preview-save.ts` | Which kinds of file each preview can be saved as. The agent's export tool, the presentation tab and the library page all go through it |
| `src/library/library.ts` | The project's library in `.blacksite/library/`: items on disk, what the user decided about each, and which passed-over ones to drop |
| `src/question-panel.ts` | The same questions side by side in an editor tab. Both places share one draft |
| `src/surface-host.ts` | The one sidebar view. It shows one page at a time, and can open a page in an editor tab. Two views in one container would bring back VS Code's stacked section headings |
| `src/chat/page-handoff.ts` | What the chat page knew when another page took its place, and every message it has missed since. The next chat page starts from the first and replays the second |
| `src/webview/react/lib/activity.ts`, `footprint.ts` | The chat's plain-words account of the agent: tool calls as phrases, and which files it has read and changed. The transcript and the status bar both read these |

**The model transport: `packages/llm`.** Every provider request is built and parsed in this
package, published privately as `@blacksite-agent/llm` (see its
[README](packages/llm/README.md)). It is an npm workspace; the extension, its tests and the
webview use its TypeScript directly through the `source` export condition, so there is no
separate build step during development.

- **Requests in, events out.** Each turn, `AgentSession` builds a plain-data `ModelRequest`
  (`_buildModelRequest`): history, tool plan, thinking plan, context tail, hosted search. A
  `ModelClient` (one per session; it keeps the capability latches) sends it on the right route
  and yields `ProviderTurnStreamEvent`s. `ProviderTurnRunner` folds them into a result and owns
  retries and the outage wait.
- **Routes.** Anthropic, Bedrock Converse, Bedrock Mantle, OpenAI Chat Completions (also
  OpenRouter), OpenAI Responses and Gemini each live in `packages/llm/src/providers/`; the per-provider
  wire converters are in `packages/llm/src/wire/`. Adding a provider means a route, a wire
  module and a stop-reason normalizer — not touching the loop.
- **What a route offers beyond a reply is asked for, not assumed.** `hostedSearchRouteFor`,
  `serviceTiersFor`, `openAIResponsesUse`, `supportsProReasoning` and the effort tables answer for a
  provider and model; the session, the settings page and the request all use the same answers. A
  wrong guess costs one refused request: the route drops the feature, says so, and remembers it
  (`TransportLatches`).
- **Hosted search** runs inside the reply, except on Bedrock, where it is a request of its own
  (`HostedSearchRoute.separate`) that our `web_search` tool makes. Consent is per provider, in
  `ResearchHost`; what a provider needs replayed is a `provider_native` block.
- **ChatGPT** is a `ModelTransport` over the Codex app-server (`packages/llm/src/node/`), and
  `AgentSessionOptions.modelTransport` accepts any other transport the same way.
- **Gemini on a Google account is not a route.** Google lets other programs put an interface on its
  own agent, Antigravity CLI, and forbids using that sign-in as a model for another agent's loop.
  See the next section.
- **Boundaries.** Lint keeps the package off `vscode`, `src/` and Node built-ins (outside
  `src/node`); `tests/browser/llm-core-browser.spec.ts` runs the core in Chrome.
- **Request snapshots.** `tests/unit/provider-request-snapshots.spec.ts` pins the exact body each
  route sends. Prompt caching depends on byte-identical prefixes, so a snapshot diff is a
  behaviour change to review, never something to accept just to pass.

**An agent with its own loop: `src/external-agent/`.** With Gemini on a Google account,
`AgentSession` does not run its own loop. `_sendExternal` hands the whole request to an
`ExternalAgent`, today only `AntigravityService`, which runs `agy acp` and speaks the
[Agent Client Protocol](https://agentclientprotocol.com) to it.

- `acp-connection.ts` is the JSON-RPC pipe, `antigravity-service.ts` the account, the conversations
  and one turn's events, `acp-tools.ts` the agent's tool calls in Blacksite's terms.
- `src/agent/external-turn.ts` turns those events into the session's own: transcript rows, approvals
  through the session's gate, diffs through the journal, hooks, and history another provider can
  continue from. Command rules come from `LocalRuntime.shellLineOutcome`, which judges the line as
  every shell might read it, because the agent chooses the shell.
- The agent's conversation is carried on only while `chatFingerprint` matches the chat it left. After
  a rewind or another provider's turn it gets a new conversation and a transcript of the chat.
- **Nothing else may use it.** `_modelCredential` throws for it, so a new feature that asks for a
  model fails with the reason instead of sending the account somewhere it may not go. Only
  `_chatCredential` lets it through. Keep it that way: Google's terms allow the interface, not a
  proxy, and an account used as one can be closed.

## Tools and the runtime boundary

Tool *schemas* live in `src/tools/definitions.ts`. Tool *execution* is split deliberately:

- `packages/local-runtime/` — filesystem, shell, git, tests, MCP clients. This is the security
  boundary: path containment (canonicalized with `realpath`, not just lexically; writes never leave
  the workspace, reads may reach installed toolchains or, with approval, elsewhere — see
  `toolchain-roots.ts`), the command
  classifier that sorts operations into read/write/network/destructive tiers, and the argument
  blocklist that refuses inline-eval vectors. Nothing here may block the extension host, which every
  other extension shares: processes go through `run-process.ts`, and searches that ripgrep can't
  serve run in a worker (`search-host.ts`). Every process is `spawn`/`execFile` with an argv
  array, never a command line the model wrote. The one exception is Windows, where a command that
  is not an `.exe` (an `npm.cmd` shim, a batch file) can only start through `cmd.exe`: `planSpawn`
  builds that line itself and quotes each argument.
- `src/` services — anything needing VS Code APIs or extension state: LSP, diagnostics, the
  Codebase Map, browser automation, the data workbench.

**Approvals.** `command-effects.ts` in the runtime reads a command, including what is inside a shell
line or a wrapper, and gives it a level. `src/command-policy.ts` and `src/approval-scope.ts` decide
what an answer covers, and `src/approval-gate.ts` is the one place consent is asked for.

| Level | Example | Outcome |
| --- | --- | --- |
| `read`, `local` | `git status`, `mkdir` | Runs |
| `routine` | the project's own tests, builds, linters | Runs once the project's checks are allowed |
| `review` | installs, network, unknown programs | Asks, or goes to the reviewer in Auto-approve |
| `irreversible` | force push, `rm -rf`, publish | Always asks, whatever was allowed before |

With Bypass permissions on (`src/bypass-permissions.ts`) none of these ask. The chat provider answers
in three places: the session's gate through `_approvalReviewer`, edits through
`createAutoModeEditProvider`, and browser proposals through `BrowserApprovalCoordinator`.
`_createApprovalPromise` is the backstop: every chat card goes through it. Refusals are decided
before a gate is reached, so bypass never sees them. A new kind of approval must go through one of
these.

A command that can't be fully read is `review` at least. New rules belong in `command-effects.ts`,
with a case in `tests/unit/command-effects.spec.ts`.

## Durable state

Everything persistent lives in `.blacksite/` in the workspace, written through
`src/shared/durable-file.ts` (atomic write, JSON document with a schema version). The stores:

| Store | File | Holds |
| --- | --- | --- |
| `planning-store.ts` | `planning.json` | Multi-phase plans, per-step state, todo runs |
| `ticket-store.ts` | `tickets.json` | The local work queue |
| `base-context-store.ts` | `base-context.json`, `workspace-rules.md` | Curated topics; user-authored rules |
| `graph-annotation-store.ts` | `map-notes.json` | Notes on files and relationships |
| `runs/run-store.ts` | `runs/` | Execution Run evidence |
| `memory-store.ts` | `context.md`, `memory.md` | Project narrative and agent memory |
| `data/` | `data.db` | The embedded SQLite workbench |

**Credentials are never here.** API keys, MCP tokens, and OAuth registrations live in VS Code
`SecretStorage` only.

## The per-turn context path

Worth understanding before touching anything near it, because it is hot: it runs once per
*tool-call round-trip*, not once per user message.

`AgentSession._refreshWorkspaceContext()` → `ChatProvider._buildWorkspaceContextBlock()` →
`workspace-context.ts`'s `gatherWorkspaceSnapshot()`, which assembles open files, diagnostics, git
status, project shape, instruction files, plans, tickets, base context, and map overview into the
block appended after the provider's cache breakpoint.

Most of it is cached, with the invalidation strategy chosen per source:

- **File-watcher invalidated** — project shape, instruction files (`AGENTS.md`, `CLAUDE.md`, …).
  They essentially never change mid-session.
- **Write-invalidated** — the planning document and base-context topics, which only this extension
  writes.
- **mtime+size validated** — `context.md`, `memory.md`, `workspace-rules.md`. These are *not* on
  the watcher, deliberately: `memory_append` writes mid-turn and the agent must see its own note on
  the very next round-trip, which a debounced watcher would delay.
- **Deliberately live** — diagnostics and git status. Stale values here would have the agent plan
  its next edit against pre-edit state.

If you add a disk read to this path, pick one of those four and say which in a comment.

## The Codebase Map

`src/graph/` (~11k lines) indexes the workspace into files, relationships, and folder territories,
rendered with PixiJS in `apps/graph`. The point is that it is *one* index: the same graph the user
navigates is what the agent queries through `map_*` tools via `graph-agent-gateway.ts`. Impact
analysis, path finding, and neighborhood lookup all read that shared snapshot, recomputed once per
index generation rather than per consumer.

## Larger subsystems

| Directory | Lines | What it is |
| --- | --- | --- |
| `src/webview/react/` | ~34k | All webview UI |
| `src/graph/` | ~11k | Codebase Map indexing |
| `src/sequences/` | ~4.7k | Bounded browser/local tool sequences |
| `src/runs/` | ~3.8k | Execution Run capture and retention |
| `src/loops/` | ~3.2k | Ticket Loops — supervised unattended queue execution |
| `src/data/` | ~2.5k | Blacksite's own store for a project (SQLite), its migrations, and the Data page's host |
| `src/database/` | ~2.5k | The user's PostgreSQL connections: one process per login, the agent's role, and the port its `database_*` tools use |
| `src/tools/` | ~2.6k | Tool definitions |
| `packages/llm/` | ~9.5k | Model transport (`@blacksite-agent/llm`) |
| `packages/` (others) | ~9k | Local runtime, file-content extraction, browser-bridge protocol, the `blacksite-llm` CLI |

## Known rough edges

Honest notes, so nobody assumes the current shape is the intended one:

- **`src/` root is flat** — ~41k lines across ~110 files with no subfoldering, while the
  subsystems above are organized. New code should prefer a directory.
- **`agent-session.ts` (~5k) and `chat-provider.ts` (~5k) are still large.** Compaction and context
  upkeep stay in the session because they share its live state; the session factory in
  `ChatProvider` is what an agent-core package would need next.
- **`mcp-panel.ts` is hand-rolled vanilla-JS webview markup**, inconsistent with every other
  surface being React. It escapes its interpolations (`esc()`), but it is the odd one out.
- **`docs/responsiveness-and-file-size-review.md`** catalogs congestion and performance findings
  in more depth, with a status header marking what has since been fixed. Its inventory numbers
  predate substantial growth — re-measure before relying on them.

## Build and test

```
npm run build          # vite (webviews) then esbuild (host) → out/
npm run compile        # tsc --noEmit, extension host
npm run typecheck:webview
npm run lint
npm run test:unit      # ~5.7k tests, node environment
npm run test:coverage  # same suite with V8 coverage thresholds
npm run test:browser   # Playwright, against the built webviews
node tests/integration/smoke/run.mjs   # opens every surface in a real VS Code
npm run security       # static scan + dependency advisories
```

`tests/unit/helpers/vscode-mock.ts` is aliased over the `vscode` module, which is what lets host
code be unit-tested outside a real extension host.
