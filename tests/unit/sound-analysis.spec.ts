import { describe, expect, it } from "vitest";
import { listeningCopy, measureSound, startsLate, samplesFromPcm, wavFile, type SoundSamples } from "../../src/shared/sound-analysis.js";

const RATE = 48_000;
function tone(seconds: number, at: (t: number) => number, right?: (t: number) => number): SoundSamples {
  const make = (value: (t: number) => number) => Float32Array.from({ length: Math.round(seconds * RATE) }, (_, i) => value(i / RATE));
  return { sampleRate: RATE, channels: [make(at), make(right ?? at)] };
}
/** Fades both ends, so a tone is not also reported as cut off. */
const eased = (t: number, seconds: number): number => Math.min(1, t * 50, (seconds - t) * 50);

describe("a copy for a model to listen to", () => {
  it("keeps the sound, in one channel at half the rate", () => {
    const pcm = new Int16Array(RATE * 2 * 2);
    for (let i = 0; i < RATE * 2; i++) { pcm[i * 2] = Math.round(12_000 * Math.sin((2 * Math.PI * 440 * i) / RATE)); pcm[i * 2 + 1] = pcm[i * 2]!; }
    const wav = Buffer.from(listeningCopy(pcm, 2, RATE));
    expect([wav.readUInt16LE(22), wav.readUInt32LE(24), wav.length]).toEqual([1, RATE / 2, 44 + RATE * 2]);
    const heard = measureSound(samplesFromPcm(new Int16Array(wav.buffer.slice(wav.byteOffset + 44, wav.byteOffset + wav.length)), 1, RATE / 2));
    expect(heard.pitchHz!.start).toBeCloseTo(440, -1);
    expect(heard.peakDb).toBeCloseTo(20 * Math.log10(12_000 / 32_768), 0);
  });

  it("stops at a minute and a half", () => {
    expect(listeningCopy(new Int16Array(24_000 * 100), 1, 24_000).length).toBe(44 + 24_000 * 90 * 2);
  });
});

describe("measuring a sound", () => {
  it("says a silent sound is silent, and why that usually happens", () => {
    const facts = measureSound(tone(1, () => 0));
    expect(facts.peakDb).toBe(-Infinity);
    expect(facts.problems.join(" ")).toMatch(/silent/);
  });

  it("reads level, loudness and pitch of a steady tone", () => {
    const facts = measureSound(tone(2, (t) => 0.5 * eased(t, 2) * Math.sin(2 * Math.PI * 440 * t)));
    expect(facts.peakDb).toBeCloseTo(-6, 0);
    // A stereo sine at -6 dBFS: -3.01 (RMS) -6.02 (level) +3.01 (two channels) and nearly no weighting at 440 Hz.
    expect(facts.loudnessLufs).toBeGreaterThan(-8);
    expect(facts.loudnessLufs).toBeLessThan(-5);
    for (const hz of Object.values(facts.pitchHz!)) expect(Math.abs(hz - 440)).toBeLessThan(6);
    expect(facts.balance.mid).toBeGreaterThan(0.95);
    expect(facts.stereoMatch).toBe(1);
    expect(facts.problems).toEqual([]);
  });

  it("matches the reference level: a 997 Hz full-scale sine on one channel is -3.01 LUFS", () => {
    const facts = measureSound(tone(3, (t) => Math.sin(2 * Math.PI * 997 * t) * 0.998, () => 0));
    expect(facts.loudnessLufs).toBeCloseTo(-3, 0);
  });

  it("follows a falling pitch", () => {
    let phase = 0;
    const facts = measureSound(tone(1, (t) => {
      phase += (2 * Math.PI * (880 * (110 / 880) ** t)) / RATE / 2;
      return 0.4 * eased(t, 1) * Math.sin(phase);
    }));
    expect(facts.pitchHz!.start).toBeGreaterThan(facts.pitchHz!.middle);
    expect(facts.pitchHz!.middle).toBeGreaterThan(facts.pitchHz!.end);
  });

  it("finds where things start and what comes before them", () => {
    const hit = (t: number, at: number) => (t < at ? 0 : Math.exp(-(t - at) * 18) * Math.sin(2 * Math.PI * 200 * (t - at)));
    const facts = measureSound(tone(2, (t) => 0.6 * (hit(t, 0.5) + hit(t, 1) + hit(t, 1.5))));
    expect(facts.onsets).toHaveLength(3);
    [0.5, 1, 1.5].forEach((at, i) => expect(Math.abs(facts.onsets[i]! - at)).toBeLessThan(0.05));
    expect(facts.silentBefore).toBeCloseTo(0.5, 1);
    expect(startsLate(facts)).toMatch(/Nothing is heard for the first 0\.5/);
    expect(facts.problems).toEqual([]);
  });

  it("reports clipping, an abrupt end, and channels that cancel", () => {
    const loud = measureSound(tone(0.5, (t) => Math.max(-1, Math.min(1, 3 * Math.sin(2 * Math.PI * 100 * t)))));
    expect(loud.problems.join(" ")).toMatch(/clips/);
    const cut = measureSound(tone(0.5, (t) => 0.5 * Math.cos(2 * Math.PI * 100 * t)));
    expect(cut.problems.join(" ")).toMatch(/cut off/);
    const opposed = measureSound(tone(0.5, (t) => 0.3 * eased(t, 0.5) * Math.sin(2 * Math.PI * 300 * t), (t) => -0.3 * eased(t, 0.5) * Math.sin(2 * Math.PI * 300 * t)));
    expect(opposed.stereoMatch).toBe(-1);
    expect(opposed.problems.join(" ")).toMatch(/cancel/);
  });

  it("round-trips samples through a WAV header", () => {
    const pcm = Int16Array.from([0, 16_384, -16_384, 32_767]);
    const file = wavFile(new Uint8Array(pcm.buffer), 2, RATE);
    expect(Buffer.from(file.subarray(0, 4)).toString()).toBe("RIFF");
    expect(new DataView(file.buffer).getUint32(40, true)).toBe(8);
    expect(samplesFromPcm(pcm, 2, RATE).channels[1]![0]).toBeCloseTo(0.5, 2);
  });
});
