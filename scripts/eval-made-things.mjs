// The workspace of the look-and-listen evaluation: things that have to be watched, heard or read to
// see what is wrong with them. Each has one fault, and nothing in the files names it. Drawn here, so
// that there is nothing to download and the same bytes every time.
import { crc32, deflateSync } from "node:zlib";

/** The faults, for the generator and the verifier. The agent never sees this file. */
export const FAULTS = { flashSecond: 7.35, quietFrom: 4, quietTo: 6.5, oddWindow: 8 };

function png(width, height, paint) {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0, at = 0; y < height; y++) {
    at++;
    for (let x = 0; x < width; x++) for (const value of paint(x, y)) rows[at++] = value;
  }
  const chunk = (name, data) => {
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
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

function wav(seconds, sample, rate = 24_000) {
  const data = Buffer.alloc(Math.round(seconds * rate) * 2);
  for (let i = 0; i < data.length / 2; i++) data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample(i / rate))) * 32_767), i * 2);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "latin1"); head.writeUInt32LE(36 + data.length, 4); head.write("WAVEfmt ", 8, "latin1");
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write("data", 36, "latin1"); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}

/** A lighthouse at night with its beam going round; for one frame it is broad day. */
function lighthouse(frame, fps) {
  const turn = Math.sin((frame / fps) * 0.9) * 0.5;
  const day = frame === Math.round(FAULTS.flashSecond * fps);
  return png(320, 180, (x, y) => {
    if (x > 152 && x < 168 && y > 60 && y < 140) return [214, 208, 196];
    if (y >= 140) return day ? [96, 140, 150] : [16, 26, 34];
    const beam = y < 76 && Math.abs(Math.atan2(y - 58, Math.abs(x - 160)) - turn * 0.3) < 0.09 && (x - 160) * Math.cos(turn * 6) > 0;
    return day ? [170, 196, 214] : beam ? [196, 184, 130] : [14, 18, 30 + (y >> 3)];
  });
}

/** Twelve windows. One has its crossbar missing. */
const facade = () => png(1600, 900, (x, y) => {
  const column = Math.floor((x - 80) / 240);
  const row = Math.floor((y - 90) / 380);
  const [u, v] = [(x - 80) - column * 240, (y - 90) - row * 380];
  if (x < 80 || column > 5 || row < 0 || row > 1 || u > 150 || v > 280) return [132 + ((x * 7 + y * 13) % 9), 92, 74];
  if (u < 10 || u > 140 || v < 10 || v > 270) return [226, 220, 206];
  const number = row * 6 + column + 1;
  return (v > 136 && v < 144 && number !== FAULTS.oddWindow) || (u > 72 && u < 78) ? [226, 220, 206] : [38, 48, 62];
});

const FPS = 20;
const FRAMES = 12 * FPS;
const CHECK = `import { tideAt } from "./tide.js";

// Goes through a day and reports anything that breaks.
let checked = 0;
for (let hour = 0; hour < 24; hour++) {
  try {
    const height = tideAt(hour);
    if (height < 0 || height > 6) throw new Error(\`height \${height} is out of range\`);
  } catch (error) {
    console.error(\`ERROR at hour \${hour}: \${error.message}\`);
  }
  checked++;
}
console.log(\`Checked \${checked} hours. Done.\`);
`;
const TIDE = `const HIGH = { first: 5, second: 17 };

/** Height of the tide in metres, 0 to 6, at a whole hour of the day. */
export function tideAt(hour) {
  const nearest = hour < 11 ? HIGH.first : hour > 11 ? HIGH.second : HIGH.noon.toFixed();
  return 3 + 3 * Math.cos(((hour - nearest) / 6.2) * Math.PI);
}
`;

export const madeThings = () => ({
  "README.md": "# Harbour piece\n\nAn installation: a lighthouse film with a constant engine hum, a drawn house front, and a tide clock.\n\n- `film/`: the recording, as numbered pictures, 20 a second\n- `hum.wav`: the engine hum, which should run through without a break\n- `front.png`: the house front. Its twelve windows, counted from the top left along each row, should be the same\n- `tide/`: the clock. `node check.js` checks it\n",
  "tide/package.json": `${JSON.stringify({ name: "tide", version: "0.0.0", private: true, type: "module", scripts: { test: "node check.js" } }, null, 2)}\n`,
  "tide/tide.js": TIDE,
  "tide/check.js": CHECK,
  "front.png": facade(),
  "hum.wav": wav(12, (t) => (t > FAULTS.quietFrom && t < FAULTS.quietTo ? 0 : 0.25 * Math.sin(t * 2 * Math.PI * 82) + 0.1 * Math.sin(t * 2 * Math.PI * 164))),
  ...Object.fromEntries(Array.from({ length: FRAMES }, (_, frame) => [`film/frame${String(frame).padStart(4, "0")}.png`, lighthouse(frame, FPS)])),
});
