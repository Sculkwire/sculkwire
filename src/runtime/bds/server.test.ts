import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BdsServer, findStdbuf, LineSplitter, serverCommand } from "./server.ts";

describe("findStdbuf", () => {
  // findStdbuf runs on Linux only (Windows starts bedrock_server.exe without it) and always looks with Linux rules: a
  // `:`-separated PATH and the execute bit. A Windows host has neither (`C:\…` splits at the drive colon), as in which.test.ts.
  it.skipIf(process.platform === "win32")("takes an executable stdbuf on PATH first", () => {
    const dir = mkdtempSync(join(tmpdir(), "sculkwire-stdbuf-"));
    try {
      writeFileSync(join(dir, "stdbuf"), "");
      chmodSync(join(dir, "stdbuf"), 0o755);
      const seen: string[] = [];
      const exists = (path: string): boolean => (seen.push(path), true);
      expect(findStdbuf({ PATH: `/nonexistent:${dir}` }, exists)).toBe(join(dir, "stdbuf"));
      expect(seen).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to /usr/bin/stdbuf when that file exists, else none", () => {
    const seen: string[] = [];
    const exists = (path: string): boolean => (seen.push(path), true);
    expect(findStdbuf({ PATH: "" }, exists)).toBe("/usr/bin/stdbuf");
    expect(seen).toEqual(["/usr/bin/stdbuf"]);
    expect(findStdbuf({}, () => false)).toBeUndefined();
  });
});

describe("serverCommand", () => {
  it("line-buffers ./bedrock_server through stdbuf on Linux", () => {
    expect(serverCommand("/data/i1", "linux", "/usr/bin/stdbuf")).toEqual({
      command: "/usr/bin/stdbuf",
      args: ["-oL", "-eL", "./bedrock_server"],
      env: { LD_LIBRARY_PATH: "." },
    });
    expect(serverCommand("/data/i1", "linux")).toEqual({ command: "./bedrock_server", args: [], env: { LD_LIBRARY_PATH: "." } });
  });

  it("runs bedrock_server.exe by absolute path on Windows, without stdbuf or LD_LIBRARY_PATH", () => {
    expect(serverCommand("C:\\Users\\me\\AppData\\Local\\sculkwire\\bds-instances\\slot-0", "win32", "/usr/bin/stdbuf")).toEqual({
      command: "C:\\Users\\me\\AppData\\Local\\sculkwire\\bds-instances\\slot-0\\bedrock_server.exe",
      args: [],
      env: {},
    });
  });
});

describe("LineSplitter", () => {
  it("joins lines split across chunks, at CRLF and inside UTF-8 characters", () => {
    const bytes = Buffer.from("[INFO] Starting Server\r\n[INFO] Version: 1.26.63.1\r\n[INFO] Level Name: Café\r\n[INFO] Server started.\r\npartial");
    // Chunk sizes from 1 byte up: chunks end inside lines, between `\r` and `\n`, and inside the two-byte `é`.
    for (let size = 1; size <= 8; size++) {
      const s = new LineSplitter();
      const lines: string[] = [];
      for (let i = 0; i < bytes.length; i += size) lines.push(...s.push(bytes.subarray(i, i + size)));
      expect(lines).toEqual(["[INFO] Starting Server", "[INFO] Version: 1.26.63.1", "[INFO] Level Name: Café", "[INFO] Server started."]);
      expect(s.end()).toEqual(["partial"]);
      expect(s.end()).toEqual([]);
    }
  });

  it("ends a line on LF too and drops a trailing CR at the end of the stream", () => {
    const s = new LineSplitter();
    expect(s.push(Buffer.from("a\nb\r"))).toEqual(["a"]);
    expect(s.end()).toEqual(["b"]);
  });
});

describe("BdsServer lifecycle", () => {
  function fakeServerDir(script: string): string {
    const dir = mkdtempSync(join(tmpdir(), "sculkwire-bds-srv-"));
    const exe = join(dir, "bedrock_server");
    writeFileSync(exe, `#!/bin/sh\n${script}\n`);
    chmodSync(exe, 0o755);
    return dir;
  }

  it.skipIf(process.platform === "win32")("flushes trailing output and console.log before exited resolves", async () => {
    const dir = fakeServerDir('printf "Server started.\\nfinal-no-newline"');
    try {
      const srv = new BdsServer(dir);
      const code = await srv.exited;
      expect(code).toBe(0);
      expect(srv.text()).toEqual(["Server started.", "final-no-newline"]);
      expect(readFileSync(join(dir, "console.log"), "utf8")).toBe("Server started.\nfinal-no-newline");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("emits exit(null) and settles cleanly when bedrock_server fails to spawn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sculkwire-bds-missing-"));
    try {
      const srv = new BdsServer(dir);
      const exitedEvent = new Promise<number | null>((r) => srv.once("exit", r));
      const code = await srv.exited;
      // On Linux with stdbuf, stdbuf spawns and exits non-zero (127); without stdbuf or on Windows, spawn emits ENOENT (null).
      expect(await exitedEvent).toBe(code);
      expect(srv.state).toBe("exited");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("serializes concurrent command() calls and settles quiet() immediately on exit", async () => {
    // Both lines of a command go out together: the quiet window decides when a command is done, and a slow runner
    // must not be able to expire it between begin and end.
    const dir = fakeServerDir(
      [
        'echo "Server started."',
        "while IFS= read -r cmd; do",
        '  if [ "$cmd" = "stop" ]; then exit 0; fi',
        '  echo "begin:$cmd"',
        '  echo "end:$cmd"',
        "done",
      ].join("\n"),
    );
    try {
      const srv = new BdsServer(dir);
      await srv.started(5000);
      const [first, second] = await Promise.all([
        srv.command("one", { quietMs: 120, maxMs: 2000 }),
        srv.command("two", { quietMs: 120, maxMs: 2000 }),
      ]);
      expect(first.map((l) => l.text)).toEqual(["begin:one", "end:one"]);
      expect(second.map((l) => l.text)).toEqual(["begin:two", "end:two"]);
      const t0 = Date.now();
      const q = srv.quiet(srv.lines.length, { quietMs: 5000, maxMs: 5000 });
      await srv.stop(2000);
      await q;
      expect(Date.now() - t0).toBeLessThan(1500);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
