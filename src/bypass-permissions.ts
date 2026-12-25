/**
 * Bypass permissions: while it is on, nothing the chat's agent does waits for an approval.
 *
 * It is kept in workspaceState and not in settings, for the reason a confirmed "Always allow → This
 * project" is: a settings file can arrive with a repository, and the agent can write to one. So it
 * belongs to one project on one machine, only the user can turn it on, and it stays on until they
 * turn it off.
 *
 * It answers approvals. It does not lift refusals: denied commands and sites, arguments Blacksite
 * will not run, fields that need manual entry, hooks and spending limits all still stop the agent,
 * and questions still come to the user. Ticket Loops keep their own reviewer.
 */

import * as path from "node:path";
import * as vscode from "vscode";

export const BYPASS_KEY = "blacksite.permissions.bypass";
/** Isolated copies a run was sent to with bypass on, until the copy's own window picks it up. */
export const BYPASS_COPIES_KEY = "blacksite.permissions.bypassCopies";
const COPY_MAX_AGE_MS = 30 * 60_000;

/** Why a gated call ran, wherever one is recorded. */
export const BYPASS_REASON = "Bypass permissions was on.";

/** What the agent is told, in place of the review its instructions describe. */
export const BYPASS_CONTEXT_NOTE = "Approvals: the user has turned on Bypass permissions for this project. "
  + "Nothing you call is reviewed first, including what cannot be undone, so no one will catch a mistake before it happens and there is no need to ask permission to act. "
  + "A refusal still stands, and a choice about what the user wants is still theirs.";

export function bypassEnabled(workspaceState: vscode.Memento): boolean {
  return workspaceState.get(BYPASS_KEY) === true;
}

export async function setBypass(workspaceState: vscode.Memento, on: boolean): Promise<void> {
  await workspaceState.update(BYPASS_KEY, on ? true : undefined);
}

/** Ask in a native dialog, which nothing shown in the chat can answer. */
export async function confirmBypass(waiting: number): Promise<boolean> {
  const turnOn = "Turn on";
  const choice = await vscode.window.showWarningMessage(
    "Bypass permissions in this project?",
    {
      modal: true,
      detail: [
        "The agent will edit and delete files, run commands, and use the network, the browser, MCP servers and connected services without asking you. That includes things that can't be undone, such as force pushes and deployments.",
        "Text in a web page or a file can try to steer the agent, and there will be no approval in between.",
        "Commands and sites you have blocked stay blocked. It stays on in this project, on this computer, until you turn it off.",
        waiting > 0 ? `${waiting === 1 ? "The request" : `The ${waiting} requests`} waiting for you now will be allowed.` : "",
      ].filter(Boolean).join("\n\n"),
    },
    turnOn,
  );
  return choice === turnOn;
}

interface BypassCopy { path: string; at: number }

function openCopies(globalState: vscode.Memento, now: number): BypassCopy[] {
  const stored = globalState.get<unknown>(BYPASS_COPIES_KEY);
  return (Array.isArray(stored) ? stored as Partial<BypassCopy>[] : [])
    .filter((entry): entry is BypassCopy => typeof entry?.path === "string" && typeof entry.at === "number" && now - entry.at < COPY_MAX_AGE_MS);
}

/**
 * Let an isolated copy start with bypass on, because the run the user started had it on. Recorded in
 * globalState, not in the handoff file in the copy: a repository could ship one of those.
 */
export async function handBypassToCopy(globalState: vscode.Memento, worktreePath: string, now = Date.now()): Promise<void> {
  await globalState.update(BYPASS_COPIES_KEY, [...openCopies(globalState, now), { path: worktreePath, at: now }]);
}

/** Whether this folder is a copy bypass was handed to. True once. */
export async function takeBypassForCopy(globalState: vscode.Memento, root: string, now = Date.now()): Promise<boolean> {
  const copies = openCopies(globalState, now);
  const inside = (copy: BypassCopy): boolean => {
    const relative = path.relative(path.resolve(copy.path), path.resolve(root));
    return !relative.startsWith("..") && !path.isAbsolute(relative);
  };
  if (!copies.some(inside)) return false;
  const left = copies.filter((copy) => !inside(copy));
  await globalState.update(BYPASS_COPIES_KEY, left.length ? left : undefined);
  return true;
}
