import { useState } from "react";
import type { StarterPrompt } from "./StarterPrompts";
import { StatusBar } from "./StatusBar";
import { Transcript } from "./Transcript";
import { InputDock } from "./InputDock";
import { RunRail } from "@/components/run/RunRail";
import { RunNotice } from "@/components/run/RunNotice";
import { useStoreSelector } from "@/lib/store";
import { cn } from "@/lib/utils";

export function ChatView() {
  const [starter, setStarter] = useState<StarterPrompt | null>(null);
  const firstPage = useStoreSelector((state) => state.pageKey === 0);
  // Coming back from another page should look like it was never left, so nothing makes an entrance.
  return (
    <div className={cn("flex flex-1 flex-col overflow-hidden", firstPage && "view-in")}>
      <RunNotice />
      <RunRail />
      <Transcript onStarter={setStarter} />
      <StatusBar />
      <InputDock starter={starter} />
    </div>
  );
}
