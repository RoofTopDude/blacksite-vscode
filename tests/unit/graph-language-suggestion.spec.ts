import { beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";

const { inspect } = vi.hoisted(() => ({ inspect: vi.fn() }));
vi.mock("../../src/graph/language-support.js", async (original) => ({ ...(await original<object>()), inspectLanguageSupport: inspect }));

import { GraphProvider } from "../../src/graph-provider.js";

const missing = { lang: "python", status: "missing", recommendation: "ms-python.python" };

function provider() {
  const state = new Map<string, unknown>();
  const posted: Array<{ type: string }> = [];
  const self = Object.assign(Object.create(GraphProvider.prototype) as object, {
    _lspInspecting: false, _lspKey: "", _lspSupport: [], _roots: () => [],
    _context: { workspaceState: { get: (key: string) => state.get(key), update: async (key: string, value: unknown) => { state.set(key, value); } } },
    _post: (message: { type: string }) => { posted.push(message); },
  }) as unknown as { _refreshLanguageSupport(files: readonly string[]): Promise<void> };
  return { posted, refresh: (...files: string[]) => self._refreshLanguageSupport(files) };
}

describe("the Map's language extension suggestion", () => {
  beforeEach(() => { vi.restoreAllMocks(); inspect.mockResolvedValue([missing]); });

  it("asks once, even when the notice is only closed and files keep being added", async () => {
    const ask = vi.spyOn(vscode.window, "showInformationMessage").mockResolvedValue(undefined);
    const map = provider();
    await map.refresh("a.py");
    await map.refresh("a.py", "b.py");
    await map.refresh("a.py", "b.py", "c.py");
    await vi.waitFor(() => expect(ask).toHaveBeenCalled());
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("shows the language status without waiting for an answer", async () => {
    vi.spyOn(vscode.window, "showInformationMessage").mockReturnValue(new Promise(() => undefined) as never);
    const map = provider();
    await map.refresh("a.py");
    await map.refresh("a.py", "b.py");
    expect(map.posted.map((message) => message.type)).toEqual(["lsp_support", "lsp_support"]);
  });
});
