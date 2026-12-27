/* Says how a page is laid out: a preview opened out of sight, or the slides of a presentation.
 * The host evaluates this file where the page is drawn (src/preview-capture.ts, src/deck/outputs.ts),
 * because a page around a sandboxed one cannot see into it. */
import type { LayoutReport } from "../../../shared/preview-tools";
import { checkLayout } from "./layout";

declare global {
  interface Window {
    __measureLayout?: (request: { smallest: number }) => LayoutReport;
    /** Show one slide and nothing else, as it is once anything on it has finished moving. */
    __showSlide?: (index: number) => Promise<void>;
    __measureSlide?: (request: { index: number; smallest: number }) => LayoutReport;
  }
}

window.__measureLayout = ({ smallest }) => {
  const { clientWidth, clientHeight } = document.documentElement;
  return checkLayout({ root: document.body, page: { left: 0, top: 0, right: clientWidth, bottom: clientHeight }, smallest });
};

const slides = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>(".slide")];

window.__showSlide = async (index) => {
  slides().forEach((slide, at) => { slide.style.display = at === index ? "" : "none"; });
  const slide = slides()[index]!;
  const roots = [document, ...[...slide.querySelectorAll("*")].flatMap((element) => (element.shadowRoot ? [element.shadowRoot] : []))];
  for (const animation of roots.flatMap((root) => root.getAnimations())) try { animation.finish(); } catch { /* it has no end */ }
  await document.fonts.ready;
  await Promise.all([...slide.querySelectorAll("img")].map((image) => image.decode().catch(() => undefined)));
  await new Promise<void>((done) => { requestAnimationFrame(() => requestAnimationFrame(() => done())); });
};

window.__measureSlide = ({ index, smallest }) => {
  const slide = slides()[index]!;
  return checkLayout({ root: slide, page: slide.getBoundingClientRect(), smallest, fixedHeight: true });
};
