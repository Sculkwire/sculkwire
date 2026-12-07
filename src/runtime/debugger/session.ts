/**
 * Minecraft Script Debugger client (protocol of Mojang/minecraft-debugger, MIT). Two ways to attach:
 * - `connectTo(host, port)`: BDS `script debugger listen <port>` (needs `allow-inbound-script-debugging=true`).
 * - `listen(port)`: we accept; the game dials in with `/script debugger connect <host> <port>`.
 * The session negotiates the protocol version, resumes the game whenever it reports a stop, and surfaces prints
 * (with `file:line`) and profiler captures as events.
 */
import { EventEmitter } from "node:events";
import { createConnection, createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { encodeFrame, FrameDecoder } from "./framing.ts";
import { errorMessage } from "../../core/errors.ts";
import { parseLocations } from "../gamelog/frames.ts";
import type { PrintEvent } from "./print.ts";
import { MAX_PROTOCOL_VERSION, PRINT_LEVELS, PROTOCOL, type PluginDetails, type ProfilerCaptureMessage, type ProtocolEventMessage } from "./protocol.ts";
import { decodeCapture, type CpuProfile } from "./profile.ts";

export interface ProtocolInfo {
  /** Version the game announced. */
  gameVersion: number;
  /** Version we answered with (min of both). */
  version: number;
  plugins: PluginDetails[];
  targetModuleUuid?: string;
}

export interface ProfilerCapture {
  basePath: string;
  profile: CpuProfile;
}

/** Event map: `print`, `profilerCapture`, `close`, `error`. */
export class DebuggerSession extends EventEmitter {
  #socket: Socket;
  #decoder = new FrameDecoder();
  #seq = 0;
  #ready: PromiseWithResolvers<ProtocolInfo> = Promise.withResolvers<ProtocolInfo>();
  #closed = false;
  info?: ProtocolInfo;

  constructor(socket: Socket) {
    super();
    this.#socket = socket;
    // Avoid unhandled rejection when nobody awaits `ready` before the socket dies.
    this.#ready.promise.catch(() => {});
    socket.on("data", (chunk: Buffer) => {
      let messages: unknown[];
      try {
        messages = this.#decoder.push(chunk);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        this.#ready.reject(error);
        if (this.listenerCount("error") > 0) this.emit("error", error);
        socket.destroy();
        return;
      }
      for (const m of messages) this.#receive(m);
    });
    socket.on("error", (err) => {
      if (this.listenerCount("error") > 0) this.emit("error", err);
    });
    socket.on("close", () => {
      this.#closed = true;
      this.#ready.reject(new Error("debugger connection closed before the protocol handshake"));
      this.emit("close");
    });
  }

  /** Resolves after the protocol handshake. */
  get ready(): Promise<ProtocolInfo> {
    return this.#ready.promise;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get protocolVersion(): number {
    return this.info?.version ?? 0;
  }

  send(message: Record<string, unknown>): void {
    if (!this.#closed) this.#socket.write(encodeFrame(message));
  }

  /** Protocol 5-7 nest a request's fields under `nestedKey`; older and newer (Cereal) versions send them flat. */
  #sendVersioned(type: string, fields: Record<string, unknown>, nestedKey: string): void {
    const v = this.protocolVersion;
    const nested = v >= PROTOCOL.SupportProfilerCaptures && v < PROTOCOL.SupportCerealSerialization;
    this.send(nested ? { type, [nestedKey]: fields } : { type, ...fields });
  }

  #receive(envelope: unknown): void {
    if (!envelope || typeof envelope !== "object" || !("type" in envelope) || envelope.type !== "event") return;
    if (!("event" in envelope) || !envelope.event || typeof envelope.event !== "object") return;
    const event = envelope.event as { type?: unknown } & Record<string, unknown>;
    switch (event.type) {
      case "ProtocolEvent":
        this.#handshake(event as unknown as ProtocolEventMessage);
        break;
      case "PrintEvent": {
        const message = String(event.message ?? "").replace(/[\r\n]+$/, "");
        const level = PRINT_LEVELS[Number(event.logLevel)] ?? "log";
        const print: PrintEvent = { seq: ++this.#seq, time: Date.now(), level, message };
        const [location] = parseLocations(message);
        if (location) print.location = location;
        this.emit("print", print);
        break;
      }
      case "ProfilerCapture": {
        const msg = event as unknown as ProfilerCaptureMessage;
        try {
          this.emit("profilerCapture", { basePath: msg.capture_base_path, profile: decodeCapture(msg.capture_data) } satisfies ProfilerCapture);
        } catch (err) {
          if (this.listenerCount("error") > 0) this.emit("error", err);
        }
        break;
      }
      case "StoppedEvent":
        // We are not an interactive debugger: never leave the game paused.
        this.send({ type: "resume" });
        break;
      default:
        break;
    }
  }

  #handshake(event: ProtocolEventMessage): void {
    const gameVersion = Number(event.version) || 1;
    const version = Math.min(gameVersion, MAX_PROTOCOL_VERSION);
    const plugins = Array.isArray(event.plugins) ? event.plugins : [];
    const target = version >= PROTOCOL.SupportTargetSelection ? plugins[0]?.module_uuid : undefined;
    const info: ProtocolInfo = { gameVersion, version, plugins };
    if (target) info.targetModuleUuid = target;
    this.info = info;
    const reply: Record<string, unknown> = { type: "protocol", version };
    if (target) reply.target_module_uuid = target;
    this.send(reply);
    // Like the VS Code extension's configurationDone: the game holds script execution after an attach (at
    // auto-attach, until this arrives). Without a script target BDS logs these as "unhandled": harmless.
    this.send({ type: "stopOnException", stopOnException: false });
    this.send({ type: "resume" });
    this.#ready.resolve(info);
  }

  /**
   * Run a command in the game. No direct reply: the game echoes `Executing command [<cmd>]` as a print, then
   * prints the command's own output (or `Syntax error: …`); collect `print` events after the echo for output.
   */
  command(commandLine: string, dimension = "overworld"): void {
    this.#sendVersioned("minecraftCommand", { command: commandLine.replace(/^\//, ""), dimension_type: dimension }, "command");
  }

  startProfiler(): void {
    this.#requireVersion(PROTOCOL.SupportProfilerCaptures, "profiler");
    this.#sendVersioned("startProfiler", { target_module_uuid: this.info?.targetModuleUuid }, "profiler");
  }

  /** Stop the profiler and wait for the capture the game sends back. */
  async stopProfiler(capturesPath = "", timeoutMs = 30_000): Promise<ProfilerCapture> {
    this.#requireVersion(PROTOCOL.SupportProfilerCaptures, "profiler");
    if (this.#closed) throw new Error("debugger session is closed");
    const { promise, resolve, reject } = Promise.withResolvers<ProfilerCapture>();
    const cleanup = (): void => {
      clearTimeout(timer);
      this.off("profilerCapture", onCapture);
      this.off("close", onClose);
    };
    const onCapture = (c: ProfilerCapture): void => {
      cleanup();
      resolve(c);
    };
    const onClose = (): void => {
      cleanup();
      reject(new Error("debugger session closed before profiler capture arrived"));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`no profiler capture within ${timeoutMs} ms`));
    }, timeoutMs);
    this.once("profilerCapture", onCapture);
    this.once("close", onClose);
    this.#sendVersioned("stopProfiler", { captures_path: capturesPath, target_module_uuid: this.info?.targetModuleUuid }, "profiler");
    return promise;
  }

  #requireVersion(min: number, feature: string): void {
    if (this.protocolVersion < min) {
      throw new Error(`${feature} needs debugger protocol >= ${min}; the game speaks ${this.protocolVersion}`);
    }
  }

  close(): void {
    this.#socket.end();
    this.#socket.destroy();
  }
}

export interface ConnectOptions {
  /** Keep retrying until this many ms passed (the game's listener may not be up yet). */
  timeoutMs?: number;
  /** Stop retrying (and close a session that attaches anyway). */
  signal?: AbortSignal;
}

/** Connect to a game that listens (`script debugger listen <port>`); resolves after the handshake. */
export async function connectTo(host: string, port: number, opts: ConnectOptions = {}): Promise<DebuggerSession> {
  const deadline = Date.now() + (opts.timeoutMs ?? 10_000);
  let lastError: unknown;
  while (Date.now() < deadline && !opts.signal?.aborted) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const { promise, resolve, reject } = Promise.withResolvers<Socket>();
    const socket = createConnection({ host, port });
    const onAbort = (): void => {
      socket.destroy();
      reject(new Error("aborted"));
    };
    const connectTimer = setTimeout(() => {
      const err = new Error(`timed out connecting to ${host}:${port}`);
      socket.destroy();
      reject(err);
    }, remaining);
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
    try {
      await promise;
      clearTimeout(connectTimer);
      socket.removeAllListeners("error");
      const session = new DebuggerSession(socket);
      const handshakeMs = deadline - Date.now();
      if (handshakeMs <= 0) {
        session.close();
        throw new Error("debugger handshake timed out");
      }
      const timer = setTimeout(() => socket.destroy(), handshakeMs);
      try {
        await session.ready;
      } finally {
        clearTimeout(timer);
      }
      if (opts.signal?.aborted) {
        session.close();
        break;
      }
      return session;
    } catch (err) {
      clearTimeout(connectTimer);
      lastError = err;
      socket.destroy();
      if (opts.signal?.aborted) break;
      const sleepMs = Math.min(100, deadline - Date.now());
      if (sleepMs <= 0) break;
      // `script debugger listen` keeps its socket open only briefly: retry fast.
      try {
        await sleep(sleepMs, undefined, { signal: opts.signal });
      } catch {
        break;
      }
    } finally {
      opts.signal?.removeEventListener("abort", onAbort);
    }
  }
  if (opts.signal?.aborted) throw new Error(`attaching the script debugger at ${host}:${port} was cancelled`);
  throw new Error(`could not attach the script debugger at ${host}:${port}: ${errorMessage(lastError)}`);
}

const HANDSHAKE_TIMEOUT_MS = 10_000;

export interface DebuggerListener {
  /** Bound port (useful with port 0). */
  port: number;
  server: Server;
  /** Next game connection, after its handshake. Rejects once the listener is closed. */
  accept(timeoutMs?: number): Promise<DebuggerSession>;
  /** Stop listening, close sessions nobody accepted, and reject every pending `accept` (its timer would keep the process alive). */
  close(): void;
}

/** Listen for a game that dials in (`/script debugger connect <host> <port>`). */
export async function listen(port: number, opts: { host?: string; handshakeTimeoutMs?: number } = {}): Promise<DebuggerListener> {
  const queue: DebuggerSession[] = [];
  const pending = new Map<Socket, ReturnType<typeof setTimeout>>();
  const waiters: { got(s: DebuggerSession): void; fail(err: Error): void }[] = [];
  let closed: Error | undefined;
  const handshakeTimeoutMs = opts.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
  const server = createServer((socket) => {
    if (closed) {
      socket.destroy();
      return;
    }
    const timer = setTimeout(() => socket.destroy(), handshakeTimeoutMs);
    pending.set(socket, timer);
    const clearPending = (): void => {
      const t = pending.get(socket);
      if (t !== undefined) {
        clearTimeout(t);
        pending.delete(socket);
      }
    };
    socket.once("close", clearPending);
    const session = new DebuggerSession(socket);
    session.ready.then(
      () => {
        clearPending();
        if (closed || session.closed) return session.close();
        const w = waiters.shift();
        if (w) w.got(session);
        else {
          queue.push(session);
          session.once("close", () => {
            const i = queue.indexOf(session);
            if (i >= 0) queue.splice(i, 1);
          });
        }
      },
      () => {
        clearPending();
      },
    );
  });
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.once("error", reject);
  server.listen(port, opts.host ?? "127.0.0.1", () => resolve());
  await promise;
  server.off("error", reject);
  server.on("error", () => {});
  const bound = (server.address() as AddressInfo).port;
  return {
    port: bound,
    server,
    accept(timeoutMs = 60_000) {
      if (closed) return Promise.reject(closed);
      while (queue.length > 0) {
        const ready = queue.shift()!;
        if (!ready.closed) return Promise.resolve(ready);
      }
      const { promise: next, resolve, reject } = Promise.withResolvers<DebuggerSession>();
      const waiter = {
        got: (s: DebuggerSession) => {
          clearTimeout(timer);
          resolve(s);
        },
        fail: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        const i = waiters.indexOf(waiter);
        if (i >= 0) waiters.splice(i, 1);
        reject(new Error(`no game connected to the debugger listener on port ${bound} within ${timeoutMs} ms`));
      }, timeoutMs);
      waiters.push(waiter);
      return next;
    },
    close() {
      if (closed) return;
      closed = new Error(`the debugger listener on port ${bound} is closed`);
      server.close();
      for (const [s, t] of [...pending]) {
        clearTimeout(t);
        s.destroy();
      }
      pending.clear();
      for (const s of queue.splice(0)) s.close();
      for (const w of waiters.splice(0)) w.fail(closed);
    },
  };
}
