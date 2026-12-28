/**
 * Cross-file references: everything a file names (textures, geometry, animations, loot tables, functions,
 * sound events, entity/item/block ids, ...) must exist in the add-on or in vanilla. Every finding carries the
 * range of the referencing JSON value.
 */
import { posix, resolve } from "node:path";
import type { Severity } from "../core/diagnostic.ts";
import { isPlainObject, type JsonObject } from "../core/json.ts";
import { IMAGE_EXT, SOUND_EXT, unsubpack } from "./classify.ts";
import { mapConcurrent } from "../core/async.ts";
import { type Context, type Pack } from "./context.ts";
import { pointerJoin } from "./jsonc.ts";
import { parseMcfunctionLine } from "./mcfunction.ts";

export type RefKind =
  | "entity"
  | "client_entity"
  | "attachable"
  | "item"
  | "block"
  | "geometry"
  | "render_controller"
  | "animation_rp"
  | "animation_controller_rp"
  | "animation_bp"
  | "animation_controller_bp"
  | "texture_file"
  | "item_texture"
  | "terrain_texture"
  | "loot_table"
  | "trade_table"
  | "sound_event"
  | "sound_file"
  | "function"
  | "particle"
  | "lang"
  | "rp_item"
  | "block_rp"
  | "voxel_shape"
  | "poi_block"
  | "poi_tag";

/** kind -> name -> where it is defined. */
export type Index = Map<RefKind, Map<string, { pack: Pack; rel: string }[]>>;
/** Vanilla names per kind (serializable). */
export type VanillaNames = Partial<Record<RefKind | "biome" | "effect" | "enchantment" | "feature" | "dimension", Set<string>>>;

const BUILTIN_TEXTURES: Record<string, true> = { "atlas.terrain": true, "atlas.items": true, "textures/misc/missing_texture": true };
const LOOT_PATH = /^loot_tables\/.+\.json$/;
const TRADE_PATH = /^trading\/.+\.json$/;
const TEXTURE_SET_EXT = /\.texture_set\.json$/i;
const TEXTURE_SET_FIELDS = [
  "color",
  "metalness_emissive_roughness",
  "normal",
  "heightmap",
  "metalness_emissive_roughness_subsurface",
] as const;
const BP_INDEX_DIRS: Record<string, true> = {
  entities: true,
  items: true,
  blocks: true,
  loot_tables: true,
  trading: true,
  animations: true,
  animation_controllers: true,
  shapes: true,
  voxel_shapes: true,
  poi: true,
};
const RP_INDEX_DIRS: Record<string, true> = {
  entity: true,
  attachables: true,
  models: true,
  render_controllers: true,
  animations: true,
  animation_controllers: true,
  particles: true,
  items: true,
};
const RP_INDEX_FILES: Record<string, true> = {
  "textures/item_texture.json": true,
  "textures/terrain_texture.json": true,
  "sounds/sound_definitions.json": true,
  "blocks.json": true,
};
const RECIPE_ITEM_KEYS = ["key", "ingredients", "result", "input", "output", "base", "addition", "template", "unlock", "reagent"];
/** Kinds whose names are namespaced identifiers (`ns:name`). */
const IDENTIFIER_KINDS: RefKind[] = ["entity", "client_entity", "item", "block", "particle", "attachable", "voxel_shape", "poi_block", "poi_tag"];

const LABEL: Record<RefKind, string> = {
  entity: "entity",
  client_entity: "client entity",
  attachable: "attachable",
  item: "item",
  block: "block",
  geometry: "geometry",
  render_controller: "render controller",
  animation_rp: "resource-pack animation",
  animation_controller_rp: "resource-pack animation controller",
  animation_bp: "behavior-pack animation",
  animation_controller_bp: "behavior-pack animation controller",
  texture_file: "texture file",
  item_texture: "item_texture.json key",
  terrain_texture: "terrain_texture.json key",
  loot_table: "loot table",
  trade_table: "trade table",
  sound_event: "sound definition",
  sound_file: "sound file",
  function: "function",
  particle: "particle",
  lang: "lang key",
  rp_item: "resource-pack item",
  block_rp: "blocks.json entry",
  voxel_shape: "voxel shape",
  poi_block: "POI block type",
  poi_tag: "POI tag",
};

/** Stable code slug per kind: `reference.<slug>-missing`. */
const SLUG: Record<RefKind, string> = {
  entity: "entity",
  client_entity: "client-entity",
  attachable: "attachable",
  item: "item",
  block: "block",
  geometry: "geometry",
  render_controller: "render-controller",
  animation_rp: "animation",
  animation_controller_rp: "animation-controller",
  animation_bp: "animation",
  animation_controller_bp: "animation-controller",
  texture_file: "texture",
  item_texture: "item-texture",
  terrain_texture: "terrain-texture",
  loot_table: "loot-table",
  trade_table: "trade-table",
  sound_event: "sound-event",
  sound_file: "sound-file",
  function: "function",
  particle: "particle",
  lang: "lang-key",
  rp_item: "item",
  block_rp: "block",
  voxel_shape: "voxel-shape",
  poi_block: "poi-block",
  poi_tag: "poi-tag",
};


function obj(v: unknown): JsonObject | undefined {
  return isPlainObject(v) ? v : undefined;
}

function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** `{root: {description: {...}}}` -> [root object, description]. */
function desc(data: unknown, rootKey: string): [JsonObject | undefined, JsonObject | undefined] {
  const root = obj(obj(data)?.[rootKey]);
  return [root, obj(root?.description)];
}

function stripExt(rel: string, re: RegExp): string {
  return rel.replace(re, "");
}

function subpackOf(rel: string): string {
  const m = /^subpacks\/([^/]+)\//.exec(rel);
  return m ? (m[1] as string) : "";
}

function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function* walkStrings(value: unknown, pointer = ""): Generator<[string, string]> {
  if (typeof value === "string") yield [pointer, value];
  else if (Array.isArray(value)) for (let i = 0; i < value.length; i++) yield* walkStrings(value[i], pointerJoin(pointer, i));
  else if (value && typeof value === "object")
    for (const [k, v] of Object.entries(value)) yield* walkStrings(v, pointerJoin(pointer, k));
}

/** Index what each pack defines. */
export async function indexPacks(ctx: Context, packs: readonly Pack[], idx: Index = new Map()): Promise<Index> {
  const add = (kind: RefKind, name: unknown, pack: Pack, rel: string): void => {
    if (typeof name !== "string" || !name) return;
    let m = idx.get(kind);
    if (!m) idx.set(kind, (m = new Map()));
    let list = m.get(name);
    if (!list) m.set(name, (list = []));
    list.push({ pack, rel });
  };
  const jsonTargets: { pack: Pack; rel: string; norm: string; top: string; bp: boolean }[] = [];
  const langTargets: { pack: Pack; rel: string }[] = [];
  for (const pack of packs) {
    const bp = pack.kind === "behavior";
    if (!bp && pack.kind !== "resource") continue;
    for (const rel of pack.files) {
      const norm = unsubpack(rel);
      const top = norm.split("/", 1)[0] as string;
      if (!bp) {
        if (top === "textures" && IMAGE_EXT.test(norm)) add("texture_file", stripExt(norm, IMAGE_EXT), pack, rel);
        else if (top === "textures" && TEXTURE_SET_EXT.test(norm)) add("texture_file", stripExt(norm, TEXTURE_SET_EXT), pack, rel);
        else if (top === "sounds" && SOUND_EXT.test(norm)) add("sound_file", stripExt(norm, SOUND_EXT), pack, rel);
        else if (top === "texts" && norm.endsWith("/en_US.lang")) langTargets.push({ pack, rel });
      } else if (top === "functions" && norm.toLowerCase().endsWith(".mcfunction")) {
        add("function", norm.slice("functions/".length, -".mcfunction".length), pack, rel);
      }
      if (!norm.toLowerCase().endsWith(".json")) continue;
      if (bp ? BP_INDEX_DIRS[top] : RP_INDEX_DIRS[top] || RP_INDEX_FILES[norm]) {
        jsonTargets.push({ pack, rel, norm, top, bp });
      }
    }
  }
  const [langTexts, jsonValues] = await Promise.all([
    mapConcurrent(langTargets, 32, ({ pack, rel }) => ctx.text(pack, rel)),
    mapConcurrent(jsonTargets, 32, ({ pack, rel }) => ctx.value(pack, rel)),
  ]);
  for (let i = 0; i < langTargets.length; i++) {
    const { pack, rel } = langTargets[i] as { pack: Pack; rel: string };
    for (const line of (langTexts[i] ?? "").split(/\r?\n/)) {
      const eq = line.indexOf("=");
      if (eq > 0 && !line.startsWith("#")) add("lang", line.slice(0, eq).trim(), pack, rel);
    }
  }
  for (let i = 0; i < jsonTargets.length; i++) {
    const data = jsonValues[i];
    const d = obj(data);
    if (!d && !Array.isArray(data)) continue;
    const { pack, rel, norm, top, bp } = jsonTargets[i] as { pack: Pack; rel: string; norm: string; top: string; bp: boolean };
    if (bp) {
      if (top === "entities") add("entity", desc(data, "minecraft:entity")[1]?.identifier, pack, rel);
      else if (top === "items") add("item", desc(data, "minecraft:item")[1]?.identifier, pack, rel);
      else if (top === "blocks") add("block", desc(data, "minecraft:block")[1]?.identifier, pack, rel);
      else if (top === "loot_tables") add("loot_table", norm, pack, rel);
      else if (top === "trading") add("trade_table", norm, pack, rel);
      else if (top === "animations") for (const k of Object.keys(obj(d?.animations) ?? {})) add("animation_bp", k, pack, rel);
      else if (top === "animation_controllers")
        for (const k of Object.keys(obj(d?.animation_controllers) ?? {})) add("animation_controller_bp", k, pack, rel);
      else if (top === "shapes" || top === "voxel_shapes")
        add("voxel_shape", desc(data, "minecraft:voxel_shape")[1]?.identifier, pack, rel);
      else if (top === "poi") {
        const sub = norm.split("/")[1];
        if (sub === "blocks") add("poi_block", desc(data, "minecraft:poi_block")[1]?.identifier, pack, rel);
        else if (sub === "tags") add("poi_tag", desc(data, "minecraft:poi_tag")[1]?.identifier, pack, rel);
      }
    } else {
      if (top === "entity") add("client_entity", desc(data, "minecraft:client_entity")[1]?.identifier, pack, rel);
      else if (top === "attachables") add("attachable", desc(data, "minecraft:attachable")[1]?.identifier, pack, rel);
      else if (top === "models" && d) {
        for (const g of arr(d["minecraft:geometry"])) add("geometry", obj(obj(g)?.description)?.identifier, pack, rel);
        for (const k of Object.keys(d)) if (k.startsWith("geometry.")) add("geometry", k.split(":", 1)[0], pack, rel);
      } else if (top === "render_controllers")
        for (const k of Object.keys(obj(d?.render_controllers) ?? {})) add("render_controller", k, pack, rel);
      else if (top === "animations") for (const k of Object.keys(obj(d?.animations) ?? {})) add("animation_rp", k, pack, rel);
      else if (top === "animation_controllers")
        for (const k of Object.keys(obj(d?.animation_controllers) ?? {})) add("animation_controller_rp", k, pack, rel);
      else if (norm === "textures/item_texture.json")
        for (const k of Object.keys(obj(d?.texture_data) ?? {})) add("item_texture", k, pack, rel);
      else if (norm === "textures/terrain_texture.json")
        for (const k of Object.keys(obj(d?.texture_data) ?? {})) add("terrain_texture", k, pack, rel);
      else if (norm === "sounds/sound_definitions.json" && d) {
        const defs = obj(d.sound_definitions) ?? d;
        for (const k of Object.keys(defs)) if (k !== "format_version") add("sound_event", k, pack, rel);
      } else if (top === "particles") add("particle", desc(data, "particle_effect")[1]?.identifier, pack, rel);
      else if (top === "items") add("rp_item", desc(data, "minecraft:item")[1]?.identifier, pack, rel);
      else if (norm === "blocks.json" && d) for (const k of Object.keys(d)) if (k !== "format_version") add("block_rp", k, pack, rel);
    }
  }
  return idx;
}

export interface ReferenceOptions {
  /** Vanilla names; without them, names that might be vanilla are reported as warnings. */
  vanilla?: VanillaNames;
  /** Missing texture/sound files become warnings (generated packs that ship no binaries). */
  assetsOptional?: boolean;
  /** Absolute file path: still index all packs, but validate references in this file alone. */
  focus?: string;
}

export class ReferenceChecker {
  readonly ctx: Context;
  readonly packs: readonly Pack[];
  readonly opts: ReferenceOptions;
  idx: Index = new Map();
  hasRp = false;
  hasBp = false;
  hasLang = false;
  /** Namespaces of identifiers the add-on defines (for judging names without a vanilla index). */
  namespaces = new Set<string>();
  /** Populated directory prefixes in resource packs (normalized, trailing `/`), for O(1) `ownDir` checks. */
  private rpDirs = new Set<string>();
  private initialized = false;

  constructor(ctx: Context, packs: readonly Pack[], opts: ReferenceOptions) {
    this.ctx = ctx;
    this.packs = packs;
    this.opts = opts;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    this.idx = await indexPacks(this.ctx, this.packs);
    this.hasRp = this.packs.some((p) => p.kind === "resource");
    this.hasBp = this.packs.some((p) => p.kind === "behavior");
    this.hasLang = (this.idx.get("lang")?.size ?? 0) > 0;
    for (const p of this.packs) {
      if (p.kind !== "resource") continue;
      for (const f of p.files) {
        const norm = unsubpack(f);
        let slash = norm.lastIndexOf("/");
        while (slash > 0) {
          const d = norm.slice(0, slash + 1);
          if (this.rpDirs.has(d)) break;
          this.rpDirs.add(d);
          slash = norm.lastIndexOf("/", slash - 1);
        }
      }
    }
    for (const k of IDENTIFIER_KINDS) {
      for (const name of this.idx.get(k)?.keys() ?? []) {
        const ns = name.split(":", 1)[0];
        if (name.includes(":") && ns && ns !== "minecraft") this.namespaces.add(ns.toLowerCase());
      }
    }
  }

  defined(kind: RefKind, name: string): boolean {
    return this.idx.get(kind)?.has(name) === true;
  }

  known(kind: RefKind, name: string): boolean {
    return this.defined(kind, name) || this.opts.vanilla?.[kind]?.has(name) === true;
  }

  /** Severity for a missing name: game-measured legacy policy, softened when vanilla cannot be checked. */
  severityFor(kind: RefKind, name: string): { severity: Severity; unverified?: string } {
    if (name.startsWith("minecraft:")) return { severity: "warning" };
    if (kind === "function") return { severity: "error" };
    const tokens = name.toLowerCase().split(/[^a-z0-9]+/);
    const ours = tokens.some((t) => this.namespaces.has(t));
    if (kind === "texture_file" || kind === "sound_file") {
      // Samples ship few or no binary assets, so absence from vanilla proves little. A missing file is the
      // add-on's when it names the add-on's namespace or sits in a folder the add-on itself populates.
      const dir = name.slice(0, name.lastIndexOf("/") + 1);
      const ownDir = dir !== "" && this.rpDirs.has(dir);
      if (ours || ownDir) return { severity: "error" };
      return {
        severity: "warning",
        unverified: this.opts.vanilla
          ? "not in the vanilla samples, which omit many engine assets; check the name if this is not a built-in file"
          : "no vanilla index: pass samplesRoot (--samples) to check vanilla names",
      };
    }
    if (this.opts.vanilla) return { severity: "error" };
    if (IDENTIFIER_KINDS.includes(kind) ? name.includes(":") : ours) return { severity: "error" };
    return { severity: "warning", unverified: "no vanilla index: pass samplesRoot (--samples) to check vanilla names" };
  }

  async missing(pack: Pack, rel: string, pointer: string, kind: RefKind, name: string, severity?: Severity): Promise<void> {
    // Without a vanilla index `minecraft:` names cannot be judged (with one they are warnings: engine aliases).
    if (!this.opts.vanilla && name.startsWith("minecraft:")) return;
    if ((kind === "loot_table" || kind === "trade_table") && this.packs.some((p) => p.fileSet.has(name))) {
      await this.ctx.at(pack, rel, pointer, {
        severity: "error",
        code: `reference.${SLUG[kind]}-missing`,
        message: `${LABEL[kind]} '${name}' exists but the game cannot load it (see its JSON errors)`,
      });
      return;
    }
    const judged = this.severityFor(kind, name);
    let sev = severity ?? judged.severity;
    let prefix = "";
    if ((kind === "texture_file" || kind === "sound_file") && this.opts.assetsOptional) {
      sev = "warning";
      prefix = "missing asset: ";
    }
    const where = this.opts.vanilla ? "the add-on or vanilla" : "the add-on";
    const d = {
      severity: sev,
      code: `reference.${SLUG[kind]}-missing`,
      message: `${prefix}${LABEL[kind]} '${name}' not found in ${where}`,
    };
    await this.ctx.at(
      pack,
      rel,
      pointer,
      judged.unverified && !severity ? { ...d, hint: judged.unverified } : d,
    );
  }

  async need(pack: Pack, rel: string, pointer: string, kind: RefKind, name: unknown, severity?: Severity): Promise<void> {
    if (typeof name !== "string" || !name) return;
    const normalized = kind === "texture_file" ? stripExt(name, IMAGE_EXT) : name;
    if (kind === "texture_file" && BUILTIN_TEXTURES[normalized]) return;
    if (!this.known(kind, normalized)) await this.missing(pack, rel, pointer, kind, normalized, severity);
  }

  async item(pack: Pack, rel: string, pointer: string, name: unknown): Promise<void> {
    if (typeof name !== "string" || !name || name.startsWith("tag:")) return;
    let base = name.replace(/:\d+$/, "");
    if (!base.includes(":")) base = `minecraft:${base}`;
    if (this.known("item", base) || this.known("block", base)) return;
    // `<entity id>_spawn_egg` items exist for every spawnable entity.
    if (base.endsWith("_spawn_egg") && this.known("entity", base.slice(0, -"_spawn_egg".length))) return;
    await this.missing(pack, rel, pointer, "item", base);
  }

  async run(): Promise<void> {
    await this.init();
    const focus = this.opts.focus ? resolve(this.opts.focus) : undefined;
    await this.duplicates(focus);
    const jsonTargets: { pack: Pack; rel: string }[] = [];
    for (const pack of this.packs) {
      for (const rel of pack.files) {
        if (focus !== undefined && !samePath(resolve(pack.dir, rel), focus)) continue;
        const low = rel.toLowerCase();
        if (pack.kind === "behavior" && low.endsWith(".mcfunction")) await this.mcfunction(pack, rel);
        if (low.endsWith(".json") && (pack.kind === "behavior" || pack.kind === "resource")) jsonTargets.push({ pack, rel });
      }
    }
    const values = await mapConcurrent(jsonTargets, 32, ({ pack, rel }) => this.ctx.value(pack, rel));
    for (let i = 0; i < jsonTargets.length; i++) {
      const data = values[i];
      if (!data || typeof data !== "object") continue;
      const { pack, rel } = jsonTargets[i] as { pack: Pack; rel: string };
      if (pack.kind === "behavior") await this.behaviorFile(pack, rel, data);
      else if (pack.kind === "resource") await this.resourceFile(pack, rel, data);
    }
  }

  async duplicates(focus?: string): Promise<void> {
    const packIds = new Map(this.packs.map((p, i) => [p, i]));
    const kinds: [RefKind, Severity, string][] = [
      ["entity", "error", "/minecraft:entity/description/identifier"],
      ["item", "error", "/minecraft:item/description/identifier"],
      ["block", "error", "/minecraft:block/description/identifier"],
      ["client_entity", "warning", "/minecraft:client_entity/description/identifier"],
      ["render_controller", "warning", ""],
      ["geometry", "warning", ""],
      ["animation_rp", "warning", ""],
      ["animation_bp", "warning", ""],
    ];
    for (const [kind, severity, idPointer] of kinds) {
      for (const [name, where] of this.idx.get(kind) ?? []) {
        // Group by subpack scope so subpack overrides of base files (or sibling subpack tiers) are not flagged as duplicates.
        const byScope = new Map<string, { pack: Pack; rel: string }[]>();
        for (const w of where) {
          const sub = subpackOf(w.rel);
          const scope = sub ? `${packIds.get(w.pack) ?? 0}|${sub}` : "";
          let list = byScope.get(scope);
          if (!list) byScope.set(scope, (list = []));
          list.push(w);
        }
        for (const group of byScope.values()) {
          const uniq = [...new Map(group.map((w) => [this.ctx.label(w.pack, w.rel), w])).entries()].sort((a, b) =>
            a[0].localeCompare(b[0]),
          );
          if (uniq.length < 2) continue;
          const [firstLabel] = uniq[0] as [string, unknown];
          for (const [, w] of uniq.slice(1)) {
            if (focus !== undefined && !samePath(resolve(w.pack.dir, w.rel), focus)) continue;
            const pointer =
              idPointer ||
              (kind === "render_controller"
                ? pointerJoin("/render_controllers", name)
                : kind === "geometry"
                  ? ""
                  : pointerJoin("/animations", name));
            await this.ctx.at(w.pack, w.rel, pointer, {
              severity,
              code: `reference.duplicate-${SLUG[kind]}`,
              message: `${LABEL[kind]} '${name}' is also defined in ${firstLabel}`,
            });
          }
        }
      }
    }
  }

  async mcfunction(pack: Pack, rel: string): Promise<void> {
    const lines = (await this.ctx.lines(pack, rel)) ?? [];
    for (let n = 0; n < lines.length; n++) {
      const ref = parseMcfunctionLine(lines[n] as string).functionRef;
      if (!ref) continue;
      const name = ref.raw.replace(/^"|"$/g, "");
      if (this.known("function", name)) continue;
      await this.ctx.add(pack, rel, {
        severity: "error",
        code: "reference.function-missing",
        source: "mcfunction",
        message: `function '${name}' not found (no functions/${name}.mcfunction in the behavior pack)`,
        range: { start: { line: n + 1, column: ref.col }, end: { line: n + 1, column: ref.col + ref.raw.length } },
      });
    }
  }

  async behaviorFile(pack: Pack, rel: string, data: object): Promise<void> {
    const norm = unsubpack(rel);
    const top = norm.split("/", 1)[0];
    for (const [pointer, s] of walkStrings(data)) {
      if (LOOT_PATH.test(s)) await this.need(pack, rel, pointer, "loot_table", s);
      else if (TRADE_PATH.test(s)) await this.need(pack, rel, pointer, "trade_table", s);
      else if (top === "entities" && s.startsWith("/")) {
        const ref = parseMcfunctionLine(s).functionRef;
        if (ref) await this.need(pack, rel, pointer, "function", ref.raw.replace(/^"|"$/g, ""));
      }
    }
    const d = obj(data);
    if (norm === "functions/tick.json" && d) {
      const values = arr(d.values);
      for (let i = 0; i < values.length; i++) await this.need(pack, rel, `/values/${i}`, "function", values[i]);
    }
    if (!d) return;
    if (top === "entities") await this.bpEntity(pack, rel, d);
    else if (top === "items") await this.bpItem(pack, rel, d);
    else if (top === "blocks") await this.bpBlock(pack, rel, d);
    else if (top === "spawn_rules") {
      const [, sd] = desc(d, "minecraft:spawn_rules");
      if (sd) await this.need(pack, rel, "/minecraft:spawn_rules/description/identifier", "entity", sd.identifier);
    } else if (top === "recipes") await this.recipe(pack, rel, d);
    else if (top === "dialogue") await this.bpDialogue(pack, rel, d);
    else if (top === "animations") await this.bpAnimation(pack, rel, d);
    else if (top === "animation_controllers") await this.bpAnimationController(pack, rel, d);
    else if (top === "loot_tables") await this.lootPools(pack, rel, "/pools", d.pools);
    else if (top === "trading") {
      for (const [pointer, s] of walkStrings(d)) if (pointer.endsWith("/item")) await this.item(pack, rel, pointer, s);
    } else if (top === "poi" && norm.startsWith("poi/blocks/")) {
      const blocks = arr(obj(d["minecraft:poi_block"])?.blocks);
      for (let i = 0; i < blocks.length; i++) await this.need(pack, rel, `/minecraft:poi_block/blocks/${i}`, "block", blocks[i]);
    }
  }

  async lootPools(pack: Pack, rel: string, base: string, val: unknown): Promise<void> {
    const pools = arr(val);
    for (let pi = 0; pi < pools.length; pi++) {
      const entries = arr(obj(pools[pi])?.entries);
      for (let ei = 0; ei < entries.length; ei++) {
        await this.lootEntry(pack, rel, `${base}/${pi}/entries/${ei}`, entries[ei]);
      }
    }
  }

  async lootEntry(pack: Pack, rel: string, pointer: string, val: unknown): Promise<void> {
    const e = obj(val);
    if (!e) return;
    const kind = typeof e.type === "string" ? e.type.replace(/^minecraft:/, "") : "";
    if (kind === "item") await this.item(pack, rel, `${pointer}/name`, e.name);
    else if (kind === "alternatives") {
      const children = arr(e.children);
      for (let ci = 0; ci < children.length; ci++) {
        await this.lootEntry(pack, rel, `${pointer}/children/${ci}`, children[ci]);
      }
    }
    if ("pools" in e) await this.lootPools(pack, rel, `${pointer}/pools`, e.pools);
  }

  async commandString(pack: Pack, rel: string, pointer: string, s: string, requireSlash: boolean): Promise<void> {
    if (requireSlash && !s.trimStart().startsWith("/")) return;
    const ref = parseMcfunctionLine(s).functionRef;
    if (ref) await this.need(pack, rel, pointer, "function", ref.raw.replace(/^"|"$/g, ""));
  }

  async commandList(pack: Pack, rel: string, pointer: string, val: unknown, requireSlash: boolean): Promise<void> {
    if (typeof val === "string") {
      await this.commandString(pack, rel, pointer, val, requireSlash);
    } else if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) {
        const entry = val[i];
        if (typeof entry === "string") await this.commandString(pack, rel, `${pointer}/${i}`, entry, requireSlash);
      }
    }
  }

  async bpDialogue(pack: Pack, rel: string, data: JsonObject): Promise<void> {
    const scenes = arr(obj(data["minecraft:npc_dialogue"])?.scenes);
    for (let si = 0; si < scenes.length; si++) {
      const scene = obj(scenes[si]);
      if (!scene) continue;
      const base = `/minecraft:npc_dialogue/scenes/${si}`;
      await this.commandList(pack, rel, `${base}/on_open_commands`, scene.on_open_commands, false);
      await this.commandList(pack, rel, `${base}/on_close_commands`, scene.on_close_commands, false);
      const buttons = arr(scene.buttons);
      for (let bi = 0; bi < buttons.length; bi++) {
        const btn = obj(buttons[bi]);
        if (!btn) continue;
        await this.commandList(pack, rel, `${base}/buttons/${bi}/commands`, btn.commands, false);
      }
    }
  }

  async bpAnimation(pack: Pack, rel: string, data: JsonObject): Promise<void> {
    for (const [animId, anim] of Object.entries(obj(data.animations) ?? {})) {
      const timeline = obj(obj(anim)?.timeline);
      if (!timeline) continue;
      const base = `${pointerJoin("/animations", animId)}/timeline`;
      for (const [t, entry] of Object.entries(timeline)) {
        await this.commandList(pack, rel, pointerJoin(base, t), entry, true);
      }
    }
  }

  async bpAnimationController(pack: Pack, rel: string, data: JsonObject): Promise<void> {
    for (const [acId, ac] of Object.entries(obj(data.animation_controllers) ?? {})) {
      const states = obj(obj(ac)?.states);
      if (!states) continue;
      const base = `${pointerJoin("/animation_controllers", acId)}/states`;
      for (const [stateId, state] of Object.entries(states)) {
        const st = obj(state);
        if (!st) continue;
        const stateBase = pointerJoin(base, stateId);
        await this.commandList(pack, rel, `${stateBase}/on_entry`, st.on_entry, true);
        await this.commandList(pack, rel, `${stateBase}/on_exit`, st.on_exit, true);
      }
    }
  }

  async animate(pack: Pack, rel: string, base: string, scripts: JsonObject | undefined, anims: JsonObject): Promise<void> {
    const animate = arr(scripts?.animate);
    for (let i = 0; i < animate.length; i++) {
      const a = animate[i];
      const name = obj(a) ? Object.keys(a as JsonObject)[0] : a;
      if (typeof name === "string" && !(name in anims)) {
        await this.ctx.at(pack, rel, `${base}/scripts/animate/${i}`, {
          severity: "error",
          code: "reference.animate-undeclared",
          message: `animate entry '${name}' is not a key of description.animations`,
        });
      }
    }
  }

  async bpEntity(pack: Pack, rel: string, data: JsonObject): Promise<void> {
    const [, d] = desc(data, "minecraft:entity");
    if (!d) return;
    const base = "/minecraft:entity/description";
    const anims = obj(d.animations) ?? {};
    for (const [k, v] of Object.entries(anims)) {
      if (typeof v === "string")
        await this.need(pack, rel, pointerJoin(`${base}/animations`, k), v.startsWith("controller.") ? "animation_controller_bp" : "animation_bp", v);
    }
    await this.animate(pack, rel, base, obj(d.scripts), anims);
    const ident = d.identifier;
    if (typeof ident !== "string" || ident.startsWith("minecraft:")) return;
    if (this.hasRp && !this.known("client_entity", ident)) {
      await this.ctx.at(pack, rel, `${base}/identifier`, {
        severity: "warning",
        code: "reference.client-entity-missing",
        message: `entity '${ident}' has no client entity in the resource pack (it will render invisible)`,
      });
    }
    if (this.hasLang && !this.defined("lang", `entity.${ident}.name`)) {
      await this.ctx.at(pack, rel, `${base}/identifier`, {
        severity: "warning",
        code: "lang.key-missing",
        message: `lang key 'entity.${ident}.name' missing from texts/en_US.lang`,
        hint: `add 'entity.${ident}.name=<Name>' to texts/en_US.lang`,
      });
    }
  }

  async bpItem(pack: Pack, rel: string, data: JsonObject): Promise<void> {
    const [item, d] = desc(data, "minecraft:item");
    if (!item) return;
    const comps = obj(item.components) ?? {};
    const icon = comps["minecraft:icon"];
    const base = "/minecraft:item/components/minecraft:icon";
    const refs: [string, unknown][] = [];
    if (typeof icon === "string") refs.push([base, icon]);
    else if (obj(icon)) {
      const io = icon as JsonObject;
      if (typeof io.texture === "string") refs.push([`${base}/texture`, io.texture]);
      for (const [k, v] of Object.entries(obj(io.textures) ?? {})) refs.push([pointerJoin(`${base}/textures`, k), v]);
    }
    if (this.hasRp) for (const [p, name] of refs) await this.need(pack, rel, p, "item_texture", name);
    const ident = d?.identifier;
    if (
      this.hasLang &&
      typeof ident === "string" &&
      !ident.startsWith("minecraft:") &&
      !("minecraft:display_name" in comps) &&
      !this.defined("lang", `item.${ident}`) &&
      !this.defined("lang", `item.${ident}.name`)
    ) {
      await this.ctx.at(pack, rel, "/minecraft:item/description/identifier", {
        severity: "warning",
        code: "lang.key-missing",
        message: `lang key 'item.${ident}' missing from texts/en_US.lang and no minecraft:display_name`,
      });
    }
  }

  async bpBlock(pack: Pack, rel: string, data: JsonObject): Promise<void> {
    const [block, d] = desc(data, "minecraft:block");
    if (!block) return;
    const parts: [string, unknown][] = [["/minecraft:block/components", block.components]];
    const perms = arr(block.permutations);
    for (let i = 0; i < perms.length; i++) parts.push([`/minecraft:block/permutations/${i}/components`, obj(perms[i])?.components]);
    let hasDisplay = false;
    for (const [base, c] of parts) {
      const comps = obj(c);
      if (!comps) continue;
      hasDisplay ||= "minecraft:display_name" in comps;
      const geo = comps["minecraft:geometry"];
      const gname = typeof geo === "string" ? geo : obj(geo)?.identifier;
      if (typeof gname === "string" && !gname.startsWith("minecraft:geometry.") && this.hasRp) {
        await this.need(pack, rel, `${base}/minecraft:geometry${typeof geo === "string" ? "" : "/identifier"}`, "geometry", gname);
      }
      const mats = obj(comps["minecraft:material_instances"]);
      if (mats && this.hasRp) {
        for (const [k, m] of Object.entries(mats)) {
          const tex = obj(m)?.texture;
          if (typeof tex === "string")
            await this.need(pack, rel, `${pointerJoin(`${base}/minecraft:material_instances`, k)}/texture`, "terrain_texture", tex);
        }
      }
      const col = comps["minecraft:collision_box"];
      if (typeof col === "string" && col !== "minecraft:empty" && col !== "minecraft:unit_cube") {
        await this.need(pack, rel, `${base}/minecraft:collision_box`, "voxel_shape", col);
      }
    }
    const ident = d?.identifier;
    if (
      this.hasLang &&
      typeof ident === "string" &&
      !ident.startsWith("minecraft:") &&
      !hasDisplay &&
      !this.defined("lang", `tile.${ident}.name`)
    ) {
      await this.ctx.at(pack, rel, "/minecraft:block/description/identifier", {
        severity: "warning",
        code: "lang.key-missing",
        message: `lang key 'tile.${ident}.name' missing from texts/en_US.lang and no minecraft:display_name`,
      });
    }
  }

  async recipe(pack: Pack, rel: string, data: JsonObject): Promise<void> {
    for (const [rk, b] of Object.entries(data)) {
      const body = obj(b);
      if (!rk.startsWith("minecraft:recipe_") || !body) continue;
      for (const key of RECIPE_ITEM_KEYS) {
        if (!(key in body)) continue;
        const base = `${pointerJoin("", rk)}/${key}`;
        const val = body[key];
        if (typeof val === "string") {
          await this.item(pack, rel, base, val);
          continue;
        }
        for (const [pointer, s] of walkStrings(val, base)) {
          const leaf = pointer.slice(pointer.lastIndexOf("/") + 1);
          if (
            leaf === "item" ||
            (/^\d+$/.test(leaf) && (key === "ingredients" || key === "result")) ||
            (key === "key" && pointer.split("/").length === 4)
          )
            await this.item(pack, rel, pointer, s);
        }
      }
    }
  }

  async resourceFile(pack: Pack, rel: string, data: object): Promise<void> {
    const norm = unsubpack(rel);
    const top = norm.split("/", 1)[0];
    if (norm === "textures/flipbook_textures.json") {
      // flipbook atlas_tile names are free-form; their `flipbook_texture` paths are files
      for (const [i, entry] of arr(data).entries()) {
        const tex = obj(entry)?.flipbook_texture;
        if (typeof tex === "string") await this.need(pack, rel, `/${i}/flipbook_texture`, "texture_file", tex);
      }
      return;
    }
    const d = obj(data);
    if (!d) return;
    if (top === "entity" || top === "attachables") {
      await this.clientDescription(pack, rel, d, top === "entity" ? "minecraft:client_entity" : "minecraft:attachable");
    } else if (norm === "textures/item_texture.json" || norm === "textures/terrain_texture.json") {
      for (const [k, v] of Object.entries(obj(d.texture_data) ?? {}))
        await this.textureValue(pack, rel, `${pointerJoin("/texture_data", k)}/textures`, obj(v)?.textures);
    } else if (top === "textures" && TEXTURE_SET_EXT.test(norm)) {
      await this.textureSet(pack, rel, norm, d);
    } else if (norm === "sounds/sound_definitions.json") {
      const nested = obj(d.sound_definitions);
      const defs = nested ?? d;
      const base = nested ? "/sound_definitions" : "";
      for (const [ev, def] of Object.entries(defs)) {
        const sounds = arr(obj(def)?.sounds);
        for (let i = 0; i < sounds.length; i++) {
          const s = sounds[i];
          const name = obj(s) ? (s as JsonObject).name : s;
          const p = `${pointerJoin(base, ev)}/sounds/${i}${obj(s) ? "/name" : ""}`;
          if (typeof name === "string" && name) await this.need(pack, rel, p, "sound_file", name);
        }
      }
    } else if (norm === "sounds.json") {
      for (const [pointer, s] of walkStrings(d)) {
        const parts = pointer.split("/");
        const last = parts[parts.length - 1];
        if (s && (parts.slice(0, -1).includes("events") || last === "sound") && last !== "pitch" && last !== "volume")
          await this.need(pack, rel, pointer, "sound_event", s);
      }
    } else if (norm === "blocks.json") {
      for (const [b, def] of Object.entries(d)) {
        const dd = obj(def);
        if (!dd) continue;
        for (const key of ["textures", "carried_textures"]) {
          const t = dd[key];
          const p = `${pointerJoin("", b)}/${key}`;
          if (typeof t === "string") await this.need(pack, rel, p, "terrain_texture", t);
          else if (obj(t)) for (const [face, v] of Object.entries(t as JsonObject)) await this.need(pack, rel, pointerJoin(p, face), "terrain_texture", v);
        }
      }
    } else if (top === "particles") {
      const [, pd] = desc(d, "particle_effect");
      const tex = obj(pd?.basic_render_parameters)?.texture;
      if (typeof tex === "string")
        await this.need(pack, rel, "/particle_effect/description/basic_render_parameters/texture", "texture_file", tex);
    } else if (top === "items") {
      const [item] = desc(d, "minecraft:item");
      const icon = obj(item?.components)?.["minecraft:icon"];
      if (typeof icon === "string") await this.need(pack, rel, "/minecraft:item/components/minecraft:icon", "item_texture", icon);
    }
  }

  async textureSet(pack: Pack, rel: string, norm: string, data: JsonObject): Promise<void> {
    const ts = obj(data["minecraft:texture_set"]);
    if (!ts) return;
    const dir = posix.dirname(norm);
    for (const key of TEXTURE_SET_FIELDS) {
      const val = ts[key];
      if (typeof val !== "string" || !val || val.startsWith("#")) continue;
      const target = val.startsWith("textures/") ? posix.normalize(val) : posix.join(dir, val);
      await this.need(pack, rel, pointerJoin("/minecraft:texture_set", key), "texture_file", target);
    }
  }

  async textureValue(pack: Pack, rel: string, pointer: string, v: unknown): Promise<void> {
    if (typeof v === "string") {
      if (!BUILTIN_TEXTURES[v]) await this.need(pack, rel, pointer, "texture_file", v);
    } else if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) await this.textureValue(pack, rel, `${pointer}/${i}`, v[i]);
    } else if (typeof obj(v)?.path === "string") {
      await this.textureValue(pack, rel, `${pointer}/path`, (v as JsonObject).path);
    }
  }

  async clientDescription(pack: Pack, rel: string, data: JsonObject, root: string): Promise<void> {
    const [, d] = desc(data, root);
    if (!d) return;
    const base = `${pointerJoin("", root)}/description`;
    for (const [k, v] of Object.entries(obj(d.geometry) ?? {})) await this.need(pack, rel, pointerJoin(`${base}/geometry`, k), "geometry", v);
    const rcs = arr(d.render_controllers);
    for (let i = 0; i < rcs.length; i++) {
      const rc = rcs[i];
      const name = typeof rc === "string" ? rc : obj(rc) ? Object.keys(rc as JsonObject)[0] : undefined;
      await this.need(pack, rel, `${base}/render_controllers/${i}`, "render_controller", name);
    }
    const anims = obj(d.animations) ?? {};
    for (const [k, v] of Object.entries(anims)) {
      if (typeof v === "string")
        await this.need(pack, rel, pointerJoin(`${base}/animations`, k), v.startsWith("controller.") ? "animation_controller_rp" : "animation_rp", v);
    }
    for (const [k, v] of Object.entries(obj(d.textures) ?? {})) {
      if (typeof v === "string" && !BUILTIN_TEXTURES[v]) await this.need(pack, rel, pointerJoin(`${base}/textures`, k), "texture_file", v);
    }
    for (const [k, v] of Object.entries(obj(d.particle_effects) ?? {}))
      await this.need(pack, rel, pointerJoin(`${base}/particle_effects`, k), "particle", v);
    for (const [k, v] of Object.entries(obj(d.sound_effects) ?? {}))
      await this.need(pack, rel, pointerJoin(`${base}/sound_effects`, k), "sound_event", v);
    const egg = obj(d.spawn_egg);
    if (typeof egg?.texture === "string") await this.need(pack, rel, `${base}/spawn_egg/texture`, "item_texture", egg.texture);
    await this.animate(pack, rel, base, obj(d.scripts), anims);
    const ident = d.identifier;
    if (root === "minecraft:client_entity" && this.hasBp && typeof ident === "string" && !this.known("entity", ident)) {
      await this.ctx.at(pack, rel, `${base}/identifier`, {
        severity: "warning",
        code: "reference.entity-missing",
        message: `client entity '${ident}' has no behavior-pack entity in the add-on${this.opts.vanilla ? " or vanilla" : ""}`,
      });
    }
  }
}

/** Run every reference rule over the packs. */
export async function checkReferences(ctx: Context, packs: readonly Pack[], opts: ReferenceOptions): Promise<void> {
  await new ReferenceChecker(ctx, packs, opts).run();
}
