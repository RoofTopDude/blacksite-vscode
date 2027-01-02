---
name: interactive-work
description: >
  Building and improving something people play, explore or feel: games, toys, interactive scenes,
  simulations, installations. How to settle what good means before building, finish one corner first,
  play and record what you made, find its weakest part, and bring models and sounds made here into an
  engine. Use when asked to make a game or interactive piece, or to make one better, scarier,
  smoother, more fun or more professional.
version: 1
---

# Interactive work

Code that runs is the start here, not the result. The result is what somebody feels in the first
minute and whether they want a second one. You cannot read that from a passing test, so most of the
work is a loop: play it, watch it, name what is weakest, fix that.

## Settle what good means

Before building, write down in five lines, in the plan or a plan document:

- **The feeling**, in the user's words, and the moment that has to produce it.
- **What it stands beside.** One or two known works, and what exactly they do well: how long the
  quiet lasts, how little is shown, how a jump answers the button.
- **The numbers that carry it.** Length of a session, seconds between events, seconds until something
  first happens, frame time. These are yours to measure, so they go into `acceptanceCriteria`.
- **What only the user can say.** "Was it frightening?", "Where did you get bored?". These go into
  `userChecks`, and they are asked when there is something to try.
- **What it will not have.** Three things done well beat ten that are there.

Look closely at reference pictures with `ui_preview_render`, and write down what they do with light,
colour, scale and empty space. Ask about a choice only the user can make, and show it: two rooms, two
creatures or two ways of moving, side by side on a `question_card`.

## Finish one corner first

Build the smallest piece that has everything: one room with its real light, its real sound, the real
creature and the moment the whole thing is about. Carry it to the quality the rest should have.
It shows whether the idea works at all, and it sets the bar. Ten grey rooms show neither.

Spread out once that corner is good. Use what it taught you: the same light rig, the same sound bus,
the same way of moving.

## Play it, and record it

Each time it changes in a way somebody would notice:

1. **Record the same views every time.** Keep one capture script in the project: fixed camera places or
   a scripted walk, with a fixed random seed. Only the same views can be compared.
2. **Watch the whole of it** with `ui_preview_render`, `type: "video"`. Numbered pictures with a `.wav`
   beside them are read as they are. Its `findings` name stretches in which nothing moves, jumps,
   flashes and stutter. Then look where it matters: `at: ["12-13"]` for a movement, `close` for a face
   or a surface.
3. **Put it beside the last one** with `against`. A change you cannot see there is not an improvement.
4. **Listen.** The waveform shows silence, clipping and whether the loud moment stands out from what
   comes before it.
5. **Measure the numbers** you wrote down by letting a script play it, and record the results in the
   plan.

Logs and exit codes still count. An engine can print errors and report success, so read what it printed.

## Improve the weakest thing

After each round, name the three weakest things, and fix the first. Be blunt: "the corridor looks like
a test level", "the creature slides", "nothing happens for forty seconds". Do not polish what is
already the best part. If `fresh_look` is offered, use it at milestones: it asks somebody who has only
seen the captures.

What usually holds such work back, in this order:

| It feels | Look at |
|---|---|
| flat, like a prototype | one strong light and real darkness, fog, contact shadows, two or three colours, surfaces with wear |
| empty | fewer and larger things, placed for a reason; something small that moves; a sound for every place |
| slow or boring | time between events, and what the player is waiting for; cut the walk before adding to it |
| stiff | what happens in the first tenth of a second after an input; anticipation, overshoot, settling |
| not frightening | how much is shown, and how early. Sound before sight, and quiet before sound |
| unfair or confusing | whether the player could have known; light and sound that point the way |

## Make what you need

Models and sounds do not have to be boxes and beeps, and nothing needs installing. The
`scenes-and-sound` skill builds both in code:

- **Creatures and props:** `reference/models.md` there has a creature with a skeleton and clips. Look at
  it with `showModels`, save it with `ui_preview_export` as `assets/<name>.glb`, and load that in the
  engine. Skin, joints, colours and every clip come along, and are played by name.
- **Sounds:** effects, ambience and music in layers, saved as `.wav`. Make several variations of
  anything heard often.
- **Keep the source.** Write each as a module in `.blacksite/library/`, with the asset's name. Changing
  a creature is then editing a file and saving it again, and `library_find` lists what there is.

Look at an asset in the engine, in its real light, before you call it done.

## Engines

The project's own section in your workspace state says how to run, check, record and look things up for
the kind of project this is, and which commands have worked before. Look up a part of the engine you
are not sure of in the reference of the installed version; engines change between versions, and what
you remember may be of an older one.

Something the user should see is started with `process_start`, which opens its window. Leave it open
when you hand over, and say in one line what to try first.
