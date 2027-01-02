/* A recording kept as numbered pictures with its sound beside them.
 *
 * It is what game engines, renderers and test tools write when asked to record: `shot00000000.png`,
 * `shot00000001.png`… and `shot.wav`. Treated as a video file everywhere a video is read, so the
 * agent can watch what it built without a converter being installed. */
import * as fs from "node:fs";
import * as path from "node:path";

const PICTURE = /^(.*?)(\d+)\.(png|jpe?g|webp|bmp|avif)$/i;
const ONE_PICTURE = /\.(?:png|jpe?g|webp|bmp|avif|gif)$/i;
/** What is assumed when nothing says how fast the pictures follow each other. */
const ASSUMED_RATE = 30;
/** Ten minutes at 60 a second. */
const MOST_PICTURES = 36_000;

export interface PictureSeries {
  /** Absolute paths, in order. */
  pictures: string[];
  fps: number;
  /** The rate was neither given nor to be read from the sound. */
  assumedRate?: boolean;
  sound?: string;
}

/** How long a .wav plays, from its header. */
export function wavSeconds(file: string): number | undefined {
  let handle: number | undefined;
  try {
    handle = fs.openSync(file, "r");
    const { size } = fs.fstatSync(handle);
    const head = Buffer.alloc(12);
    fs.readSync(handle, head, 0, 12, 0);
    if (head.toString("latin1", 0, 4) !== "RIFF" || head.toString("latin1", 8, 12) !== "WAVE") return undefined;
    let perSecond = 0;
    for (let at = 12; at + 8 <= size;) {
      const chunk = Buffer.alloc(20);
      fs.readSync(handle, chunk, 0, 20, at);
      const name = chunk.toString("latin1", 0, 4);
      const length = chunk.readUInt32LE(4);
      if (name === "fmt ") perSecond = chunk.readUInt32LE(16);
      // A program that was stopped never went back to write the length, so the file's own end counts.
      if (name === "data") return perSecond ? Math.min(length || Infinity, size - at - 8) / perSecond : undefined;
      at += 8 + length + (length & 1);
    }
  } catch { /* not a sound file that can be read */ } finally {
    if (handle !== undefined) fs.closeSync(handle);
  }
  return undefined;
}

/** The sound recorded with the pictures: named like them, or the only one there. */
function soundBeside(folder: string, names: readonly string[], prefix: string): string | undefined {
  const sounds = names.filter((name) => /\.wav$/i.test(name));
  const bare = prefix.replace(/[\s._-]+$/, "").toLowerCase();
  const found = sounds.find((name) => name.slice(0, -4).toLowerCase() === bare) ?? (sounds.length === 1 ? sounds[0] : undefined);
  return found && path.join(folder, found);
}

/** The numbered pictures in a folder, or those that `target`, one picture of them, belongs to.
 *  Undefined when it is neither a folder nor a numbered picture with others beside it. */
export function readPictureSeries(target: string, rate?: number): PictureSeries | { error: string } | undefined {
  let isFolder: boolean;
  try { isFolder = fs.statSync(target).isDirectory(); } catch { return undefined; }
  const named = isFolder ? undefined : PICTURE.exec(path.basename(target));
  if (!isFolder && !named) return undefined;
  const folder = isFolder ? target : path.dirname(target);
  const names = fs.readdirSync(folder);
  const groups = new Map<string, Array<{ name: string; number: number }>>();
  for (const name of names) {
    const match = PICTURE.exec(name);
    if (!match) continue;
    const key = `${match[1]!}\0${match[3]!.toLowerCase()}`;
    const group = groups.get(key) ?? [];
    group.push({ name, number: Number(match[2]) });
    groups.set(key, group);
  }
  const shown = path.basename(folder);
  const sorted = [...groups].sort((a, b) => b[1].length - a[1].length);
  const chosen = named ? sorted.find(([key]) => key === `${named[1]!}\0${named[3]!.toLowerCase()}`) : sorted[0];
  if (!chosen || chosen[1].length < 2) return isFolder ? { error: `"${shown}" holds no numbered pictures (such as frame0001.png, frame0002.png).` } : undefined;
  if (isFolder && sorted[1] && sorted[1][1].length === chosen[1].length) {
    return { error: `"${shown}" holds several series of pictures: ${sorted.slice(0, 4).map(([, list]) => list[0]!.name).join(", ")}. Name the first picture of the one you mean.` };
  }
  const list = chosen[1].sort((a, b) => a.number - b.number);
  if (list.length > MOST_PICTURES) return { error: `"${shown}" holds ${list.length.toLocaleString("en-US")} pictures, and a recording is read up to ${MOST_PICTURES.toLocaleString("en-US")}.` };
  const sound = soundBeside(folder, names, chosen[0].split("\0")[0]!);
  const length = sound && wavSeconds(sound);
  const fromSound = length ? list.length / length : undefined;
  const near = fromSound && Math.round(fromSound);
  const read = fromSound && near && Math.abs(fromSound - near) / near < 0.03 ? near : fromSound;
  const fps = rate ?? (read && read >= 1 && read <= 240 ? read : undefined);
  return {
    pictures: list.map(({ name }) => path.join(folder, name)),
    fps: fps ?? ASSUMED_RATE,
    ...(fps ? {} : { assumedRate: true }),
    ...(sound ? { sound } : {}),
  };
}

export const isPicture = (file: string): boolean => ONE_PICTURE.test(file);

/** One picture, read like a recording that is one picture long. */
export const onePicture = (file: string): PictureSeries => ({ pictures: [file], fps: 1 });
