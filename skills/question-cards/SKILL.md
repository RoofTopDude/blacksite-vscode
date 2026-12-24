---
name: question-cards
description: >
  Asking the user a decision-shaped question well: finding the real fork, composing options that
  are different directions, and showing them so the choice can be made by looking. Use before
  creating a plan, at a material product, architecture or art-direction fork, or whenever a visual
  or structural choice is unverified.
version: 3
mode: plan
---

# Question cards

The fields, preview types and ready-made classes are in the `question_card` tool's own description.
This is about what to ask and what makes an answer easy to give.

## When to ask

Ask early, when a preference nobody has stated would change scope, architecture, visual direction,
interaction, delivery shape or the plan itself. Look up what can be looked up, and decide yourself
what is cheap to change later.

Ask about the decision, not a detail of it: how dense the page should feel, not one padding value.
If the choice only makes sense after another one, ask that one first. If several belong together,
put them on one card.

## Options worth choosing between

- Each is a direction someone could reasonably pick, and picking it changes something real.
- The description says what choosing it means: what becomes easier, harder or off the table.
- Recommend one when the evidence supports it, and say why in the description.
- "Keep it as it is" is often a real option. For a component, show it with no patch.

One safe middle ground under three names is not a choice, and neither is an option you would argue
against if it were picked.

## Let them look

| The decision is about | Show |
|---|---|
| layout, a component, a state | `html`, in the project's own classes when it has them |
| the real product with a change applied | `component` with a `patch` per option |
| structure, ownership, a flow | `diagram`, the same system drawn two ways |
| an API, a schema, a migration | `code`: the call site as the caller would write it, or a diff |
| cost, speed, size | `chart`, with the same axes on every option |
| palette or mood | `colors`, or `html` with the palette applied to something real |
| motion, interaction, a scene, a camera move | `script`, running; on a `stage` it can be scrubbed and commented on at a moment |
| a 3D model | `model`: one file, or several beside each other and to scale |
| a sound | `audio` for files, or `script` with `sound`; one plays at a time, so they can be compared |
| footage or an animation that already exists | `video` |
| something shown before | `library`, by name, next to what is new |
| how much of something | a `scale`, with a preview that follows the slider |
| what comes first | `rank` |
| words, a name, an open wish | `text` |

Draw the difference. Give every option the same content, size and state, so what changes between
them is the thing being decided. Use content from this project rather than placeholder text: real
names, real numbers, the longest title. Leave out whatever does not help the choice.

Previews can go as far as the decision needs. A page transition can play, a scene can be lit and
move, a game can take input. A 3D or motion proposal that cannot be judged from a sketch deserves
the working thing. A question about where filters go does not. The `scenes-and-sound` skill covers
scenes, cinematics, models and audio.

Before a visual question, look at what the project already has: its screens, components, tokens,
fonts and images, any preference saved earlier, and `library_find` for what has been shown before. Keep an established visual language. When there
is none, take one from the product's subject and audience instead of the editor's theme.

For a script, a real component or a design you mean to stand behind, draw it with
`ui_preview_render` first, look at the picture, and fix what is cropped, cramped or unclear.

## Afterwards

Visual answers are saved to `.blacksite/ui-preferences.json` and come back in later sessions. Read
them before asking again, and reuse the same `preferenceKey` when a new answer replaces an old one.

Every preview on the card is kept in the project's library, marked as chosen or passed over, under
the name the answer reports. Build on the chosen one from there instead of writing it again, and
put it in a plan by naming it in a block's `library`.

An answer in the user's own words outranks your options. If they skip a question, go with your
recommendation and say that you did.
