# Approvals & Safety

Browser input and research use separate, structured approvals. Generic Allow All, terminal
auto-approval and loop reviewers cannot grant browser input or domain access; only
[Bypass permissions](#bypass-permissions) does away with those cards too. See
[Browser & Research](browser-research.md) for exact-value review, explicit reviewer delegation,
domain policy, privacy and the public-rendering limitation.

An agent that can edit files and run commands is a genuinely powerful thing to point at a
repository. This page is the honest account of where the limits are, who enforces them, and what
you are trusting.

Read it before you turn off a gate.

In plain language: the model can propose an action, but the extension decides whether that action is
allowed and when you must approve it. You do not need security terminology to follow this page;
each gate is described by what you will actually see in VS Code.

---

## The one structural fact

**The model cannot do anything.** It produces text. When it wants to act, it emits a structured
request — a tool name and some arguments — and Blacksite decides whether and how to honour it.

Everything below is a decision made by the extension in that gap, not by the model's judgement.
This is also why "the AI deleted my files" is always a harness bug: the harness chose to run the
command.

---

## Gate 1: file edits

Every edit the agent makes is shown as a **diff before it touches disk.** You approve, reject, or
open the full preview.

This applies to the whole editing surface — whole-file writes, surgical text edits, batch edits,
JSON pointer edits, and the language-server-targeted `code_insert` / `code_replace` / `code_rename`
tools. There is no path that writes a file without passing through it.

After an approved edit, diagnostics are collected and fed back into the loop, so the agent learns
immediately if it broke something.

---

## Gate 2: commands

Blacksite reads each command before it runs, including everything inside a shell line or a wrapper
such as `npx`, and sorts it by what it does:

| What the command does | What happens |
| --- | --- |
| **Reads** (`git status`, `rg`, `npm ls`), or makes a plain file change in the project (`mkdir`, `cp`) | Runs |
| **Runs the project's own checks**: the tests, builds, linters and dev servers it defines, and local commits | Asks once. Choose **Always run this project's checks** and it won't ask again here |
| **Anything else**: installs, network access, unknown programs, inline code | Asks, or goes to the reviewer in Auto-approve |
| **Can't be undone**: force pushes, `rm -rf` on your files, `git reset --hard`, publishing, deploying | Always asks, whatever you allowed before |

[Bypass permissions](#bypass-permissions) is the one exception: while it is on, nothing in this table asks.

A command Blacksite can't fully read, such as one that builds its own arguments, is never treated as
safer than "anything else". A command that reaches files outside the project always asks and names them.

Your answers on the card:

- **Allow** — this one call.
- **Allow similar this turn** — this call and others of the same kind until the turn ends. Hover the
  button to see what that covers: for a push it is "git push, pull and fetch", not all of git.
  Subagents working on the same request share the answer. Nothing carries over to your next message.
- **Always allow** — saves the rule shown on the card, such as `git push` or `npm run deploy`, for
  this project or for all of them.
- **Deny** — the agent is told you refused, and continues.

A command that can't be undone offers only **Allow once** and **Deny**.

To see or remove what you have allowed, run **Blacksite: Manage Saved Approvals**.

Approval is always granted by the extension. The model cannot mark its own call as approved:
the approval flag is set by the host after you answer, and one supplied in a tool call is
discarded.

### Auto-approve

Auto-approve asks you far less often. Workspace edits apply (Rewind can undo them), the project's own
checks run, and a separate reviewer with no tools of its own looks at the other commands. It allows
only what is clearly part of your request, for that one call, and passes the rest to you with its
reason. It never denies on your behalf. Commands that can't be undone, external-service changes,
recorded sequences and protected paths always come to you.

### Bypass permissions

Bypass permissions lets the agent act without asking at all, for as long as you leave it on. Choose
it where you choose Ask first and Auto-approve, below the message box, and confirm the dialog. The
choice stays amber while it is on. Pick either of the others to turn it off, which takes effect at
the next operation.

While it is on, none of these ask:

- file edits, including deletes, overwrites and protected paths such as `.git` and CI files;
- commands, **including the ones that can't be undone**, inline code, and commands or reads that reach
  outside the project;
- MCP tools, connected services (GitHub, GitLab, Jira and the rest) and recorded sequences;
- the browser: reading new sites, typing into pages, clicking, scripts, and turning on the model
  provider's own web search, which some providers bill for.

It covers the chat, its subagents and plan runs. **Requests already waiting when you turn it on are
allowed**, including the commands and edits a plan run has queued under Decisions. The dialog says how
many there are.

It answers approvals and nothing else. These still hold:

- Commands in `deniedCommands`, sites on your denied list, and arguments Blacksite refuses to run.
- Passwords, one-time codes and payment fields in the browser, which you always enter yourself.
- Database writes, which the agent cannot execute at all.
- Plan mode, which stays read-only: no edits, no commands that change anything, and no MCP tool its
  server marks as destructive.
- Hooks, spending limits, and a plan run's limits and tripwires.
- Questions. The agent still asks when a choice is yours to make.
- Ticket Loops, which keep their own reviewer.

Before you use it:

- **Nothing checks what the agent has read.** A web page, an issue or a file can contain text written
  to steer it, and with no approval in between it could act on that text: send a file somewhere, or
  run what it was told to. Use bypass where a mistake costs little, such as a container, a virtual
  machine, a throwaway clone, or a plan run in an isolated copy.
- **Rewind undoes edits, not commands.** Commit or push what matters first.

It belongs to one project on one computer. It is deliberately not a setting: a settings file can
arrive with a repository, and the agent could write to one. Every call that ran this way says so in
its details, and a plan run's report lists the ones that would otherwise have been looked at. A plan
run you start in an isolated copy with bypass on opens the copy with it on.

### Ticket Loops: approvals while you are away

Ticket Loop lanes do not open an approval prompt and wait for you. Every gated operation is sent
to a separate, no-tools continuation reviewer with the ticket title, description, acceptance
criteria, declared territory, and the user's original request.

- Routine workspace file creation and edits that are scoped, required, and reversible are normally
  approved automatically.
- Destructive, credential-bearing, irreversible, external, ambiguous, or out-of-scope actions are
  denied.
- A denial moves that ticket to `blocked`, records the rationale in the loop lane and ticket
  history, frees its worker slot, and lets the loop begin the next safe ticket.
- Reviewer failure or unreadable output fails closed by blocking the ticket. It never becomes
  implied permission and never halts unrelated lanes.

The Loops workbench shows these decisions inline with each subagent's tool activity. Releasing a
blocked ticket is an explicit user action after inspection; a loop never writes a permanent
`allow_always` permission.

### Plan runs: approvals while you are away

A plan run decides most gates the same way chat does, with four differences, in this order:

1. **Your earlier answer.** A call you approved from the run's queue goes through once, if it is
   exactly the same call.
2. **The permissions you ticked** when you started the run (install declared dependencies, run test,
   build and lint scripts, commit locally, push the run's own branch). These are matched against
   the exact command by the extension, not judged by a model, and they end with the run. They
   never cover destructive operations, external services, MCP calls, edits, unrecognized programs,
   inline code, commands run through a shell, or anything outside the workspace.
3. **In Auto-approve, the reviewer knows it is unattended.** It is given the plan, the current step, its
   acceptance criteria and the folders the plan names, and told that escalating only queues the
   call. Once the conversation has read untrusted outside content, it no longer approves network
   operations or MCP calls at all.
4. **Nobody answering is not a reason to stop.** With *Queue it and carry on*, an unanswered card is
   queued under Decisions after the grace period and the agent works around it. It is never
   treated as approved.

Every operation approved without you is listed in the run's report, with who approved it.

### Work contracts: writes outside a lane's files

With `blacksite.orchestration.workContracts` set to `enforce`, every delegated lane and loop ticket
runs under a work contract. The contract names the files and folders the lane may change; a ticket's
come from its territory, and a plan step's from its phase's files. A lane whose source names no
files may change anything, which is the previous behaviour.

A write outside those files is a gate like any other, with the tier **scope**. It is checked before
the tool runs, and again for renames, formatting and code actions, where the files an edit touches
are only known when it is applied. Whoever answers the lane's approvals answers it: you, the
reviewer in Auto-approve, or a loop's unattended reviewer. **Allow all** covers further scope widening
for the rest of the turn. An approved path stays approved for the rest of that lane. The lane's
receipt lists every path an approval let it write.

A shell command's targets cannot be known before it runs, so commands keep their usual gates.
Changes a command makes outside the contract show up afterwards on the receipt.

### Concurrency claims: two lanes, one file

With `blacksite.orchestration.claims` set to `enforce`, a delegated lane takes a short claim on each
file at the moment it writes it, and holds it until the lane ends. A second lane that tries to write
a file the first one holds is refused, and the refusal names the lane that holds it. The lane can work
on other files, wait, or report that it needs that file. Nothing waits on anything, so lanes cannot
deadlock.

- **Stale copies.** A lane about to overwrite a whole file (`file_write`) or insert at a line
  position (`code_insert`) is also refused when someone else changed that file after the lane read
  it. It is told to read the file again. Edits that match text are already safe: they fail when the
  text they expect is gone.
- **Reads are never blocked.** Only writes take claims.
- **Your own chat agent is never refused.** When it writes to a file a lane is working on, the tool
  result carries a warning naming the lane. Its write still counts as a change, so the lane is told
  if its copy went stale.
- **Shell commands.** With claims on, each shell command a lane runs is diffed afterwards (`git status`
  before and after). Files it changed inside another lane's claims are reported as a collision. Files
  it changed outside the lane's contract appear on the receipt like any other out-of-territory
  change, and under an enforcing contract they fail it. Nothing is reverted. Limits:
  - Files git ignores are invisible to the diff.
  - A background process keeps writing after the command that started it returns.
  - When two lanes' commands run at the same time, their changes are recorded as unattributed
    rather than pinned on either lane.
  - On a very large tree a diff that takes over two seconds is skipped, and the receipt says shell
    writes were not covered.
- **Ending.** Claims end when the lane does, however it ends. A claim not renewed for 15 minutes
  lapses, and none lasts more than two hours. Claims are kept in memory, so a restart leaves nothing
  behind.

Under an enforcing work contract, a lane that collided with another one gets a `partial` receipt.
In a loop that sends the ticket back for another attempt instead of to review, and the next attempt
runs alone. `observe` records every collision and refuses nothing.

---

## The three lists

Three settings shape what happens before a prompt is ever shown. All are resource-scoped, so they
can differ per workspace — but because a repository can ship its own `.vscode/settings.json`, a
workspace file can only tighten the policy on its own:

- `deniedCommands` and `allowedCommands` apply from any scope. A deny only restricts, and an
  allowed binary still gets the code-execution prompt unless it is also auto-approved.
- `autoApprove` entries in your **user** settings apply as written. Entries in a **workspace**
  file apply only after you choose **Always allow → This project** for them on this machine; that
  confirmation is stored locally, never in the repository. A cloned repository that lists
  `autoApprove` entries therefore cannot pre-approve anything for you. Letting a project's own
  checks run is stored locally in the same way.
- `allowEvalFlags` is read from user settings only.

```jsonc
{
  // Extra binaries the agent may run, on top of the built-in allowlist.
  "blacksite.permissions.allowedCommands": ["docker-compose", "just"],

  // Binaries the agent may never run. Wins over everything.
  "blacksite.permissions.deniedCommands": ["curl", "ssh", "aws"],

  // Commands that skip the prompt: a program, or a program and its first arguments.
  "blacksite.permissions.autoApprove": ["git push", "docker"]
}
```

**Precedence: deny wins.** A binary in `deniedCommands` cannot be rescued by the allowlist or by
auto-approve. Use it for anything you never want executed unattended — outbound network tools,
credential-bearing CLIs, deployment commands.

**Prefer the narrow rule.** `git push` covers pushes; `git` covers everything git can do. Neither
covers `git push --force` or `git reset --hard`, because commands that can't be undone always ask.
Listing an interpreter such as `node` or `python` lets it run any script in the project.

A defensible starting point for most projects:

```jsonc
{
  "blacksite.permissions.deniedCommands": ["ssh", "scp", "aws", "gcloud", "kubectl"],
  "blacksite.permissions.autoApprove": ["npm install", "git push"]
}
```

---

## The eval-flag exception

`blacksite.permissions.allowEvalFlags` is off by default and should usually stay off.

Inline-eval arguments — `node -e`, `python -c`, `ruby -e`, and friends — let a command line carry
arbitrary code. That routes around command-level gating entirely: the shell cannot distinguish
`node build.js` from `node -e "<anything at all>"`, so allowing `node` while allowing eval flags is
effectively allowing arbitrary execution.

So inline code always asks: the approval prompt shows you the code itself, even for a program you
have chosen to always allow, and the approval covers that snippet only. Enabling the setting runs
inline code without asking, and also permits the arguments that make a program launch another one
(`find -exec`, `git --upload-pack`, `node -r`), which are otherwise refused. It is a considered choice
to accept arbitrary code execution from the agent, and it is labelled that way in the settings UI.

---

## Reading outside the workspace

Globally installed software lives outside your project: Python and its standard library, packages
in `site-packages`, a global `node_modules`, SDKs. The agent can use it:

- **Installed toolchains are readable without asking.** These are the directories on your
  `PATH`, plus the library folders of the installs they belong to (for example `Lib` and
  `site-packages` next to `python.exe`, or `lib` beside a `bin` folder). File reads, searches
  and listings work there directly. So do read-only commands such as `cat`, `ls` or `rg`, and
  "go to definition" into library code.
- **Anywhere else outside the workspace asks first.** Reading a file you mention elsewhere on disk,
  or a command whose argument points outside the project, is shown to you with the exact path
  before it happens.
- **Writing outside the workspace is never allowed.** This applies to toolchains too, so the agent
  cannot modify an installed interpreter or package.

Never treated as a toolchain: your home directory as a whole, other projects, a service's
`etc`/`var` folders, user data such as `~/.local/share`, and credential stores (`.ssh`, `.aws`,
`.docker`, `.kube` and similar), even when one sits inside an install folder.

Two settings adjust this, both in the settings reference:

- `blacksite.permissions.readToolchains` turns the automatic toolchain access off. Any settings
  file can turn it off.
- `blacksite.permissions.readableRoots` adds folders of your own, such as `~/.pyenv/versions`.
  It is read from user settings only.

---

## Databases: reads and writes are different

The agent's database tools **only read.** When something has to change, it writes a migration or shows you
the statement, and running it is your action.

**Your own databases** ([External Data](external-data.html)). The agent knows of a connection only after you
share it, and then only the tables and columns you ticked. It has a login of its own with just those
rights, so your database enforces the limit. Where you chose **Ask once per chat**, the first read in each
chat waits for you. Auto-approve never answers that question; with permissions bypassed it is not asked.
The rows go to your model provider, and are left out of saved chats and logs.

This limits the agent's database tools. A shell command uses whatever logins are on your computer, so keep
strong ones out of the project, and read commands before you approve them.

**Blacksite's own store** ([Data](data-workbench.html)). Reads run directly.

---

## The browser

The agent's browser runs **headed by default**. You can see the page, watch the clicks, and close
the window.

`blacksite.browserHeadless` hides it. That is convenient for automated runs and worse for oversight
— an agent driving a browser invisibly is an agent you cannot correct mid-action. Prefer headed
unless you have a reason.

`browser_evaluate` and `browser_run_script` execute JavaScript in the page. If you have the agent
navigate to an authenticated application, it is acting as you, with your session.

---

## MCP servers are third parties

Tools from connected MCP servers are subject to the same approval gates as built-in ones — but the
server itself is code you did not write, running in your loop, seeing whatever you pass it.

Extend an MCP server the trust you would extend to a dependency you install. Prefer stdio servers
you can read over remote HTTP ones you cannot.

How MCP approvals work:

- **Each call asks**, naming the server and the tool. **Allow all this turn** covers further calls
  of that one tool on that one server until the turn ends. It does not cover other tools, other
  servers, or network shell commands such as `git push`.
- **Always allow** on the approval card (or the **Ask / Always** control beside a tool in **Manage
  MCP Servers**) runs that tool without asking from then on, in every project. Switch it back in the
  same place.
- **Run tools the server marks read-only without asking** is a per-server switch. The read-only
  label comes from the server itself, so turn it on only for a server you trust to label its tools
  honestly.
- A tool the server marks **destructive** is gated as a destructive operation, and auto mode never
  approves it on its own.
- With [Bypass permissions](#bypass-permissions) on, no MCP call asks.
- Listing a server's tools or resources is not gated: it sends only the request, and Blacksite
  lists enabled servers in the background anyway so the agent knows what each one offers.

**Importing servers** (**Blacksite: Import MCP Servers…**) reads other clients' config files,
including a repository's `.vscode/mcp.json` and `.mcp.json`. Nothing found there is added on its
own: every server is shown with its full command line or URL, and only the ones you pick are added.
Credentials found in those files (environment variables, headers, arguments and addresses that look
like they hold a token, key or password) are moved into `SecretStorage` rather than copied into
settings. **Add MCP Server from Clipboard** works the same way. Neither brings along another app's
permission to run tools without asking.

**A server can ask you a question** in the middle of a call. Its wording is the server's own. Nothing
is sent until you answer, a page is opened only after you have seen its whole address, and addresses
that are not secure are refused. Do not enter passwords or keys: servers are not allowed to ask for
them this way.

---

## What leaves your machine

This is the part worth being precise about, because Blacksite's whole point is sending your code to
a model.

**Goes to your configured provider:**

- Your messages, and the conversation history.
- Workspace context relevant to the request: files, selections, diagnostics, terminal output.
- Whatever a tool call retrieves — file contents the agent read, command output, query results.
- Your enabled Base Context topics, on every request.

**Goes nowhere else:**

- There is no Blacksite server. Requests go from your machine directly to the provider's API.
- No telemetry is collected. Not usage, not errors, not anonymized metrics.

**Stays local:**

- The codebase index and map.
- Plans, base context, map notes, agent memory.
- Execution logs.
- The embedded database and vector store.
- Attached reference files.

**Your keys:** in VS Code's `SecretStorage` (your OS keychain). Never in settings, never in logs,
never in the workspace.

### The part you have to check yourself

Your provider's data-retention and training policies apply to everything Blacksite sends them.
Blacksite cannot change that and does not try to. If you are working under a confidentiality
obligation, read your provider's terms and configure your account accordingly — that is the layer
where those controls exist.

---

## Lifecycle hooks

Hooks run your own scripts at fixed points in the agent lifecycle. Manage them on the Hooks
page (**Blacksite: Manage Hooks**, or **Hooks** in the view switcher): it lists every hook by
event with whether its program can be found, adds and edits them, sets their order, runs one
once with a sample payload so you can see what the agent would do, and shows recent runs. It
also lists any entry the agent would reject, with the reason, so you can fix or remove it.

The page writes the `blacksite.hooks.commands` setting in your **user** Settings JSON, which
you can also edit by hand. Workspace settings cannot register scripts, and hooks run only in
trusted workspaces. They apply to normal chat, continued runs, and delegated lanes.

```json
"blacksite.hooks.commands": [
  {
    "event": "PreToolUse",
    "command": "node",
    "args": ["/absolute/path/to/check-path.mjs"],
    "tools": ["file_write", "file_edit", "file_delete"],
    "timeoutMs": 5000
  },
  {
    "event": "PostToolUse",
    "command": "npx",
    "args": ["prettier", "--check", "src"],
    "tools": ["file_*"]
  }
]
```

If a hook seems to do nothing, run **Blacksite: Check Lifecycle Hooks** from the command
palette. It lists every entry, where each command was found (or that it was not), and any
mistake in the setting, without running a script. Every hook that runs is also logged in the
**Blacksite Hooks** output channel with its event, tool, exit status and duration, but never
the data it was given, so a hook that works leaves a trace too.

### Starting the program

`command` is an executable name or path, with literal arguments: no shell expands them.
Names are looked up on your `PATH`, and use a script's interpreter, not the script:
`node`, `python`, or `pwsh` with `-NoProfile -File` and the script path in `args`. Use an
absolute script path, and escape backslashes in Windows JSON paths.

On Windows, `npm`, `npx`, `prettier`, `eslint` and other `.cmd` and `.bat` programs work
by name. They are found through `PATH` and `PATHEXT` and run through `cmd.exe`, with each
argument quoted. Arguments for a `.cmd` or `.bat` program cannot contain a double quote, a
percent sign or a line break; use `node` or `pwsh` to run the script yourself instead.
A bare name is never taken from the workspace folder. Scripts run with the workspace as their
working directory and inherit the host environment, plus `BLACKSITE_HOOK_EVENT`,
`BLACKSITE_SESSION_ID`, `BLACKSITE_WORKSPACE` and, for tool events, `BLACKSITE_TOOL_NAME`.

### Events

| Event | When it runs | What a failure does |
| --- | --- | --- |
| `UserPromptSubmit` | Before a user submission enters the model conversation. Internal continuations and delegated task instructions do not count as user submissions. | Blocks the submission. |
| `PreToolUse` | After tool validation, before dispatch, including parallel delegation. | Blocks the tool, even with Allow All. The model receives the reason. |
| `PostToolUse` | After dispatch returns, including failed results, before diagnostics and edit after-snapshots. Calls rejected by validation or pre-hooks do not dispatch and do not trigger this event. | Warns in the transcript; does not undo the tool. Exit status 2 also tells the model (below). |
| `Stop` | Once per run when it finishes, fails, or is cancelled. | Warns in the transcript while it is open. Exit status 2 sends the agent back to work (below). |
| `Notification` | When the agent stops to wait for you: an approval card or a question card. It does not wait for the script. | Warns; never blocks. Use it to play a sound or show a desktop notice. |

Hooks execute in configuration order for each event. `tools` matches tool names exactly, or
with `*` wildcards (`file_*` matches every `file_` tool); omit it to match every tool. It
applies to the tool events only. Separate delegated lanes may run hooks concurrently.
Each script receives one JSON object on **stdin**, followed by a newline:

```json
{
  "version": 1,
  "event": "PreToolUse",
  "sessionId": "session-id",
  "workspaceRoot": "/path/to/project",
  "toolCallId": "call-id",
  "toolName": "file_write",
  "toolInput": { "path": "src/example.ts", "content": "..." }
}
```

`UserPromptSubmit` adds `prompt`; `PostToolUse` adds `result` and `ok`; `Stop` adds
`stopReason` and, when the run is already continuing because of an earlier Stop hook,
`stopHookActive: true`; `Notification` adds `notificationType` (`approval` or `question`) and
`message`. Tool input is the model's original input, without injected service credentials.
Hook data may contain source code, prompt text, and tool output: configure scripts you trust.

### Exit codes and output

Exit **0** to continue. On `UserPromptSubmit` and `PreToolUse`, any other exit status, a launch
error, or a timeout blocks; the first blocking hook ends the event and later hooks do not run.
Write the reason to stderr; up to 16 KiB of combined output is retained as feedback. Hooks
default to a 10-second timeout, configurable from 100 ms to 60 seconds, with up to 32
entries. Cancellation terminates active hook processes; Stop scripts still run under their
own timeout.

The other events cannot block, so exit status 2 is how a script talks to the agent:

| Event | Exit status 2, or `{"decision":"block","reason":"..."}` on stdout with exit 0 | Any other failure |
| --- | --- | --- |
| `PostToolUse` | The text is added to that tool's result as `hook_feedback`, so the model reads what your linter or formatter found next to the result it belongs to. It is also shown as a warning. | A warning for you only. |
| `Stop` | The agent continues, told "A Stop hook asked you to keep working" and your text. Only a run that finished on its own can be continued, at most twice per run; `stopHookActive` is true on the later checks. | A warning for you only. |

A script that exits 0 may also print one JSON object: `additionalContext` adds text for the
model, to the submitted prompt on `UserPromptSubmit` or to the tool result on
`PostToolUse`. Any other output on success is ignored. Output can stop a step or add text; it
cannot grant approval or change a tool's arguments.

For example, `check-path.mjs` can reject edits to a protected directory:

```js
let text = "";
for await (const chunk of process.stdin) text += chunk;
const event = JSON.parse(text);
const path = String(event.toolInput?.path ?? "").replaceAll("\\", "/");
if (path.split("/").includes("secrets")) {
  console.error("The secrets directory is protected.");
  process.exitCode = 2;
}
```

This example checks the `path` field of the selected tools; a policy covering batch edits,
renames, or shell commands must also check those tools and their arguments. A formatter
should check `ok` before editing. Post-tool changes to files already tracked by the edit
journal are included in the after-snapshot. Changes to other files, or changes made by
prompt/pre/stop hooks, are not automatically journaled.

### Mistakes in the setting

Every entry is checked before any script runs. A `PreToolUse` or `UserPromptSubmit` step
is blocked while an entry is broken, because a broken entry may have been meant as a safety
check; the message names the entry and the field, and points to the setting. An entry for
an event that cannot block, such as `PostToolUse` or `Stop`, does not stop anything: the
others still run, and the mistake is reported as a warning when the run ends. Keys from other
tools are not read; `matcher` becomes `tools` and `timeout` becomes `timeoutMs`.

Hooks are user-authorized programs with your user rights, including during plan mode.
They do not provide an OS sandbox or replace existing tool approvals.

## Practical advice

**Work on a branch.** Not because the agent is reckless, but because reviewing a diff you can throw
away is a better position than reviewing one you cannot.

**Watch the map while it works.** Live traces show you which files it is touching. Wandering into an
unexpected area is the earliest signal that a request was misunderstood.

**Read the execution log when something goes wrong.** **Blacksite: Show Execution Logs** has every
tool call, its input, and its result. It is far more informative than reconstructing events from the
transcript.

**Keep deny lists sharp and auto-approve lists short.** The prompts are the product working. Turning
them all off converts a supervised tool into an unsupervised one.

**Do not point it at production credentials.** An agent with your AWS profile is an agent with your
AWS account. If a workspace has live credentials in its environment, deny the CLIs that use them.

**Know what git can use.** On a Mac or Linux, commands that run `git`, `gh` or `glab` can use the keys in
your SSH agent, so a push over SSH works. Other commands are not given access to it.

---

## Related

- [Settings & Commands](settings-and-commands.html) — the permission settings in context
- [Working with Chat](working-with-chat.html) — how approvals appear in the transcript
- [Tool Reference](tool-reference.html) — everything that can be gated
