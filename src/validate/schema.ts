/**
 * JSON-schema validation, schema chosen by file kind + `format_version`, first source that covers the file wins:
 *   rockide  rockide/schemas (cached copy from `src/knowledge/rockide.ts`, or `--rockide <dir>`),
 *            routed by its own fileMatch table, one schema folder per format_version;
 *   engine   bedrock-samples `metadata/json_schemas/<area>/<kind>/<format_version>/` (runtime checkout) or any folder
 *            with that layout (`--engine-schemas`), nearest version <= the file's.
 * Ajv errors are reduced to the explanation (the anyOf branch that got furthest) and mapped to source ranges.
 * Vanilla calibration: a complaint vanilla content also triggers is a schema gap, reported as `schema.gap`.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setFlagsFromString } from "node:v8";
import { Ajv, type ErrorObject, type SchemaValidateFunction, type ValidateFunction } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import { errorMessage } from "../core/errors.ts";
import { readJsonOr, writeFileAtomic } from "../core/fs.ts";
import { isPlainObject, type JsonObject } from "../core/json.ts";
import { memoAsync } from "../core/memo.ts";
import { cacheDir } from "../core/paths.ts";
import type { PackKind } from "../core/project.ts";
import { compareTuples } from "../core/version.ts";
import { listEngineSchemas, readSchemaJson } from "../knowledge/metadata.ts";
import { rockideLatestVersion, rockideRoutes } from "../knowledge/rockide.ts";
import { type FileKind, formatVersionOf, versionTuple } from "./classify.ts";
import { expandFormatVersions, inRanges, RANGE_KEYWORD, type VersionRange } from "./formatrange.ts";
import { discriminatedUnions, widenContradictoryTypes } from "./schemapatch.ts";
import { type Finding, toPosix } from "./context.ts";
import { type JsonDocument, parsePointer, pointerJoin, rangeAtPointer } from "./jsonc.ts";

export type SchemaSourceName = "engine" | "rockide";

export interface SchemaChoice {
  source: SchemaSourceName;
  /** Absolute schema file. */
  file: string;
  /** Instance subtree the schema describes ("" = whole document). */
  pointer: string;
  /** Engine schema version folder, when versioned. */
  version?: string;
  /** Short human label, e.g. `engine server/entity/1.26.50/ActorDocument.json`. */
  label: string;
}

export interface SchemaOptions {
  /** bedrock-samples checkout; its `metadata/json_schemas` is the engine schema source unless `engineSchemasDir` is set. */
  samplesRoot?: string;
  /** Engine schema dump: a bedrock-samples root or a directory in the `<area>/<kind>/<format_version>/` layout. */
  engineSchemasDir?: string;
  rockideSchemasDir?: string;
}

/** Directory in the `<area>/<kind>/<format_version>/` layout, when an engine schema source is configured. */
export function engineSchemasBase(opts: SchemaOptions): string | undefined {
  const dir = opts.engineSchemasDir ?? opts.samplesRoot;
  if (!dir) return undefined;
  const nested = join(dir, "metadata", "json_schemas");
  return existsSync(nested) ? nested : dir;
}

const MAX_ERRORS_PER_FILE = 20;
const CALIBRATION_VERSION = 7;
const DATA_KEYS: Record<string, true> = { enum: true, const: true, default: true, examples: true, defaultSnippets: true };

interface EngineRoot {
  kind: FileKind;
  dirs: string[];
  file: string;
  pointer: string;
}

/** Document roots of the engine schema dump and the file subtree each one describes. */
const ENGINE_ROOTS: EngineRoot[] = [
  { kind: "entity", dirs: ["server/entity"], file: "ActorDocument.json", pointer: "/minecraft:entity" },
  { kind: "item", dirs: ["server/item"], file: "ItemDocument.json", pointer: "/minecraft:item" },
  // 1.20.50 dumped only the component table: validate components of items older than the 1.26.30 document.
  { kind: "item", dirs: ["server/item"], file: "Component.json", pointer: "/minecraft:item/components" },
  { kind: "block", dirs: ["server/block"], file: "Blocks.json", pointer: "/minecraft:block" },
  { kind: "biome", dirs: ["server/biome"], file: "Biome Document.json", pointer: "" },
  { kind: "client_biome", dirs: ["client/biome"], file: "Client Biome Document.json", pointer: "" },
  { kind: "particle", dirs: ["client/particles"], file: "Particle Effect Data.json", pointer: "/particle_effect" },
  { kind: "dimension", dirs: ["client_server/dimension"], file: "Dimensions.json", pointer: "" },
  { kind: "spawn_rule", dirs: ["server/spawn", "client_server/spawn"], file: "Spawn Rules.json", pointer: "/minecraft:spawn_rules" },
  { kind: "feature_rule", dirs: ["client_server/world"], file: "Feature Rule.json", pointer: "/minecraft:feature_rules" },
  { kind: "jigsaw_structure", dirs: ["client_server/world"], file: "JigsawStructure.json", pointer: "/minecraft:jigsaw" },
  { kind: "structure_set", dirs: ["client_server/world"], file: "Structure Set.json", pointer: "/minecraft:structure_set" },
  { kind: "processor_list", dirs: ["client_server/world"], file: "Processor List.json", pointer: "/minecraft:processor_list" },
  { kind: "template_pool", dirs: ["server/world"], file: "Template Pool.json", pointer: "/minecraft:template_pool" },
  { kind: "voxel_shape", dirs: ["server/voxel_shapes"], file: "VoxelShapeFile.json", pointer: "/minecraft:voxel_shape" },
  { kind: "block_culling", dirs: ["client/block"], file: "Culling.json", pointer: "/minecraft:block_culling_rules" },
];

interface EngineCandidate {
  version: number[];
  versionText: string;
  file: string;
  root: EngineRoot;
}

const engineIndexMemo = memoAsync<Map<FileKind, EngineCandidate[]>>();

/** kind -> candidate schema files sorted by version (beta folders excluded; `legacy` sorts first). */
function engineIndex(base: string): Promise<Map<FileKind, EngineCandidate[]>> {
  return engineIndexMemo(base, async () => {
    const files = await listEngineSchemas(base);
    const out = new Map<FileKind, EngineCandidate[]>();
    for (const root of ENGINE_ROOTS) {
      for (const dir of root.dirs) {
        for (const f of files) {
          if (f.scope !== dir || f.name !== root.file) continue;
          const tuple = f.formatVersion === "legacy" ? [0] : versionTuple(f.formatVersion);
          if (!tuple.length) continue;
          let list = out.get(root.kind);
          if (!list) out.set(root.kind, (list = []));
          list.push({ version: tuple, versionText: f.formatVersion, file: join(base, ...f.rel.split("/")), root });
        }
      }
    }
    for (const list of out.values()) list.sort((a, b) => compareTuples(a.version, b.version));
    return out;
  });
}

/** Nearest engine schema with version <= the file's format_version. Exported for tests. */
export function pickEngineCandidate(candidates: readonly EngineCandidate[], formatVersion: string): EngineCandidate | undefined {
  const fv = versionTuple(formatVersion);
  if (!fv.length) return undefined;
  let best: EngineCandidate | undefined;
  for (const c of candidates) if (compareTuples(c.version, fv) <= 0) best = c;
  return best;
}

interface GlobRule {
  packKind: PackKind;
  include: RegExp[];
  exclude: RegExp[];
  file: string;
}

export function globToRegExp(pattern: string): RegExp {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i] as string;
    if (pattern.startsWith("**/", i)) {
      out += "(?:.*/)?";
      i += 2;
    } else if (pattern.startsWith("**", i)) {
      out += ".*";
      i += 1;
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else if (c === "{") {
      const j = pattern.indexOf("}", i);
      if (j > i) {
        out += `(?:${pattern
          .slice(i + 1, j)
          .split(",")
          .map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join("|")})`;
        i = j;
      } else out += "\\{";
    } else out += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

const rockideMemo = memoAsync<GlobRule[]>();

/** Rockide's own file -> schema routing; resource-pack globs also match inside `subpacks/<name>/`. */
function loadRockideRules(dir: string): Promise<GlobRule[]> {
  return rockideMemo(dir, async () =>
    (await rockideRoutes(dir)).map(({ packKind, fileMatch, file }) => {
      let include = fileMatch.filter((x) => !x.startsWith("!"));
      let exclude = fileMatch.filter((x) => x.startsWith("!")).map((x) => x.slice(1));
      if (packKind === "resource" && !include.some((x) => x.startsWith("manifest."))) {
        include = [...include, ...include.map((x) => `subpacks/*/${x}`)];
        exclude = [...exclude, ...exclude.map((x) => `subpacks/*/${x}`)];
      }
      return { packKind, include: include.map(globToRegExp), exclude: exclude.map(globToRegExp), file };
    }),
  );
}

function matchRule(rules: readonly GlobRule[], packKind: PackKind, rel: string): GlobRule | undefined {
  return rules.find(
    (r) =>
      r.packKind === packKind &&
      r.include.some((re) => re.test(rel)) &&
      !r.exclude.some((re) => re.test(rel)),
  );
}

/** Choose the schema for one file. `undefined` = no schema covers it. */
export async function chooseSchema(
  packKind: PackKind,
  rel: string,
  kind: FileKind,
  value: unknown,
  opts: SchemaOptions,
): Promise<SchemaChoice | undefined> {
  // manifest.json is owned by the manifest check: the available schemas reject valid manifests.
  if (kind === "manifest") return undefined;
  // Source precedence, measured on bedrock-samples 1.26.60.5 (`docs/tools.md`, validate_pack): rockide first
  // catches unknown components and fields the engine dump admits (86% vs 18% of injected entity/block/item
  // errors) for +9 held-out vanilla false positives in 3816 files (24 vs 15); engine covers what rockide does not
  // route, and takes over when a file targets a format_version newer than rockide's LATEST_GAME_VERSION and the
  // engine dump ships a schema newer than rockide's.
  const rockide = await rockideChoice(packKind, rel, opts);
  const engine = await engineChoice(kind, value, opts);
  if (rockide && engine && opts.rockideSchemasDir) {
    const fv = formatVersionOf(value);
    const fvTuple = fv ? versionTuple(fv) : [];
    const rockideLatest = await rockideLatestVersion(opts.rockideSchemasDir);
    const rockideTuple = rockideLatest ? versionTuple(rockideLatest) : [];
    const engineTuple = versionTuple(engine.version ?? "");
    if (
      fvTuple.length &&
      rockideTuple.length &&
      engineTuple.length &&
      compareTuples(fvTuple, rockideTuple) > 0 &&
      compareTuples(engineTuple, rockideTuple) > 0
    ) {
      return engine;
    }
  }
  return rockide ?? engine;
}

async function engineChoice(kind: FileKind, value: unknown, opts: SchemaOptions): Promise<SchemaChoice | undefined> {
  const fv = formatVersionOf(value);
  const engineBase = engineSchemasBase(opts);
  if (!engineBase || !fv) return undefined;
  const c = pickEngineCandidate((await engineIndex(engineBase)).get(kind) ?? [], fv);
  if (!c || !subtreeExists(value, c.root.pointer)) return undefined;
  const rel2 = toPosix(relative(engineBase, c.file));
  return { source: "engine", file: c.file, pointer: c.root.pointer, version: c.versionText, label: `engine ${rel2}` };
}

async function rockideChoice(packKind: PackKind, rel: string, opts: SchemaOptions): Promise<SchemaChoice | undefined> {
  const dir = opts.rockideSchemasDir;
  if (!dir) return undefined;
  const r = matchRule(await loadRockideRules(dir), packKind, rel);
  if (!r) return undefined;
  return { source: "rockide", file: r.file, pointer: "", label: `rockide ${toPosix(relative(dir, r.file))}` };
}

function subtreeExists(value: unknown, pointer: string): boolean {
  let v: unknown = value;
  for (const seg of parsePointer(pointer)) {
    if (!isPlainObject(v) || !(seg in v)) return false;
    v = (v as Record<string, unknown>)[seg];
  }
  return v !== undefined;
}

const basenameMaps = memoAsync<Map<string, string[]>>();

/** File name -> every `.json` file of that name under `root`. */
function basenameMap(root: string): Promise<Map<string, string[]>> {
  return basenameMaps(root, async () => {
    const m = new Map<string, string[]>();
    const walk = async (d: string): Promise<void> => {
      for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
        const p = join(d, e.name);
        if (e.isDirectory()) await walk(p);
        else if (e.name.endsWith(".json")) {
          const list = m.get(e.name) ?? [];
          list.push(p);
          m.set(e.name, list);
        }
      }
    };
    await walk(root);
    return m;
  });
}

/** Resolve a `$ref` file part against the referencing file, with fallbacks for upstream layout quirks. */
async function resolveRefFile(ref: string, fromFile: string, sourceRoot: string | undefined): Promise<string | undefined> {
  const direct = fileURLToPath(new URL(ref, pathToFileURL(fromFile)));
  if (existsSync(direct)) return direct;
  if (sourceRoot) {
    // Rockide writes repo-root-relative refs (`schema/...`).
    const idx = ref.indexOf("schema/");
    if (idx >= 0) {
      const candidate = join(sourceRoot, decodeURIComponent(ref.slice(idx)));
      if (existsSync(candidate)) return candidate;
    }
    const hits = (await basenameMap(sourceRoot)).get(basename(direct)) ?? [];
    if (hits.length === 1) return hits[0];
  }
  return undefined;
}

/** Rewrite every external `$ref` to an absolute file URL (and drop `$id`/`$schema` noise from subschemas). */
async function absolutizeRefs(node: unknown, fromFile: string, sourceRoot: string | undefined): Promise<void> {
  if (Array.isArray(node)) {
    for (const v of node) if (v && typeof v === "object") await absolutizeRefs(v, fromFile, sourceRoot);
    return;
  }
  if (!node || typeof node !== "object") return;
  const o = node as JsonObject;
  const ref = o.$ref;
  if (typeof ref === "string" && !ref.startsWith("#")) {
    const hash = ref.indexOf("#");
    const filePart = hash >= 0 ? ref.slice(0, hash) : ref;
    const frag = hash >= 0 ? ref.slice(hash) : "";
    if (/^https?:/.test(filePart)) {
      delete o.$ref; // remote refs are never fetched; treat as unconstrained
    } else {
      const target = await resolveRefFile(filePart, fromFile, sourceRoot);
      if (target) o.$ref = `${pathToFileURL(target).href}${frag}`;
      else delete o.$ref;
    }
  }
  for (const [k, v] of Object.entries(o)) {
    if (DATA_KEYS[k] || !v || typeof v !== "object") continue;
    await absolutizeRefs(v, fromFile, sourceRoot);
  }
}

async function resolveRefUri(ref: string, baseUri: string, sourceRoot: string | undefined): Promise<string | undefined> {
  const baseDoc = baseUri.split("#")[0] as string;
  if (ref.startsWith("#")) return `${baseDoc}${ref}`;
  if (ref.startsWith("file:")) return ref;
  const hash = ref.indexOf("#");
  const filePart = hash >= 0 ? ref.slice(0, hash) : ref;
  const frag = hash >= 0 ? ref.slice(hash) : "";
  if (/^https?:/.test(filePart) || !baseDoc.startsWith("file:")) return undefined;
  const target = await resolveRefFile(filePart, fileURLToPath(baseDoc), sourceRoot);
  return target ? `${pathToFileURL(target).href}${frag}` : undefined;
}

/** VS Code merges a `$ref` target into its node, so `additionalProperties: false` beside a `$ref` admits the
 * target's properties. Rockide relies on it. */
async function vscodeMerge(
  node: unknown,
  fromUri: string,
  sourceRoot: string | undefined,
  current?: { uri: string; schema: JsonObject },
): Promise<void> {
  if (Array.isArray(node)) {
    for (const v of node) if (v && typeof v === "object") await vscodeMerge(v, fromUri, sourceRoot, current);
    return;
  }
  if (!node || typeof node !== "object") return;
  const o = node as JsonObject;
  if (typeof o.$ref === "string" && (o.additionalProperties === false || o.unevaluatedProperties === false)) {
    const absRef = await resolveRefUri(o.$ref, fromUri, sourceRoot);
    if (absRef) {
      const { props, patterns } = await declared(absRef, sourceRoot, 0, new Set(), current);
      const own = (o.properties ??= {}) as JsonObject;
      for (const p of props) if (!(p in own)) own[p] = true;
      if (patterns.size) {
        const pp = (o.patternProperties ??= {}) as JsonObject;
        for (const p of patterns) if (!(p in pp)) pp[p] = true;
      }
    }
  }
  for (const [k, v] of Object.entries(o)) {
    if (DATA_KEYS[k] || !v || typeof v !== "object") continue;
    await vscodeMerge(v, fromUri, sourceRoot, current);
  }
}

async function refTarget(ref: string, current?: { uri: string; schema: JsonObject }): Promise<unknown> {
  const hash = ref.indexOf("#");
  const url = hash >= 0 ? ref.slice(0, hash) : ref;
  if (!url.startsWith("file:")) return undefined;
  let node: unknown = current && url === current.uri ? current.schema : await readSchemaJson(fileURLToPath(url)).catch(() => undefined);
  for (const seg of parsePointer(hash >= 0 ? decodeURIComponent(ref.slice(hash + 1)) : "")) {
    if (!node || typeof node !== "object") return undefined;
    node = (node as JsonObject)[seg];
  }
  return node;
}

async function declared(
  ref: string,
  sourceRoot: string | undefined,
  depth: number,
  seen: Set<string>,
  current?: { uri: string; schema: JsonObject },
): Promise<{ props: Set<string>; patterns: Set<string> }> {
  const props = new Set<string>();
  const patterns = new Set<string>();
  if (depth > 12 || seen.has(ref)) return { props, patterns };
  seen.add(ref);
  const visit = async (n: unknown, base: string): Promise<void> => {
    if (!n || typeof n !== "object" || Array.isArray(n)) return;
    const o = n as JsonObject;
    for (const k of Object.keys((o.properties as JsonObject) ?? {})) props.add(k);
    for (const k of Object.keys((o.patternProperties as JsonObject) ?? {})) patterns.add(k);
    if (typeof o.$ref === "string") {
      const abs = await resolveRefUri(o.$ref, base, sourceRoot);
      if (abs) {
        const r = await declared(abs, sourceRoot, depth + 1, seen, current);
        for (const p of r.props) props.add(p);
        for (const p of r.patterns) patterns.add(p);
      }
    }
    for (const key of ["allOf", "anyOf", "oneOf"]) for (const s of (o[key] as unknown[]) ?? []) await visit(s, base);
    if (o.then && typeof o.then === "object") await visit(o.then, base);
    if (o.else && typeof o.else === "object") await visit(o.else, base);
  };
  await visit(await refTarget(ref, current), ref);
  return { props, patterns };
}

/**
 * Engine dump of block `states` lists arrays of strings only (the dumper loses the variant); the game takes
 * boolean and integer state values too (`"ns:open": [false, true]`, documented block states).
 */
function blockStateValues(schema: JsonObject): void {
  const ap = schema.additionalProperties as JsonObject | undefined;
  const alts = ap?.oneOf ?? ap?.anyOf;
  for (const alt of Array.isArray(alts) ? (alts as JsonObject[]) : []) {
    const items = alt.items as JsonObject | undefined;
    if (alt.type === "array" && items?.type === "string") items.type = ["string", "boolean", "integer"];
  }
}

/** Every `$ref` string in a schema (data keywords skipped). */
function* refsOf(node: unknown): Generator<string> {
  if (Array.isArray(node)) {
    for (const v of node) if (v && typeof v === "object") yield* refsOf(v);
    return;
  }
  if (!isPlainObject(node)) return;
  if (typeof node.$ref === "string") yield node.$ref;
  for (const [k, v] of Object.entries(node)) if (!DATA_KEYS[k] && v && typeof v === "object") yield* refsOf(v);
}

/**
 * `oneOf` -> `anyOf`. Bedrock schemas use `oneOf` for "one of these shapes" with overlapping branches (a filter
 * test object also matches the filter-group map); the game takes the first shape that fits, so exactly-one
 * semantics would reject content the game loads.
 */
function oneOfToAnyOf(node: unknown): void {
  if (Array.isArray(node)) {
    for (const v of node) if (v && typeof v === "object") oneOfToAnyOf(v);
    return;
  }
  if (!node || typeof node !== "object") return;
  const o = node as JsonObject;
  if (Array.isArray(o.oneOf) && !("anyOf" in o)) {
    o.anyOf = o.oneOf;
    delete o.oneOf;
  }
  for (const [k, v] of Object.entries(o)) if (!DATA_KEYS[k] && v && typeof v === "object") oneOfToAnyOf(v);
}

/** Draft-07 tuple `items: [...]` inside 2020-12 schemas (VS Code accepts it) -> `prefixItems`. */
function tupleItems(node: unknown): void {
  if (Array.isArray(node)) {
    for (const v of node) if (v && typeof v === "object") tupleItems(v);
    return;
  }
  if (!node || typeof node !== "object") return;
  const o = node as JsonObject;
  if (Array.isArray(o.items)) {
    o.prefixItems = o.items;
    delete o.items;
    if ("additionalItems" in o) {
      o.items = o.additionalItems;
      delete o.additionalItems;
    }
  }
  for (const [k, v] of Object.entries(o)) if (!DATA_KEYS[k] && v && typeof v === "object") tupleItems(v);
}

/** Loot `match_tool` conditions take their fields directly on the condition (Mojang docs; BDS loads it);
 * Rockide 0.1 only accepts them nested under a `match_tool` key, and rockide 0.2 checks the flat condition against
 * `match_tool` fields that leave out `condition` itself. Its `count`, `durability` and enchantment `levels`
 * also take a number or `{range_min, range_max}` (Mojang docs, LootTableConditions), not only `{min, max}`. */
function flatMatchTool(schema: JsonObject): void {
  const defs = (schema.$defs as JsonObject | undefined) ?? {};
  const range = { type: "object", additionalProperties: false, properties: { range_min: { type: "number" }, range_max: { type: "number" } } };
  for (const [owner, key] of [
    ["match_tool", "count"],
    ["match_tool", "durability"],
    ["enchantment_spec", "levels"],
  ] as const) {
    const props = (defs[owner] as JsonObject | undefined)?.properties as JsonObject | undefined;
    const prop = props?.[key] as JsonObject | undefined;
    if (!props || !prop) continue;
    const { description, ...shape } = prop;
    props[key] = { description, anyOf: [shape, { type: "number" }, range] };
  }
  const fields = ((defs.match_tool as JsonObject)?.properties as JsonObject) ?? {};
  for (const branch of (schema.allOf as JsonObject[]) ?? []) {
    const cond = ((branch.if as JsonObject)?.properties as JsonObject)?.condition as JsonObject | undefined;
    const then = branch.then as JsonObject | undefined;
    if (cond?.const !== "match_tool" || !isPlainObject(then)) continue;
    if (then.$ref === "#/$defs/match_tool") {
      // rockide 0.2: the condition is the match_tool object itself.
      if (isPlainObject(defs.match_tool) && isPlainObject(defs.match_tool.properties)) defs.match_tool.properties.condition ??= true;
      continue;
    }
    const props = (then.properties ??= {}) as JsonObject;
    for (const k of Object.keys(fields)) if (!(k in props)) props[k] = { $ref: `#/$defs/match_tool/properties/${k}` };
    then.required = ["condition"];
  }
}

/** Rockide's identifier pattern leaves `/` out of the name; the game takes it (`minecraft:trail_ruins/tower/tower_top`
 * in Mojang's jigsaw docs, feature and feature rule ids like `ns:folder/name` load on BDS). */
function identifierPath(schema: JsonObject): void {
  if (schema.pattern === "^[a-zA-Z0-9._%+-]+:[a-zA-Z0-9._%+-]+$") schema.pattern = "^[a-zA-Z0-9._%+-]+:[a-zA-Z0-9._%+/-]+$";
}

interface SourceRuntime {
  ajv: Ajv;
  sourceRoot: string | undefined;
  rockide: boolean;
  /** Compiled validators by schema URI (a routed root: one per set of selected version branches). */
  compiled: Map<string, Promise<ValidateFunction>>;
  /** Loaded root schemas and their format_version routes. */
  roots: Map<string, Promise<{ schema: JsonObject; routes: VersionRoute[] }>>;
  /** Schema files added ahead of a compile, by URI. */
  preloaded: Map<string, Promise<JsonObject>>;
  /** URIs whose full transitive `$ref` closure has already been loaded and added to Ajv. */
  preloadedTrees: Set<string>;
}

function makeAjv(dialect: "draft-07" | "2020-12"): Ajv {
  // V8's Maglev tier keeps gigabytes of native memory for the thousands of `validateN` functions Ajv generates from
  // rockide's schemas (measured on Node 26: 4.2 GB RSS against a 0.5 GB heap for one add-on, then 9 s of teardown
  // when the process exits). Leaving those functions to the other tiers costs no measurable speed.
  setFlagsFromString("--maglev-filter=-validate*");
  const opts = {
    strict: false,
    allErrors: true,
    verbose: true,
    validateFormats: false,
    validateSchema: false,
    allowUnionTypes: true,
    unicodeRegExp: false,
    logger: false as const,
    inlineRefs: false,
    // Ajv's code optimizer costs a fifth of the compile time and makes the generated validators no faster here.
    code: { optimize: false },
  };
  const ajv = dialect === "2020-12" ? new Ajv2020(opts) : new Ajv(opts);
  // Rockide gates removed fields per format_version with `deprecated`, and the engine dump marks removed block
  // components with it; the game rejects such fields, so it is a validation keyword here, not an annotation.
  ajv.removeKeyword("deprecated");
  ajv.addKeyword({
    keyword: "deprecated",
    schemaType: "boolean",
    validate: (schemaValue: boolean) => schemaValue !== true,
    errors: false,
  });
  // rockide 0.2 `x-format-version` ranges, expanded in `formatrange.ts`.
  const inRange: SchemaValidateFunction = (ranges: VersionRange[], data: unknown) => {
    const ok = inRanges(data, ranges);
    inRange.errors = ok ? [] : [{ keyword: RANGE_KEYWORD, message: `must be a format_version in ${ranges.map((r) => r.text).join(" or ")}`, params: {} }];
    return ok;
  };
  ajv.addKeyword({ keyword: RANGE_KEYWORD, schemaType: "array", validate: inRange });
  return ajv;
}

class SchemaRuntime {
  private readonly runtimes = new Map<string, SourceRuntime>();

  private runtime(key: string, dialect: "draft-07" | "2020-12", sourceRoot: string | undefined, rockide: boolean): SourceRuntime {
    let r = this.runtimes.get(key);
    if (!r) {
      const ajv = makeAjv(dialect);
      r = { ajv, sourceRoot, rockide, compiled: new Map(), roots: new Map(), preloaded: new Map(), preloadedTrees: new Set() };
      const rt = r;
      ajv.opts.loadSchema = (uri: string) => this.load(uri, rt);
      this.runtimes.set(key, r);
    }
    return r;
  }

  /**
   * Load and add every schema file `schema` reaches through `$ref`, before it compiles. Ajv's `compileAsync` loads one
   * missing file per failed compile and then starts the compile over, which for rockide's entity schemas (hundreds of
   * component files) multiplied the compile time.
   */
  private async preload(schema: JsonObject, rt: SourceRuntime): Promise<void> {
    const seen = new Set<string>();
    let frontier: JsonObject[] = [schema];
    while (frontier.length) {
      const next = new Set<string>();
      for (const s of frontier) {
        for (const ref of refsOf(s)) {
          const uri = ref.split("#")[0] as string;
          if (uri.startsWith("file:") && !rt.preloadedTrees.has(uri) && !seen.has(uri)) {
            seen.add(uri);
            next.add(uri);
          }
        }
      }
      if (!next.size) break;
      frontier = await Promise.all(
        [...next].map((uri) => {
          let p = rt.preloaded.get(uri);
          if (!p) {
            p = this.load(uri, rt).then((loaded) => {
              if (!rt.ajv.refs[uri] && !rt.ajv.schemas[uri]) rt.ajv.addSchema(loaded);
              return loaded;
            });
            rt.preloaded.set(uri, p);
          }
          return p;
        }),
      );
    }
    for (const uri of seen) rt.preloadedTrees.add(uri);
  }

  private async load(uri: string, rt: SourceRuntime): Promise<JsonObject> {
    const path = fileURLToPath(uri);
    const raw = structuredClone(await readSchemaJson(path));
    const schema: JsonObject = isPlainObject(raw) ? raw : {};
    delete schema.$schema;
    schema.$id = uri;
    await absolutizeRefs(schema, path, rt.sourceRoot);
    if (/[\\/]server[\\/]block[\\/][^\\/]+[\\/]States\.json$/.test(path)) blockStateValues(schema);
    oneOfToAnyOf(schema);
    widenContradictoryTypes(schema);
    discriminatedUnions(schema);
    if (rt.rockide) {
      const posix = path.split("\\").join("/");
      expandFormatVersions(schema, rt.sourceRoot ? await rockideLatestVersion(rt.sourceRoot) : undefined);
      if (posix.endsWith("/server/loot_table/condition.json")) flatMatchTool(schema);
      if (posix.endsWith("/vanilla/definition/identifier.json")) identifierPath(schema);
      await vscodeMerge(schema, uri, rt.sourceRoot, { uri, schema });
      tupleItems(schema);
    }
    return schema;
  }

  /**
   * The validator for one document. A root schema that routes by `format_version` (`allOf: [{if: {properties:
   * {format_version}}, then}]`, rockide's per-version folders) compiles only the branches the document's
   * `format_version` selects, so one file costs its own version's schemas instead of every version's.
   */
  async validator(choice: SchemaChoice, opts: SchemaOptions, formatVersion?: unknown): Promise<ValidateFunction> {
    const rockide = choice.source === "rockide";
    const sourceRoot = rockide ? opts.rockideSchemasDir : engineSchemasBase(opts);
    // Rockide writes JSON Schema 2020-12; the engine dump is draft-07.
    const rt = this.runtime(`${choice.source}|${sourceRoot}`, rockide ? "2020-12" : "draft-07", sourceRoot, rockide);
    const uri = pathToFileURL(choice.file).href;
    let root = rt.roots.get(uri);
    if (!root) {
      root = this.load(uri, rt).then((schema) => ({ schema, routes: versionRoutes(schema, rt.ajv) }));
      rt.roots.set(uri, root);
    }
    const { schema, routes } = await root;
    const probe = formatVersion === undefined ? {} : { format_version: formatVersion };
    const picked = routes.filter((r) => r.test(probe)).map((r) => r.index);
    const key = routes.length ? `${uri}?branches=${picked.join(",")}` : uri;
    let p = rt.compiled.get(key);
    if (!p) {
      p = (async () => {
        const routed = new Set(routes.map((r) => r.index));
        const variant = routes.length ? structuredClone(schema) : schema;
        if (routes.length) {
          variant.$id = key;
          variant.allOf = (schema.allOf as unknown[]).filter((_, i) => !routed.has(i) || picked.includes(i));
        }
        await this.preload(variant, rt);
        return (routes.length ? undefined : rt.ajv.getSchema(uri)) ?? rt.ajv.compileAsync(variant);
      })();
      rt.compiled.set(key, p);
    }
    return p;
  }
}

interface VersionRoute {
  /** Index of the branch in the root's `allOf`. */
  index: number;
  /** Its `if`, compiled: whether a document with this `format_version` takes the branch. */
  test: ValidateFunction;
}

/** The `allOf` branches of a root schema whose `if` looks at `format_version` alone. */
function versionRoutes(schema: JsonObject, ajv: Ajv): VersionRoute[] {
  const routes: VersionRoute[] = [];
  for (const [index, branch] of (Array.isArray(schema.allOf) ? schema.allOf : []).entries()) {
    const cond = isPlainObject(branch) ? branch.if : undefined;
    if (!isPlainObject(cond) || !isPlainObject(cond.properties) || !("then" in branch) || "else" in branch) continue;
    if (Object.keys(cond.properties).join() !== "format_version" || Object.keys(cond).some((k) => k !== "properties" && k !== "required")) continue;
    // Require `format_version` in the route probe so a document missing `format_version` does not match every version folder.
    routes.push({ index, test: ajv.compile({ ...cond, required: ["format_version"] }) });
  }
  return routes;
}

const runtime = new SchemaRuntime();

export interface SchemaIssue {
  keyword: string;
  /** Absolute pointer into the document. */
  pointer: string;
  /** Pointer to highlight: the offending key for property-name errors. */
  keyPointer?: string;
  message: string;
  /** Calibration signatures (what the complaint is about, independent of location). */
  signatures: string[];
}

function jsonType(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "number") return Number.isInteger(v) ? "integer" : "number";
  return typeof v;
}

function short(v: unknown): string {
  const s = JSON.stringify(v) ?? String(v);
  return s.length > 60 ? `${s.slice(0, 57)}...` : s;
}

function addAncestors(set: Set<string>, path: string, includeSelf: boolean): void {
  if (includeSelf) set.add(path);
  let i = path.lastIndexOf("/");
  while (i >= 0) {
    const parent = path.slice(0, i);
    if (set.has(parent)) break;
    set.add(parent);
    i = parent.lastIndexOf("/");
  }
}

const WRAPPERS: Record<string, true> = { anyOf: true, oneOf: true, if: true, $ref: true };
const ALTERNATIVE: Record<string, true> = { type: true, enum: true, const: true };

/** Keep the explanation: drop wrapper errors and wrong-alternative complaints, merge type alternatives. */
export function reduceErrors(errors: readonly ErrorObject[]): ErrorObject[] {
  let es = errors.filter((e) => !(e.keyword === "if" || e.keyword === "$ref"));
  const nonWrapperUnder = new Set<string>();
  for (const o of es) if (!WRAPPERS[o.keyword]) addAncestors(nonWrapperUnder, o.instancePath, true);
  es = es.filter((e) => !(WRAPPERS[e.keyword] && nonWrapperUnder.has(e.instancePath)));

  const nonWrapperDeeper = new Set<string>();
  for (const o of es) if (!WRAPPERS[o.keyword]) addAncestors(nonWrapperDeeper, o.instancePath, false);
  es = es.filter((e) => !(ALTERNATIVE[e.keyword] && nonWrapperDeeper.has(e.instancePath)));

  // additionalProperties / unevaluatedProperties cascades: a property flagged at one path while errors inside that
  // same property explain it (another anyOf branch checked it, or the subschema that evaluates it failed)
  if (es.some((e) => e.keyword === "additionalProperties" || e.keyword === "unevaluatedProperties")) {
    const underNotAdd = new Set<string>();
    const underNotUneval = new Set<string>();
    for (const o of es) {
      if (o.keyword !== "additionalProperties") addAncestors(underNotAdd, o.instancePath, true);
      if (o.keyword !== "unevaluatedProperties") addAncestors(underNotUneval, o.instancePath, true);
    }
    es = es.filter((e) => {
      if (e.keyword === "additionalProperties" && e.params.additionalProperty !== undefined) {
        return !underNotAdd.has(pointerJoin(e.instancePath, String(e.params.additionalProperty)));
      }
      if (e.keyword === "unevaluatedProperties" && e.params.unevaluatedProperty !== undefined) {
        return !underNotUneval.has(pointerJoin(e.instancePath, String(e.params.unevaluatedProperty)));
      }
      return true;
    });
  }

  // propertyNames failures that a `deprecated` error already explains
  const deprecatedPaths = new Set<string>();
  for (const o of es) if (o.keyword === "deprecated") deprecatedPaths.add(o.instancePath);
  if (deprecatedPaths.size) {
    es = es.filter((e) => !(e.keyword === "propertyNames" && deprecatedPaths.has(pointerJoin(e.instancePath, String(e.params.propertyName)))));
  }
  // merge type/enum/const alternatives at the same path into one error, and `required` alternatives of one anyOf
  // (a document that names none of a discriminated union's branches) into one "needs one of"
  const out: ErrorObject[] = [];
  const merged = new Map<string, ErrorObject>();
  const seen = new Set<string>();
  for (const e of es) {
    const anyOfRequired = e.keyword === "required" && /\/anyOf\/\d+\/required$/.test(e.schemaPath);
    if (ALTERNATIVE[e.keyword] || anyOfRequired) {
      const mergeKey = anyOfRequired ? `${e.instancePath}|${e.schemaPath.replace(/\/anyOf\/\d+\/required$/, "")}|required` : e.instancePath;
      const prev = merged.get(mergeKey);
      if (prev) {
        const alts = (prev.params.alternatives as ErrorObject[]) ?? [prev];
        prev.params = { ...prev.params, alternatives: [...alts, e] };
        continue;
      }
      const copy = { ...e, params: { ...e.params } };
      merged.set(mergeKey, copy);
      out.push(copy);
      continue;
    }
    const key = `${e.instancePath}|${e.keyword}|${JSON.stringify(e.params)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}

function expectation(e: ErrorObject): string {
  if (e.keyword === "type") return String(e.params.type).split(",").join(" or ");
  if (e.keyword === "enum") {
    const vals = (e.params.allowedValues as unknown[]) ?? [];
    return `one of ${vals.slice(0, 8).map(short).join(", ")}${vals.length > 8 ? `, ... (${vals.length} values)` : ""}`;
  }
  if (e.keyword === "const") return short(e.params.allowedValue);
  return e.message ?? e.keyword;
}

function where(pointer: string): string {
  const segs = parsePointer(pointer);
  return segs.length ? segs.slice(-2).join(".") : "document";
}

function seg(s: string | undefined): string {
  return s === undefined ? "" : /^\d+$/.test(s) ? "#" : s;
}

/** Turn one reduced Ajv error into an issue (pointer made absolute by `base`). */
export function toIssue(e: ErrorObject, base: string, kindKey: string): SchemaIssue {
  const pointer = `${base}${e.instancePath}`;
  const segs = parsePointer(pointer);
  const last = seg(segs[segs.length - 1]);
  const cat = kindKey;
  switch (e.keyword) {
    case "type":
    case "enum":
    case "const": {
      const alts = (e.params.alternatives as ErrorObject[] | undefined) ?? [e];
      const expected = [...new Set(alts.flatMap((a) => (a.keyword === "type" ? String(a.params.type).split(",") : [expectation(a)])))].join(" or ");
      return {
        keyword: alts.some((a) => a.keyword === "type") ? "type" : e.keyword,
        pointer,
        message: `${where(pointer)}: must be ${expected} (got ${jsonType(e.data)} ${short(e.data)})`,
        signatures: [`${cat}|${e.keyword}|${last}|${jsonType(e.data)}|${alts.map(expectation).sort().join("/")}`],
      };
    }
    case "required": {
      const alts = ((e.params.alternatives as ErrorObject[] | undefined) ?? [e]).map((a) => String(a.params.missingProperty));
      if (alts.length > 1) {
        const named = alts.slice(0, 8).map((p) => `"${p}"`).join(", ");
        return {
          keyword: "required",
          pointer,
          message: `${where(pointer)}: needs one of ${named}${alts.length > 8 ? `, ... (${alts.length} properties)` : ""}`,
          signatures: [`${cat}|required|${[...alts].sort().join("/")}`],
        };
      }
      const missing = alts[0] as string;
      return {
        keyword: "required",
        pointer,
        message: `${where(pointer)}: missing required property "${missing}"`,
        signatures: [`${cat}|required|${missing}`],
      };
    }
    case "additionalProperties": {
      const prop = String(e.params.additionalProperty);
      return {
        keyword: e.keyword,
        pointer: pointerJoin(pointer, prop),
        keyPointer: pointerJoin(pointer, prop),
        message: `${where(pointer)}: unknown property "${prop}"`,
        signatures: [`${cat}|${e.keyword}|${prop}`],
      };
    }
    case "unevaluatedProperties": {
      const prop = String(e.params.unevaluatedProperty);
      return {
        keyword: e.keyword,
        pointer: pointerJoin(pointer, prop),
        keyPointer: pointerJoin(pointer, prop),
        message: `${where(pointer)}: unknown property "${prop}"`,
        signatures: [`${cat}|additionalProperties|${prop}`],
      };
    }
    case "propertyNames": {
      const prop = String(e.params.propertyName);
      return {
        keyword: e.keyword,
        pointer: pointerJoin(pointer, prop),
        keyPointer: pointerJoin(pointer, prop),
        message: `${where(pointer)}: property "${prop}" is not allowed here`,
        signatures: [`${cat}|propertyNames|${prop}`],
      };
    }
    case "deprecated": {
      const msg = (e.parentSchema as JsonObject | undefined)?.deprecationMessage;
      return {
        keyword: e.keyword,
        pointer,
        keyPointer: pointer,
        message: `${where(pointer)}: removed/deprecated at this format_version${typeof msg === "string" ? ` (${msg})` : ""}`,
        signatures: [`${cat}|deprecated|${last}`],
      };
    }
    default:
      return {
        keyword: e.keyword,
        pointer,
        message: `${where(pointer)}: ${e.message ?? e.keyword}`,
        signatures: [`${cat}|${e.keyword}|${segs.slice(-2).map(seg).join("/")}`],
      };
  }
}

function kebab(s: string): string {
  return s.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`).replace(/^\$/, "");
}

export interface EvaluateResult {
  issues: SchemaIssue[];
  /** Set when the schema did not list the file's format_version and an older one was used. */
  fallback?: { from: string; to: string };
}

/** Errors of one document against its schema, reduced to issues. Throws if the schema cannot compile. */
export async function evaluate(value: unknown, choice: SchemaChoice, kindKey: string, opts: SchemaOptions): Promise<EvaluateResult> {
  let instance: unknown = value;
  for (const s of parsePointer(choice.pointer)) instance = (instance as JsonObject)[s];
  const validate = await runtime.validator(choice, opts, isPlainObject(instance) ? instance.format_version : undefined);
  const key = `${choice.source}:${kindKey}`;
  validate(instance);
  let reduced = reduceErrors(validate.errors ?? []);
  let fallback: { from: string; to: string } | undefined;
  // Rockide-style format_version enums: validate with the nearest older version the schema knows.
  const fvErr = reduced.find((e) => e.instancePath === "/format_version" && e.keyword === "enum");
  const fv = formatVersionOf(instance);
  if (fvErr && fv && versionTuple(fv).length) {
    const known = ((fvErr.params.allowedValues as unknown[]) ?? []).filter(
      (v): v is string => typeof v === "string" && versionTuple(v).length > 0,
    );
    const older = known.filter((v) => compareTuples(versionTuple(v), versionTuple(fv)) <= 0);
    older.sort((a, b) => compareTuples(versionTuple(a), versionTuple(b)));
    const to = older[older.length - 1];
    if (to) {
      const fallbackValidate = await runtime.validator(choice, opts, to);
      fallbackValidate({ ...(instance as JsonObject), format_version: to });
      reduced = reduceErrors(fallbackValidate.errors ?? []);
      fallback = { from: fv, to };
    }
  }
  const issues = reduced.map((e) => toIssue(e, choice.pointer, key));
  return fallback ? { issues, fallback } : { issues };
}

/**
 * Every `format_version` the schemas know for a file, oldest first: the routed rockide schema's `format_version`
 * enum, else the engine schema folders of the file's kind (`legacy` and beta folders excluded). Empty when no schema
 * names versions for it.
 */
export async function knownFormatVersions(packKind: PackKind, rel: string, kind: FileKind, value: unknown, opts: SchemaOptions): Promise<string[]> {
  if (kind === "manifest" || !isPlainObject(value)) return [];
  const found = new Set<string>();
  const rockide = await rockideChoice(packKind, rel, opts);
  if (rockide) {
    try {
      const validate = await runtime.validator(rockide, opts, "sculkwire:none");
      validate({ ...value, format_version: "sculkwire:none" });
      const e = (validate.errors ?? []).find((x) => x.instancePath === "/format_version" && x.keyword === "enum");
      for (const v of (e?.params.allowedValues as unknown[] | undefined) ?? []) if (typeof v === "string" && versionTuple(v).length) found.add(v);
    } catch {
      // a schema that cannot compile names no versions
    }
  }
  const engineBase = engineSchemasBase(opts);
  if (engineBase) {
    const rockideMax = found.size
      ? [...found].sort((a, b) => compareTuples(versionTuple(a), versionTuple(b))).at(-1)
      : undefined;
    const rockideMaxTuple = rockideMax ? versionTuple(rockideMax) : [];
    for (const c of (await engineIndex(engineBase)).get(kind) ?? []) {
      if (c.versionText === "legacy" || !subtreeExists(value, c.root.pointer)) continue;
      if (!rockideMaxTuple.length || compareTuples(c.version, rockideMaxTuple) > 0) found.add(c.versionText);
    }
  }
  return [...found].sort((a, b) => compareTuples(versionTuple(a), versionTuple(b)));
}

/** What vanilla content tells about the schemas: complaints it triggers (gaps). */
export interface Calibration {
  signatures: Set<string>;
}

const calibrationMemo = memoAsync<Calibration>();

/**
 * Signatures of schema complaints vanilla content triggers (computed once per samples checkout + schema
 * sources, cached under `cacheDir('validate')`). The game loads vanilla, so a shared complaint is a schema gap.
 */
export function calibration(
  identity: string,
  opts: SchemaOptions,
  vanillaFiles: () => Promise<{ packKind: PackKind; rel: string; kind: FileKind; value: unknown }[]>,
): Promise<Calibration> {
  const key = createHash("sha1")
    .update(JSON.stringify([identity, engineSchemasBase(opts) ?? "", opts.rockideSchemasDir ?? "", CALIBRATION_VERSION]))
    .digest("hex")
    .slice(0, 16);
  return calibrationMemo(key, async () => {
    const file = cacheDir("validate", `calibration-${key}.json`);
    const cached = await readJsonOr<{ signatures: string[] }>(file);
    if (cached) return { signatures: new Set(cached.signatures) };
    const signatures = new Set<string>();
    for (const f of await vanillaFiles()) {
      const choice = await chooseSchema(f.packKind, f.rel, f.kind, f.value, opts);
      if (!choice) continue;
      try {
        const { issues } = await evaluate(f.value, choice, f.kind, opts);
        for (const i of issues) for (const s of i.signatures) signatures.add(s);
      } catch {
        // schema that cannot compile: nothing to calibrate
      }
    }
    await writeFileAtomic(file, JSON.stringify({ signatures: [...signatures].sort() }));
    return { signatures };
  });
}

export interface SchemaFileResult {
  choice?: SchemaChoice;
  diagnostics: Omit<Finding, "file">[];
}

/** Game rules no schema encodes, each measured on BDS. */
function gameRules(kind: FileKind, value: unknown, doc: JsonDocument): Omit<Finding, "file">[] {
  const out: Omit<Finding, "file">[] = [];
  if (kind !== "item" && kind !== "block") return out;
  const fv = formatVersionOf(value);
  const root = kind === "item" ? "minecraft:item" : "minecraft:block";
  const mc = ((value as JsonObject)?.[root] as JsonObject | undefined)?.description as JsonObject | undefined;
  const group = (mc?.menu_category as JsonObject | undefined)?.group;
  if (typeof group === "string" && !group.includes(":") && fv && compareTuples(versionTuple(fv), [1, 21, 60]) >= 0) {
    const pointer = `/${root}/description/menu_category/group`;
    out.push({
      severity: "error",
      code: "schema.menu-group-namespace",
      message: `menu_category.group '${group}' needs a namespace from format_version 1.21.60; the game rejects the whole ${kind}`,
      hint: `use "minecraft:${group}"`,
      pointer,
      range: rangeAtPointer(doc, pointer),
    });
  }
  return out;
}

export interface SchemaFileArgs {
  packKind: PackKind;
  rel: string;
  kind: FileKind;
  doc: JsonDocument;
  opts: SchemaOptions;
  /** Vanilla calibration: complaints vanilla also triggers become `schema.gap` warnings. */
  calibration?: Calibration;
  /** Target game version tuple; a newer `format_version` is an error. */
  gameVersion?: number[];
  channel?: string;
}

export async function checkSchemaFile(args: SchemaFileArgs): Promise<SchemaFileResult> {
  const { packKind, rel, kind, doc, opts } = args;
  const gaps = args.calibration?.signatures;
  const value = doc.value;
  const diagnostics: Omit<Finding, "file">[] = [];
  if (value === undefined) return { diagnostics };
  if (packKind === "behavior") diagnostics.push(...gameRules(kind, value, doc));
  const fv = formatVersionOf(value);
  if (fv && args.gameVersion && kind !== "manifest") {
    const t = versionTuple(fv);
    if (t.length && compareTuples(t.slice(0, 3), args.gameVersion.slice(0, 3)) > 0) {
      diagnostics.push({
        severity: "error",
        code: "schema.format-version-too-new",
        message: `format_version ${fv} is newer than Minecraft ${args.gameVersion.join(".")} (${args.channel ?? "stable"}); the game rejects the file`,
        pointer: "/format_version",
        range: rangeAtPointer(doc, "/format_version"),
      });
    }
  }
  const choice = await chooseSchema(packKind, rel, kind, value, opts);
  if (!choice) return { diagnostics };
  let result: EvaluateResult;
  try {
    result = await evaluate(value, choice, kind, opts);
  } catch (err) {
    diagnostics.push({
      severity: "warning",
      code: "schema.unavailable",
      message: `schema ${choice.label} could not be evaluated: ${errorMessage(err).slice(0, 200)}`,
      range: rangeAtPointer(doc, ""),
    });
    return { choice, diagnostics };
  }
  if (result.fallback) {
    diagnostics.push({
      severity: "warning",
      code: "schema.format-version-fallback",
      message: `${choice.label} has no schema for format_version ${result.fallback.from}; validated with ${result.fallback.to}`,
      pointer: "/format_version",
      range: rangeAtPointer(doc, "/format_version"),
    });
  }
  let errors = 0;
  for (const issue of result.issues) {
    const range = issue.keyPointer ? rangeAtPointer(doc, issue.keyPointer, true) : rangeAtPointer(doc, issue.pointer);
    const isGap = gaps !== undefined && issue.signatures.every((s) => gaps.has(s));
    if (isGap) {
      diagnostics.push({
        severity: "warning",
        code: "schema.gap",
        message: `${issue.message} (vanilla content triggers this too: schema gap)`,
        pointer: issue.pointer,
        range,
      });
      continue;
    }
    errors++;
    if (errors > MAX_ERRORS_PER_FILE) {
      diagnostics.push({
        severity: "error",
        code: "schema.truncated",
        message: `more than ${MAX_ERRORS_PER_FILE} schema errors; the rest are omitted`,
        range: rangeAtPointer(doc, ""),
      });
      break;
    }
    diagnostics.push({ severity: "error", code: `schema.${kebab(issue.keyword)}`, message: issue.message, pointer: issue.pointer, range });
  }
  return { choice, diagnostics };
}
