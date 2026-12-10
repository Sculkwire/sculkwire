import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { E, writeRockideTree } from "../testing/rockidetree.ts";
import { validateProject } from "./index.ts";
import { parseJson } from "./jsonc.ts";
import { calibration, checkSchemaFile, chooseSchema, globToRegExp, knownFormatVersions } from "./schema.ts";

// A tiny hand-written engine-schema tree in the bedrock-samples `metadata/json_schemas` layout.
const root = mkdtempSync(join(tmpdir(), "sculk-schema-test-"));
const base = join(root, "metadata", "json_schemas");
function put(rel: string, schema: object): void {
  const file = join(base, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(schema));
}
put("server/item/1.20.50/Component.json", {
  type: "object",
  properties: { "minecraft:max_stack_size": { oneOf: [{ type: "integer" }, { type: "object", properties: { value: { type: "integer" } } }] } },
});
put("server/item/1.26.30/ItemDocument.json", {
  type: "object",
  required: ["description"],
  properties: { description: { $ref: "./description.json" }, components: { type: "object" } },
});
put("server/item/1.26.30/description.json", { type: "object", required: ["identifier"], properties: { identifier: { type: "string" } } });
put("server/item/beta/ItemDocument.json", { type: "object" });
afterAll(() => rmSync(root, { recursive: true, force: true }));

const item = (fv: string, components: object = {}) => ({ format_version: fv, "minecraft:item": { description: { identifier: "x:y" }, components } });

describe("schema selection by format_version", () => {
  it("picks the nearest engine version <= the file's, skipping beta", async () => {
    const opts = { samplesRoot: root };
    expect((await chooseSchema("behavior", "items/a.json", "item", item("1.21.0"), opts))?.label).toBe("engine server/item/1.20.50/Component.json");
    expect((await chooseSchema("behavior", "items/a.json", "item", item("1.26.40"), opts))?.label).toBe("engine server/item/1.26.30/ItemDocument.json");
    expect((await chooseSchema("behavior", "items/a.json", "item", item("1.26.30"), opts))?.version).toBe("1.26.30");
  });
  it("has no schema below the oldest engine version or without samples", async () => {
    expect(await chooseSchema("behavior", "items/a.json", "item", item("1.10"), { samplesRoot: root })).toBeUndefined();
    expect(await chooseSchema("behavior", "items/a.json", "item", item("1.26.40"), {})).toBeUndefined();
  });
  it("accepts a direct json_schemas-layout directory", async () => {
    expect((await chooseSchema("behavior", "items/a.json", "item", item("1.26.40"), { engineSchemasDir: base }))?.source).toBe("engine");
  });
  it("anchors directory globs at the pack root and handles unclosed braces", () => {
    expect(globToRegExp("entities/**/*.json").test("loot_tables/entities/x.json")).toBe(false);
    expect(globToRegExp("entities/**/*.json").test("entities/sub/x.json")).toBe(true);
    expect(globToRegExp("entities/{a.json").test("entities/{a.json")).toBe(true);
  });
  it("produces clean schema labels when schema dirs have a trailing slash", async () => {
    const c = await chooseSchema("behavior", "items/a.json", "item", item("1.26.40"), { engineSchemasDir: `${base}/` });
    expect(c?.label).toBe("engine server/item/1.26.30/ItemDocument.json");
  });
});

describe("schema errors", () => {
  it("reduce anyOf branches to one located error under the engine subtree", async () => {
    const text = JSON.stringify(item("1.21.0", { "minecraft:max_stack_size": "sixty" }), null, 2);
    const doc = parseJson(text);
    const r = await checkSchemaFile({ packKind: "behavior", rel: "items/a.json", kind: "item", doc, opts: { samplesRoot: root } });
    expect(r.diagnostics).toHaveLength(1);
    expect(r.diagnostics[0]).toMatchObject({
      severity: "error",
      code: "schema.type",
      pointer: "/minecraft:item/components/minecraft:max_stack_size",
      range: { start: { line: 8, column: 35 } },
    });
  });
  it("follows relative $refs and reports required properties", async () => {
    const doc = parseJson(JSON.stringify({ format_version: "1.26.40", "minecraft:item": { description: {} } }));
    const r = await checkSchemaFile({ packKind: "behavior", rel: "items/a.json", kind: "item", doc, opts: { samplesRoot: root } });
    expect(r.diagnostics.map((d) => [d.code, d.pointer])).toEqual([["schema.required", "/minecraft:item/description"]]);
  });
  it("flags a format_version newer than the target game", async () => {
    const doc = parseJson(JSON.stringify(item("1.30.0")));
    const r = await checkSchemaFile({ packKind: "behavior", rel: "items/a.json", kind: "item", doc, opts: {}, gameVersion: [1, 26, 60] });
    expect(r.diagnostics.map((d) => d.code)).toContain("schema.format-version-too-new");
  });
  it("demotes complaints vanilla shares to schema.gap", async () => {
    const doc = parseJson(JSON.stringify(item("1.21.0", { "minecraft:max_stack_size": "sixty" })));
    const first = await checkSchemaFile({ packKind: "behavior", rel: "items/a.json", kind: "item", doc, opts: { samplesRoot: root } });
    const pointer = first.diagnostics[0]?.pointer;
    expect(pointer).toBeDefined();
    const sig = "engine:item|type|minecraft:max_stack_size|string|integer/object";
    const r = await checkSchemaFile({
      packKind: "behavior",
      rel: "items/a.json",
      kind: "item",
      doc,
      opts: { samplesRoot: root },
      calibration: { signatures: new Set([sig]) },
    });
    expect(r.diagnostics.map((d) => [d.code, d.severity])).toEqual([["schema.gap", "warning"]]);
  });
});

describe("vanilla calibration", () => {
  it("is keyed by the schema sources, so a new rockide release recalibrates", async () => {
    const prevCache = process.env.SCULKWIRE_CACHE;
    process.env.SCULKWIRE_CACHE = join(root, "cache");
    try {
      let runs = 0;
      const files = async () => {
        runs++;
        return [];
      };
      await calibration("vanilla-id", { rockideSchemasDir: join(root, "rockide-v1") }, files);
      await calibration("vanilla-id", { rockideSchemasDir: join(root, "rockide-v1") }, files);
      expect(runs).toBe(1);
      await calibration("vanilla-id", { rockideSchemasDir: join(root, "rockide-v2") }, files);
      expect(runs).toBe(2);
    } finally {
      if (prevCache === undefined) delete process.env.SCULKWIRE_CACHE;
      else process.env.SCULKWIRE_CACHE = prevCache;
    }
  });
});

const tree = join(root, "rockide");
writeRockideTree(tree);
const COMMIT = "1".repeat(40);

describe("validator routing with rockide", () => {
  // An engine dump that also covers entities: rockide still wins where its fileMatch routes the file.
  const engine = join(root, "engine");
  mkdirSync(join(engine, "server", "entity", "1.21.0"), { recursive: true });
  writeFileSync(join(engine, "server", "entity", "1.21.0", "ActorDocument.json"), JSON.stringify({ type: "object" }));
  const mob = (components: object) => ({ format_version: "1.26.0", "minecraft:entity": { components } });

  it("prefers rockide and falls back to engine; nothing covers a file neither routes", async () => {
    const opts = { rockideSchemasDir: tree, engineSchemasDir: engine };
    const c = await chooseSchema("behavior", "entities/a.json", "entity", mob({}), opts);
    expect(c?.label).toBe(`rockide ${E}/_index.json`);
    expect((await chooseSchema("behavior", "entities/a.json", "entity", mob({}), { engineSchemasDir: engine }))?.source).toBe("engine");
    expect(await chooseSchema("behavior", "spawn_rules/x.json", "spawn_rule", {}, opts)).toBeUndefined();
  });

  it("reports unknown components the engine dump admits", async () => {
    const doc = parseJson(JSON.stringify(mob({ "minecraft:health": { value: 5 }, "minecraft:not_real": {} }), null, 2));
    const r = await checkSchemaFile({ packKind: "behavior", rel: "entities/a.json", kind: "entity", doc, opts: { rockideSchemasDir: tree, engineSchemasDir: engine } });
    expect(r.choice?.source).toBe("rockide");
    expect(r.diagnostics.map((d) => [d.severity, d.pointer])).toEqual([["error", "/minecraft:entity/components/minecraft:not_real"]]);
  });

  it("accepts flat match_tool conditions with range_min/range_max (Mojang docs) and still rejects unknown fields", async () => {
    const check = (condition: object) =>
      checkSchemaFile({
        packKind: "behavior",
        rel: "loot_tables/blocks/x.json",
        kind: "loot_table",
        doc: parseJson(JSON.stringify({ pools: [{ conditions: [condition] }] })),
        opts: { rockideSchemasDir: tree },
      });
    const ok = await check({ condition: "match_tool", count: 1, enchantments: [{ enchantment: "silk_touch", levels: { range_min: 1 } }] });
    expect(ok.diagnostics).toEqual([]);
    const bad = await check({ condition: "match_tool", enchantments: [{ enchantment: "silk_touch", levels: { range_minimum: 1 } }] });
    expect(bad.diagnostics.length).toBeGreaterThan(0);
  });

  it("does not route a document missing format_version into every version branch", async () => {
    // `minecraft:behavior.tempt` exists in 1.26.0 only; if missing format_version matched every branch, 1.21.0 would reject it.
    const doc = parseJson(JSON.stringify({ "minecraft:entity": { components: { "minecraft:behavior.tempt": { priority: 1 } } } }, null, 2));
    const r = await checkSchemaFile({ packKind: "behavior", rel: "entities/a.json", kind: "entity", doc, opts: { rockideSchemasDir: tree } });
    expect(r.diagnostics.map((d) => [d.code, d.pointer, d.message])).toEqual([
      ["schema.required", "", 'document: missing required property "format_version"'],
    ]);
  });

  it("merges local #refs and transitive relative external refs in vscodeMerge", async () => {
    const mergeTree = join(root, "rockide-merge");
    mkdirSync(join(mergeTree, "scripts"), { recursive: true });
    mkdirSync(join(mergeTree, "schema", "test", "sub"), { recursive: true });
    writeFileSync(
      join(mergeTree, "scripts", "compile.ts"),
      'const BP_ENTRIES: JsonValidationEntry[] = [\n\t{\n\t\tfileMatch: ["custom/**/*.json"],\n\t\turl: "./schema/test/root.json",\n\t},\n];\n',
    );
    writeFileSync(
      join(mergeTree, "schema", "test", "sub", "leaf.json"),
      JSON.stringify({ type: "object", properties: { from_leaf: { type: "string" } } }),
    );
    writeFileSync(
      join(mergeTree, "schema", "test", "mid.json"),
      JSON.stringify({ type: "object", $ref: "./sub/leaf.json", properties: { from_mid: { type: "integer" } } }),
    );
    writeFileSync(
      join(mergeTree, "schema", "test", "root.json"),
      JSON.stringify({
        type: "object",
        additionalProperties: false,
        properties: {
          localBox: { $ref: "#/$defs/localBase", additionalProperties: false, properties: { own: { type: "boolean" } } },
          extBox: { $ref: "./mid.json", additionalProperties: false, properties: { extra: { type: "boolean" } } },
        },
        $defs: { localBase: { type: "object", properties: { inherited: { type: "string" } } } },
      }),
    );
    const okDoc = parseJson(JSON.stringify({ localBox: { own: true, inherited: "ok" }, extBox: { extra: true, from_mid: 1, from_leaf: "hi" } }));
    const ok = await checkSchemaFile({ packKind: "behavior", rel: "custom/a.json", kind: "json", doc: okDoc, opts: { rockideSchemasDir: mergeTree } });
    expect(ok.diagnostics).toEqual([]);
    const badDoc = parseJson(JSON.stringify({ localBox: { nope: 1 }, extBox: { nope: 2 } }));
    const bad = await checkSchemaFile({ packKind: "behavior", rel: "custom/a.json", kind: "json", doc: badDoc, opts: { rockideSchemasDir: mergeTree } });
    expect(bad.diagnostics.map((d) => d.pointer)).toEqual(["/localBox/nope", "/extBox/nope"]);
  });

  it("fails open when no rockide copy resolves", async () => {
    const project = join(root, "project");
    mkdirSync(join(project, "BP", "entities"), { recursive: true });
    writeFileSync(
      join(project, "BP", "manifest.json"),
      JSON.stringify({
        format_version: 2,
        header: { name: "t", description: "", uuid: "11111111-1111-4111-8111-111111111111", version: [1, 0, 0], min_engine_version: [1, 21, 0] },
        modules: [{ type: "data", uuid: "22222222-2222-4222-8222-222222222222", version: [1, 0, 0] }],
      }),
    );
    writeFileSync(join(project, "BP", "entities", "a.json"), JSON.stringify(mob({ "minecraft:not_real": {} })));
    const none = await validateProject(project, { checks: ["schema"], engineSchemasDir: engine, resolveRockide: async () => ({ note: "unavailable (offline)" }) });
    expect(none.rockide).toEqual({ note: "unavailable (offline)" });
    expect(none.schemaSources["BP/entities/a.json"]).toBe("engine server/entity/1.21.0/ActorDocument.json");
    const used = await validateProject(project, { checks: ["schema"], resolveRockide: async () => ({ root: tree, commit: COMMIT }) });
    expect(used.rockide).toEqual({ root: tree, commit: COMMIT });
    expect(used.diagnostics.map((d) => d.code)).toContain("schema.unevaluated-properties");
  });

  it("prefers newer engine schemas when rockide LATEST_GAME_VERSION lags behind format_version and includes them in knownFormatVersions", async () => {
    const lagRockide = join(root, "rockide-lag");
    writeRockideTree(lagRockide);
    writeFileSync(
      join(lagRockide, "scripts", "format_version_range.ts"),
      'export class FormatVersionRange {\n\tprivate static readonly LATEST_GAME_VERSION = "1.26.60";\n}\n',
    );
    const newerEngine = join(root, "engine-newer");
    mkdirSync(join(newerEngine, "server", "entity", "1.26.70"), { recursive: true });
    writeFileSync(
      join(newerEngine, "server", "entity", "1.26.70", "ActorDocument.json"),
      JSON.stringify({ type: "object", properties: { components: { type: "object" } } }),
    );
    const opts = { rockideSchemasDir: lagRockide, engineSchemasDir: newerEngine };
    // 1.26.60 stays on rockide
    const atRockide = await chooseSchema("behavior", "entities/a.json", "entity", { format_version: "1.26.60", "minecraft:entity": { components: {} } }, opts);
    expect(atRockide?.source).toBe("rockide");
    // 1.26.70 switches to newer 1.26.70 engine schema
    const newer = await chooseSchema("behavior", "entities/a.json", "entity", { format_version: "1.26.70", "minecraft:entity": { components: {} } }, opts);
    expect(newer?.source).toBe("engine");
    expect(newer?.version).toBe("1.26.70");
    // Engine older than rockide's latest does not override rockide even for 1.26.70
    const olderEngine = await chooseSchema("behavior", "entities/a.json", "entity", { format_version: "1.26.70", "minecraft:entity": { components: {} } }, { rockideSchemasDir: lagRockide, engineSchemasDir: engine });
    expect(olderEngine?.source).toBe("rockide");
    // knownFormatVersions includes 1.26.70 from engine beyond rockide's max
    const versions = await knownFormatVersions("behavior", "entities/a.json", "entity", { format_version: "1.26.60", "minecraft:entity": { components: {} } }, opts);
    expect(versions).toContain("1.26.70");
  });
});
