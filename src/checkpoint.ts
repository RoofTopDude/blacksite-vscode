import type * as vscode from "vscode";
import type { PersistedSessionState, SessionMessage } from "./session-state.js";
import { sessionDocsFor } from "./session-docs.js";

export interface Checkpoint {
  sessionId: string;
  iteration: number;
  model: string;
  workspaceRoot: string;
  messages: SessionMessage[];
  state?: PersistedSessionState;
  createdAt: number;
  updatedAt: number;
}

/** The context shape checkpoints need: storage for the file, workspaceState as the fallback. */
export type CheckpointContext = Pick<vscode.ExtensionContext, "workspaceState"> & { storageUri?: vscode.Uri };

const DOC = "checkpoint";

/* A checkpoint is written after every tool round. It is its own file (session-docs.ts), so a round
   writes only the checkpoint — not every conversation the workspace has kept — and the write is on
   disk before the round continues, whatever happens to the window afterwards. */

export function saveCheckpoint(ctx: CheckpointContext, cp: Checkpoint): void {
  sessionDocsFor(ctx).set(DOC, cp);
}

export function loadCheckpoint(ctx: CheckpointContext): Checkpoint | undefined {
  return sessionDocsFor(ctx).get<Checkpoint>(DOC);
}

export function clearCheckpoint(ctx: CheckpointContext): void {
  if (sessionDocsFor(ctx).get<Checkpoint>(DOC) === undefined) return;
  sessionDocsFor(ctx).set(DOC, undefined);
}

export function hasCheckpoint(ctx: CheckpointContext): boolean {
  return sessionDocsFor(ctx).get<Checkpoint>(DOC) !== undefined;
}
