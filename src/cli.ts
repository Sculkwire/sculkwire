#!/usr/bin/env node
import { backgroundDownloadsAllowed, exitAfterGrace } from "./core/background.ts";
import { runMain, type CliCommand } from "./core/cli.ts";
import { ExitCode } from "./core/diagnostic.ts";
import { VERSION } from "./core/meta.ts";

function usage(commands: readonly CliCommand[]): string {
  const width = Math.max(...commands.map((c) => c.name.length));
  return [
    `sculk ${VERSION}: Minecraft Bedrock add-on development toolkit`,
    "",
    "Usage: sculk <command> [args]",
    "",
    ...commands.map((c) => `  ${c.name.padEnd(width)}  ${c.summary}`),
  ].join("\n");
}

/** Longest command name that prefixes argv wins, so `knowledge update` beats `knowledge`; a built-in wins a tie. */
function resolve(commands: readonly CliCommand[], argv: string[]): { command: CliCommand; rest: string[] } | undefined {
  let best: { command: CliCommand; rest: string[] } | undefined;
  for (const command of commands) {
    const words = command.name.split(" ");
    if (words.every((w, i) => argv[i] === w) && (!best || words.length > best.command.name.split(" ").length)) {
      best = { command, rest: argv.slice(words.length) };
    }
  }
  return best;
}

/**
 * Lazy-load the CLI module (and any wiring it needs) for built-in command groups that do not depend on extensions,
 * so short-lived commands skip importing the MCP SDK, client/engine runtime and extensions. Anything unmatched falls
 * through to loading every built-in feature and extension.
 */
async function lazyGroup(head: string | undefined): Promise<readonly CliCommand[] | undefined> {
  switch (head) {
    case "update":
      return (await import("./update/cli.ts")).commands;
    case "setup":
    case "doctor":
      return (await import("./setup/cli.ts")).commands;
    case "gamefiles":
      return (await import("./gamefiles/cli.ts")).commands;
    case "docs":
    case "api":
    case "component":
    case "changelog":
    case "molang":
    case "vanilla":
      return (await import("./knowledge/cli.ts")).commands;
    case "knowledge": {
      const [{ commands }, { registerStoreSource }, { bdsStoreSource }] = await Promise.all([
        import("./knowledge/cli.ts"),
        import("./knowledge/store.ts"),
        import("./runtime/bds/store.ts"),
      ]);
      registerStoreSource(bdsStoreSource);
      return commands;
    }
    case "validate": {
      const [{ commands }, { useKnowledgeProviders }] = await Promise.all([
        import("./validate/cli.ts"),
        import("./validate/providers.ts"),
      ]);
      useKnowledgeProviders();
      return commands;
    }
    case "bds":
      return (await import("./runtime/bds/cli.ts")).commands;
    default:
      return undefined;
  }
}

async function allCommands(): Promise<{ commands: CliCommand[]; wireFeatures: () => void }> {
  const [{ FEATURES, wireFeatures }, { loadExtensions }] = await Promise.all([
    import("./features.ts"),
    import("./extensions/index.ts"),
  ]);
  const builtin: CliCommand[] = [
    {
      name: "mcp",
      summary: "Run the MCP server over stdio",
      async run() {
        const { serveStdio } = await import("./mcp/server.ts");
        await serveStdio();
        return ExitCode.ok;
      },
    },
    ...FEATURES.flatMap((feature) => feature.commands ?? []),
  ];
  // Built-in commands, then every installed extension's (`src/extensions/`).
  return { commands: [...builtin, ...(await loadExtensions()).flatMap((ext) => ext.commands ?? [])], wireFeatures };
}

async function main(argv: string[]): Promise<number> {
  if (argv[0] === "--version" || argv[0] === "-v") {
    process.stdout.write(`${VERSION}\n`);
    return ExitCode.ok;
  }
  if (argv[0] === "mcp" && argv.length === 1) {
    const { serveStdio } = await import("./mcp/server.ts");
    await serveStdio();
    return ExitCode.ok;
  }
  if (argv.length > 0 && argv[0] !== "-h" && argv[0] !== "--help" && argv[0] !== "help") {
    const group = await lazyGroup(argv[0]);
    if (group) {
      const hit = resolve(group, argv);
      if (hit) return hit.command.run(hit.rest);
    }
  }
  const { commands, wireFeatures } = await allCommands();
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help" || argv[0] === "help") {
    process.stdout.write(`${usage(commands)}\n`);
    return ExitCode.ok;
  }
  const hit = resolve(commands, argv);
  if (!hit) {
    process.stderr.write(`unknown command: ${argv.join(" ")}\n\n${usage(commands)}\n`);
    return ExitCode.usage;
  }
  wireFeatures();
  return hit.command.run(hit.rest);
}

runMain(() => main(process.argv.slice(2)))
  // A short-lived command does not wait for background metadata refreshes; `sculk mcp` keeps running.
  .finally(() => {
    if (!backgroundDownloadsAllowed()) exitAfterGrace();
  });
