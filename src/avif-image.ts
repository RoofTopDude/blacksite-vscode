// AVIF decoding on every OS. Jimp and libheif's WASM build both decline AV1, so an AVIF attachment
// used to work only on macOS, through `sips`. `@jsquash/avif` is libavif compiled to WASM.

import { loadWasmDecoder, type ImageDecoder, type WasmImageCodec } from "./webp-image.js";

let decoder: Promise<ImageDecoder | null> | undefined;

/** An ISO media file that names AVIF in its `ftyp` box. Some encoders give the general HEIF brand first
 *  and AVIF among the compatible ones. */
function isAvif(bytes: Buffer): boolean {
  return bytes.length >= 16 && bytes.toString("latin1", 4, 8) === "ftyp"
    && /avi[fs]/.test(bytes.toString("latin1", 8, Math.min(bytes.readUInt32BE(0), bytes.length)));
}

/** Decode an AVIF buffer to raw RGBA pixels, or null when it is not an AVIF or libavif declines it.
 *  Never throws. The shape matches decodeWebpImage. */
export async function decodeAvifImage(bytes: Buffer): Promise<{ width: number; height: number; data: Uint8ClampedArray } | null> {
  if (!isAvif(bytes)) return null;
  try {
    decoder ??= loadWasmDecoder("@jsquash/avif", "avif_dec.wasm", () => import("@jsquash/avif/decode.js") as unknown as Promise<WasmImageCodec>).catch(() => null);
    const image = await (await decoder)?.(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    return image ? { width: image.width, height: image.height, data: image.data } : null;
  } catch {
    return null;
  }
}
