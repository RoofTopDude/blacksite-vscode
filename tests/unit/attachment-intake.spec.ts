import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AttachmentIntake, scoreMatch, type AttachmentHost } from "../../src/chat/attachment-intake.js";
import { ReferenceStore } from "../../src/reference-store.js";

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "bls-attach-")); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); vi.restoreAllMocks(); });

function setup(options: { note?: string; vision?: boolean; takes?: string[] } = {}) {
  const posts: Any[] = [];
  let note = options.note ?? "";
  const session: Any = { sessionId: "s1", supportsVision: options.vision ?? true, takes: (kind: string, type: string) => !!options.takes?.includes(kind) && type !== "audio/flac" };
  const host = {
    workspaceRoot: root,
    secrets: { getApiKey: async () => undefined, getBedrockConfig: async () => undefined },
    referenceStore: new ReferenceStore(root),
    database: undefined,
    settings: () => ({ provider: "anthropic", providerSettings: {} }),
    ensureSession: async () => session,
    conversationId: () => "s1",
    post: (message: Any) => { posts.push(message); },
    visionFallback: () => undefined,
    embeddings: () => { throw new Error("no key, so nothing may be embedded"); },
    takeRewindNote: () => { const taken = note; note = ""; return taken; },
  } as unknown as AttachmentHost;
  return { intake: new AttachmentIntake(host), posts, session };
}

const text = (value: string): string => Buffer.from(value).toString("base64");

describe("attachments", () => {
  it("tells the model where a pasted file was saved, and says so when only files were sent", async () => {
    const { intake, posts, session } = setup();
    await intake.paste("notes.txt", "text/plain", text("hello"));
    const [added] = posts.find((post) => post.type === "attachments_added").attachments;
    const message = await intake.compose(session, "", undefined, [], [added.id]);
    expect(message.fullContent).toContain("Please look at the attached file: notes.txt");
    const saved = /- notes\.txt: ([^\]\s]+)/.exec(message.fullContent)?.[1];
    expect(saved && fs.readFileSync(path.resolve(root, saved), "utf8")).toBe("hello");
  });

  it("keeps the good files of a batch when one is empty", async () => {
    const { intake, posts } = setup();
    await intake.pasteAll([{ name: "a.txt", mimeType: "text/plain", base64: text("a") }, { name: "b.txt", mimeType: "text/plain", base64: "" }]);
    expect(posts.find((post) => post.type === "attachments_added").attachments).toHaveLength(1);
    expect(posts.find((post) => post.type === "attach_error").message).toContain("b.txt");
  });

  it("forgets a file taken out of the composer", async () => {
    const { intake, posts, session } = setup();
    await intake.paste("notes.txt", "text/plain", text("hello"));
    const [added] = posts[0].attachments;
    intake.remove(added.id);
    expect((await intake.compose(session, "hi", undefined, [], [added.id])).attachmentNames).toEqual([]);
  });

  it("carries mentions, the selection and a rewind note once", async () => {
    fs.writeFileSync(path.join(root, "a.ts"), "export const a = 1;");
    const { intake, session } = setup({ note: "[Files were rewound]" });
    const first = await intake.compose(session, "why?", { text: "a()", label: "a.ts:1" }, ["a.ts", "a.ts", "gone.ts"], []);
    expect(first.fullContent.match(/export const a = 1;/g)).toHaveLength(1);
    expect(first.fullContent).toContain("`gone.ts`: (could not be read)");
    expect(first.fullContent).toContain("Context (a.ts:1):");
    expect(first.fullContent.endsWith("[Files were rewound]")).toBe(true);
    expect((await intake.compose(session, "again", undefined, [], [])).fullContent).toBe("again");
  });

  it("counts pictures a model without vision will not see", async () => {
    const { intake, posts, session } = setup({ vision: false });
    await intake.paste("shot.png", "image/png", text("not really a png"));
    const message = await intake.compose(session, "look", undefined, [], [posts[0].attachments[0].id]);
    expect(message).toMatchObject({ withheld: 1, media: [] });
    expect(message.fullContent).toContain("no vision support");
  });
});

describe("sounds and videos", () => {
  const attach = async (options: Parameters<typeof setup>[0], ...files: Array<[string, string]>) => {
    const { intake, posts, session } = setup(options);
    await intake.pasteAll(files.map(([name, mimeType]) => ({ name, mimeType, base64: text(`bytes of ${name}`) })));
    const added = posts.find((post) => post.type === "attachments_added").attachments;
    return { added, message: await intake.compose(session, "which fits?", undefined, [], added.map((file: Any) => file.id)) };
  };

  it("sends as many as were attached to a model that takes them, each by name", async () => {
    const { added, message } = await attach({ takes: ["audio", "video"] }, ["door.wav", "audio/wav"], ["rain.mp3", "audio/mpeg"], ["walk.mp4", "video/mp4"]);
    expect(message.media.map((block: Any) => [block.type, block.name, block.source.media_type])).toEqual([
      ["audio", "door.wav", "audio/wav"], ["audio", "rain.mp3", "audio/mpeg"], ["video", "walk.mp4", "video/mp4"],
    ]);
    expect(message.fullContent).toContain("[Attached audio: door.wav — included below]");
    expect(message.fullContent).not.toContain("transcri");
    expect(added.map((file: Any) => file.handling)).toEqual(["Played to the active model when sent", "Played to the active model when sent", "Shown to the active model when sent"]);
  });

  it("tells a model that cannot take them how to look at them instead", async () => {
    const { message } = await attach({}, ["door.wav", "audio/wav"], ["walk.mp4", "video/mp4"]);
    expect(message.media).toEqual([]);
    expect(message.fullContent).toMatch(/door\.wav — not included as sound\. ui_preview_render with \{ "type": "audio", "content": "\.blacksite\/[^"]+door\.wav" \}/);
    expect(message.fullContent).toMatch(/walk\.mp4 — not included as video\. ui_preview_render with \{ "type": "video"/);
    expect(message.fullContent).toContain("no OpenAI API key is configured");
  });

  it("does the same for one clip whose format the provider does not take", async () => {
    const { message } = await attach({ takes: ["audio"] }, ["a.flac", "audio/flac"], ["b.wav", "audio/wav"]);
    expect(message.media.map((block: Any) => block.name)).toEqual(["b.wav"]);
    expect(message.fullContent).toContain("a.flac — not included as sound");
  });
});

describe("file search ranking", () => {
  it("puts a name match ahead of a folder match ahead of scattered letters", () => {
    const ranked = ["src/chat/view.ts", "src/other/chat.ts", "c/h/a/t.ts", "docs/readme.md"]
      .map((file) => [file, scoreMatch(file, "chat")] as const).sort((a, b) => b[1] - a[1]).map(([file]) => file);
    expect(ranked.slice(0, 2)).toEqual(["src/other/chat.ts", "src/chat/view.ts"]);
    expect(scoreMatch("docs/readme.md", "chat")).toBe(0);
  });
});
