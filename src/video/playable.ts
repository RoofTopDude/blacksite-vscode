/* Which videos play where, and copies for where they do not.
 *
 * VS Code opens H.264 in .mp4 and no other video. It plays that silently unless the sound is not
 * compressed: it has no AAC and no Opus. A .webm fails with "could not open". Found by trying each
 * kind in VS Code 1.151, because its documentation says otherwise; Chrome plays all of them, so a
 * test in Chrome does not notice. Browsers and PowerPoint in turn are surest of AAC. */
import type { BrowserRunner } from "../chromium-runner.js";
import type { VideoFacts } from "../shared/preview-tools.js";
import { ClipCache, stampOf } from "./clip-cache.js";
import { clipVideo } from "./clip-video.js";
import { withVideos } from "./video-files.js";

/** Longer than this, a copy takes longer to make than anybody waits for a card. */
const LONGEST_COPY = 300;
const COPY_WIDTH = 1280;

export const playsInEditor = (file: string, { video, audio }: VideoFacts): boolean => /\.(?:mp4|m4v|mov)$/i.test(file) && video === "avc" && (!audio || audio.startsWith("pcm"));

/** The file, or a copy of it that VS Code can play with its sound. */
export async function forEditor(runner: BrowserRunner, workspaceRoot: string, file: string, signal?: AbortSignal): Promise<{ file: string } | { error: string }> {
  const facts = await withVideos(runner, [file], signal, (videos) => videos.facts(0));
  if (playsInEditor(file, facts)) return { file };
  if (facts.duration > LONGEST_COPY) return { error: `It is ${Math.round(facts.duration / 60)} minutes long. Cut the part to show with video_clip.` };
  return new ClipCache(workspaceRoot).file(["editor", ...stampOf(file)], ".mp4", async (output) => {
    const made = await clipVideo(runner, { output, rawSound: true, parts: [{ file }], width: Math.min(COPY_WIDTH, facts.width), fps: Math.min(30, facts.fps) }, { signal });
    return made.ok ? undefined : made.error;
  });
}

/** The file, or a copy with sound that any browser plays, and a tenth of its size. */
export async function forSharing(runner: BrowserRunner, workspaceRoot: string, file: string, signal?: AbortSignal): Promise<{ file: string } | { error: string }> {
  const facts = await withVideos(runner, [file], signal, (videos) => videos.facts(0));
  if (!facts.audio?.startsWith("pcm")) return { file };
  return new ClipCache(workspaceRoot).file(["shared", ...stampOf(file)], ".mp4", async (output) => {
    const made = await clipVideo(runner, { output, parts: [{ file }] }, { signal });
    return made.ok ? undefined : made.error;
  });
}
