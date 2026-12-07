import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dataDir } from "../../core/paths.ts";
import { readLevelDat, writeLevelDat, type NbtCompound } from "../../gamefiles/nbt.ts";
import type { IndexedPack } from "../gamelog/logparse.ts";
import type { BdsInstall } from "./install.ts";
import { disposeRun, indexProject, prepareInstance, projectPacks } from "./project.ts";
import { listSessions, refreshSessionPacks, sessionPacks, startSession, stopAllSessions, stopSession } from "./session.ts";

function indexed(relDirs: string[]): IndexedPack[] {
  return relDirs.map((relDir, i) => ({
    pack: { kind: "behavior", dir: `/projects/addon/${relDir}`, relDir, name: `Pack ${i}` },
    files: [],
    identifiers: new Map(),
    texts: new Map(),
  }));
}

describe("session packs", () => {
  it("reports a pack that is the project folder itself as `.`", () => {
    expect(sessionPacks(indexed([""]))).toEqual([{ name: "Pack 0", kind: "behavior", path: "." }]);
  });

  it("keeps a sub-folder pack's project-relative path", () => {
    expect(sessionPacks(indexed(["BP", "packs/RP"])).map((p) => p.path)).toEqual(["BP", "packs/RP"]);
  });

  it("re-indexes plain symlinked packs on reload while leaving copied packs frozen", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sculk-session-reload-"));
    try {
      const bp = join(dir, "BP");
      await mkdir(join(bp, "scripts"), { recursive: true });
      await writeFile(join(bp, "scripts", "main.js"), "console.log('v1');\n");
      const pack = { kind: "behavior" as const, dir: bp, relDir: "BP", uuid: "u", version: "1.0.0" };
      const project = { root: dir, loadable: [pack], skipped: [] };
      const loaded = [{ pack, folder: "0_BP", worldPath: join(dir, "world", "behavior_packs", "0_BP") }];
      const initial = await indexProject(project, loaded);

      await writeFile(join(bp, "scripts", "main.js"), "console.log('v2');\n");
      await writeFile(join(bp, "scripts", "added.js"), "export const x = 1;\n");

      const copySession = {
        projectRoot: dir,
        project,
        packMode: "copy" as const,
        instance: { packs: loaded } as never,
        indexed: initial,
      };
      await refreshSessionPacks(copySession);
      expect(copySession.indexed[0]!.texts.get("scripts/main.js")).toContain("v1");

      const symlinkSession = {
        projectRoot: dir,
        project,
        packMode: "symlink" as const,
        instance: { packs: loaded } as never,
        indexed: initial,
      };
      await refreshSessionPacks(symlinkSession);
      expect(symlinkSession.indexed[0]!.texts.get("scripts/main.js")).toContain("v2");
      expect(symlinkSession.indexed[0]!.files).toContain("scripts/added.js");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

async function makeProjectAndInstall(tmp: string): Promise<{ projectDir: string; bpDir: string; install: BdsInstall }> {
  vi.stubEnv("SCULKWIRE_DATA", join(tmp, "data"));
  const serverDir = join(tmp, "server");
  await mkdir(join(serverDir, "behavior_packs"), { recursive: true });
  await writeFile(join(serverDir, "server.properties"), "server-name=Dedicated Server\nserver-port=19132\n");
  const exe = join(serverDir, "bedrock_server");
  await writeFile(
    exe,
    [
      "#!/bin/sh",
      'echo "[2026-11-07 17:05:35:000 INFO] Version: 1.26.63.1"',
      'echo "[2026-11-07 17:05:35:100 INFO] Server started."',
      "while IFS= read -r cmd; do",
      '  if [ "$cmd" = "stop" ]; then exit 0; fi',
      '  echo "ok:$cmd"',
      "done",
      "",
    ].join("\n"),
  );
  await chmod(exe, 0o755);
  const install: BdsInstall = { channel: "stable", version: "1.26.63.1", dir: serverDir };

  const templateDir = dataDir("bds-templates", install.version);
  await mkdir(join(templateDir, "world"), { recursive: true });
  await writeFile(join(templateDir, "world", "level.dat"), writeLevelDat({ storageVersion: 10, rootName: "", root: new Map() }));
  await writeFile(join(templateDir, "baseline.json"), "[]");

  const projectDir = join(tmp, "project");
  const bpDir = join(projectDir, "BP");
  await mkdir(join(bpDir, "scripts"), { recursive: true });
  await writeFile(
    join(bpDir, "manifest.json"),
    JSON.stringify({
      format_version: 2,
      header: { name: "Test BP", uuid: "aaaaaaaa-0000-4000-8000-000000000001", version: [1, 0, 0], min_engine_version: [1, 21, 0] },
      modules: [{ type: "data", uuid: "aaaaaaaa-0000-4000-8000-000000000002", version: [1, 0, 0] }],
    }),
  );
  await writeFile(join(bpDir, "scripts", "note.txt"), "initial");
  return { projectDir, bpDir, install };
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

describe("prepareInstance defaults and experiments", () => {
  afterEach(async () => {
    await stopAllSessions();
    vi.unstubAllEnvs();
  });

  it("defaults packMode to symlink and still honours explicit packMode copy", async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), "sculk-packmode-")));
    try {
      const { projectDir, bpDir, install } = await makeProjectAndInstall(tmp);
      const project = await projectPacks(projectDir);

      const linked = await prepareInstance(project, { install, experiments: ["gametest", "upcoming_creator_features"] });
      try {
        const bpWorld = linked.instance.packs[0]!.worldPath;
        expect((await lstat(bpWorld)).isSymbolicLink()).toBe(true);
        expect(await realpath(bpWorld)).toBe(bpDir);
        expect(experimentKeys(await readFile(join(linked.instance.worldDir, "level.dat")))).toEqual(["gametest", "upcoming_creator_features"]);
      } finally {
        await disposeRun(linked.instance, false);
      }

      const copied = await prepareInstance(project, { install, packMode: "copy" });
      try {
        const bpWorld = copied.instance.packs[0]!.worldPath;
        expect((await lstat(bpWorld)).isSymbolicLink()).toBe(false);
        await writeFile(join(bpDir, "scripts", "note.txt"), "edited");
        expect(await readFile(join(bpWorld, "scripts", "note.txt"), "utf8")).toBe("initial");
      } finally {
        await disposeRun(copied.instance, false);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

describe("listSessions", () => {
  afterEach(async () => {
    await stopAllSessions();
    vi.unstubAllEnvs();
  });

  it("returns an empty list when no sessions are running", () => {
    expect(listSessions()).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("lists running sessions with live metadata and removes them on stop", async () => {
    const tmp = await realpath(await mkdtemp(join(tmpdir(), "sculk-list-sess-")));
    try {
      const { projectDir, install } = await makeProjectAndInstall(tmp);
      const started = await startSession(projectDir, {
        install,
        debugger: false,
        keep: true,
        experiments: ["upcoming_creator_features"],
      });
      const listed = listSessions();
      expect(listed).toEqual([started]);
      expect(listed[0]).toMatchObject({
        id: started.id,
        state: "running",
        serverVersion: "1.26.63.1",
        projectRoot: projectDir,
        debugger: { attached: false },
      });
      expect(experimentKeys(await readFile(join(started.instanceDir, "worlds", "sculkwire", "level.dat")))).toEqual(["upcoming_creator_features"]);

      const stopped = await stopSession(started.id);
      expect(listSessions()).toEqual([]);
      expect(stopped.instanceDir).toBe(dataDir("bds-instances", started.id));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
