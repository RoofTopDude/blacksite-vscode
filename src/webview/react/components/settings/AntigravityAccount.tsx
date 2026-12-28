import { useEffect } from "react";
import { Button } from "@/components/ui/button";
import { actions, useStore } from "@/lib/store";
import type { AntigravityState } from "@/lib/protocol";
import { limitName, percentShown } from "@/lib/antigravity-usage";
import { Field, Note } from "./common";

function statusText(account: AntigravityState): string {
  switch (account.status) {
    case "connected": return `Signed in${account.version ? ` · Antigravity CLI ${account.version}` : ""}`;
    case "connecting": return "Finish signing in in your browser.";
    case "missing": return "This runs through Google's Antigravity CLI, which is not installed yet.";
    case "disconnected": return "Sign in with the Google account your Gemini plan is on.";
    case "unknown": return account.refreshing ? "Checking Antigravity…" : "Not checked yet.";
  }
}

export function AntigravityAccount() {
  const { antigravity: account } = useStore();
  const { status, refreshing } = account;
  useEffect(() => {
    if ((status === "unknown" || status === "connected") && !refreshing) actions.antigravityAccount("refresh");
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- once, when the panel opens
  return <Field label="Google account" hint="Chat with Gemini on your Google account, free or paid, through Google's own agent. Antigravity reads, edits and runs commands with its own tools, and plans, asks and does the rest with Blacksite's. Blacksite shows it all and asks you before it edits files or runs commands.">
    <div className="flex flex-col gap-3" aria-live="polite">
      <Note>{statusText(account)}</Note>
      <div className="flex flex-wrap gap-2">
        {status === "missing" && <Button size="xs" onClick={() => actions.antigravityAccount("install")}>Install Antigravity CLI</Button>}
        {status === "disconnected" && <Button size="xs" onClick={() => actions.antigravityAccount("login")} disabled={refreshing}>Sign in with Google</Button>}
        {status === "connecting" && <Button size="xs" variant="outline" onClick={() => actions.antigravityAccount("cancel")}>Cancel sign-in</Button>}
        {status === "connected" && <Button size="xs" variant="outline" onClick={() => actions.antigravityAccount("logout")}>Sign out</Button>}
        {status !== "connecting" && <Button size="xs" variant="ghost" onClick={() => actions.antigravityAccount("refresh")} disabled={refreshing}>{refreshing ? "Checking…" : "Check again"}</Button>}
      </div>
      {account.error && <p role="alert" className="text-sm text-destructive">{account.error}</p>}
      {status === "connected" && account.limits?.map((group) => <div key={group.name} className="flex flex-col gap-2">
        <Note>{group.name}</Note>
        {group.limits.map((limit) => {
          const label = `${limitName(limit)} limit`;
          const left = percentShown(limit);
          return <div key={limit.window} className="flex flex-col gap-1">
            <div className="flex justify-between gap-2 text-sm"><span className="first-letter:uppercase">{label}</span><span>{left}% remaining</span></div>
            <meter className="w-full" min={0} max={100} value={left} aria-label={`${group.name}, ${label} remaining`}>{left}%</meter>
            {limit.resetsAt && <Note>Resets {new Date(limit.resetsAt).toLocaleString()}</Note>}
          </div>;
        })}
      </div>)}
      {status === "connected" && account.limitsAt && <Note>Last updated {new Date(account.limitsAt).toLocaleTimeString()}. Shared with everything else that uses Antigravity on this account.</Note>}
      <Note>Works in the chat only. Plan runs, subagents and ticket loops need a provider with an API key. Hooks, MCP servers and permission rules set in Antigravity itself also apply.</Note>
    </div>
  </Field>;
}
