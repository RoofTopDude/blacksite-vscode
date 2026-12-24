import * as vscode from "vscode";
import { listSavedApprovals, removeSavedApproval, type SavedApproval } from "./command-policy.js";

function describe(saved: SavedApproval): vscode.QuickPickItem {
  if (saved.kind === "project-checks") {
    return { label: "This project's own checks", description: "This project", detail: "Tests, builds, linters and dev servers run without asking." };
  }
  return {
    label: saved.rule,
    description: saved.scope === "user" ? "All projects" : "This project",
    detail: `Commands that start with "${saved.rule}" run without asking, unless they can't be undone.`,
  };
}

/** Shows what the user has allowed in advance and withdraws whatever they pick. */
export async function manageSavedApprovals(workspaceState: vscode.Memento, onChanged: () => void): Promise<void> {
  const saved = listSavedApprovals(workspaceState);
  if (saved.length === 0) {
    void vscode.window.showInformationMessage("Nothing is allowed in advance. \"Always allow\" answers on approval cards are listed here.");
    return;
  }
  const picked = await vscode.window.showQuickPick(saved.map((entry) => ({ ...describe(entry), entry })), {
    title: "Saved Approvals",
    placeHolder: "Select the ones to remove; Blacksite asks about them again",
    canPickMany: true,
    matchOnDescription: true,
  });
  if (!picked?.length) return;
  const failed: string[] = [];
  for (const { entry, label } of picked) {
    try { await removeSavedApproval(workspaceState, entry); }
    catch (error) { failed.push(`${label} (${error instanceof Error ? error.message : String(error)})`); }
  }
  onChanged();
  if (failed.length) void vscode.window.showWarningMessage(`Could not remove ${failed.join(", ")}.`);
}
