import { useMemo, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { Transport, type OnMoment, type Playable, type TimelineState } from "./Transport";

/** A video file, with the same controls a scene has. */
export function VideoPreview({ src, label, fill = false, onMoment, onProblem }: {
  src: string;
  label: string;
  fill?: boolean;
  onMoment?: OnMoment;
  onProblem?: (message: string) => void;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  const ears = useRef(new Set<(state: TimelineState) => void>());
  const [duration, setDuration] = useState(0);

  const tell = () => {
    const video = ref.current;
    if (video) for (const hear of ears.current) hear({ time: video.currentTime, playing: !video.paused, audible: !video.muted });
  };
  const measure = () => {
    const video = ref.current;
    if (!video) return;
    // A recording made in a browser does not say how long it is until it has been read to the end.
    if (video.duration === Infinity) video.currentTime = 1e7;
    else { if (!duration && video.currentTime >= video.duration) video.currentTime = 0; setDuration(video.duration); }
  };
  const playable = useMemo<Playable | null>(() => (duration > 0 ? {
    timeline: { kind: "scene", duration, fps: 30, shots: [], sound: true, tracks: [] },
    send: ({ __qcardTransport: command, time, audible }) => {
      const video = ref.current;
      if (!video) return;
      if (audible !== undefined) video.muted = !audible;
      if (time !== undefined) video.currentTime = time;
      if (command === "play") video.play().catch(() => undefined);
      if (command === "pause") video.pause();
    },
    listen: (hear) => { ears.current.add(hear); return () => { ears.current.delete(hear); }; },
  } : null), [duration]);

  return (
    <div className={cn("flex min-w-0 flex-col", fill && "h-full")}>
      <video
        ref={ref}
        src={src}
        aria-label={label}
        muted
        playsInline
        preload="auto"
        className={cn("block w-full rounded-md bg-black object-contain", fill ? "min-h-0 flex-1" : "max-h-[420px]")}
        onLoadedMetadata={measure}
        onDurationChange={measure}
        onTimeUpdate={tell}
        onSeeked={tell}
        onPlay={tell}
        onPause={tell}
        onVolumeChange={tell}
        onError={() => onProblem?.("The editor cannot play this video. It plays H.264 in .mp4, and VP8, VP9 or AV1 in .webm.")}
      />
      {playable && <Transport playable={playable} label={label} onMoment={onMoment} />}
    </div>
  );
}
