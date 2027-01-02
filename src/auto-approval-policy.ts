/**
 * Auto mode for chat approvals.
 *
 * In "ask" mode every gated operation waits for the user. In "auto" mode the harness settles the
 * routine ones itself and still hands the user everything else:
 *
 *  - **Workspace edits apply without a prompt** — they are reversible with Rewind — unless they are
 *    destructive, run an unpreviewable code-action command, or touch a protected path.
 *  - **Commands go to the reviewer**, the same no-tools model the Ticket Loops use, with the user's
 *    own words in front of it. It allows only what is clearly part of the request; anything else
 *    escalates to the user. It never denies: refusing is the user's call.
 *  - **Some things always ask**: destructive operations, external-service mutations, sequences,
 *    reading an outside database that is set to ask, and
 *    anything touching a protected path. Browser input and web-domain access have their own gates
 *    and are untouched by auto mode.
 *
 * An auto approval is one-shot. It never becomes an "Allow all" grant or an always-allow rule.
 *
 * "bypass" settles everything, these included (see bypass-permissions.ts).
 */

import * as path from "node:path";
import { isProtectedPath } from "@blacksite/local-runtime";
import type { ApprovalCategory } from "./approval-scope.js";
import type { EditProvider, EditProviderOptions } from "./diff-edit-service.js";
import type { LspContext, LspProvider } from "./lsp-service.js";
import type { EditApprovalProvider, EditApprovalRequest } from "./workspace-edit-applier.js";

export { isProtectedPath };

export type ApprovalMode = "ask" | "auto" | "bypass";

/** The workspace paths a runtime-confirmed file tool writes, read from its arguments. */
export function runtimeEditTargets(toolName: string, input: Record<string, unknown>): string[] {
  const text = (value: unknown): string[] => (typeof value === "string" && value.trim() ? [value.trim()] : []);
  switch (toolName) {
    case "file_write":
    case "file_delete":
    case "file_mkdir":
    case "file_edit": // asked for by an external agent; Blacksite's own is gated where it is applied
      return text(input["path"]);
    case "file_edit_batch":
      return Array.isArray(input["edits"]) ? input["edits"].flatMap((edit: { path?: unknown } | undefined) => text(edit?.path)) : [];
    case "file_copy":
      return text(input["destination"]);
    case "file_move":
      return [...text(input["source"]), ...text(input["destination"])];
    default:
      return [];
  }
}

export interface AutoApprovalRequest {
  category: ApprovalCategory;
  tier: string;
  toolName: string;
  input: Record<string, unknown>;
}

/** The deterministic part of auto mode. "review" means: ask the model reviewer. */
export type AutoTriage =
  | { action: "allow"; reason: string }
  | { action: "escalate"; reason: string }
  | { action: "review" };

export function triageAutoApproval(request: AutoApprovalRequest, workspaceRoot?: string): AutoTriage {
  if (request.tier === "destructive") {
    return { action: "escalate", reason: "Auto mode never approves destructive operations." };
  }
  if (request.category === "service") {
    return { action: "escalate", reason: "Auto mode never approves changes to external services." };
  }
  if (request.category === "database") {
    return { action: "escalate", reason: "Auto mode never decides what may be read from your databases." };
  }
  if (request.category === "sequence") {
    return { action: "escalate", reason: "Auto mode never approves recorded sequences." };
  }
  if (request.category === "edit") {
    const targets = runtimeEditTargets(request.toolName, request.input);
    // A tool may be given an absolute path; the protected folders are named from the workspace root.
    const guarded = targets.find((target) => isProtectedPath(workspaceRoot && path.isAbsolute(target) ? path.relative(workspaceRoot, target) : target));
    if (guarded) return { action: "escalate", reason: `${guarded} is a protected path, so auto mode leaves it to you.` };
    if (targets.length === 0) return { action: "escalate", reason: "Auto mode could not tell which files this changes." };
    return { action: "allow", reason: "Workspace edit, reversible with Rewind." };
  }
  return { action: "review" };
}

/** Triage for an editor or language-server edit, from what the applier reports about it. */
export function triageAutoEdit(request: EditApprovalRequest): { action: "allow" | "escalate"; reason: string } {
  if (request.destructive) {
    return { action: "escalate", reason: "It can overwrite or delete a file, and auto mode never approves that." };
  }
  if (request.unpreviewableCommand) {
    return { action: "escalate", reason: "It runs a code-action command whose changes cannot be previewed." };
  }
  const paths = request.paths ?? [];
  const guarded = paths.find(isProtectedPath);
  if (guarded) return { action: "escalate", reason: `${guarded} is a protected path, so auto mode leaves it to you.` };
  if (paths.length === 0) return { action: "escalate", reason: "Auto mode could not tell which files this changes." };
  return { action: "allow", reason: "Workspace edit, reversible with Rewind." };
}

export interface AutoModeEditDeps {
  mode: () => ApprovalMode;
  /** The person, for everything auto mode will not settle: the chat's own approval card. */
  escalate: EditApprovalProvider;
  /** Bypass applied an edit that auto mode would have brought to the user. */
  onBypassed?: (request: EditApprovalRequest) => void;
  /** Aborted when the run the edit belongs to is stopped. */
  signal?: () => AbortSignal | undefined;
}

function autoModeOptions<T extends EditProviderOptions | LspContext>(options: T, deps: AutoModeEditDeps): T {
  // Ask mode, or an "Allow all this turn" the user already gave: the ordinary path applies. That
  // grant leaves out deletes and overwrites, which bypass covers, so bypass is not taken here.
  const mode = deps.mode();
  if (mode === "ask" || (mode === "auto" && options.autoApprove)) return options;
  // The mode is read again for each edit: an edit can wait behind others, and turning bypass off
  // has to count for the ones that have not been applied yet.
  const signal = deps.signal?.();
  const approvalProvider: EditApprovalProvider = async (request) => {
    // Edits are applied one at a time, so this one may only get its turn after Stop.
    if (signal?.aborted) return "reject";
    const now = deps.mode();
    const triage = triageAutoEdit(request);
    if (now === "bypass") {
      if (triage.action === "escalate") deps.onBypassed?.(request);
      return "apply";
    }
    if (now === "ask") return deps.escalate(request);
    if (triage.action === "allow") return "apply";
    return deps.escalate({ ...request, summary: `${request.summary}\n\nAuto mode: ${triage.reason}` });
  };
  return {
    ...options,
    approvalProvider,
    // Preview only what a person will be asked about; automatic edits would otherwise flash tabs.
    shouldPreview: (request: EditApprovalRequest) => {
      const now = deps.mode();
      return now === "ask" || (now === "auto" && triageAutoEdit(request).action === "escalate");
    },
  };
}

export function createAutoModeEditProvider(delegate: EditProvider, deps: AutoModeEditDeps): EditProvider {
  return {
    applyEdit: (input, opts) => delegate.applyEdit(input, autoModeOptions(opts, deps)),
    applyBatchEdits: (input, opts) => delegate.applyBatchEdits(input, autoModeOptions(opts, deps)),
    applyJsonEdit: (input, opts) => delegate.applyJsonEdit(input, autoModeOptions(opts, deps)),
    ...(delegate.movePath
      ? { movePath: (input, opts) => delegate.movePath!(input, autoModeOptions(opts, deps)) }
      : {}),
  };
}

export function createAutoModeLspProvider(delegate: LspProvider, deps: AutoModeEditDeps): LspProvider {
  return {
    dispatch: (op, payload, ctx) => delegate.dispatch(op, payload, autoModeOptions(ctx, deps)),
  };
}
