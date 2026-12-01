/**
 * A bridge port (the script debugger's, /connect's) that another process already listens on: who holds it, and the
 * message that says so. The usual owner is a second sculkwire MCP server, run by another agent session; only one may
 * drive the game at a time. Finding the owner reads `/proc` and works on Linux only; elsewhere, or when `/proc` does
 * not tell, the message names no process.
 */
import { readdir, readFile, readlink } from "node:fs/promises";

/** The process listening on a port, as far as `/proc` shows it. */
export interface PortOwner {
  pid: number;
  /** Its command line, arguments joined by spaces. */
  command?: string;
  cwd?: string;
}

/** TCP state `LISTEN` in `/proc/net/tcp`. */
const TCP_LISTEN = "0A";

/** The socket inodes listening on `port` in the text of `/proc/net/tcp` or `/proc/net/tcp6`. */
export function listeningInodes(table: string, port: number): string[] {
  const inodes: string[] = [];
  for (const line of table.split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    const local = fields[1];
    if (!local || fields[3] !== TCP_LISTEN) continue;
    const portHex = local.slice(local.lastIndexOf(":") + 1);
    const inode = fields[9];
    if (Number.parseInt(portHex, 16) === port && inode && inode !== "0") inodes.push(inode);
  }
  return inodes;
}

/** The process listening on `port` on this machine, or undefined when it cannot be told (not Linux, no access). */
export async function portOwner(port: number, proc = "/proc"): Promise<PortOwner | undefined> {
  if (proc === "/proc" && process.platform !== "linux") return undefined;
  const inodes = new Set<string>();
  for (const table of ["tcp", "tcp6"]) {
    const text = await readFile(`${proc}/net/${table}`, "utf8").catch(() => "");
    for (const inode of listeningInodes(text, port)) inodes.add(inode);
  }
  if (!inodes.size) return undefined;
  const pids = (await readdir(proc).catch(() => [] as string[])).filter((name) => /^\d+$/.test(name));
  for (const pid of pids) {
    // Another user's process hides its descriptors: skip it.
    const fds = await readdir(`${proc}/${pid}/fd`).catch(() => [] as string[]);
    for (const fd of fds) {
      const link = await readlink(`${proc}/${pid}/fd/${fd}`).catch(() => "");
      const inode = /^socket:\[(\d+)\]$/.exec(link)?.[1];
      if (inode === undefined || !inodes.has(inode)) continue;
      const owner: PortOwner = { pid: Number(pid) };
      const cmdline = await readFile(`${proc}/${pid}/cmdline`, "utf8").catch(() => "");
      const command = cmdline.split("\0").filter(Boolean).join(" ");
      if (command) owner.command = command;
      const cwd = await readlink(`${proc}/${pid}/cwd`).catch(() => "");
      if (cwd) owner.cwd = cwd;
      return owner;
    }
  }
  return undefined;
}

/** Why `port` cannot be opened, naming its owner when known and what the caller can do about it. */
export function portInUseMessage(port: number, channel: string, owner: PortOwner | undefined, self = process.pid): string {
  const head = `port ${port} (${channel}) is already in use`;
  if (owner?.pid === self) {
    return `${head} by this sculkwire process itself (a launch that was not stopped, or another server in it): run game_stop, then launch again`;
  }
  const who = owner
    ? `by pid ${owner.pid}${owner.command ? ` (${owner.command}${owner.cwd ? `, in ${owner.cwd}` : ""})` : owner.cwd ? ` (in ${owner.cwd})` : ""}`
    : "by another process";
  return (
    `${head} ${who}. Most likely another sculkwire MCP server, run by another agent session, is driving the game; only ` +
    "one may drive it at a time. Let that session finish (game_stop there) or close that process, then launch again"
  );
}

/** Open a listener with `open`; a port already in use fails with `portInUseMessage` instead of a bare EADDRINUSE. */
export async function listenExplained<T>(port: number, channel: string, open: () => Promise<T>): Promise<T> {
  try {
    return await open();
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== "EADDRINUSE") throw err;
    const owner = await portOwner(port).catch(() => undefined);
    throw new Error(portInUseMessage(port, channel, owner), { cause: err });
  }
}
