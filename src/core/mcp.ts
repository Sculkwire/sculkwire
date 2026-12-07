/** What MCP tools return: the result shape, its two builders, and the schemas of the shared result fields. */
import { z } from "zod";
import { formatDiagnostic, type Diagnostic } from "./diagnostic.ts";
import { errorMessage } from "./errors.ts";
import { CHANNELS } from "./version.ts";

type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export type ToolResult = { content: Content[]; structuredContent?: Record<string, unknown>; isError?: boolean };

/** A release channel: `stable` or `preview`. */
export const channelSchema = z.enum(CHANNELS);

export function ok(text: string, structured: object): ToolResult {
  return { content: [{ type: "text", text }], structuredContent: { ...structured } };
}

export function fail(err: unknown): ToolResult {
  return { content: [{ type: "text", text: errorMessage(err) }], isError: true };
}

/** Most commands one call of a tool that takes `commands` runs. */
export const MAX_BATCH = 100;

/** `commands`, the batch input of a tool that also takes one `command`. */
export const commandsInput = z
  .array(z.string())
  .min(1)
  .max(MAX_BATCH)
  .describe(`Several command lines, run in this order (1 to ${MAX_BATCH}); a failed one does not stop the rest. Instead of command`)
  .optional();

/** The command lines a call runs: `command` or `commands`, exactly one of them; else why the input is wrong. */
export function commandList(command: string | undefined, commands: readonly string[] | undefined): string[] | string {
  if ((command === undefined) === (commands === undefined)) return "give exactly one of command (one line) or commands (a list)";
  return command !== undefined ? [command] : [...(commands ?? [])];
}

/** Text on one line, its line breaks shown as ` | `: a batch answers with one line per command. */
export function oneLine(text: string): string {
  return text.trim().replace(/\s*\r?\n\s*/g, " | ");
}

/** The first `max` diagnostics, one per line, and how many more there are. */
export function diagText(diagnostics: readonly Diagnostic[], max = 20): string {
  const lines = diagnostics.slice(0, max).map(formatDiagnostic);
  if (diagnostics.length > max) lines.push(`… ${diagnostics.length - max} more`);
  return lines.join("\n");
}

const position = z.object({ line: z.number().int(), column: z.number().int() });
const range = z.object({ start: position, end: position });
export const diagnosticSchema = z.object({
  severity: z.enum(["error", "warning", "info"]),
  code: z.string(),
  message: z.string(),
  source: z.string(),
  file: z.string().optional(),
  range: range.optional(),
  pointer: z.string().optional(),
  hint: z.string().optional(),
  related: z.array(z.object({ file: z.string(), range: range.optional(), message: z.string() })).optional(),
});
export const summarySchema = z.object({ errors: z.number(), warnings: z.number(), infos: z.number() });
