/**
 * One tooltip for every `title` in a panel.
 *
 * Detail lives in tooltips across Blacksite: a short label on the control, the full sentence in
 * its `title`. The native tooltip that renders those is slow (about a second), unstyled, and
 * never appears for keyboard focus, so most of that detail went unread. This layer shows the same
 * text sooner, styled like the panel's popovers, positioned to stay on screen, and on keyboard
 * focus as well as hover. Once one tooltip has shown, moving to the next control shows its tooltip
 * at once, which is what makes scanning a toolbar by hover work.
 *
 * Components keep writing plain `title` attributes. While a control is hovered or focused the
 * layer holds its title aside (so the native tooltip does not show as well) and puts it back
 * when the pointer or focus leaves. If React changes the title meanwhile, the new text is picked
 * up and shown live.
 *
 * Accessibility: an icon-only control named only by its title keeps that name as an aria-label
 * while the title is held aside. When the tooltip adds to the name, the control is described by
 * it (aria-describedby) while it shows.
 *
 * Optional attributes: `data-tip-kbd="Ctrl+K"` adds a shortcut hint; `data-tip-side="top"`
 * prefers placing it above. `data-native-title` opts an element out of the layer.
 */

const SHOW_DELAY_MS = 380;
const FOCUS_DELAY_MS = 120;
const WARM_DELAY_MS = 40;
/* After a tooltip hides, the next one within this window shows without the full delay. */
const WARM_WINDOW_MS = 650;
const GAP = 6;
const EDGE = 6;
const TIP_ID = "bls-tip";

interface Held {
  el: HTMLElement;
  title: string;
  addedLabel: boolean;
  describedBy: string | null;
  observer: MutationObserver;
}

let installed = false;

export function installTooltipLayer(doc: Document = document): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  const win = doc.defaultView ?? window;

  const tip = doc.createElement("div");
  tip.id = TIP_ID;
  tip.className = "bls-tip";
  tip.setAttribute("role", "tooltip");
  tip.dataset.state = "closed";
  const text = doc.createElement("span");
  text.className = "bls-tip-text";
  const kbd = doc.createElement("kbd");
  kbd.className = "bls-tip-kbd";
  tip.append(text, kbd);
  doc.body.appendChild(tip);

  let held: Held | null = null;
  let showTimer = 0;
  let watchTimer = 0;
  let lastHiddenAt = 0;
  let visible = false;

  function accessibleNameIsTitleOnly(el: HTMLElement): boolean {
    if (el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby")) return false;
    return !(el.textContent ?? "").trim();
  }

  function nameOf(el: HTMLElement): string {
    return (el.getAttribute("aria-label") ?? el.textContent ?? "").trim().replace(/\s+/g, " ");
  }

  function hold(el: HTMLElement): void {
    if (held?.el === el) return;
    release();
    const title = el.getAttribute("title") ?? "";
    if (!title.trim()) return;
    const addedLabel = accessibleNameIsTitleOnly(el);
    el.removeAttribute("title");
    if (addedLabel) el.setAttribute("aria-label", title);
    const observer = new MutationObserver(() => {
      // React re-rendered the control with a new title while it was held: take the new text.
      const next = el.getAttribute("title");
      if (next === null || !held || held.el !== el) return;
      held.title = next;
      el.removeAttribute("title");
      if (held.addedLabel) el.setAttribute("aria-label", next);
      if (visible) { fill(); place(); }
    });
    observer.observe(el, { attributes: true, attributeFilter: ["title"] });
    held = { el, title, addedLabel, describedBy: el.getAttribute("aria-describedby"), observer };
  }

  function release(): void {
    if (!held) return;
    const { el, title, addedLabel, describedBy, observer } = held;
    observer.disconnect();
    held = null;
    hide();
    if (!el.hasAttribute("title")) el.setAttribute("title", title);
    if (addedLabel && el.getAttribute("aria-label") === title) el.removeAttribute("aria-label");
    if (describedBy === null) el.removeAttribute("aria-describedby");
    else el.setAttribute("aria-describedby", describedBy);
  }

  function fill(): void {
    if (!held) return;
    text.textContent = held.title;
    const shortcut = held.el.dataset.tipKbd ?? "";
    kbd.textContent = shortcut;
    kbd.hidden = !shortcut;
  }

  function place(): void {
    if (!held) return;
    const anchor = held.el.getBoundingClientRect();
    const box = tip.getBoundingClientRect();
    const vw = win.innerWidth;
    const vh = win.innerHeight;
    const below = vh - anchor.bottom - GAP - EDGE;
    const above = anchor.top - GAP - EDGE;
    const preferTop = held.el.dataset.tipSide === "top";
    const top = preferTop
      ? (above >= box.height || above > below)
      : !(below >= box.height || below >= above);
    const y = top ? anchor.top - GAP - box.height : anchor.bottom + GAP;
    const center = anchor.left + anchor.width / 2;
    const x = Math.min(Math.max(center - box.width / 2, EDGE), Math.max(EDGE, vw - box.width - EDGE));
    // left/top rather than a transform: the transform is what animates the entrance, and
    // position must jump, not glide across the panel, when moving between controls.
    tip.dataset.side = top ? "top" : "bottom";
    tip.style.left = `${Math.round(x)}px`;
    tip.style.top = `${Math.round(Math.max(EDGE, y))}px`;
    tip.style.setProperty("--tip-origin-x", `${Math.round(Math.min(Math.max(center - x, 8), box.width - 8))}px`);
  }

  function show(): void {
    if (!held || !held.el.isConnected) { release(); return; }
    fill();
    place();
    tip.dataset.state = "open";
    visible = true;
    const name = nameOf(held.el);
    if (held.title.trim() !== name) {
      const ids = new Set((held.describedBy ?? "").split(/\s+/).filter(Boolean));
      ids.add(TIP_ID);
      held.el.setAttribute("aria-describedby", [...ids].join(" "));
    }
    win.clearInterval(watchTimer);
    // The anchor can move (a row expands) or disappear (its turn re-renders) while shown.
    watchTimer = win.setInterval(() => {
      if (!held || !held.el.isConnected) release();
      else place();
    }, 250);
  }

  function hide(): void {
    win.clearTimeout(showTimer);
    win.clearInterval(watchTimer);
    if (visible) lastHiddenAt = Date.now();
    visible = false;
    tip.dataset.state = "closed";
  }

  function schedule(el: HTMLElement, delay: number): void {
    hold(el);
    if (!held) return;
    win.clearTimeout(showTimer);
    const warm = visible || Date.now() - lastHiddenAt < WARM_WINDOW_MS;
    showTimer = win.setTimeout(show, warm ? WARM_DELAY_MS : delay);
  }

  function anchorFrom(target: EventTarget | null): HTMLElement | null {
    if (!(target instanceof Element)) return null;
    if (target.closest(".bls-tip")) return null;
    const el = target.closest<HTMLElement>("[title]");
    if (!el || el === doc.body || el === doc.documentElement) return null;
    if (el.closest("[data-native-title]")) return null;
    if (el instanceof HTMLIFrameElement || el instanceof HTMLOptionElement) return null;
    return el;
  }

  doc.addEventListener("pointerover", (event) => {
    if (event.pointerType === "touch") return;
    const target = event.target as Element | null;
    const el = anchorFrom(target);
    // Moving within the held control (onto its icon or label) is not a new hover. Its own title
    // is held aside, so the nearest titled element found from inside it is either a titled child
    // (a real new anchor) or one of its ancestors (still the same hover).
    if (held && target instanceof Node && held.el.contains(target) && (!el || el.contains(held.el))) return;
    if (el && el === held?.el) return;
    if (!el) { release(); return; }
    schedule(el, SHOW_DELAY_MS);
  }, true);

  doc.addEventListener("pointerout", (event) => {
    if (!held) return;
    const next = event.relatedTarget as Node | null;
    if (next && held.el.contains(next)) return;
    if (doc.activeElement === held.el && held.el.matches(":focus-visible")) return;
    release();
  }, true);

  doc.addEventListener("focusin", (event) => {
    const el = anchorFrom(event.target);
    if (!el || !el.matches(":focus-visible")) return;
    schedule(el, FOCUS_DELAY_MS);
  }, true);

  doc.addEventListener("focusout", (event) => {
    if (held && event.target === held.el) release();
  }, true);

  // A press commits to the control; the tooltip has done its job.
  doc.addEventListener("pointerdown", () => hide(), true);
  doc.addEventListener("keydown", (event) => { if (event.key === "Escape" && visible) hide(); }, true);
  // The transcript scrolls itself while the agent streams, so a scroll alone is no reason to
  // close a tooltip: follow the anchor, and close only once it has left the viewport. A wheel
  // is the user moving on.
  doc.addEventListener("scroll", (event) => {
    if (!visible || !held) return;
    const scroller = event.target;
    if (scroller !== doc && !(scroller instanceof Node && scroller.contains(held.el))) return;
    const rect = held.el.getBoundingClientRect();
    if (rect.bottom < 0 || rect.top > win.innerHeight) hide();
    else place();
  }, true);
  doc.addEventListener("wheel", () => { if (visible) hide(); }, { capture: true, passive: true });
  win.addEventListener("blur", () => release());
}
