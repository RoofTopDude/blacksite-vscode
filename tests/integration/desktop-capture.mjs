/* Window capture against the real system, on Windows and macOS: opens a window of its own, finds it in
   the list, approves it, and takes its picture. Nothing else on the screen is captured. */
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import esbuild from "esbuild";

const dir = mkdtempSync(path.join(os.tmpdir(), "bs-capture-"));
const title = `blacksite-capture-${process.pid}`;
const outfile = path.join(dir, "capture.cjs");
await esbuild.build({ entryPoints: ["src/sequences/desktop-capture.ts"], bundle: true, platform: "node", format: "cjs", external: ["vscode"], outfile });
const { DesktopCaptureService } = createRequire(import.meta.url)(outfile);

let close;
let picture;
if (process.platform === "win32") {
  const form = `Add-Type -AssemblyName System.Windows.Forms; $f = New-Object Windows.Forms.Form; $f.Text = '${title}'; $f.Width = 420; $f.Height = 260; $f.BackColor = 'Teal'; [void]$f.ShowDialog()`;
  const child = spawn("powershell.exe", ["-NoProfile", "-Command", form], { stdio: "ignore" });
  close = () => child.kill();
} else {
  const file = path.join(dir, `${title}.txt`);
  writeFileSync(file, "Blacksite window capture check\n");
  execFileSync("/usr/bin/open", ["-a", "TextEdit", file]);
  close = () => execFileSync("/usr/bin/pkill", ["-x", "TextEdit"]);
}

try {
  let store = [];
  const service = new DesktopCaptureService({ get: () => store, update: async (_key, value) => { store = value; } }, dir);
  let found;
  let listed = [];
  for (const end = Date.now() + 40_000; !found && Date.now() < end;) {
    listed = await service.enumerateForUser();
    found = listed.find((window) => window.title.includes(title));
  }
  if (!found) throw new Error(`the window was not in the list of ${listed.length}: ${listed.map((window) => window.title).join(" | ")}`);
  const binding = await service.authorize(found, "Check");
  const { data } = await service.capture({ bindingId: binding.id });
  picture = data;
  const [width, height] = [data.readUInt32BE(16), data.readUInt32BE(20)];
  if (data.toString("latin1", 1, 4) !== "PNG" || width < 100 || height < 100) throw new Error(`not a picture of the window: ${data.length} bytes, ${width}x${height}`);
  console.log(`captured ${path.basename(found.executablePath)}: ${width}x${height}, ${data.length} bytes`);
} finally {
  try { close(); } catch { /* already closed */ }
  if (process.env.BLACKSITE_KEEP_CAPTURE) writeFileSync(process.env.BLACKSITE_KEEP_CAPTURE, picture ?? "");
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
