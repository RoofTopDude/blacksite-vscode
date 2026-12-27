import { useEffect, useRef, useState, type ComponentProps } from "react";
import type { PreviewTimeline, PreviewTransport } from "../../../../shared/preview-baseline";
import { moveFor, withControl, withMove, type CameraEdit, type PreviewControl, type PreviewDirection, type PreviewFraming } from "../../../../shared/preview-direction";
import type { CameraBar } from "./CameraBar";
import { shotAt, type Hands } from "./Transport";

/** The user set the camera or a slider. Undefined puts the scene back as it was shown. */
export type OnDirect = (direction: PreviewDirection | undefined) => void;

const written = (direction: PreviewDirection | undefined): string => JSON.stringify(direction ? { cameras: direction.cameras, controls: direction.controls } : {});
const REMEMBERED = 40;

/**
 * Setting a scene by hand. What was set is kept on this side; the frame draws it, and while the
 * camera is being dragged says where it has got to.
 */
export function useHands({ post, timeline, time, shown, direction, onDirect }: {
  post: (command: PreviewTransport) => void;
  timeline: PreviewTimeline | null;
  /** Where playback is, in seconds. */
  time: () => number;
  /** How the scene was set up when it was put to the user. */
  shown?: PreviewDirection;
  /** What the user has set since. */
  direction?: PreviewDirection;
  onDirect?: OnDirect;
}) {
  const given = useRef<PreviewDirection | undefined>(undefined);
  given.current = direction ?? shown;
  const [edit, setEdit] = useState<CameraEdit | null>(null);
  const [framing, setFraming] = useState<PreviewFraming | undefined>();
  /** Where the scene had its camera when it was taken. */
  const taken = useRef<PreviewFraming | undefined>(undefined);
  /** What the frame has been told, and what it reported itself: told again, it would jerk back under the user's hand. */
  const known = useRef(written(undefined));
  const reported = useRef<string[]>([]);

  const tell = (next: PreviewDirection | undefined, editing?: CameraEdit | null): void => {
    known.current = written(next);
    reported.current = [];
    post({ __qcardTransport: "direct", direction: next, ...(editing ? { edit: editing } : {}) });
  };
  const keep = (next: PreviewDirection | undefined): void => {
    given.current = next;
    onDirect?.(next && written(next) !== written(shown) ? { ...next, time: Number(time().toFixed(2)) } : undefined);
  };
  const withCamera = ({ shot, end }: CameraEdit, to: PreviewFraming): PreviewDirection | undefined => {
    const move = moveFor(given.current, shot);
    return withMove(given.current, shot, end === "from" ? { from: to, ...(move?.to ? { to: move.to } : {}) } : { from: move?.from ?? taken.current ?? to, to });
  };
  const hold = (editing: CameraEdit): void => {
    const move = moveFor(given.current, editing.shot) ?? (editing.end === "to" && taken.current ? { from: taken.current } : undefined);
    setEdit(editing);
    setFraming(move && (move[editing.end] ?? move.from));
    tell(move ? withMove(given.current, editing.shot, move) : given.current, editing);
  };
  const letGo = (): void => {
    setEdit(null);
    setFraming(undefined);
    taken.current = undefined;
    tell(given.current);
  };

  const text = written(direction ?? shown);
  useEffect(() => {
    // Set in the other view of the same preview.
    if (timeline && text !== known.current && !reported.current.includes(text)) tell(given.current, edit);
  }, [text, timeline]);

  const shotNow = (at: number): string | undefined => (timeline ? shotAt(timeline, at) : undefined);
  /** The first and last moments of a shot. */
  const span = (name: string | undefined): [number, number] => {
    const { shots, duration, fps } = timeline!;
    const at = shots.findIndex((shot) => shot.name === name);
    return at < 0 ? [0, duration] : [shots[at]!.at, (shots[at + 1]?.at ?? duration) - 1 / fps];
  };

  const hands: Hands | undefined = onDirect && timeline && (timeline.camera || timeline.controls) ? {
    ...(timeline.camera ? {
      camera: { inHand: !!edit, set: !!direction?.cameras?.length, toggle: () => (edit ? letGo() : hold({ shot: shotNow(time()), end: "from" })) },
    } : {}),
    controls: (timeline.controls ?? []).map((control) => {
      const value = shown?.controls?.[control.key] ?? control.value;
      return { ...control, value, now: given.current?.controls?.[control.key] ?? value };
    }),
    onControl: ({ key }: PreviewControl, position) => {
      const control = timeline.controls!.find((one) => one.key === key)!;
      // Back where the source has it is no setting, unless the scene was shown with another.
      const next = withControl(given.current, shown?.controls?.[key] === undefined ? control : { ...control, value: NaN }, position);
      tell(next, edit);
      keep(next);
    },
  } : undefined;

  const bar: Omit<ComponentProps<typeof CameraBar>, "label"> | undefined = edit ? {
    shot: edit.shot,
    end: edit.end,
    framing,
    moves: !!moveFor(given.current, edit.shot)?.to,
    changed: !!moveFor(direction, edit.shot),
    onEnd: (end) => {
      if (end === edit.end) return;
      hold({ ...edit, end });
      post({ __qcardTransport: "seek", time: span(edit.shot)[end === "from" ? 0 : 1] });
    },
    onLens: (fov) => {
      if (!framing) return;
      const next = withCamera(edit, { ...framing, fov });
      setFraming({ ...framing, fov });
      tell(next, edit);
      keep(next);
    },
    onPutBack: () => {
      keep(withMove(given.current, edit.shot, moveFor(shown, edit.shot)));
      taken.current = undefined;
      hold({ ...edit, end: "from" });
    },
    onDone: letGo,
  } : undefined;

  return {
    hands,
    bar,
    /** A new scene is in the frame. */
    reset: (): void => { known.current = written(undefined); reported.current = []; taken.current = undefined; setEdit(null); setFraming(undefined); },
    /** The frame can be told things now, before its first picture. */
    begin: (): void => { if (known.current !== written(given.current)) tell(given.current); },
    onFraming: (now: PreviewFraming): void => {
      if (!edit) return;
      setFraming(now);
      // The first is only where the camera already was.
      if (!framing) { taken.current = now; return; }
      const next = withCamera(edit, now);
      known.current = written(next);
      reported.current = [...reported.current.slice(-REMEMBERED), known.current];
      keep(next);
    },
    /** Playing, or going to another shot, is looking at the whole of it again. */
    beforeSending: (command: PreviewTransport): void => {
      if (edit && (command.__qcardTransport === "play" || (command.time !== undefined && shotNow(command.time) !== edit.shot))) letGo();
    },
  };
}
