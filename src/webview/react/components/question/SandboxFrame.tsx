import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { inTurn } from "@/lib/preview-turns";
import { cn } from "@/lib/utils";
import { buildPreviewBaselineCss, buildPreviewDocument, PREVIEW_ALLOW, PREVIEW_SANDBOX, readPreviewSignal, type PreviewTimeline, type PreviewTransport } from "../../../../shared/preview-baseline";
import type { PreviewDirection } from "../../../../shared/preview-direction";
import type { QCardPreview } from "../../../../shared/questions";
import { CameraBar } from "./CameraBar";
import { usePreviewHost } from "./preview-host";
import { Transport, type OnMoment, type Playable, type TimelineState } from "./Transport";
import { useHands, type OnDirect } from "./use-hands";

const MIN_HEIGHT = 40;
const MAX_FIXED_HEIGHT = 900;
/** Shown while the preview has not said how tall it is. */
const OPENING_HEIGHT = 132;
/** How long an empty preview gets, once loaded, to draw something. */
const VERDICT_MS = 1_800;
/** And how long it gets to load at all: a real component brings its whole bundle with it. */
const LOAD_MS = 12_000;
/** The longest one scene holds up the next. */
const TURN_MS = 8_000;

export interface PreviewValue { value: number; percent: number; text: string }

function buildDocument(preview: QCardPreview, projectCss: string): string {
  const root = getComputedStyle(document.documentElement);
  return buildPreviewDocument({
    html: preview.html,
    code: preview.code,
    projectCss,
    baselineCss: buildPreviewBaselineCss((name) => root.getPropertyValue(name), !!projectCss),
    extraCss: preview.mountCss,
    // The frame inherits this page's policy, which only runs scripts that carry its nonce.
    nonce: (window as unknown as { __CSP_NONCE__?: string }).__CSP_NONCE__ ?? "",
  });
}

/**
 * Runs one preview in a sandboxed frame that fits its content.
 *
 * With `preview.width` set the frame is laid out at that width and scaled down to the space there
 * is, so a whole page reads as a page and not as its own phone layout. `fill` gives it all the
 * room its parent has instead. A preview with a timeline gets playback controls under it, and with
 * `onDirect` a camera to take hold of and the scene's own sliders.
 */
export function SandboxFrame({ preview, label, maxHeight = 420, fill = false, value, direction, onDirect, onMoment, onProblem }: {
  preview: QCardPreview;
  label: string;
  maxHeight?: number;
  fill?: boolean;
  value?: PreviewValue;
  /** What the user has set so far. */
  direction?: PreviewDirection;
  onDirect?: OnDirect;
  onMoment?: OnMoment;
  onProblem?: (message: string) => void;
}) {
  const { projectCss } = usePreviewHost();
  const boxRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const [room, setRoom] = useState(0);
  const [content, setContent] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [timeline, setTimeline] = useState<PreviewTimeline | null>(null);
  // A picture of a scene made before anybody asked, until the scene itself has drawn.
  const [poster] = useState(() => (direction ? undefined : preview.poster));
  const [posterShape, setPosterShape] = useState(16 / 9);
  const [drawn, setDrawn] = useState(false);
  const last = useRef<TimelineState | null>(null);
  const ears = useRef(new Set<(state: TimelineState) => void>());
  const post = useRef((command: PreviewTransport) => frameRef.current?.contentWindow?.postMessage(command, "*")).current;
  const setting = useHands({ post, timeline, time: () => last.current?.time ?? 0, shown: preview.direction, direction, onDirect });
  const hand = useRef(setting);
  hand.current = setting;
  const playable = useMemo<Playable | null>(() => timeline && {
    timeline,
    send: (command) => { hand.current.beforeSending(command); post(command); },
    listen: (hear) => {
      ears.current.add(hear);
      if (last.current) hear(last.current);
      return () => { ears.current.delete(hear); };
    },
  }, [timeline, post]);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    setRoom(box.clientWidth);
    const observer = new ResizeObserver(() => setRoom(box.clientWidth));
    observer.observe(box);
    return () => observer.disconnect();
  }, []);

  const problemRef = useRef(onProblem);
  problemRef.current = onProblem;
  const valueRef = useRef(value);
  valueRef.current = value;
  const sendValue = () => {
    const now = valueRef.current;
    if (now) frameRef.current?.contentWindow?.postMessage({ __qcardValue: now.value, percent: now.percent, text: now.text }, "*");
  };

  const { html, code, mountCss } = preview;
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    setContent(null);
    setFailed(false);
    setTimeline(null);
    setDrawn(false);
    hand.current.reset();
    last.current = null;
    const errors: string[] = [];
    let blank = true;

    const url = URL.createObjectURL(new Blob([buildDocument({ html, code, mountCss }, projectCss)], { type: "text/html" }));
    const frame = document.createElement("iframe");
    frame.className = "preview-frame";
    frame.title = label;
    frame.setAttribute("sandbox", PREVIEW_SANDBOX);
    frame.setAttribute("allow", PREVIEW_ALLOW);
    frame.src = url;
    frameRef.current = frame;

    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow) return;
      const signal = readPreviewSignal(event.data);
      if (!signal) return;
      if (signal.status === "error") errors.push(signal.message);
      if (signal.status === "timeline") { hand.current.begin(); setTimeline(signal); }
      if (signal.status === "drawn") { setDrawn(true); done?.(); }
      if (signal.status === "framing") hand.current.onFraming(signal.framing);
      if (signal.status === "time") {
        last.current = signal;
        for (const hear of ears.current) hear(signal);
      }
      if (signal.status === "size") {
        blank = signal.blank;
        if (!blank) { setContent(signal.height); setFailed(false); }
      }
    };
    window.addEventListener("message", onMessage);
    // A preview that threw but still drew something is worth more on screen than an apology, so
    // only an empty frame counts as a failure, and only once it has had time to fill.
    const judge = () => {
      if (!blank) return;
      setFailed(true);
      problemRef.current?.(errors[0] ?? "It rendered nothing visible.");
    };
    let verdict = 0;
    let holdingUp = 0;
    frame.addEventListener("load", () => {
      sendValue();
      window.clearTimeout(verdict);
      verdict = window.setTimeout(judge, VERDICT_MS);
    }, { once: true });
    const start = () => {
      verdict = window.setTimeout(judge, LOAD_MS);
      holdingUp = window.setTimeout(() => done?.(), TURN_MS);
      box.appendChild(frame);
    };
    let done: (() => void) | undefined;
    if (poster) done = inTurn(start); else start();
    return () => {
      done?.();
      window.removeEventListener("message", onMessage);
      window.clearTimeout(verdict);
      window.clearTimeout(holdingUp);
      URL.revokeObjectURL(url);
      frame.remove();
      if (frameRef.current === frame) frameRef.current = null;
    };
  }, [html, code, mountCss, projectCss, label, poster]);

  useEffect(sendValue, [value?.value, value?.percent, value?.text]);

  const width = preview.width && preview.width > 0 ? preview.width : 0;
  const scale = width && room ? Math.min(1, room / width) : 1;
  const wanted = preview.height ? Math.min(MAX_FIXED_HEIGHT, Math.max(80, preview.height)) : content;
  const shown = wanted === null ? (poster && room ? Math.min(room / posterShape, maxHeight) : OPENING_HEIGHT) : Math.max(MIN_HEIGHT, Math.min(wanted * scale, maxHeight));

  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    frame.style.width = scale < 1 ? `${width}px` : "100%";
    frame.style.height = scale < 1 ? `${100 / scale}%` : "100%";
    frame.style.transform = scale < 1 ? `scale(${scale})` : "";
  }, [scale, width, html, code, mountCss, projectCss, label]);

  return (
    <div className={cn("flex min-w-0 flex-col", fill && "preview-full h-full")}>
      <div
        ref={boxRef}
        className={cn("preview-box", content === null && !failed && !poster && "preview-box-waiting", fill && "min-h-0 flex-1")}
        style={fill ? undefined : { height: failed ? 0 : shown }}
        hidden={failed && !fill}
      >
        {poster && <img src={poster} alt="" className={cn("preview-poster", drawn && "preview-poster-over")} onLoad={({ currentTarget: { naturalWidth, naturalHeight } }) => { if (naturalHeight) setPosterShape(naturalWidth / naturalHeight); }} />}
      </div>
      {playable && !failed && <Transport playable={playable} label={label} onMoment={onMoment} hands={setting.hands} />}
      {setting.bar && !failed && <CameraBar label={label} {...setting.bar} />}
    </div>
  );
}
