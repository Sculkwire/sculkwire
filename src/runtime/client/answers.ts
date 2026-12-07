/** How client tools word what they return: a batch of commands, and a query answer too long to show as text. */
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { oneLine } from "../../core/mcp.ts";
import { errorMessage } from "../../core/errors.ts";
import { dataDir } from "../../core/paths.ts";
import type { CommandOutput } from "./bridge.ts";

/**
 * Remove the oldest regular files in `dir` beyond `keep` (by mtime, oldest first), ignoring errors so cleanup never
 * interrupts a caller. Used fire-and-forget for auto-generated screenshots and query overflow files.
 */
export async function pruneDir(dir: string, keep = 50): Promise<void> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const files = entries.filter((e) => e.isFile());
    const limit = Math.max(0, keep);
    if (files.length <= limit) return;
    const stamped = await Promise.all(
      files.map(async (e) => {
        const path = join(dir, e.name);
        const mtimeMs = await stat(path).then((s) => s.mtimeMs, () => 0);
        return { path, name: e.name, mtimeMs };
      }),
    );
    stamped.sort((a, b) => a.mtimeMs - b.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const drop = stamped.slice(0, stamped.length - limit);
    await Promise.all(drop.map((f) => rm(f.path, { force: true }).catch(() => undefined)));
  } catch {
    // Best-effort cleanup: a missing or racing directory never fails the caller.
  }
}

/** One command of a batch: the bridge's answer, or (no `via`) why it could not be sent. */
export type BatchCommandOutput = Omit<CommandOutput, "via"> & { via?: CommandOutput["via"]; error?: string };

export interface CommandBatch {
  text: string;
  structured: { ok: boolean; results: BatchCommandOutput[]; succeeded: number; failed: number };
}

/** Format a finished list of batch command outputs into the shared `CommandBatch` shape. */
export function formatCommandBatch(results: BatchCommandOutput[]): CommandBatch {
  const lines = results.map((r) =>
    r.via !== undefined
      ? `${r.ok ? "ok" : "failed"} via ${r.via}: ${oneLine(r.output.join("\n")) || "(no output)"}`
      : `failed: ${oneLine(r.error ?? "failed")}`,
  );
  const succeeded = results.filter((r) => r.ok).length;
  const failed = results.length - succeeded;
  return {
    text: [`${succeeded} of ${results.length} command(s) ok`, ...lines].join("\n"),
    structured: { ok: failed === 0, results, succeeded, failed },
  };
}

/**
 * Run `commands` one after another through `run`, never stopping at a failed one. A command that throws is reported
 * as failed with the error; when every one throws (no game, no channel) that first error is thrown instead.
 */
export async function runCommandBatch(commands: readonly string[], run: (line: string) => Promise<CommandOutput>): Promise<CommandBatch> {
  const results: BatchCommandOutput[] = [];
  let firstError: unknown;
  let thrown = 0;
  for (const command of commands) {
    try {
      results.push(await run(command));
    } catch (err) {
      thrown++;
      firstError ??= err;
      results.push({ command, ok: false, output: [], error: errorMessage(err) });
    }
  }
  if (thrown === commands.length && firstError !== undefined) throw firstError;
  return formatCommandBatch(results);
}

/**
 * Largest `game_query` radius: what the helper pack reads entities within (`ENTITY_RADIUS_MAX` in its main.js, which
 * only finds entities in loaded chunks). Block scans stay at the pack's own cube cap of 16.
 */
export const QUERY_RADIUS_MAX = 1024;

/** Longest query answer shown whole as text; a longer one is summarised and written to a file. */
export const QUERY_TEXT_MAX = 4000;

/** What the answer holds, in a few words: its item count, or the size of each list in it. */
function querySize(result: unknown): string {
  if (Array.isArray(result)) return `${result.length} item(s)`;
  if (result && typeof result === "object") {
    const entries = Object.entries(result);
    const lists = entries.filter(([, v]) => Array.isArray(v)).map(([k, v]) => `${(v as unknown[]).length} ${k}`);
    return lists.length ? lists.join(", ") : `${entries.length} field(s)`;
  }
  return "a single value";
}

/** Monotonic suffix so concurrent or same-millisecond query overflow files never collide. */
let queryFileSeq = 0;

/**
 * The text of a `game_query` answer: the JSON itself when it fits in `QUERY_TEXT_MAX` characters. A longer one is
 * never cut (cut JSON does not parse): it is written whole to a file under `dir`, and the text says how much it
 * holds, where the file is and how to ask for less. `structuredContent` always carries the whole answer.
 */
export async function queryAnswer(kind: string, result: unknown, dir: string = dataDir("client", "queries")): Promise<{ text: string; file?: string }> {
  const json = JSON.stringify(result) ?? "null";
  if (json.length <= QUERY_TEXT_MAX) return { text: json };
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${kind}-${Date.now()}-${++queryFileSeq}.json`);
  await writeFile(file, json);
  void pruneDir(dir);
  return {
    text:
      `${kind}: ${querySize(result)} (${json.length} characters, too long to show here). The whole answer is in ` +
      `structuredContent.result and in ${file}. For a shorter answer narrow radius, type, types or limit`,
    file,
  };
}
