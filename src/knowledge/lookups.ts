/**
 * Exact lookups over bedrock-samples `metadata/` (commands, Molang, components, vanilla data ids) and the
 * vanilla packs (usage examples), plus component definitions from rockide/schemas (newest release, checked daily).
 */
import { readFile } from "node:fs/promises";
import { join, posix, relative } from "node:path";
import { mapConcurrent } from "../core/async.ts";
import { memoAsync } from "../core/memo.ts";
import { type Channel, compareDotted } from "../core/version.ts";
import { DEFAULT_READ_LIMIT, type LineSlice, resolveContainedFile, sliceLines, validateRelativeInput } from "./docs.ts";
import { listEngineSchemas, listFiles, type RawCommand, readCommands, readVanillaData } from "./metadata.ts";
import { lookupRockide, type RockideLookup, rockideComponentIds } from "./rockide.ts";
import { ensureBedrockSamples, type SamplesCheckout, type SamplesPart } from "./samples.ts";
import { suggestNames } from "./suggest.ts";

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

/** Per-tag memo: derived tables are pure functions of the checkout. */
function memo<T>(build: (s: SamplesCheckout) => Promise<T>): (s: SamplesCheckout) => Promise<T> {
  const cache = memoAsync<T>();
  return (s) => cache(s.tag, () => build(s));
}

export interface SourceTag {
  channel: Channel;
  version: string;
  samplesTag: string;
}

const tagOf = (s: SamplesCheckout): SourceTag => ({ channel: s.channel, version: s.version, samplesTag: s.tag });

export interface CommandInfo {
  name: string;
  description: string;
  aliases: string[];
  permissionLevel: number;
  requiresCheats: boolean;
  overloads: { syntax: string; params: { name: string; type: string; optional: boolean; values?: string[] }[] }[];
}

const commandTable = memo((s) => readCommands(s.root));

export async function commandLookup(opts: { name: string; channel: Channel; offline?: boolean }): Promise<
  SourceTag & { query: string; commands: CommandInfo[]; suggestions: string[] }
> {
  const samples = await ensureBedrockSamples({ channel: opts.channel, offline: opts.offline, parts: ["metadata"] });
  const raw = await commandTable(samples);
  const enums = new Map(raw.command_enums.map((e) => [e.name.toLowerCase(), e.values.map((v) => v.value)]));
  const q = opts.name.trim().replace(/^\//, "").toLowerCase();
  const aliasNames = (c: RawCommand) => c.aliases.map((a) => (typeof a === "string" ? a : a.name));
  const hits = raw.commands.filter((c) => c.name === q || aliasNames(c).includes(q));
  const commands = hits.map((c): CommandInfo => ({
    name: c.name,
    description: c.description,
    aliases: aliasNames(c),
    permissionLevel: c.permission_level,
    requiresCheats: c.requires_cheats,
    overloads: c.overloads.map((o) => {
      const params = o.params.map((p) => {
        const values = enums.get(p.type.name.toLowerCase());
        const param: CommandInfo["overloads"][number]["params"][number] = {
          name: p.name,
          type: p.type.name,
          optional: p.is_optional,
        };
        if (values) param.values = values.slice(0, 60);
        return param;
      });
      const syntax = [
        `/${c.name}`,
        ...params.map((p) => {
          const inner = p.values && p.values.length === 1 ? p.values[0] : `${p.name}: ${p.type}`;
          return p.optional ? `[${inner}]` : `<${inner}>`;
        }),
      ].join(" ");
      return { syntax, params };
    }),
  }));
  const suggestions = commands.length ? [] : suggestNames(q, raw.commands.flatMap((c) => [c.name, ...aliasNames(c)]));
  return { ...tagOf(samples), query: opts.name, commands, suggestions };
}

interface RawMolang {
  queries: {
    name: string;
    description: string;
    min_args?: number;
    max_args?: number;
    return_type?: string;
    version_ranges?: { first_version: string; last_version?: string; query_sets?: string[] }[];
  }[];
  math_functions: { name: string; description: string; min_args?: number; max_args?: number }[];
}

export interface MolangInfo {
  name: string;
  kind: "query" | "math";
  description: string;
  minArgs?: number;
  maxArgs?: number;
  returnType?: string;
  versionRanges?: { first_version: string; last_version?: string; query_sets?: string[] }[];
}

const molangTable = memo(async (s) => readJson<RawMolang>(join(s.root, "metadata", "molang_modules", "mojang-molang-queries.json")));

/** Every `query.*` name in the channel's engine metadata. */
export async function molangQueryNames(opts: { channel: Channel; offline?: boolean }): Promise<SourceTag & { queries: string[] }> {
  const samples = await ensureBedrockSamples({ channel: opts.channel, offline: opts.offline, parts: ["metadata"] });
  const raw = await molangTable(samples);
  return { ...tagOf(samples), queries: raw.queries.map((q) => q.name) };
}

export async function molangLookup(opts: { name: string; channel: Channel; offline?: boolean; limit?: number }): Promise<
  SourceTag & { query: string; exact: boolean; entries: MolangInfo[] }
> {
  const samples = await ensureBedrockSamples({ channel: opts.channel, offline: opts.offline, parts: ["metadata"] });
  const raw = await molangTable(samples);
  const all: MolangInfo[] = [
    ...raw.queries.map((q): MolangInfo => {
      const info: MolangInfo = { name: q.name, kind: "query", description: q.description };
      if (q.min_args !== undefined) info.minArgs = q.min_args;
      if (q.max_args !== undefined) info.maxArgs = q.max_args;
      if (q.return_type) info.returnType = q.return_type;
      if (q.version_ranges) info.versionRanges = q.version_ranges;
      return info;
    }),
    ...raw.math_functions.map((m): MolangInfo => {
      const info: MolangInfo = { name: m.name, kind: "math", description: m.description };
      if (m.min_args !== undefined) info.minArgs = m.min_args;
      if (m.max_args !== undefined) info.maxArgs = m.max_args;
      return info;
    }),
  ];
  const q = opts.name.trim().toLowerCase().replace(/^q\./, "query.").replace(/\(.*$/, "");
  const candidates = q.includes(".") ? [q] : [`query.${q}`, `math.${q}`];
  const exact = all.filter((e) => candidates.includes(e.name.toLowerCase()));
  const needle = q.replace(/^(query|math)\./, "");
  const byName = new Map(all.map((e) => [e.name, e]));
  const entries = exact.length
    ? exact
    : suggestNames(needle, byName.keys(), { limit: opts.limit ?? 20, key: (n) => n.replace(/^(query|math)\./, "") }).map(
        (n) => byName.get(n)!,
      );
  return { ...tagOf(samples), query: opts.name, exact: exact.length > 0, entries };
}

interface DocNode {
  name?: string;
  description?: string[] | string;
  type?: string;
  default?: string;
  nodes?: DocNode[];
}

export interface ComponentProperty {
  name: string;
  type?: string;
  default?: string;
  description?: string;
  properties?: ComponentProperty[];
}

export interface ComponentDoc {
  /** doc_modules file (`entities`, `blocks`, `item`, …). */
  module: string;
  section: string;
  description: string;
  properties: ComponentProperty[];
}

const ID_NAME_RE = /^([a-z0-9_]+:[a-z0-9_.]+)/;
const text = (d: DocNode["description"]): string => (Array.isArray(d) ? d.join("\n") : (d ?? "")).trim();

function toProperty(n: DocNode, depth = 0): ComponentProperty {
  const p: ComponentProperty = { name: n.name ?? "" };
  if (n.type) p.type = n.type;
  if (n.default !== undefined) p.default = n.default;
  const d = text(n.description);
  if (d) p.description = d;
  const kids = (n.nodes ?? []).filter((k) => k.name);
  if (kids.length && depth < 2) p.properties = kids.map((k) => toProperty(k, depth + 1));
  return p;
}

const componentDocs = memo(async (s) => {
  const out = new Map<string, ComponentDoc[]>();
  for (const file of await listFiles(join(s.root, "metadata", "doc_modules"), ".json")) {
    const module = relative(join(s.root, "metadata", "doc_modules"), file).replace(/\.json$/, "");
    const root = await readJson<DocNode>(file);
    const walk = (node: DocNode, trail: string[]) => {
      for (const child of node.nodes ?? []) {
        const id = child.name ? ID_NAME_RE.exec(child.name)?.[1] : undefined;
        if (id) {
          const list = out.get(id) ?? [];
          list.push({
            module,
            section: trail.join(" > "),
            description: text(child.description),
            properties: (child.nodes ?? []).filter((k) => k.name).map((k) => toProperty(k)),
          });
          out.set(id, list);
        } else {
          walk(child, child.name ? [...trail, child.name] : trail);
        }
      }
    };
    walk(root, []);
  }
  return out;
});

export interface ComponentSchemaRef {
  /** `server/entity`, `client/block`, … */
  scope: string;
  /** format_versions in which the engine schema changed (one file per change). */
  formatVersions: string[];
  /** Path of the newest schema, relative to the samples root. */
  latest: string;
  description?: string;
}

/** Component-table schemas whose `properties` map `minecraft:*` component ids to `$ref` files (often non-`minecraft_*` names). */
const COMPONENT_TABLES = new Set([
  "Block Components.json",
  "Item Components.json",
  "Component.json",
  "Entity component definitions.json",
  "particle_effect component.json",
]);

const engineSchemas = memo(async (s) => {
  const out = new Map<string, ComponentSchemaRef[]>();
  const byKey = new Map<
    string,
    { id: string; scope: string; byPath: Map<string, { fv: string; path: string; desc?: string }> }
  >();
  // `beta` sorts after every numbered folder.
  const cmp = (a: string, b: string) =>
    a === "beta" || b === "beta" ? Number(a === "beta") - Number(b === "beta") : compareDotted(a, b);
  const record = (id: string, scope: string, fv: string, path: string, desc?: string) => {
    const key = `${id}|${scope}`;
    let entry = byKey.get(key);
    if (!entry) byKey.set(key, (entry = { id, scope, byPath: new Map() }));
    const prev = entry.byPath.get(path);
    const mergedDesc = desc ?? prev?.desc;
    if (!prev || cmp(fv, prev.fv) < 0) {
      entry.byPath.set(path, mergedDesc ? { fv, path, desc: mergedDesc } : { fv, path });
    } else if (mergedDesc && !prev.desc) {
      prev.desc = mergedDesc;
    }
  };

  const schemasBase = join(s.root, "metadata", "json_schemas");
  const files = await listEngineSchemas(schemasBase);
  const existing = new Set(files.map((f) => f.rel));

  for (const { scope, formatVersion, name, rel } of files) {
    if (name.startsWith("minecraft_")) {
      const id = `minecraft:${name.slice("minecraft_".length, -".json".length)}`;
      record(id, scope, formatVersion, `metadata/json_schemas/${rel}`);
    }
  }

  type ComponentTableDoc = { properties?: Record<string, { $ref?: string; description?: string }> };
  const tables = await Promise.all(
    files
      .filter((f) => COMPONENT_TABLES.has(f.name))
      .map(async (f) => ({
        file: f,
        doc: await readJson<ComponentTableDoc>(join(schemasBase, ...f.rel.split("/"))).catch(() => undefined),
      })),
  );
  for (const { file: { scope, formatVersion, rel }, doc } of tables) {
    if (!doc) continue;
    const dir = posix.dirname(rel);
    for (const [id, prop] of Object.entries(doc.properties ?? {})) {
      if (!id.startsWith("minecraft:") || !prop || typeof prop !== "object") continue;
      const desc = typeof prop.description === "string" && prop.description.trim() ? prop.description.trim() : undefined;
      if (typeof prop.$ref === "string") {
        const refFile = prop.$ref.split("#")[0] ?? "";
        let decoded = refFile;
        try {
          decoded = decodeURIComponent(refFile);
        } catch {
          // keep raw ref when not valid percent-encoding
        }
        const targetRel = posix.normalize(posix.join(dir, decoded));
        if (existing.has(targetRel)) {
          const targetFv = targetRel.split("/")[2] ?? formatVersion;
          record(id, scope, targetFv, `metadata/json_schemas/${targetRel}`, desc);
          continue;
        }
      }
      record(id, scope, formatVersion, `metadata/json_schemas/${rel}`, desc);
    }
  }

  const resolved = await mapConcurrent([...byKey.values()], 32, async (e) => {
    const versions = [...e.byPath.values()].sort((a, b) => cmp(a.fv, b.fv));
    const stable = versions.filter((v) => v.fv !== "beta");
    const latest = (stable.at(-1) ?? versions.at(-1))!;
    const ref: ComponentSchemaRef = {
      scope: e.scope,
      formatVersions: [...new Set(versions.map((v) => v.fv))],
      latest: latest.path,
    };
    const schema = await readJson<{ description?: string }>(join(s.root, latest.path)).catch(() => undefined);
    const description = schema?.description || latest.desc;
    if (description) ref.description = description;
    return { id: e.id, ref };
  });
  for (const { id, ref } of resolved) {
    const list = out.get(id) ?? [];
    list.push(ref);
    out.set(id, list);
  }
  return out;
});

export interface ComponentLookupResult extends SourceTag {
  id: string;
  docs: ComponentDoc[];
  engineSchemas: ComponentSchemaRef[];
  /** rockide/schemas definition per scope, at the format_version matching the channel's game version. */
  rockide: RockideLookup;
  suggestions: string[];
}

export async function componentLookup(opts: { id: string; channel: Channel; offline?: boolean }): Promise<ComponentLookupResult> {
  const samples = await ensureBedrockSamples({ channel: opts.channel, offline: opts.offline, parts: ["metadata"] });
  const raw = opts.id.trim().toLowerCase();
  const id = raw.includes(":") ? raw : `minecraft:${raw}`;
  const [docs, schemas, rockide] = await Promise.all([
    componentDocs(samples),
    engineSchemas(samples),
    lookupRockide(id, samples.version, { offline: opts.offline }),
  ]);
  const result: ComponentLookupResult = {
    ...tagOf(samples),
    id,
    // "ID Lists" sections repeat the id with only a numeric type id; keep them only if nothing else documents it.
    docs: ((all) => {
      const real = all.filter((d) => !(/^\d+$/.test(d.description) && !d.properties.length));
      return real.length ? real : all;
    })(docs.get(id) ?? []),
    engineSchemas: schemas.get(id) ?? [],
    rockide,
    suggestions: [],
  };
  if (!result.docs.length && !result.engineSchemas.length && !rockide.matches.length) {
    const rockideIds = rockide.root ? await rockideComponentIds(rockide.root) : [];
    result.suggestions = suggestNames(id.replace(/^minecraft:/, ""), [...docs.keys(), ...schemas.keys(), ...rockideIds], {
      limit: 20,
      key: (k) => k.replace(/^minecraft:/, ""),
    });
  }
  return result;
}

const vanillaData = memo(async (s) => {
  const out = new Map<string, { type: string; data: Record<string, unknown> }[]>();
  for (const { type, items } of await readVanillaData(s.root)) {
    for (const item of items) {
      const list = out.get(item.name) ?? [];
      list.push({ type, data: item });
      out.set(item.name, list);
    }
  }
  return out;
});

export interface VanillaExample {
  /** Path relative to the samples root (`behavior_pack/entities/wolf.json`). */
  file: string;
  line: number;
  /** The identifier is a JSON key (component usage) rather than a value. */
  asKey: boolean;
  excerpt: string;
}

export interface VanillaExampleResult extends SourceTag {
  identifier: string;
  /** Matching entries in `vanilladata_modules` (blocks, items, entities, …). */
  ids: { type: string; data: Record<string, unknown> }[];
  examples: VanillaExample[];
  totalFiles: number;
}

interface CachedPackFile {
  rel: string;
  content: string;
}

const PACK_READ_CONCURRENCY = 64;
const packFileCache = new Map<string, Promise<CachedPackFile[]>>();

/**
 * Memoizes each pack folder separately per tag with its file contents so repeated `vanillaExample` lookups are
 * instant. An empty result (pack not checked out yet) is never cached so a later sparse checkout extension is seen.
 */
function readPackFiles(s: SamplesCheckout, dirName: "behavior_pack" | "resource_pack"): Promise<CachedPackFile[]> {
  const key = `${s.tag}:${dirName}`;
  const existing = packFileCache.get(key);
  if (existing) return existing;
  const p = (async () => {
    const files = await listFiles(join(s.root, dirName), ".json");
    if (!files.length) return [];
    const results = new Array<CachedPackFile>(files.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(PACK_READ_CONCURRENCY, files.length) }, async () => {
      while (next < files.length) {
        const idx = next++;
        const file = files[idx]!;
        results[idx] = {
          rel: relative(s.root, file).split("\\").join("/"),
          content: await readFile(file, "utf8"),
        };
      }
    });
    await Promise.all(workers);
    return results;
  })();
  packFileCache.set(key, p);
  p.then(
    (res) => {
      if (!res.length && packFileCache.get(key) === p) packFileCache.delete(key);
    },
    () => {
      if (packFileCache.get(key) === p) packFileCache.delete(key);
    },
  );
  return p;
}

function excerptAround(lines: string[], index: number, before = 2, after = 8): string {
  const start = Math.max(0, index - before);
  const slice = lines.slice(start, index + after + 1);
  return slice.map((l, i) => `${start + i + 1}: ${l}`).join("\n");
}

export async function vanillaExample(opts: {
  identifier: string;
  channel: Channel;
  pack?: "behavior" | "resource" | "both";
  limit?: number;
  offline?: boolean;
}): Promise<VanillaExampleResult> {
  const pack = opts.pack ?? "both";
  const parts: SamplesPart[] = ["metadata"];
  if (pack !== "resource") parts.push("behavior_pack");
  if (pack !== "behavior") parts.push("resource_pack");
  const samples = await ensureBedrockSamples({ channel: opts.channel, offline: opts.offline, parts });
  const limit = opts.limit ?? 8;
  const identifier = opts.identifier.trim();
  const [bpFiles, rpFiles, vanilla] = await Promise.all([
    pack !== "resource" ? readPackFiles(samples, "behavior_pack") : Promise.resolve([] as CachedPackFile[]),
    pack !== "behavior" ? readPackFiles(samples, "resource_pack") : Promise.resolve([] as CachedPackFile[]),
    vanillaData(samples),
  ]);
  const candidates = [...bpFiles, ...rpFiles];
  const quoted = `"${identifier}"`;
  const keyRe = new RegExp(`"${identifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\s*:`);
  const asKey: VanillaExample[] = [];
  const asValue: VanillaExample[] = [];
  let totalFiles = 0;
  for (const { rel, content } of candidates) {
    if (!content.includes(quoted)) continue;
    totalFiles++;
    const lines = content.split(/\r?\n/);
    const idx = lines.findIndex((l) => l.includes(quoted));
    const isKey = keyRe.test(lines[idx] ?? "");
    const ex: VanillaExample = {
      file: rel,
      line: idx + 1,
      asKey: isKey,
      excerpt: excerptAround(lines, idx),
    };
    (isKey ? asKey : asValue).push(ex);
  }
  const ids = vanilla.get(identifier.includes(":") ? identifier : `minecraft:${identifier}`) ?? [];
  return {
    ...tagOf(samples),
    identifier,
    ids,
    examples: [...asKey, ...asValue].slice(0, limit),
    totalFiles,
  };
}

export interface VanillaReadResult extends LineSlice {
  file: string;
  channel: Channel;
  tag: string;
}

function samplesPartFor(relPath: string): SamplesPart {
  if (relPath.startsWith("behavior_pack/")) return "behavior_pack";
  if (relPath.startsWith("resource_pack/")) return "resource_pack";
  return "metadata";
}

export async function vanillaRead(opts: {
  file: string;
  offset?: number;
  limit?: number;
  channel: Channel;
  offline?: boolean;
}): Promise<VanillaReadResult> {
  const cleanRel = validateRelativeInput(opts.file, "vanilla samples file");
  const offset = opts.offset ?? 1;
  const limit = opts.limit ?? DEFAULT_READ_LIMIT;
  // Validate offset/limit early before touching the checkout.
  sliceLines("", offset, limit);
  const part = samplesPartFor(cleanRel);
  const samples = await ensureBedrockSamples({ channel: opts.channel, offline: opts.offline, parts: [part] });
  const { abs, rel } = await resolveContainedFile(samples.root, cleanRel, "vanilla samples file");
  const raw = await readFile(abs, "utf8");
  const sliced = sliceLines(raw, offset, limit);
  return { file: rel, channel: opts.channel, tag: samples.tag, ...sliced };
}
