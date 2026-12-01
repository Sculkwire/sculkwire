/** A bridge port someone else listens on: who holds it, and a message that says what to do. */
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listenExplained, listeningInodes, portInUseMessage, portOwner } from "./portowner.ts";

const TCP_HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
// 127.0.0.1:19151 listening (inode 4242), a connection on the same port (not listening), and 0.0.0.0:19150 listening.
const TCP = [
  TCP_HEADER,
  "   0: 0100007F:4ACF 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 4242 1 0000000000000000 100 0 0 10 0",
  "   1: 0100007F:4ACF 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 5151 1 0000000000000000 20 4 30 10 -1",
  "   2: 00000000:4ACE 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 7777 1 0000000000000000 100 0 0 10 0",
].join("\n");

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0)) await undo();
});

describe("listeningInodes", () => {
  it("finds the listening sockets of one port only", () => {
    expect(listeningInodes(TCP, 19151)).toEqual(["4242"]);
    expect(listeningInodes(TCP, 19150)).toEqual(["7777"]);
    expect(listeningInodes(TCP, 19160)).toEqual([]);
    expect(listeningInodes("", 19151)).toEqual([]);
  });
});

describe("portOwner", () => {
  // The owner lookup reads Linux /proc; Windows symlinks read back with backslashes and are never looked up there.
  it.skipIf(process.platform === "win32")("names the process whose descriptor is the listening socket, with its command line and folder", async () => {
    const proc = await mkdtemp(join(tmpdir(), "sculkwire-proc-"));
    cleanup.push(() => rm(proc, { recursive: true, force: true }));
    await mkdir(join(proc, "net"));
    await writeFile(join(proc, "net", "tcp"), TCP);
    await writeFile(join(proc, "net", "tcp6"), TCP_HEADER);
    for (const [pid, inode] of [["100", "9999"], ["4321", "4242"]] as const) {
      await mkdir(join(proc, pid, "fd"), { recursive: true });
      await symlink(`socket:[${inode}]`, join(proc, pid, "fd", "3"));
    }
    await writeFile(join(proc, "4321", "cmdline"), "node\0/opt/sculkwire/src/cli.ts\0mcp\0");
    await symlink("/srv/addons/example", join(proc, "4321", "cwd"));
    expect(await portOwner(19151, proc)).toEqual({ pid: 4321, command: "node /opt/sculkwire/src/cli.ts mcp", cwd: "/srv/addons/example" });
    expect(await portOwner(19160, proc)).toBeUndefined();
  });
});

describe("portInUseMessage", () => {
  it("names the port, its owner and that only one session may drive the game", () => {
    const text = portInUseMessage(19151, "the script debugger listener", { pid: 4321, command: "node cli.ts mcp", cwd: "/srv/addons/example" }, 1);
    expect(text).toContain("port 19151 (the script debugger listener) is already in use by pid 4321 (node cli.ts mcp, in /srv/addons/example)");
    expect(text).toMatch(/another sculkwire MCP server, run by another agent session/);
    expect(text).toMatch(/only one may drive it at a time/);
    expect(portInUseMessage(19150, "the /connect listener", undefined, 1)).toContain("in use by another process");
    expect(portInUseMessage(19150, "the /connect listener", { pid: 7 }, 7)).toMatch(/by this sculkwire process.*game_stop/);
  });
});

describe("listenExplained", () => {
  it("turns EADDRINUSE into the message, and passes other errors through", async () => {
    const taken: Server = createServer();
    const up = Promise.withResolvers<void>();
    taken.listen(0, "127.0.0.1", () => up.resolve());
    await up.promise;
    cleanup.push(() => {
      const closed = Promise.withResolvers<void>();
      taken.close(() => closed.resolve());
      return closed.promise;
    });
    const port = (taken.address() as AddressInfo).port;
    const second = () => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      const server = createServer();
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => server.close(() => resolve()));
      return promise;
    };
    await expect(listenExplained(port, "the /connect listener", second)).rejects.toThrow(`port ${port} (the /connect listener) is already in use`);
    await expect(listenExplained(port, "x", () => Promise.reject(new Error("other")))).rejects.toThrow("other");
  });
});
