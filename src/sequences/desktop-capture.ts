import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type * as vscode from "vscode";
import type { ExternalApplicationBinding } from "../runs/run-model.js";
import type { DesktopCaptureAdapter, DesktopCaptureBackend, DesktopCaptureResult, DesktopWindowCandidate, DesktopWindowResolver } from "./desktop-adapter.js";
import { macDesktopCapture } from "./mac-desktop-capture.js";
import { windowsDesktopCapture } from "./windows-desktop-capture.js";

const BACKENDS: Partial<Record<NodeJS.Platform, DesktopCaptureBackend>> = { win32: windowsDesktopCapture, darwin: macDesktopCapture };
const BINDINGS_KEY = "blacksite.externalApplicationBindings.v1";

interface StoredBinding extends ExternalApplicationBinding {
  executablePath: string;
  processId?: number;
}

/** Read-only pictures of windows the user approved, one at a time, in other applications. */
export class DesktopCaptureService implements DesktopWindowResolver, DesktopCaptureAdapter {
  constructor(
    private readonly workspaceState: vscode.Memento,
    private readonly workspaceRoot: string,
    private readonly backend: DesktopCaptureBackend | null = BACKENDS[process.platform] ?? null,
  ) {}

  available(): boolean { return this.backend !== null; }

  bindings(): Array<{ id: string; label: string }> {
    return this.readBindings().map(({ id, label }) => ({ id, label }));
  }

  async enumerateForUser(signal?: AbortSignal): Promise<DesktopWindowCandidate[]> {
    return this.requireBackend().listWindows(signal);
  }

  async authorize(candidate: DesktopWindowCandidate, label: string): Promise<ExternalApplicationBinding> {
    this.requireBackend();
    const bindings = this.readBindings();
    const now = new Date().toISOString();
    const stored: StoredBinding = {
      id: `external-app-${randomUUID()}`,
      label: label.trim().slice(0, 120) || path.basename(candidate.executablePath),
      executablePath: path.resolve(candidate.executablePath),
      processId: candidate.processId,
      createdAt: now,
      updatedAt: now,
    };
    bindings.push(stored);
    await this.workspaceState.update(BINDINGS_KEY, bindings);
    return { id: stored.id, label: stored.label, createdAt: now, updatedAt: now };
  }

  async capture(request: { bindingId: string; label?: string }, signal?: AbortSignal): Promise<DesktopCaptureResult> {
    const backend = this.requireBackend();
    const binding = this.readBindings().find((candidate) => candidate.id === request.bindingId);
    if (!binding) throw new Error("External application binding is unavailable or not approved.");
    const tempDirectory = path.join(this.workspaceRoot, ".blacksite", "runs", "tmp");
    fs.mkdirSync(tempDirectory, { recursive: true });
    const output = path.join(tempDirectory, `external-${randomUUID()}.png`);
    try {
      await backend.captureWindow(binding, output, signal);
      const data = fs.readFileSync(output);
      if (data.length === 0) throw new Error("External application capture was empty.");
      return { bindingId: binding.id, label: request.label?.trim() || binding.label, data, capturedAt: new Date().toISOString() };
    } finally {
      try { fs.unlinkSync(output); } catch { /* best-effort isolated temporary frame */ }
    }
  }

  private readBindings(): StoredBinding[] {
    const value = this.workspaceState.get<unknown>(BINDINGS_KEY, []);
    return Array.isArray(value) ? value.filter((item): item is StoredBinding => Boolean(
      item && typeof item === "object" && typeof (item as StoredBinding).id === "string"
      && typeof (item as StoredBinding).label === "string" && typeof (item as StoredBinding).executablePath === "string",
    )) : [];
  }

  private requireBackend(): DesktopCaptureBackend {
    if (!this.backend) throw new Error("External application capture is available on Windows and macOS only.");
    return this.backend;
  }
}
