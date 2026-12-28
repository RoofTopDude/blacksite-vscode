# Working with Chat

The Chat panel is where you direct work. It looks like a chat box, but what is behind it is an
**agent loop** — a machine that alternates between asking the model what to do next and actually
doing it.

Understanding that loop is the difference between using Blacksite well and being surprised by it.
You can use the panel without learning its internals; the short version is that the model asks,
Blacksite checks and executes, and you can watch or stop the process. The rest of this guide explains
the controls in that order.

The empty conversation offers **Plan a change**, **Fix an issue**, **Review code**, and
**Trace a workflow** starter prompts. These fill the composer and select the corresponding mode;
you can edit the prompt before sending. Below the message box you choose the model, its **effort**
(how much it thinks before it answers), the mode, and how approvals work. **Generation settings** beside
them holds temperature and the other controls your model has.

---

## What happens when you press Enter

1. Blacksite assembles a request: your message, the conversation so far, your workspace context,
   and the catalog of tools the agent may call.
2. The model replies with either prose (it is done) or a request to call a tool.
3. Blacksite executes the tool — reading a file, running a command, querying the map — and appends
   the result to the conversation.
4. Go back to step 1.

The model never touches your machine. It emits a structured request; Blacksite decides whether and
how to honour it. Every safety property in the product lives in step 3, not in the model's
judgement.

You can watch the whole thing. What the agent does between two pieces of its reply is one line, in
plain words: *Read session.ts and refresh.ts, ran npm test*. Open the line for every step in order,
with the reasoning behind it, and open a step for the exact input the model sent and the exact output
it got back. When the reply is finished, its steps fold into a count above it, and the files it
changed are listed below it, each one a click from its diff.

### The status bar

The line above the message box always says where things stand.

- **What the agent is doing now**, and to what: *Running npm test*, *Editing refresh.ts in src/auth*,
  or *Needs you* when it is waiting on an approval or a question. Under it is the newest line of
  output, or the thought behind the step. Click it to go to that step.
- **What it has touched**: how many files have changed, by how much, and whether anything has checked
  them since.
- **How full the context is.**

Open it for the full list: every file changed and every file read, grouped by folder, with the diff
or the file one click away, plus what the session has cost.

**Cancel at any time** with the stop button, or **Blacksite: Stop Response**. Cancellation is
honoured between tool calls, so an in-flight command finishes rather than being killed mid-write.

---

## Request profiles

The same request can mean different things. "Look at the checkout flow" might mean *plan a change*,
*review it for bugs*, or *find out why it's broken* — and those want genuinely different behaviour.

Blacksite exposes four **request profiles** in a row above the input:

### Auto

The default. Blacksite reads your message and resolves it conservatively to one of the specialized
profiles, or leaves it general. Resolution is deliberately cautious — an ambiguous request stays
general rather than being forced into the wrong mode. An explicit choice always wins over Auto.

### Plan

Read-only by default. The agent researches before prescribing, separates confirmed facts from
assumptions, asks focused questions at genuine forks, and produces a durable multi-phase plan with
outcomes, dependencies, validation, and acceptance criteria per phase.

It will not implement while in Plan. It will create plans, todos, notes, and plan documents — those
are the output. Switch profiles when you want the work done.

### Review

Read-only analysis. Defines the review contract from your request, reads repository instructions
before judging code against generic preferences, traces data and error paths end to end rather than
reading files in isolation, and verifies each finding against the actual code before reporting it.

Findings come back ordered by severity with file/line references, observable impact, evidence, and a
fix direction. If nothing is wrong it says so plainly — and still states what it did *not* prove.

### Debug

Hypothesis-driven. Translates the report into observed vs. expected behaviour, traces the failing
control and data flow, maintains a small ranked hypothesis set, and tests the highest-information
one first. It will not edit merely plausible code before locating the causal path.

When root cause is supported, it makes the smallest complete correction, adds a regression test at
the lowest reliable layer, and validates from narrow to broad.

> The profile shifts the whole panel as one state — the accent colour, the active controls, the
> focus ring, and the live indicators all move together. That is deliberate: the mode is visible
> without you having to check a label.

---

## Slash commands

Type `/` in the input to open the command menu.

| Command | Aliases | What it does |
| --- | --- | --- |
| `/clear` | `/new` | Start a fresh conversation |
| `/compact` | | Compact history to reclaim context |
| `/model <name>` | | Switch the active model |
| `/retry` | | Resend your last message |
| `/settings` | | Open the settings panel |
| `/history` | | Browse past conversations |
| `/help` | | List every slash command |

---

## Giving the agent context

Blacksite already sees your workspace, open editors, selection, and diagnostics. These add more,
deliberately:

**`@` mentions.** Type `@` in the input to search workspace files by name and attach one. Fastest
way to say "this file" without typing a path.

**Attachments.** The paperclip button, or drag files onto the input. Attachments are stored under
`.blacksite/reference/<sessionId>/` rather than being pasted into context — the agent gets tools to
list, read, zoom into images, query spreadsheets, and run vector search over them. That matters
because it means attaching a 200-page PDF does not blow up your context window; the agent retrieves
from it on demand.

**Pictures, sound and video.** Attach several at once. A model that takes them gets the files
themselves. Other models get what the agent can make of them: a transcript, a waveform and
measurements of a sound, stills from a video. See
[what each provider takes](providers-and-models.html#pictures-sound-and-video).

**Editor commands.** Select code and run **Explain Selection** (`Ctrl+Shift+E` / `Cmd+Shift+E`), or
right-click a file for **Ask About This File** and **Attach File To Chat**.

**Base Context.** For knowledge that should ride along in *every* request — architecture decisions,
conventions, the reason a weird thing is weird — use Base Context instead of repeating yourself. See
[Plans & Context](plans-and-context.html).

---

## Question cards

When the agent hits a genuine fork — a product decision, an architecture choice, a scope question it
cannot resolve from the code — it does not guess and it does not bury the question in prose. It
renders a **question card**: the question, the options, what each one implies, and a recommendation.

A card can ask you to choose one option or several, put things in order, pick a point on a scale, or
answer in a sentence. When it asks you to choose, **Something else** takes an answer in your own
words. **Skip** leaves the decision to the agent. The number keys pick an option.

When a choice can be seen, the agent can draw it on the card: a working mock-up, a diagram, a diff, a
chart, a palette, or your project's own component with the change applied. It can also be a 3D scene
with a moving camera, a model you can turn, or a sound. Anything that plays has a timeline: stop at
the moment you mean and comment on it, and your comment reaches the agent with the time and the
shot. The button beside **Skip** opens the options side by side in an editor tab, where there is room for a whole
page. You can answer in either place.

### Directing a scene by hand

"A bit lower and slower" is a hard way to describe a camera. On a preview of a 3D scene, press the
camera button beside the timeline and frame the shot yourself:

- drag to go round what the camera is looking at, right-drag to slide, and scroll to go closer;
- with the keyboard, the arrow keys turn, Shift with an arrow slides, and + and - go closer or
  further;
- the slider sets the lens, from wide to long;
- **Start** holds the camera still for that shot. Set an **End** as well and it moves between the two:
  press play to see it;
- the round arrow puts the agent's own camera back.

Some scenes also have sliders of their own, for light, speed or whatever the agent thought worth
trying. When you answer, the agent gets the exact camera position and settings for each shot, with a
picture of the moment you were looking at. They are kept with the item in the library, and used when
it is exported.

Previews run in a sandbox with no network access. Each one is tried out of sight first, and one that
fails goes back to the agent to fix rather than to you. If a preview still can't be drawn, the card
says so and the question can be answered without it.

Answering feeds the choice straight back into the loop. This is most common in the Plan profile,
where resolving forks early is the entire point.

Once answered, the card collapses to a single line — the question, and what you chose — so a
conversation with several decisions in it stays readable. Expand it to see the full question, your
answer with its rationale, and what it was chosen over.

What you were shown is kept under **Library > Assets**, with what you chose. You can ask for "the
second one from yesterday" in a later chat, or bring an item into the chat from that page. See
[The library](tool-reference.html#the-library).

### Animations and cinematics

Ask for one the way you would brief a person, and work through it in parts. The agent can put a
storyboard in a plan, show two or three ways of filming a shot side by side with rough shapes and
real camera moves, take your comments on particular moments, then do the look, the sound, and the
finished video file. The parts it builds on the way, such as the set, the camera moves and the sound
effects, stay in the project's library, so a correction to one of them reaches every shot.

It can also [cut parts out of a longer video](visuals-and-presentations.html#cutting-parts-out-of-longer-videos).

### Presentations

Ask for a deck and the agent writes the slides, with charts, diagrams and 3D renders on them, checks
each one as a picture, and saves it for PowerPoint, as a PDF or as a video. A finished piece shows live
in the reply, and **Present** opens a deck in its own tab. See
[Visuals & Presentations](visuals-and-presentations.html).

---

## Approvals

Two gates stand between the agent and your machine:

**File edits.** Every edit is shown as a diff before it touches disk. Approve, reject, or open the
full preview.

**Commands.** Reading runs straight away. The project's own tests, builds and linters ask once, and
**Always run this project's checks** settles them for good. Anything else shows a card with the
exact command: **Allow** it, **Allow similar this turn**, save an **Always allow** rule, or **Deny**.
Commands that can't be undone always ask.

[Approvals & Safety](approvals-and-safety.html) covers the classification rules and the allow/deny
lists in full.

---

## Compaction

Models have a fixed context window, and a long agent session will exhaust any of them — tool results
accumulate far faster than conversation does.

**Compaction** is the answer: when the conversation approaches the limit, the older portion is
summarized and replaced with that summary. The agent keeps working; it just remembers the distant
past in less detail.

Blacksite runs compaction in the background where it can and blocks only when it must. There is a
circuit breaker, because the naive version of this spirals — compact, immediately overflow, compact
again — and a pathological session should degrade rather than burn tokens in a loop.

You can force it early with `/compact` or **Blacksite: Compact Conversation History**. Worth doing
before starting a big new task in an old thread: you keep the accumulated understanding, and get
room to work.

The status bar above the message box shows how full the window is. Open it to compact.

---

## Subagents

Some work is better done in a separate context: reading twenty files to find three relevant ones,
verifying a claim independently, gathering evidence across an area you do not want summarized into
the main thread.

The agent can **spawn a subagent** for that. The subagent has its own context window and its own
tool access, does the work, and returns a result — so the parent's context is spent on orchestration
and synthesis rather than on raw material.

Four built-in profiles ship with it — **Frontend UI**, **Backend API**, **QA Regression**, and
**Repo Ops** — each with a tool surface and posture suited to that kind of work.

Subagents can run on a cheaper model than the main loop, which is often the right call for broad
triage.

### One at a time, or several at once

Both are available and the agent chooses. Running one lane and reading its answer before starting
the next is the default, and it is frequently the right one — the first result often changes what
the second task should even be.

When lanes are genuinely independent, the agent can **fan them out in parallel** instead: several
lanes in flight at once, bounded by **Max concurrent** in Settings → Subagents. That trades context
for wall-clock time, since every lane is paid for even if the first answer makes the rest moot.
Lanes that would edit the same files are kept sequential.

You will see this in the transcript directly — parallel lanes appear as sibling cards progressing
together rather than one after another.

### Work in the background

A build, a full test run, a scan, a heavy database query, a slow MCP tool or a subagent does not have to
hold the agent up. It can start one in the background and carry on with something else.

- **It says why.** The agent notes what it is waiting for and what it will do with the result. You see that
  note when you open the row, and the agent gets it back with the result, along with any files that changed
  in the meantime.
- **It is kept reminded.** What is still running is in front of the agent on every step, and its turn does
  not end until the results are in. Waiting for them uses no tokens.
- **You can see and stop it.** The row says **in the background**, and the status bar lists what is running.
  Click it there, open the row and choose **Stop** to end just that one. Stopping the whole turn stops
  everything it started.

Up to eight calls run this way at once, and no more subagents than **Max concurrent**. A command gets an
hour instead of a minute unless the agent asks for more or less, up to six hours. If you close the window,
what was running stops, and the agent is told so on your next message. A dev server is different: it stays
up between messages, and the agent is told if it stops by itself.

To have the agent always wait instead, turn off **Background Work** under **Settings > Tool Access**. Gemini
on a Google account runs its own commands, so this does not apply to it.

### Budgets

Each lane is rated for complexity when it is created, and that rating sets how long it may run and
how many tool rounds it gets — a quick lookup and a broad investigation get budgets to match.

A lane that reaches the end of its budget still hands back what it gathered: its findings so far,
which files it touched, and what it ran. The agent reads that before deciding whether to continue
with what came back, narrow the task, or pick the lane up again.

### Picking a lane back up

A finished lane can be **re-opened** rather than replaced. It still holds everything it read and
worked out, so a follow-up question costs one message instead of a fresh lane rediscovering all of
it from nothing. The most recent lanes stay resumable for the rest of the conversation.

---

## Long outputs

Two things stop a large result from swamping the conversation:

**Result paging.** Big tool outputs are paginated. The agent pages through with `tool_output_page`
or searches within them with `tool_output_search` rather than pulling everything into context.

**Transcript documents.** For genuinely long deliverables — a full code review, a migration
write-up — the agent writes a navigable document and keeps the chat response concise. You get both:
a short answer in the thread and the full artifact to read properly.

Documents surface in the thread itself, the moment they are written — so a report produced early
in a long run is yours to read while the rest of the run is still going.

---

## Diagrams

When a flow, a call sequence, a state machine or a dependency graph explains something better than
prose, the agent draws it as a [Mermaid](https://mermaid.js.org) diagram. Diagrams render in replies,
in transcript documents, and in plan and ticket documents. **Source** switches a diagram to the text
it was drawn from, and **Copy** copies that text. Wide diagrams scroll sideways instead of shrinking
past the point where their labels are readable.

The agent picks the kind of diagram for what it is showing, not a flowchart for everything:
sequence diagrams for calls over time, state diagrams for lifecycles, entity-relationship diagrams
for schemas, Gantt charts and timelines for plans, mind maps and tree views for hierarchies,
architecture and C4 diagrams for systems, and pie, Sankey, quadrant, radar, treemap and XY charts
for quantities. The newer kinds Mermaid has added, such as fishbone, Venn, Wardley map, event model
and swimlane diagrams, are drawn too.

The agent has a tool that draws a diagram out of sight and looks at it, and uses it on anything but a
small one. A typo, or labels too small to read at the width of the chat, are usually fixed before you
see it. If a diagram still cannot be parsed, you
see the parser's error above the source; ask the agent to fix it.

For a system with many parts it has a `diagram` block of its own, which groups them and fits the width
of the panel. See [Architecture diagrams](visuals-and-presentations.html#architecture-diagrams).

### The diagram viewer

Click a diagram, or its **Open** button, to open it in its own editor tab at full size:

| To | Do this |
| --- | --- |
| Zoom | Scroll the mouse wheel, pinch on a trackpad, or press `+` / `−` |
| Pan | Drag, scroll with two fingers on a trackpad, or use the arrow keys |
| Zoom to a spot | Double-click it (Shift+double-click zooms out) |
| Fit or reset | Press `0` to fit the window, `1` for actual size, `2` for 200% |
| Find your way around | Use the minimap in the corner of a large diagram (`M` shows or hides it) |
| Change the diagram | Press `S` to open the source beside it; the diagram redraws as you type |
| Use it elsewhere | **Copy** the source, SVG or PNG, or **Export** an SVG or PNG file |

`T` switches between a dark and a light canvas, and exports use the current one. **Export** also
offers a transparent background. Press `?` for the full list of shortcuts. An edit stays in the tab,
survives a window reload, and **Revert** in the source panel brings back the original.

### Charts

Mermaid cannot draw every chart, so the agent has its own `chart` block for the rest: grouped and
stacked bars, several lines with a legend, areas, scatter and bubble plots, histograms, heatmaps,
donuts, waterfalls and box plots. Targets, shaded periods, notes and small charts side by side are
covered in [Visuals & Presentations](visuals-and-presentations.html#charts). It describes the chart as data plus a few choices, and Blacksite draws it in
the same colours as the diagrams. Hover a bar, point, slice or cell to see its exact value. A chart is
laid out for the width of the panel and redrawn when you resize it, so its labels stay readable.
**Source** shows the data it was drawn from, and the agent is told, by field name, when a chart's data
does not fit (a field that is not in the data, text where a number belongs).

Charts draw in Blacksite's own panels. GitHub and VS Code's Markdown preview do not know the `chart`
block, so for a Markdown file other people will read elsewhere the agent uses a Mermaid chart or a
table.

### Large diagrams, saved with the project

A large diagram is expensive to redraw in full for every change, and each retyped line is a chance
to lose another. So the agent keeps a diagram you will revise, or one past about 25 nodes, as a file:

- **Where.** `.blacksite/context/diagrams/<name>.mmd`, plain Mermaid text. The folder sits in
  Blacksite's own `.blacksite/` directory, beside the project context and memory.
- **Save one yourself.** Every diagram in the chat has a **Save** button, and the viewer has **Save
  to project**. The agent can then read and change it.
- **The agent edits in place.** It reads only the lines it needs and sends exact-text replacements,
  line ranges or insertions. All the edits apply or none do, and each result is parsed before it is
  saved, so a change that breaks the diagram is refused and the file stays as it was. The previous
  version is kept next to the file as `<name>.mmd.bak`.
- **The viewer follows the file.** A diagram opened from a saved file redraws as soon as the file
  changes, keeping the zoom and position you chose. If you have unsaved edits in the source panel they
  are kept, and **Revert** loads the new version. **Save** (or `Ctrl+S` / `Cmd+S`) writes your edits back.

For a flat flowchart with many cross-links, the agent can switch on Mermaid's ELK layout, which
routes edges in layers instead of curves. It does not use it for flowcharts built from subgraphs,
where the default layout reads better.

### Diagrams in Markdown files

The agent also uses Mermaid in Markdown files it writes, such as READMEs and architecture notes. In
the editor, an **Open diagram** link above each ` ```mermaid ` block opens it in the viewer. You can
also put the cursor in a block, or select Mermaid source, and run **Blacksite: Open Mermaid
Diagram**. Turn the link off with the `blacksite.diagrams.codeLens` setting.

VS Code's Markdown preview renders these diagrams too, and so does GitHub. Recent VS Code releases
draw them with VS Code's own Mermaid support. Where that is missing, in an older release or in an
editor built on VS Code that leaves it out, Blacksite draws them in the preview instead.

---

## History and durability

Conversations persist. The **history** button beside the tabs (or `/history`) lists past sessions;
open one and continue it.

Sessions checkpoint as they go, so a crashed or reloaded window resumes rather than restarting. The
execution log — every tool call, its input, its result, its timing — is written to `.blacksite/` and
readable with **Blacksite: Show Execution Logs**. When something went wrong three steps back and you
want to know exactly what the agent saw, that is where to look.

Work the agent notices outside your request can be filed into **Tickets** instead of being buried in
the transcript or silently added to the current scope. Agent-filed items start in Triage, where you
decide what belongs in the backlog. See [Tickets & the Board](tickets-and-board.html).

---

## Related

- [Plans & Context](plans-and-context.html) — durable plans, curated context, memory, and notes
- [Tickets & the Board](tickets-and-board.html) — follow-up work that should survive the chat
- [Tool Reference](tool-reference.html) — every tool the agent can call
- [Approvals & Safety](approvals-and-safety.html) — the gates, in detail
- [Learn](../../learn.html) — why agent loops are built this way
