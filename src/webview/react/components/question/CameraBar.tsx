import { RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { PreviewFraming } from "../../../../shared/preview-direction";

/* A lens is chosen in millimetres, as on a camera, and kept in the degrees a scene is written in. */
const SHORTEST = 14;
const LONGEST = 150;
/** Half the height of the picture on a full-frame camera. */
const HALF_FRAME = 12;
export const lensOf = (fov: number): number => Math.round(HALF_FRAME / Math.tan((fov * Math.PI) / 360));
export const fovOf = (lens: number): number => Number(((Math.atan(HALF_FRAME / lens) * 360) / Math.PI).toFixed(1));

/** What there is to set while the camera is in the user's hands. The picture itself is the handle. */
export function CameraBar({ label, shot, end, framing, moves, changed, onEnd, onLens, onPutBack, onDone }: {
  label: string;
  shot?: string;
  end: "from" | "to";
  /** Absent for a moment, until the scene has said where its camera is. */
  framing?: PreviewFraming;
  /** An end is set as well as a start. */
  moves: boolean;
  changed: boolean;
  onEnd: (end: "from" | "to") => void;
  onLens: (fov: number) => void;
  onPutBack: () => void;
  onDone: () => void;
}) {
  const lens = Math.min(LONGEST, Math.max(SHORTEST, framing ? lensOf(framing.fov) : SHORTEST));
  const part = shot ? `“${shot}”` : "the scene";
  return (
    <div className="camera-bar" role="group" aria-label={`Camera of ${label}`}>
      <div className="flex items-center gap-1.5">
        <div className="camera-ends" role="group" aria-label="Which end of the move">
          {([["from", "Start", `Where the camera is when ${part} begins`], ["to", "End", `Where it has moved to when ${part} ends`]] as const).map(([value, text, title]) => (
            <button key={value} type="button" title={title} aria-pressed={end === value} className={cn(end === value && "is-on")} onClick={() => onEnd(value)}>{text}</button>
          ))}
        </div>
        <input
          type="range"
          className="question-slider min-w-0 flex-1"
          style={{ ["--fill" as string]: `${((lens - SHORTEST) / (LONGEST - SHORTEST)) * 100}%` }}
          min={SHORTEST}
          max={LONGEST}
          value={lens}
          disabled={!framing}
          title="Lens: left sees wide, right brings it closer"
          aria-label="Lens"
          aria-valuetext={`${lens} millimetres`}
          onChange={(event) => onLens(fovOf(Number(event.target.value)))}
        />
        <span className="w-11 shrink-0 text-right tabular-nums">{lens} mm</span>
        <button type="button" className="icon-button size-6" disabled={!changed} title="Put this shot's camera back" aria-label="Put the camera back" onClick={onPutBack}><RotateCcw className="size-3.5" /></button>
        <Button type="button" size="xs" variant="ghost" className="text-foreground" onClick={onDone}>Done</Button>
      </div>
      <p>Drag to turn, right-drag to slide, scroll to go closer. {moves ? "It moves from Start to End." : changed ? "It holds still here; set an End to make it move." : ""}</p>
    </div>
  );
}
