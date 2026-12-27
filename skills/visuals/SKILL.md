---
name: visuals
description: >
  Making charts, diagrams and architecture drawings that show the point at a glance and stay
  readable: which form fits the data, how to mark what matters on it, how to draw thirty parts
  without tiny text, and how to check it before the user sees it. Use for a chart that is more than a
  few bars, any drawing of a system, or a picture that will go in a document or a slide.
version: 1
---

# Visuals

Three kinds of fenced block are drawn in a reply, in a document and on a slide, from the same source:

- `chart`: numbers. One JSON object.
- `diagram`: parts and how they talk. One JSON object, laid out for the space it is given.
- `mermaid`: everything else that has a type of its own (sequence, state, ER, Gantt, timeline, …).

## Start from the sentence

Write down the one sentence the picture has to prove: "Latency halved when the cache went on". That
is the title. Then choose the form that shows it, and mark the evidence on it.

| The sentence is about | Draw |
|---|---|
| change over time | `line`; `area` with `stack` when the parts add up to something |
| comparing named things | `bar`, sorted; `horizontal` when the names are long |
| parts of a whole | `bar` with `stack: "percent"`; `donut` for at most five parts |
| how a total came about | `waterfall` |
| whether two numbers go together | `scatter`, with `size` for a third |
| how values are spread | `histogram`; `box` to compare groups |
| two categories crossed | `heatmap` |
| the same thing for several groups | any of these with `facet`: small charts on the same scales |
| one to four numbers | no chart: write the numbers, or a `stats` block on a slide |

Use real numbers from files and tool results. When they came from a file, point at it with `file`
instead of copying them: `"file": "results/latency.csv"` works in a chart you check, show, save or
put on a slide. In a block written straight into a reply, give the `data` itself.

## Say it on the chart

A falling line only says that something fell. The reader also needs to know why, and whether it fell far
enough.

```chart
{
  "type": "line",
  "title": "Checkout latency halved when the cache went on",
  "subtitle": "p95 per week, production",
  "x": "week", "y": "ms", "unit": "ms",
  "data": {"columns": ["week", "ms"], "rows": [["2026-03-02", 610], ["2026-03-09", 598], ["2026-03-16", 340], ["2026-03-23", 322], ["2026-03-30", 180], ["2026-04-06", 171]]},
  "target": {"value": 200, "label": "Target"},
  "notes": [{"x": "2026-03-16", "text": "Cache on"}, {"x": "2026-03-30", "text": "Own cluster"}]
}
```

- `target` or `lines`: a level or a date everything is measured against.
- `bands`: a stretch that was different, such as an incident or a freeze.
- `notes`: a few words on a point. Two or three, not one on each.
- `highlight`: the series or bar the title is about. The others step back to grey.

```chart
{
  "type": "bar", "horizontal": true, "sort": "desc",
  "title": "Search costs more than everything else together",
  "x": "service", "y": "usd", "unit": "$", "highlight": "search",
  "data": [{"service": "search", "usd": 18400}, {"service": "api", "usd": 6200}, {"service": "queue", "usd": 3100}, {"service": "auth", "usd": 1900}]
}
```

Dates are placed by when they were, so a missing week is a gap and not a jump. `yScale: "log"` is for
values that differ by factors of ten, and then say so in the subtitle. Two units need two charts, or
`facet`; never one chart with two scales.

```chart
{
  "type": "waterfall", "title": "Where the saving came from", "unit": "k$",
  "x": "step", "y": "change", "totals": ["Before", "After"],
  "data": [{"step": "Before", "change": 29}, {"step": "Compute", "change": -11.5}, {"step": "Storage", "change": -1.4}, {"step": "Cache", "change": 2.1}, {"step": "After", "change": 18.2}]
}
```

## Drawing a system

Write a `diagram` block, not a Mermaid flowchart. Mermaid decides its own width, so a large flowchart
is shrunk until nobody can read it. A `diagram` takes another row instead, and its text stays the size
it is.

```diagram
{
  "title": "How an order travels",
  "groups": [{"id": "edge", "label": "Edge"}, {"id": "core", "label": "Order platform"}, {"id": "data", "label": "Data"}],
  "nodes": [
    {"id": "web", "label": "Web shop", "kind": "browser", "group": "edge"},
    {"id": "gw", "label": "API gateway", "detail": "rate limits, auth", "kind": "service", "group": "edge"},
    {"id": "orders", "label": "Orders", "detail": "owns the order", "kind": "service", "group": "core", "highlight": true},
    {"id": "pay", "label": "Payments", "kind": "external", "group": "core"},
    {"id": "db", "label": "Orders DB", "detail": "Postgres", "kind": "database", "group": "data"},
    {"id": "bus", "label": "Order events", "detail": "Kafka", "kind": "queue", "group": "data"}
  ],
  "links": [
    ["web", "gw", "HTTPS"],
    ["gw", "orders", "places"],
    ["orders", "pay", "charges"],
    ["orders", "db", "writes"],
    {"from": "orders", "to": "bus", "label": "publishes", "dashed": true}
  ]
}
```

- Read the code first. Names are the ones in the code, and every link is one you have seen: a call, a
  query, a message. When the workspace has a map, `map_relationships` and `map_path` show them.
- `detail` is what tells a part from its neighbours: what it owns, what it runs on. Not a description.
- Label a link with what goes across it. `dashed` is for what nobody waits for. Number the `step`s when
  the order is the point.
- One question for each drawing. "What are the parts" and "what happens when a payment fails" are two.
- Past about 25 parts, draw the groups, then one group at a time.

## Mermaid, where it is better

`sequenceDiagram` for who says what to whom in what order, `stateDiagram-v2` for what a thing can be,
`erDiagram` for tables, `gantt` and `timeline` for dates, `gitGraph`, `mindmap`. `diagram_check` lists
the rest. Put double quotes around labels with punctuation, and leave colours to the renderer.

## Look at it

`diagram_check` draws it at the chat's width and gives you the picture with `findings`. Fix what they
say, then look for what no check can tell you: cover the title, and see whether the picture still says
the sentence. If the eye goes somewhere else first, that is what to change.

A good picture usually takes two or three rounds. Things worth trying: fewer series, sorted bars, a
note on the point that matters, a title that says the finding instead of the subject.

## Where it goes

- **In the reply:** the fenced block. Say in a sentence what it shows; do not list its numbers again.
- **In the reply, to keep or use again:** `ui_show` with `type: "chart"` or `"diagram"`. It is kept in
  the project's library.
- **As a file:** `ui_preview_export` writes `.svg`, `.png` or `.jpg`; `theme` is the page it goes on.
- **On a slide:** the same block in a `*.deck.md` file. The `presentations` skill has the rest.
- **On GitHub:** only Mermaid is drawn there. Export the others and link the picture.

For something interactive, or a form none of these has, write an `html` or `script` preview. For 3D,
movement or sound there is the `scenes-and-sound` skill.
