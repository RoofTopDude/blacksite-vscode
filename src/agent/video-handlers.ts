/* Cutting parts out of videos: a few seconds of a long render for a slide, every scene of a recording
 * as a file of its own, several parts joined into one. */
import * as fs from "node:fs";
import * as path from "node:path";
import { isPhysicallyWithinWorkspace } from "@blacksite/local-runtime";
import { Library } from "../library/library.js";
import { readAssets } from "../shared/questions.js";
import { clipVideo, CLIP_FORMATS, clipFormat, EACH_PART, MAX_PARTS, type ClipPartRequest, type ClipTime } from "../video/clip-video.js";
import { VIDEO_TYPES } from "../video/video-files.js";
import type { AgentEvent } from "./contracts.js";
import { browserFor, fail, mayWrite, NO_BROWSER, number, record, target, text } from "./handler-parts.js";
import type { Payload, ToolCall, ToolHost } from "./tool-host.js";

const time = (value: unknown): ClipTime | undefined => (typeof value === "number" ? value : text(value));

/** The video a call names: a file of the project, or one in its library. */
function findVideo(workspaceRoot: string, named: string): { file: string } | { error: string } {
  const library = /^library\/(.+)$/.exec(named)?.[1];
  let file = named;
  if (library) {
    const kept = new Library(workspaceRoot).preview(library);
    if ("error" in kept) return kept;
    if (kept.item.kind !== "video") return { error: `"${library}" in the library is a ${kept.item.kind}, not a video file. ${kept.item.kind === "scene" ? `Draw just the part you want from its source, which is sharper than cutting a file: ui_preview_export with \`library\`: "${library}", \`from\` and \`to\`.` : ""}`.trim() };
    file = kept.item.files[0]!.path;
  }
  const full = path.resolve(workspaceRoot, readAssets(file)[0]?.path ?? file);
  if (!isPhysicallyWithinWorkspace(workspaceRoot, full)) return { error: `"${named}" is outside the workspace.` };
  if (!fs.existsSync(full)) return { error: `"${named}" does not exist in the workspace.` };
  if (!VIDEO_TYPES[path.extname(full).toLowerCase()]) return { error: `"${named}" is not a video this can read (${Object.keys(VIDEO_TYPES).join(", ")}).` };
  return { file: full };
}

export async function* videoClip(host: ToolHost, call: ToolCall): AsyncGenerator<AgentEvent, unknown> {
  const { payload } = call;
  const root = host.opts.workspaceRoot;
  if (!root) return fail("Cutting a video needs an open workspace folder.");
  const runner = browserFor(host);
  if (!runner) return fail(NO_BROWSER);
  const output = target(root, payload["path"]);
  if ("error" in output) return fail(output.error);
  if (!clipFormat(output.file)) return fail(`Give \`path\` one of these endings: ${CLIP_FORMATS.map((format) => `.${format}`).join(", ")}.`);

  const segments = Array.isArray(payload["segments"]) ? payload["segments"].map(record) : [];
  if (segments.length > MAX_PARTS) return fail(`One call cuts at most ${MAX_PARTS} parts.`);
  const each = path.basename(output.file).includes(EACH_PART);
  const parts: ClipPartRequest[] = [];
  for (const [index, segment] of (segments.length ? segments : [payload]).entries()) {
    const named = text(segment["video"]) ?? text(payload["video"]);
    if (!named) return fail("Say which `video` to cut: its path, or \"library/<name>\".");
    const found = findVideo(root, named);
    if ("error" in found) return fail(found.error);
    const [from, to] = [time(segment["from"]), time(segment["to"])];
    parts.push({ file: found.file, ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }), ...(segments.length ? { name: text(segment["name"]) ?? `part-${index + 1}` } : {}) });
  }

  const what = each ? `${parts.length} clips` : parts.length > 1 ? `${parts.length} parts joined` : "a clip";
  const refused = yield* mayWrite(host, call, output.relative, `Save ${output.relative} with ${what} cut from ${[...new Set(parts.map((part) => path.basename(part.file)))].slice(0, 3).join(", ")}`);
  if (refused) return refused;
  const result = await clipVideo(runner, {
    output: output.file, parts, mute: payload["mute"] === true,
    ...(number(payload["width"]) ? { width: number(payload["width"]) } : {}), ...(number(payload["height"]) ? { height: number(payload["height"]) } : {}), ...(number(payload["fps"]) ? { fps: number(payload["fps"]) } : {}),
  }, {
    signal: host.signal,
    onProgress: (done, total) => { if (total > 1) host.opts.onToolOutput?.({ toolCallId: call.tc.id, toolName: call.tc.name, stream: "stdout", text: `Cut ${done} of ${total}\n` }); },
  });
  if (!result.ok) return result;
  const { files, source, dataUrl, ...made } = result;
  const saved: Payload[] = files.map(({ file, ...rest }) => ({ path: path.relative(root, file).split(path.sep).join("/"), ...rest }));
  return { ...made, ...(saved.length === 1 ? { path: saved[0]!["path"] } : {}), files: saved, source, ...(dataUrl ? { dataUrl, picture: "The first and last picture of each clip." } : {}) };
}
