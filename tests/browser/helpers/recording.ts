/* Writes recordings the way a game engine does: numbered PNGs and a WAV. */
import * as fs from "node:fs";
import * as path from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { wavFile } from "../../../src/shared/sound-analysis.js";

export type Paint = (x: number, y: number) => readonly [number, number, number];

export function png(width: number, height: number, paint: Paint): Buffer {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0, at = 0; y < height; y++) {
    at++;
    for (let x = 0; x < width; x++) for (const value of paint(x, y)) rows[at++] = value;
  }
  const chunk = (name: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(name, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows, { level: 1 })), chunk("IEND", Buffer.alloc(0))]);
}

/** A mono tone, as loud as `level` says at each second. */
function tone(seconds: number, level: (second: number) => number, rate = 48_000): Uint8Array {
  const samples = Int16Array.from({ length: Math.round(seconds * rate) }, (_, i) => Math.round(Math.max(-1, Math.min(1, Math.sin((i / rate) * 2 * Math.PI * 330) * level(i / rate))) * 32_767));
  return wavFile(new Uint8Array(samples.buffer), 1, rate);
}

export interface Recording {
  frames: number;
  fps: number;
  /** Where the bright square is in each frame. */
  x: (frame: number) => number;
  /** A frame that is something else altogether. */
  repaint?: (frame: number) => Paint | undefined;
  /** How loud the tone is at each second. */
  sound?: (second: number) => number;
}

export function record(folder: string, { frames, fps, x: position, repaint, sound }: Recording): string {
  fs.mkdirSync(folder, { recursive: true });
  for (let frame = 0; frame < frames; frame++) {
    const left = position(frame);
    const usual: Paint = (x, y) => (x >= left && x < left + 40 && y >= 70 && y < 110 ? [230, 180, 60] : [24, 30, 40 + (y >> 3)]);
    fs.writeFileSync(path.join(folder, `shot${String(frame).padStart(8, "0")}.png`), png(320, 180, repaint?.(frame) ?? usual));
  }
  if (sound) fs.writeFileSync(path.join(folder, "shot.wav"), tone(frames / fps, sound));
  return folder;
}
