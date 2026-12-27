/** What the two ways of playing a deck share: fitting a slide to the space, and its videos. */

export const WIDTH = 1280;
export const HEIGHT = 720;

export const videosOf = (slide: HTMLElement): HTMLVideoElement[] => [...slide.querySelectorAll("video")];

/** Put a video at a moment and wait until that picture is there. `seeked` comes before the picture
 *  does, which showed the moment before the one asked for. */
export async function exactly(video: HTMLVideoElement, time: number): Promise<void> {
  if (video.readyState < 2) {
    await new Promise<void>((done) => {
      video.addEventListener("loadeddata", () => done(), { once: true });
      video.addEventListener("error", () => done(), { once: true });
      if (video.networkState === HTMLMediaElement.NETWORK_EMPTY) video.load();
    });
  }
  if (video.error) return;
  video.pause();
  if (Math.abs(video.currentTime - time) < 1e-4 && video.dataset["at"] === String(time)) return;
  await new Promise<void>((done) => {
    const late = setTimeout(done, 1_200);
    const seen = (_now: number, { mediaTime }: { mediaTime: number }): void => {
      // The picture that was on its way when the video was moved also arrives.
      if (Math.abs(mediaTime - time) > 0.12) { video.requestVideoFrameCallback(seen); return; }
      clearTimeout(late);
      done();
    };
    video.requestVideoFrameCallback(seen);
    video.currentTime = time;
  });
  video.dataset["at"] = String(time);
}
