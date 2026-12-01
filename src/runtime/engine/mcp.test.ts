/** engine_command: one line of text per command, and a batch that runs every command and reports each. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { EngineDeps } from "./deps.ts";
import { engine, type EngineCommandResult } from "./engine.ts";
import type { EngineResult } from "./failure.ts";
import { register } from "./mcp.ts";

type Result = { content: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
type Handler = (args: Record<string, unknown>) => Promise<Result>;

function tool(name: string): { handler: Handler; outputSchema: z.ZodRawShape } {
  const tools = new Map<string, { handler: Handler; outputSchema: z.ZodRawShape }>();
  const server = {
    registerTool: (id: string, config: { outputSchema?: z.ZodRawShape }, handler: Handler) => void tools.set(id, { handler, outputSchema: config.outputSchema ?? {} }),
  };
  register(server as unknown as McpServer, { script: {} } as unknown as EngineDeps);
  const found = tools.get(name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

const answer = (success: boolean | null, message: string): EngineResult<EngineCommandResult> => ({ ok: true, value: { success, message } });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("engine_command", () => {
  it("answers one command with one line, not the result as JSON", async () => {
    vi.spyOn(engine, "command").mockResolvedValueOnce(answer(true, "Set the time to 6000")).mockResolvedValueOnce(answer(null, ""));
    const { handler, outputSchema } = tool("engine_command");
    const set = await handler({ command: "time set noon" });
    expect(set.content[0]?.text).toBe("ok: Set the time to 6000");
    expect(z.object(outputSchema).strict().parse(set.structuredContent)).toEqual({ ok: true, command: "time set noon", success: true, message: "Set the time to 6000" });
    expect((await handler({ command: "say hi" })).content[0]?.text).toBe("ok: (no output)");
  });

  it("runs a batch in order past a failed command, with one result and one line per command", async () => {
    const run = vi.spyOn(engine, "command").mockImplementation(async (line: string) => {
      if (line === "kill @e[type=nobody]") return answer(false, "No targets matched selector");
      if (line === "tp 0 999999 0") return { ok: false, code: -32002, reason: "not_in_world", message: "no world is loaded" };
      return answer(true, `done: ${line}`);
    });
    const { handler, outputSchema } = tool("engine_command");
    const result = await handler({ commands: ["time set noon", "kill @e[type=nobody]", "tp 0 999999 0", "weather clear"] });
    expect(run.mock.calls.map((c) => c[0])).toEqual(["time set noon", "kill @e[type=nobody]", "tp 0 999999 0", "weather clear"]);
    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text.split("\n")).toEqual([
      "2 of 4 command(s) ok",
      "ok: done: time set noon",
      "failed: No targets matched selector",
      "failed: not_in_world (-32002): no world is loaded",
      "ok: done: weather clear",
    ]);
    const structured = z.object(outputSchema).strict().parse(result.structuredContent);
    expect(structured).toMatchObject({ ok: true, success: false, succeeded: 2, failed: 2 });
    expect((structured.results as { command: string; ok: boolean; success?: boolean | null }[]).map((r) => [r.command, r.ok, r.success])).toEqual([
      ["time set noon", true, true],
      ["kill @e[type=nobody]", true, false],
      ["tp 0 999999 0", false, undefined],
      ["weather clear", true, true],
    ]);
  });

  it("fails once when no command reached the game, and refuses both or neither of command and commands", async () => {
    vi.spyOn(engine, "command").mockResolvedValue({ ok: false, code: -32000, reason: "not_attached", message: "the agent is not attached" });
    const { handler } = tool("engine_command");
    const none = await handler({ commands: ["a", "b", "c"] });
    expect(none.isError).toBe(true);
    expect(none.content[0]?.text).toBe("not_attached (-32000): the agent is not attached (none of the 3 commands ran)");
    expect((await handler({ command: "a", commands: ["b"] })).structuredContent).toMatchObject({ ok: false, reason: "invalid_params" });
    expect((await handler({})).structuredContent).toMatchObject({ ok: false, reason: "invalid_params" });
  });
});
