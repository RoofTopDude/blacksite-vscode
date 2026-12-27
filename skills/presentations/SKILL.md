---
name: presentations
description: >
  Making a presentation: the story first, then slides with charts, diagrams, 3D renders and video
  clips on them, checked as pictures, and saved as an editable PowerPoint file, a PDF, a web page or a
  video. Also cutting parts out of longer videos. Use for a deck, slides, a pitch, a review or a talk,
  or when something made here has to go on a slide.
version: 1
---

# Presentations

A presentation is one Markdown file whose name ends in `.deck.md`. You write it with the ordinary file
tools, look at it with `ui_preview_render`, hand it over with `ui_show`, and save it with
`ui_preview_export`. The same file is what the user presents from and what PowerPoint gets.

## Before any slides

1. **Who and what for.** Who will be in the room, what they should decide or remember, how long there
   is. Ask if you do not know and it would change the deck: a board gets five slides, engineers
   fifteen. About two minutes each.
2. **The titles.** Write only the titles, as sentences that claim something: "Search is faster and
   costs a third less", not "Results". Read one after another they are the whole talk. For a longer
   deck, show the user this list before you build the rest.
3. **The evidence.** For each title, the one thing that proves it: a chart, a diagram, three numbers, a
   clip. A slide with nothing to show may belong in the notes of the one before it.

## The file

````markdown
---
title: Moving search off the monolith
subtitle: What we learned, and what we ask for next
author: Platform team
date: January 2027
theme: light
accent: "#1f6feb"
footer: Platform review
---

# Moving search off the monolith

Notes: Welcome. Two decisions at the end.

---

## Search is faster and costs a third less

```stats
142 ms | p95 latency | was 610 ms
$18.4k | monthly cost | down 37%
3 | pages this quarter | down from 21
```

Measured on production traffic, twelve weeks after the switch.

---

## Latency fell in two steps

- The **query cache** took out repeated work
- Its **own cluster** did the rest

```chart
{"type": "line", "x": "week", "y": "ms", "unit": "ms",
 "data": [{"week": "2026-10-05", "ms": 610}, {"week": "2026-10-19", "ms": 344}, {"week": "2026-11-02", "ms": 322}, {"week": "2026-11-16", "ms": 149}],
 "target": {"value": 200, "label": "Target"}, "notes": [{"x": "2026-10-19", "text": "Cache on"}]}
```

Notes: The second step needed the change feed, which is why it took until November.

---

## Two ways to do the second region

### Standby

- Ready in six weeks
- $6k a month

### Active in both

- Ready in four months
- $14k a month

---

## We ask for two things

1. $6k a month for a standby region
2. One search engineer
````

- Slides are separated by a line that says `---`. `#` opens the deck or a part of it, `##` is a slide's
  title, `###` headings stand side by side as columns.
- Everything after a line that begins `Notes:` is for the speaker.
- At the top: `title`, `subtitle`, `author`, `date`, `theme` (light or dark), `accent`, `background`,
  `font`, `headingFont`, `logo` (a file), `footer`, `numbers: off`. Use the project's own colour and
  font when it has them; `ui_design_tokens` lists them.
- What a slide holds decides how it is laid out: text beside a chart, a row of numbers over a line. To
  choose yourself, put `<!-- layout: full -->` on the slide. There are `title`, `section`, `statement`,
  `text`, `split`, `stack`, `visual`, `full` (the picture is the whole slide) and `columns`.

## What can be on a slide

| Block | Is |
|---|---|
| `chart`, `diagram`, `mermaid` | as in a reply; the `visuals` skill is about making these good |
| `stats` | up to four numbers, one to a line: `value | what it is | compared with` |
| a table | a Markdown table; numbers line up by themselves |
| `![what it shows](path.png)` | a picture |
| `video` | a video file, or a scene drawn from its source |
| `html` | anything else, 1280 by 720 at most, with `var(--accent)`, `var(--ink)` and the like. No scripts |

A chart can read its numbers from a file, with a path from the deck's own folder:
`"file": "data/latency.csv"`.

## 3D and video

A `video` block shows a video file of the project, or draws one from a scene's source:

```video
file: scenes/cluster.ts
shot: Racks
sound: off
```

- `file` is a video (`.mp4`, `.webm`, `.mov`) or the source of a scene made with `blacksite/stage`.
  `library` names either in the library.
- `from` and `to` take a part: `12.5`, `1:23.5` or `40%`. `shot` is one shot of a scene.
- `loop: on` repeats it, `sound: off` mutes it, `alt` says what it shows.

Take the part that makes the point, three to eight seconds. A scene that was made here is drawn again
at the size of the slide, so point at its source rather than at a video of it. In PowerPoint it is a
video that plays there.

To keep a part of a long video as a file of its own, use `video_clip`. Look at the video first with
`ui_preview_render` (`type: "video"`, `at` with a few times) to find where the part begins and ends, and
look at the first and last picture that come back.

## Look at every slide

`ui_preview_render` with `type: "deck"` and the file's path as `content` gives all slides on one sheet and `findings`: text that is
cut off, too small for a room, or overlapping, too many words, a file that is not there. `at: ["4"]`
shows one slide large. Fix every finding, then look again for:

- **The title says what the picture shows.** If it does not, one of them is wrong.
- **One idea.** If you need "and" to describe the slide, it is two.
- **Few words.** People read or listen, not both. What you would say goes in the notes.
- **Variety.** Four slides in a row with the same shape lose the room. A full picture, one large number
  or a single sentence wakes it up.

Do not stop at the first version. Go through the sheet as someone who has to sit through it, change the
weakest slide, and look again.

## Handing it over

- `ui_show` with `type: "deck"` and the path puts it in the reply, where it can be clicked through and
  opened in a tab with **Present**. A `.deck.md` file has the same button in its title bar.
- `ui_preview_export` with a `path` that ends in:
  - `.pptx`: titles, text, tables, notes and most charts can be edited in PowerPoint, and videos play.
    The result says what had to become a picture.
  - `.pdf`: a page for each slide.
  - `.html`: one file that plays in any browser, with notes and a speaker's window.
  - `.mp4`: the deck as a video; `<!-- seconds: 8 -->` sets how long a slide is up.
  - `.png` with `{name}`: a picture of each slide.

Say in a sentence what the deck argues and which slide you are least sure of.
