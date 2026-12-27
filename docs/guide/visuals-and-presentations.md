# Visuals & Presentations

Ask for a chart, a diagram, a 3D scene or a whole presentation the way you would brief a person. The
agent makes it on your machine, looks at a picture of what it made, and is told about measured
problems, such as text too small to read, before it shows it to you. This works with every provider.
A model that cannot take pictures gets the same findings as text.

## Presentations

"Make a six-slide review of the search project for Thursday, with the latency chart and a clip of the
3D cluster" is enough. The agent writes the deck as one Markdown file, `<name>.deck.md`, so you can
read it, change it and see its history in git like any other file.

A slide can hold text, tables, large numbers, charts, diagrams, pictures, video, or a free-form page.
What it holds decides how it is laid out.

### Presenting

Press **Present** on the card in the chat, on the deck under **Library > Assets**, or in the title bar
of an open `.deck.md` file. The deck opens in a tab of its own and follows the file as it changes.

| Key | Does |
| --- | --- |
| `→` `Space` / `←` | Next or previous slide |
| `O` | All slides at once |
| `N` | Speaker notes |
| `F` | Full screen |

**Open in a browser** adds a speaker's window (`S`) with your notes, the next slide and a clock, for
presenting on two screens.

### Saving it

Use **Save as** in the presentation, or ask the agent.

| Format | What you get |
| --- | --- |
| PowerPoint | Titles, text, tables and notes you can edit, videos that play, and most charts as PowerPoint charts with their numbers |
| PDF | One page for each slide. Videos become stills |
| Web page | One file that plays in any browser, with notes and the speaker's window |
| Video | The deck playing by itself, as `.mp4` |
| Pictures | One for each slide (ask the agent) |

Some things have no PowerPoint equivalent and become pictures there: diagrams, free-form slides, and
charts such as heatmaps, small multiples or ones with shaded periods. You are told which.

### Your brand

Colours, fonts, a logo and a footer are set at the top of the deck file. Ask for "our colours" and the
agent takes them from your project's stylesheet.

```markdown
---
title: Moving search off the monolith
author: Platform team
accent: "#1f6feb"
logo: assets/logo.png
footer: Platform review
---
```

## 3D and video on a slide

A slide can show a video file, or a 3D scene the agent built. A scene is drawn from its source at the
size of the slide, so it stays sharp and a change to the scene reaches the deck. Either can be cut to
the part that matters: a time range, or one shot by name.

The first time a deck with 3D on it is opened, those clips are rendered, which takes from a few seconds
to a few minutes. After that they are kept in `.blacksite/cache/` and open at once.

### Cutting parts out of longer videos

"Cut the crash out of `recording.mp4`" or "save every scene of this video as its own file". The agent
looks through the video to find where the part begins and ends, cuts it to the frame, and checks the
first and last picture. Parts can also be joined into one video, or saved as a still or as sound.

It reads `.mp4`, `.mov`, `.webm` and `.mkv`, and saves `.mp4`, `.webm`, `.png`, `.jpg` and `.wav`. The
original is never changed.

## Charts

Beside the [kinds of chart](working-with-chat.html#charts), a chart can say what it is about:

- a target line, shaded periods and notes on single points;
- one bar or line that stands out from the rest;
- dates and numbers placed where they belong, so a gap in the data shows as a gap;
- a logarithmic scale, lines over bars, and a waterfall from one total to another;
- small charts side by side, one for each region or product, on the same scales;
- numbers read from a `.csv` or `.json` file in your project.

A field the agent gets wrong is reported back to it by name rather than ignored.

## Architecture diagrams

For systems with many parts the agent has a `diagram` block of its own beside Mermaid. Services,
databases, queues and people have their own shapes, related parts are grouped, and the drawing adapts
to the width of the panel, so 30 parts stay readable in the chat. Mermaid is still used for sequences,
states, schemas, plans and the other kinds it draws well.

## Finished pieces in the reply

A scene, a model, a chart or a deck can be shown in the reply itself, live: play it, turn it, or
comment on a moment or a slide. It is kept in the [library](tool-reference.html#the-library) under a
name, so you can ask for it again in a later chat.

## What it needs

Checking, clipping and exporting use a Chromium-based browser already on your machine, such as Chrome
or Edge, out of sight. Without one, charts and diagrams still draw in the chat, and a deck can still be
presented, but without its videos and Mermaid diagrams. Cutting and most saving need the browser.
