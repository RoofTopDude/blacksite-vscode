import * as os from "node:os";
import * as vscode from "vscode";

/** Asks where to save. False when the user changed their mind. */
export async function saveCsv(name: string, text: string): Promise<boolean> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri ?? vscode.Uri.file(os.homedir());
  const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.joinPath(folder, name), filters: { CSV: ["csv"] } });
  if (!target) return false;
  await vscode.workspace.fs.writeFile(target, Buffer.from(text, "utf8"));
  return true;
}
