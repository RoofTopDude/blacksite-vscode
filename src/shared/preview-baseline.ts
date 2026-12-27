/**
 * The stylesheet every question-card preview starts from.
 *
 * A preview runs in a sandboxed blob: iframe, which inherits nothing from the surface that
 * created it. The shell was therefore a bare white page — no theme, no fonts, no colours, no
 * metrics — and every preview had to invent an entire visual system from scratch before it could
 * show the one thing it was actually proposing. That is a tax paid on every option of every
 * question, and it is why previews came back looking like unstyled test pages rather than like
 * the product they were suggesting a change to.
 *
 * Bridging the live theme in means an option can be *drawn* rather than rebuilt, and follows
 * whatever theme the viewer is running without the preview knowing anything about it.
 *
 * Shared rather than duplicated because two surfaces render these previews — the inline frame in
 * chat and the full-size view in the editor — and a preview that looked
 * different depending on which one you opened would defeat the point of comparing them. Neither
 * caller can be handed a finished string: the values live in CSS custom properties that only
 * exist inside a webview, so each reads them itself and calls {@link buildPreviewBaselineCss}.
 */

import { readControls, readFraming, type CameraEdit, type PreviewControl, type PreviewDirection, type PreviewFraming } from "./preview-direction.js";

/** Theme variables copied into the iframe. Curated rather than exhaustive: enough to build a
 *  convincing surface, few enough to stay readable in the generated `:root` block. */
export const BRIDGED_THEME_VARS: readonly string[] = [
  "--vscode-editor-background", "--vscode-editor-foreground", "--vscode-foreground",
  "--vscode-descriptionForeground", "--vscode-focusBorder", "--vscode-panel-border",
  "--vscode-widget-border", "--vscode-button-background", "--vscode-button-foreground",
  "--vscode-button-hoverBackground", "--vscode-button-secondaryBackground",
  "--vscode-button-secondaryForeground", "--vscode-input-background", "--vscode-input-foreground",
  "--vscode-input-placeholderForeground", "--vscode-textLink-foreground", "--vscode-badge-background",
  "--vscode-badge-foreground", "--vscode-list-hoverBackground", "--vscode-list-activeSelectionBackground",
  "--vscode-editorError-foreground", "--vscode-editorWarning-foreground", "--vscode-charts-green",
  "--vscode-charts-blue", "--vscode-charts-orange", "--vscode-charts-purple", "--vscode-charts-red",
  "--vscode-editorWidget-background", "--vscode-scrollbarSlider-background",
  "--vscode-font-family", "--vscode-editor-font-family", "--vscode-font-size",
];

/**
 * Short semantic aliases layered over the bridged variables.
 *
 * These are the names the tool description advertises to the agent, and they exist so a preview
 * can say `var(--bs-accent)` without first having to know which of VS Code's several hundred
 * theme variables is the right one — the lookup problem was itself part of why previews ignored
 * the theme and hardcoded colours instead. Every alias carries a literal fallback so a preview
 * still renders sanely if a host ever fails to supply the variable behind it.
 */
export const PREVIEW_ALIAS_VARS: string =
  "--bs-bg:var(--vscode-editor-background,#1e1e1e);"
  + "--bs-fg:var(--vscode-editor-foreground,#dddddd);"
  + "--bs-muted:var(--vscode-descriptionForeground,#8b8b8b);"
  + "--bs-accent:var(--vscode-textLink-foreground,#4daafc);"
  + "--bs-border:var(--vscode-panel-border,rgba(128,128,128,.35));"
  + "--bs-surface:var(--vscode-editorWidget-background,rgba(128,128,128,.08));"
  + "--bs-danger:var(--vscode-editorError-foreground,#f14c4c);"
  + "--bs-warning:var(--vscode-editorWarning-foreground,#cca700);"
  + "--bs-success:var(--vscode-charts-green,#89d185);"
  + "--bs-radius:6px;--bs-gap:8px;"
  + "--bs-font:var(--vscode-font-family,system-ui,-apple-system,'Segoe UI',sans-serif);"
  + "--bs-mono:var(--vscode-editor-font-family,ui-monospace,'Cascadia Code',Menlo,monospace);"
  + "color-scheme:light dark;";

/** Structural rules that are safe whether or not the project stylesheet is present: a box-sizing
 *  reset, a full-bleed root, and scrollbars that match the editor's. */
const PREVIEW_STRUCTURAL_RULES: string =
  "*,*::before,*::after{box-sizing:border-box;}"
  + "html,body{margin:0;padding:0;width:100%;min-height:100%;}"
  + "::-webkit-scrollbar{width:10px;height:10px;}"
  + "::-webkit-scrollbar-thumb{background:var(--vscode-scrollbarSlider-background,rgba(128,128,128,.4));border-radius:5px;}";

/** Reset and defaults, so a preview opens on a themed surface instead of a blank page. Kept
 *  deliberately thin — it should remove boilerplate, not impose a design of its own. Used when no
 *  project stylesheet is available; otherwise {@link PREVIEW_BASE_RULES_WITH_PROJECT} applies. */
export const PREVIEW_BASE_RULES: string =
  PREVIEW_STRUCTURAL_RULES
  + "body{background:var(--bs-bg);color:var(--bs-fg);font-family:var(--bs-font);"
  + "font-size:var(--vscode-font-size,13px);line-height:1.45;-webkit-font-smoothing:antialiased;}"
  + "code,pre,kbd{font-family:var(--bs-mono);}";

/**
 * The same reset, minus every declaration the project stylesheet already owns.
 *
 * theme.css styles `body` from inside `@layer base`, and layered rules lose to unlayered ones —
 * so the standalone body rule above would quietly outrank the product's own typography and
 * background and make a preview render in the wrong font on the wrong surface. That is exactly
 * the fidelity the project sheet was bridged in to provide, so when it is present these
 * declarations stand down and let it win.
 */
export const PREVIEW_BASE_RULES_WITH_PROJECT: string = PREVIEW_STRUCTURAL_RULES;

/**
 * Assemble the baseline. `read` resolves one CSS custom property against the host surface —
 * normally `getComputedStyle(document.documentElement).getPropertyValue`. Variables that resolve
 * to nothing are dropped rather than emitted empty, so the alias fallbacks above take over.
 *
 * `hasProjectCss` says whether the caller is also injecting the compiled project stylesheet
 * (src/preview-assets.ts) ahead of this baseline. The bridged `--vscode-*` block is emitted either
 * way: theme.css resolves its own tokens through those variables, so without them the project
 * sheet would render against its hardcoded fallbacks instead of the user's live theme.
 */
export function buildPreviewBaselineCss(
  read: (name: string) => string,
  hasProjectCss = false,
): string {
  const bridged = BRIDGED_THEME_VARS
    .map((name) => [name, (read(name) || "").trim()] as const)
    .filter(([, value]) => value !== "")
    .map(([name, value]) => `${name}:${value};`)
    .join("");
  const rules = hasProjectCss ? PREVIEW_BASE_RULES_WITH_PROJECT : PREVIEW_BASE_RULES;
  return `:root{${bridged}${PREVIEW_ALIAS_VARS}}${rules}`;
}

/**
 * Defaults for a preview written as plain HTML, so a mock-up looks like a considered interface
 * before any CSS is written for it.
 *
 * Bare elements are styled from the lowest cascade layer, where any project stylesheet beats them:
 * a product's own buttons must look like the product's. The `bs-` classes are unlayered, because
 * resets such as Tailwind's preflight are layered and would otherwise strip them back to nothing.
 */
export const PREVIEW_KIT_CSS: string = "@layer bs-kit{"
  + "h1,h2,h3,h4{margin:0;font-weight:600;line-height:1.25;letter-spacing:-.01em;}h1{font-size:1.6em;}h2{font-size:1.3em;}h3{font-size:1.1em;}h4{font-size:1em;}"
  + "p,ul,ol,dl,figure{margin:0;}ul,ol{padding-left:1.3em;}a{color:var(--bs-accent);text-decoration:none;}"
  + "hr{border:0;border-top:1px solid var(--bs-border);margin:0;width:100%;}img,svg,video,canvas{max-width:100%;}"
  + "button{font:inherit;color:inherit;background:var(--bs-surface);border:1px solid var(--bs-border);border-radius:var(--bs-radius);padding:5px 11px;cursor:pointer;}"
  + "input,select,textarea{font:inherit;color:inherit;background:transparent;border:1px solid var(--bs-border);border-radius:var(--bs-radius);padding:5px 9px;max-width:100%;}"
  + "table{border-collapse:collapse;width:100%;}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--bs-border);}th{font-weight:500;color:var(--bs-muted);}"
  + "code{font-size:.92em;}}"
  + ".bs-stack{display:flex;flex-direction:column;gap:var(--bs-gap);}"
  + ".bs-row{display:flex;align-items:center;gap:var(--bs-gap);min-width:0;}"
  + ".bs-between{display:flex;align-items:center;justify-content:space-between;gap:var(--bs-gap);}"
  + ".bs-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:var(--bs-gap);}"
  + ".bs-grow{flex:1;min-width:0;}"
  + ".bs-card{border:1px solid var(--bs-border);border-radius:var(--bs-radius);background:var(--bs-surface);padding:12px;}"
  + ".bs-list{border:1px solid var(--bs-border);border-radius:var(--bs-radius);overflow:hidden;}"
  + ".bs-list>*{padding:8px 11px;}.bs-list>*+*{border-top:1px solid var(--bs-border);}"
  + ".bs-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;font:inherit;font-weight:500;line-height:1.3;color:inherit;background:transparent;border:1px solid var(--bs-border);border-radius:var(--bs-radius);padding:5px 12px;cursor:pointer;}"
  + ".bs-btn-primary{background:var(--vscode-button-background,#0e639c);border-color:transparent;color:var(--vscode-button-foreground,#fff);}"
  + ".bs-input{display:block;width:100%;font:inherit;color:inherit;background:transparent;border:1px solid var(--bs-border);border-radius:var(--bs-radius);padding:6px 10px;}"
  + ".bs-badge{display:inline-flex;align-items:center;font-size:.85em;line-height:1.5;padding:0 7px;border-radius:4px;background:color-mix(in srgb,var(--bs-fg) 10%,transparent);color:var(--bs-muted);}"
  + ".bs-muted{color:var(--bs-muted);}.bs-small{font-size:.88em;}.bs-title{font-weight:600;}"
  + ".bs-active{background:color-mix(in srgb,var(--bs-accent) 16%,transparent);}"
  + ".bs-bar{height:6px;border-radius:3px;background:color-mix(in srgb,var(--bs-fg) 12%,transparent);overflow:hidden;}.bs-bar>*{height:100%;background:var(--bs-accent);}"
  + ".bs-line{height:9px;border-radius:3px;background:color-mix(in srgb,var(--bs-fg) 13%,transparent);}"
  + ".bs-avatar{width:26px;height:26px;border-radius:50%;flex:none;background:color-mix(in srgb,var(--bs-fg) 18%,transparent);}"
  + ".bs-window{border:1px solid var(--bs-border);border-radius:8px;overflow:hidden;background:var(--bs-bg);}";

/** Messages a preview sends to the surface that hosts it. */
export type PreviewSignal =
  /** Something threw; the preview may be broken. */
  | { status: "error"; message: string }
  /** Something was refused or missing; the preview still ran. */
  | { status: "warning"; message: string }
  /** What the content measures, and whether there is anything to see. */
  | { status: "size"; height: number; blank: boolean }
  /** The preview is a scene or a sound with a timeline (src/webview/react/preview-runtime/stage.ts). */
  | ({ status: "timeline" } & PreviewTimeline)
  /** Where that timeline is now. */
  | { status: "time"; time: number; playing: boolean; audible: boolean }
  /** The timeline's first picture is on screen. */
  | { status: "drawn" }
  /** Where the camera is now, while it is being moved by hand. */
  | { status: "framing"; framing: PreviewFraming };

/** The sandbox every preview runs in, and what it is allowed to do inside it. Here once, so the
 *  card and the check that runs before it cannot drift apart. `autoplay` lets a sound start from
 *  the card's own play button, which is a click outside the frame. */
export const PREVIEW_SANDBOX = "allow-scripts";
export const PREVIEW_ALLOW = "autoplay";

/** What a preview says about the timeline it runs on. */
export interface PreviewTimeline {
  kind: "scene" | "sound";
  duration: number;
  fps: number;
  /** Width divided by height, for a scene. */
  aspect?: number;
  shots: Array<{ name: string; at: number }>;
  /** Whether there is anything to hear. */
  sound: boolean;
  /** The sounds it is made of, each of which can be muted on its own. */
  tracks: Array<{ name: string; at: number; seconds?: number }>;
  /** The tracks are alternatives heard one after another, not parts heard together. */
  compared?: boolean;
  /** The shots are steps to go through one at a time: the slides of a deck. */
  steps?: boolean;
  /** It has a camera that can be moved by hand. */
  camera?: boolean;
  /** Sliders the scene offers. */
  controls?: PreviewControl[];
}

/** What the page around a preview tells its timeline to do. */
export interface PreviewTransport {
  __qcardTransport: "play" | "pause" | "seek" | "direct";
  time?: number;
  audible?: boolean;
  /** Tracks to silence, by position. */
  muted?: number[];
  /** With "direct": everything set by hand so far. Absent puts the scene back as it was written. */
  direction?: PreviewDirection;
  /** With "direct": the framing now in the user's hands. */
  edit?: CameraEdit;
}

/** Names and times off a timeline that crossed from a preview, which can send anything. */
function readMarks(value: unknown): Array<{ name: string; at: number; seconds?: number }> {
  return (Array.isArray(value) ? value : []).slice(0, 100).flatMap((mark: unknown) => {
    const { name, at, seconds } = (mark ?? {}) as Record<string, unknown>;
    return typeof name === "string" && typeof at === "number" && Number.isFinite(at)
      ? [{ name: name.slice(0, 80), at, ...(typeof seconds === "number" && seconds > 0 ? { seconds } : {}) }]
      : [];
  });
}

export function readPreviewTimeline(value: unknown): PreviewTimeline | null {
  if (!value || typeof value !== "object") return null;
  const { kind, duration, fps, aspect, shots, sound, tracks, compared, steps, camera, controls } = value as Record<string, unknown>;
  if (typeof duration !== "number" || !(duration > 0) || !Number.isFinite(duration)) return null;
  return {
    kind: kind === "sound" ? "sound" : "scene",
    duration,
    fps: typeof fps === "number" && fps > 0 ? fps : 30,
    ...(typeof aspect === "number" && aspect > 0 ? { aspect } : {}),
    shots: readMarks(shots).map(({ name, at }) => ({ name, at })),
    sound: sound === true,
    tracks: readMarks(tracks),
    ...(compared === true ? { compared: true } : {}),
    ...(steps === true ? { steps: true } : {}),
    ...(camera === true ? { camera: true } : {}),
    ...(readControls(controls).length ? { controls: readControls(controls) } : {}),
  };
}

export function readPreviewSignal(data: unknown): PreviewSignal | null {
  if (!data || typeof data !== "object" || (data as Record<string, unknown>)["__qcardPreview"] !== true) return null;
  const { status, message, height, blank } = data as Record<string, unknown>;
  if (status === "error" || status === "warning") return { status, message: String(message ?? "Script error").slice(0, 600) };
  if (status === "size" && typeof height === "number" && Number.isFinite(height)) return { status, height, blank: blank === true };
  if (status === "timeline") {
    const timeline = readPreviewTimeline(data);
    return timeline && { status, ...timeline };
  }
  if (status === "time") {
    const { time, playing, audible } = data as Record<string, unknown>;
    if (typeof time === "number" && Number.isFinite(time)) return { status, time, playing: playing === true, audible: audible === true };
  }
  if (status === "drawn") return { status };
  if (status === "framing") {
    const framing = readFraming((data as Record<string, unknown>)["framing"]);
    return framing ? { status, framing } : null;
  }
  return null;
}

/**
 * The script that runs before anything else in a preview.
 *
 * A preview lives in a sandboxed frame with no origin of its own, where reading `localStorage`,
 * `document.cookie` or calling `history.pushState` throws. Real application code does all three on
 * its first line, so previews built from a project rendered in the agent's check and came up blank
 * in front of the user. Those APIs get working in-memory stand-ins here.
 *
 * It also reports what the frame cannot say for itself: errors, what the content policy refused,
 * how tall the content is, and whether there is anything to see at all. Reports go to the parent
 * frame; errors are kept on `window.__previewErrors` as well.
 */
export function buildPreviewBoot(): string {
  return `(function () {
  var errors = window.__previewErrors = [];
  var seen = {};
  function send(message) {
    message.__qcardPreview = true;
    try { parent.postMessage(message, '*'); } catch (e) { /* nobody is listening */ }
  }
  function report(status, text) {
    text = String(text || 'Script error');
    if (seen[status + text]) return;
    seen[status + text] = true;
    if (status === 'error') errors.push(text);
    send({ status: status, message: text });
  }
  window.addEventListener('error', function (e) {
    var el = e.target;
    if (el && el !== window && el.tagName) {
      var from = String(el.currentSrc || el.src || el.href || '');
      report('warning', '<' + el.tagName.toLowerCase() + '> did not load' + (from ? ': ' + from.slice(0, 160) : ''));
      return;
    }
    report('error', (e.error && e.error.message) || e.message);
  }, true);
  window.addEventListener('unhandledrejection', function (e) {
    var r = e && e.reason; report('error', r && r.message ? r.message : r);
  });
  document.addEventListener('securitypolicyviolation', function (e) {
    var directive = String(e.effectiveDirective || e.violatedDirective || '');
    var from = String(e.blockedURI || '').slice(0, 160);
    if (directive === 'script-src-attr') report('error', 'Inline event attributes such as onclick="…" do not run in previews. Attach the handler with addEventListener in a script element.');
    else if (/^script-src/.test(directive)) report('error', from === 'eval' ? 'eval and new Function are blocked in previews.' : 'A script was blocked (' + from + '). Previews have no network; write the script inline.');
    else if (/^(img|media)-src/.test(directive)) report('error', 'An image was blocked (' + from + '). Previews have no network; use inline SVG, a data: URL, or an image preview.');
    else report('warning', 'Blocked by the preview sandbox: ' + directive + ' ' + from);
  });

  ['localStorage', 'sessionStorage'].forEach(function (name) {
    try { window[name].getItem('probe'); return; } catch (e) { /* no origin, so no storage */ }
    var data = Object.create(null);
    var api = {
      getItem: function (key) { key = String(key); return key in data ? data[key] : null; },
      setItem: function (key, value) { data[String(key)] = String(value); },
      removeItem: function (key) { delete data[String(key)]; },
      clear: function () { data = Object.create(null); },
      key: function (index) { var keys = Object.keys(data); return index < keys.length ? keys[index] : null; }
    };
    var store = new Proxy(api, {
      get: function (target, key) { return key === 'length' ? Object.keys(data).length : key in target ? target[key] : data[key]; },
      set: function (target, key, value) { data[key] = String(value); return true; },
      has: function (target, key) { return key in target || key in data; },
      deleteProperty: function (target, key) { delete data[key]; return true; }
    });
    try { Object.defineProperty(window, name, { configurable: true, value: store }); } catch (e) { /* keep the original */ }
  });
  try { void document.cookie; } catch (e) {
    var jar = '';
    try { Object.defineProperty(document, 'cookie', { configurable: true, get: function () { return jar; }, set: function (value) { jar = String(value).split(';')[0]; } }); } catch (x) { /* keep the original */ }
  }
  ['pushState', 'replaceState'].forEach(function (name) {
    var original = history[name];
    history[name] = function (state, title) {
      try { return original.apply(history, arguments); } catch (e) { return original.call(history, state, title || ''); }
    };
  });

  window.addEventListener('message', function (e) {
    var data = e.data;
    if (e.source !== parent || !data || typeof data.__qcardValue !== 'number') return;
    var value = data.__qcardValue, root = document.documentElement;
    root.style.setProperty('--value', value);
    root.style.setProperty('--value-percent', (data.percent || 0) + '%');
    window.previewValue = value;
    document.querySelectorAll('[data-value]').forEach(function (el) { el.textContent = data.text || String(value); });
    window.dispatchEvent(new CustomEvent('previewvalue', { detail: value }));
  });

  function isBlank(body) {
    if ((body.innerText || '').trim()) return false;
    if (body.querySelector('canvas,svg,img,video,input,button,select,textarea,progress,meter,hr,iframe')) return false;
    var all = body.querySelectorAll('*');
    for (var i = 0; i < all.length && i < 400; i++) {
      var box = all[i].getBoundingClientRect();
      if (box.width < 1 || box.height < 1) continue;
      var style = getComputedStyle(all[i]);
      if (style.backgroundImage !== 'none' || !/^(transparent|rgba\\(0, 0, 0, 0\\))$/.test(style.backgroundColor) || parseFloat(style.borderTopWidth) > 0) return false;
    }
    return true;
  }
  var last = '';
  function measure() {
    var body = document.body, root = document.documentElement;
    if (!body) return;
    var range = document.createRange();
    range.selectNodeContents(body);
    var style = getComputedStyle(body);
    var height = range.getBoundingClientRect().bottom + window.scrollY + (parseFloat(style.paddingBottom) || 0) + (parseFloat(style.marginBottom) || 0);
    if (root.scrollHeight > root.clientHeight + 1) height = Math.max(height, root.scrollHeight);
    // A scene fills whatever frame it is given, so it says itself how tall that should be.
    if (window.__previewStage) height = window.__previewStage.height();
    var next = { status: 'size', height: Math.ceil(height), blank: isBlank(body) };
    var key = next.height + ':' + next.blank;
    if (key === last) return;
    last = key;
    send(next);
  }
  window.__previewMeasure = measure;
  function watch() {
    measure();
    if (window.ResizeObserver && document.body) new ResizeObserver(measure).observe(document.body);
    if (window.MutationObserver) {
      var queued = false;
      new MutationObserver(function () {
        if (queued) return;
        queued = true;
        setTimeout(function () { queued = false; measure(); }, 80);
      }).observe(document.documentElement, { childList: true, subtree: true });
    }
    [120, 400, 1200].forEach(function (ms) { setTimeout(measure, ms); });
  }
  if (document.readyState === 'complete') watch(); else window.addEventListener('load', watch);
})();`;
}

export interface PreviewDocumentParts {
  /** A mock-up, or the shell `code` draws into. A fragment is given a page of its own. */
  html?: string;
  /** The preview's own module code. */
  code?: string;
  /** The project's compiled stylesheet (src/preview-assets.ts), injected first so the preview's
   *  own rules still win on order. */
  projectCss?: string;
  /** Bridged theme variables and reset, from {@link buildPreviewBaselineCss}. */
  baselineCss: string;
  /** CSS extracted from a mount build's component-level imports. */
  extraCss?: string;
  /** Content-policy nonce of the page hosting the frame, which the frame inherits. */
  nonce?: string;
  /** The preview is being looked at one chosen moment at a time, so a timeline holds still. */
  capture?: boolean;
}

const HEAD = "<!DOCTYPE html><html><head><meta charset=\"utf-8\">";
const EMPTY_SHELL = `${HEAD}</head><body></body></html>`;
const WHOLE_PAGE = /<(?:!doctype|html|head|body)\b/i;

/**
 * Notices when the graphics process drops what was being drawn, which leaves a canvas blank for good.
 * It happens when a graphics driver resets, and on Windows to the first scene after a cold start.
 */
const WATCH_GRAPHICS = `(function () {
  function lost() {
    if (window.__previewGraphicsLost) return;
    window.__previewGraphicsLost = true;
    parent.postMessage({ __qcardPreview: true, status: 'warning', message: 'The graphics card dropped this preview while it was being drawn, so a canvas in it may be blank. That is usually the computer and not the code.' }, '*');
  }
  var getContext = HTMLCanvasElement.prototype.getContext;
  var watched = new WeakSet();
  HTMLCanvasElement.prototype.getContext = function (kind) {
    var context = getContext.apply(this, arguments);
    if (context && /^(experimental-)?webgl/.test(kind) && !watched.has(this)) { watched.add(this); this.addEventListener('webglcontextlost', lost); }
    return context;
  };
  if (typeof GPUAdapter === 'undefined') return;
  var requestDevice = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = function () {
    return requestDevice.apply(this, arguments).then(function (device) {
      device.lost.then(function (why) { if (why.reason !== 'destroyed') lost(); });
      return device;
    });
  };
})();`;

/**
 * Assemble the full preview document.
 *
 * Shared because every surface that renders these previews — the chat, the editor view, and the
 * headless check that runs before either — must show the same thing. A check that rendered
 * something else would be reviewing a different picture from the one the user gets.
 */
export function buildPreviewDocument(parts: PreviewDocumentParts): string {
  const nonceAttr = parts.nonce ? ` nonce="${parts.nonce}"` : "";
  // Split so this file can be bundled into a document without terminating its own script tag.
  const OPEN = "<" + `script type="module"${nonceAttr}>`;
  const CLOSE = "</" + "script>";
  const BOOT_OPEN = "<" + `script${nonceAttr}>`;
  const markup = parts.html?.trim() ? parts.html : "";
  const code = (parts.code ?? "").trim() ? parts.code! : "";
  const fragment = !!markup && !WHOLE_PAGE.test(markup);
  // The frame inherits a policy that only runs scripts carrying the nonce, and the preview's
  // author has no way of knowing it.
  const authored = nonceAttr ? markup.replace(/<script\b(?![^>]*\snonce=)/gi, (tag) => `${tag}${nonceAttr}`) : markup;
  const base = !markup ? EMPTY_SHELL : fragment ? `${HEAD}</head><body>${authored}</body></html>` : authored;

  const boot = BOOT_OPEN + "\n" + (parts.capture ? "window.__previewCapture = true;\n" + WATCH_GRAPHICS + "\n" : "") + buildPreviewBoot() + "\n" + CLOSE;
  const styles = (markup ? `<style>${PREVIEW_KIT_CSS}</style>` : "")
    + (parts.projectCss ? `<style>${parts.projectCss}</style>` : "")
    + `<style>${parts.baselineCss}${fragment ? "body{padding:14px;}" : ""}</style>`
    + (parts.extraCss ? `<style>${parts.extraCss}</style>` : "");
  const module = code ? "\n" + OPEN + "\n" + code + "\n" + CLOSE : "";

  // First in the head: a page's own scripts and styles come after the stand-ins they rely on and
  // the defaults they override.
  const head = /<head\b[^>]*>/i.exec(base);
  const at = head ? head.index + head[0].length : (/<!doctype[^>]*>/i.exec(base)?.[0].length ?? 0);
  return base.slice(0, at) + boot + styles + module + base.slice(at);
}
