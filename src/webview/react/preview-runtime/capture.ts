/**
 * Runs in the headless page that hosts a preview being checked: lays captured moments out as one
 * labelled picture, measures them, and turns a sound into a picture and numbers.
 *
 * It is the page around the preview, never the preview itself, so nothing here can be changed by
 * what the preview does.
 */
import type { CaptureApi, MomentStats, SheetResult, SoundResult, SoundSource } from "../../../shared/preview-tools";
import { measureSound, samplesFromPcm, spectrogram, type SoundSamples } from "../../../shared/sound-analysis";

const INK = "#d4d4d4";
const QUIET = "#8b8b8b";
const PAPER = "#1b1b1c";
const FONT = "system-ui, -apple-system, 'Segoe UI', sans-serif";

async function picture(url: string): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = url;
  await image.decode();
  return image;
}

function surface(width: number, height: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  return [canvas, canvas.getContext("2d", { willReadFrequently: true })!];
}

const hex = (value: number): string => Math.round(value).toString(16).padStart(2, "0");

/** Compare small copies: enough to tell flat from drawn and still from moving, and cheap. */
function measureMoments(images: HTMLImageElement[]): MomentStats[] {
  const width = 96;
  let before: Uint8ClampedArray | undefined;
  return images.map((image) => {
    const height = Math.max(1, Math.round((image.naturalHeight / image.naturalWidth) * width));
    const [, pen] = surface(width, height);
    pen.drawImage(image, 0, 0, width, height);
    const { data } = pen.getImageData(0, 0, width, height);
    const low = [255, 255, 255];
    const high = [0, 0, 0];
    const sum = [0, 0, 0];
    let moved = 0;
    for (let i = 0; i < data.length; i += 4) {
      let difference = 0;
      for (let c = 0; c < 3; c++) {
        const value = data[i + c]!;
        low[c] = Math.min(low[c]!, value);
        high[c] = Math.max(high[c]!, value);
        sum[c] = sum[c]! + value;
        if (before?.length === data.length) difference = Math.max(difference, Math.abs(value - before[i + c]!));
      }
      if (difference > 10) moved++;
    }
    const pixels = data.length / 4;
    const stats: MomentStats = {
      ...(high.every((value, c) => value - low[c]! <= 5) ? { flat: `#${sum.map((value) => hex(value / pixels)).join("")}` } : {}),
      ...(before?.length === data.length ? { changed: Number((moved / pixels).toFixed(3)) } : {}),
    };
    before = data;
    return stats;
  });
}

async function sheet({ pictures, columns, cell, below }: Parameters<CaptureApi["sheet"]>[0]): Promise<SheetResult> {
  const images = await Promise.all(pictures.map(({ url }) => picture(url)));
  const under = below ? await picture(below) : undefined;
  const moments = measureMoments(images);
  if (!cell || !images.length) return { sheet: "", moments };
  const gap = 8;
  const caption = 22;
  const tall = Math.round((images[0]!.naturalHeight / images[0]!.naturalWidth) * cell);
  const across = Math.min(columns, images.length);
  const rows = Math.ceil(images.length / across);
  const top = rows * (tall + caption) + (rows + 1) * gap;
  const [canvas, pen] = surface(Math.max(across * cell + (across + 1) * gap, under?.naturalWidth ?? 0), top + (under?.naturalHeight ?? 0));
  pen.fillStyle = PAPER;
  pen.fillRect(0, 0, canvas.width, canvas.height);
  pen.imageSmoothingQuality = "high";
  images.forEach((image, index) => {
    const x = gap + (index % across) * (cell + gap);
    const y = gap + Math.floor(index / across) * (tall + caption + gap);
    pen.drawImage(image, x, y, cell, tall);
    pen.fillStyle = INK;
    pen.font = `13px ${FONT}`;
    pen.textBaseline = "middle";
    pen.fillText(pictures[index]!.label, x + 2, y + tall + caption / 2, cell - 4);
  });
  if (under) pen.drawImage(under, 0, top);
  return { sheet: canvas.toDataURL("image/jpeg", 0.9), moments };
}

function bytes(base64: string): Uint8Array<ArrayBuffer> {
  const text = atob(base64);
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

async function samples(source: SoundSource): Promise<SoundSamples> {
  if ("pcm" in source) return samplesFromPcm(new Int16Array(bytes(source.pcm).buffer), source.channels, source.sampleRate);
  const context = new OfflineAudioContext(2, 48_000, 48_000);
  const buffer = await context.decodeAudioData(bytes(source.file).buffer);
  return { sampleRate: buffer.sampleRate, channels: Array.from({ length: Math.min(2, buffer.numberOfChannels) }, (_, i) => buffer.getChannelData(i)) };
}

/** Dark blue through magenta to pale yellow, so quiet and loud read apart in greyscale too. */
function heat(level: number): [number, number, number] {
  const stops: Array<[number, number, number]> = [[13, 12, 24], [64, 18, 105], [152, 45, 124], [226, 92, 88], [252, 170, 96], [252, 246, 190]];
  const at = Math.min(0.9999, Math.max(0, level)) * (stops.length - 1);
  const from = stops[Math.floor(at)]!;
  const to = stops[Math.floor(at) + 1]!;
  return from.map((value, c) => value + (to[c]! - value) * (at % 1)) as [number, number, number];
}

function timeStep(seconds: number): number {
  return [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 30, 60].find((step) => seconds / step <= 10) ?? 120;
}

async function hear({ source, title, lanes = [] }: Parameters<CaptureApi["hear"]>[0]): Promise<SoundResult> {
  const sound = await samples(source);
  const spectra = spectrogram(sound);
  const facts = measureSound(sound, spectra);
  const seconds = (sound.channels[0]?.length ?? 0) / sound.sampleRate;

  const left = 52;
  const width = 760;
  const waveTop = 30;
  const waveTall = 110;
  const heatTop = waveTop + waveTall + 14;
  const heatTall = 190;
  const lanesTop = heatTop + heatTall + 34;
  const laneTall = 34;
  const [canvas, pen] = surface(left + width + 14, heatTop + heatTall + 30 + (lanes.length ? lanes.length * laneTall + 10 : 0));
  pen.fillStyle = PAPER;
  pen.fillRect(0, 0, canvas.width, canvas.height);
  pen.textBaseline = "middle";
  pen.font = `13px ${FONT}`;
  pen.fillStyle = INK;
  pen.fillText(title, left, 15, width);

  // Waveform: one column of pixels per slice, from its lowest sample to its highest.
  const middle = waveTop + waveTall / 2;
  pen.fillStyle = "#26262a";
  pen.fillRect(left, waveTop, width, waveTall);
  pen.fillStyle = "#4daafc";
  for (let x = 0; x < width; x++) {
    let low = 0;
    let high = 0;
    for (const channel of sound.channels) {
      const end = Math.floor(((x + 1) / width) * channel.length);
      for (let i = Math.floor((x / width) * channel.length); i < end; i++) {
        if (channel[i]! < low) low = channel[i]!;
        if (channel[i]! > high) high = channel[i]!;
      }
    }
    pen.fillRect(left + x, middle - high * (waveTall / 2), 1, Math.max(1, (high - low) * (waveTall / 2)));
  }

  // Spectrogram on a pitch-like scale, 70 dB from quiet to loud.
  const lowest = 40;
  const highest = Math.min(18_000, sound.sampleRate / 2);
  const image = pen.createImageData(width, heatTall);
  const columns = spectra.columns.length;
  let loudest = 1e-12;
  for (const column of spectra.columns) for (const power of column) if (power > loudest) loudest = power;
  for (let y = 0; y < heatTall; y++) {
    const hz = lowest * (highest / lowest) ** (1 - y / heatTall);
    const upper = lowest * (highest / lowest) ** (1 - (y - 1) / heatTall);
    const from = Math.min(spectra.bins - 1, Math.floor(hz / spectra.hzPerBin));
    const to = Math.min(spectra.bins - 1, Math.max(from, Math.floor(upper / spectra.hzPerBin)));
    for (let x = 0; x < width; x++) {
      const column = spectra.columns[Math.min(columns - 1, Math.floor((x / width) * columns))]!;
      let power = 0;
      for (let bin = from; bin <= to; bin++) power = Math.max(power, column[bin]!);
      const [r, g, b] = heat(1 + (10 * Math.log10(power / loudest + 1e-12)) / 70);
      const at = (y * width + x) * 4;
      image.data[at] = r;
      image.data[at + 1] = g;
      image.data[at + 2] = b;
      image.data[at + 3] = 255;
    }
  }
  pen.putImageData(image, left, heatTop);

  pen.font = `11px ${FONT}`;
  pen.fillStyle = QUIET;
  pen.textAlign = "right";
  for (const hz of [60, 250, 1_000, 4_000, 12_000]) {
    if (hz > highest) continue;
    const y = heatTop + heatTall * (1 - Math.log(hz / lowest) / Math.log(highest / lowest));
    pen.fillText(hz >= 1_000 ? `${hz / 1_000} kHz` : `${hz} Hz`, left - 6, y);
  }
  pen.textAlign = "center";
  const step = timeStep(seconds);
  for (let t = 0; t <= seconds + 1e-6; t += step) {
    const x = left + (t / seconds) * width;
    pen.fillRect(Math.min(left + width - 1, x), heatTop + heatTall, 1, 4);
    pen.fillText(`${Number(t.toFixed(2))}s`, Math.min(left + width - 6, x), heatTop + heatTall + 14);
  }
  pen.fillStyle = "#ffffff";
  for (const onset of facts.onsets) pen.fillRect(left + (onset / seconds) * width, heatTop - 8, 1, 6);
  const loudestLane = Math.max(0.001, ...lanes.flatMap((lane) => lane.peaks));
  lanes.forEach((lane, index) => {
    const top = lanesTop + index * laneTall;
    const from = left + (lane.at / seconds) * width;
    const wide = Math.max(2, (lane.seconds / seconds) * width);
    pen.fillStyle = "#26262a";
    pen.fillRect(left, top, width, laneTall - 6);
    pen.fillStyle = "#4daafc";
    lane.peaks.forEach((peak, slice) => {
      const height = Math.max(1, (peak / loudestLane) * (laneTall - 8));
      pen.fillRect(from + (slice / lane.peaks.length) * wide, top + (laneTall - 6 - height) / 2, Math.max(0.5, wide / lane.peaks.length), height);
    });
    pen.font = `11px ${FONT}`;
    pen.textAlign = "left";
    const words = pen.measureText(lane.name).width + 8;
    const beside = from - words >= left ? from - words : from + wide + words <= left + width ? from + wide : undefined;
    const x = beside ?? Math.min(from, left + width - words);
    if (beside === undefined) {
      // No room next to the waveform, so over it, on its own ground.
      pen.fillStyle = "rgba(27,27,28,0.8)";
      pen.fillRect(x, top, words, 15);
    }
    pen.fillStyle = INK;
    pen.fillText(lane.name, x + 4, beside === undefined ? top + 8 : top + (laneTall - 6) / 2);
  });
  return { facts, picture: canvas.toDataURL("image/png") };
}

(window as unknown as { __capture: CaptureApi }).__capture = { sheet, hear };
