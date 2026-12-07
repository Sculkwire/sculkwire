import { WebSocket } from "ws";
import { describe, expect, it } from "vitest";
import { ConnectServer } from "./server.ts";

describe("ConnectServer", () => {
  it("deduplicates concurrent start() calls and resets port on stop()", async () => {
    const server = new ConnectServer({ port: 0 });
    const [p1, p2] = await Promise.all([server.start(), server.start()]);
    expect(p1).toBeGreaterThan(0);
    expect(p1).toBe(p2);
    expect(server.port).toBe(p1);
    await server.stop();
    expect(server.port).toBe(0);
    expect(server.listening).toBe(false);
  });

  it("rejects pending waitForClient waiters and clears their timers on stop()", async () => {
    const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    const server = new ConnectServer({ port: 0 });
    await server.start();
    const before = timers();
    const pending = server.waitForClient(10 * 60_000);
    expect(timers()).toBe(before + 1);
    await server.stop();
    await expect(pending).rejects.toThrow(/stopped/);
    expect(timers()).toBe(before);
  });

  it("closes client request queues on stop() so pending commands reject immediately", async () => {
    const server = new ConnectServer({ port: 0 });
    const port = await server.start();
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    ws.on("error", () => {});
    try {
      await Promise.all([new Promise<void>((r) => ws.once("open", () => r())), server.waitForClient(2_000)]);
      const pendingCmd = server.command("say hi", { timeoutMs: 60_000 });
      await server.stop();
      await expect(pendingCmd).rejects.toThrow(/stopped/);
    } finally {
      ws.terminate();
    }
  });
});
