# Plans, Context & Memory

A chat thread is a bad place to keep anything you need next week. Blacksite has four durable
surfaces for the things that outlive a conversation — and knowing which one to reach for is most of
the skill.

This page covers structured work and project knowledge. For a durable list of outcomes you have not
started yet, use [Tickets](tickets-and-board.html); a ticket can become a plan when the work is ready
to begin.

| Surface | Holds | Lives in |
| --- | --- | --- |
| **Plans** | Sequenced work with per-phase state | `.blacksite/planning.json` |
| **Base Context** | Project knowledge injected into every request | `.blacksite/base-context.json` |
| **Agent memory** | Facts the agent records for itself as it works | `.blacksite/` |
| **Map notes** | Annotations on files and relationships | `.blacksite/` |
| **Saved diagrams** | Mermaid diagrams the agent reads and edits in place | `.blacksite/context/diagrams/*.mmd` |

---

## Plans

A plan is a sequence of phases, each with a concrete outcome, dependencies, implementation surfaces,
validation, acceptance criteria, and risks. Phases carry state — pending, in progress, complete — so
work survives a session boundary and the agent can pick up where it left off.

### Making one

Ask for one, or switch to the **Plan** request profile and describe the work. In Plan the agent stays
read-only, researches before prescribing, and asks focused questions at genuine forks rather than
guessing. What comes back is a plan you can read and argue with before any code moves.

Open the **Plans** view in the sidebar to see it: phases, current state, and what each one touches.

### Ready for review

When the agent thinks a plan is finished, it asks for it to be marked **Ready for review**. First, a
separate reviewer reads the plan and its documents next to your messages and your answers to questions,
and looks for anything you asked for, or would plainly expect, that is missing. If it finds something, the
plan goes back to the agent. After two rounds the plan is marked ready either way, and whatever the
reviewer still misses is listed under **Still open**. Ideas that go beyond the request are listed separately
and are not added to the plan.

The mark goes away when the plan changes. It approves nothing: work starts only when you choose
**Approve execution** or **Run plan…**.

- The reviewer is one extra call to your chat's model for each round. It reads the plan, not your code.
- With Gemini on a Google account there is no model to call for this, so the agent checks its own plan.
  The plan says which kind of check it had.
- How far the reviewer reads into your words follows
  [How to take my messages](settings-and-commands.html#how-literally-to-take-you).
- To do without it, turn off `plan_ready` under **Tool Access**.

### Plan documents

Phase summaries are one line. Real work needs more, so phases can carry attached **plan
documents** — a specification, a decision record with the alternatives that were considered, an
implementation note.

The distinction matters: research and constraints attach at the plan level, specifics attach to the
phase they belong to. A trivial phase does not need a ceremonial document, and the agent is told not
to manufacture one.

### Executing

When you move from planning to implementation, the plan becomes the agent's spine. It reads the
current phase, does that phase's work, and updates state as it goes. If a session ends mid-phase, the
next one resumes from the plan rather than from your memory of what was happening.

Plans are also how you keep a long piece of work honest. A phase with acceptance criteria is a phase
you can check.

### Plan runs

A plan run is how you leave a plan to the agent for hours and still know what happened. Start one
with **Run plan…** on the plan in the Plans panel, or **Blacksite: Open Plan Run** from the command
palette.

**Before it starts**, a preflight card reads the plan for the gaps that most often stall an
unattended run: steps with no definition of done, open questions, blocked steps, phases that name no
files. It lists the projects the plan will touch and anything missing from their toolchains, with a
link to Project setup. None of this stops you starting; it is there so you have seen it. Then you set
the run's limits:

- **Where it works**: here, or in an **isolated copy** (see below).
- **Stop at** a dollar amount and **Stop after** a number of minutes. The model cannot raise these.
- **If it needs me**: queue it and carry on (the default), pause with a note after a number of
  minutes, or keep waiting.
- **Pause if something looks wrong**: the tripwires described below. On by default.
- **Tell me**: when it needs you or finishes, about every wait as well, or never.
- **Approvals**: Ask first, Auto-approve or Bypass, the same choice as in the composer. Destructive
  operations always ask, except with [Bypass permissions](approvals-and-safety.html#bypass-permissions),
  where nothing does.
  In Ask mode every edit waits for you, so an unattended run would queue most of its work; the
  preflight says so.
- **It may, without asking**: a few kinds of routine work the run may do on its own, matched
  exactly against each command and only for this run:
  - *Install the dependencies the project declares* (`npm ci`, `pnpm install`, `uv sync`,
    `pip install -r requirements.txt`). Adding a package by name, a global install or another
    registry is never covered.
  - *Run the project's test, build and lint scripts* (`npm test`, `npm run build`, `cargo test`,
    `pytest`). Not deploy, release or publish.
  - *Commit locally* (`git add`, `git commit`). Never amend, skip hooks or change git's config.
  - *Push the run's own branch* to `origin`, without force. Only an isolated copy has one.

  Destructive operations, external services, MCP calls, edits, and anything outside the workspace
  are never covered, whatever is ticked.

**While it runs**, a bar pinned above the chat shows the state in one word (Working, Needs you,
Waiting, Quiet, Paused, Done), the run's own clock and spend, a progress bar with a segment per
phase, what the agent is doing right now, and every running subagent lane with how much of its
allowance it has used. **Steps** opens every phase and step with when it ran, how long it took, how
often it was tried, and what checked it ("✓ npm test", or "2 unverified"). A step nothing checked is
labelled, never blocked.

A turn the agent starts on its own — the conductor continuing the plan, a resume — is marked in the
transcript with a line saying why, where your message would have been. "Allow all" answers you give
during the run cover those turns too, and end when the run does or when you send a new message.

**When something needs you**, the Blacksite icon shows a count, the status bar says so, and if
you are not looking at the chat a notification appears with a **Show** button. Your Notification
hooks receive the same events, so you can send them to your phone. Clicking the status bar item opens
the chat; it never cancels the run.

**Queued decisions.** With *Queue it and carry on*, an approval card or a question that nobody
answers within the grace period (2 minutes by default) is not left holding up the whole run. The
card closes with a note, the decision goes to **Decisions** on the run bar, and the agent is told
not to do it or work around it: it marks the step that needs it blocked and carries on with work
that does not depend on it. Nothing queued ever runs without you. When you come back:

- **Approve** lets the agent repeat exactly that operation, once. A different command is a new
  decision.
- **Decline** tells it not to do it or reach the same result another way.
- For a question, pick the answer, or **Let it decide**, and it chooses what is easiest to change
  later and says so in the step's notes.

Your answers reach the agent at its next step. If everything left in the plan is waiting on you, the
run stops and says so instead of spending turns, and answering picks it back up.

**Tripwires.** Approvals judge what the agent says it is about to do; tripwires watch what actually
happened, measured by the harness. The run pauses, with the reason on the bar and a notification,
when:

- a finished step deleted 25 or more files (measured on disk, so shell commands count);
- a step changed 15 or more files outside the folders the plan names (lockfiles do not count);
- a step was marked done while a check that passed earlier in the run was failing;
- the same tool failed the same way six times in one step;
- the last ten minutes cost at least four times the run's usual pace (and at least $2).

A tripwire never undoes anything. Look, then **Resume**, or put the files back with **Restore to here**.

**Untrusted content.** Once the conversation has read something someone else wrote (a web page or
search result, a page in the browser, an MCP result, or Jira, Confluence or GitHub content), an
unattended run stops letting the approval reviewer approve network operations or MCP calls. Only
the permissions you ticked or you yourself can. Instructions planted in a page are a known attack,
and the reviewer is a model too. In chat, the reviewer is told what has been read and is stricter
for the rest of the conversation.

**Isolated copies.** With *Where it works: Isolated copy*, Blacksite makes a git worktree of the
repository in `~/.blacksite/worktrees/`, on a new branch named `blacksite/run-…`, and opens it in a
new window, where the run starts. Your folder, its branch and its uncommitted work are not touched,
and you can keep working while the run goes. The language servers and the Map work in the copy as
they do anywhere. When it is done, commit in the copy and merge the branch, or throw it away:
**Blacksite: Isolated Run Copies…** opens or removes a copy (its branch is kept). Know before you
choose it:

- the copy starts from your last commit, so uncommitted changes stay behind (the preflight counts them);
- it has no installed dependencies, so the run installs them first;
- submodules and repositories nested inside the folder are not part of it;
- it is containment for the run's work, not a sandbox. A command can still reach outside the copy
  the same way it could reach outside any folder, and those still ask.

**Pause** stops the run at the end of the tool call it is in, so nothing is cut off mid-command.
**Stop** ends it. If the model provider goes down, the run waits and retries on a slowing schedule
(30 seconds, then up to 5 minutes, for up to 30 minutes) instead of failing, and the bar counts down to
the next attempt with a **Retry now** button. If VS Code closes or reloads mid-run, the run is marked
interrupted and **Resume** picks it up from the conversation as it was, told where it stopped.

Whenever a turn stops short — at the round limit, on an error, on a pause — the harness writes a note
of where it got to, what it changed, and what it never checked. You see it as a card; the next turn
is given it too.

**Restore points.** After each step the run records the files of each project it works in, using a
private git store in the extension's own storage. Your repository, index, branches and stash are
never touched, and your `.gitignore` applies. **Restore to here** on a finished step shows exactly
which files would be put back or removed, then does it, sets the later steps back to pending, and
offers to undo. Changes outside the project folders — services, databases — are not covered, and a
repository nested inside a project is recorded as a single entry; the run says so.

**When it ends**, a report is added to the plan's documents: each step's outcome, time and evidence,
what was never checked, what needs a decision, the decisions still queued and the ones you answered,
every operation approved without asking you (and whether your permissions, the reviewer or an
earlier answer approved it), any tripwire, the files changed, what the conductor decided, and where
it stopped. A run in an isolated copy also says where the work is and how to merge it. **Changes**
on the bar opens every file changed since the run started as one review.

The run's record lives in `.blacksite/plan-runs/` (gitignored) and finished runs are removed after
`blacksite.planRuns.retentionDays`.

### Todos

Lighter than a plan: a flat checklist for work inside a single session. The agent creates and updates
todos as it decomposes a task, which is mostly useful as a live view of what it thinks it is doing.

---

## Base Context

Some knowledge belongs in *every* request. That your API returns snake_case despite the frontend
being camelCase. That the `legacy/` directory is frozen. That "the queue" always means the Redis one,
not SQS.

Repeating that in each conversation is a waste. **Base Context** is where it goes instead.

### Topics

Base Context is organized into **topics**. Each has a title, notes, and up to six attached file
references, and each can be individually enabled, disabled, or pinned.

- **Enabled** topics ride along in every request.
- **Disabled** topics stay stored but stop being injected — useful when a topic is only relevant to
  work you are not doing right now.
- **Pinned** topics sort to the top.

Add a file with **Blacksite: Add File To Base Context**, or from the file's right-click menu in the
explorer.

### Writing good topics

The limits are generous but not infinite (notes up to ~16,000 characters, six files per topic), and
the real constraint is different anyway: **everything here is paid for on every single request.**

What earns its place:

- Conventions the code does not state.
- Decisions and their reasons — especially ones that look wrong without the reason.
- Domain vocabulary and what your team's terms actually mean.
- Pointers to canonical examples: "auth follows the pattern in `src/auth/session.ts`".

What does not:

- Anything derivable from the code. The agent can read files.
- Anything the map already knows. Structure is a map query.
- Long pasted file contents. Attach the file reference instead.

### Base Context vs. a repository instructions file

If your project has a `CLAUDE.md`, `AGENTS.md`, or similar, the agent reads it. Base Context is
complementary: instructions files are committed and shared, Base Context is a workspace-local layer
you can toggle per topic. Team conventions belong in the committed file; your own working notes
belong in Base Context.

---

## Agent memory

Distinct from Base Context, which you curate: **agent memory** is what the agent records for itself
while working. It can append findings, read them back, and search them.

This is what makes the second session on a problem faster than the first. The agent finds its own
notes about the thing it is looking at rather than rediscovering it.

You do not manage it directly. Its value is that it accumulates.

---

## Map notes

Notes attach knowledge to a **place in the codebase** — a file, or a relationship between two files —
rather than to a conversation.

They carry a category (**architecture**, **gotcha**, **todo**, **risk**, **question**), a short title
so they are skimmable, and a body with the durable non-obvious reasoning. They render on the Codebase
Map, appear in the Notes timeline, and are traversable as a graph layer, so a note can bridge a
relationship the indexers cannot detect.

Full treatment in [Using the Codebase Map](map-guide.html#notes-the-maps-memory).

---

## Attached references

Files you attach to a conversation are stored under `.blacksite/reference/<sessionId>/` rather than
being pasted into context.

That indirection is the point. The agent gets tools to list attachments, read them, zoom into regions
of an image, query a spreadsheet, and run vector search across them — so a 200-page PDF becomes
something it retrieves from rather than something that consumes your whole context window.

---

## Choosing between them

| You want to… | Use |
| --- | --- |
| Sequence work across sessions | A **plan** |
| Track steps within one session | **Todos** |
| State a convention that applies always | **Base Context** |
| Record why one specific file is strange | A **map note** |
| Record why two files are connected | A **relation note** |
| Give the agent a document to consult | An **attachment** |

---

## Committing them

Almost everything is plain JSON under `.blacksite/`; saved diagrams are plain Mermaid text. Whether to commit it is a real choice:

- **`planning.json`** — often worth committing. A shared plan is a shared understanding of the work.
- **`base-context.json`** — worth committing if the topics are team conventions rather than personal
  notes.
- **`context/diagrams/*.mmd`** — saved diagrams are plain Mermaid text, so a diagram the team relies on
  is worth committing (or copying out to `docs/`, where GitHub draws it).
- **Everything else** — the index, logs, database, and attached references — is local working state.
  Ignore it.

A reasonable default:

```gitignore
.blacksite/*
!.blacksite/planning.json
!.blacksite/base-context.json
```

---

## Related

- [Working with Chat](working-with-chat.html) — request profiles, especially Plan
- [Using the Codebase Map](map-guide.html) — notes and the graph layers
- [Tool Reference](tool-reference.html) — the planning, memory, and reference tools
