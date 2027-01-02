import { Button } from "@/components/ui/button";
import { PROJECT_CHECKS_RULE, type ApprovalChoices } from "@/lib/chat-model";
import type { ApprovalDecision } from "@/lib/protocol";
import { actions } from "@/lib/store";

function isMcpApproval(rule: string): boolean {
  return rule.startsWith("mcp:") || rule.startsWith("mcp__");
}

/** The tool an MCP "always allow" names, without its server prefix. */
function mcpApprovalLabel(rule: string): string {
  const proxy = /^mcp:[^/]+\/(.+)$/.exec(rule);
  if (proxy) return proxy[1]!;
  return /^mcp__.+?__(.+)$/.exec(rule)?.[1] ?? rule;
}

/**
 * The answers to an approval, the same in the transcript and above the composer. What is on offer
 * follows from what the runtime said about the call:
 *
 *  - cannot be undone: Allow once or Deny, nothing that would cover a later call;
 *  - something with an answer of its own, such as reading a database in this chat: that, or Deny;
 *  - the project's own checks: one click runs them without asking from now on;
 *  - everything else: this call, similar calls until the turn ends, or a saved rule.
 */
export function ApprovalButtons({ turnId, toolCallId, rule, choices }: { turnId: string; toolCallId: string; rule: string; choices: ApprovalChoices }) {
  const answer = (decision: ApprovalDecision, command?: string, scope?: "workspace" | "global") => {
    actions.answerApproval(turnId, toolCallId, decision, command, scope);
  };
  const deny = <Button type="button" size="sm" variant="ghost" onClick={() => answer("deny")}>Deny</Button>;
  if (choices.irreversible) {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <Button type="button" size="sm" variant="outline" onClick={() => answer("allow")}>Allow once</Button>
        {deny}
        <span className="text-xs text-muted-foreground" title="Commands like this are always asked about, whatever you allowed before.">
          This can't be undone.
        </span>
      </div>
    );
  }
  if (choices.only) {
    return (
      <div className="flex flex-wrap gap-1.5">
        <Button type="button" size="sm" onClick={() => answer("allow")}>{choices.only}</Button>
        {deny}
      </div>
    );
  }
  if (rule === PROJECT_CHECKS_RULE) {
    return (
      <div className="flex flex-wrap gap-1.5">
        <Button
          type="button"
          size="sm"
          title="Tests, builds, linters and dev servers this project defines run without asking from now on. Undo it with Blacksite: Manage Saved Approvals."
          onClick={() => answer("allow_always", rule, "workspace")}
        >
          Always run this project's checks
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={() => answer("allow")}>Just this once</Button>
        {deny}
      </div>
    );
  }
  const mcp = isMcpApproval(rule);
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-1.5">
        <Button type="button" size="sm" onClick={() => answer("allow")}>Allow</Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          title={choices.similar
            ? `Also allows ${choices.similar} until this turn ends. Anything that can't be undone still asks.`
            : mcp
              ? "Also allows further calls of this tool on this server until this turn ends."
              : "Also allows further operations of the same kind until this turn ends. Edits and commands are approved separately."}
          onClick={() => answer("allow_all")}
        >
          {choices.similar ? "Allow similar this turn" : "Allow all this turn"}
        </Button>
        {deny}
      </div>
      {rule && (
        <div
          className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted-foreground"
          title={mcp
            ? "Run this tool on this server without asking from now on. Undo it in Blacksite: Manage MCP Servers."
            : "Commands that start this way run without asking from now on, unless they can't be undone. Undo it with Blacksite: Manage Saved Approvals."}
        >
          <span className="min-w-0 truncate">Always allow <span className="font-mono text-foreground">{mcp ? mcpApprovalLabel(rule) : rule}</span></span>
          {/* An MCP tool's "always" is one choice, kept with that server's settings in every project. */}
          {mcp
            ? <button type="button" className="text-action" onClick={() => answer("allow_always", rule, "global")}>Always</button>
            : (
              <span className="flex gap-3">
                <button type="button" className="text-action" onClick={() => answer("allow_always", rule, "workspace")}>This project</button>
                <button type="button" className="text-action" onClick={() => answer("allow_always", rule, "global")}>All projects</button>
              </span>
            )}
        </div>
      )}
    </div>
  );
}
