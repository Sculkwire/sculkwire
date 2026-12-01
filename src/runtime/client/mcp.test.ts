/** The client tools' results: `game_input` reports the route its input took, and the result fits its output schema. */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { engine } from "../engine/engine.ts";
import type { EngineResult } from "../engine/failure.ts";
import { bridge } from "./bridge.ts";
import { register } from "./mcp.ts";
import { createWorld } from "./world.ts";
import type { ClientInstall } from "../../gamefiles/install.ts";

type Handler = (args: Record<string, unknown>) => Promise<{ structuredContent?: Record<string, unknown>; isError?: boolean }>;
interface Tool {
  config: { inputSchema?: z.ZodRawShape | z.ZodType; outputSchema?: z.ZodRawShape };
  handler: Handler;
}

function tools(): Map<string, Tool> {
  const out = new Map<string, Tool>();
  const server = { registerTool: (name: string, config: Tool["config"], handler: Handler) => void out.set(name, { config, handler }) };
  register(server as unknown as McpServer);
  return out;
}

/** Call a tool and check its structured result against the tool's own output schema. */
async function call(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tool = tools().get(name);
  if (!tool) throw new Error(`no tool ${name}`);
  const result = await tool.handler(args);
  if (result.isError || !result.structuredContent) throw new Error(`${name} failed: ${JSON.stringify(result)}`);
  return z.object(tool.config.outputSchema ?? {}).strict().parse(result.structuredContent);
}

const attachedEngine = (attached: boolean) => Object.defineProperty(engine, "attached", { get: () => attached, configurable: true });

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(engine, "attached");
});

describe("game_input", () => {
  it("reports the engine route when the agent's UI takes the input", async () => {
    attachedEngine(true);
    const keys: string[] = [];
    vi.spyOn(engine, "uiKey").mockImplementation(async (chord: string) => {
      keys.push(chord);
      return { ok: true, value: {} } as EngineResult<never>;
    });
    const input = vi.spyOn(bridge, "input");
    expect(await call("game_input", { action: "key", keys: "t Escape" })).toEqual({ done: true, route: "engine" });
    expect(keys).toEqual(["t", "Escape"]);
    expect(input).not.toHaveBeenCalled();
  });

  it("reports the keyboard route the bridge took when the agent has no call for the action", async () => {
    attachedEngine(true);
    const input = vi.spyOn(bridge, "input").mockResolvedValue("gamescope");
    // A mouse move has no ui.* call, so it goes the keyboard and mouse route even with the agent attached.
    expect(await call("game_input", { action: "move", x: 10, y: 20 })).toEqual({ done: true, route: "gamescope" });
    expect(input).toHaveBeenCalledWith({ action: "move", x: 10, y: 20 });
    attachedEngine(false);
    input.mockResolvedValue("windows");
    expect(await call("game_input", { action: "click", x: 5, y: 6, button: 3 })).toEqual({ done: true, route: "windows" });
    expect(input).toHaveBeenLastCalledWith({ action: "click", x: 5, y: 6, button: 3 });
  });
});

describe("game_registry", () => {
  it("returns the source with the entries", async () => {
    vi.spyOn(bridge, "registry").mockResolvedValue({ kind: "mob", source: "script", entries: ["minecraft:pig"], note: "no /connect client attached" });
    expect(await call("game_registry", { kind: "mob" })).toEqual({ kind: "mob", source: "script", entries: ["minecraft:pig"], note: "no /connect client attached" });
  });
});

describe("game_worlds", () => {
  it("marks the world the bridge has loaded and refuses to delete it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sculkwire-mcp-worlds-"));
    const install = { label: "fake", userComMojang: dir, sharedComMojang: dir } as ClientInstall;
    try {
      const loaded = await createWorld(install, { name: "bridge", helper: false });
      await createWorld(install, { name: "other", helper: false });
      bridge.install = install;
      bridge.world = loaded;
      vi.spyOn(bridge, "running", "get").mockReturnValue(true);
      const listed = (await call("game_worlds", {})).worlds as { name: string; loaded: boolean; sculkwire: boolean }[];
      expect(listed.map((w) => [w.name, w.sculkwire, w.loaded]).sort()).toEqual([
        ["sculkwire-bridge", true, true],
        ["sculkwire-other", true, false],
      ]);
      const refused = await tools().get("game_worlds")?.handler({ action: "delete", world: "bridge" });
      expect(refused?.isError).toBe(true);
      expect(JSON.stringify(refused)).toContain("loaded by the running game");
      expect(await call("game_worlds", { action: "delete", world: "other" })).toEqual({
        deleted: { world: "sculkwire-other", existed: true, levelIds: ["sculkwire-other"] },
      });
      expect((await call("game_worlds", {})).worlds).toHaveLength(1);
    } finally {
      bridge.install = undefined;
      bridge.world = undefined;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("game_launch", () => {
  it("refuses the removed test world inputs instead of ignoring them", () => {
    const schema = tools().get("game_launch")?.config.inputSchema;
    if (!(schema instanceof z.ZodType)) throw new Error("game_launch takes a zod object schema");
    for (const removed of [{ fresh: true }, { world: "bench" }, { keep: true }, { copyFrom: "My Base" }]) {
      expect(schema.safeParse(removed).success, JSON.stringify(removed)).toBe(false);
    }
    expect(schema.safeParse({ project: "/tmp/addon", userWorld: "My Base", inputLock: "on" }).success).toBe(true);
  });
});

describe("game_command", () => {
  const output = (command: string, ok: boolean, lines: string[]) => ({ command, via: "debugger" as const, ok, output: lines });

  it("runs a batch in order past a failed command and reports one result and one line per command", async () => {
    const run = vi.spyOn(bridge, "command").mockImplementation(async (line: string) => {
      if (line === "tp @e[type=nobody] 0 0 0") return output(line, false, ["No targets matched selector"]);
      if (line === "boom") throw new Error("the debugger session closed");
      return output(line, true, [`did ${line}`, "second line"]);
    });
    const tool = tools().get("game_command");
    const result = (await tool?.handler({ commands: ["time set noon", "tp @e[type=nobody] 0 0 0", "boom", "weather clear"] })) as {
      content: { text: string }[];
      structuredContent: Record<string, unknown>;
    };
    expect(run.mock.calls.map((c) => c[0])).toEqual(["time set noon", "tp @e[type=nobody] 0 0 0", "boom", "weather clear"]);
    expect(result.content[0]?.text.split("\n")).toEqual([
      "2 of 4 command(s) ok",
      "ok via debugger: did time set noon | second line",
      "failed via debugger: No targets matched selector",
      "failed: the debugger session closed",
      "ok via debugger: did weather clear | second line",
    ]);
    const structured = z.object(tool?.config.outputSchema ?? {}).strict().parse(result.structuredContent);
    expect(structured).toMatchObject({ ok: false, succeeded: 2, failed: 2 });
    expect((structured.results as { command: string; error?: string }[]).map((r) => [r.command, r.error])).toEqual([
      ["time set noon", undefined],
      ["tp @e[type=nobody] 0 0 0", undefined],
      ["boom", "the debugger session closed"],
      ["weather clear", undefined],
    ]);
  });

  it("keeps the single-command result shape, and fails a batch nothing could be sent for or an input with both or neither", async () => {
    vi.spyOn(bridge, "command").mockResolvedValueOnce(output("say hi", true, ["hi"]));
    expect(await call("game_command", { command: "say hi" })).toEqual(output("say hi", true, ["hi"]));
    vi.spyOn(bridge, "command").mockRejectedValue(new Error("the client bridge is not running"));
    const handler = tools().get("game_command")?.handler;
    const none = (await handler?.({ commands: ["a", "b"] })) as { isError?: boolean; content: { text: string }[] };
    expect(none.isError).toBe(true);
    expect(none.content[0]?.text).toBe("the client bridge is not running");
    expect((await handler?.({ command: "a", commands: ["b"] }))?.isError).toBe(true);
    expect((await handler?.({}))?.isError).toBe(true);
  });
});

describe("game_query", () => {
  it("summarises an answer too long for the text and writes it whole to a file, keeping it all in structuredContent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sculkwire-mcp-query-"));
    vi.stubEnv("SCULKWIRE_DATA", dir);
    try {
      const many = Array.from({ length: 200 }, (_, i) => ({ id: `-${i}`, typeId: "minecraft:zombie", location: { x: i, y: 64, z: 0 } }));
      vi.spyOn(bridge, "query").mockResolvedValue(many);
      const tool = tools().get("game_query");
      const result = (await tool?.handler({ kind: "entities", radius: 400 })) as { content: { text: string }[]; structuredContent: Record<string, unknown> };
      const structured = z.object(tool?.config.outputSchema ?? {}).strict().parse(result.structuredContent);
      expect(structured.result).toEqual(many);
      const file = String(structured.file);
      expect(file.startsWith(join(dir, "client", "queries"))).toBe(true);
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual(many);
      const text = result.content[0]?.text ?? "";
      expect(text.length).toBeLessThan(600);
      expect(text).toContain("200 item(s)");
      expect(text).toContain(file);
      expect(text).toMatch(/narrow radius/);

      vi.spyOn(bridge, "query").mockResolvedValue([{ id: "-1" }]);
      const small = (await tool?.handler({ kind: "entities" })) as { content: { text: string }[]; structuredContent: Record<string, unknown> };
      expect(JSON.parse(small.content[0]?.text ?? "")).toEqual([{ id: "-1" }]);
      expect(small.structuredContent.file).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("takes an entity radius past 256", () => {
    const radius = z.object(tools().get("game_query")?.config.inputSchema as z.ZodRawShape);
    expect(radius.safeParse({ kind: "entities", radius: 400 }).success).toBe(true);
    expect(radius.safeParse({ kind: "entities", radius: 5000 }).success).toBe(false);
  });
});

describe("player_act", () => {
  it("starts sneaking when sneak gives no on", () => {
    const input = z.object(tools().get("player_act")?.config.inputSchema as z.ZodRawShape);
    expect(input.parse({ actions: [{ action: "sneak" }] }).actions).toEqual([{ action: "sneak", on: true }]);
    expect(input.parse({ actions: [{ action: "sneak", on: false }] }).actions).toEqual([{ action: "sneak", on: false }]);
  });
});

describe("game_reload", () => {
  it("rejoins without a reload command and reports how long the way out and back in took", async () => {
    const reload = vi.spyOn(bridge, "reload");
    vi.spyOn(bridge, "rejoin").mockResolvedValue({ diagnostics: [], redeployed: ["/dev/packs/sculkwire_bp"], seconds: 43.2, via: "pause: Save & Quit → play: tile" });
    const result = await call("game_reload", { rejoin: true });
    expect(result).toMatchObject({ redeployed: ["/dev/packs/sculkwire_bp"], rejoined: { seconds: 43.2 } });
    expect(result.command).toBeUndefined();
    expect(reload).not.toHaveBeenCalled();
  });

  it("refuses rejoin together with all before touching the game", async () => {
    const rejoin = vi.spyOn(bridge, "rejoin");
    const reload = vi.spyOn(bridge, "reload");
    const result = await tools().get("game_reload")?.handler({ rejoin: true, all: true });
    expect(result?.isError).toBe(true);
    expect(rejoin).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it("refuses a rejoin while no game runs", async () => {
    await expect(bridge.rejoin()).rejects.toThrow(/no client running/);
  });
});
