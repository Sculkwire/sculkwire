<p align="center">
  <img src="assets/sculkwire.svg" width="112" alt="Sculkwire icon">
</p>

<h1 align="center">Sculkwire</h1>

<p align="center">An MCP server that lets coding agents build, validate, test and play Minecraft Bedrock add-ons.</p>

<p align="center">
  <a href="docs/tools.md">Tools</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="docs/client.md">Game Client Setup</a> ·
  <a href="docs/extensions.md">Extensions</a> ·
  <a href="#cli">CLI</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

Sculkwire gives your AI agent the Bedrock docs, a validator, a test server and the real game. The agent can write an add-on, check it, run it and watch it work.

## Features

- **Knowledge.** Looks up docs, Script API, components, commands, Molang, vanilla examples and changelogs for stable and preview.
- **Validation.** Reports each problem with its file, line and rule.
- **Test server.** Runs your packs and GameTests on a Bedrock Dedicated Server.
- **Live game.** Starts the real game in the background (silent, off your screen) with your packs, or works in a game you already opened. Reloads after edits, reads the content log and takes screenshots. Works on Windows and Linux.
- **In-world testing.** Reads entity components, dynamic properties, scores and raycasts; waits for a condition instead of sleeping (`wait_until`); reads what happened (`game_events`); saves a test start and puts the world back to it in one call (`scene_save`, `scene_reset`).
- **Player control.** The agent walks, finds paths, fights mobs, crafts, smelts, trades and works toward goals like a player, and respawns by itself after dying.
- **Game files.** Unpacks the vanilla packs from your installed game so you can search or compare them.
- **In-game agent.** An optional helper inside the game. It lets the agent run commands as the player, take screenshots, read inventories, use menus and crafting stations, and pause or step game time. It also reads the content log, entities and blocks from the game's memory when the helper pack or the log file is missing. See [In-Game Agent](docs/engine.md).
- **Extensions.** Add your own tools and commands. See [Extensions](docs/extensions.md).
- **Benchmarks.** `sculk bench` measures the agent's combat, movement, goal and task skills in the real game. See [Bench](docs/bench.md).

## MCP Tools

| Category | Tools |
|---|---|
| Knowledge | `docs_search`, `docs_read`, `api_lookup`, `component_lookup`, `command_lookup`, `molang_lookup`, `molang_eval`, `vanilla_example`, `vanilla_read`, `changelog_search`, `knowledge_versions` |
| Validation | `validate_pack`, `validate_file`, `pack_fix_versions` |
| Server | `bds_check`, `gametest_run`, `bds_session_start`, `bds_session_list`, `bds_session_command`, `bds_session_logs`, `bds_session_stop`, `script_profile` |
| Game | `game_launch`, `game_status`, `game_command`, `game_reload`, `game_log`, `game_screenshot`, `game_query`, `game_registry`, `wait_until`, `game_events`, `scene_save`, `scene_reset`, `scene_list`, `game_input`, `game_input_lock`, `game_ui`, `game_settings`, `world_settings`, `game_worlds`, `game_stop` |
| Player | `player_act`, `player_job`, `player_state`, `player_inventory` |
| Containers and Crafting | `container`, `craft`, `interact`, `screen` |
| Engine | `engine_attach`, `engine_status`, `engine_command`, `engine_player`, `engine_tick`, `engine_screenshot` |
| Game Files | `game_builds`, `game_vanilla_packs`, `game_extract_pack` |
| Setup | `sculkwire_version` |

The [tool reference](docs/tools.md) explains each tool and its inputs, the MCP prompts, and `SCULKWIRE_TOOLSETS`.

## Where the Game Runs

| Mode | How | What happens |
|---|---|---|
| Your world for the project | `game_launch {project}` | Enters your saved dev world, else the one of your worlds that already uses the project's packs, with the helper pack and your packs added after backing up its settings files; Save & Quit before the stop. On Linux the game runs in the background and muted; pass `display: "window"` to watch it. When no world is found it lists your worlds and asks which one to use: sculkwire never creates one |
| A world you choose | `game_worlds {action: "use", world}` once (or `userWorld` for one launch), then `game_launch` | The same, in the world you named |
| A game you opened | `game_launch` while the game runs | Attaches without restarting it. Commands, the content log and world reads work; `game_stop` only detaches and the game keeps running with its sound |

See [Game Client Setup](docs/client.md) for platforms and display modes.

## Quick Start

You need Node.js 22.18 or newer and git. Both install paths give you a `sculk` command and register sculkwire with your MCP client.

### Install With Your Agent

Paste this into your AI agent harness:

```text
Install the sculkwire MCP server: clone https://github.com/Sculkwire/sculkwire.git and follow the "Agent Install" steps in its docs/install.md.
```

The agent installs sculkwire, registers it and runs `sculk doctor`.

### Install With a Script

Linux and macOS:

```sh
git clone https://github.com/Sculkwire/sculkwire.git
cd sculkwire
./install.sh
```

Windows (Windows PowerShell 5.1 or PowerShell 7):

```powershell
git clone https://github.com/Sculkwire/sculkwire.git
cd sculkwire
.\install.ps1
```

The installer asks which MCP clients to register with.

`--yes` (`-Yes` in PowerShell) skips the question. Other options are in [Install and Update](docs/install.md#installers).

Or install in one line:

```sh
curl -fsSL https://raw.githubusercontent.com/Sculkwire/sculkwire/main/install.sh | sh
```

```powershell
irm https://raw.githubusercontent.com/Sculkwire/sculkwire/main/install.ps1 | iex
```

Run `sculk doctor` any time. It lists each problem on your machine with a fix.

### Manual Setup

To run from a git checkout, run `npm install` in the clone and add this to your MCP client config:

```json
{
  "mcpServers": {
    "sculkwire": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/sculkwire/src/cli.ts", "mcp"]
    }
  }
}
```

A git checkout never updates itself.

The first knowledge request downloads docs and samples. This takes about a minute. Run `sculk knowledge update` to do it ahead of time.

## Updating

- An installed sculkwire updates itself, at most once a day, in the background.
- The new version starts with your next session.
- Docs, typings, samples and the test server also update on their own. Offline, the last copy keeps working.

```sh
sculk update --check            # Show whether a newer release exists
sculk update                    # Install the newest release now
sculk update --rollback         # Switch back to the version before the last update
sculk update --channel off      # No automatic updates (release and main are the other channels)
```

Details are in [Install and Update](docs/install.md#updates).

## Requirements

| Feature | Requirement |
|---|---|
| Knowledge and validation | Node.js 22.18 or newer |
| Test server | Windows or Linux x64. You accept the [Minecraft EULA](https://www.minecraft.net/eula) |
| Game client | Minecraft Bedrock for PC (GDK). Linux also needs gamescope and xdotool, and `pactl` (PipeWire or PulseAudio) to mute a background game. See [Game Client Setup](docs/client.md) |
| In-game agent (optional) | The game running. sculkwire downloads the helper, or builds it if you have Rust. See [In-Game Agent](docs/engine.md) |
| Game files | An installed PC (GDK) copy of the game. See [Game Client Setup](docs/client.md) |

## CLI

Most tools also have a command; `sculk --help` lists them. Installed, the command is `sculk`. In a git checkout, use `node src/cli.ts` instead.

Tools that work on state the MCP server keeps between calls have no command: `bds_session_*`, `script_profile`, `game_launch` and the tools on the client it launched (`game_command`, `game_reload`, `game_query`, `game_registry`, `game_screenshot`, `game_input`, `wait_until`, `game_events`, `scene_save`, `scene_reset`, `scene_list`, `player_act`, `player_job`, `player_state`). `sculk game check` runs a whole launch in one command instead. `command_lookup`, `molang_lookup`, `vanilla_example` and unsaved-text `validate_file` have no command either (`sculk validate <file>` validates a single file on disk).

```sh
sculk validate path/to/addon            # Exit code 1 when errors are found
sculk validate fix-versions path/to/addon --apply   # Raise outdated min_engine_version and module versions
sculk bds gametest path/to/addon        # Run GameTests
sculk game check path/to/addon --screenshot shot.png
sculk game worlds --use "My World"      # Launch into your own world from now on
sculk api Entity.applyDamage
sculk molang 'math.sin(q.anim_time * 90)' -q anim_time=0.5
sculk bench combat --runs 3             # Measure the player skills
sculk doctor                            # Check the machine
sculk --help                            # List all commands
```

With the game running, these commands use the in-game agent. Each prints JSON.

```sh
sculk engine attach                     # Load the in-game agent and print its status
sculk engine status|command|tick|screenshot|player
sculk game lock [on|off|auto]           # Keep your input out of the game; F9 takes over
sculk game settings [list|get <id>|set <id> <value>]
sculk world settings [get|set ...]
sculk game ui [screen|controls|press|key|text|click|scroll]
sculk player inventory
sculk container get <x> <y> <z>
sculk craft match|run
sculk interact block <x> <y> <z> | interact entity <id>
sculk screen state|move|act|close
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, checks and where new code goes. Work on the in-game agent starts with [Reverse Engineering the Game](docs/reverse-engineering.md).

## Data Sources

- Vanilla samples, `@minecraft/*` typings, Microsoft Learn docs, changelogs and Bedrock Dedicated Server are downloaded into your local cache.
- [rockide/schemas](https://github.com/rockide/schemas) by the Rockide project provides the JSON schemas used by the validator and `component_lookup`.
- Packs unpacked from your installed game stay in your local cache.
- The icon is a pixel-art sculk block with a glowing pixel [Model Context Protocol](https://github.com/modelcontextprotocol/modelcontextprotocol) mark above it.
- The social preview image (`assets/social-preview.png`) is set in [Departure Mono](https://github.com/rektdeckard/departure-mono) by Helena Zhang (SIL Open Font License).

## License

MIT, see [LICENSE](LICENSE).

NOT AN OFFICIAL MINECRAFT PRODUCT. NOT APPROVED BY OR ASSOCIATED WITH MOJANG OR MICROSOFT.
