import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExitCode } from "../../core/diagnostic.ts";
import { UsageError } from "../../core/errors.ts";
import { commands } from "./cli.ts";
import type { EngineDeps } from "./deps.ts";
import { engine } from "./engine.ts";
import type { LockState } from "./lock.ts";

const fakeDeps: EngineDeps = {
  script: {
    query: vi.fn(async () => undefined),
    loadedWorld: () => undefined,
    devWorld: async () => undefined,
    gameRunning: async () => false,
  },
};

const allCommands = commands(fakeDeps);

function findCommand(name: string) {
  const found = allCommands.find((c) => c.name === name);
  if (!found) throw new Error(`missing CLI command ${name}`);
  return found;
}

const sampleLockState: LockState = {
  locked: false,
  mode: "auto",
  by: "agent",
  user: false,
  active: false,
  cameraGate: true,
  window: true,
  dropped: 0,
  focusLost: 0,
  focusKept: 0,
  wineFocused: true,
  wineForeground: true,
  shift: { message: [0, 0], raw: [0, 0] },
  keysHidden: 0,
  hostFocused: true,
  pad: { hooked: 0, reads: 0, active: 0, hidden: 0 },
  camera: null,
};

describe("engine CLI commands", () => {
  let stdout = "";
  let stderr = "";

  beforeEach(() => {
    stdout = "";
    stderr = "";
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
    vi.spyOn(engine, "close").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("--help and -h", () => {
    it.each(allCommands.map((c) => c.name))("%s prints usage and exits 0 for --help and -h", async (name) => {
      const cmd = findCommand(name);
      const callSpy = vi.spyOn(engine, "call");

      expect(await cmd.run(["--help"])).toBe(ExitCode.ok);
      expect(stdout).toContain("usage:");
      expect(stderr).toBe("");

      stdout = "";
      expect(await cmd.run(["-h"])).toBe(ExitCode.ok);
      expect(stdout).toContain("usage:");
      expect(callSpy).not.toHaveBeenCalled();
    });
  });

  describe("numeric argument validation", () => {
    it.each<[string, string[]]>([
      ["engine tick", ["--step", "abc"]],
      ["engine tick", ["--step", ""]],
      ["engine tick", ["--step", "0"]],
      ["engine tick", ["--step", "601"]],
      ["engine tick", ["--step", "1.5"]],
      ["engine tick", ["--scale", "abc"]],
      ["engine tick", ["--scale", "0"]],
      ["engine tick", ["--scale=-1"]],
      ["world settings", ["set", "--time", "abc"]],
      ["world settings", ["set", "--time", ""]],
      ["game ui", ["click", "abc", "10"]],
      ["game ui", ["click", "10", "NaN"]],
      ["game ui", ["scroll", "abc", "10", "1"]],
      ["game ui", ["scroll", "10", "20", "1.5"]],
      ["game ui", ["scroll", "10", "20", "nope"]],
      ["interact block", ["abc", "64", "0"]],
      ["interact block", ["1", "2.5", "3"]],
      ["screen move", ["hotbar_items:0", "hotbar_items:1", "--count", "abc"]],
      ["screen move", ["hotbar_items:0", "hotbar_items:1", "--count", "0"]],
      ["screen act", ["trade", "--offer", "abc"]],
      ["screen act", ["enchant", "--option", "9"]],
      ["screen act", ["craft", "--recipe", "stick", "--times", "nope"]],
    ])("%s %j throws UsageError before reaching the agent", async (name, args) => {
      const cmd = findCommand(name);
      const callSpy = vi.spyOn(engine, "call");
      const tickSpy = vi.spyOn(engine, "tick");
      const clickSpy = vi.spyOn(engine, "uiClick");
      const scrollSpy = vi.spyOn(engine, "uiScroll");

      await expect(cmd.run(args)).rejects.toThrow(UsageError);
      expect(callSpy).not.toHaveBeenCalled();
      expect(tickSpy).not.toHaveBeenCalled();
      expect(clickSpy).not.toHaveBeenCalled();
      expect(scrollSpy).not.toHaveBeenCalled();
    });
  });

  describe("game lock --camera-gate", () => {
    it("passes cameraGate true/false to engine.lock.request", async () => {
      const reqSpy = vi.spyOn(engine.lock, "request").mockResolvedValue({ ok: true, value: sampleLockState });
      const cmd = findCommand("game lock");

      expect(await cmd.run(["on", "--camera-gate", "on"])).toBe(ExitCode.ok);
      expect(reqSpy).toHaveBeenLastCalledWith("on", { cameraGate: true });

      expect(await cmd.run(["--camera-gate", "off"])).toBe(ExitCode.ok);
      expect(reqSpy).toHaveBeenLastCalledWith(undefined, { cameraGate: false });
    });

    it("throws UsageError for an invalid --camera-gate value", async () => {
      const reqSpy = vi.spyOn(engine.lock, "request");
      const cmd = findCommand("game lock");
      await expect(cmd.run(["--camera-gate", "maybe"])).rejects.toThrow(UsageError);
      expect(reqSpy).not.toHaveBeenCalled();
    });
  });

  describe("game ui keyAction and input locking", () => {
    it("emits keyAction matching the MCP schema and wraps mutating game ui calls in engine.locked", async () => {
      const lockSpy = vi.spyOn(engine, "locked").mockImplementation(async (body) => body());
      vi.spyOn(engine, "uiKey").mockResolvedValue({ ok: true, value: { route: "window", sent: 1 } });
      vi.spyOn(engine, "uiPress").mockResolvedValue({ ok: true, value: {} });
      vi.spyOn(engine, "uiText").mockResolvedValue({ ok: true, value: { route: "window", sent: 2 } });
      vi.spyOn(engine, "uiClick").mockResolvedValue({ ok: true, value: { route: "window" } });
      vi.spyOn(engine, "uiScroll").mockResolvedValue({ ok: true, value: { route: "window" } });

      const cmd = findCommand("game ui");
      expect(await cmd.run(["key", "Return", "--action", "down"])).toBe(ExitCode.ok);
      const parsed = JSON.parse(stdout) as Record<string, unknown>;
      expect(parsed.key).toBe("Return");
      expect(parsed.keyAction).toBe("down");
      expect(parsed).not.toHaveProperty("action");
      expect(lockSpy).toHaveBeenCalledTimes(1);

      expect(await cmd.run(["press", "play_button"])).toBe(ExitCode.ok);
      expect(await cmd.run(["text", "hi"])).toBe(ExitCode.ok);
      expect(await cmd.run(["click", "100", "200"])).toBe(ExitCode.ok);
      expect(await cmd.run(["scroll", "100", "200", "2"])).toBe(ExitCode.ok);
      expect(lockSpy).toHaveBeenCalledTimes(5);
    });

    it("wraps craft run, interact and screen move|act|close in engine.locked", async () => {
      const lockSpy = vi.spyOn(engine, "locked").mockImplementation(async (body) => body());
      vi.spyOn(engine, "call").mockImplementation(async (method) => {
        if (method === "interact.block" || method === "interact.entity") {
          return { ok: true, value: { screen: "chest_screen", opened: true } };
        }
        if (method === "screen.move") {
          return { ok: true, value: { moved: 1 } };
        }
        if (method === "screen.act") {
          return { ok: true, value: { done: true, crafted: 1, consumed: [] } };
        }
        if (method === "screen.close") {
          return { ok: true, value: { closed: true } };
        }
        return { ok: true, value: {} };
      });

      expect(await findCommand("craft").run(["run", "minecraft:stick"])).toBe(ExitCode.ok);
      expect(await findCommand("interact block").run(["1", "64", "-2"])).toBe(ExitCode.ok);
      expect(await findCommand("interact entity").run(["-42"])).toBe(ExitCode.ok);
      expect(await findCommand("screen move").run(["hotbar_items:0", "hotbar_items:1", "--count", "2"])).toBe(ExitCode.ok);
      expect(await findCommand("screen act").run(["craft", "--recipe", "minecraft:stick"])).toBe(ExitCode.ok);
      expect(await findCommand("screen close").run([])).toBe(ExitCode.ok);
      expect(lockSpy).toHaveBeenCalledTimes(6);
    });
  });
});
