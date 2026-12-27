/* What the handlers that draw and save things have in common: reading their arguments, finding the
 * browser, and asking before a file of the project is written. */
import * as fs from "node:fs";
import * as path from "node:path";
import { isPhysicallyWithinWorkspace } from "@blacksite/local-runtime";
import type { ApprovalScope } from "../approval-scope.js";
import type { BrowserRunner } from "../chromium-runner.js";
import { LIBRARY_DIR } from "../library/library.js";
import type { AgentEvent } from "./contracts.js";
import type { Payload, ToolCall, ToolHost } from "./tool-host.js";

const EDIT_WRITE_SCOPE: ApprovalScope = { category: "edit", tier: "write" };
/** Blacksite's own folders: writing there changes nothing of the project's. */
const OWN_FOLDERS = [`${LIBRARY_DIR}/`, ".blacksite/scratch/"];
export const NO_BROWSER = "The local browser runtime is unavailable, so previews cannot be drawn out of sight.";

export const fail = (error: string): Payload => ({ ok: false, error });
export const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);
export const number = (value: unknown): number | undefined => (value !== undefined && value !== null && value !== "" && Number.isFinite(Number(value)) ? Number(value) : undefined);
export const record = (value: unknown): Payload => (value && typeof value === "object" && !Array.isArray(value) ? value as Payload : {});

export function browserFor(host: ToolHost): BrowserRunner | undefined {
  return host.browserUnavailable() ? undefined : host.opts.browserRunner;
}

/** The file a call asks to write, if it is one of the workspace's. */
export function target(root: string, value: unknown): { file: string; relative: string } | { error: string } {
  const asked = text(value);
  if (!asked) return { error: "Give the `path` to save to." };
  const file = path.resolve(root, asked);
  if (!isPhysicallyWithinWorkspace(root, file)) return { error: `"${asked}" is outside the workspace.` };
  return { file, relative: path.relative(root, file).split(path.sep).join("/") };
}

/** Asks for what writing the file needs. Returns the refusal, or nothing when it may go ahead. */
export async function* mayWrite(host: ToolHost, { tc, payload }: ToolCall, relative: string, question: string): AsyncGenerator<AgentEvent, Payload | undefined> {
  if (!host.editsAllowed() && !OWN_FOLDERS.some((folder) => relative.startsWith(folder))) {
    const exists = fs.existsSync(path.resolve(host.opts.workspaceRoot, relative));
    const outcome = yield* host.approve(tc, EDIT_WRITE_SCOPE, exists ? question.replace(/^Save/, "Replace") : question, undefined, payload);
    if (!outcome.granted) {
      return outcome.deferredMessage
        ? { ok: false, deferred: true, error: outcome.deferredMessage }
        : fail(outcome.deniedByPolicy ? "Saving this file requires approval, and this run has nobody to give it. Save it in the library folder instead." : "User denied saving the file.");
    }
  }
  // A name in braces stands for several files, which are new.
  if (!relative.includes("{")) await host.journalBeforeApply(tc)?.([relative]);
  return undefined;
}
