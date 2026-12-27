export const StatusBarAlignment = { Left: 1, Right: 2 } as const;
export const ProgressLocation = { Notification: 15, Window: 10, SourceControl: 1 } as const;
export const createdStatusBarItems: Array<{ text: string; command?: string; shown: boolean; disposed: boolean }> = [];
export const window = {
  withProgress: async <T>(_options: unknown, task: (progress: { report: (value: unknown) => void }, token: { isCancellationRequested: boolean; onCancellationRequested: () => { dispose: () => void } }) => Promise<T>): Promise<T> =>
    task({ report: () => undefined }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => undefined }) }),
  createStatusBarItem: (..._args: unknown[]) => {
    const item = { text: "", tooltip: undefined as unknown, command: undefined as string | undefined, shown: false, disposed: false, show() { this.shown = true; }, hide() { this.shown = false; }, dispose() { this.disposed = true; } };
    createdStatusBarItems.push(item);
    return item;
  },
  showWarningMessage: async (..._args: unknown[]): Promise<string | undefined> => "Deny",
  showInformationMessage: async (..._args: unknown[]): Promise<string | undefined> => undefined,
  showErrorMessage: async (..._args: unknown[]): Promise<string | undefined> => undefined,
  showInputBox: async (..._args: unknown[]): Promise<string | undefined> => undefined,
  showQuickPick: async (..._args: unknown[]): Promise<unknown> => undefined,
  tabGroups: { all: [] as Array<{ tabs: unknown[] }>, close: async (): Promise<void> => undefined },
};

/** Minimal EventEmitter parity for host modules (e.g. PlanningStore) under unit tests. */
export class EventEmitter<T> {
  private readonly _listeners = new Set<(e: T) => void>();
  readonly event = (listener: (e: T) => void): { dispose: () => void } => {
    this._listeners.add(listener);
    return { dispose: () => { this._listeners.delete(listener); } };
  };
  fire(data: T): void {
    for (const listener of this._listeners) listener(data);
  }
  dispose(): void {
    this._listeners.clear();
  }
}

export class Uri {
  private constructor(readonly scheme: string, readonly fsPath: string, readonly path: string) {}
  static file(value: string): Uri { return new Uri("file", value, value.replace(/\\/g, "/")); }
  static parse(value: string): Uri {
    const index = value.indexOf(":");
    const scheme = index >= 0 ? value.slice(0, index) : "file";
    const rest = index >= 0 ? value.slice(index + 1) : value;
    return new Uri(scheme, rest, rest.replace(/^\//, ""));
  }
  static joinPath(base: Uri, ...segments: string[]): Uri {
    const joined = [base.fsPath.replace(/[\\/]+$/, ""), ...segments].join("/");
    return new Uri(base.scheme, joined, joined.replace(/\\/g, "/"));
  }
  toString(): string { return `${this.scheme}:${this.path}`; }
}

export class Position {
  constructor(readonly line: number, readonly character: number) {}
}

/** Same values as VS Code's FileType bit flags. */
export enum FileType { Unknown = 0, File = 1, Directory = 2, SymbolicLink = 64 }

/** Records replacements so a spec can assert what an in-editor edit would have done. */
export class WorkspaceEdit {
  readonly replacements: Array<{ uri: unknown; range: unknown; text: string }> = [];
  replace(uri: unknown, range: unknown, text: string): void { this.replacements.push({ uri, range, text }); }
  get size(): number { return this.replacements.length; }
}

export class Range {
  readonly start: Position;
  readonly end: Position;
  constructor(start: Position | number, startCharacter: Position | number, endLine?: number, endCharacter?: number) {
    if (start instanceof Position && startCharacter instanceof Position) {
      this.start = start;
      this.end = startCharacter;
    } else {
      this.start = new Position(start as number, startCharacter as number);
      this.end = new Position(endLine ?? (start as number), endCharacter ?? (startCharacter as number));
    }
  }
  contains(value: Position | Range): boolean {
    const start = value instanceof Range ? value.start : value;
    const end = value instanceof Range ? value.end : value;
    return comparePosition(this.start, start) <= 0 && comparePosition(this.end, end) >= 0;
  }
  intersection(other: Range): Range | undefined {
    const start = comparePosition(this.start, other.start) >= 0 ? this.start : other.start;
    const end = comparePosition(this.end, other.end) <= 0 ? this.end : other.end;
    return comparePosition(start, end) <= 0 ? new Range(start, end) : undefined;
  }
}

export class TabInputTextDiff {
  constructor(readonly original: Uri, readonly modified: Uri) {}
}

export class CodeLens {
  constructor(readonly range: Range, readonly command?: { title: string; command: string; tooltip?: string; arguments?: unknown[] }) {}
}

/** Installed-extension lookup. Specs list the ids they want present; everything else is absent,
 *  which is also how the real API reports a disabled extension. */
const installedExtensions = new Set<string>();
export const extensions = {
  getExtension: (id: string): { id: string } | undefined => (installedExtensions.has(id) ? { id } : undefined),
  __setInstalled(ids: string[]): void { installedExtensions.clear(); for (const id of ids) installedExtensions.add(id); },
};

const diagnosticsEmitter = new EventEmitter<{ uris: Uri[] }>();
const diagnostics = new Map<string, unknown[]>();
const textDocumentEmitter = new EventEmitter<{ document: { uri: Uri } }>();
const createFilesEmitter = new EventEmitter<{ files: Uri[] }>();
const renameFilesEmitter = new EventEmitter<{ files: Array<{ oldUri: Uri; newUri: Uri }> }>();
const deleteFilesEmitter = new EventEmitter<{ files: Uri[] }>();

export const languages = {
  getDiagnostics: (uri?: Uri): unknown => uri
    ? diagnostics.get(uri.toString()) ?? []
    : [...diagnostics].map(([key, values]) => [Uri.parse(key), values]),
  onDidChangeDiagnostics: diagnosticsEmitter.event,
  __setDiagnostics(uri: Uri, values: unknown[]): void { diagnostics.set(uri.toString(), values); },
  __fireDiagnostics(uris: Uri[]): void { diagnosticsEmitter.fire({ uris }); },
  __clearDiagnostics(): void { diagnostics.clear(); },
};

/** Settings a spec wants the mocked `workspace.getConfiguration` to return; anything absent
 *  falls through to the default the caller passed, which is what the real API does. */
const configOverrides = new Map<string, unknown>();
/** Application-level values, reachable only through `inspect().globalValue` — the distinction
 *  matters to callers that deliberately refuse repository-supplied settings. */
const globalConfigOverrides = new Map<string, unknown>();

const configurationEmitter = new EventEmitter<{ affectsConfiguration: (key: string) => boolean }>();
export const ConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 } as const;

export const workspace = {
  get isTrusted(): boolean { return true; },
  onDidChangeConfiguration: configurationEmitter.event,
  workspaceFolders: undefined as Array<{ name: string; index: number; uri: Uri }> | undefined,
  getConfiguration: (section?: string): {
    get: <T>(key: string, defaultValue?: T) => T | undefined;
    inspect: <T>(key: string) => { globalValue?: T; workspaceValue?: T } | undefined;
    update: (key: string, value: unknown, target?: number) => Promise<void>;
  } => ({
    update: async (key: string, value: unknown, target?: number): Promise<void> => {
      const full = section ? `${section}.${key}` : key;
      configOverrides.set(full, value);
      // A user-settings write is also what inspect().globalValue reports afterwards.
      if (target === ConfigurationTarget.Global) globalConfigOverrides.set(full, value);
      configurationEmitter.fire({ affectsConfiguration: (candidate) => candidate === full });
    },
    get: <T>(key: string, defaultValue?: T): T | undefined => {
      const full = section ? `${section}.${key}` : key;
      return configOverrides.has(full) ? configOverrides.get(full) as T : defaultValue;
    },
    inspect: <T>(key: string): { globalValue?: T; workspaceValue?: T } | undefined => {
      const full = section ? `${section}.${key}` : key;
      return {
        globalValue: globalConfigOverrides.get(full) as T | undefined,
        workspaceValue: configOverrides.get(full) as T | undefined,
      };
    },
  }),
  __setConfig(key: string, value: unknown): void { configOverrides.set(key, value); },
  __setGlobalConfig(key: string, value: unknown): void { globalConfigOverrides.set(key, value); },
  __clearConfig(): void { configOverrides.clear(); globalConfigOverrides.clear(); },
  openTextDocument: async (uri: Uri): Promise<unknown> => { throw new Error(`No mock document for ${uri.toString()}`); },
  getWorkspaceFolder: (uri: Uri): { name: string; index: number; uri: Uri } | undefined =>
    workspace.workspaceFolders?.find((folder) => uri.fsPath.startsWith(folder.uri.fsPath)),
  registerTextDocumentContentProvider: (): { dispose: () => void } => ({ dispose: () => undefined }),
  applyEdit: async (): Promise<boolean> => true,
  findFiles: async (): Promise<Uri[]> => [],
  onDidChangeTextDocument: textDocumentEmitter.event,
  onDidCreateFiles: createFilesEmitter.event,
  onDidRenameFiles: renameFilesEmitter.event,
  onDidDeleteFiles: deleteFilesEmitter.event,
  __fireTextDocument(uri: Uri): void { textDocumentEmitter.fire({ document: { uri } }); },
  __fireCreateFiles(files: Uri[]): void { createFilesEmitter.fire({ files }); },
  __fireRenameFiles(files: Array<{ oldUri: Uri; newUri: Uri }>): void { renameFilesEmitter.fire({ files }); },
  __fireDeleteFiles(files: Uri[]): void { deleteFilesEmitter.fire({ files }); },
};

export const commands = {
  executeCommand: async <T>(..._args: unknown[]): Promise<T | undefined> => undefined,
};

export class Disposable {
  constructor(private readonly callOnDispose: () => void) {}
  dispose(): void { this.callOnDispose(); }
}

export class CancellationTokenSource {
  readonly token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => undefined }) };
  cancel(): void { this.token.isCancellationRequested = true; }
  dispose(): void { /* nothing held */ }
}
export const QuickPickItemKind = { Separator: -1, Default: 0 } as const;

export const ExtensionMode = { Production: 1, Development: 2, Test: 3 } as const;
export const UIKind = { Desktop: 1, Web: 2 } as const;

export const env = {
  uiKind: UIKind.Desktop as number,
  appName: "Visual Studio Code",
  appRoot: "/app",
  openExternal: async (..._args: unknown[]): Promise<boolean> => true,
  clipboard: { readText: async (): Promise<string> => "", writeText: async (_text: string): Promise<void> => undefined },
};

export const DiagnosticSeverity = { Error: 0, Warning: 1, Information: 2, Hint: 3 } as const;
export const DiagnosticTag = { Unnecessary: 1, Deprecated: 2 } as const;
export const SymbolKind = {
  File: 0, Module: 1, Namespace: 2, Package: 3, Class: 4, Method: 5, Property: 6, Field: 7, Constructor: 8, Enum: 9,
  Interface: 10, Function: 11, Variable: 12, Constant: 13, Struct: 22,
} as const;
export const InlayHintKind = { Type: 1, Parameter: 2 } as const;

function comparePosition(a: Position, b: Position): number {
  return a.line - b.line || a.character - b.character;
}
