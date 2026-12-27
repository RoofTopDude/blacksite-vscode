# Visuals and presentations: implementation plan

Status: phases 1 to 7 built, 2026-12-26, except for two items listed under [Left out](#left-out). Built on `feat/visuals-and-decks`, which combines the uncommitted
provider work (2.3.0-local.3) with the uncommitted look, camera and Map work.

## Goal

Whichever model the user picks, the agent can make charts, diagrams and 3D clips worth showing to
other people, see and correct what it made, and put them together as a full presentation.

## What was wrong

| Found | Evidence |
|---|---|
| The agent never sees its own charts and diagrams. | `diagram_check` parses; it does not draw. `ui_preview_render` refuses `chart` and `diagram`. |
| A chart can mislead or be refused without a word. | Dates are spaced evenly whatever the gap; 90 daily points are refused; `target`, `annotations` and `yScale` are ignored and reported as fine. |
| A busy diagram is unreadable and nobody says so. | A 30-box architecture is 1871 px wide in a 420 px panel; the check returned ok with no advice. |
| Finished work cannot be shown in a reply. | Live previews exist on question cards, plans and the Library page only. |
| A finished video cannot be cut, and a long one cannot be opened. | `ui_preview_export` refuses video files; a 12.6 MB render is over the size limit. |
| The agent sometimes sees the wrong frame of a video. | 2 of 15 runs: `seeked` fires before the picture is ready. |
| There are no presentations. | A prototype deck worked on `blacksite/stage`; nothing in the product knows what a slide is. |

## Decisions

1. **A presentation is a Markdown file** (`*.deck.md`). Every model writes Markdown well, the user can
   read and edit it, and git can diff it. Slides are structured, so PowerPoint gets real text, tables
   and charts. A free-form HTML slide exists for showpieces and becomes a picture in PowerPoint.
2. **One drawing, many outputs.** The deck is a page on the existing `stage`, so the sandbox, the
   contact sheet, the exports, the question cards and the library all work on it unchanged.
3. **Findings are words as well as pictures.** Models without vision, and routes where a tool result
   cannot carry an image, get the same facts as text.
4. **Never two value axes.** Two measures of different scale become two charts (`facet`).
5. **No outside services.** Mediabunny (MPL-2.0) and PptxGenJS (MIT) are bundled and run locally.
6. **Clips are re-encoded.** Copying the stream left 1.4 s of hidden footage at the start of a clip.

## Phases

### 1. See and measure

- `preview-runtime/measure.ts`: text off the
  canvas, too small, low contrast, overlapping, or cut off. Used for page previews, charts, diagrams
  and slides.
- `ui_preview_render` accepts `chart` and `diagram`. `diagram_check` draws as well when a browser is
  available: size at the chat's width, smallest text, findings, and the picture.
- Video frames come from the decoder, not from a `<video>` element that has only said `seeked`.
- Video files of any size are read through a page the host serves on the loopback address.

*Done when:* the 30-box diagram comes back with "text is N px at the width of the chat", and 15 of 15
runs show the asked-for video frame.

### 2. Charts

- Dates and numbers along x are placed where they belong; the 60 limit applies to categories only.
- `yScale: "log"`, `lines` (targets), `notes` (annotations), `bands`, `highlight`, `lineSeries` (line over
  bars on the same scale), `facet` (small multiples), units on axes.
- A field that is not understood comes back as a warning that names the nearest one.
- `file`: rows from a workspace CSV or JSON wherever the host builds the picture.

*Done when:* the three probe charts that misled or failed are right, and looked at in both themes.

### 3. Clips

- `video_clip`: one range, or several cut to separate files or joined into one; size, frame rate, mute;
  `.mp4` or `.webm`; also a still or a sheet of moments for finding the range.
- `ui_preview_export` saves one named `shot` or a `from`/`to` range of a scene.
- `encode.ts` moves from the deprecated muxers to Mediabunny.

*Done when:* a cut at 21.4 s of a 30 s, 12.6 MB render starts on the 21.40 frame, with sound.

### 4. Show work in the reply

- `ui_show` keeps an item in the library and puts it in the reply, live, with a full-size view. The
  message holds only its name, so it survives a reload and costs no context.

### 5. Presentations

- `src/shared/deck.ts` reads the file; `src/shared/deck-html.ts` lays slides out;
  `preview-runtime/deck.ts` plays them; `src/deck/` prepares media and writes `.pptx`, `.pdf`, `.html`.
- Slides: title, statement, bullets, two columns, stats, table, quote, chart, diagram, picture, video,
  free-form HTML. Speaker notes. Theme colours, fonts and logo from the file.
- Videos: a file or a library scene, whole or `from`/`to`. A scene is rendered to video on the spot.
- Viewer panel: arrow keys, notes, overview, full screen, open in a browser.
- `.pptx` has native text, bullets, tables, charts, notes and playable video.

*Done when:* a ten-slide deck with a clip from a 3D render plays in the panel, exports to all formats,
and the PowerPoint file opens without a repair prompt.

### 6. Diagrams beyond Mermaid

- A `diagram` JSON fence for architecture drawings: groups, kinds with icons, labelled links, numbered
  steps. Laid out for the width it is given, so its text stays readable.
- `from: "map"` builds the starting point from the Codebase Map.

### 7. Guidance

- A `visuals` skill and a `presentations` skill whose examples run in a test; tool descriptions; the
  system prompt; a short drawing note for the Antigravity route; user guide, README, ARCHITECTURE,
  CHANGELOG.

### 8. Verify and install

- Unit and browser tests per phase, the full suites, the packaged-file check, a real VS Code smoke run,
  then the VSIX installed locally. Nothing is committed until the user has tried it.

## Left out

- **`from: "map"`.** A diagram is not filled in from the Codebase Map by itself. The `visuals` skill sends
  the agent to `map_relationships` and `map_path` for the facts, which it then chooses from. A drawing
  of everything the Map knows is the unreadable diagram this set out to replace.
- **`diagram` blocks as saved, patched files.** `diagram_save` and `diagram_edit` still take Mermaid only.

## Not verified

- PowerPoint itself. The file passes a schema check and opens in LibreOffice; nobody has opened it in
  PowerPoint yet.
- A live model writing a deck. The skills' examples run in tests, with no model behind them.

## Risks

| Risk | Answer |
|---|---|
| VS Code plays little: found in VS Code 1.151 to be H.264 in `.mp4` only, with uncompressed sound. | Clips are made that way for Blacksite, and with AAC for PowerPoint and web pages (`src/video/playable.ts`). |
| A deck with videos is large. | Clips are cut to their range and to slide size, cached under the extension's storage, and a deck has its own size limit with a plain message. |
| PowerPoint is not on the build machine. | The file is checked structurally in tests; the user opens it once. |
| More tools cost context on every request. | `video_clip` and `ui_show` load with the UI family, not up front. |
