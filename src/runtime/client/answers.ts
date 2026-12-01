/** How client tools word what they return: a batch of commands, and a query answer too long to show as text. */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { oneLine } from "../../core/mcp.ts";
import { errorMessage } from "../../core/errors.ts";
import { dataDir } from "../../core/paths.ts";
import type { CommandOutput } from "./bridge.ts";

/** One command of a batch: the bridge's answer, or (no `via`) why it could not be sent. */
export type BatchCommandOutput = Omit<CommandOutput, "via"> & { via?: CommandOutput["via"]; error?: string };

export interface CommandBatch {
  text: string;
  structured: { ok: boolean; results: BatchCommandOutput[]; succeeded: number; failed: number };
}

/**
 * Run `commands` one after another through `run`, never stopping at a failed one. A command that throws is reported
 * as failed with the error; when every one throws (no game, no channel) that first error is thrown instead.
 */
export async function runCommandBatch(commands: readonly string[], run: (line: string) => Promise<CommandOutput>): Promise<CommandBatch> {
  const results: BatchCommandOutput[] = [];
  const lines: string[] = [];
  let firstError: unknown;
  let thrown = 0;
  for (const command of commands) {
    try {
      const r = await run(command);
      results.push(r);
      lines.push(`${r.ok ? "ok" : "failed"} via ${r.via}: ${oneLine(r.output.join("\n")) || "(no output)"}`);
    } catch (err) {
      thrown++;
      firstError ??= err;
      const error = errorMessage(err);
      results.push({ command, ok: false, output: [], error });
      lines.push(`failed: ${oneLine(error)}`);
    }
  }
  if (thrown === commands.length && firstError !== undefined) throw firstError;
  const succeeded = results.filter((r) => r.ok).length;
  const failed = results.length - succeeded;
  return {
    text: [`${succeeded} of ${results.length} command(s) ok`, ...lines].join("\n"),
    structured: { ok: failed === 0, results, succeeded, failed },
  };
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

/**
 * The text of a `game_query` answer: the JSON itself when it fits in `QUERY_TEXT_MAX` characters. A longer one is
 * never cut (cut JSON does not parse): it is written whole to a file under `dir`, and the text says how much it
 * holds, where the file is and how to ask for less. `structuredContent` always carries the whole answer.
 */
export async function queryAnswer(kind: string, result: unknown, dir: string = dataDir("client", "queries")): Promise<{ text: string; file?: string }> {
  const json = JSON.stringify(result) ?? "null";
  if (json.length <= QUERY_TEXT_MAX) return { text: json };
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${kind}-${Date.now()}.json`);
  await writeFile(file, json);
  return {
    text:
      `${kind}: ${querySize(result)} (${json.length} characters, too long to show here). The whole answer is in ` +
      `structuredContent.result and in ${file}. For a shorter answer narrow radius, type, types or limit`,
    file,
  };
}
