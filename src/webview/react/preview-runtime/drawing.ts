/** The page the host opens to draw and measure charts and diagrams. Nothing a user sees runs here. */
import type { Mermaid } from "mermaid";
import { mermaidConfig } from "../../../shared/mermaid-config";
import type { DrawingApi, ShowRequest } from "../../../shared/preview-tools";
import { checkLayout } from "./layout";



let count = 0;
let loading: Promise<Mermaid> | undefined;

function load(url: string): Promise<Mermaid> {
  return loading ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.nonce = document.querySelector<HTMLScriptElement>("script[nonce]")!.nonce;
    script.src = url;
    script.onload = () => resolve((window as unknown as { mermaid: Mermaid }).mermaid);
    script.onerror = () => reject(new Error("Mermaid did not load."));
    document.head.appendChild(script);
  });
}

async function mermaid({ source, theme, font, script, ink }: Parameters<DrawingApi["mermaid"]>[0]): ReturnType<DrawingApi["mermaid"]> {
  const tool = await load(script);
  // Every box is sized from its measured text, so the font has to be there first.
  await document.fonts.load(`14px ${font}`).catch(() => undefined);
  tool.initialize(mermaidConfig(theme, true, font, ink));
  try {
    const { svg } = await tool.render(`drawing-${++count}-${Math.random().toString(36).slice(2, 8)}`, source);
    const holder = document.createElement("div");
    holder.innerHTML = svg;
    const { width = 0, height = 0 } = holder.querySelector("svg")?.viewBox.baseVal ?? {};
    return { svg, width: Math.ceil(width), height: Math.ceil(height) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** Put a drawing on the page as large as it is to be looked at, and measure its text there. */
async function show({ svg, width, background, dark, smallest }: ShowRequest): ReturnType<DrawingApi["show"]> {
  document.documentElement.style.colorScheme = dark ? "dark" : "light";
  document.body.style.cssText = `margin:0;padding:16px;box-sizing:border-box;width:${width + 32}px;background:${background};font-family:Lexend,"Segoe UI",system-ui,sans-serif`;
  document.body.innerHTML = svg;
  const drawn = document.querySelector("svg")!;
  drawn.style.cssText = "display:block;width:100%;max-width:none;height:auto";
  await document.fonts.ready;
  const { right, left, height } = document.body.getBoundingClientRect();
  return { height: Math.ceil(height), ...checkLayout({ root: document.body, page: { left, right, top: 0, bottom: height }, smallest }) };
}

(window as unknown as { __drawing: DrawingApi }).__drawing = { mermaid, show };
