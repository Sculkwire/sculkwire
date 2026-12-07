/**
 * `.lang` files and `texts/languages.json`: malformed lines, duplicate keys, a BOM that corrupts the first
 * key, languages listed without a file, and `.lang` files missing from `languages.json`. Missing keys for
 * defined entities/items/blocks are reference checks (`lang.key-missing`, see references.ts).
 */
import type { Context, Pack } from "./context.ts";
import { LineIndex } from "./jsonc.ts";

const LANG_FILE = /^(?:(subpacks\/[^/]+)\/)?texts\/([^/]+)\.lang$/i;
const LANGUAGES_JSON = /^(?:(subpacks\/[^/]+)\/)?texts\/languages\.json$/;

export async function checkLang(ctx: Context, packs: readonly Pack[]): Promise<void> {
  for (const pack of packs) {
    const langFiles: { rel: string; prefix: string; locale: string }[] = [];
    const listedByPrefix = new Map<string, { rel: string; codes: Set<string> }>();
    for (const rel of pack.files) {
      const m = LANG_FILE.exec(rel);
      if (m) {
        langFiles.push({ rel, prefix: m[1] ?? "", locale: m[2] as string });
        await checkLangFile(ctx, pack, rel);
      } else {
        const lm = LANGUAGES_JSON.exec(rel);
        if (lm) {
          const prefix = lm[1] ?? "";
          const codes = await checkLanguagesJson(ctx, pack, rel, prefix);
          if (codes) listedByPrefix.set(prefix, { rel, codes });
        }
      }
    }
    const rootListed = listedByPrefix.get("");
    for (const { rel, prefix, locale } of langFiles) {
      const target = listedByPrefix.get(prefix) ?? rootListed;
      if (!target || target.codes.has(locale)) continue;
      await ctx.add(pack, rel, {
        severity: "warning",
        code: "lang.unlisted",
        message: `'${locale}' is not listed in ${target.rel}; the game ignores unlisted .lang files`,
        range: { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
        hint: `add '${locale}' to ${target.rel}`,
      });
    }
  }
}

async function checkLangFile(ctx: Context, pack: Pack, rel: string): Promise<void> {
  const text = await ctx.text(pack, rel);
  if (text === undefined) return;
  const lines = new LineIndex(text);
  if (text.charCodeAt(0) === 0xfeff) {
    await ctx.add(pack, rel, {
      severity: "warning",
      code: "lang.bom",
      message: "UTF-8 byte order mark at the start of the file; the game reads it as part of the first key",
      range: lines.range(0, 1),
      hint: "save the file as UTF-8 without BOM",
    });
  }
  const seen = new Map<string, number>();
  const rows = (await ctx.lines(pack, rel)) ?? [];
  for (let i = 0; i < rows.length; i++) {
    const line = rows[i] as string;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("##") || trimmed.startsWith("#")) continue;
    const eq = line.indexOf("=");
    const n = i + 1;
    if (eq <= 0) {
      await ctx.add(pack, rel, {
        severity: "warning",
        code: "lang.syntax",
        message: "line is not 'key=value'; the game ignores it",
        range: lines.lineRange(n),
      });
      continue;
    }
    const key = line.slice(0, eq);
    if (key !== key.trim()) {
      await ctx.add(pack, rel, {
        severity: "warning",
        code: "lang.key-whitespace",
        message: `key '${key}' has surrounding whitespace, which becomes part of the key`,
        range: { start: { line: n, column: 1 }, end: { line: n, column: eq + 1 } },
      });
    }
    const prev = seen.get(key);
    if (prev !== undefined) {
      await ctx.add(pack, rel, {
        severity: "warning",
        code: "lang.duplicate-key",
        message: `duplicate key '${key}' (first defined on line ${prev}); the game keeps the last value`,
        range: { start: { line: n, column: 1 }, end: { line: n, column: eq + 1 } },
      });
    } else seen.set(key, n);
  }
}

async function checkLanguagesJson(ctx: Context, pack: Pack, rel: string, prefix: string): Promise<Set<string> | undefined> {
  const value = await ctx.value(pack, rel);
  if (!Array.isArray(value)) {
    if (value !== undefined)
      await ctx.at(pack, rel, "", { severity: "error", code: "lang.languages-invalid", message: "languages.json must be an array of language codes" });
    return undefined;
  }
  const textsDir = prefix ? `${prefix}/texts` : "texts";
  const codes = new Set<string>();
  let allStrings = true;
  for (let i = 0; i < value.length; i++) {
    const code = value[i];
    if (typeof code !== "string") {
      allStrings = false;
      await ctx.at(pack, rel, `/${i}`, { severity: "error", code: "lang.languages-invalid", message: "language codes must be strings" });
    } else {
      codes.add(code);
      if (!pack.fileSet.has(`${textsDir}/${code}.lang`) && (!prefix || !pack.fileSet.has(`texts/${code}.lang`))) {
        await ctx.at(pack, rel, `/${i}`, {
          severity: "warning",
          code: "lang.file-missing",
          message: `languages.json lists '${code}' but ${textsDir}/${code}.lang does not exist`,
        });
      }
    }
  }
  return allStrings ? codes : undefined;
}
