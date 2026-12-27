import { describe, expect, it, vi } from "vitest";
import { AcpClosedError, AcpConnection, AcpError, type AcpConnectionHandlers } from "../../src/external-agent/acp-connection.js";
import { FakeAcpAgent, until } from "./helpers/fake-acp-agent.js";

function connect(agent: FakeAcpAgent, handlers: Partial<AcpConnectionHandlers> = {}) {
  const onClosed = vi.fn();
  const onNotification = vi.fn();
  const connection = new AcpConnection(agent.child, "Antigravity", { onNotification, onRequest: async () => ({}), onClosed, ...handlers });
  return { connection, onClosed, onNotification };
}

describe("AcpConnection", () => {
  it("pairs answers with their requests, whatever order they come in", async () => {
    const release: Array<() => void> = [];
    const agent = new FakeAcpAgent({
      slow: () => new Promise((resolve) => release.push(() => resolve("slow"))),
      fast: () => "fast",
    });
    const { connection } = connect(agent);
    const slow = connection.request("slow");
    await expect(connection.request("fast")).resolves.toBe("fast");
    release[0]!();
    await expect(slow).resolves.toBe("slow");
  });

  it("skips stray output, and reads a message that arrives in pieces", async () => {
    const agent = new FakeAcpAgent();
    const { onNotification } = connect(agent);
    agent.writeRaw("Starting up…\n\n[1,2]\nnull\n{\"method\":\"session/upd");
    agent.writeRaw("ate\",\"params\":{\"text\":\"naïve ✓\"}}\n");
    await until(() => onNotification.mock.calls.length > 0);
    expect(onNotification.mock.calls).toEqual([["session/update", { text: "naïve ✓" }]]);
  });

  it("keeps a message whole that has a line separator, or half a character, in it", async () => {
    const agent = new FakeAcpAgent();
    const { onNotification } = connect(agent);
    const bytes = Buffer.from(`${JSON.stringify({ method: "session/update", params: { text: "a\u2028b\u2029c ✓" } })}\r\n`);
    const cut = bytes.indexOf(0xe2) + 1;
    agent.writeRaw(bytes.subarray(0, cut));
    agent.writeRaw(bytes.subarray(cut));
    await until(() => onNotification.mock.calls.length > 0);
    expect(onNotification.mock.calls).toEqual([["session/update", { text: "a\u2028b\u2029c ✓" }]]);
  });

  it("answers the agent's own requests, and sends back the code of a refusal", async () => {
    const agent = new FakeAcpAgent();
    connect(agent, { onRequest: async (method) => { if (method === "ok") return { fine: true }; throw new AcpError("not offered", -32601); } });
    await expect(agent.request("ok", {})).resolves.toMatchObject({ result: { fine: true } });
    await expect(agent.request("fs/read_text_file", {})).resolves.toMatchObject({ error: { code: -32601, message: "not offered" } });
  });

  it("keeps an error's code, and prefers its detail to \"Internal error\"", async () => {
    const agent = new FakeAcpAgent();
    const { connection } = connect(agent);
    agent.handlers["a"] = () => { throw new AcpError("Authentication required", -32000); };
    await expect(connection.request("a")).rejects.toMatchObject({ code: -32000, message: "Authentication required" });
    agent.handlers["b"] = () => new Promise(() => undefined);
    const pending = connection.request("b");
    await until(() => agent.requests("b").length > 0);
    agent.write({ id: agent.received.at(-1)!.id!, error: { code: -32603, message: "Internal error", data: { details: "Quota exceeded for this model" } } });
    await expect(pending).rejects.toThrow("Quota exceeded for this model");
  });

  it("gives up on a request that is never answered, but not on one without a limit", async () => {
    vi.useFakeTimers();
    try {
      const agent = new FakeAcpAgent({ never: () => new Promise(() => undefined) });
      const { connection } = connect(agent);
      const limited = connection.request("never", {}, 1_000);
      const endless = connection.request("never", {}, 0);
      const outcome = vi.fn();
      endless.catch(outcome);
      const refused = expect(limited).rejects.toThrow("did not answer in time (never)");
      await vi.advanceTimersByTimeAsync(600_000);
      await refused;
      expect(outcome).not.toHaveBeenCalled();
      connection.dispose();
      await vi.advanceTimersByTimeAsync(1_500);
      expect(outcome).toHaveBeenCalledOnce();
      expect(agent.killed).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("fails everything pending with the agent's last words when it dies", async () => {
    const agent = new FakeAcpAgent({ wait: () => new Promise(() => undefined) });
    const { connection, onClosed } = connect(agent);
    const pending = connection.request("wait");
    agent.exit(3, "loading\nfatal: settings.json is not valid JSON\n");
    await expect(pending).rejects.toThrow("Antigravity stopped (exit code 3): fatal: settings.json is not valid JSON");
    await expect(connection.request("wait")).rejects.toBeInstanceOf(AcpClosedError);
    expect(onClosed).toHaveBeenCalledOnce();
  });

  it("notices the end of an agent whose output something else still holds", async () => {
    const agent = new FakeAcpAgent({ wait: () => new Promise(() => undefined) });
    const { connection, onClosed } = connect(agent);
    const pending = expect(connection.request("wait", {}, 0)).rejects.toThrow("Antigravity stopped (exit code 1): panic");
    await until(() => agent.requests("wait").length === 1);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      agent.exit(1, "panic\n", true);
      await new Promise((resolve) => setImmediate(resolve));
      expect(onClosed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      await pending;
      expect(onClosed).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says the program is missing when it cannot be started", async () => {
    const agent = new FakeAcpAgent({ initialize: () => new Promise(() => undefined) });
    const { connection } = connect(agent);
    const pending = connection.request("initialize");
    agent.failToStart(Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" }));
    await expect(pending).rejects.toThrow("Antigravity is not installed, or its path is wrong.");
  });
});
