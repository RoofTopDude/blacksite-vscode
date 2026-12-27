/* How Mermaid is set up wherever Blacksite draws with it: in the panel, and in the page the host opens
 * to see what the panel will show. The two must agree, or what the agent is told about a diagram is
 * not what the user sees. */
import type { MermaidConfig } from "mermaid";
import { mermaidInk, mermaidThemeCss, mermaidThemeVariables, type DiagramInk, type DiagramTheme } from "./diagram-theme.js";
import { MERMAID_SECURITY_CONFIG } from "./mermaid-security.js";

/** The size Mermaid lays text out at. */
export const MERMAID_TEXT = 14;
/** Below this, a wide diagram scrolls sideways instead of shrinking further, which keeps labels at
 *  roughly the size of the panel's small text. */
export const MIN_MERMAID_SCALE = 0.75;

export function mermaidConfig(theme: DiagramTheme, htmlLabels: boolean, fontFamily: string, own?: DiagramInk & { accent: string }): MermaidConfig {
  return {
    ...MERMAID_SECURITY_CONFIG,
    theme: "base",
    themeVariables: { ...mermaidThemeVariables(theme), ...(own ? mermaidInk(own) : {}), fontFamily, fontSize: `${MERMAID_TEXT}px` },
    themeCSS: mermaidThemeCss(theme),
    fontFamily,
    htmlLabels,
    flowchart: { htmlLabels },
  };
}
