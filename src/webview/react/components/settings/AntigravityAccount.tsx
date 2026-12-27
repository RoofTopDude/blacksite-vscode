import { useEffect } from "react";
import { Button } from "@/components/ui/button";
import { actions, useStore } from "@/lib/store";
import type { AntigravityState } from "@/lib/protocol";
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
    if (status === "unknown" && !refreshing) actions.antigravityAccount("refresh");
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- once, when the panel opens
  return <Field label="Google account" hint="Chat with Gemini on your Google account, free or paid, through Google's own agent. Antigravity does the work with its own tools; Blacksite shows it and asks you before it edits files or runs commands.">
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
      <Note>Works in the chat only. Plan runs, subagents and ticket loops need a provider with an API key. Hooks, MCP servers and permission rules set in Antigravity itself also apply.</Note>
    </div>
  </Field>;
}
