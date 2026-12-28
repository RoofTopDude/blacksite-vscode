# Providers, Keys & Models

Blacksite talks to five model providers. You supply the account and the credentials; requests go
straight from your machine to that provider's API. There is no Blacksite server in the path, so
your provider's own dashboard is the authoritative record of what you spent and what you sent.

If model APIs are new to you, start with **Choosing a provider** and **Storing your key**. The
sections about thinking controls, caching, and provider-specific options are useful later, not
requirements for a first request.

---

## Choosing a provider

| Provider | Setting value | Credentials | Notes |
| --- | --- | --- | --- |
| **Anthropic** | `anthropic` | API key | The default. Direct access to the Claude family. |
| **OpenRouter** | `openrouter` | API key | One key, many vendors' models. Easiest way to try several. |
| **OpenAI** | `openai` | API key or ChatGPT sign-in | API billing or your plan's Codex allowance. |
| **Google Gemini** | `gemini` | API key or Google account | A key gives you all of Blacksite. A Google account uses your Gemini plan, in the chat only. |
| **AWS Bedrock** | `bedrock` | AWS credential chain | SigV4-signed. For teams already inside AWS. |

Choose it in the **Settings** panel inside the Blacksite sidebar. The sidebar is the source of
truth and mirrors its choice into the user-level `blacksite.provider` setting, which a new install
also reads once as its starting provider.

### Why the choice matters less than you'd think

Blacksite normalizes every provider onto one internal event stream before the agent loop sees it.
Six separate streaming implementations converge on a single event type, so switching providers
mid-project changes which API is called and nothing else about how the agent behaves. Tool schemas
are converted per provider at request time rather than authored several times.

The practical consequence: pick whichever provider you already have billing set up with, and change
your mind later without rework.

### What each provider adds

Every provider gets the same agent, tools and approvals. On top of that, Blacksite uses what the
provider itself offers:

| | Web search | Reasoning depth | Price and speed choices | Embeddings |
| --- | --- | --- | --- | --- |
| **Claude** (Anthropic API) | Claude's own | Effort, or a thinking budget on older models | Fast mode, on models that have it | None; Voyage AI, or an OpenAI or OpenRouter key |
| **OpenAI** (API key) | OpenAI's own, on reasoning models | Reasoning effort, and Pro mode from GPT-5.6 to 6.2 | Standard, Flex, Fast, and Ultrafast on some models | Yes |
| **OpenAI** (ChatGPT sign-in) | OpenAI's own | Reasoning effort | Speed, on models that offer it | Needs a key |
| **Gemini** (API key) | Google's own, on Gemini 3 and later | Thinking level | Standard, Flex, Priority | Yes |
| **Gemini** (Google account) | Antigravity's own | Chosen with the model | Set by your plan | Needs a key |
| **OpenRouter** | The model's own, otherwise Exa | The depths its catalog lists for the model, and Pro mode for OpenAI's | The tiers the model's providers offer | Yes |
| **AWS Bedrock** | AWS Web Search, with an AWS access key | Effort, or a thinking budget on older Claude models. Reasoning effort on GPT-5.4 and later, GPT-OSS, GLM 5.3 and 5.4, and Nova 2 Lite (Converse only) | Standard, Flex, Priority (Converse only) | Yes |

Search is off until you allow it: see [Web search](browser-research.html#web-search). The reasoning
and tier controls are in **Settings > Generation**, and show only what the selected model has.

- **Flex** costs about half as much and answers more slowly. **Priority**, **Fast** and **Ultrafast**
  cost more and answer sooner. If a tier has no room, or the model does not have it, Blacksite says
  so and runs at Standard.
- **Reasoning carries over between steps** on every provider, so a model picks up where it was after a
  tool call. On Bedrock that is Claude's; other models there start their reasoning afresh. OpenAI does this on its Responses API, which Blacksite uses for its reasoning models. For
  another endpoint that speaks OpenAI's format, turn on **Responses API** if it has one.
- **OpenRouter** reports what each request cost, and Blacksite shows that figure instead of an
  estimate. **Zero data retention only** limits it to upstream providers that keep nothing.

Some things providers offer are left out on purpose, because they would act outside Blacksite's
tools and approvals or do again what those already do: code run on the provider's servers, hosted
shells, computer use and file stores, and fetching a page by address, which `web_read` does after
asking you about the site.

### Following a live request

The chat activity row shows when Blacksite is waiting for a provider, receiving reasoning or text,
preparing a tool call, or retrying a request. The elapsed timer keeps moving during a quiet wait;
it measures time in that phase, not token generation. Some models do not expose reasoning text.

Transient failures and incomplete streams are retried within a bounded budget. Partial output
from a failed attempt is cleared before the replacement response appears, and the tool log records
the reason. Authentication and permission errors stop the request instead of retrying.

Bedrock handles both HTTP throttles and errors inside its event stream. If a model rejects prompt
caching, Blacksite retries without cache markers and remembers that choice for the session.
These behaviors follow the [AWS ConverseStream protocol](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_ConverseStream.html).

---

## Storing your key

### Using a ChatGPT subscription (experimental)

In **Settings > Model**, choose **OpenAI**, then **ChatGPT subscription** under
**Authentication**. Click **Sign in with ChatGPT** and complete the browser sign-in.
Blacksite loads the models available through Codex for your account. Select one and
send a message as usual; Blacksite still runs its tools through its existing approval checks.

Install a current Codex CLI or the Codex VS Code extension first. Blacksite looks
for the extension's copy, then the CLI on the PATH, then the places Codex's installer, Homebrew,
winget, npm and Bun use, the ChatGPT desktop app on a Mac, and the PATH a new terminal has, which
covers Node version managers. If you install Codex while VS Code is open, press **Refresh usage**;
there is no need to restart. If it is still not found, run `which codex` (`where.exe codex` on
Windows) in a terminal and put the answer in `blacksite.chatgpt.codexPath`.
For a remote VS Code workspace, Codex must be available on the extension host; browser
sign-in also requires access to that host's local callback port.

The **ChatGPT subscription** section shows your account and plan, remaining allowance
for each reported quota window, reset times, and credits when supplied by OpenAI.
It refreshes while the panel is open, after model rounds, and when Codex sends an update.
**Refresh usage** requests a new snapshot. If a refresh fails, the previous snapshot
keeps its timestamp and an error is shown; missing limits are never displayed as unlimited.
Usage is shared with other Codex clients on your account. These are Codex allowances,
not ChatGPT's chat message limits or an estimate derived from Blacksite token counts.

Codex manages OAuth tokens and refreshes in a separate profile inside Blacksite's VS Code
global storage. Blacksite does not read another Codex installation's credentials, send
tokens to the webview, or store them in workspace settings. **Sign out** disconnects
this profile and stops active subscription model calls.

This integration uses the documented [Codex app-server](https://learn.chatgpt.com/docs/app-server)
account interface and its experimental dynamic-tool and transcript APIs. A current Codex
version is required. Each conversation keeps one Codex thread open. When the model asks for a
tool, Blacksite runs it through its own tools and approvals and sends the result back into the
same turn, so the model keeps its own reasoning and ChatGPT's prompt cache, and a step after a
tool result starts in a fraction of a second rather than seconds. Blacksite's transcript stays
the source of truth: when it and the thread would disagree (history was compacted or edited, you
steered alongside a tool result, the tool list or instructions changed, or the thread was
cancelled), Blacksite starts a fresh thread seeded from the transcript instead. Turn
`blacksite.chatgpt.reuseConversation` off to start a new thread for every model call.

Chat, delegated agents using OpenAI, and OpenAI compression use the selected authentication
mode. Subscription calls do not fall back to API billing, and Blacksite does not assign API dollar
prices to them. API keys remain separately stored; embeddings and audio transcription still
require API credentials. Return to **API key** authentication to use the standard OpenAI API.

#### What works under ChatGPT sign-in

- **Reasoning you can read.** ChatGPT sends no reasoning unless it is asked to, so Blacksite
  asks for summaries and shows them in the thinking stream as the model works. Set
  `blacksite.chatgpt.reasoningSummary` to `auto`, `concise` or `none`; the default is `detailed`.
  Some models reason without returning a summary even when one is requested, and a model may
  decide a simple step needs no reasoning at all. When it reasoned but sent nothing, the thinking
  pane says how many tokens it used instead of staying blank.
- **Reasoning depth.** The Reasoning Effort control in **Settings > Model** and the chat's
  quick settings list the depths the selected model accepts, from ChatGPT's own catalog, and
  show the model's default until you choose one. The depth is stored separately from the API-key
  one, so a choice made there (for example Off, which ChatGPT models do not have) never carries over. GPT-5.5 runs at x-high by default and GPT-6-Astra
  at low. Depths above Max (Ultra, which hands work to ChatGPT's own sub-agents) are not offered;
  use Blacksite's delegation instead.
- **Answer length.** Every ChatGPT model answers tersely by default (low verbosity).
  `blacksite.chatgpt.verbosity` sets `low`, `medium` (the default), `high`, or `default` to leave
  the model's own setting alone.
- **Speed.** Models that offer a faster tier show a **Speed** control: **Auto** leaves the
  account default, **Standard** asks for normal speed, and **Fast** runs the model faster at
  the higher usage rate ChatGPT lists for it.
- **Continuity across tool calls.** The model's own reasoning is passed back with each tool
  result, so it carries on from where it was rather than starting over. On GPT-6 and GPT-5.6
  models this is what stops a model from repeating a tool call it has already made. If ChatGPT
  refuses the carried reasoning, for example after switching models, the request is retried
  once without it.
- **Context window.** Compaction and the usage meter use the window ChatGPT actually gives
  the model: 258,400 usable tokens by default, not the larger figure the API offers for the
  same model. Turn on `blacksite.chatgpt.extendedContext` for the 828,400 that GPT-6 and
  GPT-5.6 models accept. Long conversations then use more of your allowance.
- **Retries and notices.** Temporary ChatGPT failures (an overloaded server, a dropped
  connection) are retried like any other provider's. Usage-limit and context-window errors are
  not retried. A model swap by ChatGPT, or a warning from it, appears in the transcript. Models
  scheduled for retirement show the date in the picker.

#### What is not connected, on purpose

ChatGPT sign-in gives Blacksite the model, not Codex's own agent. Codex's shell, file editing, apps,
plugins, memories and multi-agent tools stay off so that every action goes through Blacksite's tools and
approvals. Its web search is available once you allow it, like any other provider's. Sampling,
output limits and prompt caching follow the model and cannot be changed. Codex's
own conversation storage, review mode and voice features are not used.

### Using Gemini

In **Settings > Model**, choose **Gemini**, then pick one of two ways to pay for it.

| | API key | Google account |
| --- | --- | --- |
| Billed to | Your Google Cloud project, or its free tier | Your Gemini plan, free or paid |
| Runs | Blacksite's own agent, with all its tools | Google's Antigravity agent, with its own tools for files and commands and Blacksite's for the rest |
| Chat, edits, commands, approvals | Yes | Yes |
| Plans, question cards, the Codebase Map, tickets, skills, your MCP servers | Yes | Yes |
| Plan runs, subagents, Ticket Loops, compaction | Yes | No |
| Needs | A key | Antigravity CLI |

#### With an API key

Create a key in [Google AI Studio](https://aistudio.google.com/apikey), then set it on the same page.
This is the way Google recommends for apps like Blacksite. Google may use what you send on its free
tier to improve its products; on the paid tier it does not. While Google Search is on, Google keeps what
is sent and answered for 30 days. Its [terms](https://ai.google.dev/gemini-api/terms)
allow only the paid tier in the EEA, Switzerland and the UK.

#### With a Google account

1. Choose **Google account** under **Authentication**.
2. If Antigravity CLI is not installed, choose **Install Antigravity CLI**. Google's installer
   appears in a terminal; press Enter to run it, then choose **Check again**.
3. Choose **Sign in with Google** and finish in your browser. If you already use Antigravity on this
   computer, you are signed in already.
4. Pick a model and send a message.

Google does not let other apps use a Gemini plan's models directly. It does let them put their own
interface on its own agent, unchanged, and that is what this does. Blacksite sends your message to
Antigravity, shows what it says and does, and answers its questions. It never reads or stores
Antigravity's sign-in.

**What Blacksite still does.** Antigravity asks before it edits a file or runs a command, and that
question goes through [Blacksite's approvals](approvals-and-safety.html): your command rules, **Allow
all**, Auto-approve and Bypass permissions all apply. Changes to your project show as diffs and can
be rewound; a rewind lists any that were made elsewhere, which stay. Plan mode is read-only. You can add a message while it works, or stop it. Your
[hooks](approvals-and-safety.html#lifecycle-hooks) run too, except that `PreToolUse` can only stop
what Antigravity asks about, which leaves out reading and searching.

**Blacksite's tools.** Antigravity gets Blacksite's own tools as well, so a plan it writes is a
Blacksite plan and a question it asks is a question card. They keep the approvals and tool switches they
have with any other provider. Antigravity stays Google's agent, so it can still pick a tool of its own now
and then. Its own multiple-choice questions show as question cards too. If a card waits more than about
two minutes, Antigravity stops waiting for it, and your answer is sent to it as a message instead.

**Your allowance.** **Settings > Model** shows what is left of each limit on your Google plan and when it
resets. The details above the message box show it for the model you are using. It needs a version of
Antigravity CLI that can report it.

**What is different.**

- Antigravity also reads its own instructions, skills, MCP servers and settings. The files and context you
  attach to a message are still sent.
- Rules you have set in Antigravity to allow something without asking still count. Blacksite is not
  asked about those, and may miss the diff of an edit made that way.
- Auto-approve has no model to review with here, so what it can't settle by its fixed rules comes to
  you.
- Antigravity manages its own context. If you rewind, switch from another provider mid-chat, or its
  conversation is gone, Blacksite starts a new one and gives it the chat so far.
- There are no prices, because nothing is billed by the token. When your plan's allowance runs out,
  the chat says so.
- **Sign out** signs Antigravity out on the whole computer, because it is Antigravity's own sign-in.

Turning off telemetry in VS Code turns off Antigravity's when Blacksite starts it. If `agy` is
somewhere unusual, set `blacksite.gemini.antigravityPath`.

### Using an API key

Run **Blacksite: Set API Key** from the command palette. Choose the provider, paste the key.

Keys go into VS Code's `SecretStorage`, which is backed by your OS keychain — Keychain on macOS,
DPAPI on Windows, libsecret on Linux. They are never written to `settings.json`, never written into
your workspace, and never written to a log.

You can store a key for more than one provider. Switching provider picks up whichever key matches
without re-prompting.

### AWS Bedrock

If AWS is set up on this computer there is nothing to paste. Blacksite resolves credentials through the
standard AWS chain:

1. Environment variables (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, or a Bedrock
   API key in `AWS_BEARER_TOKEN_BEDROCK`, with the region in `AWS_REGION`)
2. Shared config and credentials files (`~/.aws/config`, `~/.aws/credentials`), including named
   profiles and SSO
3. Container and instance metadata roles

If `aws sts get-caller-identity` works in your terminal, Blacksite will authenticate.

Otherwise run **Blacksite: Set API Key**, choose Bedrock, and enter an AWS access key or a Bedrock API
key. A Bedrock API key opens the models only: web search needs an access key, in a region that has
[AWS Web Search](browser-research.html#web-search).

Bedrock also has a second choice — the API path, toggled in the sidebar Settings and mirrored to
`blacksite.bedrockApi`:

- **`converse`** (default) — the Converse API. Live model listing, dated inference-profile IDs.
- **`mantle`** — the Anthropic-native Messages endpoint on Bedrock. Required for the newest Claude
  models that have not reached Converse yet.

If a model you expect is missing from the list, switching to `mantle` is the usual fix.

---

## Choosing a model

Until you pick one, Blacksite uses the provider's default. Pick a model in the sidebar Settings;
the active model is mirrored to `blacksite.model` for reference, but editing that setting has no
effect.

You can also switch mid-conversation with a slash command:

```
/model claude-sonnet-4-6
```

The model picker in the Settings panel lists what your provider currently advertises, fetched live
rather than from a hardcoded table — so a model released this morning shows up today.

### What to actually pick

Agentic coding is unusually demanding on a model. It is not one clever completion; it is dozens of
sequential decisions where an early mistake compounds. The heuristics that hold up:

- **Frontier models earn their price on hard work.** For a multi-file refactor or a subtle bug, a
  stronger model finishes in fewer turns, and fewer turns is often *cheaper* overall than a weaker
  model flailing.
- **Cheaper models are fine for mechanical work.** Renaming, formatting, writing tests against an
  already-understood contract.
- **Subagents can run on a different model than the main loop.** Because the core is
  provider-neutral, a broad file-triage subagent can use something cheap while the orchestrating
  loop stays on something strong. You do not have to pick one model for everything.

### Pictures, sound and video

What reaches the model depends on both the model and the provider's API. The model picker marks
models that take each kind, and can list only those.

| Provider | Pictures | Sound | Video |
| --- | --- | --- | --- |
| Anthropic | Yes | No | No |
| OpenAI (API key) | Yes | WAV and MP3, on the models that hear; also M4A, OGG and WebM on its reasoning models | No |
| OpenAI (ChatGPT) | Yes | WAV and MP3, on the models that hear | No |
| Google Gemini (key or account) | Yes | Yes | Yes |
| OpenRouter | On models that see | On models that hear, such as Gemini | On models that watch, such as Gemini |
| AWS Bedrock (Converse) | On models that see | On models that hear, such as Nova | On models that watch, such as Nova |
| AWS Bedrock (Mantle) | Yes | No | No |

Up to 14 MB of sound and video goes with one message. When a model or provider can't take a file,
it is told so instead of the file being dropped quietly, and the agent can still work with it: a
transcript of speech, a waveform, spectrogram and measurements of a sound, and stills from a video.

Making them does not depend on any of this. Every model writes scenes, models and sound as code, and
a model that hears also listens to what it made. Image, music, speech and video generators can be
added as [MCP servers](#mcp-servers). The files they return are saved in the project, where the
agent can place them in a preview.

---

## Thinking and reasoning effort

Claude models expose a thinking budget, and the shape of that control changed across model
generations. Blacksite handles the difference for you, but it helps to know what is happening:

- **Adaptive thinking** (Opus 4.6+, Sonnet 4.6+, Fable 5): the model decides when and how deeply to
  think. Depth is steered by an *effort* level rather than a token count. The ladder runs
  `low → medium → high → xhigh → max`, and `high` is the default.
- **Budgeted thinking** (Claude 3.7 through 4.5): a fixed `budget_tokens` allowance.
- **No thinking**: everything else.

Gemini models have a **thinking level** instead, from minimal to high. The choices shown are the ones
the selected model has, and its own default applies until you pick one.

Other models that reason, whether through OpenAI, OpenRouter or Bedrock, have a **reasoning effort** in
the same way.

Which dialect a request uses is a function of the model, not a global setting, and the newer models
reject the older shape outright. Blacksite picks the right one per model — including for models
released after this build, which it assumes speak the newest dialect rather than failing closed.

Set it beside the model under the message box, or in **Settings > Generation**. A change made while the
agent is working applies from your next message.

Raise effort for genuinely hard reasoning: root-causing a race condition, planning a migration.
Leave it at the default for ordinary work. Thinking tokens are billed like any other output tokens.

---

## What a request actually costs

An agent loop resends the whole conversation on every iteration. That sounds ruinous, and it would
be without **prompt caching**.

Providers will cache a prefix of your request and charge far less to re-read it. The rule that makes
it work is that caches key on an *exact prefix* — anything that changes invalidates everything after
it. So Blacksite orders each request stable-content-first (system prompt, tool schemas, early
conversation) and volatile-content-last, and places a cache breakpoint just before the volatile tail
on every provider path that supports it.

The visible consequences for you:

- **Long conversations are much cheaper than their token count suggests.** Most of the prefix is a
  cache hit.
- **Starting a fresh conversation is not free.** The first turn re-pays for the whole prefix.
  Continuing an existing thread is usually the cheaper move.
- **Compaction costs one model call.** It buys back context room; see
  [Working with Chat](working-with-chat.html#compaction).

The status bar above the message box shows how full the context is. Open it for the rest: tokens used,
how much came from cache, and what the session has cost.

---

## MCP servers

Beyond the built-in tool surface, Blacksite can connect to [Model Context Protocol](https://modelcontextprotocol.io)
servers, which expose additional tools to the agent.

There are three ways to add one:

- **From its documentation.** Copy what the server's page gives you, then run **Blacksite: Add MCP
  Server from Clipboard**. It takes a JSON or TOML config, an install link for VS Code or Cursor, a
  `claude mcp add …`, `codex mcp add …` or `gemini mcp add …` command, a command line such as
  `npx -y …`, or just a URL.
- **From another app.** **Blacksite: Import MCP Servers…** finds servers you set up in VS Code, Claude
  Code, Claude Desktop, Cursor, Windsurf, Codex, Gemini CLI, Antigravity, GitHub Copilot CLI, opencode,
  Zed, Cline, Roo Code, Kiro or LM Studio.
- **By hand**, in **Blacksite: Manage MCP Servers**.

The first two show each server in full and add only the ones you pick. Credentials go to secure
storage, and you are asked for any that are missing. A list of tools the other app was told to use, or
to leave out, comes along. Permission to run tools without asking does not.

Both transports are supported:

- **stdio** — a local command Blacksite launches and talks to over pipes. The process is started
  once and kept warm, so an `npx`-launched server pays its boot cost on the first call, not every
  call. It is closed after 30 minutes without a call.
- **http** — a remote server. Blacksite speaks Streamable HTTP (MCP 2025-03-26 and later) and falls
  back to the legacy HTTP+SSE transport (2024-11-05) automatically, so you do not need to know
  which revision your server implements. Override the probe under **Protocol** if a server
  mis-advertises itself.

### Authentication

Four modes, chosen per server:

| Mode | For |
| --- | --- |
| **None** | Local or unauthenticated servers |
| **OAuth** | Hosted servers that sign you in through a browser |
| **Bearer token** | Servers taking a static token in `Authorization` |
| **Custom header** | Servers taking a key in a header of their own, e.g. `X-API-Key` |

**OAuth** needs no setup: press **Sign in** and Blacksite discovers the server's authorization
server, registers itself dynamically, and runs the standard authorization-code flow with PKCE in
your browser. Tokens are refreshed silently and re-authorization is prompted only when a refresh
is refused. If your server does not support dynamic registration, create an app with the provider and
enter its client ID, its redirect URI, and its client secret if there is one.

For **stdio** servers, credentials usually arrive as environment variables — add them under
**Environment** and leave the value blank to have it prompted for and stored as a secret.

Every credential — OAuth tokens, static tokens, secret environment values — is kept in VS Code
SecretStorage. None of it is written to `settings.json`, to workspace state, or to any log, and
none of it is ever visible to the model.

A credential that belongs in an argument or a URL can be written as `${input:name}`. Its value is asked
for under **Values** and stored the same way.

### Time limits and other settings

**Advanced** on each server holds the rest:

| Setting | What it does |
| --- | --- |
| **Call limit** | How long a tool call may go without an answer. It starts again whenever the server reports progress, up to an hour in all. 120 seconds unless you change it |
| **Start limit** | How long the server may take to start: 90 seconds for a local one, 30 for a remote one |
| **Keep connected while idle** | For a server that remembers things between calls, such as an open browser page |
| **Working directory** | Where a local server starts. The project folder unless you change it |
| **Environment file** | A file of `NAME=value` lines for a local server. Variables under **Environment** win over it |

**Copy config** puts the server on the clipboard as JSON for another app or a colleague, with a
placeholder wherever a credential belongs.

### When a server asks you something

Some servers need an answer in the middle of a call, such as which account to use. A notification
names the server and shows its question, and you can answer or decline. If it wants a page opened, you
see the whole address first. The agent sees neither the question nor your answer, only what the tool
returns. Never enter a password or key in such a question.

### Choosing which tools the agent gets

Press **Discover tools** on a server to list everything it offers, then switch individual tools on
or off. This is the point of the panel: a server with ten useful tools and one you would rather it
never touched is a normal situation.

A tool switched off is not merely blocked at call time — it is removed from the catalog the agent
receives, and a call to it answers exactly as the server answers a name it has never had. The
agent is never told the tool exists, so it cannot reason about it, work around it, or lobby you to
enable it.

The **New tools** setting decides what happens to a tool that appears after you last looked.
Leaving it *allowed* means a server upgrade does not silently break a working setup; setting it to
*withheld* holds the server to exactly the tools you have reviewed. **Disable all** sets it to
*withheld* for you.

Each entry can be enabled or disabled without being deleted, and the agent sees only the tools from
enabled servers. Blacksite lists a newly added or edited server's tools in the background, and
re-lists a server that announces its tools changed or whose list is more than a day old, so
**Discover tools** is only needed to check a server right away.

### Every project, or this one

A server is available either in **all projects** or in **this project only**. New servers default
to all projects: they are saved in your user settings (`blacksite.mcpServers`) and appear in every
folder you open, with the same credentials and tool choices. A project-only server is kept with the
workspace. **Share with all projects** and **Make project-only** move a server between the two.
Removing an all-projects server asks whether to remove it everywhere or only hide it in this
project.

In `blacksite.mcpServers` you can write a server the way most MCP READMEs do — `command`, `args`,
and an `env` object — and `${env:NAME}`, `${workspaceFolder}` and `${userHome}` are expanded. See
[Settings & Commands](settings-and-commands.html#mcp).

### Prompts, resources and the log

**Blacksite: Use MCP Prompt…** lists the prompts your servers offer, asks for their arguments, and
attaches the result to your next message. **Blacksite: Attach MCP Resource…** does the same for a
document or record a server publishes. The agent can also list and read resources itself.

**Blacksite: Show MCP Log** (or **Log** in the panel) shows each server's start-up, the transport
and protocol it settled on, its own error output, and every call with its timing. Credentials never
appear in it.

MCP tools are subject to the same approval gates as built-in ones, with **Always allow** per tool —
see [MCP servers are third parties](approvals-and-safety.html#mcp-servers-are-third-parties). A
remote MCP server is a third party in your loop — extend it the same trust you would extend to any
dependency you install.

---

## Related

- [Getting Started](getting-started.html) — installation and first request
- [Settings & Commands](settings-and-commands.html) — the full settings reference
- [Approvals & Safety](approvals-and-safety.html) — what leaves your machine, and when
