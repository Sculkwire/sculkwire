/**
 * `.mcfunction` line checks: command names against the target game's command list (when known), including
 * the command after `execute ... run`, and `functions/tick.json` shape. Function references
 * (`function x`, tick.json values) are resolved by references.ts.
 */
import { isPlainObject } from "../core/json.ts";
import type { Context, Pack } from "./context.ts";

export interface McfunctionOptions {
  /** Lowercase command names and aliases the game knows. Empty/undefined: command names are not checked. */
  commands?: ReadonlySet<string>;
}

export interface ParsedCommandLine {
  /** Leading command and any commands following `execute ... run` (stops once a non-`execute` command is reached). */
  commands: { name: string; col: number }[];
  /** Target argument of a leading `function` or `execute ... run function` command, with its 1-based column. */
  functionRef?: { raw: string; col: number };
}

interface LineToken {
  text: string;
  start: number;
  end: number;
}

/** Read the next whitespace-delimited token, keeping `"..."` quotes and `[...]` / `{...}` groups intact. */
function nextToken(line: string, from: number): LineToken | undefined {
  let i = from;
  while (i < line.length && /\s/.test(line[i] as string)) i++;
  if (i >= line.length) return undefined;
  const start = i;
  let inQuote = false;
  let brackets = 0;
  let braces = 0;
  while (i < line.length) {
    const ch = line[i] as string;
    if (inQuote) {
      if (ch === "\\" && i + 1 < line.length) {
        i += 2;
        continue;
      }
      if (ch === '"') inQuote = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      i++;
      continue;
    }
    if (ch === "[") brackets++;
    else if (ch === "]" && brackets > 0) brackets--;
    else if (ch === "{") braces++;
    else if (ch === "}" && braces > 0) braces--;
    else if (brackets === 0 && braces === 0 && /\s/.test(ch)) break;
    i++;
  }
  return { text: line.slice(start, i), start, end: i };
}

/**
 * Parse one `.mcfunction` line (or command string) into its command chain: the leading command and, only when
 * that command is `execute`, each command after a standalone `run` token until a non-`execute` command is reached.
 */
export function parseMcfunctionLine(line: string): ParsedCommandLine {
  const commands: { name: string; col: number }[] = [];
  let pos = 0;
  while (pos < line.length && /\s/.test(line[pos] as string)) pos++;
  if (pos >= line.length || line[pos] === "#") return { commands };

  while (pos < line.length) {
    const tok = nextToken(line, pos);
    if (!tok) break;
    const slash = tok.text.startsWith("/") ? 1 : 0;
    const name = tok.text.slice(slash);
    if (!name) break;
    commands.push({ name, col: tok.start + slash + 1 });
    const lower = name.toLowerCase();
    if (lower === "function") {
      const arg = nextToken(line, tok.end);
      if (arg && !arg.text.startsWith("#")) return { commands, functionRef: { raw: arg.text, col: arg.start + 1 } };
      return { commands };
    }
    if (lower !== "execute") return { commands };
    // Inside `execute`: advance tokens until a standalone `run` keyword (never inside quotes, selectors or dotted names).
    let cur = tok.end;
    let foundRun = false;
    while (cur < line.length) {
      const sub = nextToken(line, cur);
      if (!sub) break;
      cur = sub.end;
      if (sub.text.toLowerCase() === "run") {
        pos = cur;
        foundRun = true;
        break;
      }
    }
    if (!foundRun) break;
  }
  return { commands };
}

export async function checkMcfunctions(ctx: Context, packs: readonly Pack[], opts: McfunctionOptions): Promise<void> {
  const commands = opts.commands?.size ? opts.commands : undefined;
  for (const pack of packs) {
    if (pack.kind !== "behavior") continue;
    for (const rel of pack.files) {
      if (rel.startsWith("functions/") && rel.toLowerCase().endsWith(".mcfunction")) await checkFile(ctx, pack, rel, commands);
    }
    if (pack.fileSet.has("functions/tick.json")) await checkTickJson(ctx, pack);
  }
}

async function checkFile(ctx: Context, pack: Pack, rel: string, commands: ReadonlySet<string> | undefined): Promise<void> {
  const lines = await ctx.lines(pack, rel);
  if (lines === undefined) return;
  for (let i = 0; i < lines.length; i++) {
    if (!commands) continue;
    const { commands: names } = parseMcfunctionLine(lines[i] as string);
    for (const { name, col } of names) {
      // `namespace:command` are script-registered custom commands; the game resolves them at runtime.
      if (name.includes(":") || commands.has(name.toLowerCase())) continue;
      await ctx.add(pack, rel, {
        severity: "error",
        code: "mcfunction.unknown-command",
        message: `unknown command '${name}'; the whole function fails to load`,
        range: { start: { line: i + 1, column: col }, end: { line: i + 1, column: col + name.length } },
      });
    }
  }
}

async function checkTickJson(ctx: Context, pack: Pack): Promise<void> {
  const rel = "functions/tick.json";
  const value = await ctx.value(pack, rel);
  if (value === undefined) return;
  const values = isPlainObject(value) && "values" in value ? value.values : undefined;
  if (!Array.isArray(values)) {
    await ctx.at(pack, rel, values === undefined ? "" : "/values", {
      severity: "error",
      code: "mcfunction.tick-json",
      message: 'tick.json needs "values": an array of function names (paths under functions/ without .mcfunction)',
    });
    return;
  }
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (typeof v !== "string") {
      await ctx.at(pack, rel, `/values/${i}`, { severity: "error", code: "mcfunction.tick-json", message: "function names must be strings" });
    } else if (v.endsWith(".mcfunction") || v.startsWith("functions/")) {
      await ctx.at(pack, rel, `/values/${i}`, {
        severity: "error",
        code: "mcfunction.tick-json",
        message: `'${v}' must be the function name relative to functions/, without the extension`,
        hint: `use "${v.replace(/^functions\//, "").replace(/\.mcfunction$/, "")}"`,
      });
    }
  }
}
