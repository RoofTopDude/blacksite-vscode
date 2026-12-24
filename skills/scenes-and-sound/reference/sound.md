# Sound

Sounds are Web Audio nodes ending in `out`, with times measured from the start of the sound itself.
They are rendered rather than performed, so a two-minute piece takes a moment.

## Effects made in code

Most effects are a few layers: a short click that says when it happened, a body that says what it
is, and a tail that says where. Give the function parameters, and one module makes a whole family.

```ts
// .blacksite/library/sfx.ts
/** Sound effects built in code: `impact`, `whoosh`, `blip`. Every one takes (context, out, options). */

/** White noise that is the same on every render. */
export function noise(context: BaseAudioContext, seconds: number, seed = 1): AudioBufferSourceNode {
  const buffer = context.createBuffer(1, Math.ceil(seconds * context.sampleRate), context.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    data[i] = seed / 2147483648 - 1;
  }
  const source = context.createBufferSource();
  source.buffer = buffer;
  return source;
}

/** A level that jumps to `peak` and dies away. Exponential, which is how struck things sound. */
export function decay(context: BaseAudioContext, at: number, peak: number, seconds: number, attack = 0.003): GainNode {
  const level = context.createGain();
  level.gain.setValueAtTime(0.0001, at);
  level.gain.exponentialRampToValueAtTime(peak, at + attack);
  level.gain.exponentialRampToValueAtTime(0.0001, at + attack + seconds);
  return level;
}

/** Something hit. `weight` 0-1 is how heavy, `hard` 0-1 how bright. */
export function impact(context: BaseAudioContext, out: AudioNode, { at = 0, weight = 0.5, hard = 0.5 } = {}): void {
  const body = context.createOscillator();
  const deep = 170 - 120 * weight;
  body.frequency.setValueAtTime(deep * 2.6, at);
  body.frequency.exponentialRampToValueAtTime(deep, at + 0.07);
  body.connect(decay(context, at, 0.7, 0.16 + 0.5 * weight)).connect(out);
  body.start(at);
  body.stop(at + 1);

  const click = noise(context, 0.12);
  const tone = context.createBiquadFilter();
  tone.type = "bandpass";
  tone.frequency.value = 700 + 4_500 * hard;
  tone.Q.value = 0.8;
  click.connect(tone).connect(decay(context, at, 0.35 + 0.4 * hard, 0.03 + 0.05 * hard, 0.001)).connect(out);
  click.start(at);
}

/** Something passing. It is loudest at `peak`, as a share of its length. */
export function whoosh(context: BaseAudioContext, out: AudioNode, { at = 0, seconds = 0.7, low = 250, high = 2_600, peak = 0.55 } = {}): void {
  const air = noise(context, seconds, 5);
  const tone = context.createBiquadFilter();
  tone.type = "bandpass";
  tone.Q.value = 1.4;
  tone.frequency.setValueAtTime(low, at);
  tone.frequency.exponentialRampToValueAtTime(high, at + seconds * peak);
  tone.frequency.exponentialRampToValueAtTime(low * 1.3, at + seconds);
  const level = context.createGain();
  level.gain.setValueAtTime(0, at);
  level.gain.linearRampToValueAtTime(0.9, at + seconds * peak);
  level.gain.linearRampToValueAtTime(0, at + seconds);
  air.connect(tone).connect(level).connect(out);
  air.start(at);
}

/** An interface sound: one short tone after another. */
export function blip(context: BaseAudioContext, out: AudioNode, { at = 0, notes = [660, 990], gap = 0.07 } = {}): void {
  notes.forEach((frequency, index) => {
    const tone = context.createOscillator();
    tone.type = "triangle";
    tone.frequency.value = frequency;
    const start = at + index * gap;
    tone.connect(decay(context, start, 0.4, 0.14)).connect(out);
    tone.start(start);
    tone.stop(start + 0.3);
  });
}
```

`noise` has the length it is asked for, and an oscillator goes on until `stop`. Give `decay` a tail
that fits inside the track, or it is cut off with a click.

## Several to choose between

```ts
import { sound } from "blacksite/stage";
import { impact } from "library/sfx";

sound({
  snippets: [
    { name: "Wooden", duration: 0.7, render: (context, out) => impact(context, out, { weight: 0.3, hard: 0.35 }) },
    { name: "Stone", duration: 0.9, render: (context, out) => impact(context, out, { weight: 0.7, hard: 0.8 }) },
    { name: "Buried", duration: 1.1, render: (context, out) => impact(context, out, { weight: 1, hard: 0.05 }) },
  ],
});
```

On a card, one option each is better when the user is to pick one: a click chooses, and the choice
is recorded against that sound. Snippets suit a group that belongs together, such as every footstep
of one character, or three candidates inside a single option.

## Several at once

```ts
import { sound } from "blacksite/stage";
import { impact, noise, whoosh } from "library/sfx";

sound({
  duration: 8,
  tracks: [
    {
      name: "Wind", gain: 0.32, fadeIn: 1.5, fadeOut: 2,
      render(context, out) {
        const air = noise(context, 8, 3);
        const tone = context.createBiquadFilter();
        tone.type = "lowpass";
        tone.frequency.value = 500;
        const gusts = context.createOscillator();
        gusts.frequency.value = 0.21;
        const reach = context.createGain();
        reach.gain.value = 240;
        gusts.connect(reach).connect(tone.frequency);
        air.connect(tone).connect(out);
        air.start(0);
        gusts.start(0);
      },
    },
    { name: "Door swings", at: 2.2, duration: 0.9, pan: -0.35, gain: 0.7, render: (context, out) => whoosh(context, out, { seconds: 0.9, low: 140, high: 900 }) },
    { name: "Door shuts", at: 3, duration: 1.2, pan: -0.35, render: (context, out) => impact(context, out, { weight: 0.85, hard: 0.4 }) },
    { name: "Echo", at: 3.18, duration: 1.4, pan: 0.5, gain: 0.25, render: (context, out) => impact(context, out, { weight: 0.95, hard: 0.05 }) },
  ],
  master(context, input, out) {
    const hold = context.createDynamicsCompressor();
    hold.threshold.value = -14;
    hold.ratio.value = 3;
    input.connect(hold).connect(out);
  },
});
```

`stage` takes the same `tracks` and `master`, which puts the soundtrack under the picture: give a
track the `at` of what it belongs to. A finished effect can go in as a file instead:

    import door from "./assets/sfx/door.wav";
    …
    { name: "Door", src: door, at: 3, rate: 0.9, fadeOut: 0.2 }

`rate` changes speed and pitch together, `from` starts part-way in, and `loop` repeats for as long
as `duration` says.

## Room and music

- **A room:** a `ConvolverNode` whose buffer is noise dying away over one or two seconds. Mix a
  little of it under the dry sound; at full level everything moves to the far end of a hall.
- **Music:** work out the length of a beat from the tempo, and schedule each note at a multiple of
  it, one track per instrument. A plucked or struck note is `decay`; a pad is two or three
  detuned oscillators through a low-pass filter, with a slow fade in.
- **Repetition:** the same footstep twice sounds like a machine. Vary the seed, the weight and the
  gain a little on each one.

## Reading the measurements

- `problems` names what is certainly wrong: clipping, silence, one side cancelling the other.
- `peakDb` at 0 is distortion: turn the tracks down, or put a compressor in `master`. Finished
  effects usually peak between -6 and -1.
- `loudnessLufs` is how loud it seems. Effects that belong together should be within about 3 of each
  other, unless one is meant to stand out.
- `silentBefore` on an effect is a delay the user will feel. It should start with the action.
- `onsets` are the moments something new starts, which is how to check a sound against a picture:
  the shot's own times should be among them.
- `balance` is where the energy is, from `sub` to `air`.
- On the spectrogram, time runs across and pitch upwards. An impact is a bright column with a low
  tail, a whoosh a hump, a pure tone a single line. A sound with nothing below about 150 Hz has no
  weight, and one with nothing above about 3 kHz sounds muffled.
