import * as fs from "fs";
import * as vscode from "vscode";

/** A note can sit on a folder, which cannot be opened as a document: show it in the Explorer
    instead. False for anything else, so the caller opens it as it did before. */
export async function revealIfFolder(absolute: string): Promise<boolean> {
  try {
    if (!fs.statSync(absolute).isDirectory()) return false;
  } catch {
    return false;
  }
  await vscode.commands.executeCommand("revealInExplorer", vscode.Uri.file(absolute));
  return true;
}
