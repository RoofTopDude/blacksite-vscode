/**
 * What a recording does over time, measured from small grey copies of its frames.
 *
 * A sheet of moments shows what was there at each of them and nothing in between: a walk that stops
 * for forty seconds, one frame that flashes, a jump where a turn was meant, an animation that
 * updates ten times a second. Those are found here and said, with when they happen.
 */
export interface MotionSamples {
  /** Grey copies, one after another, all of `pixels` bytes. */
  frames: Uint8Array;
  pixels: number;
  /** Seconds between one and the next. */
  step: number;
  /** Every frame of the recording is here, so one that is out of place cannot have been skipped. */
  every: boolean;
}

export interface MotionFacts {
  /** Stretches in which nothing visibly moves, in seconds. */
  still: Array<{ from: number; to: number }>;
  /** Where the picture becomes another one between two frames. */
  jumps: number[];
  /** Single frames that do not belong between their neighbours. */
  flashes: number[];
  /** How often a moving picture changes, when that is less often than it is drawn. */
  updatesPerSecond?: number;
  /** Share of the picture that moves, over ten equal stretches, 0 to 1. */
  activity: number[];
}

/** A grey level that differs by less than this is noise, grain or compression. */
const VISIBLE = 10;
/** A share of the picture smaller than this is not seen to move. */
const STILL = 0.0015;
const SHORTEST_STILL = 2;
const MOST_NAMED = 6;

const round = (value: number, digits = 2): number => Number(value.toFixed(digits));

export function measureMotion({ frames, pixels, step, every }: MotionSamples): MotionFacts {
  const count = Math.floor(frames.length / pixels);
  const difference = (a: number, b: number): { moved: number; mean: number } => {
    let moved = 0;
    let sum = 0;
    for (let i = 0, from = a * pixels, to = b * pixels; i < pixels; i++) {
      const by = Math.abs(frames[from + i]! - frames[to + i]!);
      sum += by;
      if (by > VISIBLE) moved++;
    }
    return { moved: moved / pixels, mean: sum / pixels };
  };
  const changes = Array.from({ length: Math.max(0, count - 1) }, (_, index) => difference(index, index + 1));
  const moved = changes.map((change) => change.moved);

  const still: MotionFacts["still"] = [];
  // Compared with where the stretch began, so that something slow does not pass for something still.
  for (let from = 0; from < count - 1;) {
    let to = from;
    while (to < count - 1 && moved[to]! < STILL && difference(from, to + 1).moved < STILL) to++;
    if ((to - from) * step >= SHORTEST_STILL) still.push({ from: round(from * step), to: round(to * step) });
    from = Math.max(to, from + 1);
  }

  const jumps: number[] = [];
  const flashes: number[] = [];
  for (let index = 0; index < changes.length; index++) {
    const here = changes[index]!;
    const around = [...changes.slice(Math.max(0, index - 6), index), ...changes.slice(index + 1, index + 7)].map(({ mean }) => mean).sort((a, b) => a - b);
    const usual = around[around.length >> 1] ?? 0;
    if (here.moved < 0.12 || here.mean < Math.max(6, usual * 5)) continue;
    const next = changes[index + 1];
    // Back to what it was a frame later: the frame between does not belong.
    if (every && next && next.mean > here.mean * 0.5 && difference(index, index + 2).mean < here.mean * 0.35) {
      flashes.push(round((index + 1) * step));
      index++;
    } else jumps.push(round((index + 1) * step));
  }

  const inStill = (time: number): boolean => still.some(({ from, to }) => time >= from && time < to);
  const moving = moved.filter((_, index) => !inStill(index * step));
  const held = moving.filter((share) => share < STILL).length;
  const updates = moving.length > 20 && held / moving.length > 0.4 ? round((moving.length - held) / (moving.length * step), 1) : undefined;

  const activity = Array.from({ length: Math.min(10, moved.length) }, (_, part, size = moved.length / Math.min(10, moved.length)) => {
    const slice = moved.slice(Math.floor(part * size), Math.max(Math.floor(part * size) + 1, Math.floor((part + 1) * size)));
    return round(slice.reduce((sum, share) => sum + share, 0) / slice.length, 3);
  });
  return { still, jumps, flashes, ...(every && updates ? { updatesPerSecond: updates } : {}), activity };
}

const listed = (times: readonly number[]): string => `${times.slice(0, MOST_NAMED).map((time) => `${time}s`).join(", ")}${times.length > MOST_NAMED ? ` and ${times.length - MOST_NAMED} more` : ""}`;

/** The same in words, for whoever made it to decide whether it was meant. */
export function motionFindings({ still, jumps, flashes, updatesPerSecond }: MotionFacts, duration: number): string[] {
  const findings: string[] = [];
  const whole = still.length === 1 && still[0]!.to - still[0]!.from > duration * 0.95;
  if (whole) findings.push("Nothing visibly moves from beginning to end.");
  else if (still.length) findings.push(`Nothing visibly moves ${still.slice(0, MOST_NAMED).map(({ from, to }) => `from ${from}s to ${to}s`).join(", ")}${still.length > MOST_NAMED ? ` and ${still.length - MOST_NAMED} times more` : ""}.`);
  if (flashes.length) findings.push(`A single frame does not belong between its neighbours at ${listed(flashes)}.`);
  if (jumps.length) findings.push(`The picture jumps at ${listed(jumps)}: a cut, or something that appeared, vanished or moved in one frame.`);
  if (updatesPerSecond) findings.push(`What moves is updated only about ${updatesPerSecond} times a second, which is seen as stutter.`);
  return findings;
}
