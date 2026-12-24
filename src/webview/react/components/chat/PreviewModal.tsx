import { actions, useStore } from "@/lib/store";
import { PreviewOverlay } from "@/components/question/PreviewOverlay";

/** A question's preview opened from the chat. */
export function PreviewModal() {
  const modal = useStore().previewModal;
  return modal ? <PreviewOverlay label={modal.label} preview={modal.preview} onClose={actions.closePreviewModal} /> : null;
}
