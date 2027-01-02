import { WorkspaceBar } from "@/components/WorkspaceBar";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@/theme.core.css";
import "@/theme.shared.css";
import "@/theme.grid.css";
import "@/theme.data.css";
import { ExternalDataApp } from "./ExternalDataApp";

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(
    <StrictMode>
      <WorkspaceBar current="external-data" />
      <ExternalDataApp />
    </StrictMode>,
  );
}
