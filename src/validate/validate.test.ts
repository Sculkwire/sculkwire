/** Targeted unit tests for validator bug fixes, new checks, MCP options and focus-mode behavior. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { cpSync, lutimesSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { validateProject, validateText } from "./index.ts";
import { parseMcfunctionLine } from "./mcfunction.ts";
import { register } from "./mcp.ts";

const tmp = mkdtempSync(join(tmpdir(), "sculk-validate-fixes-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function put(root: string, rel: string, content: string | Buffer | object): string {
  const abs = join(root, ...rel.split("/"));
  mkdirSync(dirname(abs), { recursive: true });
  if (Buffer.isBuffer(content)) writeFileSync(abs, content);
  else writeFileSync(abs, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  return abs;
}

function manifest(kind: "data" | "resources", n: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format_version: 2,
    header: {
      name: `pack_${n}`,
      description: "",
      uuid: `0000000${n}-0000-4000-8000-000000000001`,
      version: [1, 0, 0],
      min_engine_version: [1, 21, 0],
    },
    modules: [{ type: kind, uuid: `0000000${n}-0000-4000-8000-000000000002`, version: [1, 0, 0] }],
    ...extra,
  };
}

describe("BOM preservation via validateProject", () => {
  it("reports json.bom and lang.bom for UTF-8 BOM files on disk", async () => {
    const dir = join(tmp, "bom");
    put(dir, "BP/manifest.json", manifest("data", 1));
    put(dir, "RP/manifest.json", manifest("resources", 2));
    put(dir, "BP/items/bom.json", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"format_version":"1.21.0"}\n')]));
    put(dir, "RP/texts/en_US.lang", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("item.x:a=A\n")]));
    const r = await validateProject(dir, { checks: ["json", "lang"] });
    expect(r.diagnostics.map((d) => [d.code, d.file])).toEqual([
      ["json.bom", "BP/items/bom.json"],
      ["lang.bom", "RP/texts/en_US.lang"],
    ]);
  });
});

describe("mcfunction execute/run parsing and column locations", () => {
  it("does not treat 'run' in non-execute commands or inside quotes/selectors/dotted names as a subcommand", async () => {
    const dir = join(tmp, "mcfunc");
    put(dir, "BP/manifest.json", manifest("data", 1));
    put(dir, "BP/functions/sub/ok.mcfunction", "say ok\n");
    put(
      dir,
      "BP/functions/main.mcfunction",
      [
        "say You must run away!",
        "playanimation @s animation.mob.run default",
        "scoreboard objectives add run dummy",
        "execute as @a run say You must run away!",
        'execute as @a[name="run away",tag=run] run playanimation @s animation.mob.run default',
        'execute as @a run execute at @s run function "sub/ok"',
        "execute as @a[tag=sub/miss] run function sub/miss",
        "execute as @a run bogus arg",
      ].join("\n") + "\n",
    );
    // BP animation with quoted /function command
    put(dir, "BP/animations/test.json", {
      format_version: "1.10.0",
      animations: {
        "animation.test": {
          timeline: { "0.0": ['/function "sub/ok"', '/function "sub/missing_anim"'] },
        },
      },
    });
    const r = await validateProject(dir, {
      checks: ["mcfunction", "reference"],
      commands: ["execute", "function", "say", "playanimation", "scoreboard"],
    });
    const unknowns = r.diagnostics.filter((d) => d.code === "mcfunction.unknown-command");
    expect(unknowns.map((d) => [d.range?.start.line, d.range?.start.column, d.message])).toEqual([
      [8, 19, expect.stringContaining("'bogus'")],
    ]);
    const missingFns = r.diagnostics.filter((d) => d.code === "reference.function-missing");
    const mcMiss = missingFns.find((d) => d.file === "BP/functions/main.mcfunction");
    expect(mcMiss?.range).toEqual({ start: { line: 7, column: 42 }, end: { line: 7, column: 50 } });
    const animMiss = missingFns.find((d) => d.file === "BP/animations/test.json");
    expect(animMiss?.message).toContain("'sub/missing_anim'");
    expect(missingFns).toHaveLength(2);
  });

  it("stops chaining once a non-execute command follows run", () => {
    expect(parseMcfunctionLine("say You must run away!")).toEqual({ commands: [{ name: "say", col: 1 }] });
    expect(parseMcfunctionLine("execute as @a run say You must run away!")).toEqual({
      commands: [
        { name: "execute", col: 1 },
        { name: "say", col: 19 },
      ],
    });
  });
});

describe("texture_set.json, image extensions and flipbook_textures.json", () => {
  it("resolves .texture_set.json and .png-suffixed texture refs and checks array-rooted flipbook_textures.json", async () => {
    const dir = join(tmp, "textures");
    put(dir, "RP/manifest.json", manifest("resources", 2));
    put(dir, "RP/textures/blocks/pbr.texture_set.json", { format_version: "1.16.100", "minecraft:texture_set": { color: "pbr_color" } });
    put(dir, "RP/textures/blocks/pbr_color.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    put(dir, "RP/textures/blocks/plain.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    put(dir, "RP/textures/blocks/water_strip.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    put(dir, "RP/textures/terrain_texture.json", {
      texture_data: {
        pbr_tile: { textures: "textures/blocks/pbr" },
        plain_tile: { textures: "textures/blocks/plain.png" },
      },
    });
    put(dir, "RP/textures/flipbook_textures.json", [
      { flipbook_texture: "textures/blocks/water_strip.png", atlas_tile: "water_tile" },
      { flipbook_texture: "textures/blocks/missing_strip", atlas_tile: "missing_tile" },
    ]);
    const r = await validateProject(dir, { checks: ["reference"] });
    expect(r.diagnostics.map((d) => [d.code, d.file, d.pointer, d.severity])).toEqual([
      ["reference.texture-missing", "RP/textures/flipbook_textures.json", "/1/flipbook_texture", "error"],
    ]);
  });
});

describe("subpacks in manifest and references", () => {
  it("allows empty subpack folders, indexes subpack assets, and does not report cross-subpack overrides as duplicates", async () => {
    const dir = join(tmp, "subpacks");
    put(
      dir,
      "RP/manifest.json",
      manifest("resources", 2, {
        subpacks: [
          { folder_name: "default", name: "Default", memory_tier: 0 },
          { folder_name: "hd", name: "HD", memory_tier: 1 },
          { folder_name: "missing_tier", name: "Missing", memory_tier: 2 },
        ],
      }),
    );
    mkdirSync(join(dir, "RP", "subpacks", "default"), { recursive: true });
    put(dir, "RP/textures/entity/mob.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    put(dir, "RP/subpacks/hd/textures/entity/mob_hd.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const clientEntity = (tex: string) => ({
      format_version: "1.10.0",
      "minecraft:client_entity": { description: { identifier: "ns:mob", textures: { default: tex } } },
    });
    put(dir, "RP/entity/mob.json", clientEntity("textures/entity/mob"));
    put(dir, "RP/subpacks/hd/entity/mob.json", clientEntity("textures/entity/mob_hd"));
    put(dir, "RP/subpacks/hd/entity/mob_bad.json", {
      format_version: "1.10.0",
      "minecraft:client_entity": { description: { identifier: "ns:mob_bad", textures: { default: "textures/entity/nope" } } },
    });

    const r = await validateProject(dir, { checks: ["manifest", "reference"] });
    expect(r.diagnostics.filter((d) => d.code === "manifest.subpack-missing").map((d) => d.pointer)).toEqual(["/subpacks/2/folder_name"]);
    expect(r.diagnostics.filter((d) => d.code === "reference.duplicate-client-entity")).toEqual([]);
    expect(r.diagnostics.filter((d) => d.code === "reference.texture-missing").map((d) => [d.file, d.pointer])).toEqual([
      ["RP/subpacks/hd/entity/mob_bad.json", "/minecraft:client_entity/description/textures/default"],
    ]);
  });
});

describe("manifest fixes", () => {
  it("rejects string min_engine_version on format_version 2 and garbage strings on format_version 3", async () => {
    const dir = join(tmp, "mev");
    put(dir, "BP/manifest.json", {
      format_version: 2,
      header: { name: "a", description: "", uuid: "00000001-0000-4000-8000-000000000001", version: [1, 0, 0], min_engine_version: "1.21.0" },
      modules: [{ type: "data", uuid: "00000001-0000-4000-8000-000000000002", version: [1, 0, 0] }],
    });
    put(dir, "RP/manifest.json", {
      format_version: 3,
      header: { name: "b", description: "", uuid: "00000002-0000-4000-8000-000000000001", version: "1.0.0", min_engine_version: "foo1bar2baz3" },
      modules: [{ type: "resources", uuid: "00000002-0000-4000-8000-000000000002", version: "1.0.0" }],
    });
    const r = await validateProject(dir, { checks: ["manifest"] });
    expect(r.diagnostics.filter((d) => d.code === "manifest.min-engine-invalid").map((d) => d.file)).toEqual([
      "BP/manifest.json",
      "RP/manifest.json",
    ]);
  });

  it("uses overlaid manifest header values during validateText", async () => {
    const dir = join(tmp, "manifest-overlay");
    const rpUuid = "00000002-0000-4000-8000-000000000001";
    const bpPath = put(
      dir,
      "BP/manifest.json",
      manifest("data", 1, { dependencies: [{ uuid: rpUuid, version: [2, 0, 0] }] }),
    );
    put(dir, "RP/manifest.json", manifest("resources", 2));
    // Overlaid BP manifest fixes dependency version to [1, 0, 0]: should pass with no dependency-version error.
    const fixed = JSON.stringify(manifest("data", 1, { dependencies: [{ uuid: rpUuid, version: [1, 0, 0] }] }), null, 2);
    const r = await validateText(bpPath, fixed, { checks: ["manifest"] });
    expect(r.diagnostics.filter((d) => d.code === "manifest.dependency-version")).toEqual([]);
  });
});

describe("validateText focus optimization and root selection", () => {
  it("skips typescript (tsc) when validating a JSON file", async () => {
    const dir = join(tmp, "skip-tsc");
    put(dir, "BP/manifest.json", manifest("data", 1));
    put(dir, "RP/manifest.json", manifest("resources", 2));
    put(dir, "BP/scripts/main.ts", "const broken: number = 'nope';\n");
    const itemPath = put(dir, "BP/items/sword.json", {
      format_version: "1.21.0",
      "minecraft:item": { description: { identifier: "ns:sword" }, components: {} },
    });
    // Passing a broken tscPath would fail with typescript.failed if typescript check ran.
    const r = await validateText(itemPath, undefined, { tscPath: join(tmp, "nonexistent-tsc-binary") });
    expect(r.checks).not.toContain("typescript");
    expect(r.diagnostics.filter((d) => d.source === "typescript")).toEqual([]);
  });

  it("uses Regolith ancestor root and does not crawl unrelated sibling packs in a generic container", async () => {
    // 1. Regolith project root
    const rgl = join(tmp, "rgl-focus");
    put(rgl, "config.json", { name: "x", packs: { behaviorPack: "./packs/BP", resourcePack: "./packs/RP" }, regolith: { profiles: { default: { filters: [] } } } });
    put(rgl, "packs/BP/manifest.json", manifest("data", 1));
    put(rgl, "packs/RP/manifest.json", manifest("resources", 2));
    put(rgl, "packs/RP/textures/item_texture.json", { texture_data: { my_icon: { textures: "textures/items/a" } } });
    put(rgl, "packs/RP/textures/items/a.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const item = put(rgl, "packs/BP/items/a.json", {
      format_version: "1.21.0",
      "minecraft:item": { description: { identifier: "ns:a" }, components: { "minecraft:icon": "my_icon" } },
    });
    const r1 = await validateText(item, undefined);
    expect(r1.root).toBe(rgl);
    expect(r1.diagnostics).toEqual([]);

    // 2. Generic container holding two unrelated behavior packs (must stay inside pack_a)
    const container = join(tmp, "dev-bps");
    const aManifest = put(container, "pack_a/manifest.json", manifest("data", 1));
    put(container, "pack_b/manifest.json", manifest("data", 1)); // duplicate UUID in unrelated pack_b!
    const r2 = await validateText(aManifest, undefined, { checks: ["manifest"] });
    expect(r2.root).toBe(join(container, "pack_a"));
    expect(r2.diagnostics.filter((d) => d.code === "manifest.uuid-duplicate")).toEqual([]);
  });

  it("skips resolveSamples when selected checks do not use vanilla data", async () => {
    const dir = join(tmp, "no-vanilla");
    put(dir, "BP/manifest.json", manifest("data", 1));
    let called = 0;
    await validateProject(dir, {
      checks: ["json", "lang"],
      resolveSamples: async () => {
        called++;
        return undefined;
      },
    });
    expect(called).toBe(0);
  });
});

describe("internal texture_set.json references", () => {
  it("checks relative and pack-root texture_set layers while ignoring hex colors and arrays", async () => {
    const dir = join(tmp, "texture-set-internal");
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    put(dir, "RP/manifest.json", manifest("resources", 2));
    put(dir, "RP/textures/blocks/ok_color.png", png);
    put(dir, "RP/textures/blocks/ok_normal.png", png);
    put(dir, "RP/textures/shared/ok_height.png", png);
    put(dir, "RP/textures/blocks/ok.texture_set.json", {
      format_version: "1.21.30",
      "minecraft:texture_set": {
        color: "ok_color",
        normal: "ok_normal.png",
        heightmap: "textures/shared/ok_height",
        metalness_emissive_roughness: "#8000ff",
        metalness_emissive_roughness_subsurface: [0, 128, 255, 0],
      },
    });
    put(dir, "RP/textures/blocks/bad.texture_set.json", {
      format_version: "1.21.30",
      "minecraft:texture_set": {
        color: "missing_color",
        metalness_emissive_roughness: "missing_mer",
        normal: "textures/blocks/missing_normal",
        heightmap: "missing_height",
        metalness_emissive_roughness_subsurface: "missing_mers",
      },
    });
    put(dir, "RP/subpacks/hd/textures/blocks/sub_color.png", png);
    put(dir, "RP/subpacks/hd/textures/blocks/sub.texture_set.json", {
      format_version: "1.16.100",
      "minecraft:texture_set": { color: "sub_color", normal: "sub_missing_normal" },
    });

    const r = await validateProject(dir, { checks: ["reference"] });
    expect(r.diagnostics.map((d) => [d.code, d.file, d.pointer])).toEqual([
      ["reference.texture-missing", "RP/subpacks/hd/textures/blocks/sub.texture_set.json", "/minecraft:texture_set/normal"],
      ["reference.texture-missing", "RP/textures/blocks/bad.texture_set.json", "/minecraft:texture_set/color"],
      ["reference.texture-missing", "RP/textures/blocks/bad.texture_set.json", "/minecraft:texture_set/metalness_emissive_roughness"],
      ["reference.texture-missing", "RP/textures/blocks/bad.texture_set.json", "/minecraft:texture_set/normal"],
      ["reference.texture-missing", "RP/textures/blocks/bad.texture_set.json", "/minecraft:texture_set/heightmap"],
      ["reference.texture-missing", "RP/textures/blocks/bad.texture_set.json", "/minecraft:texture_set/metalness_emissive_roughness_subsurface"],
    ]);
  });
});

describe("BP dialogue, animation, and animation_controller /function references", () => {
  it("verifies /function and /execute ... run function references across dialogue, animations, and animation_controllers", async () => {
    const dir = join(tmp, "bp-cmd-refs");
    put(dir, "BP/manifest.json", manifest("data", 1));
    put(dir, "BP/functions/sub/ok.mcfunction", "say ok\n");
    put(dir, "BP/dialogue/npc.json", {
      format_version: "1.17",
      "minecraft:npc_dialogue": {
        scenes: [
          {
            scene_tag: "intro",
            on_open_commands: ["/function sub/ok", "/function missing_open", "/say hello"],
            on_close_commands: ['/execute as @initiator run function "sub/ok"', "/execute as @initiator run function missing_close"],
            buttons: [
              {
                name: "Go",
                commands: ["function sub/ok", "function missing_btn", "/execute as @initiator if entity @s run function missing_btn_exec"],
              },
            ],
          },
        ],
      },
    });
    put(dir, "BP/animations/mob.json", {
      format_version: "1.10.0",
      animations: {
        "animation.mob.act": {
          timeline: {
            "0.0": ["/function sub/ok", "/execute as @s run function sub/ok", "/execute as @s run function missing_anim_exec", "@s ns:ev", "v.x = 1;"],
            "1.0": "/function missing_anim_single",
          },
        },
      },
    });
    put(dir, "BP/animation_controllers/mob.json", {
      format_version: "1.10.0",
      animation_controllers: {
        "controller.animation.mob": {
          states: {
            default: {
              on_entry: ["/function sub/ok", "/execute as @s run function missing_entry_exec", "@s ns:ev"],
              on_exit: ["/function missing_exit"],
            },
          },
        },
      },
    });

    const r = await validateProject(dir, { checks: ["reference"] });
    const missing = r.diagnostics.filter((d) => d.code === "reference.function-missing").map((d) => [d.file, d.pointer, d.message]);
    expect(missing).toEqual([
      [
        "BP/animation_controllers/mob.json",
        "/animation_controllers/controller.animation.mob/states/default/on_entry/1",
        expect.stringContaining("'missing_entry_exec'"),
      ],
      [
        "BP/animation_controllers/mob.json",
        "/animation_controllers/controller.animation.mob/states/default/on_exit/0",
        expect.stringContaining("'missing_exit'"),
      ],
      ["BP/animations/mob.json", "/animations/animation.mob.act/timeline/0.0/2", expect.stringContaining("'missing_anim_exec'")],
      ["BP/animations/mob.json", "/animations/animation.mob.act/timeline/1.0", expect.stringContaining("'missing_anim_single'")],
      ["BP/dialogue/npc.json", "/minecraft:npc_dialogue/scenes/0/on_open_commands/1", expect.stringContaining("'missing_open'")],
      ["BP/dialogue/npc.json", "/minecraft:npc_dialogue/scenes/0/on_close_commands/1", expect.stringContaining("'missing_close'")],
      ["BP/dialogue/npc.json", "/minecraft:npc_dialogue/scenes/0/buttons/0/commands/1", expect.stringContaining("'missing_btn'")],
      ["BP/dialogue/npc.json", "/minecraft:npc_dialogue/scenes/0/buttons/0/commands/2", expect.stringContaining("'missing_btn_exec'")],
    ]);
  });
});

describe("unlisted .lang files", () => {
  it("warns on .lang files omitted from languages.json while respecting subpack overrides and subpack languages.json", async () => {
    const dir = join(tmp, "lang-unlisted");
    put(dir, "RP/manifest.json", manifest("resources", 2));
    put(dir, "RP/texts/languages.json", ["en_US"]);
    put(dir, "RP/texts/en_US.lang", "item.ns:a=A\n");
    put(dir, "RP/texts/es_ES.lang", "item.ns:a=A\n");
    // Subpack override of listed root locale: must NOT warn.
    put(dir, "RP/subpacks/hd/texts/en_US.lang", "item.ns:a=A HD\n");
    // Subpack locale absent from root languages.json: must warn.
    put(dir, "RP/subpacks/hd/texts/de_DE.lang", "item.ns:a=A DE\n");
    // Subpack with its own languages.json: ja_JP is listed (ok), en_US exists at root (no file-missing), ko_KR is unlisted (warns).
    put(dir, "RP/subpacks/alt/texts/languages.json", ["en_US", "ja_JP"]);
    put(dir, "RP/subpacks/alt/texts/ja_JP.lang", "item.ns:a=A JA\n");
    put(dir, "RP/subpacks/alt/texts/ko_KR.lang", "item.ns:a=A KO\n");

    const r = await validateProject(dir, { checks: ["lang"] });
    expect(r.diagnostics.map((d) => [d.code, d.severity, d.file, d.range, d.hint])).toEqual([
      [
        "lang.unlisted",
        "warning",
        "RP/subpacks/alt/texts/ko_KR.lang",
        { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
        expect.stringContaining("subpacks/alt/texts/languages.json"),
      ],
      [
        "lang.unlisted",
        "warning",
        "RP/subpacks/hd/texts/de_DE.lang",
        { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
        expect.stringContaining("texts/languages.json"),
      ],
      [
        "lang.unlisted",
        "warning",
        "RP/texts/es_ES.lang",
        { start: { line: 1, column: 1 }, end: { line: 1, column: 1 } },
        expect.stringContaining("es_ES"),
      ],
    ]);
  });

  it("does not emit lang.unlisted when languages.json is invalid", async () => {
    const dir = join(tmp, "lang-invalid-list");
    put(dir, "RP/manifest.json", manifest("resources", 2));
    put(dir, "RP/texts/languages.json", ["en_US", 42]);
    put(dir, "RP/texts/en_US.lang", "item.ns:a=A\n");
    put(dir, "RP/texts/es_ES.lang", "item.ns:a=A\n");
    const r = await validateProject(dir, { checks: ["lang"] });
    expect(r.diagnostics.filter((d) => d.code === "lang.unlisted")).toEqual([]);
    expect(r.diagnostics.filter((d) => d.code === "lang.languages-invalid")).toHaveLength(1);
  });
});

describe("stale Regolith build warning", () => {
  const LINK = process.platform === "win32" ? "junction" : "dir";

  function makeLinkedRegolith(name: string, builtAtMs: number, sourceMtimeMs: number): string {
    const root = join(tmp, name);
    put(root, "config.json", {
      name: "stale",
      packs: { behaviorPack: "./packs/BP", resourcePack: "./packs/RP" },
      regolith: { dataPath: "./data", profiles: { default: { filters: [{ filter: "x" }] } } },
    });
    const bpManifest = put(root, "packs/BP/manifest.json", manifest("data", 1));
    const rpManifest = put(root, "packs/RP/manifest.json", manifest("resources", 2));
    const bpEntity = put(root, "packs/BP/entities/mob.json", { format_version: "1.21.0", "minecraft:entity": { description: { identifier: "ns:mob" } } });
    const exported = join(tmp, `${name}-export`);
    cpSync(join(root, "packs", "BP"), join(exported, "bp"), { recursive: true });
    cpSync(join(root, "packs", "RP"), join(exported, "rp"), { recursive: true });
    const linkDir = join(root, ".regolith", "tmp");
    mkdirSync(linkDir, { recursive: true });
    symlinkSync(join(exported, "bp"), join(linkDir, "BP"), LINK);
    symlinkSync(join(exported, "rp"), join(linkDir, "RP"), LINK);
    const baseTime = new Date(builtAtMs - 10_000);
    utimesSync(bpManifest, baseTime, baseTime);
    utimesSync(rpManifest, baseTime, baseTime);
    const srcTime = new Date(sourceMtimeMs);
    utimesSync(bpEntity, srcTime, srcTime);
    const buildTime = new Date(builtAtMs);
    lutimesSync(join(linkDir, "BP"), buildTime, buildTime);
    lutimesSync(join(linkDir, "RP"), buildTime, buildTime);
    return root;
  }

  it("emits regolith.stale-build when a source file is newer than builtAt by > 1000 ms", async () => {
    const builtAt = Date.parse("2026-06-01T12:00:00.000Z");
    const root = makeLinkedRegolith("rgl-stale", builtAt, builtAt + 5000);
    const r = await validateProject(root, { checks: ["json"] });
    const stale = r.diagnostics.find((d) => d.code === "regolith.stale-build");
    expect(stale).toMatchObject({
      severity: "warning",
      source: "manifest",
      file: "config.json",
      message: expect.stringContaining("packs/BP/entities/mob.json"),
      hint: expect.stringContaining("rgl run"),
    });
    // regolith: source does not emit regolith.stale-build.
    const rSrc = await validateProject(root, { checks: ["json"], regolith: "source" });
    expect(rSrc.diagnostics.find((d) => d.code === "regolith.stale-build")).toBeUndefined();
  });

  it("ignores same-second FS mtime jitter (<= 1000 ms) and fresh builds", async () => {
    const builtAt = Date.parse("2026-06-01T12:00:00.000Z");
    const jitter = makeLinkedRegolith("rgl-jitter", builtAt, builtAt + 800);
    const rJitter = await validateProject(jitter, { checks: ["json"] });
    expect(rJitter.diagnostics.find((d) => d.code === "regolith.stale-build")).toBeUndefined();

    const fresh = makeLinkedRegolith("rgl-fresh", builtAt, builtAt - 2000);
    const rFresh = await validateProject(fresh, { checks: ["json"] });
    expect(rFresh.diagnostics.find((d) => d.code === "regolith.stale-build")).toBeUndefined();
  });
});

describe("validate MCP tools (validate_pack and validate_file)", () => {
  type RegisteredTool = {
    inputSchema: z.ZodRawShape;
    outputSchema: z.ZodRawShape;
    handler: (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; structuredContent?: Record<string, unknown> }>;
  };

  function getTool(name: string): RegisteredTool {
    const tools = new Map<string, RegisteredTool>();
    const server = {
      registerTool: (
        id: string,
        config: { inputSchema?: z.ZodRawShape; outputSchema?: z.ZodRawShape },
        handler: RegisteredTool["handler"],
      ) => void tools.set(id, { inputSchema: config.inputSchema ?? {}, outputSchema: config.outputSchema ?? {}, handler }),
    };
    register(server as unknown as McpServer);
    const found = tools.get(name);
    if (!found) throw new Error(`missing tool ${name}`);
    return found;
  }

  it("exposes game_version, profile, and assets_optional on both validate_pack and validate_file and wires them to validation", async () => {
    const packTool = getTool("validate_pack");
    const fileTool = getTool("validate_file");
    for (const tool of [packTool, fileTool]) {
      expect(Object.keys(tool.inputSchema)).toEqual(expect.arrayContaining(["game_version", "profile", "assets_optional"]));
    }

    const dir = join(tmp, "mcp-opts");
    put(dir, "config.json", {
      name: "mcp_opts",
      packs: { behaviorPack: "./packs/BP", resourcePack: "./packs/RP" },
      regolith: {
        profiles: {
          default: { filters: [{ filter: "x" }] },
          nofilters: { filters: [] },
        },
      },
    });
    put(dir, "packs/BP/manifest.json", manifest("data", 1));
    put(dir, "packs/RP/manifest.json", manifest("resources", 2));
    put(dir, "packs/RP/textures/items/ok.png", Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const itemTex = put(dir, "packs/RP/textures/item_texture.json", {
      texture_data: { missing_icon: { textures: "textures/items/missing" } },
    });

    type ParsedValidation = {
      ok: boolean;
      target: { channel: string; version?: string };
      regolith?: { profile: string; built: boolean };
      diagnostics: { code: string; severity: string; file?: string }[];
    };

    // 1. game_version makes min_engine_version [1,21,0] > 1.20.0 an error; profile="nofilters" avoids regolith.not-built warning; assets_optional downgrades missing texture to warning.
    const packArgs = z.object(packTool.inputSchema).parse({
      path: dir,
      checks: ["manifest", "reference"],
      game_version: "1.20.0",
      profile: "nofilters",
      assets_optional: true,
    });
    const packRes = await packTool.handler(packArgs);
    const parsedPack = z.object(packTool.outputSchema).parse(packRes.structuredContent) as ParsedValidation;
    expect(parsedPack.target.version).toBe("1.20.0");
    expect(parsedPack.regolith).toMatchObject({ profile: "nofilters", built: false });
    expect(parsedPack.diagnostics.filter((d) => d.code === "manifest.min-engine-too-new" && d.severity === "error")).toHaveLength(2);
    expect(parsedPack.diagnostics.find((d) => d.code === "reference.texture-missing")?.severity).toBe("warning");

    // 2. validate_file accepts game_version, profile, and assets_optional and matches outputSchema.
    const fileArgs = z.object(fileTool.inputSchema).parse({
      path: itemTex,
      game_version: "1.21.0",
      profile: "nofilters",
      assets_optional: true,
    });
    const fileRes = await fileTool.handler(fileArgs);
    const parsedFile = z.object(fileTool.outputSchema).parse(fileRes.structuredContent) as ParsedValidation;
    expect(parsedFile.ok).toBe(true);
    expect(parsedFile.target.version).toBe("1.21.0");
    expect(parsedFile.diagnostics).toEqual([
      expect.objectContaining({ code: "reference.texture-missing", severity: "warning", file: "packs/RP/textures/item_texture.json" }),
    ]);
  });
});

describe("26.70 POI and voxel shape collision_box references", () => {
  it("validates poi/blocks block references and block collision_box voxel_shape references", async () => {
    const dir = join(tmp, "poi-voxel");
    put(dir, "BP/manifest.json", manifest("data", 1));
    put(dir, "BP/shapes/pillar.json", {
      format_version: "1.21.110",
      "minecraft:voxel_shape": { description: { identifier: "ns:pillar" }, shape: { boxes: [{ min: [2, 0, 2], max: [14, 16, 14] }] } },
    });
    put(dir, "BP/blocks/board.json", {
      format_version: "1.26.70",
      "minecraft:block": {
        description: { identifier: "ns:board" },
        components: { "minecraft:collision_box": "ns:pillar" },
      },
    });
    put(dir, "BP/blocks/builtin_shape.json", {
      format_version: "1.26.70",
      "minecraft:block": {
        description: { identifier: "ns:builtin_shape" },
        components: { "minecraft:collision_box": "minecraft:unit_cube" },
      },
    });
    put(dir, "BP/blocks/bad_shape.json", {
      format_version: "1.26.70",
      "minecraft:block": {
        description: { identifier: "ns:bad_shape" },
        components: { "minecraft:collision_box": "ns:missing_shape" },
      },
    });
    put(dir, "BP/poi/blocks/quest_board.json", {
      format_version: "1.26.40",
      "minecraft:poi_block": {
        description: { identifier: "ns:quest_board" },
        blocks: ["ns:board", "ns:missing_block"],
      },
    });
    put(dir, "BP/poi/tags/interactable.json", {
      format_version: "1.26.40",
      "minecraft:poi_tag": { description: { identifier: "ns:interactable" } },
    });
    const r = await validateProject(dir, { checks: ["reference"] });
    expect(r.diagnostics.map((d) => [d.code, d.file, d.pointer])).toEqual([
      ["reference.voxel-shape-missing", "BP/blocks/bad_shape.json", "/minecraft:block/components/minecraft:collision_box"],
      ["reference.block-missing", "BP/poi/blocks/quest_board.json", "/minecraft:poi_block/blocks/1"],
    ]);
  });

  it("validates 1.27.0 namespaced loot entry types and nested alternatives children", async () => {
    const dir = join(tmp, "loot-127");
    put(dir, "BP/manifest.json", manifest("data", 1));
    put(dir, "BP/items/gem.json", { format_version: "1.26.70", "minecraft:item": { description: { identifier: "ns:gem" }, components: {} } });
    put(dir, "BP/loot_tables/chest.json", {
      format_version: "1.27.0",
      pools: [
        {
          rolls: 1,
          entries: [
            {
              type: "minecraft:alternatives",
              children: [
                { type: "minecraft:item", name: "ns:gem" },
                {
                  type: "alternatives",
                  children: [{ type: "minecraft:item", name: "ns:missing_nested" }],
                },
              ],
            },
            { type: "minecraft:item", name: "ns:missing_direct" },
          ],
        },
      ],
    });
    const r = await validateProject(dir, { checks: ["reference"] });
    expect(r.diagnostics.map((d) => [d.code, d.file, d.pointer])).toEqual([
      ["reference.item-missing", "BP/loot_tables/chest.json", "/pools/0/entries/0/children/1/children/0/name"],
      ["reference.item-missing", "BP/loot_tables/chest.json", "/pools/0/entries/1/name"],
    ]);
  });
});
