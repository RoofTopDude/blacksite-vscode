import { createContext, useContext } from "react";
import type { QCardPreview } from "../../../../shared/questions";

/** What a preview needs from the surface showing it. The chat and the editor view supply their
 *  own, so the previews themselves know about neither. */
export interface PreviewHost {
  /** The project's compiled stylesheet, loaded into the sandbox ahead of the preview's own. */
  projectCss: string;
  /** Show one preview at full size. */
  expand?: (label: string, preview: QCardPreview) => void;
  openFile?: (path: string) => void;
}

export const PreviewHostContext = createContext<PreviewHost>({ projectCss: "" });

export function usePreviewHost(): PreviewHost {
  return useContext(PreviewHostContext);
}
