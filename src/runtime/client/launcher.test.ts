import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { frame, png } from "../../testing/screenshots.ts";
import { defaultMode, gamescopeArgv, gamescopeBackend, gamescopeBlocker, launchArgv, muteByDefault, parseGamescopeLog, waitForFile, windowsMode, worldUri } from "./launcher.ts";

describe("mute default", () => {
  it("mutes only a game that runs in the background, unless mute says otherwise", () => {
    expect(muteByDefault(undefined, "headless")).toBe(true);
    expect(muteByDefault(undefined, "window")).toBe(false);
    expect(muteByDefault(undefined, "desktop")).toBe(false);
    expect(muteByDefault(false, "headless")).toBe(false);
    expect(muteByDefault(true, "desktop")).toBe(true);
  });
});

describe("launch arguments", () => {
  it("puts the encoded deeplink where the command says {uri}", () => {
    expect(launchArgv(["mcbe-gdk-linux", "launch", "{uri}"], worldUri("sculkwire-a b", false))).toEqual([
      "mcbe-gdk-linux",
      "launch",
      "minecraft://connect?localLevelId=sculkwire-a%20b",
    ]);
  });

  it("appends the deeplink when the command has no {uri}, uses the preview scheme, and drops {uri} without a world", () => {
    expect(launchArgv(["launcher", "--play"], worldUri("w", true))).toEqual(["launcher", "--play", "minecraft-preview://connect?localLevelId=w"]);
    expect(launchArgv(["cmd", "/c", "start", '""', "{uri}"], undefined)).toEqual(["cmd", "/c", "start", '""']);
  });

  it("drops an {args} part, which older launch commands still carry", () => {
    expect(launchArgv(["launcher", "{args}", "{uri}"], worldUri("w", false))).toEqual(["launcher", "minecraft://connect?localLevelId=w"]);
  });

  it("reads gamescope's displays from its log", () => {
    const log = "x\n[gamescope] [Info]  wlserver: Running compositor on wayland display 'gamescope-1'\n[gamescope] [Info]  wlserver: [xwayland/server.c:108] Starting Xwayland on :3\n";
    expect(parseGamescopeLog(log)).toEqual({ gamescopeDisplay: "gamescope-1", xDisplay: ":3" });
  });
});

describe("launch modes", () => {
  const install = { kind: "windows", label: "Windows", appData: "", sharedComMojang: "", userComMojang: "", logsDir: "", wine: false, preview: false } as const;

  it("defaults to the game's own window on Windows, and runs it instead of headless", async () => {
    expect(await defaultMode(install, "win32")).toBe("window");
    expect(windowsMode("window")).toEqual({ mode: "window" });
    expect(windowsMode("desktop")).toEqual({ mode: "desktop" });
    expect(windowsMode("headless")).toEqual({ mode: "window", note: expect.stringMatching(/headless mode needs Linux \(gamescope\)/) });
  });

  it("needs Linux for gamescope and falls back to desktop elsewhere", async () => {
    expect(await gamescopeBlocker(install, "darwin")).toMatch(/needs Linux/);
    expect(await defaultMode(install, "darwin")).toBe("desktop");
  });

  it("shows the gamescope window on the user's Wayland or X11 desktop, and none in headless mode", () => {
    expect(gamescopeBackend("window", { WAYLAND_DISPLAY: "wayland-1" })).toBe("wayland");
    expect(gamescopeBackend("window", { DISPLAY: ":0" })).toBe("sdl");
    expect(gamescopeBackend("headless", { WAYLAND_DISPLAY: "wayland-1" })).toBe("headless");
  });

  it("runs the game inside gamescope at the requested size, its window forced to the nested display", () => {
    expect(gamescopeArgv("wayland", 1920, 1080, 60, ["mcbe-gdk-linux", "launch"])).toEqual([
      "gamescope",
      ...["--backend", "wayland"],
      ...["-W", "1920", "-H", "1080", "-w", "1920", "-h", "1080"],
      ...["-r", "60"],
      "--force-windows-fullscreen",
      "--",
      "mcbe-gdk-linux",
      "launch",
    ]);
  });
});

describe("waitForFile", () => {
  it("returns as soon as a PNG has its IEND trailer, and waits for a partial PNG to finish", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sculkwire-waitfile-"));
    try {
      const complete = png(frame(4, 3, 49));
      const file = join(dir, "shot.png");
      await writeFile(file, complete);
      const t0 = Date.now();
      expect(await waitForFile(file, "test")).toEqual({ path: file, bytes: complete.length });
      expect(Date.now() - t0).toBeLessThan(150);

      // A partial PNG written in chunks resolves once the IEND chunk arrives.
      const chunked = join(dir, "chunked.png");
      await writeFile(chunked, complete.subarray(0, complete.length - 12));
      setTimeout(() => void writeFile(chunked, complete), 30);
      expect(await waitForFile(chunked, "test")).toEqual({ path: chunked, bytes: complete.length });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
