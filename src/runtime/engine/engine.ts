/**
 * One attached in-game agent: build and inject the native DLL once, then speak typed JSON-RPC to the listener it
 * opens on `127.0.0.1`.
 *
 * `EngineSession` owns the socket and reopens it after the agent drops the connection. Attach is idempotent. A
 * connected session only refreshes `engine.status`. An idle one injects again, which is safe because `buildAgent`
 * caches by source hash and the injector is given the same DLL path.
 *
 * Method failures are values (`failure.ts`). Attach failures throw `EngineAttachError`, because nothing is running yet
 * and the caller has a prerequisite to fix.
 *
 * Supported targets: any PC (GDK) install sculkwire finds, retail or otherwise. On Linux and macOS the injector runs
 * inside the install's own Wine or Proton prefix (Flarial, mcbe-gdk-installer, Bottles, Lutris…), on Windows natively.
 * The DLL reports its own build identity.
 */
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, open, readdir, rename, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { errorMessage } from "../../core/errors.ts";
import { isPlainObject } from "../../core/json.ts";
import { cacheDir } from "../../core/paths.ts";
import { gameDirCandidates } from "../../gamefiles/detect.ts";
import { GAME_EXE } from "../../gamefiles/gdk.ts";
import { findInstall, type ClientInstall } from "../../gamefiles/install.ts";
import { DIFFICULTIES, GAME_TYPES, difficultyOf, gameTypeOf, type Difficulty, type GameType } from "../../gamefiles/worlds.ts";
import { gamePath } from "./gamepath.ts";
import { buildAgent, type AgentBuild } from "./build.ts";
import { AgentClient, AgentClientError, AgentRpcError } from "./client.ts";
import { invalid, malformed, RPC_REASONS, type EngineFailure, type EngineResult } from "./failure.ts";
import { injectAgent, type InjectionResult } from "./inject.ts";
import type { FocusWatchState, HostFocus } from "./focus.ts";
import { InputLock, parseLockState } from "./lock.ts";
import { INPUT_TIMEOUT_MS, METHODS, methodTimeout, type MethodName } from "./methods.ts";
import { recompressPngFile } from "./png.ts";
import {
  chordSteps,
  clickParams,
  keyParams,
  plainKeyName,
  refusesKeyName,
  UI_KEY_NAMES,
  parseUiControls,
  parseUiScreen,
  scrollParams,
  textParams,
  uiScreenText,
  type UiButton,
  type UiControl,
  type UiKeyAction,
  type UiScreen,
} from "./ui.ts";
import { isFiniteNumber, isObjectLike } from "./wire.ts";

/** Default agent port. The DLL's own `SCULKWIRE_AGENT_PORT` override is forwarded from the launcher's environment. */
export const ENGINE_DEFAULT_PORT = 19160;

const DEFAULT_TIMEOUT_MS = 15_000;
/** How long to look for the PNG after the game accepted the request. The engine writes it asynchronously. */
const SCREENSHOT_FILE_WAIT_MS = 20_000;
/** How long `engine_attach` waits for a freshly injected agent to finish resolving its anchors (about 10 s live). */
const ATTACH_RESOLVE_MS = 60_000;
const ATTACH_RESOLVE_POLL_MS = 250;

const windowSize = z.object({ class: z.string(), width: z.number(), height: z.number() });

/**
 * The agent's diagnostic `engine.status` fields beyond the core five, as zod schemas: `normalizeStatus` keeps a field
 * only when it parses, and the `engine_status` output schema is built from the same shape. Nested objects are loose,
 * so a newer agent that adds a counter still fits; an older agent simply leaves a field out.
 */
export const ENGINE_STATUS_DIAGNOSTICS = {
  /** False while the agent is still resolving its anchors right after the injection. */
  attached: z.boolean(),
  /** Which thread main-thread methods run on and what proved it; null before any drain ran. */
  mainThread: z.string().nullable(),
  /** The port the agent's socket bound (a hot reload may have settled for the next free one). */
  port: z.number(),
  /** Drains released from outside: a fault inside a handler, or one that never returned. */
  drainReleases: z.number(),
  /** Every hook the engine installed, with its call count and first thread. */
  hooks: z.record(z.string(), z.looseObject({ installed: z.boolean(), calls: z.number(), thread: z.number().nullable() })),
  /** The GameInput interface the agent drives the mouse through, and what the game's readings have seen. */
  gameinput: z
    .looseObject({
      hooked: z.boolean().optional(),
      module: z.string().nullable().optional(),
      create: z.string().nullable().optional(),
      /** How many vtable slots are patched right now. */
      patched: z.number().optional(),
      samples: z.number().optional(),
      synthetic: z.number().optional(),
      hidden: z.number().optional(),
      keySamples: z.number().optional(),
      keys: z.number().optional(),
      /** The agent's cursor in client pixels, null before its first request. */
      cursor: z.tuple([z.number(), z.number()]).nullable().optional(),
      kinds: z.looseObject({ mouse: z.number(), keyboard: z.number(), other: z.number() }).optional(),
      readings: z.number().optional(),
      idleMs: z.number().nullable().optional(),
      /** The last queued click, followed to `released` (read down and up) or `dropped` (no reading took it). */
      lastClick: z
        .object({ number: z.number(), state: z.enum(["queued", "pressed", "released", "dropped"]) })
        .nullable()
        .optional(),
      callbacks: z.number().optional(),
      adopted: z.number().optional(),
      versions: z.array(z.looseObject({})).optional(),
      /** Why the last probe refused, empty once a version is hooked. */
      probe: z.string().optional(),
    })
    .nullable(),
  /** The game window, its children and the hosted view a UI click is aimed at; null without a window. */
  ui: z
    .looseObject({
      window: windowSize.optional(),
      children: z.array(windowSize).optional(),
      /** The hosted view (OreUI) a click goes to, null when there is none. */
      host: z.string().nullable().optional(),
    })
    .nullable(),
  /** The game objects the engine steps, with the role it proved for each. */
  minecraft: z.array(
    z.looseObject({
      ptr: z.string(),
      calls: z.number(),
      thread: z.number().nullable(),
      level: z.string().nullable(),
      role: z.string(),
    }),
  ),
};

type EngineStatusDiagnostics = { [K in keyof typeof ENGINE_STATUS_DIAGNOSTICS]?: z.infer<(typeof ENGINE_STATUS_DIAGNOSTICS)[K]> };

export interface EngineStatus extends EngineStatusDiagnostics {
  /** Build identity as the DLL reports it. */
  build: string;
  /** True when the main-thread drain is installed and runs requests. */
  hooked: boolean;
  /** Tick sequence number at the time of the call. */
  tick: number;
  /** Anchor name to resolved address. */
  resolved: Record<string, string>;
  /** Anchors whose recipe failed. Dependent methods then answer `-32001`. */
  missing: string[];
}

export interface EngineCommandResult {
  /** From the command's own output: false when it reported an error, null when it printed nothing (e.g. `say`). */
  success: boolean | null;
  /** The output text, rendered from the game's language file. */
  message: string;
}

export interface EngineTickResult {
  paused?: boolean;
  ticks?: number;
  scale?: number;
  /** True when the engine applied the change, null when it reported nothing. */
  success?: boolean | null;
  /** The engine's own words, when it said anything. */
  message?: string;
}

export interface EngineScreenshotResult {
  /** Host path of the picture. Its extension follows the format (a picture from a game gallery can be a JPEG). */
  path: string;
  bytes?: number;
  format?: "png" | "jpeg";
}

export interface EnginePlayerState {
  /** The feet; an entry is null when the agent read a non-finite float. */
  position: [number | null, number | null, number | null];
  /** Pitch and yaw in degrees, null when the engine's rotation component could not be read. */
  rotation: [number | null, number | null];
  /** Movement since the previous tick. */
  delta?: [number | null, number | null, number | null];
  /** Simulation tick the state was read on. */
  simTick?: number;
  dimension: number | null;
  /** On the ground; null when the agent could not read it. */
  onGround?: boolean | null;
  /** Health points; null when the agent could not read it. */
  health?: number | null;
  /** Selected hotbar slot; null when the agent could not read it. */
  selectedSlot?: number | null;
  /** The raw `DimensionStateComponent` value the agent reads; `dimension` stays the decoded id. */
  dimensionState?: number | null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function numbers<N extends number>(value: unknown, length: N): (number | null)[] | undefined {
  return Array.isArray(value) && value.length === length ? value.map(numberOrNull) : undefined;
}

/**
 * `player.state` as the tools publish it: the fields `EnginePlayerState` names, each checked, and nothing else, so an
 * agent that answers more (a newer agent, an extension's engine) still fits engine_player's output schema.
 */
export function normalizePlayerState(raw: unknown): EnginePlayerState {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const out: EnginePlayerState = {
    position: (numbers(r.position, 3) ?? [null, null, null]) as EnginePlayerState["position"],
    rotation: (numbers(r.rotation, 2) ?? [null, null]) as EnginePlayerState["rotation"],
    dimension: numberOrNull(r.dimension),
  };
  const delta = numbers(r.delta, 3);
  if (delta) out.delta = delta as NonNullable<EnginePlayerState["delta"]>;
  if (typeof r.simTick === "number") out.simTick = r.simTick;
  if ("onGround" in r) out.onGround = typeof r.onGround === "boolean" ? r.onGround : null;
  if ("health" in r) out.health = numberOrNull(r.health);
  if ("selectedSlot" in r) out.selectedSlot = numberOrNull(r.selectedSlot);
  if ("dimensionState" in r) out.dimensionState = numberOrNull(r.dimensionState);
  return out;
}

export interface EngineTickArgs {
  pause?: boolean;
  step?: number;
  scale?: number;
}

/** Held movement input for `input.move`. forward +1 is W, strafe +1 is D (right). */
export interface EngineMove {
  forward: number;
  strafe: number;
  jump: boolean;
  sneak: boolean;
  sprint: boolean;
}

/** One `tick` notification after `stream.subscribe`. Position is the feet, velocity in blocks per tick. */
export interface EngineTick {
  /** Client simulation tick (20 per second). */
  tick: number;
  position: [number, number, number];
  /** Pitch (+ looks down) and yaw (0 = +Z) in degrees. */
  rotation: [number, number];
  velocity: [number, number, number];
  /** Null while the engine's ground flag is not readable. */
  onGround: boolean | null;
  health: number | null;
  /** Hotbar slot 1-9, null while not readable. */
  selectedSlot: number | null;
}

export type EngineTickListener = (tick: EngineTick, arrivedAt: number) => void;

/** An option the game owns, named by its `options.txt` save tag (`gfx_viewdistance`, `game_thirdperson`). */
export const SETTING_TYPES = ["bool", "int", "float", "string", "enum"] as const;
export type SettingType = (typeof SETTING_TYPES)[number];
export type SettingValue = boolean | number | string;

export interface GameSetting {
  /** The save tag exactly as `options.txt` writes it. */
  id: string;
  type: SettingType;
  value: SettingValue;
  /** Bounds of an `int` or `float` option. */
  min?: number;
  max?: number;
  /** Allowed values of an `enum` option. */
  values?: string[];
}

/** `settings.set`: the value before and after. */
export interface SettingEdit {
  id: string;
  /** Null when the option had no value before. */
  previous: SettingValue | null;
  value: SettingValue;
  /**
   * True when the game wrote `options.txt` itself, false when the change is live only and is lost on restart unless
   * the game saves later. Absent when the agent does not report it.
   */
  saved?: boolean;
}

/**
 * What the loaded level itself says (`world.settings`). A field the engine cannot read is null, never guessed; game
 * rules are the level's own keys of the same name (`keepinventory`, `dodaylightcycle`, ...).
 */
export interface WorldState {
  name: string | null;
  /** Level seed as text: it is an int64, which a JSON number cannot hold exactly. */
  seed: string | null;
  gameType: GameType | null;
  difficulty: Difficulty | null;
  cheats: boolean | null;
  education: boolean | null;
  experiments: string[];
  gamerules: Record<string, boolean | number>;
  /** Game time in ticks (0 to 24000 is one day). */
  time: number | null;
  /** Whether the day/night cycle runs (`dodaylightcycle`). */
  dayCycle: boolean | null;
  weather: { rain: boolean; lightning: boolean } | null;
  spawn: [number, number, number] | null;
  /** Numeric dimension id, or its name when the engine reports one. */
  dimension: string | number | null;
}

/** What `world.set` may change. The game applies it the way it applies its own command, never as a memory write. */
export interface WorldChange {
  gamerules?: Record<string, boolean | number>;
  difficulty?: Difficulty;
  gameType?: GameType;
  time?: number;
  weather?: { rain: boolean; lightning: boolean };
}

function vec(v: unknown, n: 2 | 3): number[] | undefined {
  return Array.isArray(v) && v.length >= n && v.slice(0, n).every(isFiniteNumber) ? (v.slice(0, n) as number[]) : undefined;
}

/** A `tick` notification's params, or undefined when it lacks the position or rotation. */
export function parseTick(raw: unknown): EngineTick | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const position = vec(r.position, 3);
  const rotation = vec(r.rotation, 2);
  if (!isFiniteNumber(r.tick) || !position || !rotation) return undefined;
  return {
    tick: r.tick,
    position: position as [number, number, number],
    rotation: rotation as [number, number],
    velocity: (vec(r.velocity, 3) ?? [0, 0, 0]) as [number, number, number],
    onGround: typeof r.onGround === "boolean" ? r.onGround : null,
    health: isFiniteNumber(r.health) ? r.health : null,
    selectedSlot: isFiniteNumber(r.selectedSlot) ? r.selectedSlot : null,
  };
}

/** A `settings.list` or `settings.get` entry, or undefined when the engine sent something else. */
export function parseSetting(raw: unknown): GameSetting | undefined {
  if (!isObjectLike(raw)) return undefined;
  const r = raw;
  const value = settingValue(r.value);
  if (typeof r.id !== "string" || !r.id || value === undefined) return undefined;
  const type = (SETTING_TYPES as readonly string[]).includes(r.type as string)
    ? (r.type as SettingType)
    : typeof value === "boolean"
      ? "bool"
      : typeof value === "number"
        ? "float"
        : "string";
  const setting: GameSetting = { id: r.id, type, value };
  if (isFiniteNumber(r.min)) setting.min = r.min;
  if (isFiniteNumber(r.max)) setting.max = r.max;
  if (Array.isArray(r.values) && r.values.every((v) => typeof v === "string")) setting.values = [...(r.values as string[])];
  return setting;
}

function settingValue(v: unknown): SettingValue | undefined {
  if (typeof v === "boolean" || typeof v === "string") return v;
  return isFiniteNumber(v) ? v : undefined;
}

/** A `world.settings` answer, with every field the engine could not read left null. */
export function normalizeWorld(raw: unknown): WorldState {
  const r = isObjectLike(raw) ? raw : {};
  const gamerules: Record<string, boolean | number> = {};
  if (isObjectLike(r.gamerules)) {
    for (const [name, value] of Object.entries(r.gamerules)) if (typeof value === "boolean" || isFiniteNumber(value)) gamerules[name] = value;
  }
  const weather = isObjectLike(r.weather) ? r.weather : undefined;
  const spawn =
    Array.isArray(r.spawn) && r.spawn.length >= 3 && r.spawn.slice(0, 3).every(isFiniteNumber) ? (r.spawn.slice(0, 3) as [number, number, number]) : null;
  return {
    name: typeof r.name === "string" ? r.name : null,
    seed: typeof r.seed === "string" || typeof r.seed === "bigint" ? String(r.seed) : isFiniteNumber(r.seed) ? String(r.seed) : null,
    gameType: gameTypeOf(r.gameType) ?? null,
    difficulty: difficultyOf(r.difficulty) ?? null,
    cheats: typeof r.cheats === "boolean" ? r.cheats : null,
    education: typeof r.education === "boolean" ? r.education : null,
    experiments: Array.isArray(r.experiments) ? r.experiments.filter((e): e is string => typeof e === "string") : [],
    gamerules,
    time: isFiniteNumber(r.time) ? r.time : null,
    dayCycle: typeof r.dayCycle === "boolean" ? r.dayCycle : null,
    weather: weather && typeof weather.rain === "boolean" && typeof weather.lightning === "boolean" ? { rain: weather.rain, lightning: weather.lightning } : null,
    spawn,
    dimension: typeof r.dimension === "string" || isFiniteNumber(r.dimension) ? (r.dimension as string | number) : null,
  };
}

/** `world.set` parameters, or why the change cannot be expressed. */
function worldChangeParams(change: WorldChange): Record<string, unknown> | string {
  const params: Record<string, unknown> = {};
  if (change.gamerules) {
    const rules: Record<string, boolean | number> = {};
    for (const [name, value] of Object.entries(change.gamerules)) {
      if (!name.trim()) return "a game rule needs a name";
      if (typeof value !== "boolean" && !isFiniteNumber(value)) return `game rule ${name} must be true, false or a number`;
      rules[name] = value;
    }
    if (Object.keys(rules).length) params.gamerules = rules;
  }
  const difficulty = change.difficulty as string | undefined;
  if (difficulty !== undefined) {
    if (difficultyOf(difficulty) === undefined) return `difficulty must be one of ${Object.keys(DIFFICULTIES).join(", ")}`;
    params.difficulty = difficulty;
  }
  const gameType = change.gameType as string | undefined;
  if (gameType !== undefined) {
    if (gameTypeOf(gameType) === undefined) return `gameType must be one of ${GAME_TYPES.join(", ")}`;
    params.gameType = gameType;
  }
  if (change.time !== undefined) {
    if (!Number.isInteger(change.time) || change.time < 0 || change.time > 24000) return "time must be whole ticks from 0 to 24000";
    params.time = change.time;
  }
  if (change.weather !== undefined) params.weather = { rain: change.weather.rain === true, lightning: change.weather.lightning === true };
  return Object.keys(params).length ? params : "give at least one of gamerules, difficulty, gameType, time or weather";
}

/** The chat line typed when the agent has no player command origin yet: no side effect, and its output is dropped. */
const PRIME_LINE = "testfor @s";
const CHAT_SCREEN = "chat_screen";
/** How long the chat line may take to reach the server and be captured. */
const PRIME_WAIT_MS = 5_000;
/** How long `t` may take to open the chat, and Return to close it. */
const PRIME_SCREEN_MS = 3_000;
const PRIME_POLL_MS = 150;
/** Scenes drawn over the HUD that take no input (a toast after a world load, the crosshair): never what is in front. */
const HUD_OVERLAYS = new Set(["toast_screen", "hud_crosshair_screen"]);
const isOverlay = (name: string) => HUD_OVERLAYS.has(name.slice(name.lastIndexOf(".") + 1));

/** The screen in front, overlays left out: the last other entry of the stack, else the name itself. */
export function frontScreen(screen: UiScreen): string {
  return screen.stack.findLast((name) => !isOverlay(name)) ?? screen.name;
}
/**
 * The longest command line, leading slash included, the game takes in a command request: a longer one fails to parse
 * on its server (`Command exceeds maximum size of 1000 characters`) and the game kicks the player.
 */
export const MAX_COMMAND_CHARS = 1000;
export const COMMAND_TOO_LONG = `the game kicks the player for a command over ${MAX_COMMAND_CHARS} characters`;

/** Whether `line` (with or without its leading slash) is longer than the game takes in a command request. */
export function commandTooLong(line: string): boolean {
  return `/${line.replace(/^\//, "")}`.length > MAX_COMMAND_CHARS;
}

/** The agent cannot run commands until a player command was seen in this world. */
function needsOrigin(result: EngineResult<unknown>): result is EngineFailure {
  return !result.ok && result.reason === "anchor_missing" && (result.anchor === "command.origin" || result.anchor === "command.commands");
}

/**
 * Fills absent core fields so a partial or older status still satisfies the tool schema, and keeps each diagnostic
 * field of `ENGINE_STATUS_DIAGNOSTICS` the agent reports in its own shape; one that is absent or does not parse is
 * left out rather than failing the whole status.
 */
export function normalizeStatus(raw: Partial<EngineStatus> | undefined): EngineStatus {
  const resolved: Record<string, string> = {};
  if (raw?.resolved && typeof raw.resolved === "object") {
    for (const [anchor, address] of Object.entries(raw.resolved)) if (typeof address === "string") resolved[anchor] = address;
  }
  const missing = Array.isArray(raw?.missing) ? raw.missing.filter((entry): entry is string => typeof entry === "string") : [];
  const extra: EngineStatusDiagnostics = {};
  for (const [key, schema] of Object.entries(ENGINE_STATUS_DIAGNOSTICS)) {
    const field = schema.safeParse(raw?.[key as keyof EngineStatusDiagnostics]);
    if (field.success) Object.assign(extra, { [key]: field.data });
  }
  return {
    build: typeof raw?.build === "string" ? raw.build : "unknown",
    hooked: raw?.hooked === true,
    tick: typeof raw?.tick === "number" ? raw.tick : 0,
    resolved,
    missing,
    ...extra,
  };
}

/** Port from `SCULKWIRE_AGENT_PORT`, the same variable the DLL reads, or the default. */
export function enginePort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.SCULKWIRE_AGENT_PORT;
  if (!raw) return ENGINE_DEFAULT_PORT;
  const port = Number(raw);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : ENGINE_DEFAULT_PORT;
}

/** Default screenshot target under `cacheDir("screenshots")`. */
export function defaultScreenshotPath(): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return cacheDir("screenshots", `engine-${stamp}.png`);
}

/** Why we could not set the session up. Every stage is the caller's environment, so the CLI exits 2. */
export class EngineAttachError extends Error {
  readonly stage: "client" | "build" | "inject" | "connect";
  constructor(stage: EngineAttachError["stage"], detail: string, options?: { cause?: unknown }) {
    super(detail);
    this.stage = stage;
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

export interface EngineClientCheck {
  exists?: (path: string) => boolean;
  platform?: NodeJS.Platform;
  /** Game folders to search when the install names none (`gameDirCandidates`, `SCULKWIRE_GAME_DIRS`). */
  candidates?: () => readonly string[];
}

/**
 * The game folder an install runs from, which the injector names on the command line. Any PC (GDK) install works: the
 * agent does not care which build it is injected into. It does care that the game is the native Windows process, so a
 * Wine or Proton install (what every Linux launcher uses) is only supported off Windows, and a native install only on
 * Windows. An install without a game folder (`SCULKWIRE_MINECRAFT_DIR` without `SCULKWIRE_GAME_DIR`) uses the first
 * candidate folder that holds `Minecraft.Windows.exe`.
 */
export function engineGameDir(install: ClientInstall, check: EngineClientCheck = {}): string {
  const exists = check.exists ?? existsSync;
  const platform = check.platform ?? process.platform;
  const supported = platform === "win32" ? !install.wine : install.wine;
  if (!supported) {
    throw new EngineAttachError(
      "client",
      `the in-game agent needs the game's Windows process: ${install.label} (${install.kind}) runs ` +
        `${install.wine ? "under Wine, which only works off Windows" : "natively, which only works on Windows"} (this is ${platform})`,
    );
  }
  const gameDir =
    install.gameDir ??
    (check.candidates ?? (() => gameDirCandidates()))().find((dir) => exists(join(dir, GAME_EXE)));
  if (!gameDir) {
    throw new EngineAttachError("client", `cannot find ${GAME_EXE} for ${install.label}: set SCULKWIRE_GAME_DIR to the game folder`);
  }
  if (!exists(join(gameDir, GAME_EXE))) {
    throw new EngineAttachError("client", `${install.label} has no ${GAME_EXE} in ${gameDir}`);
  }
  return gameDir;
}

export interface EngineSessionOptions {
  /** Agent port. Defaults to `SCULKWIRE_AGENT_PORT` or 19160. */
  port?: number;
  /** Client-side backstop for every call. The agent's own drain timeout answers first. */
  timeoutMs?: number;
  /** Install whose `screenshots` gallery is searched before an attach has resolved one. */
  install?: ClientInstall;
}

/** Opens a socket, retrying while the DLL's listener thread starts. */
async function connectWithRetry(port: number, callTimeoutMs: number, retryTimeoutMs = 5000): Promise<AgentClient> {
  const start = Date.now();
  let last: unknown;
  for (;;) {
    const client = new AgentClient({ port, timeoutMs: callTimeoutMs });
    try {
      await client.connect(1000);
      return client;
    } catch (err) {
      last = err;
      client.close();
    }
    if (Date.now() - start >= retryTimeoutMs) throw last;
    await sleep(100);
  }
}

export class EngineSession {
  readonly port: number;
  readonly timeoutMs: number;
  #client: AgentClient | undefined;
  #connecting: Promise<AgentClient> | undefined;
  #epoch = 0;
  #attaching: Promise<EngineStatus> | undefined;
  #preparing: Promise<void> | undefined;
  #everAttached = false;
  #screenshotNamed: boolean | undefined;
  #install: ClientInstall | undefined;
  #paused = false;
  #tickListeners = new Set<EngineTickListener>();
  /** The client `stream.subscribe` ran on, and at what interval. A new connection needs a new subscription. */
  #subscribed: { client: AgentClient; every: number; off: () => void } | undefined;
  #lastTick: { at: number; tick: EngineTick } | undefined;
  /** The input lock. Its state follows `input.lock` answers and the DLL's `lock` notifications. Turning it on types nothing. */
  readonly lock = new InputLock((params) => this.#call("input.lock", params));
  /** The host focus this process watches (`focus.ts`, driven by `runtime/client/agentprovider.ts`), or undefined when it watches none. */
  #hostFocused: boolean | undefined;
  /**
   * The desktop focus watcher of a window-mode game, or the `windows` record of a game on Windows: started and stopped
   * by the built-in input provider (`runtime/client/agentprovider.ts`), read by `game_input_lock`. `close()` leaves it
   * to the provider, which stops it when the game stops or the provider closes.
   */
  #focusWatcher: HostFocus | undefined;

  constructor(options: EngineSessionOptions = {}) {
    this.port = options.port ?? enginePort();
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#install = options.install;
  }

  /** True while a connected agent socket exists. */
  get attached(): boolean {
    return this.#client?.connected === true;
  }

  /**
   * Run `body` while this session holds the input lock (`auto` locks for it): the user's keyboard and mouse are kept
   * out for this call only, F9 hands control back for the rest of it, and the lock is let go at the end either way. A
   * lock that cannot be declared (no agent, an older one) lets the body run unlocked.
   */
  async locked<T>(body: () => Promise<T>): Promise<T> {
    const release = await this.lock.hold();
    try {
      return await body();
    } finally {
      await release();
    }
  }

  /**
   * Build, inject, connect and verify `engine.status`. Concurrent calls share one attach. A session that is already
   * connected only refreshes its status, and an agent another process (or an earlier session) loaded is reused when it
   * answers on this session's port, so the common path never recompiles or re-injects: injecting the same DLL into a
   * game that already has it loaded fails.
   */
  async attach(): Promise<EngineStatus> {
    this.#attaching ??= this.#attach().finally(() => {
      this.#attaching = undefined;
    });
    return this.#attaching;
  }

  /**
   * Build the agent for the game sculkwire finds (or find it in the cache) without injecting it, so that a later
   * `attach` only injects and connects. game_launch `attach` runs this while the world loads. A later `attach` waits
   * for a build still running here rather than starting a second one. Rejects as the build step of `attach` does.
   */
  async prepare(): Promise<void> {
    this.#preparing ??= (async () => {
      const install = await findInstall();
      await buildAgent({ gameDir: engineGameDir(install) });
    })().finally(() => {
      this.#preparing = undefined;
    });
    return this.#preparing;
  }

  async #attach(): Promise<EngineStatus> {
    if (this.#everAttached && this.#client?.connected) {
      const current = await this.status();
      if (current.ok) return current.value;
    }
    let install: ClientInstall;
    try {
      install = await findInstall();
    } catch (err) {
      throw new EngineAttachError("client", errorMessage(err), { cause: err });
    }
    // An agent already listening (loaded by an earlier attach, in this process or another): connect, never inject again.
    const loaded = await this.#ensureClient().then(
      () => this.#resolvedStatus(),
      () => undefined,
    );
    if (loaded?.ok) {
      this.#install = install;
      this.#everAttached = true;
      return loaded.value;
    }
    // Any PC (GDK) install works: what has to hold is that the game is the Windows process and its folder exists, so
    // the injector's route agrees with this OS before anything is built or injected. The folder also decides whether
    // an extension source supplies the agent, so the build waits for it.
    const gameDir = engineGameDir(install);
    let build: AgentBuild;
    try {
      // A build `prepare` still runs finishes first; its result is then in the cache.
      await this.#preparing?.catch(() => undefined);
      build = await buildAgent({ gameDir });
    } catch (err) {
      throw new EngineAttachError("build", errorMessage(err), { cause: err });
    }
    let injection: InjectionResult;
    try {
      injection = await injectAgent(install, { dll: build.dll, injector: build.injector });
    } catch (err) {
      throw new EngineAttachError(
        "inject",
        `${errorMessage(err)}. Start the game first, then attach, so the injector finds ${GAME_EXE}`,
        { cause: err },
      );
    }
    try {
      // A bare `status` can have connected without attaching. Replace that socket rather than leaking it.
      this.#client?.close();
      this.#client = undefined;
      const epoch = this.#epoch;
      const connected = await connectWithRetry(this.port, this.timeoutMs);
      if (this.#epoch !== epoch) {
        connected.close();
        throw new AgentClientError("closed", "agent session closed");
      }
      this.#client = this.#adopt(connected);
    } catch (err) {
      throw new EngineAttachError(
        "connect",
        `injected into pid ${injection.pid}, but nothing accepted a connection on 127.0.0.1:${this.port}: ${errorMessage(err)}. ` +
          `The agent log is ${join(build.dir, "sculkwire-agent.log")}`,
        { cause: err },
      );
    }
    this.#install = install;
    const status = await this.#resolvedStatus();
    if (!status.ok) {
      throw new EngineAttachError(
        "connect",
        `connected to 127.0.0.1:${this.port}, but engine.status failed (${status.reason}): ${status.message}`,
      );
    }
    this.#everAttached = true;
    return status.value;
  }

  /**
   * `engine.status` once the agent's own attach has resolved every anchor. Right after the injection the agent already
   * answers but is still resolving (`attached: false`, every anchor listed missing); an agent that does not report the
   * field is taken as finished.
   */
  async #resolvedStatus(): Promise<EngineResult<EngineStatus>> {
    const deadline = Date.now() + ATTACH_RESOLVE_MS;
    for (;;) {
      const result = await this.#call<(Partial<EngineStatus> & { attached?: unknown }) | undefined>("engine.status", {});
      if (!result.ok) return result;
      if (result.value?.attached !== false || Date.now() >= deadline) return { ok: true, value: normalizeStatus(result.value) };
      await sleep(ATTACH_RESOLVE_POLL_MS);
    }
  }

  /** `engine.status`. Connects to an agent that is already loaded when this session has not attached yet. */
  async status(): Promise<EngineResult<EngineStatus>> {
    const result = await this.#call<Partial<EngineStatus> | undefined>("engine.status", {});
    return result.ok ? { ok: true, value: normalizeStatus(result.value) } : result;
  }

  /**
   * True when an agent answers on this session's port. A session that has not attached yet connects to an agent that
   * is already loaded (a `sculk` command in a new process, an MCP server started after the attach), so a route that
   * has a file fallback does not write a file the running game owns while the agent could have answered.
   */
  async reachable(): Promise<boolean> {
    if (this.attached) return true;
    try {
      await this.#ensureClient();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * `command`. The line runs on the game's main thread through the engine's command dispatcher, as if typed by the
   * local player. A leading slash is optional and a newline is rejected because the engine would split it into several
   * commands.
   *
   * The agent replays the origin of a real player command, so until the player has run one in this world it answers
   * -32001 `command.origin` (or `command.commands`). Then this types one harmless line (`PRIME_LINE`) in chat itself,
   * its output kept out of chat by the agent (`command.prime`; see #typeInChat), and runs the requested command once
   * the origin is captured. A line over `MAX_COMMAND_CHARS` is refused: the game kicks the player for one. `quiet`
   * keeps the command's own output out of chat.
   */
  async command(command: string, opts: { quiet?: boolean } = {}): Promise<EngineResult<EngineCommandResult>> {
    if (/[\r\n]/.test(command)) return invalid("a command cannot contain a newline");
    const line = command.trim().replace(/^\//, "");
    if (!line) return invalid("a command cannot be empty");
    if (commandTooLong(line)) return invalid(COMMAND_TOO_LONG);
    const run = () => this.#call<EngineCommandResult>("command", { command: line, ...(opts.quiet ? { quiet: true } : {}) });
    const first = await run();
    if (!needsOrigin(first)) return first;
    const primed = await this.#typeInChat(PRIME_LINE, true);
    if (!primed.ok) return { ...first, message: `${first.message} (sculkwire could not type it for you: ${primed.message})` };
    const deadline = Date.now() + PRIME_WAIT_MS;
    for (;;) {
      const result = await run();
      if (!needsOrigin(result) || Date.now() >= deadline) return result;
      await sleep(PRIME_POLL_MS);
    }
  }

  /**
   * Type one command line in chat and send it, as the player would: for client commands such as `/connect`, which the
   * client runs itself and the agent's command dispatcher (the server's) must not. Same rules as the prime: only while
   * the player is in a world with no screen open, only into the chat screen this opened, and never over
   * `MAX_COMMAND_CHARS`.
   */
  async chat(command: string): Promise<EngineResult<true>> {
    if (/[\r\n]/.test(command)) return invalid("a command cannot contain a newline");
    const line = command.trim().replace(/^\//, "");
    if (!line) return invalid("a command cannot be empty");
    if (commandTooLong(line)) return invalid(COMMAND_TOO_LONG);
    return this.#typeInChat(line, false);
  }

  /**
   * Open the chat with `t`, type `/line`, press Return: only while the player is in a world with no screen open (the
   * HUD alone), only into the chat screen this opened. Never types into any other screen. `prime` arms the agent's
   * `command.prime` first, which keeps the line's output out of chat.
   */
  async #typeInChat(line: string, prime: boolean): Promise<EngineResult<true>> {
    if (commandTooLong(line)) return invalid(COMMAND_TOO_LONG);
    // A screen read can fault once while the world is still settling (seen right after a rejoin): one more look.
    let before = await this.uiScreen();
    if (!before.ok) {
      await sleep(500);
      before = await this.uiScreen();
    }
    if (!before.ok) return before;
    // In a world with no screen open: the HUD is the only scene, overlays such as a toast aside.
    const hudOnly = !before.value.modal && frontScreen(before.value) === "hud_screen" && before.value.stack.every((name) => name === "hud_screen" || isOverlay(name));
    if (!hudOnly) return invalid(`a screen is open (${uiScreenText(before.value)}): run one line in chat yourself and retry`);
    if (prime) {
      // An older agent without `command.prime` still captures the origin; the line's output then shows in chat.
      const armed = await this.#call("command.prime", {});
      if (!armed.ok && armed.reason !== "unknown_method") return armed;
    }
    const opened = await this.uiKey("t");
    if (!opened.ok) return opened;
    const chat = await this.#waitScreen((screen) => frontScreen(screen) === CHAT_SCREEN && screen.stack.filter((name) => !isOverlay(name)).length <= 2);
    if (!chat.ok) {
      // `t` opened something else (or nothing): leave it untouched apart from closing it, and type nothing.
      const now = await this.uiScreen();
      if (now.ok && frontScreen(now.value) !== "hud_screen") await this.uiKey("Escape");
      return chat;
    }
    const typed = await this.uiText(`/${line}`);
    if (!typed.ok) {
      await this.uiKey("Escape");
      return typed;
    }
    // Return only while the chat screen is still the one in front.
    const still = await this.uiScreen();
    if (!still.ok || frontScreen(still.value) !== CHAT_SCREEN) return still.ok ? invalid(`the chat closed before Return (now ${still.value.name})`) : still;
    const sent = await this.uiKey("Return");
    if (!sent.ok) return sent;
    // The chat lingers in the stack (under the HUD, modal) while it closes: Escape is only sent when it is still the
    // screen in front after the wait, since an Escape on the HUD would open the pause menu instead.
    const closed = await this.#waitScreen((screen) => !screen.stack.includes(CHAT_SCREEN));
    if (!closed.ok) {
      const now = await this.uiScreen();
      if (now.ok && frontScreen(now.value) === CHAT_SCREEN) await this.uiKey("Escape");
    }
    return { ok: true, value: true };
  }

  /** Polls `ui.screen` until `test` holds, for at most `PRIME_SCREEN_MS`. */
  async #waitScreen(test: (screen: UiScreen) => boolean): Promise<EngineResult<UiScreen>> {
    const deadline = Date.now() + PRIME_SCREEN_MS;
    for (;;) {
      const screen = await this.uiScreen();
      if (!screen.ok) return screen;
      if (test(screen.value)) return screen;
      if (Date.now() >= deadline) return { ok: false, code: -32004, reason: "timeout", message: `the screen stayed ${uiScreenText(screen.value)}` };
      await sleep(PRIME_POLL_MS);
    }
  }

  /**
   * True after this session paused the simulation (engine_tick pause or step) and did not resume. Only while the agent
   * connection is up: a game that stopped or restarted is no longer paused.
   */
  get paused(): boolean {
    return this.#paused && this.attached;
  }

  /**
   * `tick.pause`, `tick.step` or `tick.scale`. Exactly one argument is required. `step` is an integer from 1 to 600
   * so a single drain cannot run an unbounded simulation.
   */
  async tick(args: EngineTickArgs): Promise<EngineResult<EngineTickResult>> {
    const given = [args.pause !== undefined, args.step !== undefined, args.scale !== undefined].filter(Boolean).length;
    if (given !== 1) return invalid("give exactly one of pause, step or scale");
    if (args.pause !== undefined) {
      if (typeof args.pause !== "boolean") return invalid("pause must be a boolean");
      const result = await this.#call<EngineTickResult>("tick.pause", { paused: args.pause });
      if (result.ok) this.#paused = result.value.paused ?? args.pause;
      return result;
    }
    if (args.step !== undefined) {
      if (!Number.isInteger(args.step) || args.step < 1 || args.step > 600) return invalid("step must be an integer from 1 to 600");
      const result = await this.#call<EngineTickResult>("tick.step", { count: args.step });
      // A step leaves the simulation paused.
      if (result.ok) this.#paused = true;
      return result;
    }
    if (typeof args.scale !== "number" || !Number.isFinite(args.scale) || args.scale <= 0) {
      return invalid("scale must be a positive number");
    }
    return this.#call("tick.scale", { value: args.scale });
  }

  /**
   * `screenshot`. `path` is a host path. The call carries a unique name next to it; an agent that writes the picture
   * itself (the retail agent copies the presented frame) answers `named: true` and the file under that name is the
   * picture. An agent that takes it through the game's own screenshot code answers `named: false` (the game picks the
   * name and writes into its gallery, `<appData>/screenshots/<world>/photos/<id>/`), and then the newest complete
   * picture the gallery gained after the request is the picture, and the game's gallery copy stays. Either way it ends
   * up at `path`.
   */
  async screenshot(path: string): Promise<EngineResult<EngineScreenshotResult>> {
    if (!path.trim()) return invalid("screenshot path cannot be empty");
    const unix = resolve(path);
    try {
      await mkdir(dirname(unix), { recursive: true });
    } catch (err) {
      return { ok: false, code: -32007, reason: "path_not_writable", message: `cannot create ${dirname(unix)}: ${errorMessage(err)}` };
    }
    const name = `sculkwire-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
    const requested = join(dirname(unix), `${name}.png`);
    const install = this.#install ?? (await findInstall().catch(() => undefined));
    const searched = install ? galleries(install) : [];
    const startedAt = Date.now();
    // Every gallery picture that exists before the request is an older shot, however recent its mtime.
    // Once this connection has answered `named: true`, skip the upfront gallery walk (still falling back to `startedAt`
    // if an agent ever switches to `named: false`).
    const before = this.#screenshotNamed === true ? undefined : await galleryPictures(searched);
    const result = await this.#call<{ named?: unknown } | undefined>("screenshot", { path: gamePath(requested) });
    if (!result.ok) return result;
    const named = result.value?.named !== false;
    this.#screenshotNamed = named;
    const written =
      named && (await pictureComplete(requested, "png"))
        ? { file: requested, format: "png" as const }
        : await findScreenshot(requested, searched, named ? undefined : before, named ? undefined : startedAt);
    if (!written) {
      return {
        ok: false,
        code: -32004,
        reason: "timeout",
        message: `the game accepted the screenshot but ${named ? `${name}.png did not appear` : "no new gallery picture appeared"} within ${SCREENSHOT_FILE_WAIT_MS / 1000} s`,
      };
    }
    // A JPEG keeps its own extension, so the file says what it holds.
    const target = written.format === "jpeg" ? unix.replace(/\.png$/i, "") + (/\.jpe?g$/i.test(unix) ? "" : ".jpg") : unix;
    try {
      // The name is ours: a file in the target directory is a leftover to move, a gallery file is the game's to keep.
      if (written.file === requested) await rename(written.file, target);
      else await copyFile(written.file, target);
      // The retail agent writes stored deflate (it is no_std): about 6 MB a frame, a fraction of that deflated.
      if (written.format === "png") await recompressPngFile(target);
      return { ok: true, value: { path: target, bytes: (await stat(target)).size, format: written.format } };
    } catch (err) {
      return { ok: false, code: -32007, reason: "path_not_writable", message: `cannot copy ${written.file} to ${target}: ${errorMessage(err)}` };
    }
  }

  /** `player.state`, normalized. `dimension` is a numeric dimension id, or null when the agent does not decode it. */
  async playerState(): Promise<EngineResult<EnginePlayerState>> {
    const result = await this.#call<unknown>("player.state");
    return result.ok ? { ok: true, value: normalizePlayerState(result.value) } : result;
  }

  /**
   * `input.look`: the view rotation the game shows from the next frame. Pitch -90 to 90 (+ looks down), yaw as the
   * game reports it (0 = +Z); any finite yaw is wrapped by the engine.
   */
  async look(pitch: number, yaw: number): Promise<EngineResult<{ pitch: number; yaw: number }>> {
    if (!isFiniteNumber(pitch) || pitch < -90 || pitch > 90) return invalid("pitch must be a number from -90 to 90");
    if (!isFiniteNumber(yaw)) return invalid("yaw must be a finite number");
    return this.#call("input.look", { pitch, yaw });
  }

  /**
   * `input.move`: held movement applied every tick until changed. The agent releases it by itself when no update
   * arrives for a second, so a holder has to repeat it more often than that.
   */
  async move(move: Partial<EngineMove>): Promise<EngineResult<Record<string, never>>> {
    const forward = move.forward ?? 0;
    const strafe = move.strafe ?? 0;
    if (!isFiniteNumber(forward) || forward < -1 || forward > 1) return invalid("forward must be a number from -1 to 1");
    if (!isFiniteNumber(strafe) || strafe < -1 || strafe > 1) return invalid("strafe must be a number from -1 to 1");
    const params: EngineMove = { forward, strafe, jump: move.jump === true, sneak: move.sneak === true, sprint: move.sprint === true };
    return this.#call("input.move", params);
  }

  release(): Promise<EngineResult<unknown>> {
    return this.#call("input.release", {});
  }

  /**
   * `input.attack`: swing at whatever is under the crosshair, as a click. `hit` is the struck entity's id; `target` is
   * the crosshair's target as the agent read it (`{kind: "block", block, face, position}` or `{kind: "entity", id,
   * type, position}`), null when nothing in reach or an older agent.
   */
  async attack(): Promise<EngineResult<{ hit: string | null; target: Record<string, unknown> | null }>> {
    const result = await this.#call<{ hit?: unknown; target?: unknown } | undefined>("input.attack", {});
    if (!result.ok) return result;
    const hit = result.value?.hit;
    const target = result.value?.target;
    return {
      ok: true,
      value: {
        hit: typeof hit === "string" || typeof hit === "number" ? String(hit) : null,
        target: isPlainObject(target) ? target : null,
      },
    };
  }

  /**
   * `input.use`: no `hold` is one click, `hold: true` presses and keeps holding (a bow draw), `hold: false` lets go. The
   * agent lets a held button go a second after the last `hold: true`, so a hold is renewed by repeating it.
   */
  use(hold?: boolean): Promise<EngineResult<unknown>> {
    return this.#call("input.use", hold === undefined ? {} : { hold });
  }

  /**
   * `input.attack {hold}`: `true` presses the attack button and keeps holding it (breaking the block under the
   * crosshair), `false` lets go. Renewed by repeating `true` within a second, like `use`.
   */
  attackHold(hold: boolean): Promise<EngineResult<unknown>> {
    return this.#call("input.attack", { hold });
  }

  /** The newest `tick` notification and when it arrived (Date.now()), if any arrived on the current connection. */
  get lastTick(): { at: number; tick: EngineTick } | undefined {
    return this.#subscribed?.client.connected ? this.#lastTick : undefined;
  }

  /**
   * Receive the tick stream: `listener` gets every `tick` notification. The first listener (and a new connection)
   * sends `stream.subscribe`, a smaller `every` than the current one re-subscribes, and the returned function
   * removes the listener, unsubscribing after the last one. Listeners stay registered across a reconnect, but the
   * stream only resumes when something subscribes again.
   */
  async subscribeTicks(listener: EngineTickListener, every = 1): Promise<EngineResult<() => Promise<void>>> {
    if (!Number.isInteger(every) || every < 1 || every > 1200) return invalid("every must be an integer from 1 to 1200");
    this.#tickListeners.add(listener);
    const result = await this.#ensureTicks(every);
    if (!result.ok) {
      this.#tickListeners.delete(listener);
      return result;
    }
    return {
      ok: true,
      value: async () => {
        if (!this.#tickListeners.delete(listener) || this.#tickListeners.size > 0) return;
        const sub = this.#subscribed;
        this.#subscribed = undefined;
        this.#lastTick = undefined;
        if (!sub) return;
        sub.off();
        if (sub.client.connected) await sub.client.unsubscribe().catch(() => undefined);
      },
    };
  }

  async #ensureTicks(every: number): Promise<EngineResult<unknown>> {
    let client: AgentClient;
    try {
      client = await this.#ensureClient();
    } catch (err) {
      return this.#failure(err);
    }
    const current = this.#subscribed;
    if (current?.client === client && current.every <= every) return { ok: true, value: { ok: true } };
    const off = current?.client === client ? current.off : client.on("tick", (params) => this.#onTick(params));
    try {
      await client.subscribe(every);
    } catch (err) {
      if (current?.client !== client) off();
      return this.#failure(err);
    }
    if (current && current.client !== client) current.off();
    this.#subscribed = { client, every, off };
    return { ok: true, value: { ok: true } };
  }

  #onTick(params: unknown): void {
    const tick = parseTick(params);
    if (!tick) return;
    const at = Date.now();
    this.#lastTick = { at, tick };
    for (const listener of [...this.#tickListeners]) {
      try {
        listener(tick, at);
      } catch {
        // one consumer's bug does not stop the others
      }
    }
  }

  /** Closes the socket and forgets the attach, so the next call starts from the default port again. */
  close(): void {
    this.#epoch++;
    this.#connecting = undefined;
    this.#client?.close();
    this.#client = undefined;
    this.#everAttached = false;
    this.#screenshotNamed = undefined;
    this.#paused = false;
    this.#subscribed?.off();
    this.#subscribed = undefined;
    this.#lastTick = undefined;
    this.#tickListeners.clear();
    this.lock.reset();
    this.#install = undefined;
  }

  async #ensureClient(): Promise<AgentClient> {
    if (this.#client?.connected) return this.#client;
    if (this.#connecting) return this.#connecting;
    const epoch = this.#epoch;
    const job = (async () => {
      const client = new AgentClient({ port: this.port, timeoutMs: this.timeoutMs });
      try {
        await client.connect(1500);
      } catch (err) {
        client.close();
        throw err;
      }
      if (this.#epoch !== epoch) {
        client.close();
        throw new AgentClientError("closed", "agent session closed");
      }
      this.#client = this.#adopt(client);
      return client;
    })().finally(() => {
      if (this.#connecting === job) this.#connecting = undefined;
    });
    this.#connecting = job;
    return job;
  }

  /**
   * The game window's focus on the host desktop, for the agent's gate on polled input (`input.focus`). Sent now when
   * connected and again on every new connection. `undefined` stops reporting after telling the agent it is focused,
   * so a watcher that ends never leaves input blocked. Failures are ignored: the agent then keeps its last value,
   * which starts focused.
   */
  async setHostFocus(focused: boolean | undefined): Promise<void> {
    this.#hostFocused = focused;
    const client = this.#client;
    if (!client?.connected) return;
    const state = await client.call("input.focus" satisfies MethodName, { focused: focused ?? true }, { timeoutMs: METHODS["input.focus"].timeoutMs }).then(parseLockState, () => undefined);
    if (state) this.lock.update(state);
  }

  /** The desktop focus watcher's state; undefined when no window-mode game runs (Linux) or no game was launched. */
  focusWatch(): FocusWatchState | undefined {
    return this.#focusWatcher?.state();
  }

  /** Keep the focus watcher the input provider started. */
  setFocusWatcher(watcher: HostFocus): void {
    this.#focusWatcher = watcher;
  }

  /** Forget the focus watcher now; the returned promise settles once it has stopped. */
  stopFocusWatcher(): Promise<void> {
    const watcher = this.#focusWatcher;
    this.#focusWatcher = undefined;
    return watcher ? watcher.stop() : Promise.resolve();
  }

  /**
   * Every connection receives `lock` notifications, learns the watched host focus, and declares again the session lock
   * and running action this process held: the agent dropped them with the old connection, so a silent reconnect would
   * otherwise leave the game unlocked for the rest of the session.
   */
  #adopt(client: AgentClient): AgentClient {
    this.#screenshotNamed = undefined;
    client.on("lock", (params) => {
      const state = parseLockState(params);
      if (state) this.lock.update(state);
    });
    if (this.#hostFocused !== undefined) void client.call("input.focus" satisfies MethodName, { focused: this.#hostFocused }, { timeoutMs: METHODS["input.focus"].timeoutMs }).catch(() => undefined);
    const held = this.lock.reassert();
    if (held) {
      void client
        .call("input.lock" satisfies MethodName, held, { timeoutMs: METHODS["input.lock"].timeoutMs })
        .then(parseLockState, () => undefined)
        .then((state) => state && this.lock.update(state));
    }
    return client;
  }

  async #call<T>(method: MethodName, params?: unknown, options: { timeoutMs?: number } = {}): Promise<EngineResult<T>> {
    try {
      const client = await this.#ensureClient();
      const timeoutMs = options.timeoutMs ?? methodTimeout(method);
      const value = await client.call<T>(method, params, timeoutMs === undefined ? {} : { timeoutMs });
      return { ok: true, value };
    } catch (err) {
      return this.#failure(err);
    }
  }

  async #failure(err: unknown): Promise<EngineFailure> {
    if (err instanceof AgentRpcError) {
      // The agent says why in `error.data.message` ("no screen is open", "the chunk is not loaded"); the generic
      // JSON-RPC message alone ("invalid params") does not tell the caller what to change.
      const detail = (err.data as { message?: unknown } | undefined)?.message;
      const text = typeof detail === "string" && detail ? `${err.message}: ${detail}` : err.message;
      const failure: EngineFailure = { ok: false, code: err.code, reason: RPC_REASONS[err.code] ?? "rpc_error", message: text };
      if (failure.reason === "anchor_missing") {
        // The DLL puts the anchor in error.data. Older builds omit it, then take the only unresolved anchor from engine.status.
        const data = err.data as { anchor?: unknown } | undefined;
        const anchor = typeof data?.anchor === "string" ? data.anchor : await this.#missingAnchor();
        if (anchor) failure.anchor = anchor;
      }
      return failure;
    }
    if (err instanceof AgentClientError) {
      // A connected client that times out is not the same as no agent at all.
      const listening = this.#client?.connected === true;
      if (!listening && !this.#everAttached) {
        return {
          ok: false,
          code: -32000,
          reason: "not_attached",
          message: `no agent is listening on 127.0.0.1:${this.port} (${err.message}). Attach first with the game running`,
        };
      }
      return {
        ok: false,
        code: -32000,
        reason: err.kind === "closed" ? "disconnected" : err.kind,
        message: err.message,
      };
    }
    return { ok: false, code: -32000, reason: "protocol", message: errorMessage(err) };
  }

  /** One unresolved anchor is unambiguous. Several means the failing method's anchor cannot be named here. */
  async #missingAnchor(): Promise<string | undefined> {
    const client = this.#client;
    if (!client?.connected) return undefined;
    try {
      const raw = await client.call<Partial<EngineStatus> | undefined>("engine.status" satisfies MethodName, {}, { timeoutMs: 1000 });
      const missing = normalizeStatus(raw).missing;
      return missing.length === 1 ? missing[0] : undefined;
    } catch {
      return undefined;
    }
  }

  async settingsList(filter?: string): Promise<EngineResult<GameSetting[]>> {
    const trimmed = filter?.trim();
    const result = await this.#call<{ settings?: unknown }>("settings.list", trimmed ? { filter: trimmed } : {});
    if (!result.ok) return result;
    const raw = result.value?.settings;
    if (!Array.isArray(raw)) return malformed("settings.list", result.value);
    const settings = raw.map(parseSetting).filter((setting): setting is GameSetting => setting !== undefined);
    return { ok: true, value: settings.sort((a, b) => a.id.localeCompare(b.id)) };
  }

  /** `settings.get`: one option. An id the game does not know answers `invalid_params`. */
  async settingsGet(id: string): Promise<EngineResult<GameSetting>> {
    const key = id.trim();
    if (!key) return invalid("a setting id cannot be empty");
    const result = await this.#call<unknown>("settings.get", { id: key });
    if (!result.ok) return result;
    const setting = parseSetting(result.value);
    return setting ? { ok: true, value: setting } : malformed("settings.get", result.value);
  }

  /** `settings.set`: change an option now; the game applies it and saves it itself when it can. */
  async settingsSet(id: string, value: SettingValue): Promise<EngineResult<SettingEdit>> {
    const key = id.trim();
    if (!key) return invalid("a setting id cannot be empty");
    if (typeof value === "number" && !Number.isFinite(value)) return invalid("a setting value must be a finite number");
    let result = await this.#call<Record<string, unknown> | undefined>("settings.set", { id: key, value });
    // An on/off option takes true or false in the game and 0 or 1 in `options.txt`: accept both, as the file route does.
    if (!result.ok && result.reason === "invalid_params" && (value === 0 || value === 1) && /true or false/.test(result.message)) {
      result = await this.#call<Record<string, unknown> | undefined>("settings.set", { id: key, value: value === 1 });
    }
    if (!result.ok) return result;
    const raw = result.value;
    if (!raw || typeof raw.id !== "string" || raw.value === undefined) return malformed("settings.set", result.value);
    if (raw.saved !== undefined && typeof raw.saved !== "boolean") return malformed("settings.set", result.value);
    const before = raw.previous === undefined || raw.previous === null ? null : (settingValue(raw.previous) ?? null);
    const edit: SettingEdit = { id: raw.id, previous: before, value: settingValue(raw.value) ?? value };
    if (typeof raw.saved === "boolean") edit.saved = raw.saved;
    return { ok: true, value: edit };
  }

  /** `world.settings`: what the loaded level itself says. Needs a world, so `not_in_world` outside one. */
  async worldGet(): Promise<EngineResult<WorldState>> {
    const result = await this.#call<unknown>("world.settings", {});
    return result.ok ? { ok: true, value: normalizeWorld(result.value) } : result;
  }

  /**
   * `world.set`: difficulty, game type, game time, weather or game rules, applied the way the game applies them, in
   * the loaded world only when its level name is `world` (the agent refuses any other).
   */
  async worldSet(change: WorldChange, world: string): Promise<EngineResult<WorldState>> {
    const params = worldChangeParams(change);
    if (typeof params === "string") return invalid(params);
    const result = await this.#call<unknown>("world.set", { world, ...params });
    return result.ok ? { ok: true, value: normalizeWorld(result.value) } : result;
  }

  /**
   * `ui.screen`: the screen the game shows and the stack under it, in the game's own names (`start_screen`,
   * `play_screen`, `hud_screen`). Client main thread, no world needed, so it also answers in a menu.
   */
  async uiScreen(): Promise<EngineResult<UiScreen>> {
    const result = await this.#call<unknown>("ui.screen", {});
    if (!result.ok) return result;
    const screen = parseUiScreen(result.value);
    return screen ? { ok: true, value: screen } : malformed("ui.screen", result.value);
  }

  /**
   * `ui.controls`: the visible controls of the current screen, by name (`ui.press` takes it), type, client-pixel rect
   * and the label the player reads. An empty list when the UI tree is readable but this screen has no control.
   */
  async uiControls(filter?: string): Promise<EngineResult<UiControl[]>> {
    const trimmed = filter?.trim();
    const result = await this.#call<unknown>("ui.controls", trimmed ? { filter: trimmed } : {});
    if (!result.ok) return result;
    const controls = parseUiControls(result.value);
    return controls ? { ok: true, value: controls } : malformed("ui.controls", result.value);
  }

  async uiPress(name: string): Promise<EngineResult<unknown>> {
    const control = name.trim();
    if (!control) return invalid("a control name cannot be empty");
    return this.#call("ui.press", { name: control });
  }

  /**
   * `ui.key`: one key or chord (`ctrl+a`) through the game's own input path, so it lands without the game window being
   * in the foreground. `action` is a press (the default), a hold or a release. An agent that refuses the key name (its
   * key table knows fewer spellings, or takes one key per call) gets it again in the plainest spellings, a chord as its
   * keys one by one (modifiers down, the key, modifiers up); a name it still refuses fails with the names to use.
   */
  async uiKey(key: string, action?: UiKeyAction): Promise<EngineResult<unknown>> {
    const params = keyParams(key, action);
    if (typeof params === "string") return invalid(params);
    const sent = await this.#call<{ screen?: unknown }>("ui.key", params);
    if (!sent.ok) return sent.reason === "invalid_params" && refusesKeyName(sent.message) ? this.#keyOneByOne(key.trim(), action, sent) : sent;
    // On the chat screen the agent's Escape reaches the text box first, which only ends its editing; a player's
    // Escape closes the chat. A second Escape is sent only when the chat is still in front after the first had its
    // time (one more on any other screen would open the pause menu).
    if (key !== "Escape" || (action !== undefined && action !== "press") || sent.value?.screen !== CHAT_SCREEN) return sent;
    const closed = await this.#waitScreen((screen) => !screen.stack.includes(CHAT_SCREEN));
    if (closed.ok) return sent;
    const now = await this.uiScreen();
    return now.ok && now.value.name === CHAT_SCREEN ? this.#call("ui.key", params) : sent;
  }

  /** `uiKey`'s second try after the agent refused the name: plain spellings, a chord key by key. */
  async #keyOneByOne(chord: string, action: UiKeyAction | undefined, refused: EngineFailure): Promise<EngineResult<unknown>> {
    const withNames = (failure: EngineFailure): EngineFailure =>
      failure.reason === "invalid_params" && refusesKeyName(failure.message) ? { ...failure, message: `${failure.message}. Key names: ${UI_KEY_NAMES}` } : failure;
    const { modifiers, key } = chordSteps(chord);
    const edge = (name: string, edgeAction: UiKeyAction) => this.#call<unknown>("ui.key", { key: name, action: edgeAction });
    if (!modifiers.length) {
      if (plainKeyName(chord) === chord) return withNames(refused);
      const plain = await this.#call<unknown>("ui.key", { key, ...(action !== undefined ? { action } : {}) });
      return plain.ok ? plain : withNames(plain);
    }
    const held: string[] = [];
    const release = async () => {
      for (const name of held.reverse()) await edge(name, "up");
    };
    if (action !== "up") {
      for (const name of modifiers) {
        const down = await edge(name, "down");
        if (!down.ok) {
          await release();
          return withNames(down);
        }
        held.push(name);
      }
    } else held.push(...modifiers);
    const main = await this.#call<unknown>("ui.key", { key, action: action ?? "press" });
    // A held chord (`down`) keeps its modifiers down until the matching `up`; a failed key never leaves them held.
    if (action !== "down" || !main.ok) await release();
    return main.ok ? main : withNames(main);
  }

  async uiText(text: string): Promise<EngineResult<unknown>> {
    const params = textParams(text);
    if (typeof params === "string") return invalid(params);
    return this.#call("ui.text", params);
  }

  /** `ui.click`: a click on the current screen at client pixels, the same frame a screenshot shows. */
  async uiClick(x: number, y: number, button?: UiButton): Promise<EngineResult<unknown>> {
    const params = clickParams(x, y, button);
    if (typeof params === "string") return invalid(params);
    return this.#call("ui.click", params);
  }

  /** `ui.scroll`: the wheel at a point of the current screen, `delta` whole notches (positive up). */
  async uiScroll(x: number, y: number, delta: number): Promise<EngineResult<unknown>> {
    const params = scrollParams(x, y, delta);
    if (typeof params === "string") return invalid(params);
    return this.#call("ui.scroll", params);
  }

  /** The generic RPC entry for feature modules that parse their own methods (inventory, containers, crafting). */
  call<T>(method: MethodName, params?: unknown, options: { timeoutMs?: number } = {}): Promise<EngineResult<T>> {
    return this.#call<T>(method, params, options);
  }
}

/** Every PNG ends with this IEND chunk (zero length, type, CRC). The game writes the file in pieces. */
const PNG_END = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
/** Every JPEG ends with the EOI marker. */
const JPEG_END = Buffer.from([0xff, 0xd9]);

type PictureFormat = "png" | "jpeg";

function pictureFormat(file: string): PictureFormat | undefined {
  const lower = file.toLowerCase();
  if (lower.endsWith(".png")) return "png";
  if (lower.endsWith(".jpeg") || lower.endsWith(".jpg")) return "jpeg";
  return undefined;
}

/** True once `file` exists and ends with its format's end marker, i.e. the game finished writing it. */
async function pictureComplete(file: string, format: PictureFormat): Promise<boolean> {
  const end = format === "png" ? PNG_END : JPEG_END;
  let handle;
  try {
    handle = await open(file, "r");
    const { size } = await handle.stat();
    if (size < end.length) return false;
    const tail = Buffer.alloc(end.length);
    await handle.read(tail, 0, tail.length, size - tail.length);
    return tail.equals(end);
  } catch {
    return false;
  } finally {
    await handle?.close();
  }
}

/**
 * The galleries the game saves screenshots into: the account's `com.mojang/Screenshots` (the retail client keeps
 * `<id>/<uuid>.jpeg` there) and `screenshots` in the data folder (the world `photos` of other builds).
 */
function galleries(install: ClientInstall): string[] {
  const out = [join(install.appData, "screenshots")];
  if (install.userComMojang) out.unshift(join(install.userComMojang, "Screenshots"));
  return out;
}

/** Every PNG or JPEG under the galleries, as absolute paths. */
async function galleryPictures(galleries: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const gallery of galleries) {
    const entries = await readdir(gallery, { recursive: true }).catch(() => [] as string[]);
    for (const entry of entries) if (pictureFormat(entry)) out.add(join(gallery, entry));
  }
  return out;
}

/**
 * Polls for the screenshot: `direct` is the exact file, each gallery is searched recursively for the same file name.
 * With `before` (the game chose the name), the newest gallery PNG or JPEG not in that set is the picture instead.
 * Returns the first complete picture, or undefined when the wait runs out.
 */
async function findScreenshot(
  direct: string,
  galleries: string[],
  before?: Set<string>,
  sinceMs?: number,
): Promise<{ file: string; format: PictureFormat } | undefined> {
  const fileName = basename(direct);
  const directFormat = pictureFormat(direct);
  const deadline = Date.now() + SCREENSHOT_FILE_WAIT_MS;
  for (;;) {
    if (directFormat && (await pictureComplete(direct, directFormat))) return { file: direct, format: directFormat };
    const candidates: string[] = [];
    const fresh: { file: string; at: number }[] = [];
    const byName = before === undefined && sinceMs === undefined;
    for (const gallery of galleries) {
      const entries = await readdir(gallery, { recursive: true }).catch(() => [] as string[]);
      if (byName) {
        for (const entry of entries) if (basename(entry) === fileName) candidates.push(join(gallery, entry));
        continue;
      }
      for (const entry of entries) {
        if (!pictureFormat(entry)) continue;
        const file = join(gallery, entry);
        if (before?.has(file)) continue;
        const at = (await stat(file).catch(() => undefined))?.mtimeMs;
        if (at !== undefined && (sinceMs === undefined || before !== undefined || at >= sinceMs - 1000)) {
          fresh.push({ file, at });
        }
      }
    }
    fresh.sort((a, b) => b.at - a.at);
    candidates.push(...fresh.map((entry) => entry.file));
    for (const file of candidates) {
      const format = pictureFormat(file);
      if (format && (await pictureComplete(file, format))) return { file, format };
    }
    if (Date.now() >= deadline) return undefined;
    await sleep(250);
  }
}

/** Process-wide session used by the MCP tools and the CLI. */
export const engine = new EngineSession();
