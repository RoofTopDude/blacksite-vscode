/* Pages the host writes and opens itself, out of sight: served on the loopback address, at a path
 * nobody can guess, for as long as they are needed. */
import * as fs from "node:fs";
import * as http from "node:http";
import { randomBytes } from "node:crypto";
import type { BrowserDispatchScope, BrowserRunner, DocumentPage } from "./chromium-runner.js";

interface PageServer {
  url: string;
  scope: BrowserDispatchScope;
  close(): Promise<void>;
}

/** Send a file, or the range of it that was asked for. */
function sendFile(request: http.IncomingMessage, response: http.ServerResponse, file: string): void {
  let size: number;
  try { size = fs.statSync(file).size; } catch { response.writeHead(404); response.end(); return; }
  const asked = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
  const from = asked ? Number(asked[1]) : 0;
  const to = asked?.[2] ? Math.min(Number(asked[2]), size - 1) : size - 1;
  if (from > to) { response.writeHead(416, { "Content-Range": `bytes */${size}` }); response.end(); return; }
  response.writeHead(asked ? 206 : 200, {
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "Content-Length": to - from + 1,
    "Content-Type": file.endsWith(".js") ? "text/javascript; charset=utf-8" : "application/octet-stream",
    ...(asked ? { "Content-Range": `bytes ${from}-${to}/${size}` } : {}),
  });
  const reading = fs.createReadStream(file, { start: from, end: to });
  reading.on("error", () => response.destroy());
  response.on("close", () => reading.destroy());
  reading.pipe(response);
}

/** Serve one page to the headless browser, on an address nobody can guess, until it is closed.
 *  `files` are files the page may read, by the path it asks for them with. */
export async function servePage(page: string, policy: string, files?: ReadonlyMap<string, string>): Promise<PageServer> {
  const route = `/${randomBytes(18).toString("base64url")}`;
  const server = http.createServer((request, response) => {
    const file = request.method === "GET" && request.url ? files?.get(request.url) : undefined;
    if (file) return sendFile(request, response, file);
    if (request.method !== "GET" || request.url !== route) {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Not found");
      return;
    }
    response.writeHead(200, {
      "Cache-Control": "no-store",
      "Connection": "close",
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": policy,
      "X-Content-Type-Options": "nosniff",
    });
    response.end(page);
  });
  // A transport-level failure after listen() (a reset socket, EMFILE) emits "error" on the
  // server, and an "error" event with no listener throws — here, inside the extension host.
  server.on("error", () => { /* the render reports its own failure; never crash the host */ });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("Preview server did not acquire a loopback port.");
  }
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    url: `${origin}${route}`,
    scope: { allowedOrigins: [origin], localOnly: true },
    // close() alone only stops accepting new connections and resolves once every existing socket
    // is gone — a browser that preconnected or kept the connection alive would hold the render
    // open until an idle timeout. The document has already been screenshotted by this point, so
    // tear the sockets down rather than waiting on the peer.
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

const inline = (script: string): string => script.replace(/<\/(script)/gi, "<\\/$1");

/** A page of the host's own with these scripts in it. */
export async function withToolPage<T>(
  runner: BrowserRunner, scripts: readonly string[], options: { files?: ReadonlyMap<string, string>; css?: string; body?: string; signal?: AbortSignal; width?: number; height?: number; sharpness?: number }, use: (document: DocumentPage) => Promise<T>,
): Promise<T> {
  if (!runner.withDocument) throw new Error("This needs a local browser.");
  const nonce = randomBytes(16).toString("hex");
  const server = await servePage(
    `<!DOCTYPE html><html><head><meta charset="utf-8">${options.css ? `<style>${options.css}</style>` : ""}</head><body>${options.body ?? ""}${scripts.map((script) => `<script nonce="${nonce}">${inline(script)}</script>`).join("")}</body></html>`,
    `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'self'`,
    options.files,
  );
  try {
    return await runner.withDocument({ url: server.url, width: options.width ?? 320, height: options.height ?? 200, ...(options.sharpness ? { sharpness: options.sharpness } : {}) }, use, options.signal);
  } finally {
    await server.close().catch(() => undefined);
  }
}
