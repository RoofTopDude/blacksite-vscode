/**
 * `blacksite/deck`: the slides of a presentation on a stage, one shot each.
 *
 * On a stage a deck can be stepped through on a card, looked at from outside and saved as a video,
 * by the same means as any scene. The slides themselves are in the page already, laid out by the
 * host (src/shared/deck-html.ts).
 */
// The stage is a module of its own in the finished preview, so there is only ever one of it.
import { stage, type SoundTrack } from "blacksite/stage";
import { exactly, HEIGHT, videosOf, WIDTH } from "./slides";

const slides = [...document.querySelectorAll<HTMLElement>(".slide")];
const page = document.createElement("div");
page.style.cssText = `position:absolute;left:0;top:0;width:${WIDTH}px;height:${HEIGHT}px;transform-origin:0 0`;
page.append(...slides);
const view = document.createElement("div");
view.style.cssText = "position:relative;width:100%;height:100%;overflow:hidden;background:#000";
view.append(page);

let duration = 0;
const shots = slides.map((slide, index) => {
  const shot = { name: `${index + 1}. ${slide.dataset["name"] ?? "Slide"}`, at: duration };
  duration += Number(slide.dataset["seconds"]) || 5;
  return shot;
});
const tracks = slides.flatMap((slide, index): SoundTrack[] => videosOf(slide).filter((video) => video.dataset["sound"] !== undefined)
  .map((video, count) => ({ name: `Slide ${index + 1}${count ? ` (${count + 1})` : ""}`, src: video.src, at: shots[index]!.at, duration: Number(video.dataset["seconds"]) })));

let idle: ReturnType<typeof setTimeout> | undefined;
const show = (index: number): void => slides.forEach((slide, at) => {
  slide.style.display = at === index ? "" : "none";
  if (at !== index) for (const video of videosOf(slide)) if (!video.paused) video.pause();
});
show(0);

/** While the stage runs, a video plays by itself and is only put right when it drifts: moving it
 *  for every picture would make it stutter. Held still, it is put exactly where it belongs. */
function follow(video: HTMLVideoElement, time: number): void {
  if (Math.abs(video.currentTime - time) > 0.25) video.currentTime = time;
  if (video.paused && time < video.duration - 0.05) void video.play().catch(() => undefined);
  clearTimeout(idle);
  idle = setTimeout(() => { video.pause(); video.currentTime = time; }, 160);
}

stage({
  duration, shots, view, steps: true, autoplay: false, loop: false, poster: 0,
  ...(tracks.length ? { tracks } : {}),
  resize({ width }) { page.style.transform = `scale(${width / WIDTH})`; },
  async draw(_time, { shot, shotTime, still }) {
    const index = Math.max(0, shots.findIndex(({ name }) => name === shot));
    show(index);
    for (const video of videosOf(slides[index]!)) {
      const length = Number(video.dataset["seconds"]) || video.duration || 0;
      const time = Math.min(video.loop && length ? shotTime % length : shotTime, Math.max(0, length - 0.02));
      if (window.__previewCapture || still) await exactly(video, time); else follow(video, time);
    }
  },
  facts: () => ({ slides: slides.length }),
});
