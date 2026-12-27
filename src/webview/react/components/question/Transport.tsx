import { useEffect, useRef, useState } from "react";
import { AudioLines, ChevronLeft, ChevronRight, MessageSquarePlus, Pause, Play, SlidersHorizontal, Video, Volume2, VolumeX } from "lucide-react";
import { Popover } from "radix-ui";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import type { PreviewTimeline, PreviewTransport } from "../../../../shared/preview-baseline";
import type { PreviewControl } from "../../../../shared/preview-direction";

export interface TimelineState { time: number; playing: boolean; audible: boolean }
/** A moment the user pointed at, in words: "0:03.4 (Reveal)". */
export type OnMoment = (moment: string) => void;

/** Something with a timeline: a sandboxed scene or sound, or a video element. */
export interface Playable {
  timeline: PreviewTimeline;
  send: (command: PreviewTransport) => void;
  /** Hear where playback is; returns how to stop. */
  listen: (hear: (state: TimelineState) => void) => () => void;
}

/** What of a scene the user can set by hand. */
export interface Hands {
  /** Absent when the scene has no camera to take. */
  camera?: { inHand: boolean; set: boolean; toggle: () => void };
  controls: ReadonlyArray<PreviewControl & { now: number }>;
  onControl: (control: PreviewControl, value: number) => void;
}

/** One preview is heard at a time. Two answers to "which sound?" on top of each other are neither. */
let heard: { by: object; hush: () => void } | undefined;
function takeTheFloor(by: object, hush: () => void): void {
  if (heard?.by === by) return;
  const before = heard;
  heard = { by, hush };
  before?.hush();
}

export function clock(seconds: number, precise = false): string {
  const tenths = Math.round(seconds * 10);
  const whole = Math.floor(tenths / 10);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}${precise ? `.${tenths % 10}` : ""}`;
}

export function shotAt({ shots }: PreviewTimeline, time: number): string | undefined {
  return shots.findLast((shot) => shot.at <= time + 1e-3)?.name;
}

/** About a hundred steps across a slider, of a size that lands on round numbers. */
export function roundStep(range: number): number {
  const ten = 10 ** Math.floor(Math.log10(range / 100));
  return Number(([5, 2, 1].find((times) => times * ten <= range / 100)! * ten).toPrecision(1));
}

/** Play, scrub, listen, and point at a moment: one line under anything that has a timeline. */
export function Transport({ playable, label, onMoment, hands }: { playable: Playable; label: string; onMoment?: OnMoment; hands?: Hands }) {
  const { timeline, send, listen } = playable;
  const [state, setState] = useState<TimelineState>({ time: 0, playing: false, audible: false });
  const [muted, setMuted] = useState<ReadonlySet<number>>(new Set());
  const me = useRef({}).current;
  const resume = useRef(false);
  const wasSounding = useRef(false);
  const { duration, kind, sound, compared, steps, shots } = timeline;
  const alone = kind === "sound";
  /** A door slam is over in a second, which minutes and seconds would call 0:00. */
  const short = duration < 10;

  useEffect(() => listen((next) => {
    // Only on starting: one that was just hushed still has a report or two on the way.
    const sounding = next.playing && next.audible;
    if (sounding && !wasSounding.current) takeTheFloor(me, () => send(alone ? { __qcardTransport: "pause" } : { __qcardTransport: "seek", audible: false }));
    wasSounding.current = sounding;
    setState(next);
  }), [listen, send, alone, me]);
  useEffect(() => () => { if (heard?.by === me) heard = undefined; }, [me]);

  const { time, playing, audible } = state;
  const shot = shotAt(timeline, time);
  const toggle = () => send(playing ? { __qcardTransport: "pause" } : { __qcardTransport: "play", ...(alone ? { audible: true } : {}) });
  const seek = (to: number) => {
    setState((now) => ({ ...now, time: to }));
    send({ __qcardTransport: "seek", time: to });
  };
  const mute = (index: number, off: boolean) => {
    const next = new Set(muted);
    if (off) next.add(index); else next.delete(index);
    setMuted(next);
    send({ __qcardTransport: "seek", muted: [...next] });
  };
  const marks = steps ? [] : compared ? timeline.tracks : shots;
  /** Which slide, and how to go to another. */
  const step = steps ? Math.max(0, shots.findLastIndex(({ at }) => at <= time + 1e-3)) : 0;
  const go = (to: number) => { if (shots[to]) seek(shots[to].at); };

  return (
    <div className="transport" role="group" aria-label={`Playback of ${label}`}>
      <button type="button" className="icon-button size-6" title={playing ? "Pause" : "Play"} aria-label={`${playing ? "Pause" : "Play"} ${label}`} onClick={toggle}>
        {playing ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
      </button>
      {steps && <button type="button" className="icon-button size-6" title="Previous slide" aria-label={`Previous slide of ${label}`} disabled={step === 0} onClick={() => go(step - 1)}><ChevronLeft className="size-3.5" /></button>}
      {steps && <button type="button" className="icon-button size-6" title="Next slide" aria-label={`Next slide of ${label}`} disabled={step === shots.length - 1} onClick={() => go(step + 1)}><ChevronRight className="size-3.5" /></button>}
      <div className="transport-track">
        {marks.filter((mark) => mark.at > 0).map((mark) => <i key={`${mark.at}${mark.name}`} style={{ left: `${(mark.at / duration) * 100}%` }} aria-hidden="true" />)}
        <input
          type="range"
          className="question-slider w-full"
          style={{ ["--fill" as string]: `${(steps ? step / Math.max(1, shots.length - 1) : time / duration) * 100}%` }}
          min={0}
          max={steps ? shots.length - 1 : duration}
          step={steps ? 1 : 1 / timeline.fps}
          value={steps ? step : Math.min(time, duration)}
          aria-label={steps ? `Slide of ${label}` : `Position in ${label}`}
          aria-valuetext={steps ? shot : `${clock(time, true)} of ${clock(duration, true)}${shot ? `, ${shot}` : ""}`}
          onPointerDown={() => { resume.current = playing; if (playing) send({ __qcardTransport: "pause" }); }}
          onPointerUp={() => { if (resume.current) send({ __qcardTransport: "play" }); resume.current = false; }}
          onChange={(event) => (steps ? go : seek)(Number(event.target.value))}
        />
      </div>
      {shot && <span className="transport-shot" title={shot}>{shot}</span>}
      <span className="shrink-0 tabular-nums">{steps ? step + 1 : short ? time.toFixed(1) : clock(time)}<span className="opacity-60"> / {steps ? shots.length : short ? `${duration.toFixed(1)}s` : clock(Math.round(duration))}</span></span>
      {onMoment && (
        <button type="button" className="icon-button size-6" title={steps ? "Comment on this slide" : "Comment on this moment"} aria-label={`Comment on this ${steps ? "slide" : "moment"} of ${label}`} onClick={() => onMoment(steps ? `slide ${shot ?? step + 1}` : `${clock(time, true)}${shot ? ` (${shot})` : ""}`)}>
          <MessageSquarePlus className="size-3.5" />
        </button>
      )}
      {hands?.camera && (
        <button
          type="button"
          className={cn("icon-button size-6", (hands.camera.inHand || hands.camera.set) && "text-primary")}
          aria-pressed={hands.camera.inHand}
          title={hands.camera.inHand ? "Done with the camera" : hands.camera.set ? "Camera, set by hand" : "Move the camera yourself"}
          aria-label={`Move the camera of ${label}`}
          onClick={hands.camera.toggle}
        >
          <Video className="size-3.5" />
        </button>
      )}
      {!!hands?.controls.length && (
        <Popover.Root>
          <Popover.Trigger asChild>
            <button type="button" className={cn("icon-button size-6", hands.controls.some((control) => control.now !== control.value) && "text-primary")} title="Adjust" aria-label={`Adjust ${label}`}><SlidersHorizontal className="size-3.5" /></button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content className="transport-tracks transport-controls" align="end" sideOffset={4} collisionPadding={8} aria-label="Adjust">
              {hands.controls.map((control) => (
                <label key={control.key}>
                  <span className="flex w-full items-baseline justify-between gap-2">
                    <span className="min-w-0 truncate" title={control.label}>{control.label}</span>
                    <span className="shrink-0 tabular-nums text-muted-foreground">{Number(control.now.toFixed(3))}{control.unit}</span>
                  </span>
                  <input
                    type="range"
                    className="question-slider w-full"
                    style={{ ["--fill" as string]: `${((control.now - control.min) / (control.max - control.min)) * 100}%` }}
                    min={control.min}
                    max={control.max}
                    step={control.step ?? roundStep(control.max - control.min)}
                    value={control.now}
                    aria-label={control.label}
                    onChange={(event) => hands.onControl(control, Number(event.target.value))}
                    onDoubleClick={() => hands.onControl(control, control.value)}
                  />
                </label>
              ))}
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      )}
      {sound && !compared && timeline.tracks.length > 1 && (
        <Popover.Root>
          <Popover.Trigger asChild>
            <button type="button" className="icon-button size-6" title="Tracks" aria-label={`Tracks of ${label}`}><AudioLines className="size-3.5" /></button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content className="transport-tracks" align="end" sideOffset={4} collisionPadding={8} aria-label="Tracks">
              {timeline.tracks.map((track, index) => (
                <label key={index}>
                  <span className="min-w-0 flex-1 truncate" title={track.name}>{track.name}</span>
                  <Switch size="sm" checked={!muted.has(index)} aria-label={`Play ${track.name}`} onCheckedChange={(on) => mute(index, !on)} />
                </label>
              ))}
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      )}
      {sound && !alone && (
        <button type="button" className="icon-button size-6" aria-pressed={audible} title={audible ? "Sound off" : "Sound on"} aria-label={`Turn the sound of ${label} ${audible ? "off" : "on"}`} onClick={() => send(audible ? { __qcardTransport: "seek", audible: false } : { __qcardTransport: "play", audible: true })}>
          {audible ? <Volume2 className="size-3.5" /> : <VolumeX className="size-3.5" />}
        </button>
      )}
    </div>
  );
}
