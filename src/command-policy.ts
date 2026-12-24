import * as vscode from "vscode";
import { normalizeCommandRule, type CommandPolicy } from "@blacksite/local-runtime";

/**
 * The runtime command-permission policy, built from `blacksite.permissions.*`.
 *
 * Those settings are resource-scoped so "Always allow → This project" can live with the
 * project, but that also means a repository can ship them in its `.vscode/settings.json` — and
 * a checked-in `autoApprove: ["bash", "node"]` would let prompt-injected instructions run
 * without the user ever being asked. So, as with the research domain policy, a settings file can
 * restrict immediately but cannot widen on its own:
 *
 * - `deniedCommands` and `allowedCommands` are read from every scope. A deny only restricts,
 *   and an allowed binary still meets the code-execution prompt unless it is also auto-approved.
 * - `autoApprove` entries name a program (`docker`) or a program and its first arguments
 *   (`git push`). Those from user settings apply as written. Workspace entries apply only once
 *   the user has confirmed that entry for this project on this machine — recorded in
 *   workspaceState, which never travels with the repository. No entry covers a command that
 *   cannot be undone.
 * - The project's own tests, builds and linters run without asking once the user has trusted the
 *   project (`trustProject`), and in auto mode. That choice is kept in workspaceState too.
 * - `allowEvalFlags` is read from user settings only.
 * - Installed toolchains outside the workspace are readable by default (`readToolchains`, see
 *   packages/local-runtime/src/toolchain-roots.ts). Any scope may turn that off; extra
 *   `readableRoots` come from user settings only.
 */
export const PROJECT_AUTO_APPROVE_KEY = "blacksite.permissions.projectAutoApprove";

/** Set once the user lets this project's own checks run without asking, on this machine. */
export const PROJECT_TRUST_KEY = "blacksite.permissions.projectChecksTrusted";

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((entry) => String(entry).trim()).filter(Boolean) : [];
}

export function readCommandPolicy(workspaceState: vscode.Memento): CommandPolicy {
  const cfg = vscode.workspace.getConfiguration("blacksite.permissions");
  const merged = (key: string): string[] => stringList(cfg.get<unknown>(key, []));
  const autoApprove = cfg.inspect<string[]>("autoApprove");
  const confirmed = new Set(stringList(workspaceState.get(PROJECT_AUTO_APPROVE_KEY)).map(normalizeCommandRule));
  const projectEntries = [...stringList(autoApprove?.workspaceValue), ...stringList(autoApprove?.workspaceFolderValue)];
  const toolchains = cfg.inspect<boolean>("readToolchains");
  return {
    allowedCommands: merged("allowedCommands"),
    deniedCommands: merged("deniedCommands"),
    autoApprove: [
      ...stringList(autoApprove?.globalValue),
      ...projectEntries.filter((entry) => confirmed.has(normalizeCommandRule(entry))),
    ],
    trustProject: isProjectTrusted(workspaceState) || cfg.inspect<string>("approvalMode")?.globalValue === "auto",
    allowEvalFlags: cfg.inspect<boolean>("allowEvalFlags")?.globalValue === true,
    readToolchains: [toolchains?.globalValue, toolchains?.workspaceValue, toolchains?.workspaceFolderValue]
      .every((value) => value !== false),
    readableRoots: stringList(cfg.inspect<string[]>("readableRoots")?.globalValue),
  };
}

/** Record that the user chose "Always allow → This project" for `rule` on this machine. */
export async function confirmProjectAutoApprove(workspaceState: vscode.Memento, rule: string): Promise<void> {
  const normalized = normalizeCommandRule(rule);
  if (!normalized) return;
  const current = stringList(workspaceState.get(PROJECT_AUTO_APPROVE_KEY));
  if (current.map(normalizeCommandRule).includes(normalized)) return;
  await workspaceState.update(PROJECT_AUTO_APPROVE_KEY, [...current, normalized]);
}

export function isProjectTrusted(workspaceState: vscode.Memento): boolean {
  return workspaceState.get(PROJECT_TRUST_KEY) === true;
}

export async function setProjectTrusted(workspaceState: vscode.Memento, trusted: boolean): Promise<void> {
  await workspaceState.update(PROJECT_TRUST_KEY, trusted ? true : undefined);
}

/** One standing approval, as the user sees it in "Manage Saved Approvals". */
export type SavedApproval =
  | { kind: "project-checks" }
  | { kind: "rule"; rule: string; scope: "user" | "project" };

/** Everything the user has allowed in advance, project entries only once they are in effect. */
export function listSavedApprovals(workspaceState: vscode.Memento): SavedApproval[] {
  const inspected = vscode.workspace.getConfiguration("blacksite.permissions").inspect<string[]>("autoApprove");
  const confirmed = new Set(stringList(workspaceState.get(PROJECT_AUTO_APPROVE_KEY)).map(normalizeCommandRule));
  const project = [...stringList(inspected?.workspaceValue), ...stringList(inspected?.workspaceFolderValue)]
    .filter((entry) => confirmed.has(normalizeCommandRule(entry)));
  return [
    ...(isProjectTrusted(workspaceState) ? [{ kind: "project-checks" } as const] : []),
    ...[...new Set(project)].map((rule) => ({ kind: "rule", rule, scope: "project" }) as const),
    ...[...new Set(stringList(inspected?.globalValue))].map((rule) => ({ kind: "rule", rule, scope: "user" }) as const),
  ];
}

/**
 * Withdraw a standing approval. A project rule loses its confirmation first, which is what puts it
 * in effect, so it stops applying even when the settings file cannot be written.
 */
export async function removeSavedApproval(workspaceState: vscode.Memento, saved: SavedApproval): Promise<void> {
  if (saved.kind === "project-checks") return setProjectTrusted(workspaceState, false);
  const target = normalizeCommandRule(saved.rule);
  const without = (value: unknown): string[] => stringList(value).filter((entry) => normalizeCommandRule(entry) !== target);
  const cfg = vscode.workspace.getConfiguration("blacksite.permissions");
  const inspected = cfg.inspect<string[]>("autoApprove");
  if (saved.scope === "user") {
    await cfg.update("autoApprove", without(inspected?.globalValue), vscode.ConfigurationTarget.Global);
    return;
  }
  await workspaceState.update(PROJECT_AUTO_APPROVE_KEY, without(workspaceState.get(PROJECT_AUTO_APPROVE_KEY)));
  const left = without(inspected?.workspaceValue);
  if (left.length !== stringList(inspected?.workspaceValue).length) {
    await cfg.update("autoApprove", left.length ? left : undefined, vscode.ConfigurationTarget.Workspace);
  }
}
