/** BDS MCP tools and CLI flags: experiments, GameTest options, kept instanceDir, and bds_session_list. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { cacheDir, dataDir } from "../../core/paths.ts";
import { readLevelDat, writeLevelDat, type NbtCompound } from "../../gamefiles/nbt.ts";
import { commands } from "./cli.ts";
import { INSTALL_MARKER, LOGS_DIR, TEST_CONFIG } from "./files.ts";
import { register } from "./mcp.ts";
import { stopAllSessions } from "./session.ts";

type ToolResult = { content: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };
type ToolHandler = (args: Record<string, unknown>) => Promise<ToolResult>;
type ToolEntry = { handler: ToolHandler; inputSchema: z.ZodRawShape; outputSchema: z.ZodRawShape };

function registeredTools(): Map<string, ToolEntry> {
  const tools = new Map<string, ToolEntry>();
  const server = {
    registerTool: (id: string, config: { inputSchema?: z.ZodRawShape; outputSchema?: z.ZodRawShape }, handler: ToolHandler) => {
      tools.set(id, { handler, inputSchema: config.inputSchema ?? {}, outputSchema: config.outputSchema ?? {} });
    },
  };
  register(server as unknown as McpServer);
  return tools;
}

function experimentKeys(levelDat: Uint8Array): string[] {
  const level = readLevelDat(levelDat);
  const exp = level.root.get("experiments")?.value as NbtCompound | undefined;
  if (!exp) return [];
  return [...exp.entries()]
    .filter(([k, v]) => k !== "experiments_ever_used" && k !== "saved_with_toggled_experiments" && v.value === 1)
    .map(([k]) => k)
    .sort();
}

async function setupFakeBdsEnv(tmp: string): Promise<{ projectDir: string }> {
  vi.stubEnv("SCULKWIRE_CACHE", join(tmp, "cache"));
  vi.stubEnv("SCULKWIRE_DATA", join(tmp, "data"));
  vi.stubEnv("SCULKWIRE_ACCEPT_EULA", "1");

  const version = "1.26.63.1";
  const installDir = cacheDir("bds", version);
  await mkdir(join(installDir, "behavior_packs"), { recursive: true });
  await writeFile(join(installDir, "server.properties"), "server-name=Dedicated Server\nserver-port=19132\n");
  await writeFile(
    join(installDir, INSTALL_MARKER),
    JSON.stringify({ channel: "stable", version, url: "https://example.invalid/bds.zip", installedAt: new Date().toISOString() }),
  );
  const exe = join(installDir, "bedrock_server");
  // Behaves like BDS for load-check, automation GameTest (when test_config.json exists), and interactive sessions.
  await writeFile(
    exe,
    [
      "#!/bin/sh",
      'echo "[2026-11-07 17:05:35:000 INFO] Version: 1.26.63.1"',
      'echo "[2026-11-07 17:05:35:050 INFO] Pack Stack - [00] Test BP (id: bbbbbbbb-0000-4000-8000-000000000001, version: 1.0.0) @ worlds/sculkwire/behavior_packs/0_BP"',
      'echo "[2026-11-07 17:05:35:100 INFO] Server started."',
      `if [ -f "${TEST_CONFIG}" ]; then`,
      `  mkdir -p "${LOGS_DIR}"`,
      `  cat > "${LOGS_DIR}/test-results-gametest.json" <<'EOF'`,
      '{"passed":1,"failed":0,"totalRun":1,"total":1,"endTime":"2026-11-07T10:06:56.363Z","runTimedOut":false,"missingTags":[],"results":[{"name":"t:ok","iteration":1,"startTime":"2026-11-07T10:06:56.317Z","endTime":"2026-11-07T10:06:56.367Z","result":"passed","error":""}]}',
      "EOF",
      "  exit 0",
      "fi",
      "while IFS= read -r cmd; do",
      '  if [ "$cmd" = "stop" ]; then exit 0; fi',
      '  echo "ok:$cmd"',
      "done",
      "",
    ].join("\n"),
  );
  await chmod(exe, 0o755);

  const templateDir = dataDir("bds-templates", version);
  await mkdir(join(templateDir, "world"), { recursive: true });
  await writeFile(join(templateDir, "world", "level.dat"), writeLevelDat({ storageVersion: 10, rootName: "", root: new Map() }));
  await writeFile(join(templateDir, "baseline.json"), "[]");

  const projectDir = join(tmp, "project");
  const bpDir = join(projectDir, "BP");
  await mkdir(bpDir, { recursive: true });
  await writeFile(
    join(bpDir, "manifest.json"),
    JSON.stringify({
      format_version: 2,
      header: { name: "Test BP", uuid: "bbbbbbbb-0000-4000-8000-000000000001", version: [1, 0, 0], min_engine_version: [1, 21, 0] },
      modules: [{ type: "data", uuid: "bbbbbbbb-0000-4000-8000-000000000002", version: [1, 0, 0] }],
    }),
  );
  return { projectDir };
}

afterEach(async () => {
  await stopAllSessions();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("BDS MCP tool schemas and bds_session_list", () => {
  it("exposes the expected input/output schemas and lists empty sessions cleanly", async () => {
    const tools = registeredTools();
    expect(z.object(tools.get("bds_check")!.inputSchema).parse({ path: "p", experiments: ["gametest", "upcoming_creator_features"], keep: true })).toBeDefined();
    expect(
      z
        .object(tools.get("gametest_run")!.inputSchema)
        .parse({ path: "p", experiments: ["gametest"], repeatCount: 3, timeoutTicks: 600, keep: true }),
    ).toBeDefined();
    expect(() => z.object(tools.get("gametest_run")!.inputSchema).parse({ path: "p", repeatCount: 0 })).toThrow();
    expect(() => z.object(tools.get("gametest_run")!.inputSchema).parse({ path: "p", timeoutTicks: 0 })).toThrow();
    expect(z.object(tools.get("bds_session_start")!.inputSchema).parse({ path: "p", experiments: ["gametest"], keep: true })).toBeDefined();
    expect(tools.get("gametest_run")!.outputSchema).toHaveProperty("instanceDir");
    expect(tools.get("bds_session_stop")!.outputSchema).toHaveProperty("instanceDir");

    const listTool = tools.get("bds_session_list")!;
    const res = await listTool.handler({});
    expect(res.isError).toBeUndefined();
    expect(res.content[0]?.text).toBe("no active BDS sessions");
    expect(z.object(listTool.outputSchema).strict().parse(res.structuredContent)).toEqual({ sessions: [] });
  });

  // Goes through resolveBds, which refuses macOS (no BDS build), and the fake server is a POSIX shell script:
  // Linux only.
  it.skipIf(process.platform !== "linux")("passes experiments, repeatCount, timeoutTicks, keep and returns instanceDir across MCP tools", async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), "sculk-bds-mcp-")));
    try {
      const { projectDir } = await setupFakeBdsEnv(tmp);
      const tools = registeredTools();

      // bds_check: experiments + keep + default symlink packMode
      const checkTool = tools.get("bds_check")!;
      const checkRes = await checkTool.handler({
        path: projectDir,
        settleMs: 0,
        experiments: ["gametest", "upcoming_creator_features"],
        keep: true,
      });
      expect(checkRes.isError).toBeUndefined();
      const checkOut = z.object(checkTool.outputSchema).strict().parse(checkRes.structuredContent) as {
        status: string;
        instanceDir?: string;
      };
      expect(checkOut.status).toBe("started");
      expect(checkOut.instanceDir).toBeDefined();
      expect(experimentKeys(await readFile(join(checkOut.instanceDir!, "worlds", "sculkwire", "level.dat")))).toEqual([
        "gametest",
        "upcoming_creator_features",
      ]);
      expect((await lstat(join(checkOut.instanceDir!, "worlds", "sculkwire", "behavior_packs", "0_BP"))).isSymbolicLink()).toBe(true);

      // gametest_run: repeatCount + timeoutTicks + experiments + keep + instanceDir in outputSchema
      const gtTool = tools.get("gametest_run")!;
      const gtRes = await gtTool.handler({
        path: projectDir,
        tags: ["suite:smoke"],
        repeatCount: 2,
        timeoutTicks: 400,
        experiments: ["data_driven_biomes"],
        keep: true,
      });
      expect(gtRes.isError).toBeUndefined();
      const gtOut = z.object(gtTool.outputSchema).strict().parse(gtRes.structuredContent) as {
        passed: number;
        instanceDir?: string;
      };
      expect(gtOut.passed).toBe(1);
      expect(gtOut.instanceDir).toBeDefined();
      const testConfig = JSON.parse(await readFile(join(gtOut.instanceDir!, TEST_CONFIG), "utf8")) as Record<string, unknown>;
      expect(testConfig).toMatchObject({
        automation_gametest_tags: ["suite:smoke"],
        automation_repeat_count: 2,
        timeout_ticks: 400,
      });
      expect(experimentKeys(await readFile(join(gtOut.instanceDir!, "worlds", "sculkwire", "level.dat")))).toEqual(["data_driven_biomes"]);

      // bds_session_start -> bds_session_list -> bds_session_stop (returning instanceDir)
      const startTool = tools.get("bds_session_start")!;
      const listTool = tools.get("bds_session_list")!;
      const stopTool = tools.get("bds_session_stop")!;

      const startRes = await startTool.handler({
        path: projectDir,
        debugger: false,
        experiments: ["upcoming_creator_features"],
        keep: true,
      });
      expect(startRes.isError).toBeUndefined();
      const started = z.object(startTool.outputSchema).strict().parse(startRes.structuredContent) as { id: string };

      const listRes = await listTool.handler({});
      expect(listRes.isError).toBeUndefined();
      const listed = z.object(listTool.outputSchema).strict().parse(listRes.structuredContent) as { sessions: unknown[] };
      expect(listed.sessions).toEqual([started]);
      expect(listRes.content[0]?.text).toContain(started.id);
      expect(listRes.content[0]?.text).toContain("1 session(s)");

      const stopRes = await stopTool.handler({ id: started.id });
      expect(stopRes.isError).toBeUndefined();
      const stopped = z.object(stopTool.outputSchema).strict().parse(stopRes.structuredContent) as { instanceDir?: string };
      expect(stopped.instanceDir).toBe(dataDir("bds-instances", started.id));
      expect(stopRes.content[0]?.text).toContain(`kept ${stopped.instanceDir}`);
      expect(experimentKeys(await readFile(join(stopped.instanceDir!, "worlds", "sculkwire", "level.dat")))).toEqual(["upcoming_creator_features"]);

      const afterStop = await listTool.handler({});
      expect(z.object(listTool.outputSchema).strict().parse(afterStop.structuredContent)).toEqual({ sessions: [] });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("BDS CLI --experiment flag", () => {
  const cmd = (name: string) => commands.find((c) => c.name === name)!;

  it("documents repeatable --experiment <name> in usage for bds check, gametest, and run", async () => {
    for (const name of ["bds check", "bds gametest", "bds run"]) {
      let stdout = "";
      const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
        stdout += String(chunk);
        return true;
      });
      const code = await cmd(name).run(["--help"]);
      spy.mockRestore();
      expect(code, name).toBe(0);
      expect(stdout, name).toContain("[--experiment <name>]...");
    }
  });

  it.skipIf(process.platform !== "linux")("applies repeatable --experiment flags in bds check and bds gametest", async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), "sculk-bds-cli-")));
    try {
      const { projectDir } = await setupFakeBdsEnv(tmp);
      let out = "";
      vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
        out += String(chunk);
        return true;
      });
      vi.spyOn(process.stderr, "write").mockImplementation(() => true);

      const checkCode = await cmd("bds check").run([
        projectDir,
        "--settle",
        "0",
        "--experiment",
        "gametest",
        "--experiment",
        "upcoming_creator_features",
        "--keep",
        "--json",
      ]);
      expect(checkCode).toBe(0);
      const checkJson = JSON.parse(out) as { instanceDir?: string };
      expect(checkJson.instanceDir).toBeDefined();
      expect(experimentKeys(await readFile(join(checkJson.instanceDir!, "worlds", "sculkwire", "level.dat")))).toEqual([
        "gametest",
        "upcoming_creator_features",
      ]);

      out = "";
      const gtCode = await cmd("bds gametest").run([
        projectDir,
        "--experiment",
        "data_driven_biomes",
        "--experiment",
        "gametest",
        "--keep",
        "--json",
      ]);
      expect(gtCode).toBe(0);
      const gtJson = JSON.parse(out) as { instanceDir?: string; passed: number };
      expect(gtJson.passed).toBe(1);
      expect(gtJson.instanceDir).toBeDefined();
      expect(experimentKeys(await readFile(join(gtJson.instanceDir!, "worlds", "sculkwire", "level.dat")))).toEqual([
        "data_driven_biomes",
        "gametest",
      ]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
