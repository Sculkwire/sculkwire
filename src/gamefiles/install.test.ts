import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { activeUserDir, findInstalls, splitCommand } from "./install.ts";

describe("splitCommand", () => {
  it("splits a launch command line with quotes", () => {
    expect(splitCommand(`flatpak run "com.example.Mc Launcher" --play {uri} ''`)).toEqual(["flatpak", "run", "com.example.Mc Launcher", "--play", "{uri}", ""]);
  });
});

describe("activeUserDir", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  /** A `Users` folder; each profile gets the given `minecraftpe` files, each with its own age in days. */
  async function users(profiles: Record<string, Record<string, number>>): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "sw-users-"));
    dirs.push(root);
    // One base time for every file, so equal ages are equal times (a tie).
    const now = Date.now();
    for (const [name, files] of Object.entries(profiles)) {
      const pe = join(root, name, "games", "com.mojang", "minecraftpe");
      await mkdir(pe, { recursive: true });
      for (const [file, days] of Object.entries(files)) {
        await writeFile(join(pe, file), "");
        const at = new Date(now - days * 86_400_000);
        await utimes(join(pe, file), at, at);
      }
    }
    return root;
  }
  const mojang = (root: string, name: string) => join(root, name, "games", "com.mojang");

  it("picks the shared folder when the game last started signed out, whatever options.txt says", async () => {
    // sculkwire's own options.txt write made the account's file the newest, but the game started in Shared.
    const root = await users({ "1234": { "options.txt": 0, "telemetry_info.json": 5 }, Shared: { "options.txt": 1, "telemetry_info.json": 1 } });
    expect(await activeUserDir(root)).toBe(mojang(root, "Shared"));
  });

  it("picks the account the game last started in", async () => {
    const root = await users({ "1234": { "telemetry_info.json": 0 }, "5678": { "telemetry_info.json": 3 }, Shared: { "NonAssertErrorLog.txt": 4 } });
    expect(await activeUserDir(root)).toBe(mojang(root, "1234"));
  });

  it("keeps the account on a tie with the shared folder, so a signed-in player never loses their worlds to it", async () => {
    const root = await users({ "1234": { "telemetry_info.json": 1 }, Shared: { "telemetry_info.json": 1 } });
    expect(await activeUserDir(root)).toBe(mojang(root, "1234"));
  });

  it("falls back to the account whose options.txt changed last when no start left a trace", async () => {
    const root = await users({ "1234": { "options.txt": 2 }, "5678": { "options.txt": 1 }, Shared: { "options.txt": 0 } });
    expect(await activeUserDir(root)).toBe(mojang(root, "5678"));
  });

  it.skipIf(process.platform === "win32")("does not exclude sibling Wine prefixes sharing the mcbe-gdk-linux name prefix", async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), "sw-install-")));
    dirs.push(home);
    const siblingAppData = join(
      home,
      ".local",
      "share",
      "mcbe-gdk-linux-extra",
      "compatdata",
      "pfx",
      "drive_c",
      "users",
      "steamuser",
      "AppData",
      "Roaming",
      "Minecraft Bedrock",
    );
    await mkdir(join(siblingAppData, "Users"), { recursive: true });
    const saved = {
      HOME: process.env.HOME,
      SCULKWIRE_MINECRAFT_DIR: process.env.SCULKWIRE_MINECRAFT_DIR,
      SCULKWIRE_GDK_ROOT: process.env.SCULKWIRE_GDK_ROOT,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    };
    try {
      process.env.HOME = home;
      delete process.env.SCULKWIRE_MINECRAFT_DIR;
      delete process.env.SCULKWIRE_GDK_ROOT;
      delete process.env.XDG_DATA_HOME;
      const installs = await findInstalls();
      expect(installs.map((i) => i.appData)).toContain(siblingAppData);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
