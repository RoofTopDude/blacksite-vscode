import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chooseSlides } from "../../src/deck/outputs.js";
import { loadDeck, readDeckSource } from "../../src/deck/prepare.js";
import { parseDeck, plain, type Deck, type Slide, type VideoBlock } from "../../src/shared/deck.js";
import { deckTheme, slideHtml, type ReadySlide } from "../../src/shared/deck-html.js";
import { placeSlide, slideAdvice, SLIDE_HEIGHT, SLIDE_WIDTH, type Box, type TextPlace } from "../../src/shared/deck-layout.js";
import { contrast } from "../../src/shared/diagram-theme.js";

/* A presentation as text: what is read from it, how its slides are laid out, and what is said about
   what cannot be read. */

const read = (source: string): { deck: Deck; warnings: string[] } => {
  const parsed = parseDeck(source);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed;
};
const one = (source: string): Slide => read(source).deck.slides[0]!;
const blocks = (slide: Slide) => slide.columns.flatMap((column) => column.blocks);
const layouts = (source: string): string[] => { const { deck } = read(source); return deck.slides.map((slide, index) => placeSlide(slide, index, deck).layout); };
const places = (source: string, index = 0) => { const { deck } = read(source); return placeSlide(deck.slides[index]!, index, deck).places; };
const apart = (a: Box, b: Box): boolean => a.x + a.w <= b.x + 1 || b.x + b.w <= a.x + 1 || a.y + a.h <= b.y + 1 || b.y + b.h <= a.y + 1;

describe("reading a deck", () => {
  it("takes the look from the top of the file and slides from between the rules", () => {
    const { deck, warnings } = read("---\ntitle: Search review\nauthor: Platform\ndate: March 2026\naccent: 07c\ntheme: dark\nnumbers: no\n---\n\n# Search review\n\n---\n\n## Why\n\n- one\n");
    expect(warnings).toEqual([]);
    expect(deck).toMatchObject({ title: "Search review", author: "Platform · March 2026", accent: "#0077cc", theme: "dark", numbers: false });
    expect(deck.slides.map(({ name, opening, line }) => [name, opening, line])).toEqual([["Search review", true, 9], ["Why", false, 13]]);
  });

  it("keeps notes out of the slide, however they are written", () => {
    expect(one("## A\n\nText\n\nNotes: Say this.\n\nAnd this.")).toMatchObject({ notes: "Say this.\n\nAnd this." });
    expect(one("## A\n\n<!-- notes: Say this. -->\n\nText").notes).toBe("Say this.");
    expect(blocks(one("## A\n\nText\n\nNotes: Say this."))).toHaveLength(1);
  });

  it("does not split on a rule or a heading inside a fence", () => {
    const { deck } = read("## Code\n\n```yaml\n---\n# comment\na: 1\n```\n\n---\n\n## Next");
    expect(deck.slides).toHaveLength(2);
    expect(blocks(deck.slides[0]!)).toMatchObject([{ kind: "code", language: "yaml", text: "---\n# comment\na: 1" }]);
  });

  it("starts a slide at each heading when nobody wrote a rule, and says so", () => {
    const { deck, warnings } = read("# One\n\ntext\n\n## Two\n\ntext");
    expect(deck.slides.map(({ name }) => name)).toEqual(["One", "Two"]);
    expect(warnings.join(" ")).toContain("---");
  });

  it("reads clips by file, library name and range, with sound unless told otherwise", () => {
    const video = (body: string) => blocks(one(`## A\n\n\`\`\`video\n${body}\n\`\`\``))[0] as VideoBlock;
    expect(video("file: media/run.mp4\nfrom: 0:12\nto: 0:18.5")).toMatchObject({ file: "media/run.mp4", from: "0:12", to: "0:18.5", sound: true, loop: false });
    expect(video("library: flythrough\nshot: arrival\nsound: off\nloop: yes")).toMatchObject({ library: "flythrough", shot: "arrival", sound: false, loop: true });
    expect(video('{"file": "library/flythrough", "from": 3}')).toMatchObject({ library: "flythrough", from: "3" });
    expect(blocks(one("## A\n\n![The run](media/run.webm)"))).toMatchObject([{ kind: "video", file: "media/run.webm", alt: "The run" }]);
  });

  it("lines numbers in a table up on the right", () => {
    expect(blocks(one("## A\n\n| Service | p95 | Note |\n|---|---|---|\n| api | 120 ms | fine |\n| web | 80 ms | fine |"))).toMatchObject([{ kind: "table", align: ["left", "right", "left"] }]);
  });

  it("names the line of what it cannot read, and what a deck does not have", () => {
    const { warnings } = read("---\ntitle: T\ntransition: fade\naccent: bright\n---\n\n## A\n\n<!-- layout: hero -->\n\n```video\nloop: yes\n```");
    expect(warnings).toEqual([
      expect.stringContaining("Line 11"),
      expect.stringContaining('no layout called "hero"'),
      expect.stringContaining("`transition`"),
      expect.stringContaining("bright"),
    ]);
    expect(parseDeck("\n\n")).toMatchObject({ ok: false, error: expect.stringContaining("no slides") });
  });

  it("leaves names with underscores and escaped marks as they were", () => {
    expect(plain(one("## A\n\nUse max_file_size and \\*this\\*").columns[0]!.blocks.flatMap((block) => ("runs" in block ? block.runs : [])))).toBe("Use max_file_size and *this*");
  });
});

describe("laying out a slide", () => {
  const CHART = '```chart\n{"type":"bar","x":"a","y":"b","data":[{"a":"x","b":1}]}\n```';

  it("goes by what the slide holds, unless it says", () => {
    expect(layouts([
      "# Search review\n\nWhat changed", `## Faster\n\n- one\n- two\n\n${CHART}`, `## Chart\n\n${CHART}`, "## Points\n\n- one\n- two",
      "# Next steps", "We halved the wait.", "## Compare\n\n### Before\n\n- slow\n\n### After\n\n- fast", `<!-- layout: stack -->\n## Below\n\nwords\n\n${CHART}`,
    ].join("\n\n---\n\n"))).toEqual(["title", "split", "visual", "text", "section", "statement", "columns", "stack"]);
  });

  it.each([
    ["words beside a chart", `## Where the time goes now that the cache is on\n\n- Queries wait for the index\n- Ranking is cheap\n- The network is the rest\n\n${CHART}`],
    ["numbers over a chart", `## Four numbers\n\n\`\`\`stats\n99.95% | Uptime\n180 ms | p95\n12 | Incidents\n\`\`\`\n\n${CHART}`],
    ["three columns", "## Compare\n\n### Now\n\n- slow\n- costly\n\n### Next\n\n- faster\n\n### Later\n\n- fastest of them all by a wide margin"],
    ["a table", `## Table\n\n| a | b |\n|---|---|\n${"| words in here | 12 |\n".repeat(8)}`],
    ["a long list", `## List\n\n${"- A point that says something about the system and why\n".repeat(7)}`],
  ])("keeps %s on the slide, with nothing on anything else", (_what, source) => {
    const all = places(`---\nfooter: Internal\n---\n\n# First\n\n---\n\n${source}`, 1);
    for (const { box } of all) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.x + box.w).toBeLessThanOrEqual(SLIDE_WIDTH + 1);
      expect(box.y + box.h).toBeLessThanOrEqual(SLIDE_HEIGHT + 1);
    }
    const solid = all.filter((place) => place.kind !== "shape");
    solid.forEach((place, index) => { for (const other of solid.slice(index + 1)) expect(apart(place.box, other.box), `${JSON.stringify(place.box)} ${JSON.stringify(other.box)}`).toBe(true); });
  });

  it("makes the text smaller when there is more of it, and says when there is too much", () => {
    const size = (points: number): number => Math.max(...places(`# T\n\n---\n\n## List\n\n${"- A point that says something about the system and why it matters\n".repeat(points)}`, 1).filter((place): place is TextPlace => place.kind === "text").filter((place) => /body|text|list/.test(place.role)).map((place) => place.size));
    expect(size(3)).toBeGreaterThan(size(9));
    expect(slideAdvice(one(`## List\n\n${"- point\n".repeat(12)}`), 12).join(" ")).toContain("12 points");
    expect(slideAdvice(one("## Fine\n\n- point"), 2)).toEqual([]);
  });
});

describe("a slide as a page", () => {
  it("escapes what is written on it, and takes only names for fonts", () => {
    const { deck } = read("---\nfont: Inter\"; } body { display: none\n---\n\n## <img src=x onerror=alert(1)>\n\nA & B <script>x</script>");
    const theme = deckTheme(deck);
    const slide = deck.slides[0]!;
    const html = slideHtml({ name: slide.name, notes: "", placed: placeSlide(slide, 0, deck), theme, visuals: new Map(), seconds: 5 } as unknown as ReadySlide, undefined, false);
    expect(html).not.toMatch(/<img src=x|<script>/);
    expect(html).toContain("A &amp; B");
    expect(theme.font).not.toMatch(/[;{}]/);
  });

  it("writes on the accent and on a background of its own so that it can be read", () => {
    for (const accent of ["#ffe100", "#0b1f4d", "#e34948"]) expect(contrast(deckTheme({ theme: "light", accent }).onAccent, accent)).toBeGreaterThanOrEqual(4.5);
    for (const background of ["#fdf6e3", "#0b1f4d"]) {
      const { ink } = deckTheme({ theme: "light", background });
      expect(contrast(ink.text, background)).toBeGreaterThan(7);
      expect(contrast(ink.muted, background)).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("choosing slides", () => {
  const names = ["Search review", "Why", "Results", "Next steps"];
  it("takes numbers, ranges and words", () => {
    expect(chooseSlides(names, undefined)).toEqual([0, 1, 2, 3]);
    expect(chooseSlides(names, [2, "3-4", "slide 1", "results"])).toEqual([1, 2, 3, 0]);
    expect(chooseSlides(names, ["9"])).toMatchObject({ error: expect.stringContaining("4 Next steps") });
  });
});

describe("the files a deck uses", () => {
  let outside = "";
  let root = "";
  beforeAll(() => {
    outside = fs.mkdtempSync(path.join(os.tmpdir(), "blacksite-deck-"));
    root = path.join(outside, "project");
    fs.mkdirSync(path.join(root, "talks"), { recursive: true });
    fs.writeFileSync(path.join(outside, "secret.png"), "secret");
    fs.writeFileSync(path.join(root, "talks", "t.csv"), "k,v\na,1\nb,3\n");
    fs.writeFileSync(path.join(root, "talks", "a.deck.md"), '# A\n\n---\n\n## Chart\n\n```chart\n{"type":"bar","x":"k","y":"v","file":"t.csv"}\n```\n\n---\n\n## Gone\n\n![x](none.png)\n\n---\n\n## Out\n\n![x](../../secret.png)\n');
  });
  afterAll(() => fs.rmSync(outside, { recursive: true, force: true }));

  it("are found beside the deck, and what is missing is said for its slide", async () => {
    const source = readDeckSource(root, "talks/a.deck.md");
    if ("error" in source) throw new Error(source.error);
    const loaded = await loadDeck(source, { workspaceRoot: root });
    if (!loaded.ok) throw new Error(loaded.error);
    expect([...loaded.deck.slides[1]!.loaded.values()]).toMatchObject([{ kind: "svg" }]);
    const said = loaded.deck.findings.join("\n");
    expect(said).toMatch(/Slide 3 \(Gone\).*none\.png/);
    expect(said).toMatch(/Slide 4 \(Out\).*secret\.png/);
    expect([...loaded.deck.slides[3]!.loaded.values()]).toMatchObject([{ kind: "missing" }]);
  });

  it("are refused outside the workspace, and slides can be given as text", () => {
    expect(readDeckSource(root, "../x.deck.md")).toMatchObject({ error: expect.stringContaining("outside") });
    expect(readDeckSource(root, "talks/none.deck.md")).toMatchObject({ error: expect.stringContaining("does not exist") });
    expect(readDeckSource(root, "## A\n\ntext")).toEqual({ source: "## A\n\ntext" });
  });
});
