import { randomUUID } from "node:crypto";
import { StructuredBrowser } from "./browser/structured-browser.js";
import { BrowserPolicyError } from "./browser/approval-types.js";
import type { BrowserApprovalCoordinator } from "./browser/approval-coordinator.js";
import * as fs from "fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import type { Browser, Page, BrowserContext, Request } from "playwright-core";

// ── BrowserRunner interface (implemented by ChromiumRunner and BrowserBridge) ─

export interface BrowserRunner {
  dispatch(
    toolType: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
    scope?: BrowserDispatchScope,
  ): Promise<unknown>;
  dispose(): Promise<void>;
  /**
   * Cheap, synchronous check for whether this runner can actually drive a browser right now.
   * Used to gate browser-tool advertisement so the agent never wastes calls on a runtime that
   * isn't installed. Optional: a runner that omits it is assumed available.
   */
  available?(): boolean;
  readonly managedApprovals?: boolean;
  /**
   * Open one host-served loopback document in isolation and work with it for as long as `use` runs:
   * one look at a preview, several, or a video put together frame by frame. Throws what `use`
   * throws. Optional: a runner without it (the companion bridge, test fakes) falls back to the
   * generic dispatch sequence.
   */
  withDocument?<T>(request: DocumentRequest, use: (document: DocumentPage) => Promise<T>, signal?: AbortSignal): Promise<T>;
}

export interface DocumentRequest {
  /** A loopback URL the host itself is serving. Anything else is refused. */
  url: string;
  width: number;
  height: number;
  /** Stop the document's clock before it loads, so time only passes when `advance` says so. */
  holdClock?: boolean;
  /** Screen pixels for each pixel of the page, for pictures that will be shown large. Default 1. */
  sharpness?: number;
}

/** One isolated document, as the host drives it. */
export interface DocumentPage {
  /** Call a function on the document's `window`, named by path ("__capture.sheet"). */
  call(name: string, argument?: unknown): Promise<unknown>;
  /** Evaluate an expression in the document, or in the one frame it hosts. */
  evaluate(expression: string, where?: "document" | "frame"): Promise<unknown>;
  /** All of it, or one part of it in pixels. */
  screenshot(options?: { type?: "png" | "jpeg"; quality?: number; clip?: { x: number; y: number; width: number; height: number } }): Promise<Buffer>;
  resize(width: number, height: number): Promise<void>;
  /** The document printed to a PDF, with pages of this size. */
  pdf(options: { width: number; height: number }): Promise<Buffer>;
  /** Let this much of a held clock pass, animations included. */
  advance(milliseconds: number): Promise<void>;
  wait(milliseconds: number): Promise<void>;
}

export interface BrowserDispatchScope {
  /** Exact page origins authorized for this action (scheme, host, and port). */
  allowedOrigins: readonly string[];
  /** Reject a malformed scope that attempts to authorize a non-loopback origin. */
  localOnly?: boolean;
}

// ── playwright-core availability probe ───────────────────────────────────────────

let _playwrightInstalled: boolean | undefined;

/**
 * Returns whether playwright-core is resolvable, without loading the (large) module. The VSIX
 * ships it as an external runtime dependency, while incomplete development installs may not have
 * it available — advertising browser tools in that state only burns agent turns on guaranteed failures.
 * Result is cached for the process lifetime.
 */
export function isBrowserRuntimeAvailable(): boolean {
  if (_playwrightInstalled !== undefined) return _playwrightInstalled;
  try {
    // require.resolve checks installation without executing the module (esbuild target is CJS).
    require.resolve("playwright-core");
    _playwrightInstalled = true;
  } catch {
    _playwrightInstalled = false;
  }
  return _playwrightInstalled;
}

// ── System Chrome detection ────────────────────────────────────────────────────

/** A plain browser name, without "Headless". It names the system the browser runs on, because a page
 *  reads it to choose between Cmd and Ctrl, and the browser itself follows the real system. */
const USER_AGENT = `Mozilla/5.0 (${process.platform === "darwin" ? "Macintosh; Intel Mac OS X 10_15_7" : "Windows NT 10.0; Win64; x64"}) AppleWebKit/537.36`;

/**
 * Where a Chromium-family browser is installed, most likely first. playwright-core ships no
 * browser of its own, so this list *is* browser support. It used to cover only the machine-wide
 * install locations, which missed a lot of real machines: on macOS, Chrome dragged into
 * ~/Applications (the default when the user is not an administrator); on Windows, a per-user
 * Edge or Chrome under %LOCALAPPDATA%, or Program Files on a drive other than C:. Beta/Dev/
 * Canary channels and Brave are Chromium and drive identically, so they are accepted as well.
 */
export function browserExecutableCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string[] {
  if (platform === "win32") {
    const roots = [
      env["PROGRAMFILES"] || "C:\\Program Files",
      env["PROGRAMFILES(X86)"] || env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
      env["LOCALAPPDATA"] || (home ? path.win32.join(home, "AppData", "Local") : ""),
    ].filter(Boolean);
    const relative = [
      "Google\\Chrome\\Application\\chrome.exe",
      "Microsoft\\Edge\\Application\\msedge.exe",
      "Google\\Chrome Beta\\Application\\chrome.exe",
      "Google\\Chrome Dev\\Application\\chrome.exe",
      "Google\\Chrome SxS\\Application\\chrome.exe",
      "Microsoft\\Edge Beta\\Application\\msedge.exe",
      "Microsoft\\Edge Dev\\Application\\msedge.exe",
      "Chromium\\Application\\chrome.exe",
      "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
    ];
    // Stable Chrome and Edge in every root before any pre-release channel in any root.
    return [...new Set(relative.flatMap((rel) => roots.map((root) => path.win32.join(root, rel))))];
  }
  if (platform === "darwin") {
    const bundles: Array<[string, string]> = [
      ["Google Chrome.app", "Google Chrome"],
      ["Microsoft Edge.app", "Microsoft Edge"],
      ["Chromium.app", "Chromium"],
      ["Google Chrome Beta.app", "Google Chrome Beta"],
      ["Google Chrome Dev.app", "Google Chrome Dev"],
      ["Google Chrome Canary.app", "Google Chrome Canary"],
      ["Brave Browser.app", "Brave Browser"],
    ];
    const roots = ["/Applications", home ? path.posix.join(home, "Applications") : ""].filter(Boolean);
    return bundles.flatMap(([bundle, binary]) =>
      roots.map((root) => path.posix.join(root, bundle, "Contents", "MacOS", binary)));
  }
  return [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/microsoft-edge",
    "/usr/bin/microsoft-edge-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/snap/bin/chromium",
    "/usr/bin/brave-browser",
  ];
}

/** The sentence every "no browser" failure carries, so the session can recognise it and stop
 *  advertising browser tools rather than let the agent retry a runtime that is not there. */
export const NO_BROWSER_FOUND = "No Chrome, Edge, or Chromium installation was found";

function findSystemChrome(): string | undefined {
  const configured = vscode.workspace.getConfiguration("blacksite").get<string>("browserExecutablePath")?.trim();
  if (configured) {
    if (fs.existsSync(configured)) return configured;
    throw new Error(`blacksite.browserExecutablePath points at "${configured}", which does not exist.`);
  }
  return browserExecutableCandidates().find((candidate) => fs.existsSync(candidate));
}

const BROWSER_LAUNCH_ARGS = [
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-quic",
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--disable-features=WebTransport",
  "--disable-blink-features=AutomationControlled",
];

/**
 * Launch a Chromium-family browser. Dynamic import keeps playwright-core external to the esbuild
 * bundle; the package is copied into the VSIX as a runtime dependency.
 *
 * When no system browser is found, Playwright's own download is used only if one is actually on
 * disk. Handing launch() an undefined path otherwise fails with "run `npx playwright install`",
 * which sent the agent off to download browsers instead of telling the user what is missing.
 */
async function launchChromium(headless: boolean): Promise<Browser> {
  let chromium: (typeof import("playwright-core"))["chromium"];
  try {
    ({ chromium } = await import("playwright-core") as typeof import("playwright-core"));
  } catch {
    throw new Error(
      "Browser tools require playwright-core. " +
      "Run `npm install playwright-core` in the extension directory and reload VS Code.",
    );
  }
  let executablePath = findSystemChrome();
  if (!executablePath) {
    let bundled = "";
    try { bundled = chromium.executablePath(); } catch { /* no registry entry for this platform */ }
    if (!bundled || !fs.existsSync(bundled)) {
      throw new Error(
        `${NO_BROWSER_FOUND}. Install Google Chrome or Microsoft Edge, or set `
        + "`blacksite.browserExecutablePath` to a Chromium-based browser, then start a new conversation.",
      );
    }
    executablePath = bundled;
  }
  return chromium.launch({ executablePath, headless, args: BROWSER_LAUNCH_ARGS });
}

const MAX_SCRIPT_STEPS = 25;
const MAX_TELEMETRY_EVENTS = 5_000;
const MAX_DOM_SNAPSHOT_CHARS = 1_000_000;
const MAX_ACCESSIBILITY_NODES = 800;

/** Pointer-path bounds. Each interpolated move is a round trip to the browser, so a path is
 *  bounded on both axes: how many legs it may have, and how finely each leg is subdivided. */
const MAX_PATH_WAYPOINTS = 64;
const MAX_PATH_STEPS_PER_LEG = 60;
/** A held key is a movement input ("W for 400ms"), not a stuck one — bound it so a malformed
 *  step cannot leave a key down for the rest of the run. */
const MAX_KEY_HOLD_MS = 5_000;
const MAX_KEY_SEQUENCE = 32;
/** Perspective-sweep bounds. Every frame is a full PNG held in memory and then persisted, so the
 *  count is the real cost driver; the settle window is per frame and multiplies. */
const MAX_MATRIX_FRAMES = 12;
const MAX_MATRIX_SETTLE_MS = 2_000;
const MAX_VIDEO_KEYFRAMES = 120;

const ALLOWED_NAVIGATION_PROTOCOLS = new Set(["http:", "https:"]);

/**
 * Browser tools are a network capability, not a second filesystem API. Keep URL validation
 * host-side so the same rule protects Chromium, the companion bridge, and future runners.
 * `run_script` is inspected recursively because otherwise it would be a trivial way around the
 * standalone navigate check.
 */
export function validateBrowserActionUrls(
  toolType: string,
  payload: Record<string, unknown>,
): { ok: true } | { ok: false; error: string } {
  const rawUrls: string[] = [];
  if (toolType === "navigate") rawUrls.push(String(payload["url"] ?? ""));
  if (toolType === "run_script") {
    const steps = Array.isArray(payload["steps"])
      ? payload["steps"] as Array<Record<string, unknown>>
      : [];
    for (const step of steps.slice(0, MAX_SCRIPT_STEPS)) {
      if (String(step?.["action"] ?? "") === "navigate") rawUrls.push(String(step["url"] ?? ""));
    }
  }

  for (const raw of rawUrls) {
    let url: URL;
    try { url = new URL(raw); }
    catch { return { ok: false, error: "Browser navigation requires a valid absolute HTTP(S) URL." }; }
    if (!ALLOWED_NAVIGATION_PROTOCOLS.has(url.protocol)) {
      return {
        ok: false,
        error: `Browser navigation blocks the ${url.protocol || "unknown"} protocol. Only HTTP(S) URLs are allowed.`,
      };
    }
    if (url.username || url.password) {
      return { ok: false, error: "Browser navigation URLs must not contain embedded credentials." };
    }
  }
  return { ok: true };
}

/** Browser actions capable of navigation, script execution, form input, or page events. */
const APPROVAL_GATED_BROWSER_ACTIONS = new Set([
  "navigate", "click", "type_text", "evaluate", "run_script", "set_viewport",
  "mouse_path", "drag", "hover", "scroll", "key", "capture_matrix",
]);

export function browserActionRequiresConfirmation(toolType: string): boolean {
  return APPROVAL_GATED_BROWSER_ACTIONS.has(toolType);
}

export function describeBrowserAction(toolType: string, payload: Record<string, unknown>): string {
  if (toolType === "navigate") {
    const raw = String(payload["url"] ?? "");
    return `Navigate the agent browser to ${sanitizedUrl(raw)}`;
  }
  if (toolType === "run_script") {
    const count = Array.isArray(payload["steps"])
      ? Math.min(payload["steps"].length, MAX_SCRIPT_STEPS)
      : 0;
    return `Run ${count} browser interaction step${count === 1 ? "" : "s"}, which may navigate or mutate a web application`;
  }
  return `Run the browser ${toolType.replace(/_/g, " ")} action, which may trigger navigation or mutate a web application`;
}

interface BrowserVideoSession {
  directory: string;
  startedAt: number;
  intervalMs: number;
  timer?: ReturnType<typeof setInterval>;
  capturing: boolean;
  frames: Array<{ elapsedMs: number; dataUrl: string }>;
}

export interface PointerWaypoint { x: number; y: number }

/** Parse and bound a pointer path. Non-finite or malformed points are dropped rather than
 *  coerced to 0,0 — a silent jump to the viewport origin mid-path is worse than a shorter path. */
export function readWaypoints(raw: unknown): PointerWaypoint[] {
  if (!Array.isArray(raw)) return [];
  const points: PointerWaypoint[] = [];
  for (const candidate of raw) {
    if (points.length >= MAX_PATH_WAYPOINTS) break;
    if (Array.isArray(candidate) && candidate.length >= 2) {
      const x = Number(candidate[0]);
      const y = Number(candidate[1]);
      if (Number.isFinite(x) && Number.isFinite(y)) points.push({ x, y });
      continue;
    }
    if (candidate && typeof candidate === "object") {
      const x = Number((candidate as Record<string, unknown>)["x"]);
      const y = Number((candidate as Record<string, unknown>)["y"]);
      if (Number.isFinite(x) && Number.isFinite(y)) points.push({ x, y });
    }
  }
  return points;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Math.trunc(Number(value));
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

export type BrowserTelemetryKind =
  | "console"
  | "page_error"
  | "request"
  | "response"
  | "request_failed"
  | "navigation";

export interface BrowserTelemetryEvent {
  sequence: number;
  at: string;
  kind: BrowserTelemetryKind;
  severity?: "debug" | "info" | "warning" | "error";
  data: Record<string, unknown>;
}

function sanitizedUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    for (const key of [...url.searchParams.keys()]) url.searchParams.set(key, "[redacted]");
    url.hash = "";
    return url.toString();
  } catch {
    return value.slice(0, 2_000);
  }
}

function clampTimeout(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 30_000) : fallback;
}

class BrowserActionCancelledError extends Error {
  constructor() {
    super("Browser action cancelled.");
    this.name = "AbortError";
  }
}

class BrowserOriginScopeError extends Error {
  constructor(url: string) {
    super(
      `Browser sequence navigation escaped its approved local origin scope: ${sanitizedUrl(url)}`,
    );
    this.name = "BrowserOriginScopeError";
  }
}

function throwIfBrowserCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new BrowserActionCancelledError();
}

function isLoopbackOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return (url.protocol === "http:" || url.protocol === "https:")
      && (hostname === "localhost"
        || hostname === "127.0.0.1"
        || hostname === "::1"
        || hostname.endsWith(".localhost"));
  } catch {
    return false;
  }
}

function scopedOrigins(scope: BrowserDispatchScope): Set<string> {
  const origins = new Set<string>();
  for (const value of scope.allowedOrigins) {
    let origin: string;
    try {
      origin = new URL(value).origin;
    } catch {
      throw new Error(`Invalid browser origin scope: ${value}`);
    }
    if (scope.localOnly && !isLoopbackOrigin(origin)) {
      throw new Error(`Browser sequence origin scope is not loopback: ${sanitizedUrl(origin)}`);
    }
    origins.add(origin);
  }
  if (origins.size === 0) throw new Error("Browser sequence origin scope is empty.");
  return origins;
}

function originAllowed(value: string, origins: ReadonlySet<string>): boolean {
  try {
    return origins.has(new URL(value).origin);
  } catch {
    return false;
  }
}

/**
 * A fresh page sits on about:blank until the first navigation. That is the absence of a page, not
 * an escape from the scope — treating it as one closed the page before a sequence's first step
 * (so resizing or a "before" capture always failed) and after a failed navigation (so the failure
 * capture never had a screenshot). _dispatchManaged already exempts it the same way.
 */
function originAllowedOrBlank(value: string, origins: ReadonlySet<string>): boolean {
  return value === "about:blank" || originAllowed(value, origins);
}

// ── ChromiumRunner ─────────────────────────────────────────────────────────────

export class ChromiumRunner implements BrowserRunner {
  /** `launch` is injectable so browser lifecycle can be tested without spawning a process. */
  constructor(private readonly _launch: (headless: boolean) => Promise<Browser> = launchChromium) {}

  readonly managedApprovals = true;
  private _approvals: () => BrowserApprovalCoordinator | undefined = () => undefined;
  private readonly _structured = new StructuredBrowser(() => this._approvals());
  private _queue: Promise<unknown> = Promise.resolve();
  private _generation = 0;
  private _localOrigins = new Set<string>();
  private _tabIds = new WeakMap<Page, string>();
  /** Asked for at every step that needs approval, so one call can outlive the approver it started with. */
  setApprovalCoordinator(coordinator: () => BrowserApprovalCoordinator | undefined): void { this._approvals = coordinator; }
  private _tabId(page: Page): string { if (!this._tabIds.has(page)) this._tabIds.set(page, randomUUID()); return this._tabIds.get(page)!; }

  /** Local preview is not an OS sandbox. Public rendering remains unavailable. */
  private async _installLocalBoundary(context: BrowserContext): Promise<void> {
    await context.route("**/*", async route => {
      try {
        const url = new URL(route.request().url());
        if (!this._localOrigins.has(url.origin) || !isLoopbackOrigin(url.origin)) { await route.abort("blockedbyclient"); return; }
        // continue() follows redirects without invoking the handler for every hop.
        let destination = url;
        for (let hop = 0; hop <= 5; hop++) {
          if (!this._localOrigins.has(destination.origin) || destination.origin !== url.origin) { await route.abort("blockedbyclient"); return; }
          const response = await route.fetch({ url: destination.href, maxRedirects: 0, timeout: 20_000 });
          if ([301, 302, 303, 307, 308].includes(response.status())) {
            const location = response.headers()["location"];
            await response.dispose();
            // Never forward an unchecked Location to Chromium: even fulfill() redirects
            // bypass subsequent route callbacks in the pinned Playwright version.
            if (!location || route.request().method() !== "GET") { await route.abort("blockedbyclient"); return; }
            destination = new URL(location, destination);
            continue;
          }
          await route.fulfill({ response });
          await response.dispose();
          return;
        }
        await route.abort("blockedbyclient");
      } catch { await route.abort("blockedbyclient").catch(() => {}); }
    });
    await context.routeWebSocket("**/*", socket => { void socket.close({ code: 1008, reason: "WebSockets unavailable in scoped preview" }); });
  }

  async dispatch(toolType: string, payload: Record<string, unknown>, signal?: AbortSignal, scope?: BrowserDispatchScope): Promise<unknown> {
    const snapshot = structuredClone(payload);
    const generation = this._generation;
    const scopeSnapshot = scope ? structuredClone(scope) : undefined;
    const run = this._queue.then(() => generation === this._generation
      ? this._dispatchManaged(toolType, snapshot, signal, scopeSnapshot)
      : { ok: false, code: "cancelled", error: "Browser session was reset before this operation started." });
    this._queue = run.catch(() => {});
    return run;
  }

  private async _dispatchManaged(toolType: string, payload: Record<string, unknown>, signal?: AbortSignal, scope?: BrowserDispatchScope): Promise<unknown> {
    try {
      throwIfBrowserCancelled(signal);
      if (scope) {
        if (!scope.localOnly || [...scopedOrigins(scope)].some(o => !isLoopbackOrigin(o))) throw new BrowserPolicyError("capability_unavailable", "Only explicit loopback testing scopes support rendering. Use web_read for public research.");
        for (const origin of scopedOrigins(scope)) this._localOrigins.add(origin);
      }
      if (toolType === "run_script") {
        const steps = Array.isArray(payload.steps) ? payload.steps as Record<string, unknown>[] : [];
        if (!steps.length || steps.length > MAX_SCRIPT_STEPS) throw new Error("Browser scripts require 1–25 steps.");
        const results: Record<string, unknown>[] = [];
        for (let i = 0; i < steps.length; i++) {
          const step = steps[i]!;
          const action = String(step.action ?? "");
          if (action === "run_script") throw new Error("Nested batches are unsupported.");
          const result = await this._dispatchManaged(action === "type" ? "type_text" : action, step, signal, scope) as Record<string, unknown>;
          results.push({ ...result, index: i, action });
          if (result.ok === false && (result.code || payload.continueOnError !== true)) break;
        }
        return { ok: results.every(r => r.ok !== false), steps: results, stepCount: results.length, lastCompletedStep: results.filter(r => r.ok !== false).at(-1)?.index ?? null, skipped: steps.slice(results.length).map((_, i) => i + results.length), stoppedEarly: results.length < steps.length };
      }
      if (toolType === "navigate") {
        const validation = validateBrowserActionUrls(toolType, payload);
        if (!validation.ok) return { ...validation, code: "invalid_url" };
        const origin = new URL(String(payload.url)).origin;
        if (!isLoopbackOrigin(origin)) throw new BrowserPolicyError("capability_unavailable", "Public Chromium rendering is unavailable: private-network confinement has not been proven. Use web_request_access and web_read. Do not bypass denials through other tools.");
        if (!this._localOrigins.has(origin) || new URL(String(payload.url)).search) {
          const page = await this._ensurePage(signal);
          await this._structured.approveAction(page, "navigate", payload, signal);
          this._localOrigins.add(origin);
        }
      }
      const page = await this._ensurePage(signal);
      if (toolType !== "navigate" && page.url() !== "about:blank") {
        await this._enforceWebNavigationBoundary();
        const activeOrigin = new URL(page.url()).origin;
        if (!this._localOrigins.has(activeOrigin) || (scope && !scopedOrigins(scope).has(activeOrigin))) {
          await this._closeOriginEscapedPage(page);
          throw new BrowserPolicyError("denied", "Browser navigation escaped its approved local origin scope.");
        }
      }
      if (toolType === "tabs") return { ok: true, tabs: await Promise.all((this._context?.pages() ?? []).slice(0, 20).map(async tab => ({ tab: this._tabId(tab), title: await tab.title(), active: tab === page, url: sanitizedUrl(tab.url()) }))) };
      if (toolType === "select_tab" || toolType === "close_tab") {
        const tab = this._context?.pages().find(t => this._tabId(t) === payload.tab);
        if (!tab) throw new BrowserPolicyError("stale_target", "Unknown or closed tab.");
        if (toolType === "close_tab") await tab.close(); else this._page = tab;
        return { ok: true };
      }
      if (payload.tab && this._tabId(page) !== payload.tab) throw new BrowserPolicyError("stale_target", "Select the specified tab explicitly before interacting.");
      if (toolType === "snapshot") return await this._structured.snapshot(page, payload);
      if (["screenshot", "capture_state", "capture_matrix", "evaluate", "video_start", "key"].includes(toolType)) await this._structured.assertNoProtectedData(page);
      if (toolType === "type_text" || toolType === "fill_form") return await this._runAbortable(() => this._structured.fill(page, payload, signal), signal);
      if (toolType === "click" || toolType === "submit") return await this._runAbortable(() => this._structured.click(page, payload, signal), signal);
      if (toolType === "key") {
        const keys = Array.isArray(payload.keys) ? payload.keys : [payload.key];
        const navigationKeys = new Set(["Tab", "Shift+Tab", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);
        if (keys.some(k => typeof k !== "string" || !navigationKeys.has(k))) throw new BrowserPolicyError("denied", "Use reviewed browser_type for text and browser_submit for submission. Printable aliases, Enter, clipboard and editing keys are blocked.");
      }
      if (["evaluate", "capture_matrix", "key", "mouse_path", "drag", "hover", "scroll", "set_viewport", "video_start"].includes(toolType)) await this._structured.approveAction(page, toolType, payload, signal);
      return await this._dispatchRaw(toolType, payload, signal, scope);
    } catch (error) {
      return { ok: false, code: signal?.aborted ? "cancelled" : error instanceof BrowserPolicyError ? error.code : "browser_error", error: error instanceof Error ? error.message : String(error) };
    }
  }

  private _browser: Browser | null = null;
  private _context: BrowserContext | null = null;
  private _page: Page | null = null;
  private _launching = false;
  private _telemetry: BrowserTelemetryEvent[] = [];
  private _telemetrySequence = 0;
  private _requestSequence = 0;
  private readonly _requestTelemetry = new WeakMap<Request, { requestId: string; startedNs: bigint }>();
  private _videoSession?: BrowserVideoSession;

  available(): boolean {
    return isBrowserRuntimeAvailable();
  }

  private async _ensurePage(signal?: AbortSignal): Promise<Page> {
    throwIfBrowserCancelled(signal);
    if (this._page && !this._page.isClosed()) return this._page;

    if (this._launching) {
      // Wait for ongoing launch
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          clearInterval(timer);
          signal?.removeEventListener("abort", onAbort);
        };
        const onAbort = () => {
          cleanup();
          reject(new BrowserActionCancelledError());
        };
        const check = () => {
          if (!this._launching) {
            cleanup();
            resolve();
          }
        };
        const timer = setInterval(check, 50);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
        else check();
      });
      throwIfBrowserCancelled(signal);
      if (this._page && !this._page.isClosed()) return this._page;
    }

    this._launching = true;
    try {
      // Cancellation closes only the active page, not its context. Reuse that context
      // here so the next action recovers without relaunching Chrome or losing the
      // session's cookies/storage.
      if (this._browser?.isConnected() && this._context) {
        try {
          const page = await this._context.newPage();
          if (signal?.aborted) {
            await page.close().catch(() => { /* ignore */ });
            throw new BrowserActionCancelledError();
          }
          this._page = page;
          this._attachTelemetry(page);
          return page;
        } catch (err) {
          if (signal?.aborted || err instanceof BrowserActionCancelledError) throw err;
          // A context can outlive its last page but can also have been closed by the
          // browser. Dispose the stale handle before creating a fresh context.
          await this._context.close().catch(() => { /* ignore */ });
          this._context = null;
          this._page = null;
        }
      }

      if (this._browser?.isConnected()) {
        const browser = this._browser;
        let context: BrowserContext | null = null;
        let page: Page | null = null;
        try {
          context = await browser.newContext({
            viewport: { width: 1280, height: 800 },
            userAgent: USER_AGENT,
            acceptDownloads: false,
          serviceWorkers: "block",
          });
          throwIfBrowserCancelled(signal);
          await this._installLocalBoundary(context);
        page = await context.newPage();
          throwIfBrowserCancelled(signal);
          this._context = context;
          this._page = page;
          this._attachTelemetry(page);
          return page;
        } catch (err) {
          await page?.close().catch(() => { /* ignore */ });
          await context?.close().catch(() => { /* ignore */ });
          if (!browser.isConnected() && this._browser === browser) this._browser = null;
          throw err;
        }
      }

      // Drop disconnected handles before launching a replacement browser.
      this._browser = null;
      this._context = null;
      this._page = null;

      const headless = vscode.workspace.getConfiguration("blacksite").get<boolean>("browserHeadless") ?? false;
      const browser = await this._launch(headless);

      let context: BrowserContext | null = null;
      let page: Page | null = null;
      try {
        throwIfBrowserCancelled(signal);
        context = await browser.newContext({
          viewport: { width: 1280, height: 800 },
          userAgent: USER_AGENT,
          acceptDownloads: false,
      serviceWorkers: "block",
        });
        throwIfBrowserCancelled(signal);
        await this._installLocalBoundary(context);
          page = await context.newPage();
        throwIfBrowserCancelled(signal);
      } catch (err) {
        // launch() succeeded but newContext()/newPage() didn't — close the orphaned
        // browser process rather than leaking it; the next call would otherwise never
        // see it (this._browser is only set below, once everything succeeded) and would
        // launch a fresh one on top of it every time this path fails.
        await page?.close().catch(() => { /* ignore */ });
        await context?.close().catch(() => { /* ignore */ });
        await browser.close().catch(() => { /* ignore */ });
        this._context = null;
        this._page = null;
        throw err;
      }

      this._browser = browser;
      this._context = context;
      this._page = page;
      this._attachTelemetry(page);
      this._browser.on("disconnected", () => {
        this._browser = null;
        this._context = null;
        this._page = null;
      });
    } finally {
      this._launching = false;
    }

    return this._page!;
  }

  private async _runAbortable<T>(
    operation: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    throwIfBrowserCancelled(signal);
    if (!signal) return operation();

    let onAbort: (() => void) | undefined;
    const cancelled = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        // Playwright does not accept AbortSignal for these APIs. Closing the page is
        // its supported interruption mechanism; retain the context so _ensurePage()
        // can cheaply recreate a page for the next action.
        const page = this._page;
        if (page && this._page === page) this._page = null;
        void page?.close().catch(() => { /* ignore */ });
        reject(new BrowserActionCancelledError());
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });

    try {
      return await Promise.race([operation(), cancelled]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  private _recordTelemetry(
    kind: BrowserTelemetryKind,
    data: Record<string, unknown>,
    severity?: BrowserTelemetryEvent["severity"],
  ): void {
    this._telemetrySequence += 1;
    this._telemetry.push({
      sequence: this._telemetrySequence,
      at: new Date().toISOString(),
      kind,
      ...(severity ? { severity } : {}),
      data,
    });
    if (this._telemetry.length > MAX_TELEMETRY_EVENTS) {
      this._telemetry.splice(0, this._telemetry.length - MAX_TELEMETRY_EVENTS);
    }
  }

  private _attachTelemetry(page: Page): void {
    page.on("console", (message) => {
      const type = message.type();
      const severity: BrowserTelemetryEvent["severity"] =
        type === "error" ? "error"
        : type === "warning" ? "warning"
        : type === "debug" ? "debug"
        : "info";
      this._recordTelemetry("console", {
        type,
        text: message.text().slice(0, 20_000),
        location: message.location(),
      }, severity);
    });
    page.on("pageerror", (error) => {
      this._recordTelemetry("page_error", {
        name: error.name,
        message: error.message.slice(0, 20_000),
        stack: error.stack?.slice(0, 30_000),
      }, "error");
    });
    page.on("request", (request) => {
      const requestId = `request-${++this._requestSequence}`;
      this._requestTelemetry.set(request, { requestId, startedNs: process.hrtime.bigint() });
      this._recordTelemetry("request", {
        requestId,
        method: request.method(),
        url: sanitizedUrl(request.url()),
        resourceType: request.resourceType(),
        isNavigationRequest: request.isNavigationRequest(),
      }, "debug");
    });
    page.on("response", (response) => {
      const status = response.status();
      const tracked = this._requestTelemetry.get(response.request());
      this._recordTelemetry("response", {
        ...(tracked ? {
          requestId: tracked.requestId,
          durationMs: Number(process.hrtime.bigint() - tracked.startedNs) / 1_000_000,
        } : {}),
        status,
        statusText: response.statusText(),
        url: sanitizedUrl(response.url()),
        method: response.request().method(),
        resourceType: response.request().resourceType(),
      }, status >= 500 ? "error" : status >= 400 ? "warning" : "debug");
    });
    page.on("requestfailed", (request) => {
      const tracked = this._requestTelemetry.get(request);
      this._recordTelemetry("request_failed", {
        ...(tracked ? {
          requestId: tracked.requestId,
          durationMs: Number(process.hrtime.bigint() - tracked.startedNs) / 1_000_000,
        } : {}),
        method: request.method(),
        url: sanitizedUrl(request.url()),
        resourceType: request.resourceType(),
        failure: request.failure()?.errorText,
      }, "error");
    });
    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame()) return;
      this._recordTelemetry("navigation", {
        url: sanitizedUrl(frame.url()),
        name: frame.name(),
      }, "info");
    });
  }

  private async _dispatchRaw(
    toolType: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
    scope?: BrowserDispatchScope,
  ): Promise<unknown> {
    if (signal?.aborted) return { ok: false, error: "Browser action cancelled." };
    const urlValidation = validateBrowserActionUrls(toolType, payload);
    if (!urlValidation.ok) return urlValidation;
    try {
      return await this._runAbortable(async () => {
        const origins = scope ? scopedOrigins(scope) : undefined;
        const scopedPage = origins ? await this._ensurePage(signal) : undefined;
        if (toolType !== "navigate") await this._enforceWebNavigationBoundary();
        if (origins && scopedPage && toolType !== "navigate"
          && !originAllowedOrBlank(scopedPage.url(), origins)) {
          const escapedUrl = scopedPage.url();
          await this._closeOriginEscapedPage(scopedPage);
          throw new BrowserOriginScopeError(escapedUrl);
        }



        try {
          let result: unknown;
          switch (toolType) {
            case "navigate":   result = await this._navigate(payload, signal); break;
            case "click":      result = await this._click(payload, signal); break;
            case "type_text":  result = await this._typeText(payload, signal); break;
            case "screenshot": result = await this._screenshot(payload, signal); break;
            case "get_text":   result = await this._getText(payload, signal); break;
            case "evaluate":   result = await this._evaluate(payload, signal); break;
            case "wait":       result = await this._wait(payload, signal); break;
            case "set_viewport": result = await this._setViewport(payload, signal); break;
            case "run_script": throw new Error("Use managed batch dispatch.");
            case "capture_state": result = await this._captureState(payload, signal); break;
            case "mouse_path":  result = await this._mousePath(payload, signal); break;
            case "drag":        result = await this._drag(payload, signal); break;
            case "hover":       result = await this._hover(payload, signal); break;
            case "scroll":      result = await this._scroll(payload, signal); break;
            case "key":         result = await this._key(payload, signal); break;
            case "capture_matrix": result = await this._captureMatrix(payload, signal); break;
            case "video_start": result = await this._startVideo(payload, signal); break;
            case "video_stop": result = await this._stopVideo(signal); break;
            default: result = { ok: false, error: `Unknown browser action: ${toolType}` };
          }
          const finalPage = this._page ?? undefined;
          await this._enforceWebNavigationBoundary();
          if (origins && finalPage && !originAllowedOrBlank(finalPage.url(), origins)) {
            const escapedUrl = finalPage.url();
            await this._closeOriginEscapedPage(finalPage);
            throw new BrowserOriginScopeError(escapedUrl);
          }
          return result;
        } catch (error) {
          await this._enforceWebNavigationBoundary();
          throw error;
        }
      }, signal);
    } catch (err) {
      if (signal?.aborted || err instanceof BrowserActionCancelledError) {
        return { ok: false, error: "Browser action cancelled.", cancelled: true };
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async _closeOriginEscapedPage(page: Page): Promise<void> {
    if (this._page === page) this._page = null;
    if (!page.isClosed()) await page.close().catch(() => { /* best-effort containment */ });
  }

  private async _enforceWebNavigationBoundary(): Promise<void> {
    const page = this._page;
    if (!page || page.isClosed() || page.url() === "about:blank") return;
    const validation = validateBrowserActionUrls("navigate", { url: page.url() });
    if (validation.ok) return;
    const escapedUrl = page.url();
    await this._closeOriginEscapedPage(page);
    throw new Error(`${validation.error} Final URL: ${sanitizedUrl(escapedUrl)}`);
  }

  private async _navigate(p: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const page = await this._ensurePage(signal);
    const url   = String(p["url"] ?? "");
    const waitUntil = p["waitFor"] === "networkidle" ? "networkidle" as const : "load" as const;
    try { await page.goto(url, { waitUntil, timeout: 30_000 }); }
    catch (error) { await this._closeOriginEscapedPage(page); throw error; }
    throwIfBrowserCancelled(signal);
    return { ok: true, url: page.url(), title: await page.title() };
  }

  private async _click(p: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const page = await this._ensurePage(signal);
    const selector = String(p["selector"] ?? "");
    await page.click(selector, { timeout: 10_000 });
    throwIfBrowserCancelled(signal);
    return { ok: true, selector };
  }

  private async _typeText(p: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const page = await this._ensurePage(signal);
    const selector = String(p["selector"] ?? "");
    const text     = String(p["text"] ?? "");
    await page.click(selector, { timeout: 10_000 });
    throwIfBrowserCancelled(signal);
    await page.fill(selector, text);
    throwIfBrowserCancelled(signal);
    return { ok: true, selector, charsTyped: text.length };
  }

  /**
   * Move the cursor along a path rather than teleporting it to a destination.
   *
   * `page.mouse.move` interpolates when given `steps`, which is the difference between an
   * instantaneous jump and something the page can actually react to: hover states, drag
   * thresholds, pointermove handlers, canvas/WebGL orbit controls and game input all read the
   * intermediate positions. Every other action here resolves a selector and acts on its centre,
   * which cannot express any of that.
   *
   * Waypoints are absolute viewport coordinates. `stepsPerLeg` controls smoothness — the cost of a
   * long path is real (each intermediate move is a CDP round trip), so it is bounded.
   */
  private async _mousePath(p: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const page = await this._ensurePage(signal);
    const waypoints = readWaypoints(p["path"] ?? p["waypoints"]);
    if (waypoints.length === 0) throw new Error("mouse_path requires a 'path' of {x, y} waypoints.");

    const stepsPerLeg = clampInt(p["stepsPerLeg"], 12, 1, MAX_PATH_STEPS_PER_LEG);
    const holdButton = p["button"] === "left" || p["button"] === "right" || p["button"] === "middle"
      ? p["button"] as "left" | "right" | "middle"
      : undefined;

    // Start at the first waypoint without interpolating into it — otherwise the path begins
    // wherever the cursor happened to be, which makes a run non-reproducible.
    const [origin, ...rest] = waypoints;
    await page.mouse.move(origin!.x, origin!.y);
    throwIfBrowserCancelled(signal);

    if (holdButton) { await page.mouse.down({ button: holdButton }); throwIfBrowserCancelled(signal); }
    try {
      for (const point of rest) {
        await page.mouse.move(point.x, point.y, { steps: stepsPerLeg });
        throwIfBrowserCancelled(signal);
      }
    } finally {
      // Release even if the walk was cancelled partway: leaving a button held would poison every
      // later step against the same page.
      if (holdButton) await page.mouse.up({ button: holdButton }).catch(() => { /* page may be gone */ });
    }

    return {
      ok: true,
      waypoints: waypoints.length,
      stepsPerLeg,
      ...(holdButton ? { button: holdButton } : {}),
      endedAt: waypoints.at(-1),
    };
  }

  /** Press-move-release across a path. Separate from mouse_path's `button` option because a drag
   *  is what the caller means often enough to deserve its own verb. */
  private async _drag(p: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this._mousePath({ ...p, button: p["button"] ?? "left" }, signal);
  }

  private async _hover(p: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const page = await this._ensurePage(signal);
    const selector = String(p["selector"] ?? "");
    if (selector) {
      await page.hover(selector, { timeout: clampTimeout(p["timeoutMs"], 10_000) });
      throwIfBrowserCancelled(signal);
      return { ok: true, selector };
    }
    const x = Number(p["x"]);
    const y = Number(p["y"]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error("hover requires either a 'selector' or numeric 'x' and 'y'.");
    }
    await page.mouse.move(x, y);
    throwIfBrowserCancelled(signal);
    return { ok: true, x, y };
  }

  private async _scroll(p: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const page = await this._ensurePage(signal);
    const deltaX = Number(p["deltaX"] ?? 0);
    const deltaY = Number(p["deltaY"] ?? 0);
    if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY)) {
      throw new Error("scroll requires numeric 'deltaX'/'deltaY'.");
    }
    await page.mouse.wheel(deltaX, deltaY);
    throwIfBrowserCancelled(signal);
    return { ok: true, deltaX, deltaY };
  }

  /**
   * Keyboard input that is not text entry: modifiers, arrows, shortcuts, and held keys.
   *
   * `type_text` fills a field; this presses keys at the page level, which is what a game control
   * scheme or an editor shortcut actually needs. `holdMs` keeps a key down, since "W for 400ms" is
   * a movement input and cannot be expressed as a press.
   */
  private async _key(p: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const page = await this._ensurePage(signal);
    const keys = Array.isArray(p["keys"])
      ? (p["keys"] as unknown[]).map((key) => String(key)).filter(Boolean)
      : [String(p["key"] ?? "")].filter(Boolean);
    if (keys.length === 0) throw new Error("key requires 'key' or a non-empty 'keys' array.");

    const holdMs = clampInt(p["holdMs"], 0, 0, MAX_KEY_HOLD_MS);
    for (const key of keys.slice(0, MAX_KEY_SEQUENCE)) {
      if (holdMs > 0) {
        await page.keyboard.down(key);
        throwIfBrowserCancelled(signal);
        try {
          await page.waitForTimeout(holdMs);
        } finally {
          await page.keyboard.up(key).catch(() => { /* page may be gone */ });
        }
      } else {
        await page.keyboard.press(key);
      }
      throwIfBrowserCancelled(signal);
    }
    return { ok: true, keys: keys.slice(0, MAX_KEY_SEQUENCE), ...(holdMs ? { holdMs } : {}) };
  }

  private async _screenshot(p: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const page     = await this._ensurePage(signal);
    const fullPage = p["fullPage"] === true;
    const buf      = await page.screenshot({ fullPage, type: "png" });
    throwIfBrowserCancelled(signal);
    const dataUrl  = `data:image/png;base64,${buf.toString("base64")}`;
    // Summary without the full base64 to keep tool result readable
    return { ok: true, dataUrl, sizeBytes: buf.length, url: page.url(), fullPage };
  }

  /** Begin an explicit, bounded recording window. Playwright requires video at context creation,
   * so the page is recreated with storage state and its current URL. This reload is reported. */
  private async _startVideo(p: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (this._videoSession) throw new Error("A browser video recording is already active.");
    const page = await this._ensurePage(signal);
    const browser = this._browser;
    const context = this._context;
    if (!browser || !context) throw new Error("Browser context is unavailable.");
    const currentUrl = page.url();
    const storageState = await context.storageState();
    const intervalMs = clampInt(p["keyframeIntervalMs"], 500, 250, 5_000);
    const width = clampInt(p["width"], page.viewportSize()?.width ?? 1280, 320, 1920);
    const height = clampInt(p["height"], page.viewportSize()?.height ?? 800, 240, 1080);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "blacksite-video-"));

    await page.close().catch(() => { /* context close below is authoritative */ });
    await context.close();
    this._page = null;
    this._context = null;
    let recordingContext: BrowserContext | undefined;
    try {
      recordingContext = await browser.newContext({
        viewport: { width, height },
        userAgent: USER_AGENT,
        acceptDownloads: false,
        serviceWorkers: "block",
        storageState,
        recordVideo: { dir: directory, size: { width, height } },
      });
      await this._installLocalBoundary(recordingContext);
      const recordingPage = await recordingContext.newPage();
      this._context = recordingContext;
      this._page = recordingPage;
      this._attachTelemetry(recordingPage);
      if (currentUrl && currentUrl !== "about:blank") {
        await recordingPage.goto(currentUrl, { waitUntil: "load", timeout: 30_000 });
      }
      throwIfBrowserCancelled(signal);
    } catch (error) {
      // No session is registered yet, so video_stop would refuse to finalize this. Left in
      // place, the recording context kept writing video for every later action into a temp
      // directory nothing removes — once per failed start (a reload that timed out, a cancel).
      // Dropping the handles lets the next action open an ordinary context.
      if (recordingContext && this._context === recordingContext) {
        this._context = null;
        this._page = null;
      }
      await recordingContext?.close().catch(() => { /* already gone */ });
      try { fs.rmSync(directory, { recursive: true, force: true }); } catch { /* temp dir; best effort */ }
      throw error;
    }

    const session: BrowserVideoSession = {
      directory,
      startedAt: Date.now(),
      intervalMs,
      capturing: false,
      frames: [],
    };
    this._videoSession = session;
    const captureFrame = async () => {
      if (this._videoSession !== session || session.capturing) return;
      session.capturing = true;
      try {
        const activePage = this._page;
        if (!activePage || activePage.isClosed()) return;
        // Preserve coverage across long recordings instead of filling the budget with only the
        // first minute. Repeated compaction progressively lowers historical sampling density;
        // the newest interval remains dense and the full video stays canonical until retention.
        if (session.frames.length >= MAX_VIDEO_KEYFRAMES) {
          session.frames = session.frames.filter((_frame, index) => index % 2 === 0);
        }
        const bytes = await activePage.screenshot({ type: "jpeg", quality: 72 });
        session.frames.push({ elapsedMs: Date.now() - session.startedAt, dataUrl: `data:image/jpeg;base64,${bytes.toString("base64")}` });
      } catch { /* navigation can briefly make a keyframe unavailable; the video remains canonical */ }
      finally { session.capturing = false; }
    };
    await captureFrame();
    session.timer = setInterval(() => { void captureFrame(); }, intervalMs);
    session.timer.unref?.();
    return { ok: true, recording: true, keyframeIntervalMs: intervalMs, pageReloaded: currentUrl !== "about:blank", startedAt: new Date(session.startedAt).toISOString() };
  }

  private async _stopVideo(signal?: AbortSignal): Promise<unknown> {
    const session = this._videoSession;
    const page = this._page;
    const context = this._context;
    const browser = this._browser;
    if (!session || !page || !context || !browser) throw new Error("No browser video recording is active.");
    if (session.timer) clearInterval(session.timer);
    while (session.capturing) await new Promise((resolve) => setTimeout(resolve, 10));
    try {
      const bytes = await page.screenshot({ type: "jpeg", quality: 80 });
      session.frames.push({ elapsedMs: Date.now() - session.startedAt, dataUrl: `data:image/jpeg;base64,${bytes.toString("base64")}` });
    } catch { /* final frame is best-effort; recorded video still finalizes */ }
    const currentUrl = page.url();
    const storageState = await context.storageState();
    const video = page.video();
    if (!video) throw new Error("Playwright did not attach a video recorder to the page.");
    await page.close();
    await context.close();
    const videoPath = await video.path();
    this._page = null;
    this._context = null;
    this._videoSession = undefined;

    const nextContext = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      userAgent: USER_AGENT,
      acceptDownloads: false,
            serviceWorkers: "block",
      storageState,
    });
    await this._installLocalBoundary(nextContext);
    const nextPage = await nextContext.newPage();
    this._context = nextContext;
    this._page = nextPage;
    this._attachTelemetry(nextPage);
    if (currentUrl && currentUrl !== "about:blank") await nextPage.goto(currentUrl, { waitUntil: "load", timeout: 30_000 });
    throwIfBrowserCancelled(signal);
    return {
      ok: true,
      recording: false,
      videoPath,
      temporaryDirectory: session.directory,
      durationMs: Math.max(0, Date.now() - session.startedAt),
      keyframeIntervalMs: session.intervalMs,
      keyframes: session.frames,
      pageReloaded: currentUrl !== "about:blank",
    };
  }

  /**
   * Capture the same subject from several perspectives in one step.
   *
   * A single screenshot answers "does it render". Design work asks a different question — what
   * does it look like *from the other side*, at the other breakpoint, with that parameter
   * changed — and answering it with N separate steps scatters the evidence across N observations
   * that nothing relates to each other. Here every frame lands in one observation, which is
   * already the right shape: `ObservationBundle.visualArtifactIds` has always been an array.
   *
   * Three perspective kinds, because they cover genuinely different axes:
   *  - `script`  — run a snippet between captures. This is the general case and the one that
   *                drives a 3D camera: orbit the scene, re-render, capture, repeat.
   *  - `viewport`— resize between captures, i.e. a responsive breakpoint sweep.
   *  - `scroll`  — move down the page between captures, for long documents.
   *
   * Each frame is returned with the label and inputs that produced it, so a later comparison is
   * between named perspectives rather than between anonymous images.
   */
  private async _captureMatrix(p: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const page = await this._ensurePage(signal);
    const perspectives = Array.isArray(p["perspectives"])
      ? (p["perspectives"] as Record<string, unknown>[]).slice(0, MAX_MATRIX_FRAMES)
      : [];
    if (perspectives.length === 0) {
      throw new Error("capture_matrix requires a non-empty 'perspectives' array.");
    }

    const fullPage = p["fullPage"] === true;
    const settleMs = clampInt(p["settleMs"], 0, 0, MAX_MATRIX_SETTLE_MS);
    const original = page.viewportSize();
    const frames: Array<Record<string, unknown>> = [];

    try {
      for (const [index, perspective] of perspectives.entries()) {
        const label = String(perspective["label"] ?? `perspective-${index + 1}`);
        const applied: Record<string, unknown> = {};

        const script = perspective["script"];
        if (typeof script === "string" && script.trim()) {
          // Same evaluation surface as browser:evaluate — no new capability, just applied
          // between captures so the change and its consequence stay in one observation.
          await page.evaluate(script);
          applied["script"] = true;
          throwIfBrowserCancelled(signal);
        }

        const width = Number(perspective["width"]);
        const height = Number(perspective["height"]);
        if (Number.isFinite(width) && Number.isFinite(height)) {
          await page.setViewportSize({
            width: clampInt(width, 1280, 200, 4096),
            height: clampInt(height, 800, 200, 4096),
          });
          applied["viewport"] = { width, height };
          throwIfBrowserCancelled(signal);
        }

        const scrollY = Number(perspective["scrollY"]);
        if (Number.isFinite(scrollY)) {
          await page.evaluate(`window.scrollTo(0, ${Math.trunc(scrollY)})`);
          applied["scrollY"] = Math.trunc(scrollY);
          throwIfBrowserCancelled(signal);
        }

        // Animations, transitions and a WebGL re-render all need a frame or two before the
        // capture is of the *new* state rather than the old one.
        if (settleMs > 0) await page.waitForTimeout(settleMs);
        throwIfBrowserCancelled(signal);

        const buffer = await page.screenshot({ fullPage, type: "png" });
        throwIfBrowserCancelled(signal);
        frames.push({
          label,
          index,
          dataUrl: `data:image/png;base64,${buffer.toString("base64")}`,
          sizeBytes: buffer.length,
          ...(Object.keys(applied).length ? { applied } : {}),
        });
      }
    } finally {
      // Leave the page as it was found. A capture sweep that silently resizes the viewport would
      // change the meaning of every later step in the run.
      if (original) await page.setViewportSize(original).catch(() => { /* page may be gone */ });
    }

    return { ok: true, frames, frameCount: frames.length, url: page.url(), fullPage };
  }

  private async _getText(p: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const page     = await this._ensurePage(signal);
    const selector = p["selector"] ? String(p["selector"]) : null;
    const text     = selector
      ? await page.locator(selector).first().innerText({ timeout: 10_000 })
      : await page.evaluate(() => {
          // runs inside the browser page context — document is available there
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          return (globalThis as any).document?.body?.innerText ?? "";
        }) as string;
    throwIfBrowserCancelled(signal);
    return { ok: true, text: text.slice(0, 50_000), truncated: text.length > 50_000 };
  }

  private async _evaluate(p: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const page   = await this._ensurePage(signal);
    const script = String(p["script"] ?? "");
    // page.evaluate(string) evaluates the JS expression/block inside the browser context
    const result = await page.evaluate(script);
    throwIfBrowserCancelled(signal);
    return { ok: true, result };
  }

  /**
   * Sequence-only inspection primitive. It deliberately captures no request/response
   * bodies, headers, cookies, storage values, or form values. URLs have credentials and
   * query values removed before leaving the runner.
   */
  private async _captureState(p: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const page = await this._ensurePage(signal);
    const since = Number.isFinite(Number(p["sinceTelemetrySequence"]))
      ? Math.max(0, Number(p["sinceTelemetrySequence"]))
      : 0;
    const structural = await page.evaluate(
      ({ maxDomChars, maxA11yNodes }) => {
        // This callback executes inside the browser, while the extension-host
        // tsconfig intentionally has no DOM lib. Keep the DOM value scoped and
        // structurally dynamic rather than adding browser globals to host code.
        const browserGlobal = globalThis as unknown as {
          document: {
            documentElement: { cloneNode(deep: boolean): any };
            body?: { querySelectorAll(selector: string): Iterable<any> };
            baseURI: string;
          };
          innerWidth: number;
          innerHeight: number;
          devicePixelRatio: number;
        };
        const browserDocument = browserGlobal.document;
        const root = browserDocument.documentElement.cloneNode(true);
        root.querySelectorAll("script,style,noscript").forEach((node: any) => node.remove());
        root.querySelectorAll("input,textarea,select,option").forEach((node: any) => {
          node.removeAttribute("value");
          node.removeAttribute("checked");
          node.removeAttribute("selected");
        });
        root.querySelectorAll("[href],[src],[action]").forEach((node: any) => {
          for (const attr of ["href", "src", "action"]) {
            const value = node.getAttribute(attr);
            if (!value) continue;
            try {
              const url = new URL(value, browserDocument.baseURI);
              for (const key of [...url.searchParams.keys()]) url.searchParams.set(key, "[redacted]");
              url.username = "";
              url.password = "";
              url.hash = "";
              node.setAttribute(attr, url.toString());
            } catch {
              node.setAttribute(attr, value.slice(0, 2_000));
            }
          }
        });
        const html = root.outerHTML;

        const nodes: Array<Record<string, unknown>> = [];
        const elements: any[] = browserDocument.body
          ? Array.from(browserDocument.body.querySelectorAll("a,button,input,select,textarea,[role],[aria-label],h1,h2,h3,h4,h5,h6"))
          : [];
        for (const element of elements.slice(0, maxA11yNodes)) {
          const box = element.getBoundingClientRect();
          const label = element.getAttribute("aria-label")
            ?? element.getAttribute("alt")
            ?? element.innerText
            ?? element.textContent
            ?? "";
          nodes.push({
            tag: element.tagName.toLowerCase(),
            role: element.getAttribute("role") ?? undefined,
            label: label.trim().replace(/\s+/g, " ").slice(0, 500),
            disabled: element.hasAttribute("disabled") || element.getAttribute("aria-disabled") === "true",
            hidden: box.width === 0 || box.height === 0,
            bounds: {
              x: Math.round(box.x),
              y: Math.round(box.y),
              width: Math.round(box.width),
              height: Math.round(box.height),
            },
          });
        }
        return {
          dom: html.slice(0, maxDomChars),
          domTruncated: html.length > maxDomChars,
          accessibility: nodes,
          accessibilityTruncated: elements.length > maxA11yNodes,
          viewport: {
            width: browserGlobal.innerWidth,
            height: browserGlobal.innerHeight,
            devicePixelRatio: browserGlobal.devicePixelRatio,
          },
        };
      },
      { maxDomChars: MAX_DOM_SNAPSHOT_CHARS, maxA11yNodes: MAX_ACCESSIBILITY_NODES },
    );
    throwIfBrowserCancelled(signal);
    const telemetry = this._telemetry.filter((event) => event.sequence > since);
    return {
      ok: true,
      url: sanitizedUrl(page.url()),
      title: await page.title(),
      ...structural,
      telemetry,
      telemetrySequence: this._telemetrySequence,
    };
  }

  private async _wait(p: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const page = await this._ensurePage(signal);
    const selector = p["selector"] ? String(p["selector"]) : "";
    if (selector) {
      await page.waitForSelector(selector, { timeout: clampTimeout(p["timeoutMs"], 10_000) });
      throwIfBrowserCancelled(signal);
      return { ok: true, waitedFor: selector };
    }
    const ms = clampTimeout(p["timeoutMs"], 1_000);
    await page.waitForTimeout(ms);
    throwIfBrowserCancelled(signal);
    return { ok: true, waitedMs: ms };
  }

  /**
   * Resize the page viewport. Added for question-card preview rendering
   * (src/preview-render.ts), which has to capture a preview at the exact size the chat frame will
   * give it — a rehearsal shot at the default 1280x800 would show different wrapping and
   * breakpoints from the surface the user ends up looking at.
   *
   * Additive on purpose: parameterising `navigate` instead would have changed the behaviour of a
   * tool the agent already uses for unrelated work.
   */
  private async _setViewport(p: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const page = await this._ensurePage(signal);
    const current = page.viewportSize();
    const width = clampInt(p["width"], current?.width ?? 1280, 120, 2000);
    const height = clampInt(p["height"], current?.height ?? 800, 120, 2000);
    await page.setViewportSize({ width, height });
    throwIfBrowserCancelled(signal);
    return { ok: true, width, height };
  }

  // ── Isolated document rendering (question-card previews) ─────────────────────

  private _renderBrowser?: Promise<Browser>;
  private _renderIdleTimer?: ReturnType<typeof setTimeout>;
  private _rendersInFlight = 0;

  /**
   * Work with a host-served loopback document outside the agent's browser session.
   *
   * Preview rendering used to be driven through `dispatch` against the agent's own page, and that
   * failed in three separate ways. The resize ran while the page was still on about:blank, which
   * the origin-scope check treats as an escape, so the page was closed and every render came back
   * at the default 1280×800 regardless of the size asked for. `set_viewport` and `evaluate` are
   * approval-gated because they normally act on a page the agent navigated to, so every render
   * raised two approval cards for the host's own document — and in a delegated lane, which has no
   * approver, that aborted the whole lane. And navigating the shared page threw away whatever
   * the agent had been testing there.
   *
   * None of those gates protect anything here: the host wrote the document, serves it from an
   * unguessable loopback route under a no-network CSP, and reads back a value it defined itself.
   * So each render gets a fresh context in a dedicated headless browser — sized exactly, confined
   * to that one origin, closed afterwards — and never touches the agent's page or asks anyone.
   * Headless also means no window opens and takes focus on every render, which on macOS pulled
   * the user out of the editor.
   */
  async withDocument<T>(request: DocumentRequest, use: (document: DocumentPage) => Promise<T>, signal?: AbortSignal): Promise<T> {
    let origin: string;
    try {
      origin = new URL(request.url).origin;
    } catch {
      throw new Error("Render target is not a valid URL.");
    }
    if (!isLoopbackOrigin(origin)) throw new Error("Only host-served loopback documents can be rendered.");
    if (signal?.aborted) throw new BrowserActionCancelledError();

    this._rendersInFlight += 1;
    if (this._renderIdleTimer) clearTimeout(this._renderIdleTimer);
    let context: BrowserContext | undefined;
    const onAbort = () => { void context?.close().catch(() => undefined); };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const browser = await this._acquireRenderBrowser();
      context = await browser.newContext({
        viewport: { width: request.width, height: request.height },
        deviceScaleFactor: request.sharpness ?? 1,
        acceptDownloads: false,
        serviceWorkers: "block",
      });
      await context.route("**/*", async (route) => {
        let allowed = false;
        try { allowed = new URL(route.request().url()).origin === origin; } catch { /* malformed */ }
        await (allowed ? route.continue() : route.abort("blockedbyclient")).catch(() => undefined);
      });
      await context.routeWebSocket("**/*", (socket) => { void socket.close({ code: 1008, reason: "No network in previews" }); });
      if (signal?.aborted) throw new BrowserActionCancelledError();
      const page = await context.newPage();
      if (request.holdClock) {
        await page.clock.install({ time: 0 });
        await page.clock.pauseAt(1);
      }
      await page.goto(request.url, { waitUntil: "load", timeout: 30_000 });
      const result = await use(new IsolatedDocument(page, signal));
      if (signal?.aborted) throw new BrowserActionCancelledError();
      return result;
    } catch (error) {
      // Aborting closes the context under whatever was running, which fails with its own words.
      if (signal?.aborted) throw new BrowserActionCancelledError();
      throw error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      await context?.close().catch(() => undefined);
      this._rendersInFlight -= 1;
      this._scheduleRenderBrowserIdleClose();
    }
  }

  /** One headless browser shared by every render, launched on first use. A failed launch is not
   *  cached, so installing a browser mid-session is picked up by the next render. */
  private async _acquireRenderBrowser(): Promise<Browser> {
    const pending = this._renderBrowser;
    const existing = pending ? await pending.catch(() => undefined) : undefined;
    if (existing?.isConnected()) return existing;
    // Two renders that both found the old browser dead would otherwise each launch one, and the
    // first launch is orphaned the moment the second overwrites the handle: nothing closes it,
    // idle close included, so a headless Chromium outlived every burst of parallel previews.
    if (this._renderBrowser && this._renderBrowser !== pending) return this._acquireRenderBrowser();
    const launching = this._launch(true);
    this._renderBrowser = launching;
    try {
      const browser = await launching;
      browser.on("disconnected", () => { if (this._renderBrowser === launching) this._renderBrowser = undefined; });
      return browser;
    } catch (error) {
      if (this._renderBrowser === launching) this._renderBrowser = undefined;
      throw error;
    }
  }

  /** Previews come in bursts (render, adjust, re-render); keep the browser warm across a burst and
   *  release the process once the agent has moved on. */
  private _scheduleRenderBrowserIdleClose(): void {
    if (this._rendersInFlight > 0) return;
    if (this._renderIdleTimer) clearTimeout(this._renderIdleTimer);
    this._renderIdleTimer = setTimeout(() => {
      this._renderIdleTimer = undefined;
      if (this._rendersInFlight > 0) return;
      const closing = this._renderBrowser;
      this._renderBrowser = undefined;
      void closing?.then((browser) => browser.close()).catch(() => undefined);
    }, 90_000);
    this._renderIdleTimer.unref?.();
  }

  async dispose(): Promise<void> {
    this._generation++;
    this._localOrigins.clear();
    if (this._renderIdleTimer) clearTimeout(this._renderIdleTimer);
    const renderBrowser = this._renderBrowser;
    this._renderBrowser = undefined;
    await renderBrowser?.then((browser) => browser.close()).catch(() => undefined);
    if (this._videoSession?.timer) clearInterval(this._videoSession.timer);
    const videoDirectory = this._videoSession?.directory;
    this._videoSession = undefined;
    await this._page?.close().catch(() => { /* ignore */ });
    await this._context?.close().catch(() => { /* ignore */ });
    await this._browser?.close().catch(() => { /* ignore */ });
    this._page = null;
    if (videoDirectory) fs.rmSync(videoDirectory, { recursive: true, force: true });
    this._context = null;
    this._browser = null;
    this._telemetry = [];
    this._telemetrySequence = 0;
  }
}

/** Moves every CSS and Web animation in the frame to where a held clock says it should be: the
 *  clock stops timers and animation frames, but the browser runs these itself. */
const HOLD_ANIMATIONS = `(function (elapsed) {
  var held = window.__heldAnimations = window.__heldAnimations || { now: 0, started: new Map() };
  document.getAnimations().forEach(function (animation) {
    if (!(animation.timeline instanceof DocumentTimeline)) return;
    if (!held.started.has(animation)) { held.started.set(animation, held.now); animation.pause(); }
  });
  held.now += elapsed;
  held.started.forEach(function (since, animation) { animation.currentTime = held.now - since; });
})`;
/** How finely held animations are stepped: one that begins part-way is at most this far out. */
const HELD_STEP_MS = 100;

class IsolatedDocument implements DocumentPage {
  constructor(private readonly page: Page, private readonly signal?: AbortSignal) {}

  private check(): void {
    if (this.signal?.aborted) throw new BrowserActionCancelledError();
  }

  async call(name: string, argument?: unknown): Promise<unknown> {
    this.check();
    return this.page.evaluate(([path, value]) => {
      const steps = (path as string).split(".");
      let owner: unknown = globalThis;
      for (const step of steps.slice(0, -1)) owner = (owner as Record<string, unknown>)[step];
      return (owner as Record<string, (input: unknown) => unknown>)[steps[steps.length - 1]!]!(value);
    }, [name, argument] as const);
  }

  async evaluate(expression: string, where: "document" | "frame" = "document"): Promise<unknown> {
    this.check();
    if (where === "document") return this.page.evaluate(expression);
    const frame = this.page.frames().find((candidate) => candidate.parentFrame() === this.page.mainFrame());
    if (!frame) throw new Error("The document hosts no frame.");
    return frame.evaluate(expression);
  }

  async screenshot({ type = "png", quality, clip }: Parameters<DocumentPage["screenshot"]>[0] = {}): Promise<Buffer> {
    this.check();
    return this.page.screenshot({ type, ...(quality ? { quality } : {}), ...(clip ? { clip } : {}), timeout: 20_000 });
  }

  async resize(width: number, height: number): Promise<void> {
    this.check();
    await this.page.setViewportSize({ width, height });
  }

  async pdf({ width, height }: { width: number; height: number }): Promise<Buffer> {
    this.check();
    return this.page.pdf({ width: `${width}px`, height: `${height}px`, printBackground: true, margin: { top: 0, right: 0, bottom: 0, left: 0 } });
  }

  async advance(milliseconds: number): Promise<void> {
    await this.evaluate(`${HOLD_ANIMATIONS}(0)`, "frame");
    for (let left = milliseconds; left > 0; left -= HELD_STEP_MS) {
      const step = Math.min(left, HELD_STEP_MS);
      this.check();
      await this.page.clock.runFor(step);
      await this.evaluate(`${HOLD_ANIMATIONS}(${step})`, "frame");
    }
  }

  async wait(milliseconds: number): Promise<void> {
    await this.page.waitForTimeout(milliseconds);
    this.check();
  }
}
