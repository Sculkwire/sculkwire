/** Upstream schema repairs on a hand-written tree in the rockide layout (no real rockide file is used). */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { PackKind } from "../core/project.ts";
import type { FileKind } from "./classify.ts";
import { parseJson } from "./jsonc.ts";
import { checkSchemaFile } from "./schema.ts";

const root = mkdtempSync(join(tmpdir(), "sculk-schemapatch-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const put = (rel: string, content: object | string): void => {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
};
const route = (glob: string, url: string) => `\t{\n\t\tfileMatch: ["${glob}"],\n\t\turl: "./${url}",\n\t},\n`;
put(
  "scripts/compile.ts",
  `const BP_ENTRIES: JsonValidationEntry[] = [\n${route("features/**/*.json", "schema/bedrock/server/features/_index.json")}${route(
    "feature_rules/**/*.json",
    "schema/bedrock/server/feature_rule/_index.json",
  )}${route("blocks/**/*.json", "schema/bedrock/server/block/_index.json")}${route("loot_tables/**/*.json", "schema/bedrock/server/loot_table/_index.json")}${route(
    "spawn_rules/**/*.json",
    "schema/bedrock/server/spawn_rule/_index.json",
  )}];\n`,
);
const S = "schema/bedrock/server";
const ID = "../../../vanilla/definition/identifier.json";
put("schema/vanilla/definition/identifier.json", { type: "string", pattern: "^[a-zA-Z0-9._%+-]+:[a-zA-Z0-9._%+-]+$" });
// Features: one oneOf branch per feature kind, each telling itself apart by its required key (rockide's shape).
put(`${S}/features/_index.json`, {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  unevaluatedProperties: false,
  required: ["format_version"],
  properties: { format_version: { type: "string" } },
  oneOf: ["ore", "aggregate", "scatter"].map((k) => ({ required: [`minecraft:${k}_feature`], $ref: `./${k}.json` })),
});
for (const k of ["ore", "aggregate", "scatter"]) {
  put(`${S}/features/${k}.json`, {
    type: "object",
    additionalProperties: false,
    required: ["format_version", `minecraft:${k}_feature`],
    properties: {
      format_version: { type: "string" },
      [`minecraft:${k}_feature`]: {
        type: "object",
        additionalProperties: false,
        required: ["description", "count"],
        properties: { description: { type: "object", properties: { identifier: { $ref: ID } } }, count: { type: "integer", minimum: 1 } },
      },
    },
  });
}
put(`${S}/feature_rule/_index.json`, {
  type: "object",
  properties: { description: { type: "object", properties: { places_feature: { anyOf: [{ $ref: "../../../vanilla/definition/identifier.json" }, { enum: ["minecraft:x"] }] } } } },
});
// Block component whose outer `type` rules out its own boolean branch (rockide's selection_box).
put(`${S}/block/_index.json`, {
  type: "object",
  properties: {
    "minecraft:selection_box": { type: "object", oneOf: [{ type: "boolean" }, { type: "object", additionalProperties: false, properties: { origin: { type: "array" } } }] },
  },
});
// Loot conditions shaped like rockide 0.2: the flat condition checked against the match_tool fields.
put(`${S}/loot_table/_index.json`, { type: "object", properties: { conditions: { type: "array", items: { $ref: "./condition.json" } } } });
put(`${S}/loot_table/condition.json`, {
  type: "object",
  required: ["condition"],
  unevaluatedProperties: false,
  properties: { condition: { type: "string", enum: ["match_tool", "random_chance"] } },
  allOf: [
    { if: { properties: { condition: { const: "match_tool" } }, required: ["condition"] }, then: { $ref: "#/$defs/match_tool" } },
    { if: { properties: { condition: { const: "random_chance" } }, required: ["condition"] }, then: { properties: { chance: { type: "number" } } } },
  ],
  $defs: {
    match_tool: {
      type: "object",
      additionalProperties: false,
      properties: { count: { type: "integer" }, "minecraft:match_tool_filter_any": { type: "array", items: { type: "string" } } },
    },
  },
});
// Spawn rule conditions: an anyOf told apart by a required `type` const on each branch, plus one where `type` is optional.
put(`${S}/spawn_rule/_index.json`, {
  type: "object",
  properties: {
    rule: {
      oneOf: [
        { type: "object", required: ["type"], additionalProperties: false, properties: { type: { const: "herd" }, size: { type: "integer" } } },
        { type: "object", required: ["type"], additionalProperties: false, properties: { type: { const: "weight" }, weight: { type: "integer" } } },
      ],
    },
    optionalRule: {
      oneOf: [
        { type: "object", additionalProperties: false, properties: { type: { const: "herd" }, size: { type: "integer" } } },
        { type: "object", additionalProperties: false, properties: { type: { const: "weight" }, weight: { type: "integer" } } },
      ],
    },
  },
});

async function check(rel: string, kind: FileKind, value: object, packKind: PackKind = "behavior") {
  const doc = parseJson(JSON.stringify(value, null, 2));
  const r = await checkSchemaFile({ packKind, rel, kind, doc, opts: { rockideSchemasDir: root } });
  return r.diagnostics.map((d) => [d.code, d.pointer, d.message]);
}

const ore = (body: object) => ({ format_version: "1.21.0", "minecraft:ore_feature": { description: { identifier: "ns:ore" }, ...body } });

describe("discriminated oneOf branches", () => {
  it("check a document against the branch its key names, and nothing else", async () => {
    expect(await check("features/a.json", "feature", ore({ count: 2 }))).toEqual([]);
    expect(await check("features/a.json", "feature", ore({ count: 0, extra: 1 }))).toEqual([
      ["schema.additional-properties", "/minecraft:ore_feature/extra", 'minecraft:ore_feature: unknown property "extra"'],
      ["schema.minimum", "/minecraft:ore_feature/count", "minecraft:ore_feature.count: must be >= 1"],
    ]);
  });
  it("report one 'needs one of' when the document names no branch", async () => {
    expect(await check("features/a.json", "feature", { format_version: "1.21.0", "minecraft:unknown_feature": {} })).toEqual([
      ["schema.required", "", 'document: needs one of "minecraft:ore_feature", "minecraft:aggregate_feature", "minecraft:scatter_feature"'],
      ["schema.unevaluated-properties", "/minecraft:unknown_feature", 'document: unknown property "minecraft:unknown_feature"'],
    ]);
  });
  it("tell branches apart by a shared required const property and reject non-objects", async () => {
    expect(await check("spawn_rules/a.json", "spawn_rule", { rule: { type: "weight", weight: 2 } })).toEqual([]);
    expect(await check("spawn_rules/a.json", "spawn_rule", { rule: { type: "weight", size: 2 } })).toEqual([
      ["schema.additional-properties", "/rule/size", 'rule: unknown property "size"'],
    ]);
    expect(await check("spawn_rules/a.json", "spawn_rule", { rule: "weight" })).toEqual([
      ["schema.type", "/rule", 'rule: must be object (got string "weight")'],
    ]);
  });
  it("do not make an optional const property required", async () => {
    expect(await check("spawn_rules/a.json", "spawn_rule", { optionalRule: { size: 2 } })).toEqual([]);
    expect(await check("spawn_rules/a.json", "spawn_rule", { optionalRule: { weight: 3 } })).toEqual([]);
  });
});

describe("upstream schema repairs", () => {
  it("accept the boolean form of a component whose outer type contradicts its branches", async () => {
    expect(await check("blocks/a.json", "block", { "minecraft:selection_box": true })).toEqual([]);
    expect(await check("blocks/a.json", "block", { "minecraft:selection_box": "yes" })).toEqual([
      ["schema.type", "/minecraft:selection_box", 'minecraft:selection_box: must be object or boolean (got string "yes")'],
    ]);
  });
  it("accept flat match_tool conditions and still reject unknown fields", async () => {
    const cond = (c: object) => check("loot_tables/a.json", "loot_table", { conditions: [c] });
    expect(await cond({ condition: "match_tool", count: 1, "minecraft:match_tool_filter_any": ["minecraft:is_pickaxe"] })).toEqual([]);
    expect((await cond({ condition: "match_tool", colour: 1 })).map((d) => d[1])).toContain("/conditions/0/colour");
  });
  it("accept identifiers with a path in the name, never without a namespace", async () => {
    expect(await check("features/a.json", "feature", { format_version: "1.21.0", "minecraft:ore_feature": { description: { identifier: "ns:folder/ore" }, count: 1 } })).toEqual([]);
    expect(await check("feature_rules/a.json", "feature_rule", { description: { places_feature: "ns:folder/ore" } })).toEqual([]);
    expect((await check("feature_rules/a.json", "feature_rule", { description: { places_feature: "folder/ore" } })).map((d) => d[0])).toContain("schema.pattern");
  });
});
