import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { describeChoice, fillFromLibrary, kindOfPreview, Library, LIBRARY_DIR, summarizeLibrary, type LibraryChoice, type OfferedPreview } from "../../src/library/library.js";
import type { QCardPreview } from "../../src/shared/questions.js";

let root: string;
let library: Library;
const write = (file: string, contents: string): void => {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), contents);
};
const HTML: QCardPreview = { type: "html", content: "<b>Split</b>", width: 900 };
const record = (offered: Omit<OfferedPreview, "choice">, choice: LibraryChoice): string | undefined => library.recordChoices([{ ...offered, choice }])[0];
const PICTURE = `data:image/jpeg;base64,${Buffer.from("picture").toString("base64")}`;

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "library-")));
  library = new Library(root);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("keeping something", () => {
  it("writes its source, picture and description as plain files, and gives the same preview back", () => {
    const saved = library.save({ name: "Split view!", title: "Split view", about: "Two panes.", tags: ["layout"], preview: HTML, picture: PICTURE });
    expect(saved).toMatchObject({ ok: true, created: true, item: { name: "split-view", kind: "interface", path: `${LIBRARY_DIR}/split-view`, source: `${LIBRARY_DIR}/split-view/source.html`, picture: `${LIBRARY_DIR}/split-view/picture.jpg` } });
    expect(fs.readFileSync(path.join(root, LIBRARY_DIR, "split-view", "source.html"), "utf8")).toBe("<b>Split</b>\n");
    const again: QCardPreview = { library: "split-view", height: 300 };
    expect(fillFromLibrary(root, again)).toBeNull();
    expect(again).toMatchObject({ type: "html", content: "<b>Split</b>\n", width: 900, height: 300 });
  });

  it("does not replace an item unless told to, and keeps what was decided when it does", () => {
    record({ preview: HTML, title: "Split view" }, { question: "Which?", outcome: "chosen", at: "2026-12-24T10:00:00.000Z" });
    expect(library.save({ name: "split-view", preview: { type: "html", content: "<i>New</i>" } })).toMatchObject({ ok: false, error: expect.stringContaining("replace: true") });
    expect(library.save({ name: "split-view", preview: { type: "html", content: "<i>New</i>" }, replace: true })).toMatchObject({ ok: true, created: false, item: { title: "Split view", choices: [{ question: "Which?" }] } });
    expect(library.preview("split-view")).toMatchObject({ preview: { content: "<i>New</i>\n" } });
  });

  it("changes only the words when there is no preview", () => {
    library.save({ name: "hero", preview: HTML });
    expect(library.save({ name: "hero", about: "For the front page.", tags: ["home"] })).toMatchObject({ ok: true, created: false, item: { about: "For the front page.", tags: ["home"], source: expect.any(String) } });
    expect(library.save({ name: "nobody", about: "x" })).toMatchObject({ ok: false, error: expect.stringContaining("nothing called") });
  });

  it("points at project files, and brings in the ones that would be thrown away", () => {
    write("assets/crate.glb", "crate");
    write(".blacksite/scratch/lamp.glb", "lamp");
    const saved = library.save({ name: "props", preview: { type: "model", content: "Crate: assets/crate.glb\n- Lamp: .blacksite/scratch/lamp.glb" } });
    expect(saved).toMatchObject({ ok: true, item: { kind: "model", files: [{ name: "Crate", path: "assets/crate.glb" }, { name: "Lamp", path: `${LIBRARY_DIR}/props/lamp.glb` }] } });
    fs.rmSync(path.join(root, ".blacksite/scratch"), { recursive: true });
    expect(library.preview("props")).toMatchObject({ preview: { type: "model", content: `Crate: assets/crate.glb\nLamp: ${LIBRARY_DIR}/props/lamp.glb` } });

    fs.rmSync(path.join(root, "assets"), { recursive: true });
    expect(library.read("props")?.missing).toEqual(["assets/crate.glb"]);
    expect(library.preview("props")).toMatchObject({ error: expect.stringContaining("no longer in the project") });
  });

  it("refuses what it cannot keep, and leaves nothing half made behind", () => {
    expect(library.save({ name: "gone", preview: { type: "audio", content: "sfx/none.wav" } })).toMatchObject({ ok: false, error: expect.stringContaining("does not exist") });
    expect(library.save({ name: "out", preview: { type: "image", content: "../secret.png" } })).toMatchObject({ ok: false, error: expect.stringContaining("outside the workspace") });
    expect(library.save({ name: "flow", preview: { type: "diagram", content: "graph LR\nA-->B" } })).toMatchObject({ ok: false, error: expect.stringContaining("diagram_save") });
    expect(library.save({ name: "???", preview: HTML })).toMatchObject({ ok: false, error: expect.stringContaining("`name`") });
    expect(library.list()).toEqual([]);
    expect(new Library("").save({ name: "x", preview: HTML })).toMatchObject({ ok: false });
  });

  it("works out what a script is from what it uses", () => {
    const script = (content: string): string => kindOfPreview({ type: "script", content });
    expect(script(`import { sound } from "blacksite/stage"; sound({});`)).toBe("sound");
    expect(script(`import * as THREE from "three"; import { stage } from "blacksite/stage"; stage({ draw() {} });`)).toBe("scene");
    expect(script(`import { showModels } from "blacksite/models";`)).toBe("scene");
    expect(script("export default () => <b>Hi</b>")).toBe("interface");
    expect(kindOfPreview({ type: "colors", content: "#fff" })).toBe("palette");
  });
});

describe("what the user decided", () => {
  const choose = (title: string, content: string, outcome: "chosen" | "passed", question = "Where should filters live?") =>
    record({ preview: { type: "html", content }, title, element: "search.filters" }, { question, outcome, at: "2026-12-24T10:00:00.000Z" });

  it("keeps every option with its outcome, and adds to the history when one is shown again", () => {
    expect(choose("Sidebar", "<b>1</b>", "chosen")).toBe("search-filters-sidebar");
    choose("Popover", "<b>2</b>", "passed");
    expect(choose("Sidebar again", "<b>1</b>", "passed", "Still?")).toBe("search-filters-sidebar");
    expect(library.list()).toHaveLength(2);
    expect(library.read("search-filters-sidebar")!.choices.map(describeChoice)).toEqual([
      "Not chosen for \"Still?\" on 2026-12-24", "Chosen for \"Where should filters live?\" on 2026-12-24",
    ]);
    expect(record({ preview: { library: "search-filters-popover" }, title: "Popover" }, { question: "And now?", outcome: "chosen", at: "2026-12-25T00:00:00Z" })).toBe("search-filters-popover");
    expect(library.find({ chosen: true }).items.map(({ name }) => name)).toEqual(["search-filters-popover"]);
  });

  it("lists a card's options as the card did, however quickly they were written", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T10:00:00Z") });
    try {
      library.recordChoices(["Tabs", "Cards", "Rail", "Accordion"].map((title) => ({
        preview: { type: "html", content: title }, title, choice: { question: "Which?", outcome: "passed", at: "2026-12-24T10:00:00.000Z" },
      })));
      expect(library.list().map(({ title }) => title)).toEqual(["Tabs", "Cards", "Rail", "Accordion"]);
    } finally { vi.useRealTimers(); }
  });

  it("gives a new version its own name instead of writing over the old one", () => {
    choose("Sidebar", "<b>1</b>", "passed");
    expect(choose("Sidebar", "<b>2</b>", "chosen")).toBe("search-filters-sidebar-2");
  });

  it("lets go of old options nobody picked, and never of one somebody did or named", () => {
    choose("Winner", "w", "chosen");
    choose("Named", "n", "passed");
    library.save({ name: "search-filters-named", about: "Keep this one." });
    const at = "2026-12-24T10:00:00.000Z";
    for (let i = 0; i < 64; i += 8) {
      library.recordChoices(Array.from({ length: 8 }, (_, n) => ({ preview: { type: "html", content: `<b>${i + n}</b>` }, title: `Option ${i + n}`, element: "search.filters", choice: { question: "Which?", outcome: "passed", at } })));
    }
    const names = library.list().map(({ name }) => name);
    expect(names).toHaveLength(62);
    expect(names).toContain("search-filters-winner");
    expect(names).toContain("search-filters-named");
    expect(names).toContain("search-filters-option-63");
    expect(names).not.toContain("search-filters-option-7");
  });
});

describe("finding and using it", () => {
  beforeEach(() => {
    write(`${LIBRARY_DIR}/rig.ts`, "/** A camera that orbits. Longer notes. */\nexport const orbit = 1;\nfunction hidden() {}\nexport { hidden as shown };\n");
    write("sfx/door.wav", "door");
    library.save({ name: "door", title: "Heavy door", about: "Iron on stone.", preview: { type: "audio", content: "sfx/door.wav" } });
    library.save({ name: "hero", title: "Hero", tags: ["home"], preview: { type: "script", content: "export const Hero = () => null;" } });
  });

  it("lists a lone module as a kit, described by its first comment", () => {
    expect(library.read("rig")).toMatchObject({ kind: "kit", about: "A camera that orbits.", exports: ["orbit", "shown"], path: `${LIBRARY_DIR}/rig.ts` });
    expect(library.preview("rig")).toMatchObject({ error: expect.stringContaining("module to import") });
  });

  it("searches names before descriptions, and by kind", () => {
    expect(library.find({ query: "iron door" }).items.map(({ name }) => name)).toEqual(["door"]);
    expect(library.find({ kind: "kit" })).toMatchObject({ total: 1, items: [{ name: "rig" }] });
    expect(library.find({ query: "nothing like it" }).items).toEqual([]);
  });

  it("resolves an import to the module, the one file, or the file asked for", () => {
    const at = (file: string) => ({ file: path.join(root, file) });
    expect(library.resolve("rig")).toEqual(at(`${LIBRARY_DIR}/rig.ts`));
    expect(library.resolve("door")).toEqual(at("sfx/door.wav"));
    expect(library.resolve("hero")).toEqual(at(`${LIBRARY_DIR}/hero/source.tsx`));
    expect(library.resolve("hero/item.json")).toEqual(at(`${LIBRARY_DIR}/hero/item.json`));
    expect(library.resolve("../../sfx/door.wav")).toBeUndefined();
    expect(library.resolve("missing")).toBeUndefined();
  });

  it("removes an item's own folder and nothing it pointed at", () => {
    expect(library.remove("door")).toBe(true);
    expect(library.remove("rig")).toBe(true);
    expect(library.remove("..")).toBe(false);
    expect(fs.existsSync(path.join(root, "sfx/door.wav"))).toBe(true);
    expect(library.list().map(({ name }) => name)).toEqual(["hero"]);
  });

  it("tells the agent what there is in a few lines, and nothing when there is nothing", () => {
    record({ preview: HTML, title: "Split view" }, { question: "Which layout?", outcome: "chosen", at: "2026-12-24T10:00:00Z", note: "but tighter" });
    expect(summarizeLibrary(root)).toBe([
      "- library/rig { orbit, shown }: A camera that orbits.",
      "- split-view [interface] \"Split view\". Chosen for \"Which layout?\" on 2026-12-24: but tighter",
      "- Also: 1 interface, 1 sound. library_find lists them.",
    ].join("\n"));
    expect(summarizeLibrary(path.join(root, "sfx"))).toBe("");
  });

  it("says the same thing whichever of two items was touched last", () => {
    const before = summarizeLibrary(root);
    library.save({ name: "door", about: "Iron on stone." });
    expect(summarizeLibrary(root)).toBe(before);
    library.save({ name: "hero", tags: ["home"] });
    expect(summarizeLibrary(root)).toBe(before);
  });

  it("survives an item file somebody broke", () => {
    write(`${LIBRARY_DIR}/hero/item.json`, "{ nope");
    write(`${LIBRARY_DIR}/odd/item.json`, JSON.stringify({ title: 4, kind: "poem", choices: "none", files: [{}] }));
    expect(library.list().map(({ name }) => name).sort()).toEqual(["door", "odd", "rig"]);
    expect(library.read("odd")).toMatchObject({ title: "odd", kind: "interface", choices: [], files: [] });
  });
});
