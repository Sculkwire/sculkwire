import { ExitCode } from "./diagnostic.ts";
import { PrerequisiteError, UsageError } from "./errors.ts";

/**
 * Contract for CLI command groups. Each feature exports `commands: CliCommand[]` from `src/<feature>/cli.ts`;
 * `src/cli.ts` dispatches `sculk <name> ...args` to the matching command.
 */
export interface CliCommand {
  /** Single word or `group sub` form, e.g. `validate`, `knowledge update`. */
  name: string;
  summary: string;
  /** Returns a process exit code from `ExitCode`. Writes machine output to stdout, progress to stderr. */
  run(args: string[]): Promise<number>;
}

/** One line of machine output on stdout. */
export function out(text: string): void {
  process.stdout.write(`${text}\n`);
}

/** One line of progress or error text on stderr. */
export function err(text: string): void {
  process.stderr.write(`${text}\n`);
}

/** Node's `parseArgs` rejects a bad command line (unknown option, missing value) with an `ERR_PARSE_ARGS_*` code. */
function isArgsError(error: unknown): error is Error {
  return error instanceof Error && "code" in error && typeof error.code === "string" && error.code.startsWith("ERR_PARSE_ARGS_");
}

/**
 * Runs an entry point's `main` and sets the exit code it returns. A thrown `UsageError`, `PrerequisiteError` or bad
 * command line (`parseArgs`) prints its message, anything else its stack, on stderr; all exit with `ExitCode.usage`.
 */
export function runMain(main: () => Promise<number>): Promise<void> {
  return main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      const usage = error instanceof UsageError || error instanceof PrerequisiteError || isArgsError(error);
      err(usage ? error.message : error instanceof Error ? (error.stack ?? error.message) : String(error));
      process.exitCode = ExitCode.usage;
    },
  );
}
