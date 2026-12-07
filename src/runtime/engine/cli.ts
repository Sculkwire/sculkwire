/**
 * `sculk engine ...`: the in-game agent from a shell. Machine output is JSON on stdout, human hints on stderr.
 * Exit codes are the shared ones: 0 success, 1 the agent reported a failure, 2 usage or a missing prerequisite.
 */
import { err, type CliCommand } from "../../core/cli.ts";
import { ExitCode } from "../../core/diagnostic.ts";
import { UsageError } from "../../core/errors.ts";
import { isPlainObject } from "../../core/json.ts";
import { DIFFICULTIES, GAME_TYPES, type Difficulty, type GameType } from "../../gamefiles/worlds.ts";
import {
  attempt,
  failed,
  helpIfRequested,
  oneShot,
  parseBoolOption,
  parseCommandLine,
  parseIntArg,
  parseNumberArg,
  prerequisite,
  printJson,
  stringOption,
} from "./cliutil.ts";
import type { EngineDeps } from "./deps.ts";
import { defaultScreenshotPath, engine, type EngineTickArgs, type SettingValue, type WorldChange } from "./engine.ts";
import { inventoryCommands } from "./inventory.ts";
import { KEYBOARD_LOCK_NOTE, LOCK_MODES, lockText, type LockMode } from "./lock.ts";
import { changeText, getSetting, listSettings, numberIn, setSetting } from "./settings.ts";
import { UI_BUTTONS, UI_KEY_ACTIONS, uiControlsText, uiScreenText, type UiButton, type UiKeyAction } from "./ui.ts";
import { workstationCommands } from "./workstation.ts";
import { getWorldSettings, setWorldSettings } from "./world.ts";

/** A command-line value: `true`/`false`, a number, or the text itself. */
function valueOf(text: string): SettingValue {
  if (/^(true|false)$/i.test(text)) return text.toLowerCase() === "true";
  return numberIn(text) ?? text;
}

const attach: CliCommand = {
  name: "engine attach",
  summary: "Build the agent DLL, inject it into the running game and print engine status",
  async run(args) {
    const help = helpIfRequested(args, "usage: sculk engine attach", this.summary);
    if (help !== undefined) return help;
    return oneShot(async () => {
      const parsed = parseCommandLine(args);
      if (!parsed) return ExitCode.usage;
      if (parsed.positionals.length) {
        err("engine attach takes no arguments");
        return ExitCode.usage;
      }
      try {
        printJson(await engine.attach());
        return ExitCode.ok;
      } catch (e) {
        return prerequisite(e);
      }
    });
  },
};

const status: CliCommand = {
  name: "engine status",
  summary: "Engine status of the in-game agent (connects to an agent that is already listening)",
  async run(args) {
    const help = helpIfRequested(args, "usage: sculk engine status", this.summary);
    if (help !== undefined) return help;
    return oneShot(async () => {
      const parsed = parseCommandLine(args);
      if (!parsed) return ExitCode.usage;
      if (parsed.positionals.length) {
        err("engine status takes no arguments");
        return ExitCode.usage;
      }
      const result = await engine.status();
      if (!result.ok) return failed(result);
      printJson(result.value);
      return ExitCode.ok;
    });
  },
};

const command: CliCommand = {
  name: "engine command",
  summary: "Run a command in the game through the agent: engine command <command>",
  async run(args) {
    const help = helpIfRequested(args, "usage: sculk engine command <command>", this.summary);
    if (help !== undefined) return help;
    return oneShot(async () => {
      const parsed = parseCommandLine(args);
      if (!parsed) return ExitCode.usage;
      const line = parsed.positionals.join(" ").trim();
      if (!line) {
        err("usage: sculk engine command <command>");
        return ExitCode.usage;
      }
      const result = await engine.command(line);
      if (!result.ok) return failed(result);
      printJson(result.value);
      return result.value.success === false ? ExitCode.findings : ExitCode.ok;
    });
  },
};

const tick: CliCommand = {
  name: "engine tick",
  summary: "Pause, resume, step or rescale game time: engine tick --pause | --resume | --step N | --scale X",
  async run(args) {
    const help = helpIfRequested(args, "usage: sculk engine tick --pause | --resume | --step N | --scale X", this.summary);
    if (help !== undefined) return help;
    return oneShot(async () => {
      const parsed = parseCommandLine(args, { pause: { type: "boolean" }, resume: { type: "boolean" }, step: { type: "string" }, scale: { type: "string" } });
      if (!parsed) return ExitCode.usage;
      if (parsed.positionals.length) {
        err("engine tick takes flags only");
        return ExitCode.usage;
      }
      const { values } = parsed;
      const given = [
        values.pause === true,
        values.resume === true,
        typeof values.step === "string",
        typeof values.scale === "string",
      ].filter(Boolean).length;
      if (given !== 1) {
        err("give exactly one of --pause, --resume, --step N or --scale X");
        return ExitCode.usage;
      }
      let tickArgs: EngineTickArgs;
      if (values.pause === true) tickArgs = { pause: true };
      else if (values.resume === true) tickArgs = { pause: false };
      else if (typeof values.step === "string") tickArgs = { step: parseIntArg(values.step, "--step", { min: 1, max: 600 }) };
      else {
        const scale = parseNumberArg(values.scale as string, "--scale");
        if (scale <= 0) throw new UsageError(`--scale must be a positive number, got ${scale}`);
        tickArgs = { scale };
      }
      const result = await engine.tick(tickArgs);
      if (!result.ok) return failed(result);
      printJson(result.value);
      return ExitCode.ok;
    });
  },
};

const screenshot: CliCommand = {
  name: "engine screenshot",
  summary: "Ask the game for a screenshot through the agent: engine screenshot [path]",
  async run(args) {
    const help = helpIfRequested(args, "usage: sculk engine screenshot [path]", this.summary);
    if (help !== undefined) return help;
    return oneShot(async () => {
      const parsed = parseCommandLine(args);
      if (!parsed) return ExitCode.usage;
      if (parsed.positionals.length > 1) {
        err("usage: sculk engine screenshot [path]");
        return ExitCode.usage;
      }
      const result = await engine.screenshot(parsed.positionals[0] ?? defaultScreenshotPath());
      if (!result.ok) return failed(result);
      printJson(result.value);
      return ExitCode.ok;
    });
  },
};

const player: CliCommand = {
  name: "engine player",
  summary: "Local player position and rotation, read from the engine through the agent",
  async run(args) {
    const help = helpIfRequested(args, "usage: sculk engine player", this.summary);
    if (help !== undefined) return help;
    return oneShot(async () => {
      const parsed = parseCommandLine(args);
      if (!parsed) return ExitCode.usage;
      if (parsed.positionals.length) {
        err("engine player takes no arguments");
        return ExitCode.usage;
      }
      const result = await engine.playerState();
      if (!result.ok) return failed(result);
      printJson(result.value);
      return ExitCode.ok;
    });
  },
};

const lock: CliCommand = {
  name: "game lock",
  summary:
    "Input lock while the agent plays: game lock [on|off|auto] [--camera-gate on|off] (no argument prints the state). F9 in the game toggles",
  async run(args) {
    const usage = "usage: sculk game lock [on|off|auto] [--camera-gate on|off]";
    const help = helpIfRequested(args, usage, this.summary);
    if (help !== undefined) return help;
    return oneShot(async () => {
      const parsed = parseCommandLine(args, { "camera-gate": { type: "string" } });
      if (!parsed) return ExitCode.usage;
      const [mode, ...rest] = parsed.positionals;
      if (rest.length || (mode !== undefined && !LOCK_MODES.includes(mode as LockMode))) {
        err(usage);
        return ExitCode.usage;
      }
      const cameraGateText = stringOption(parsed, "camera-gate");
      const cameraGate = cameraGateText === undefined ? undefined : parseBoolOption(cameraGateText, "--camera-gate");
      const result = await engine.lock.request(mode as LockMode | undefined, cameraGate !== undefined ? { cameraGate } : {});
      if (!result.ok) {
        if (result.reason === "not_attached") err(KEYBOARD_LOCK_NOTE);
        return failed(result);
      }
      printJson(result.value);
      err(lockText(result.value));
      return ExitCode.ok;
    });
  },
};

const gameSettings: CliCommand = {
  name: "game settings",
  summary: "Read or change the game's options: game settings [list|get <id>|set <id> <value>] [--filter x]",
  async run(args) {
    const help = helpIfRequested(args, "usage: sculk game settings [list|get <id>|set <id> <value>] [--filter x]", this.summary);
    if (help !== undefined) return help;
    return oneShot(async () => {
      const parsed = parseCommandLine(args, { filter: { type: "string" } });
      if (!parsed) return ExitCode.usage;
      const [action, ...rest] = parsed.positionals;
      const filter = stringOption(parsed, "filter");
      if (action === undefined || action === "list") {
        if (rest.length) {
          err("usage: sculk game settings [list] [--filter x]");
          return ExitCode.usage;
        }
        const result = await attempt(() => listSettings(filter));
        if ("code" in result) return result.code;
        printJson(result.value);
        return ExitCode.ok;
      }
      if (action === "get") {
        const [id, ...extra] = rest;
        if (!id || extra.length) {
          err("usage: sculk game settings get <id>");
          return ExitCode.usage;
        }
        const result = await attempt(() => getSetting(id));
        if ("code" in result) return result.code;
        printJson(result.value);
        return ExitCode.ok;
      }
      if (action === "set") {
        const [id, value, ...extra] = rest;
        if (!id || value === undefined || extra.length) {
          err("usage: sculk game settings set <id> <value>");
          return ExitCode.usage;
        }
        const result = await attempt(() => setSetting(id, valueOf(value)));
        if ("code" in result) return result.code;
        printJson(result.value);
        err(changeText(result.value));
        return ExitCode.ok;
      }
      err(`unknown action ${action}; usage: sculk game settings [list|get <id>|set <id> <value>] [--filter x]`);
      return ExitCode.usage;
    });
  },
};

function worldSettingsCommand(deps: EngineDeps): CliCommand {
  return {
    name: "world settings",
    summary:
      "Read or change the world sculkwire entered or attached to, or the saved dev world: world settings [get] [--world name] | world settings set [--world name] [--difficulty d] " +
      "[--game-type t] [--time n] [--gamerule k=v]... [--weather clear|rain|thunder]",
    async run(args) {
      const help = helpIfRequested(
        args,
        "usage: sculk world settings [get] [--world name] | sculk world settings set [--world name] [--difficulty d] [--game-type t] [--time n] [--gamerule k=v]... [--weather clear|rain|thunder]",
        this.summary,
      );
      if (help !== undefined) return help;
      return oneShot(async () => {
        const parsed = parseCommandLine(args, {
          world: { type: "string" },
          difficulty: { type: "string" },
          "game-type": { type: "string" },
          time: { type: "string" },
          gamerule: { type: "string", multiple: true },
          weather: { type: "string" },
        });
        if (!parsed) return ExitCode.usage;
        const [action = "get", ...rest] = parsed.positionals;
        const worldFlag = stringOption(parsed, "world");
        if (rest.length || (action !== "get" && action !== "set")) {
          err("usage: sculk world settings [get|set ...] [--world name]");
          return ExitCode.usage;
        }
        if (action === "get") {
          const result = await attempt(() => getWorldSettings(worldFlag, deps.script));
          if ("code" in result) return result.code;
          printJson(result.value);
          return ExitCode.ok;
        }
        const change: WorldChange = {};
        const difficulty = stringOption(parsed, "difficulty");
        if (difficulty !== undefined && !(difficulty in DIFFICULTIES)) {
          err(`--difficulty must be one of ${Object.keys(DIFFICULTIES).join(", ")}`);
          return ExitCode.usage;
        }
        if (difficulty !== undefined) change.difficulty = difficulty as Difficulty;
        const gameType = stringOption(parsed, "game-type");
        if (gameType !== undefined && !(GAME_TYPES as readonly string[]).includes(gameType)) {
          err(`--game-type must be one of ${GAME_TYPES.join(", ")}`);
          return ExitCode.usage;
        }
        if (gameType !== undefined) change.gameType = gameType as GameType;
        const timeText = stringOption(parsed, "time");
        if (timeText !== undefined) {
          change.time = parseIntArg(timeText, "--time", { min: 0, max: 24000 });
        }
        const raw = parsed.values.gamerule;
        const rules = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
        if (rules.length) {
          const gamerules: Record<string, boolean | number> = {};
          for (const entry of rules) {
            const at = entry.indexOf("=");
            const name = at > 0 ? entry.slice(0, at) : "";
            const value = at > 0 ? valueOf(entry.slice(at + 1)) : "";
            if (!name || typeof value === "string") {
              err(`--gamerule needs name=value with true, false or a number, got ${entry}`);
              return ExitCode.usage;
            }
            gamerules[name] = value;
          }
          change.gamerules = gamerules;
        }
        const weather = stringOption(parsed, "weather");
        if (weather === "clear") change.weather = { rain: false, lightning: false };
        else if (weather === "rain") change.weather = { rain: true, lightning: false };
        else if (weather === "thunder") change.weather = { rain: true, lightning: true };
        else if (weather !== undefined) {
          err("--weather must be clear, rain or thunder");
          return ExitCode.usage;
        }
        if (Object.keys(change).length === 0) {
          err("give at least one of --difficulty, --game-type, --time, --gamerule or --weather");
          return ExitCode.usage;
        }
        const result = await attempt(() => setWorldSettings(change, worldFlag, deps.script));
        if ("code" in result) return result.code;
        printJson(result.value);
        return ExitCode.ok;
      });
    },
  };
}

/** The agent's own answer to a `ui.*` input (`route`, `sent`, `pending`, the screen it went to), kept in the output. */
function answer(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {};
}

const gameUi: CliCommand = {
  name: "game ui",
  summary:
    "Menus and screens through the agent: game ui [screen|controls [filter]|press <name>|key <key> [--action down|up]|" +
    "text <text>|click <x> <y> [--button right]|scroll <x> <y> <delta>]",
  async run(args) {
    const usage =
      "usage: sculk game ui [screen|controls [filter]|press <name>|key <key> [--action down|up]|text <text>|" +
      "click <x> <y> [--button right]|scroll <x> <y> <delta>]";
    const help = helpIfRequested(args, usage, this.summary);
    if (help !== undefined) return help;
    return oneShot(async () => {
      const parsed = parseCommandLine(args, { action: { type: "string" }, button: { type: "string" }, filter: { type: "string" } });
      if (!parsed) return ExitCode.usage;
      const [action = "screen", ...rest] = parsed.positionals;
      const flag = (name: "action" | "button" | "filter"): string | undefined => stringOption(parsed, name);
      if (action === "screen") {
        if (rest.length) {
          err(usage);
          return ExitCode.usage;
        }
        const result = await attempt(() => engine.uiScreen());
        if ("code" in result) return result.code;
        printJson(result.value);
        err(uiScreenText(result.value));
        return ExitCode.ok;
      }
      if (action === "controls") {
        const filter = flag("filter") ?? rest.join(" ").trim();
        const result = await attempt(() => engine.uiControls(filter || undefined));
        if ("code" in result) return result.code;
        printJson(result.value);
        err(uiControlsText(result.value, filter || undefined));
        return ExitCode.ok;
      }
      if (action === "press") {
        if (rest.length !== 1) {
          err(usage);
          return ExitCode.usage;
        }
        const name = rest[0] as string;
        const result = await attempt(() => engine.locked(() => engine.uiPress(name)));
        if ("code" in result) return result.code;
        printJson({ ok: true, pressed: name });
        return ExitCode.ok;
      }
      if (action === "key") {
        const key = rest.join(" ").trim();
        const keyAction = flag("action");
        if (!key || (keyAction !== undefined && !(UI_KEY_ACTIONS as readonly string[]).includes(keyAction))) {
          err(usage);
          return ExitCode.usage;
        }
        const result = await attempt(() => engine.locked(() => engine.uiKey(key, keyAction as UiKeyAction | undefined)));
        if ("code" in result) return result.code;
        printJson({ ok: true, key, ...(keyAction ? { keyAction } : {}), ...answer(result.value) });
        return ExitCode.ok;
      }
      if (action === "text") {
        const text = rest.join(" ");
        if (!text) {
          err(usage);
          return ExitCode.usage;
        }
        const result = await attempt(() => engine.locked(() => engine.uiText(text)));
        if ("code" in result) return result.code;
        printJson({ ok: true, typed: text.length, ...answer(result.value) });
        return ExitCode.ok;
      }
      if (action === "click") {
        const [xText, yText, ...extra] = rest;
        const button = flag("button");
        if (xText === undefined || yText === undefined || extra.length || (button !== undefined && !(UI_BUTTONS as readonly string[]).includes(button))) {
          err(usage);
          return ExitCode.usage;
        }
        const x = parseNumberArg(xText, "x");
        const y = parseNumberArg(yText, "y");
        const result = await attempt(() => engine.locked(() => engine.uiClick(x, y, button as UiButton | undefined)));
        if ("code" in result) return result.code;
        printJson({ ok: true, click: { x, y, button: button ?? "left" }, ...answer(result.value) });
        return ExitCode.ok;
      }
      if (action === "scroll") {
        const [xText, yText, deltaText, ...extra] = rest;
        if (xText === undefined || yText === undefined || deltaText === undefined || extra.length) {
          err(usage);
          return ExitCode.usage;
        }
        const x = parseNumberArg(xText, "x");
        const y = parseNumberArg(yText, "y");
        const delta = parseIntArg(deltaText, "delta");
        const result = await attempt(() => engine.locked(() => engine.uiScroll(x, y, delta)));
        if ("code" in result) return result.code;
        printJson({ ok: true, scroll: { x, y, delta }, ...answer(result.value) });
        return ExitCode.ok;
      }
      err(`unknown action ${action}; ${usage}`);
      return ExitCode.usage;
    });
  },
};

export function commands(deps: EngineDeps): CliCommand[] {
  return [
    attach,
    status,
    command,
    tick,
    screenshot,
    player,
    lock,
    gameSettings,
    worldSettingsCommand(deps),
    gameUi,
    ...inventoryCommands(deps.script),
    ...workstationCommands,
  ];
}