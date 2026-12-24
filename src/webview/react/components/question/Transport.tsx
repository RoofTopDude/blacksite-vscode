import { useEffect, useRef, useState } from "react";
import { AudioLines, MessageSquarePlus, Pause, Play, Volume2, VolumeX } from "lucide-react";
import { Popover } from "radix-ui";
import { Switch } from "@/components/ui/switch";
import type { PreviewTimeline, PreviewTransport } from "../../../../shared/preview-baseline";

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

/** Play, scrub, listen, and point at a moment: one line under anything that has a timeline. */
export function Transport({ playable, label, onMoment }: { playable: Playable; label: string; onMoment?: OnMoment }) {
  const { timeline, send, listen } = playable;
  const [state, setState] = useState<TimelineState>({ time: 0, playing: false, audible: false });
  const [muted, setMuted] = useState<ReadonlySet<number>>(new Set());
  const me = useRef({}).current;
  const resume = useRef(false);
  const wasSounding = useRef(false);
  const { duration, kind, sound, compared } = timeline;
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
  const marks = compared ? timeline.tracks : timeline.shots;

  return (
    <div className="transport" role="group" aria-label={`Playback of ${label}`}>
      <button type="button" className="icon-button size-6" title={playing ? "Pause" : "Play"} aria-label={`${playing ? "Pause" : "Play"} ${label}`} onClick={toggle}>
        {playing ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
      </button>
      <div className="transport-track">
        {marks.filter((mark) => mark.at > 0).map((mark) => <i key={`${mark.at}${mark.name}`} style={{ left: `${(mark.at / duration) * 100}%` }} aria-hidden="true" />)}
        <input
          type="range"
          className="question-slider w-full"
          style={{ ["--fill" as string]: `${(time / duration) * 100}%` }}
          min={0}
          max={duration}
          step={1 / timeline.fps}
          value={Math.min(time, duration)}
          aria-label={`Position in ${label}`}
          aria-valuetext={`${clock(time, true)} of ${clock(duration, true)}${shot ? `, ${shot}` : ""}`}
          onPointerDown={() => { resume.current = playing; if (playing) send({ __qcardTransport: "pause" }); }}
          onPointerUp={() => { if (resume.current) send({ __qcardTransport: "play" }); resume.current = false; }}
          onChange={(event) => seek(Number(event.target.value))}
        />
      </div>
      {shot && <span className="transport-shot" title={shot}>{shot}</span>}
      <span className="shrink-0 tabular-nums">{short ? time.toFixed(1) : clock(time)}<span className="opacity-60"> / {short ? `${duration.toFixed(1)}s` : clock(Math.round(duration))}</span></span>
      {onMoment && (
        <button type="button" className="icon-button size-6" title="Comment on this moment" aria-label={`Comment on this moment of ${label}`} onClick={() => onMoment(`${clock(time, true)}${shot ? ` (${shot})` : ""}`)}>
          <MessageSquarePlus className="size-3.5" />
        </button>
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
