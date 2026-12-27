/**
 * Plays a deck: in the panel in VS Code, and in the page a deck is saved as. Keys, notes, an
 * overview of all the slides, and in a browser full screen and a second window for the speaker.
 */
import { HEIGHT, videosOf, WIDTH } from "./slides";

interface Host { postMessage(message: unknown): void; getState(): unknown; setState(state: unknown): void }
const host = (window as unknown as { acquireVsCodeApi?: () => Host }).acquireVsCodeApi?.();

const deck = document.getElementById("deck")!;
const slides = [...deck.querySelectorAll<HTMLElement>(".slide")];
const notes = JSON.parse(document.getElementById("notes")!.textContent || "[]") as string[];

const icon = (path: string): string => `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
const ICONS = {
  back: icon('<path d="m15 18-6-6 6-6"/>'),
  next: icon('<path d="m9 18 6-6-6-6"/>'),
  notes: icon('<path d="M15 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9Z"/><path d="M15 3v6h6M7 13h8M7 17h5"/>'),
  grid: icon('<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>'),
  full: icon('<path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3"/>'),
  speaker: icon('<rect x="2" y="4" width="13" height="10" rx="1"/><path d="M18 8h2a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-1"/>'),
  browser: icon('<path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>'),
  save: icon('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>'),
  edit: icon('<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>'),
};

const style = document.createElement("style");
style.textContent = `
html,body{height:100%;margin:0;padding:0;background:#0b0b0d;color:#e4e4e7;overflow:hidden;font:13px/1.4 var(--vscode-font-family,"Segoe UI",system-ui,sans-serif)}
body{display:flex;flex-direction:column}
#deck{flex:1;position:relative;min-height:0;overflow:hidden;outline:none}
#deck>.slide{position:absolute;left:50%;top:50%;transform-origin:0 0;display:none}
#deck>.slide.on{display:block}
.bar{display:flex;align-items:center;gap:2px;height:36px;padding:0 8px;border-top:1px solid #232328;background:#111114;flex-shrink:0;transition:opacity .15s}
.bar button,.menu button{display:inline-flex;align-items:center;gap:6px;height:26px;min-width:26px;justify-content:center;padding:0 5px;border:0;border-radius:5px;background:none;color:#b4b4bd;font:inherit;cursor:pointer}
.bar button:hover,.menu button:hover{background:#232328;color:#fff}.bar button:focus-visible,.menu button:focus-visible{outline:1.5px solid #6ea8ff;outline-offset:-1px}
.bar button[aria-pressed=true]{color:#fff;background:#2a2a31}.bar button:disabled{opacity:.35;pointer-events:none}
.bar .at{min-width:52px;text-align:center;font-variant-numeric:tabular-nums}.bar .name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:0 8px;color:#8b8b95}
.said{max-height:34%;overflow:auto;padding:12px 16px;border-top:1px solid #232328;background:#111114;font-size:14px;line-height:1.55;white-space:pre-wrap;flex-shrink:0}.said:empty::before{content:"No notes on this slide.";color:#77777f}
.all{position:absolute;inset:0;overflow:auto;padding:16px;display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:14px;align-content:start;background:#0b0b0d;z-index:2}
.all button{position:relative;aspect-ratio:16/9;padding:0;border:0;border-radius:5px;overflow:hidden;background:#000;cursor:pointer;outline:1px solid #2a2a31}
.all button:hover{outline:1.5px solid #6b6b76}.all button.on{outline:2px solid #6ea8ff}.all button:focus-visible{outline:2px solid #fff}
.all .slide{position:absolute;left:0;top:0;transform-origin:0 0;pointer-events:none}.all button>b{position:absolute;left:6px;bottom:5px;padding:1px 6px;border-radius:4px;background:rgba(0,0,0,.66);color:#fff;font-weight:500;font-size:11px}
.menu{position:absolute;right:8px;bottom:42px;z-index:3;display:flex;flex-direction:column;padding:4px;border:1px solid #2a2a31;border-radius:7px;background:#17171b;box-shadow:0 8px 24px rgba(0,0,0,.45)}.menu button{justify-content:flex-start;padding:0 10px}
.toast{position:absolute;left:50%;bottom:52px;transform:translateX(-50%);z-index:4;padding:6px 12px;border-radius:6px;background:#26262c;color:#e4e4e7}
[hidden]{display:none!important}
:fullscreen .bar{position:absolute;left:0;right:0;bottom:0;opacity:0;border:0;background:rgba(17,17,20,.86)}:fullscreen .bar:hover,:fullscreen .bar:focus-within{opacity:1}
@media print{body{display:block;overflow:visible;height:auto}.bar,.said,.all,.menu{display:none!important}#deck{overflow:visible}#deck>.slide{position:relative;left:0;top:0;display:block;transform:none!important;break-after:page}}
`;
document.head.append(style);

const button = (name: string, title: string, face: string, act: () => void): HTMLButtonElement => {
  const made = document.createElement("button");
  made.type = "button";
  made.title = title;
  made.setAttribute("aria-label", title.replace(/ \(.*\)$/, ""));
  made.dataset["name"] = name;
  made.innerHTML = face;
  made.addEventListener("click", act);
  return made;
};

// ── the slide that is up ────────────────────────────────────────────────────────────────────

const kept = (host?.getState() ?? {}) as { at?: number; notes?: boolean };
const inAddress = Number(/^#(\d+)$/.exec(location.hash)?.[1]) - 1;
let at = Math.min(slides.length - 1, Math.max(0, kept.at ?? (inAddress >= 0 ? inAddress : Number(document.body.dataset["start"]) || 0)));
let speaker: Window | null = null;

const bar = document.createElement("div");
bar.className = "bar";
const where = document.createElement("span");
where.className = "at";
const name = document.createElement("span");
name.className = "name";
const said = document.createElement("div");
said.className = "said";
said.hidden = !kept.notes;
said.setAttribute("role", "note");
const overview = document.createElement("div");
overview.className = "all";
overview.hidden = true;
const menu = document.createElement("div");
menu.className = "menu";
menu.hidden = true;

const remember = (): void => host?.setState({ at, notes: !said.hidden, deck: document.body.dataset["deck"] });

function fit(): void {
  const { clientWidth, clientHeight } = deck;
  const scale = Math.min(clientWidth / WIDTH, clientHeight / HEIGHT);
  for (const slide of slides) slide.style.transform = `scale(${scale}) translate(-50%,-50%)`;
}

function go(to: number): void {
  const next = Math.min(slides.length - 1, Math.max(0, to));
  const moved = next !== at || !slides[at]!.classList.contains("on");
  at = next;
  if (moved) {
    slides.forEach((slide, index) => {
      slide.classList.toggle("on", index === at);
      for (const video of videosOf(slide)) {
        if (index !== at) { video.pause(); continue; }
        video.currentTime = 0;
        video.muted = video.dataset["sound"] === undefined;
        // Sound needs a key or a click first; until then it plays without.
        void video.play().catch(() => { video.muted = true; return video.play().catch(() => undefined); });
      }
    });
  }
  where.textContent = `${at + 1} / ${slides.length}`;
  name.textContent = slides[at]!.dataset["name"] ?? "";
  said.textContent = notes[at] ?? "";
  back.disabled = at === 0;
  forward.disabled = at === slides.length - 1;
  if (!host) history.replaceState(null, "", `#${at + 1}`);
  remember();
  host?.postMessage({ type: "at", at });
  tellSpeaker();
}

/** A copy that holds still: a video is shown by the picture it has now. */
function copyOf(slide: HTMLElement): HTMLElement {
  const copy = slide.cloneNode(true) as HTMLElement;
  copy.classList.remove("on");
  const own = [...slide.querySelectorAll<HTMLElement>(".free")];
  copy.querySelectorAll<HTMLElement>(".free").forEach((free, index) => {
    const root = own[index]?.shadowRoot;
    if (root) free.attachShadow({ mode: "open" }).innerHTML = root.innerHTML;
  });
  copy.querySelectorAll("video").forEach((video) => {
    const image = document.createElement("img");
    image.className = video.className;
    image.style.cssText = video.style.cssText;
    image.src = video.poster;
    image.alt = "";
    video.replaceWith(image);
  });
  copy.style.cssText = `${slide.style.cssText};display:block`;
  return copy;
}

function toggleOverview(show = overview.hidden): void {
  overview.hidden = !show;
  if (!show) { deck.focus(); return; }
  if (!overview.childElementCount) {
    slides.forEach((slide, index) => {
      const pick = button("pick", `Slide ${index + 1}: ${slide.dataset["name"] ?? ""}`, "", () => { toggleOverview(false); go(index); });
      const label = document.createElement("b");
      label.textContent = String(index + 1);
      pick.append(copyOf(slide), label);
      overview.append(pick);
    });
    const size = (): void => overview.querySelectorAll<HTMLElement>("button").forEach((pick) => { pick.querySelector<HTMLElement>(".slide")!.style.transform = `scale(${pick.clientWidth / WIDTH})`; });
    new ResizeObserver(size).observe(overview);
    size();
  }
  overview.querySelectorAll("button").forEach((pick, index) => pick.classList.toggle("on", index === at));
  overview.querySelectorAll<HTMLElement>("button")[at]?.focus();
}

function toggleNotes(): void {
  said.hidden = !said.hidden;
  bar.querySelector('[data-name="notes"]')?.setAttribute("aria-pressed", String(!said.hidden));
  fit();
  remember();
}

function toast(text: string): void {
  document.querySelector(".toast")?.remove();
  const shown = document.createElement("div");
  shown.className = "toast";
  shown.setAttribute("role", "status");
  shown.textContent = text;
  document.body.append(shown);
  setTimeout(() => shown.remove(), 3_500);
}

function fullScreen(): void {
  if (host) { host.postMessage({ type: "open_browser", at }); return; }
  if (document.fullscreenElement) void document.exitFullscreen(); else void document.documentElement.requestFullscreen().catch(() => toast("Full screen is not allowed here."));
}

// ── the speaker's window ────────────────────────────────────────────────────────────────────

const began = Date.now();
function openSpeaker(): void {
  speaker = window.open("", "speaker", "width=900,height=640");
  if (!speaker) { toast("The browser blocked the second window."); return; }
  const { document: page } = speaker;
  page.title = `Notes: ${document.title}`;
  page.body.innerHTML = '<div class="top"><span class="time"></span><span class="where"></span></div><div class="pair"><div class="now"></div><div class="then"><p>Next</p><div></div></div></div><div class="said"></div>';
  const look = page.createElement("style");
  look.textContent = `${document.querySelector("style")!.textContent}body{margin:0;height:100vh;display:flex;flex-direction:column;background:#0b0b0d;color:#e4e4e7;font:15px/1.5 "Segoe UI",system-ui,sans-serif}.top{display:flex;justify-content:space-between;padding:10px 16px;font-size:18px;font-variant-numeric:tabular-nums}.pair{display:grid;grid-template-columns:2fr 1fr;gap:16px;padding:0 16px}.pair p{margin:0 0 6px;color:#8b8b95;font-size:13px}.now,.then>div{position:relative;aspect-ratio:16/9;overflow:hidden;border-radius:5px;background:#000}.pair .slide{position:absolute;left:0;top:0;transform-origin:0 0}.said{flex:1;overflow:auto;padding:16px;white-space:pre-wrap;font-size:20px}`;
  page.head.append(look);
  page.addEventListener("keydown", keys);
  speaker.setInterval(() => { const past = Math.floor((Date.now() - began) / 1000); const shown = page.querySelector(".time"); if (shown) shown.textContent = `${Math.floor(past / 60)}:${String(past % 60).padStart(2, "0")}`; }, 500);
  tellSpeaker();
}

function tellSpeaker(): void {
  if (!speaker || speaker.closed) return;
  const page = speaker.document;
  const put = (into: string, slide: HTMLElement | undefined): void => {
    const box = page.querySelector<HTMLElement>(into);
    if (!box) return;
    box.replaceChildren();
    if (!slide) return;
    const copy = page.importNode(copyOf(slide), true);
    box.append(copy);
    copy.style.transform = `scale(${box.clientWidth / WIDTH})`;
  };
  put(".now", slides[at]);
  put(".then>div", slides[at + 1]);
  page.querySelector(".where")!.textContent = `${at + 1} / ${slides.length}`;
  page.querySelector(".said")!.textContent = notes[at] || "No notes on this slide.";
}

// ── controls ────────────────────────────────────────────────────────────────────────────────

function keys(event: KeyboardEvent): void {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const done = (act: () => void): void => { event.preventDefault(); act(); };
  if (event.key === "Escape") { if (!menu.hidden) done(() => { menu.hidden = true; }); else if (!overview.hidden) done(() => toggleOverview(false)); return; }
  if (!overview.hidden && /^(Enter| |Tab)$/.test(event.key)) return;
  switch (event.key) {
    case "ArrowRight": case "ArrowDown": case "PageDown": case " ": case "Enter":
      if (event.target instanceof HTMLButtonElement && /^(Enter| )$/.test(event.key)) return;
      done(() => { if (overview.hidden) go(event.shiftKey ? at - 1 : at + 1); else { go(at + 1); toggleOverview(true); } });
      break;
    case "ArrowLeft": case "ArrowUp": case "PageUp": case "Backspace": done(() => { go(at - 1); if (!overview.hidden) toggleOverview(true); }); break;
    case "Home": done(() => go(0)); break;
    case "End": done(() => go(slides.length - 1)); break;
    case "n": case "N": done(toggleNotes); break;
    case "o": case "O": case "g": done(() => toggleOverview()); break;
    case "f": case "F": case "F5": done(fullScreen); break;
    case "s": case "S": if (!host) done(openSpeaker); break;
  }
}

const back = button("back", "Previous slide (←)", ICONS.back, () => go(at - 1));
const forward = button("next", "Next slide (→)", ICONS.next, () => go(at + 1));
bar.append(back, where, forward, name);
bar.append(button("notes", "Speaker notes (N)", ICONS.notes, toggleNotes), button("all", "All slides (O)", ICONS.grid, () => toggleOverview()));
if (host) {
  const ask = (type: string, more: Record<string, unknown> = {}): void => { menu.hidden = true; host.postMessage({ type, at, ...more }); };
  bar.append(
    button("edit", "Edit the slides as text", ICONS.edit, () => ask("edit")),
    button("save", "Save as…", ICONS.save, () => { menu.hidden = !menu.hidden; if (!menu.hidden) menu.querySelector("button")!.focus(); }),
    button("full", "Present full screen in the browser (F)", ICONS.browser, fullScreen),
  );
  for (const [format, title] of [["pptx", "PowerPoint (.pptx)"], ["pdf", "PDF"], ["html", "Web page (.html)"], ["mp4", "Video (.mp4)"]] as const) menu.append(button(format, title, title, () => ask("save", { format })));
  window.addEventListener("message", ({ data }: MessageEvent<{ type?: string; text?: string }>) => { if (data?.type === "said") toast(String(data.text)); });
  document.addEventListener("pointerdown", (event) => { if (!menu.contains(event.target as Node) && !(event.target as Element).closest?.('[data-name="save"]')) menu.hidden = true; });
} else {
  bar.append(button("speaker", "Notes in a second window (S)", ICONS.speaker, openSpeaker), button("full", "Full screen (F)", ICONS.full, fullScreen));
}
bar.querySelector('[data-name="notes"]')!.setAttribute("aria-pressed", String(!said.hidden));

deck.append(overview);
deck.tabIndex = -1;
document.body.append(said, bar, menu);
document.addEventListener("keydown", keys);
deck.addEventListener("click", (event) => {
  const target = event.target as Element;
  // Picking a slide in the overview closes it before the click gets here.
  if (!overview.hidden || target.closest("a, .all")) return;
  if (target instanceof HTMLVideoElement) { if (target.paused) { if (target.ended) target.currentTime = 0; target.muted = target.dataset["sound"] === undefined; void target.play(); } else target.pause(); return; }
  go(event.clientX < innerWidth * 0.2 ? at - 1 : at + 1);
});
new ResizeObserver(fit).observe(deck);
fit();
go(at);
deck.focus();
