/** What the encoder and the cutter share: the finished file, held until the host has read it. */

let file: Uint8Array<ArrayBuffer> | undefined;

export function keepFile(made: ArrayBuffer): number {
  file = new Uint8Array(made);
  return file.byteLength;
}

export const dropFile = (): void => { file = undefined; };

function base64(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

export function read({ from, length }: { from: number; length: number }): string {
  return base64(file?.subarray(from, from + length) ?? new Uint8Array());
}

/** About 0.14 bits per pixel: visually clean for rendered scenes, which compress well. */
export const videoBitrate = (width: number, height: number, fps: number): number => Math.round(Math.min(60e6, Math.max(2e6, width * height * fps * 0.14)));

/** Interleaved 16-bit samples in base64. */
export function pcmOf(sound: AudioBuffer): { sampleRate: number; channels: number; data: string } {
  const { numberOfChannels: channels, length, sampleRate } = sound;
  const samples = new Int16Array(length * channels);
  for (let channel = 0; channel < channels; channel++) {
    const data = sound.getChannelData(channel);
    for (let at = 0; at < length; at++) samples[at * channels + channel] = Math.max(-1, Math.min(1, data[at]!)) * 0x7fff;
  }
  return { sampleRate, channels, data: base64(new Uint8Array(samples.buffer)) };
}
