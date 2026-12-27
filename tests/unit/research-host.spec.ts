import { describe, expect, it, vi } from "vitest";
const environment = vi.hoisted(() => ({ config: new Map<string, unknown>(), changed: undefined as undefined | ((e: { affectsConfiguration: () => boolean }) => void) }));
vi.mock("vscode", () => ({
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  workspace: {
    getConfiguration: () => ({
      get: (key: string, fallback: unknown) => environment.config.get(key) ?? fallback,
      update: async (key: string, value: unknown) => { environment.config.set(key, value); environment.changed?.({ affectsConfiguration: () => true }); },
    }),
    onDidChangeConfiguration: (listener: typeof environment.changed) => { environment.changed = listener; return { dispose: () => {} }; },
  },
  window: { showWarningMessage: async () => "Deny" },
}));
import { ResearchHost } from "../../src/browser/research-host.js";
import { stripMediaForPersistence } from "../../src/agent-session.js";
import type { BrowserGateEvent } from "../../src/browser/research-host.js";
import type { ResearchUiState } from "../../src/browser/approval-types.js";
import type { HostedSearchRoute } from "@blacksite-agent/llm";

function setup(bypass?: () => boolean) {
  environment.config.clear();
  const secrets = new Map<string, string>();
  let state!: ResearchUiState;
  const gates: BrowserGateEvent[] = [];
  const host = new ResearchHost({ secrets: {
    get: async (key: string) => secrets.get(key),
    store: async (key: string, value: string) => { secrets.set(key, value); },
    delete: async (key: string) => { secrets.delete(key); },
  } } as any, "workspace", message => { state = (message as { state: ResearchUiState }).state; }, () => true, { decide: async () => "{}" }, undefined, event => { gates.push(event); }, bypass);
  return { host, state: () => state, gates };
}

const anchored = (over: Record<string, unknown> = {}) => ({
  kind: "domain" as const, operation: "read", origin: "https://docs.org", url: "https://docs.org/a",
  title: "docs.org", document: "", purpose: "Read source page", fields: [],
  anchor: { toolCallId: "tc-1", toolName: "web_read" }, ...over,
});
describe("with permissions bypassed", () => {
  const typed = { kind: "input" as const, operation: "fill", origin: "https://example.com", url: "https://example.com/f", title: "Form", document: "doc", purpose: "Fill", fields: [{ target: "q", label: "query", type: "text", mode: "replace" as const, value: "x" }] };
  const route: HostedSearchRoute = { provider: "anthropic", label: "Claude", filters: "allow-and-deny" };

  it("asks for nothing, and leaves nothing approved once it is off", async () => {
    let on = true;
    const { host, state, gates } = setup(() => on);
    try {
      await host.handle({ type: "research_get" });
      expect(await host.coordinator.access("https://unknown.org/a", "Read")).toBeUndefined();
      expect((await host.coordinator.approve(typed)).fields[0]!.value).toBe("x");
      await host.coordinator.approve({ ...typed, kind: "script", operation: "evaluate" });
      expect(gates).toEqual([]);
      expect(state().audits.map((audit) => audit.approver)).toEqual(["bypass", "bypass"]);

      on = false;
      expect(host.policy.status("https://unknown.org/a")).toBe("ask");
      expect(host.policy.domains).toEqual([]);
      void host.coordinator.approve(typed).catch(() => undefined);
      await vi.waitFor(() => expect(state().pending).toHaveLength(1));
    } finally { host.dispose(); }
  });

  it("does not open a denied site, or any unknown one when those are denied", async () => {
    const { host } = setup(() => true);
    try {
      await host.handle({ type: "research_save", policy: { allowedDomains: [], deniedDomains: ["blocked.org"], unknownDomainPolicy: "ask", searchProvider: "none" } });
      await expect(host.coordinator.access("https://blocked.org/a", "Read")).rejects.toThrow("denied for blocked.org");
      await host.handle({ type: "research_save", policy: { allowedDomains: [], deniedDomains: [], unknownDomainPolicy: "deny", searchProvider: "none" } });
      await expect(host.coordinator.access("https://unknown.org/a", "Read")).rejects.toThrow("deny every site");
    } finally { host.dispose(); }
  });

  it("turns the provider's search on without a card, only for as long as it lasts", async () => {
    let on = true;
    const { host, state } = setup(() => on);
    try {
      expect(await host.dispatch("search", { query: "q" }, undefined, undefined, { hostedRoute: route })).toMatchObject({ ok: true, enabled: "Claude" });
      expect(host.hostedSearch(route)).toBeDefined();
      expect(state().hostedSession).toEqual(["anthropic"]);
      expect(environment.config.has("research.searchProvider")).toBe(false);
      on = false;
      expect(host.hostedSearch(route)).toBeUndefined();
    } finally { host.dispose(); }
  });

  it("searches everywhere while it is on, even with search limited to approved sites and none approved", async () => {
    let on = false;
    const { host } = setup(() => on);
    try {
      await host.handle({ type: "research_save", policy: { allowedDomains: [], deniedDomains: ["blocked.org"], unknownDomainPolicy: "ask", searchProvider: "hosted", searchScope: "approved" } });
      expect(host.hostedSearch(route)).toBeUndefined();
      on = true;
      expect(host.hostedSearch(route)).toEqual({ scope: "any", allowedDomains: [], deniedDomains: ["blocked.org"] });
      await host.handle({ type: "research_save", policy: { allowedDomains: [], deniedDomains: [], unknownDomainPolicy: "deny", searchProvider: "hosted", searchScope: "approved" } });
      expect(host.hostedSearch(route)).toBeUndefined();
    } finally { host.dispose(); }
  });

  it("does not let a delegation rest on a site only bypass allows, since the delegation would outlast it", async () => {
    const { host, state } = setup(() => true);
    const delegation = (domain: string) => ({ type: "research_delegate", delegation: { intent: "Check the docs", model: "m", domains: [domain], operations: ["search"] } });
    try {
      await host.handle({ type: "research_save", policy: { allowedDomains: ["approved.org"], deniedDomains: [], unknownDomainPolicy: "ask", searchProvider: "none" } });
      await host.handle(delegation("unknown.org"));
      expect(state().error).toContain("Delegate only approved domains");
      expect(state().delegation).toBeUndefined();
      await host.handle(delegation("approved.org"));
      expect(state().delegation?.domains).toEqual(["approved.org"]);
    } finally { host.dispose(); }
  });

  it("lets what was already waiting go ahead when it is turned on", async () => {
    let on = false;
    const { host, state } = setup(() => on);
    try {
      await host.handle({ type: "research_get" });
      const input = host.coordinator.approve(typed);
      const site = host.coordinator.access("https://unknown.org/a", "Read");
      await vi.waitFor(() => expect(host.waiting).toBe(2));
      on = true;
      host.allowWaiting();
      expect((await input).fields[0]!.value).toBe("x");
      expect((await site)?.domains).toEqual(["unknown.org"]);
      expect(state().pending).toHaveLength(0);
      on = false;
      // One page, not the site: a card answered this way grants no more than it has to.
      expect(host.policy.status("https://unknown.org/b")).toBe("ask");
    } finally { host.dispose(); }
  });
});

describe("trusted browser host UI", () => {
  it("file edits cannot widen grants, remove a deny, or restore revoked permission", async () => {
    const { host, state } = setup();
    try {
      await host.handle({ type: "research_save", policy: { allowedDomains: ["example.com"], deniedDomains: ["private.example.com"], unknownDomainPolicy: "ask", searchProvider: "brave" } });
      expect(host.policy.status("https://example.com")).toBe("allow");
      environment.config.set("research.allowedDomains", ["example.com", "evil.com"]);
      environment.config.set("research.deniedDomains", []);
      environment.changed?.({ affectsConfiguration: () => true });
      await host.handle({ type: "research_get" });
      expect(host.policy.status("https://evil.com")).toBe("ask");
      expect(host.policy.status("https://private.example.com")).toBe("deny");
      environment.config.set("research.allowedDomains", []);
      environment.changed?.({ affectsConfiguration: () => true });
      await host.handle({ type: "research_get" });
      environment.config.set("research.allowedDomains", ["example.com"]);
      environment.changed?.({ affectsConfiguration: () => true });
      await host.handle({ type: "research_get" });
      expect(state().policy.allowedDomains).toEqual([]);
    } finally { host.dispose(); }
  });
  it("keeps proposals transient and rejects duplicate and stale UI replies", async () => {
    const { host, state } = setup();
    try {
      await host.handle({ type: "research_get" });
      const promise = host.coordinator.approve({ kind: "input", operation: "search", origin: "https://example.com", url: "https://example.com?q=secret", title: "Search", document: "doc", purpose: "Search", fields: [{ target: "q", label: "query", type: "text", mode: "replace", value: "exact secret" }] });
      await vi.waitFor(() => expect(state().pending).toHaveLength(1));
      const id = state().pending[0]!.id;
      expect(state().pending[0]!.url).not.toContain("q=secret");
      await host.handle({ type: "browser_decision", decision: { id, decision: "allow" } });
      expect((await promise).fields[0]!.value).toBe("exact secret");
      await host.handle({ type: "browser_decision", decision: { id, decision: "allow" } });
      expect(state().pending).toHaveLength(0);
      expect(state().audits).toHaveLength(1);
      expect(JSON.stringify(state().audits)).not.toContain("exact secret");
    } finally { host.dispose(); }
  });
  it("reports an anchored proposal as the calling tool's gate, opening and closing with the decision", async () => {
    const { host, state, gates } = setup();
    try {
      await host.handle({ type: "research_get" });
      const promise = host.coordinator.approve(anchored());
      await vi.waitFor(() => expect(state().pending).toHaveLength(1));
      expect(gates).toEqual([{ proposalId: state().pending[0]!.id, anchor: { toolCallId: "tc-1", toolName: "web_read" }, open: true }]);
      await host.handle({ type: "browser_decision", decision: { id: state().pending[0]!.id, decision: "session" } });
      await promise;
      expect(gates[1]).toMatchObject({ open: false, decision: "session" });
      expect(gates[1]!.reason).toBeUndefined();
    } finally { host.dispose(); }
  });

  it("closes a revoked gate with a reason instead of a decision nobody made", async () => {
    const { host, state, gates } = setup();
    try {
      await host.handle({ type: "research_get" });
      const promise = host.coordinator.approve(anchored());
      await vi.waitFor(() => expect(state().pending).toHaveLength(1));
      host.reset();
      await expect(promise).rejects.toThrow();
      expect(gates[1]).toMatchObject({ open: false, decision: "deny" });
      expect(gates[1]!.reason).toMatch(/revoked/);
      expect(gates).toHaveLength(2);
    } finally { host.dispose(); }
  });

  it("raises no gate for a proposal with no calling tool, and still shows it in the panel", async () => {
    const { host, state, gates } = setup();
    try {
      await host.handle({ type: "research_get" });
      const promise = host.coordinator.approve(anchored({ anchor: undefined }));
      await vi.waitFor(() => expect(state().pending).toHaveLength(1));
      expect(gates).toEqual([]);
      await host.handle({ type: "browser_decision", decision: { id: state().pending[0]!.id, decision: "deny" } });
      await expect(promise).rejects.toThrow();
    } finally { host.dispose(); }
  });

  it("widens every host of a batched grant in one write", async () => {
    const { host, state } = setup();
    try {
      await host.handle({ type: "research_get" });
      const promise = host.coordinator.access(["https://a.com/1", "https://b.com/2"], "Two sources");
      await vi.waitFor(() => expect(state().pending).toHaveLength(1));
      await host.handle({ type: "browser_decision", decision: { id: state().pending[0]!.id, decision: "workspace" } });
      await promise;
      expect(host.policy.status("https://a.com/x")).toBe("allow");
      expect(host.policy.status("https://b.com/y")).toBe("allow");
      expect(environment.config.get("research.allowedDomains")).toEqual(["a.com", "b.com"]);
    } finally { host.dispose(); }
  });

  it("redacts browser inputs and results in persisted transcripts without mutating executor history", () => {
    const messages: any = [{ role: "assistant", content: [{ type: "tool_use", id: "t", name: "browser_type", input: { selector: "#q", text: "secret value" } }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: '{"executedValues":["secret value"]}' }] }];
    expect(JSON.stringify(stripMediaForPersistence(messages))).not.toContain("secret value");
    expect(messages[0].content[0].input.text).toBe("secret value");
  });
});
