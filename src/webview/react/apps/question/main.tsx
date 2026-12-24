import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

/* Not theme.chat.css: see the note in apps/diagram/main.tsx. */
import "@/theme.core.css";
import "@/theme.shared.css";
import { QuestionApp } from "./QuestionApp";

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(
    <StrictMode>
      <QuestionApp />
    </StrictMode>,
  );
}
