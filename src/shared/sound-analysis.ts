/**
 * Measures a sound, so an agent that cannot hear can still tell whether it came out right.
 *
 * Writing a synth patch blind goes wrong in a handful of ordinary ways: it is silent because an
 * envelope never opened, it clips, it starts late, it is cut off before its tail, it was meant to
 * fall in pitch and rises. All of those are plain in the samples. The numbers here are the ones
 * that answer "did I build what I meant to", in units a prompt can reason about.
 *
 * Pure arithmetic on samples: it runs in the headless page that renders the sound and under test.
 */

export interface SoundSamples {
  sampleRate: number;
  /** One array per channel, -1 to 1. */
  channels: Float32Array[];
}

export interface SoundFacts {
  seconds: number;
  channels: number;
  /** Highest sample, in dB below full scale. */
  peakDb: number;
  /** Integrated loudness (ITU-R BS.1770, gated), in LUFS. Music sits near -14, dialogue near -16. */
  loudnessLufs?: number;
  /** Silence before the sound starts and after it has died away, in seconds. */
  silentBefore: number;
  silentAfter: number;
  /** Share of the energy in each range, adding up to about 1. */
  balance: { sub: number; low: number; mid: number; high: number; air: number };
  /** Moments something new starts, in seconds. */
  onsets: number[];
  /** The pitch it is heard at, for a sound that has one: at the start, half way and the end. */
  pitchHz?: { start: number; middle: number; end: number };
  /** Left and right: 1 is mono, 0 unrelated, below 0 cancels out on one speaker. */
  stereoMatch?: number;
  /** What is probably wrong with it. */
  problems: string[];
}

const SILENT_DB = -60;
const FFT_SIZE = 2048;

const db = (amplitude: number): number => (amplitude > 0 ? 20 * Math.log10(amplitude) : -Infinity);
const round = (value: number, places: number): number => Number(value.toFixed(places));

/** In-place radix-2 FFT. Both arrays must be the same power of two in length. */
export function fft(real: Float32Array, imaginary: Float32Array): void {
  const size = real.length;
  for (let i = 1, j = 0; i < size; i++) {
    let bit = size >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const r = real[i]!; real[i] = real[j]!; real[j] = r;
      const m = imaginary[i]!; imaginary[i] = imaginary[j]!; imaginary[j] = m;
    }
  }
  for (let length = 2; length <= size; length <<= 1) {
    const angle = (-2 * Math.PI) / length;
    const stepReal = Math.cos(angle);
    const stepImaginary = Math.sin(angle);
    const half = length >> 1;
    for (let start = 0; start < size; start += length) {
      let turnReal = 1;
      let turnImaginary = 0;
      for (let k = start; k < start + half; k++) {
        const r = real[k + half]! * turnReal - imaginary[k + half]! * turnImaginary;
        const m = real[k + half]! * turnImaginary + imaginary[k + half]! * turnReal;
        real[k + half] = real[k]! - r;
        imaginary[k + half] = imaginary[k]! - m;
        real[k] = real[k]! + r;
        imaginary[k] = imaginary[k]! + m;
        const next = turnReal * stepReal - turnImaginary * stepImaginary;
        turnImaginary = turnReal * stepImaginary + turnImaginary * stepReal;
        turnReal = next;
      }
    }
  }
}

function mixDown({ channels }: SoundSamples): Float32Array {
  if (channels.length === 1) return channels[0]!;
  const mixed = new Float32Array(channels[0]?.length ?? 0);
  for (const channel of channels) for (let i = 0; i < mixed.length; i++) mixed[i] = mixed[i]! + channel[i]! / channels.length;
  return mixed;
}

export interface Spectrogram {
  /** One spectrum per column, as power, `bins` long. */
  columns: Float32Array[];
  bins: number;
  hzPerBin: number;
  /** Seconds between columns. */
  every: number;
}

export function spectrogram(sound: SoundSamples, maxColumns = 720): Spectrogram {
  const mono = mixDown(sound);
  const hop = Math.max(FFT_SIZE / 4, Math.ceil(mono.length / maxColumns));
  const window = Float32Array.from({ length: FFT_SIZE }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FFT_SIZE));
  const columns: Float32Array[] = [];
  const real = new Float32Array(FFT_SIZE);
  const imaginary = new Float32Array(FFT_SIZE);
  for (let center = 0; center < mono.length; center += hop) {
    const start = center - FFT_SIZE / 2;
    for (let i = 0; i < FFT_SIZE; i++) real[i] = (mono[start + i] ?? 0) * window[i]!;
    imaginary.fill(0);
    fft(real, imaginary);
    const power = new Float32Array(FFT_SIZE / 2);
    for (let i = 0; i < power.length; i++) power[i] = (real[i]! ** 2 + imaginary[i]! ** 2) / (FFT_SIZE / 4) ** 2;
    columns.push(power);
  }
  return { columns, bins: FFT_SIZE / 2, hzPerBin: sound.sampleRate / FFT_SIZE, every: hop / sound.sampleRate };
}

/** The two filters of BS.1770's K-weighting, designed for any sample rate. */
function kWeighting(rate: number): Array<{ b: [number, number, number]; a: [number, number] }> {
  const shelf = (() => {
    const K = Math.tan((Math.PI * 1681.974450955533) / rate);
    const Q = 0.7071752369554196;
    const Vh = 10 ** (3.999843853973347 / 20);
    const Vb = Vh ** 0.4996667741545416;
    const a0 = 1 + K / Q + K * K;
    return {
      b: [(Vh + (Vb * K) / Q + K * K) / a0, (2 * (K * K - Vh)) / a0, (Vh - (Vb * K) / Q + K * K) / a0] as [number, number, number],
      a: [(2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0] as [number, number],
    };
  })();
  const highpass = (() => {
    const K = Math.tan((Math.PI * 38.13547087602444) / rate);
    const Q = 0.5003270373238773;
    const a0 = 1 + K / Q + K * K;
    return { b: [1, -2, 1] as [number, number, number], a: [(2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0] as [number, number] };
  })();
  return [shelf, highpass];
}

/** Integrated loudness, or undefined when there is too little sound to gate. */
export function loudness({ channels, sampleRate }: SoundSamples): number | undefined {
  const length = channels[0]?.length ?? 0;
  const block = Math.min(length, Math.round(0.4 * sampleRate));
  if (block < sampleRate * 0.02) return undefined;
  const hop = Math.max(1, Math.round(block / 4));
  const energies = new Float64Array(Math.floor((length - block) / hop) + 1);
  for (const channel of channels) {
    const running = new Float64Array(length + 1);
    const state = kWeighting(sampleRate).map((filter) => ({ ...filter, x1: 0, x2: 0, y1: 0, y2: 0 }));
    for (let i = 0; i < length; i++) {
      let value = channel[i]!;
      for (const s of state) {
        const y = s.b[0] * value + s.b[1] * s.x1 + s.b[2] * s.x2 - s.a[0] * s.y1 - s.a[1] * s.y2;
        s.x2 = s.x1; s.x1 = value; s.y2 = s.y1; s.y1 = y;
        value = y;
      }
      running[i + 1] = running[i]! + value * value;
    }
    for (let i = 0; i < energies.length; i++) energies[i] = energies[i]! + (running[i * hop + block]! - running[i * hop]!) / block;
  }
  const level = (energy: number): number => -0.691 + 10 * Math.log10(energy);
  const mean = (list: number[]): number => list.reduce((sum, energy) => sum + energy, 0) / list.length;
  const audible = [...energies].filter((energy) => energy > 0 && level(energy) > -70);
  if (!audible.length) return undefined;
  const gate = level(mean(audible)) - 10;
  const kept = audible.filter((energy) => level(energy) > gate);
  return level(mean(kept.length ? kept : audible));
}

/** The fundamental of a short stretch, or undefined when it has no clear pitch. */
function pitchAt(mono: Float32Array, sampleRate: number, center: number): number | undefined {
  // Halving the rate twice keeps every fundamental of interest and makes the search quick.
  const skip = Math.max(1, Math.floor(sampleRate / 12_000));
  const rate = sampleRate / skip;
  const size = 1024;
  const start = center - (size * skip);
  const slice = new Float32Array(size * 2);
  let energy = 0;
  for (let i = 0; i < slice.length; i++) {
    let sum = 0;
    for (let k = 0; k < skip; k++) sum += mono[start + i * skip + k] ?? 0;
    slice[i] = sum / skip;
    energy += slice[i]! ** 2;
  }
  if (energy / slice.length < 10 ** (SILENT_DB / 10)) return undefined;
  const shortest = Math.floor(rate / 2_400);
  const longest = Math.min(size, Math.floor(rate / 32));
  const difference = new Float32Array(longest + 2);
  let sum = 0;
  difference[0] = 1;
  for (let lag = 1; lag <= longest + 1; lag++) {
    let total = 0;
    for (let i = 0; i < size; i++) total += (slice[i]! - (slice[i + lag] ?? 0)) ** 2;
    sum += total;
    difference[lag] = sum > 0 ? (total * lag) / sum : 1;
  }
  for (let lag = Math.max(2, shortest); lag <= longest; lag++) {
    if (difference[lag]! > 0.15) continue;
    while (lag < longest && difference[lag + 1]! < difference[lag]!) lag++;
    const before = difference[lag - 1]!;
    const here = difference[lag]!;
    const after = difference[lag + 1]!;
    const bend = before - 2 * here + after;
    return rate / (lag + (bend !== 0 ? (0.5 * (before - after)) / bend : 0));
  }
  return undefined;
}

function findOnsets(spectra: Spectrogram): number[] {
  const { columns, every } = spectra;
  const flux = columns.map((column, at) => {
    const before = columns[at - 1];
    let rise = 0;
    for (let bin = 1; bin < column.length; bin++) rise += Math.max(0, Math.sqrt(column[bin]!) - Math.sqrt(before?.[bin] ?? 0));
    return rise;
  });
  const strongest = Math.max(...flux, 0);
  if (!(strongest > 0)) return [];
  const around = Math.max(1, Math.round(0.06 / every));
  const onsets: number[] = [];
  flux.forEach((value, at) => {
    if (value < strongest * 0.12) return;
    for (let i = Math.max(0, at - around); i <= Math.min(flux.length - 1, at + around); i++) {
      if (flux[i]! > value || (flux[i] === value && i < at)) return;
    }
    let level = 0;
    const from = Math.max(0, at - around * 3);
    for (let i = from; i < at; i++) level += flux[i]! / (at - from);
    if (value > level * 1.6) onsets.push(round(at * every, 2));
  });
  return onsets.slice(0, 32);
}

export function measureSound(sound: SoundSamples, spectra = spectrogram(sound)): SoundFacts {
  const { channels, sampleRate } = sound;
  const length = channels[0]?.length ?? 0;
  const seconds = length / sampleRate;
  const floor = 10 ** (SILENT_DB / 20);
  let peak = 0;
  let first = length;
  let last = -1;
  let clipped = 0;
  for (const channel of channels) {
    let run = 0;
    for (let i = 0; i < length; i++) {
      const size = Math.abs(channel[i]!);
      if (size > peak) peak = size;
      if (size > floor) { if (i < first) first = i; if (i > last) last = i; }
      run = size >= 0.999 ? run + 1 : 0;
      if (run >= 3) clipped++;
    }
  }
  const problems: string[] = [];
  const empty = { sub: 0, low: 0, mid: 0, high: 0, air: 0 };
  if (last < 0) {
    return {
      seconds: round(seconds, 3), channels: channels.length, peakDb: -Infinity, silentBefore: round(seconds, 3), silentAfter: 0,
      balance: empty, onsets: [],
      problems: ["It is silent. Usually a gain that never rises above 0, a source that was never started, or nothing connected to `out`."],
    };
  }

  const balance = { ...empty };
  let energy = 0;
  for (const column of spectra.columns) {
    for (let bin = 1; bin < column.length; bin++) {
      const hz = bin * spectra.hzPerBin;
      const power = column[bin]!;
      energy += power;
      balance[hz < 60 ? "sub" : hz < 250 ? "low" : hz < 2_000 ? "mid" : hz < 6_000 ? "high" : "air"] += power;
    }
  }
  for (const key of Object.keys(balance) as Array<keyof typeof balance>) balance[key] = energy > 0 ? round(balance[key] / energy, 2) : 0;

  const mono = mixDown(sound);
  const pitches: number[] = [];
  const looks = 24;
  for (let i = 0; i < looks; i++) {
    const pitch = pitchAt(mono, sampleRate, Math.round(first + ((i + 0.5) / looks) * (last - first)));
    if (pitch) pitches.push(pitch);
  }
  const silentBefore = first / sampleRate;
  const silentAfter = (length - 1 - last) / sampleRate;

  let stereoMatch: number | undefined;
  if (channels.length >= 2) {
    let both = 0;
    let left = 0;
    let right = 0;
    for (let i = 0; i < length; i++) {
      both += channels[0]![i]! * channels[1]![i]!;
      left += channels[0]![i]! ** 2;
      right += channels[1]![i]! ** 2;
    }
    stereoMatch = left > 0 && right > 0 ? round(both / Math.sqrt(left * right), 2) : 0;
  }

  if (clipped > 0) problems.push(`It clips: the signal is held at full scale ${clipped} times over. Lower the gain, or put a compressor before \`out\`.`);
  else if (peak < 0.03) problems.push(`It is very quiet: the loudest sample is ${round(db(peak), 1)} dB.`);
  const edge = Math.max(1, Math.round(0.001 * sampleRate));
  const levelNear = (from: number): number => {
    let most = 0;
    for (const channel of channels) for (let i = Math.max(0, from); i < Math.min(length, from + edge); i++) most = Math.max(most, Math.abs(channel[i]!));
    return most;
  };
  const end = levelNear(length - edge);
  if (end > 0.02 && end > peak * 0.1) problems.push(`It is cut off while still sounding (${round(db(end), 0)} dB at the end), which is heard as a click. Fade the tail out or lengthen \`duration\`.`);
  if (stereoMatch !== undefined && stereoMatch < -0.3) problems.push("Left and right largely cancel out, so it will nearly vanish on a single speaker.");

  const lufs = loudness(sound);
  return {
    seconds: round(seconds, 3),
    channels: channels.length,
    peakDb: round(db(peak), 1),
    ...(lufs !== undefined ? { loudnessLufs: round(lufs, 1) } : {}),
    silentBefore: round(silentBefore, 3),
    silentAfter: round(silentAfter, 3),
    balance,
    onsets: findOnsets(spectra),
    ...(pitches.length >= looks * 0.4
      ? { pitchHz: { start: Math.round(pitches[0]!), middle: Math.round(pitches[pitches.length >> 1]!), end: Math.round(pitches[pitches.length - 1]!) } }
      : {}),
    ...(stereoMatch !== undefined ? { stereoMatch } : {}),
    problems,
  };
}

/** Dead air before a sound effect puts it out of step with whatever triggers it. A soundtrack may
 *  open quietly on purpose, so whoever knows which this is decides whether to ask. */
export function startsLate({ silentBefore, seconds }: SoundFacts): string | undefined {
  return silentBefore > 0.15 && silentBefore > seconds * 0.05 && silentBefore < seconds ? `Nothing is heard for the first ${round(silentBefore, 2)} s.` : undefined;
}

/** Interleaved 16-bit samples, as the preview runtime hands them over. */
export function samplesFromPcm(pcm: Int16Array, channels: number, sampleRate: number): SoundSamples {
  const length = Math.floor(pcm.length / channels);
  return {
    sampleRate,
    channels: Array.from({ length: channels }, (_, channel) => Float32Array.from({ length }, (_unused, i) => pcm[i * channels + channel]! / 32_768)),
  };
}

/** The longest a preview is played to a model. It is a sketch to judge, not a recording to keep. */
const LISTENING_SECONDS = 90;

/** The sound as a small WAV for a model to listen to: one channel at no more than 24 kHz, which is
 *  all that models hear, and a quarter of the size of a stereo mix. */
export function listeningCopy(pcm: Int16Array, channels: number, sampleRate: number): Uint8Array {
  const step = Math.max(1, Math.round(sampleRate / 24_000));
  const rate = Math.round(sampleRate / step);
  const length = Math.min(Math.floor(pcm.length / channels / step), LISTENING_SECONDS * rate);
  const out = new Int16Array(length);
  const per = step * channels;
  for (let i = 0; i < length; i++) {
    let sum = 0;
    for (let j = 0; j < per; j++) sum += pcm[i * per + j]!;
    out[i] = Math.round(sum / per);
  }
  return wavFile(new Uint8Array(out.buffer), 1, rate);
}

/** A WAV file holding interleaved 16-bit samples. */
export function wavFile(pcm: Uint8Array, channels: number, sampleRate: number): Uint8Array {
  const out = new Uint8Array(44 + pcm.byteLength);
  const view = new DataView(out.buffer);
  const text = (at: number, value: string): void => { for (let i = 0; i < value.length; i++) out[at + i] = value.charCodeAt(i); };
  text(0, "RIFF");
  view.setUint32(4, 36 + pcm.byteLength, true);
  text(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, pcm.byteLength, true);
  out.set(pcm, 44);
  return out;
}
