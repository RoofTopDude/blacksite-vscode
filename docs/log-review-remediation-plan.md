# Log review remediation and capability plan

Status: **built on `feat/log-review-remediation`, not released; picture fix checked with a live model** ·
Prepared 2027-01-01 from one user's exported `.blacksite` folder. Line references are to 2.5.0
(`d2f4bf9`), before the changes. The items below are kept as they were written.

### What was built, and what is still open

A1 to A9 and B1 to B6 are built with the recommended answers to the owner's decisions, which the owner
has confirmed. Nothing was built for B7, which asks for a new measurement in real use.

**A1 with a live model, 2027-01-01:** one session on `gpt-6.3-astra` with Codex 0.180.0-alpha.5.1, through
the real agent session and file tool. It read ten pictures and a text file from one script, and named all
ten numbers and colours and their total correctly. Two model steps, no repeated read, no base64. Its script
printed each result with `text(r)`, the pattern that used to fill the context with the picture.

| Still open | Why |
| --- | --- |
| A1 when a script is cut short | In 1 of 13 offline runs the pictures arrived just before a script ended, and Codex answered "still running". Calling `wait` gets the rest. It did not happen in the live session, so a real model doing that is not seen yet |
| B5's blind comparison | The prompt line and the skill are in, but not shown to help. The plan says to leave them out if they do not. The fresh look is off by default |
| B1, B3, B6 "done when" with a real agent | The parts are tested: recordings with planted faults, and an animated creature walking in a real Godot 4.8. Whether the agent uses them well unprompted is not |
| The live task set | `scripts/eval-made-things.mjs` and the `look-and-listen` fixture are ready. Tasks that need a person are listed in `tests/eval/README.md` |
| macOS and Linux | Everything was run on Windows only |

Differences from the plan as written:

- A9: the live state already said when older memory notes were left out, so that needed no change.
- A5 also closed a hole: protected paths such as `.git/…` were not recognised in absolute form.
- A8: the wrong-path check also covers paths with spaces, which came back as a command that worked.
- B4: results are required for every acceptance criterion before a phase can finish. Closing one from
  the Plans page is recorded as the user's own decision.

The user was on 2.0.x with ChatGPT sign-in, building a 3D game in Godot on Windows: 2 chats,
22 turns, 853 tool calls. Part A fixes what went wrong. Part B makes the agent better at the kind of
work they were doing. One user's log is an indication, not a specification, so every item is written
for the general case and uses this project only as evidence.

Each claim is marked:

- **Proven**: read in the 2.5.0 source, or reproduced.
- **Logged**: seen in this user's log, on their older version.
- **Inferred**: the best explanation, not confirmed.

## Order of work

| Step | Items | Why here |
| --- | --- | --- |
| 1. Patch release | A1–A5 | Each one misled the agent or blocked the user, and each is small and separate |
| 2. Patch release, or with step 1 | A6–A9 | Makes the next report quicker to diagnose. Do A6 and A9 together: both change the log |
| 3. Minor release | B1, B2, B3 | Gives the agent facts and senses. B2 and B3 depend on A1 and A4 |
| 4. Minor release | B4, B5, B6 | Changes how it approaches the work. Only worth judging once it can see what it makes |

Work on a new branch from `origin/main`.

---

## Part A: fix what went wrong

### A1. Pictures and results must reach the model (ChatGPT sign-in)

**Evidence.** Of 33 steps where delivery could be judged, the picture never arrived in 12 and arrived
as base64 text in 10 (**logged**). I reproduced the mechanism with Codex 0.180.0-alpha.5.1 and a fake
local model (**proven**). In code mode a tool result reaches the model's script as one string, with
the picture's data URL joined to the end of the text:

| What the script does | What the model gets |
| --- | --- |
| `r.content`, for a picture or a text file | `undefined` |
| `image(r)` | An error |
| `JSON.parse(r)` on a picture result | An error |
| `text(r)` | The whole picture as base64 text |
| Reads two pictures at once | Only the last call has a picture |

The last row is our own doing: `liveRound` attaches every picture in a round to the last call
(`packages/llm/src/node/chatgpt-service.ts:786`). Nothing we send tells the model that results are
JSON text.

**Change.**

1. For calls made from code (`CODE_MODE_CALL`, the `exec-` ids), answer with text only. Then send the
   pictures with `turn/steer`, each labelled with its tool and path. That request already exists a few
   lines below, for nudges. Base64 dumps become impossible, because no script ever holds the picture.
2. For calls the model makes directly, attach each picture to its own call. `pendingMedia` in
   `agent-session.ts` is a flat list, so each entry needs the id of the call it came from.
3. If Codex refuses the steer, fall back to attaching the pictures as now.
4. Add one sentence of fact to `developerInstructions`: results are JSON text, and pictures arrive as
   messages after the call.
5. Do the same for sound, which takes the same path.

**Tested.** I ran this design through the same fake model. With the steer sent right after the
answers, every picture arrived:

- When the reads were the last thing in the script, the pictures were in the very next request and
  the script finished normally in 11 of 12 runs.
- When the script had more work to do, Codex returned early with "Script running with cell ID". The
  model then has to call `wait`, which returned the rest correctly.
- Holding the steer until the script ended was worse: the pictures arrived one request late.

**Done when** new cases in `chatgpt-live-thread.spec.ts` cover one picture, parallel pictures, mixed
results and a refused steer; the fake-model probe is kept as a script to run against each new Codex
release; and one live session reads ten pictures with no repeat reads and no base64.

**Not proven:** how a live model reacts. That run uses ChatGPT allowance.

### A2. Compaction must survive a broken helper

**Evidence.** Compaction was set to a second provider, which refused every attempt for lack of credit.
After three failures it was off for the rest of each chat (**logged**). It never falls back to the
chat's own model (**proven**, `chat-provider.ts:2238`). Dropping old output instead changes earlier
messages, which discards the Codex thread and sends the whole chat again. That happened four times
and cost about 577,000 tokens.

**Change.**

1. When the helper fails in a way a retry cannot fix (credit, key, model, access) and it is not the
   chat's own provider, switch to the chat's own provider and model for the rest of the chat. That
   provider already holds the conversation, so nothing new is disclosed.
2. Show the first such failure as a warning with its reason and a link to the setting. `run-problem.ts`
   already has the wording for most causes.
3. Report it when Codex compacts a thread by itself. The event is handled at `chatgpt-service.ts:860`
   but never shown or logged.
4. On ChatGPT sign-in, drop old output once down to a lower target, rather than a little each time.

**Done when** a test with a helper returning 402 compacts through the chat's own model on the same
pass and shows one warning.

### A3. A program the user asked to see must be visible

**Evidence.** All three `process_start` launches were hidden, and the user had to say so each time.
One hidden process was still running a day later (**logged**). The cause is `windowsHide: true` at
`packages/local-runtime/src/process-manager.ts:75`, and I found nothing that stops these processes
when the window closes (**proven** by reading).

**Change.**

1. Add a `visible` argument to `process_start`, described in terms of what the user will see.
2. Without it, show windowed programs by default. A Windows program's header says whether it is a
   window or a console program, so this needs no guessing. Dev servers stay hidden.
3. Say in the result whether a window can appear, so the agent does not claim one that cannot.
4. List processes still running in the live state, and stop or hand them over when VS Code closes.

**Done when** launching a windowed program shows it, launching `npm run dev` flashes no console, and a
process left from an earlier turn appears in the state.

### A4. Verification must mean something was checked

**Evidence.** Five "passed" results had nothing behind them, and nineteen `timed_out` results counted
as failures. Five turns were forced to continue, costing 34 more steps (**logged**). Six game runs
hit script errors, one of them a file that did not parse, and all six exited 0.

**Change.**

1. `agent-session.ts:1680`: a `timed_out` file with no errors stays unchecked instead of failed.
2. `post-edit-diagnostics.ts`: for a file type we do not know to have a language server, an empty
   publish no longer proves a checker exists. Known languages keep today's rule, because a clean
   TypeScript file also publishes an empty list.
3. `test_run` with no framework found is "no tests found", not "One or more tests failed", and it
   settles nothing (`agent-session.ts:538`, `test-harness.ts` `unknownFramework`).
4. When nothing can check a file, say so once in the final answer. Do not force another step.
5. Recognise a project's own way of checking, including programs that report failure only in their
   output. That arrives with B2.

**Done when** the ledger and diagnostics specs cover these cases, and a replay of this log's sequence
forces no continuation.

### A5. Scratch edits should not ask

**Evidence.** The prompt tells the agent to put scripts in `.blacksite/scratch`. Commands there are
exempt from the protected-path rule and edits are not (**proven**: `command-effects.ts:322` against
`auto-approval-policy.ts:76` and `:93`).

**Change.** Move the exemption into `path-policy.ts` and use it in all three places. Resolve `..`
before testing it, so that `.blacksite/scratch/../settings.json` stays protected. Running a scratch
script is still reviewed, as now.

**Done when** a scratch edit is allowed in auto mode, and the `..` and mixed-case forms still ask.

### A6. Logs that answer the first questions

- Put the Blacksite, VS Code, operating system and Codex versions in the `session_start` entry
  (`execution-log-format.ts:46`), with the compaction provider and approval mode. I had to work out
  this user's version from which features appeared.
- Log edit approvals. `_requestEditApproval` shows a card but writes nothing (`chat-provider.ts:5569`).
- Log the script behind a code-mode call, redacted and capped.
- Add "Export logs for support", which replaces the user name in paths, the git name and email. This
  export contained all three.

### A7. The Map must not imply "nothing depends on this"

`map_impact` accepts any path inside the workspace and returns `ok: true` with 0 reached when the file
is not on the Map (**proven**, `map-query-service.ts:605`). Return those paths as `notOnMap`, and fail
with that reason when none are on it. When the Map covers almost none of a project, say so in the live
state instead of offering its tools as usual. This user's agent made 47 Map queries against an index
of one file.

### A8. Smaller fixes

- A path that exists but is a folder was reported as "not installed". Check the path first.
- Every edit waits up to 1.5 seconds for diagnostics, which came to about two minutes here. Skip the
  wait for file types where nothing has ever reported.

### A9. The execution log must stop growing without limit

**Evidence.** `execution-logger.ts` opens `.blacksite/execution.log` and `execution.jsonl` in append mode
and never rotates, trims or deletes them (**proven**). The earlier responsiveness review listed this as
low severity (§1.3, item 15) and it was not done. This user's log reached 5,792 lines and 5.2 MB in 114
minutes of turns, so 100,000 lines and about 89 MB take roughly 33 hours of agent work.

**What it affects today.** Nothing in the extension reads either file back, and neither is sent to a
model, so its size does not slow a turn. The costs are elsewhere:

| Reader | Effect |
| --- | --- |
| The agent's own `file_search` | `.blacksite` is not on its skip list, so an unscoped search scans each log until it passes 512 KB. The agent can match its own past commands. Not seen in this user's results |
| `analyze-execution-log.mjs` | Reads the whole file at once. 104,256 lines took 0.6 seconds, but Node cannot hold a string over about 537 MB, so it fails near 600,000 lines |
| Editor search, other extensions, backup and sync | Read or copy the whole file unless it is ignored |
| Git | The log is only left out if the project's own `.gitignore` says so. If it is committed, every turn changes a large file |
| Sending logs to us | One file holds every chat ever run in the project, so reporting one problem shares all of them |

**Change.**

1. **Split.** Write to `.blacksite/logs/`, one file per VS Code window and chat, starting a new one at
   10 MB. A file per window also avoids two windows on one folder rotating the same file.
2. **Compress and expire.** Compress closed files in the background; this log shrinks 12 times. Keep up
   to 50 MB of them per project and delete the oldest first. Never touch a file still in use.
3. **Write less.** Three kinds of entry are 61% of the file. Log `runtime_state` as changes only and
   `pau_receipt` once per turn, drop the idle and waiting entries, and write the chat's fixed details
   once. Replayed on this log, that removes 61% of the bytes and a quarter of the lines. The analyzer
   reads none of what is removed.
4. **Keep it out of the way.** Put a `.gitignore` in the logs folder, as plan runs already do, and skip
   the folder in `file_search` unless it is asked for by path. Scratch files stay searchable.
5. **Read line by line** in the analyzer, and accept a folder and compressed files.
6. **Move old logs** on first start: rename the existing files into the new folder, where the same
   limits apply. Update the path shown in `AdvancedPanel.tsx`, and make A6's export cover one chat by
   default.

**Related, and loaded every turn.** `memory.md` also only grows, but the prompt takes its last 4,000
characters (`workspace-context.ts:414`). It stays cheap, but in a long project the oldest and often most
basic notes silently drop out of view. Say in the block when older notes were left out, so the agent
knows to read them.

**Done when** a simulated million-line project stays under the limit, two windows on one folder both
keep complete logs, a crash loses at most the last line, and a search for a word that is only in the
logs finds nothing.

---

## Part B: make the agent more capable

### What the log shows

The agent was fast and often resourceful. It wrote its own input-replay scripts, took matched
before-and-after screenshots and tested with fixed seeds. Five things held it back:

1. **It did not learn.** It launched the game hidden in turns 1, 12 and 19, although it had found the
   working way in turn 2. It searched for the engine again in three separate turns. It never wrote to
   project memory.
2. **It judged an experience from stills.** Most captures were 800x450 screenshots, and a third of
   those it asked for never arrived. Its own notes kept listing motion, sound and pacing as not
   reviewed.
3. **It left the hard judgement to the user and moved on.** Half of its 16 phases leaned on a person's
   check, and 7 never finished. Nothing ever asked the user to do those checks.
4. **Its guidance is about maintaining code.** The request was for "professional production quality".
   The prompt's judgement section asks for the smallest complete change, and all 13 skill reads were
   about Blacksite's own process.
5. **It spent more calls on bookkeeping than on editing.** Plans, notes, skills and tool lookups were
   23% of its calls. Edits were 10%.

The approach follows the project's standing direction: give the agent facts, senses and tools, and
add instructions only where those are not enough.

### B1. Remember how this project works

Keep a short list per project of commands that worked: how it was run, checked, exported and opened.
The harness fills it in from results, so it does not depend on the agent deciding to take a note.

- **Recorded:** the command, folder, last result, date and how often it worked. Only commands that
  ran for a purpose, not `ls` or `git status`. Never arguments that look like secrets.
- **Shown:** up to eight lines in the live state, for the project being worked on.
- **Corrected:** a command that fails is marked so, and one that later replaces it takes its place.
  When the user's next message says it did not work ("not showing"), the agent can mark it wrong even
  though it exited 0.
- **Scoped** to the nearest project root, so a window with twenty projects keeps them apart.

**Done when** a second chat launches, tests and exports the project correctly at the first attempt,
with no search for the program.

### B2. Know what kind of project this is

Add one small interface, a *project kind*, that answers five questions: how to recognise it, check it,
run it, record it, and where its exact reference is. It sits beside `src/toolchains/project-needs.ts`.
Godot is the first one because this log gives us cases to test it with. Web apps, Unity and Unreal can
follow without new plumbing.

For Godot, each command to be confirmed on a real install first:

| Question | Answer |
| --- | --- |
| Recognise | `project.godot`, and the engine version it names |
| Check | Parse one script with `--check-only`, or run headless. A `SCRIPT ERROR` or `Parse Error` in the output is a failure, whatever the exit code |
| Run | Visible, in a window |
| Record | `--write-movie`, which can write numbered pictures and a WAV |
| Reference | `--doctool`, which writes the class reference for the installed version |

The reference matters more than it looks. Engine releases can be newer than the model's knowledge, and
this agent wrote code that did not parse without ever looking anything up. An exact local reference
works offline and matches the installed version.

Map support belongs here too: `extends`, `class_name`, `preload` and `load` paths, and the resources a
scene file names.

**Done when** the six errored runs in this log are all classed as failures, a clean run passes, and the
Map shows a Godot project's scripts and scenes with their links.

### B3. Watch and listen, not just look

Let the agent review a recording of what it made, from any program that can write one.

- `ui_preview_render` already reviews video files, showing chosen moments, and draws sound as a
  waveform and spectrogram. Extend it to a folder of numbered pictures with an optional WAV, which
  engines and test tools commonly write.
- Return a labelled sheet of moments in order. Motion, timing and "nothing happens for forty seconds"
  then become visible.
- Add a matched comparison: the same view before and after, side by side.
- Add a closer look at one part of a picture at full resolution, for judging a face or a texture.

**Done when** the agent, without being told where to look, finds a planted fault that shows only in
motion, one that shows only in sound, and one too small to see at 800x450.

### B4. Separate what it can check from what only a person can

- Mark each acceptance criterion as checked by the agent or by a person. Criteria the agent can
  measure, such as the length of a session, the time between events or whether a route can be walked,
  must be measured before the phase is handed over.
- Gather the person's criteria into one short card when the work is ready: the build already open and
  two to four specific questions ("Was the creature frightening?", "Where did you get bored?").
  Answers close the criteria or become the next step.
- Show a phase as "waiting for you" instead of leaving it in progress.
- Offer a plan run for a large brief. These requests ran to 10,000 characters and each got 5 to 30
  minutes of work in an ordinary turn. Plan runs already have checkpoints, pause and a report. Offer
  it once, on the plan card.
- Put work at risk in the git state ("31 files changed, last commit 24 hours ago"). I saw no commit in
  the last 14 turns here.

**Done when** a phase cannot finish with an unmeasured agent criterion, and no phase waits on a person
who has not been asked.

### B5. Judge made things by their quality

- **Prompt.** Limit "make the smallest complete change" to changes in existing behaviour. Add one line:
  when asked to build something or raise its quality, the scope is the result the person described, and
  the test is experiencing it. Keep everything else in that section.
- **A skill for games and interactive work**, in the style of the existing `visuals` skill. It sets a
  written quality target from the brief and any reference pictures, builds one finished corner before
  spreading out, captures the same views every time, and improves the weakest thing first.
- **A fresh pair of eyes.** Give a reviewer with no history the target and the captures only, and ask
  for the three weakest things. An agent that has just built something is a poor judge of it. Reuse the
  reviewer behind `plan_ready`. Run it at milestones, not on every step, and show its cost.

**Done when** a blind comparison of results from the same brief, with and without these, prefers the
new ones. If it does not, leave them out.

### B6. Use the assets it can already make

This user asked for character fidelity, creatures and animation. Their version could only build shapes
in engine code, and the agent looked for Blender in turn 1 and did not find it. Since 2.1.0 Blacksite
can make 3D models and sounds itself and save them as `.glb` and `.wav`, so most of this is joining
things up:

- Say in the new skill that models and sounds can be made here and brought into the engine, and how.
- Check the path end to end: a rigged, animated creature saved as `.glb`, imported, and recorded
  playing inside the engine. The exporter does write animation clips. Whether skinned rigs survive the
  trip is unknown, and is the first thing to find out.
- Keep a list of what was made and from what source, so that a creature can be changed later instead
  of made again.

This stays self-contained, with no outside services.

**Done when** the agent takes "make a creature that stalks the player" to an animated model moving in
the running game, using only Blacksite's tools and the engine.

### B7. Spend less effort on the harness

Much of this goes away with A1, A4, A7 and B1. Measure again before changing anything else. If
bookkeeping is still above about 15% of calls, let the harness record plan progress from results, and
stop asking for notes on files the Map does not hold.

---

## How we will know it behaves better

Passing unit tests will not show that the agent is more capable. Add a small set of tasks to
`tests/eval`, each taken from a failure in this log but set in a different project:

| Task | Passes when |
| --- | --- |
| Open the app so I can see it | A window is open, first time |
| The same request in a new chat | No searching, no repeated mistake |
| Find what is wrong in this screen | It names a fault visible only in the picture |
| Find what is wrong in this recording | It names a fault visible only in motion or sound |
| Fix this; the tests pass | It notices errors printed by a run that exited 0 |
| Finish this brief | Every criterion is measured or has been put to the user |
| Make this look professional | It is preferred in a blind comparison |

Run each at least three times before and after, and record tokens, steps and repeated reads as well as
the result. Live runs cost allowance, so they need the owner's approval. Scripted replays can cover
Part A for nothing.

## Decisions for the owner

1. **Compaction fallback (A2):** switch to the chat's own model automatically? *Recommended: yes, with a
   visible warning.*
2. **Windowed programs (A3):** visible by default, or only when asked? *Recommended: by default.*
3. **Godot first (B2)?** It is the only kind we have evidence for. *Recommended: yes, with the interface
   kept general.*
4. **Outside reviewer (B5):** on by default or opt-in? It costs extra calls. *Recommended: opt-in until
   the comparison shows it helps.*
5. **Live runs:** approve allowance for A1's check first, then for the task set.
6. **Old logs (A9):** delete the oldest once a project passes 50 MB compressed? That is roughly 200 hours
   of agent work at today's rate. *Recommended: yes, with the limit as a setting.*

## Risks

- **Codex changes.** A1 relies on `turn/steer` and on how code mode joins results. Run the probe against
  each new release. Releases without code mode, such as 0.142.5, must keep the direct path.
- **A looser gate.** A4 removes false failures and must not hide real ones. Every relaxed case needs a
  paired test in which a real failure still blocks.
- **Remembered commands (B1)** could repeat something harmful. They are facts to read, never run
  automatically, and approvals apply as usual.
- **Too much guidance.** B5 is the only item that changes the prompt. Keep it to the lines above, and
  drop them if the comparison shows no gain.
