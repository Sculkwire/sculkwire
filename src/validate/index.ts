/**
 * Headless pack validator: every diagnostic has a project-relative file, a 1-based range and a stable code.
 *   validateProject(root, opts)        all packs under a directory (Regolith projects: what rgl last built)
 *   validateText(path, text?, opts)    one file, optionally with unsaved content, in its project context
 */
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { atLeast, compareDiagnostics, type Diagnostic, type DiagnosticSummary, type Severity, summarize } from "../core/diagnostic.ts";
import { isPlainObject } from "../core/json.ts";
import { discoverProject, type PackInfo } from "../core/project.ts";
import { RGL_NOT_BUILT, regolithOutput, regolithPlan } from "../core/regolith.ts";
import type { Channel } from "../core/version.ts";
import { classifyFile, JSON_EXT, versionTuple } from "./classify.ts";
import { mapConcurrent } from "../core/async.ts";
import { Context, type Finding, listPackFiles, loadPack, type Pack, toDiagnostic, toPosix } from "./context.ts";
import { type JsonDocument, type JsonProblem, parseJson, parseJsonValue } from "./jsonc.ts";
import { checkLang } from "./lang.ts";
import { checkManifests, type ManifestOptions } from "./manifest.ts";
import { checkMcfunctions } from "./mcfunction.ts";
import { checkReferences, type ReferenceOptions } from "./references.ts";
import { type Calibration, calibration, checkSchemaFile, type SchemaFileArgs, type SchemaOptions } from "./schema.ts";
import { checkTypeScript, type ResolveTypings, type TypeScriptOptions } from "./typescript.ts";
import { loadVanilla, type VanillaData, vanillaFiles } from "./vanilla.ts";

/** Every check, in the order results list them; `CHECK_RUNS` holds what each one does. */
export const CHECKS = ["json", "manifest", "schema", "reference", "lang", "mcfunction", "typescript"] as const;
export type CheckName = (typeof CHECKS)[number];

/** The names in `names` that are no check. */
export function unknownChecks(names: readonly string[]): string[] {
  return names.filter((c) => !(CHECKS as readonly string[]).includes(c));
}

/** Newest game version known without game metadata (the newest release when this was written). */
const OFFLINE_VERSION_ESTIMATE = [1, 26, 70];

export interface ValidateOptions {
  channel?: Channel;
  /** bedrock-samples checkout (vanilla names, script modules, commands, engine schemas, calibration). Env: SCULKWIRE_SAMPLES. */
  samplesRoot?: string;
  /** Called when `samplesRoot` is not given (e.g. knowledge `ensureBedrockSamples`); undefined = none. */
  resolveSamples?: (channel: Channel) => Promise<string | undefined>;
  /** Engine schema dump (bedrock-samples root or `<area>/<kind>/<format_version>/` layout); defaults to samplesRoot's. */
  engineSchemasDir?: string;
  /** A `node_modules` dir (or parent) with `@minecraft/*` typings. */
  typingsDir?: string;
  resolveTypings?: ResolveTypings;
  /** rockide/schemas checkout; overrides `resolveRockide`. */
  rockideSchemasDir?: string;
  /** Called when `rockideSchemasDir` is not given (knowledge cache `ensureRockideSchemas`); fails open with a note. */
  resolveRockide?: () => Promise<RockideSource>;
  /** Exact target game version (`1.26.60`); defaults to the samples' version. */
  gameVersion?: string;
  /** Subset of CHECKS; default all. */
  checks?: string[];
  /** Threshold for `ok` (and the CLI exit code). Default `error`. */
  failOn?: Severity;
  /** Missing texture/sound files are warnings (generated packs without binaries). */
  assetsOptional?: boolean;
  /** Command names for .mcfunction checks (defaults to the samples' command list). */
  commands?: string[];
  /**
   * Regolith projects: `auto` validates rgl's last build output in `.regolith/tmp` when the profile runs filters
   * (default), `build` always, `source` validates the source packs. sculkwire never runs rgl.
   */
  regolith?: "auto" | "build" | "source";
  /** The Regolith profile whose filters decide `auto` (default: `default`, else the first). */
  regolithProfile?: string;
  tscPath?: string;
  /** Unsaved contents by absolute path (used by validateText). */
  overlay?: Map<string, string>;
  /** Absolute file path: the per-file checks (JSON syntax, schema) run on it alone; project checks still see every pack
   * (used by validateText, which reports that one file). */
  focus?: string;
}

/** The options `validate_pack`/`validate_file` and `sculk validate` take, under their MCP names. */
export interface ValidateArgs {
  channel?: Channel | undefined;
  fail_on?: "error" | "warning" | undefined;
  samples_root?: string | undefined;
  typings_dir?: string | undefined;
  engine_schemas_dir?: string | undefined;
  rockide_dir?: string | undefined;
  checks?: string[] | undefined;
  regolith?: "auto" | "build" | "source" | undefined;
  profile?: string | undefined;
  game_version?: string | undefined;
  assets_optional?: boolean | undefined;
}

export function toOptions(a: ValidateArgs): ValidateOptions {
  const o: ValidateOptions = {};
  if (a.channel) o.channel = a.channel;
  if (a.fail_on) o.failOn = a.fail_on;
  if (a.samples_root) o.samplesRoot = a.samples_root;
  if (a.typings_dir) o.typingsDir = a.typings_dir;
  if (a.engine_schemas_dir) o.engineSchemasDir = a.engine_schemas_dir;
  if (a.rockide_dir) o.rockideSchemasDir = a.rockide_dir;
  if (a.game_version) o.gameVersion = a.game_version;
  if (a.profile) o.regolithProfile = a.profile;
  if (a.assets_optional) o.assetsOptional = true;
  if (a.checks) o.checks = a.checks;
  if (a.regolith) o.regolith = a.regolith;
  return o;
}

/** The rockide/schemas copy a run used, or why it used none. */
export interface RockideSource {
  root?: string;
  /** Release tag in use. */
  release?: string;
  commit?: string;
  /** Newest release seen upstream. */
  latest?: string;
  note?: string;
}

export interface ValidationResult {
  root: string;
  target: { channel: Channel; version?: string };
  ok: boolean;
  packs: (Omit<PackInfo, "dir"> & { files: number })[];
  filesChecked: number;
  checks: CheckName[];
  diagnostics: Diagnostic[];
  summary: DiagnosticSummary;
  /** Schema used per file (project-relative path -> label). */
  schemaSources: Record<string, string>;
  vanilla?: { root: string; version?: string };
  rockide?: RockideSource;
  /** `built`: rgl's last output was validated; `builtAt` (ISO time) is when rgl last ran, when known. */
  regolith?: { profile: string; built: boolean; builtAt?: string; message?: string };
}

/**
 * Process-wide defaults merged under every call's options (MCP + CLI). `useKnowledgeProviders()`
 * (`validate/providers.ts`, called by `wireFeatures()`) fills in the samples, rockide and typings providers; a
 * caller that skips it validates without them.
 */
export const validateDefaults: ValidateOptions = {};

/** What every check of one run sees. */
interface CheckEnv {
  root: string;
  ctx: Context;
  packs: Pack[];
  channel: Channel;
  opts: ValidateOptions;
  vanilla?: VanillaData;
  /** Target game version tuple, when known. */
  gameVersion?: number[];
  schemaOpts: SchemaOptions;
  calibration?: Calibration;
  /** Filled by the schema check: project-relative path -> schema label. */
  schemaSources: Record<string, string>;
}

/** A check runs per JSON file (inside the file loop, before every project check), once per project, or both. */
interface Check {
  file?(env: CheckEnv, pack: Pack, rel: string, doc: JsonDocument): Promise<void>;
  project?(env: CheckEnv): Promise<void>;
}

function jsonFinding(p: JsonProblem): Omit<Finding, "file"> {
  const d: Omit<Finding, "file"> = { severity: p.severity, code: p.code, message: p.message, range: p.range };
  if (p.pointer !== undefined) d.pointer = p.pointer;
  return d;
}

function samePath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

const STALE_MTIME_TOLERANCE_MS = 1000;

/** Newest file mtime across source pack directories (bounded stat concurrency). */
async function newestSourceFile(sourceDirs: readonly string[], root: string): Promise<{ file: string; mtimeMs: number } | undefined> {
  const uniqueDirs = [...new Set(sourceDirs)];
  const perDir = await Promise.all(uniqueDirs.map(async (dir) => ({ dir, rels: await listPackFiles(dir) })));
  const files: string[] = [];
  for (const { dir, rels } of perDir) {
    for (const rel of rels) files.push(join(dir, ...rel.split("/")));
  }
  if (!files.length) return undefined;
  let newest: { file: string; mtimeMs: number } | undefined;
  await mapConcurrent(files, 32, async (abs) => {
    try {
      const s = await stat(abs);
      if (!newest || s.mtimeMs > newest.mtimeMs) newest = { file: toPosix(relative(root, abs)), mtimeMs: s.mtimeMs };
    } catch {
      // ignore files that vanished during the scan
    }
  });
  return newest;
}

/** Whether `check` can produce any diagnostic for a single focused file. */
function focusAllows(check: CheckName, focus: string): boolean {
  const posix = toPosix(focus).toLowerCase();
  const base = basename(focus).toLowerCase();
  switch (check) {
    case "json":
    case "schema":
      return JSON_EXT.test(focus);
    case "manifest":
      return base === "manifest.json";
    case "reference":
      return posix.endsWith(".json") || posix.endsWith(".mcfunction");
    case "lang":
      return posix.endsWith(".lang") || posix.endsWith("/texts/languages.json");
    case "mcfunction":
      return posix.endsWith(".mcfunction") || posix.endsWith("/functions/tick.json");
    case "typescript":
      return /\.(?:[cm]?[jt]s)$/i.test(focus);
  }
}

/** Sets `pack.manifest` for every pack whose manifest.json is a JSON object. */
async function readManifests(ctx: Context): Promise<void> {
  await Promise.all(
    ctx.packs.map(async (pack) => {
      const m = await ctx.value(pack, "manifest.json");
      if (isPlainObject(m)) pack.manifest = m;
    }),
  );
}

const CHECK_RUNS: Record<CheckName, Check> = {
  json: {
    async file({ ctx }, pack, rel, doc) {
      for (const p of doc.problems) await ctx.add(pack, rel, jsonFinding(p));
    },
  },
  manifest: {
    async project({ ctx, packs, channel, gameVersion, vanilla }) {
      const mo: ManifestOptions = { channel };
      if (gameVersion?.length) mo.gameVersion = gameVersion;
      else mo.gameVersionEstimate = OFFLINE_VERSION_ESTIMATE;
      if (vanilla?.scriptModules.size) mo.scriptModules = vanilla.scriptModules;
      await checkManifests(ctx, packs, mo);
    },
  },
  schema: {
    async file(env, pack, rel, doc) {
      if (pack.kind !== "behavior" && pack.kind !== "resource" && pack.kind !== "skin") return;
      const args: SchemaFileArgs = { packKind: pack.kind, rel, kind: classifyFile(pack.kind, rel), doc, opts: env.schemaOpts, channel: env.channel };
      if (env.calibration) args.calibration = env.calibration;
      if (env.gameVersion?.length) args.gameVersion = env.gameVersion;
      const r = await checkSchemaFile(args);
      if (r.choice) env.schemaSources[env.ctx.label(pack, rel)] = r.choice.label;
      for (const d of r.diagnostics) await env.ctx.add(pack, rel, d);
    },
  },
  reference: {
    async project({ ctx, packs, vanilla, opts }) {
      const ro: ReferenceOptions = {};
      if (vanilla) ro.vanilla = vanilla.names;
      if (opts.assetsOptional) ro.assetsOptional = true;
      if (opts.focus) ro.focus = opts.focus;
      await checkReferences(ctx, packs, ro);
    },
  },
  lang: {
    project: ({ ctx, packs }) => checkLang(ctx, packs),
  },
  mcfunction: {
    async project({ ctx, packs, vanilla, opts }) {
      const commands = opts.commands ? new Set(opts.commands.map((c) => c.toLowerCase())) : vanilla?.commands;
      await checkMcfunctions(ctx, packs, commands ? { commands } : {});
    },
  },
  typescript: {
    async project({ root, ctx, packs, channel, opts }) {
      const to: TypeScriptOptions = { channel };
      if (opts.typingsDir) to.typingsDir = opts.typingsDir;
      if (opts.resolveTypings) to.resolveTypings = opts.resolveTypings;
      if (opts.tscPath) to.tscPath = opts.tscPath;
      if (!packs.some((p) => p.sourceDir)) {
        await checkTypeScript(ctx, packs, to);
        return;
      }
      // Type-check sources, not Regolith build output (bundled JS); built packs map back to their source dirs.
      const sourcePacks = await Promise.all(packs.map((p) => (p.sourceDir ? loadPack(p.info, root) : Promise.resolve(p))));
      const tctx = new Context(root, sourcePacks, opts.overlay);
      await readManifests(tctx);
      await checkTypeScript(tctx, sourcePacks, to);
      for (const d of tctx.diagnostics) ctx.push(d);
    },
  },
};

function verdict(diagnostics: readonly Diagnostic[], failOn: Severity = "error"): { ok: boolean; summary: DiagnosticSummary } {
  return { ok: !diagnostics.some((d) => atLeast(d.severity, failOn)), summary: summarize(diagnostics) };
}

export async function validateProject(rootArg: string, callOpts: ValidateOptions = {}): Promise<ValidationResult> {
  const opts: ValidateOptions = { ...validateDefaults, ...callOpts };
  const root = resolve(rootArg);
  const channel: Channel = opts.channel ?? "stable";
  const focus = opts.focus ? resolve(opts.focus) : undefined;
  const requestedChecks = (opts.checks?.length ? CHECKS.filter((c) => opts.checks?.includes(c)) : [...CHECKS]) as CheckName[];
  const unknown = unknownChecks(opts.checks ?? []);
  if (unknown.length) throw new Error(`unknown check(s): ${unknown.join(", ")} (known: ${CHECKS.join(", ")})`);
  const checks = focus ? requestedChecks.filter((c) => focusAllows(c, focus)) : requestedChecks;
  const needsVanilla =
    checks.includes("manifest") ||
    checks.includes("schema") ||
    checks.includes("reference") ||
    (checks.includes("mcfunction") && !opts.commands);

  // Start independent project discovery and knowledge/schema resolvers concurrently.
  const layoutPromise = discoverProject(root);
  const vanillaPromise: Promise<{ samplesRoot: string | undefined; vanilla: VanillaData | undefined }> = needsVanilla
    ? Promise.resolve(opts.samplesRoot ?? process.env.SCULKWIRE_SAMPLES)
        .then((s) => s ?? opts.resolveSamples?.(channel))
        .then(async (s) => ({ samplesRoot: s, vanilla: s ? await loadVanilla(s) : undefined }))
    : Promise.resolve({ samplesRoot: undefined, vanilla: undefined });
  const rockidePromise: Promise<RockideSource | undefined> = checks.includes("schema")
    ? opts.rockideSchemasDir
      ? Promise.resolve({ root: resolve(opts.rockideSchemasDir) })
      : Promise.resolve(opts.resolveRockide?.())
    : Promise.resolve(undefined);

  const layout = await layoutPromise;
  let regolith: ValidationResult["regolith"];
  let notBuilt: { severity: Severity; message: string } | undefined;
  let stalePromise: Promise<{ file: string; mtimeMs: number; builtAt: Date } | undefined> | undefined;
  const builtSources = new Map<string, string>();
  if (layout.regolith) {
    const plan = await regolithPlan(root, opts.regolithProfile);
    const mode = opts.regolith ?? "auto";
    if (plan && (mode === "build" || (mode === "auto" && plan.hasFilters))) {
      const output = await regolithOutput(root);
      if (output) {
        for (const o of output.outputs) builtSources.set(resolve(o.source), o.built);
        if (output.builtAt) {
          const builtAt = output.builtAt;
          const dirs = output.outputs.map((o) => o.source);
          stalePromise = newestSourceFile(dirs, root).then((newest) =>
            newest && newest.mtimeMs - builtAt.getTime() > STALE_MTIME_TOLERANCE_MS ? { ...newest, builtAt } : undefined,
          );
        }
        const when = output.builtAt ? ` from ${output.builtAt.toISOString()}` : "";
        regolith = {
          profile: plan.profile,
          built: true,
          ...(output.builtAt ? { builtAt: output.builtAt.toISOString() } : {}),
          message: `validated rgl's last build output in .regolith/tmp${when}; if the sources changed since, run \`rgl run\` first`,
        };
        // rgl's output may hold one of the two packs `config.json` names and not the other (a run under way).
        const configured = [layout.regolith.behaviorPack, layout.regolith.resourcePack].filter((d) => d !== undefined).map((d) => resolve(d));
        const unbuilt = layout.packs.filter((p) => configured.includes(resolve(p.dir)) && !builtSources.has(resolve(p.dir))).map((p) => p.relDir || ".");
        if (unbuilt.length) {
          notBuilt = {
            severity: mode === "build" ? "error" : "warning",
            message:
              `rgl's last build in .regolith/tmp has no pack for ${unbuilt.join(", ")}: run \`rgl run\`, or keep \`rgl watch\` running, first. ` +
              "Validated that source pack instead; it holds the filter inputs, not what the game loads. sculkwire does not run rgl",
          };
        }
      } else {
        // The caller who asked for the build output gets an error; `auto` falls back to the sources with a warning.
        const message = `${RGL_NOT_BUILT}. Validated the source packs instead; they hold the filter inputs, not what the game loads`;
        notBuilt = { severity: mode === "build" ? "error" : "warning", message };
        regolith = { profile: plan.profile, built: false, message };
      }
    } else if (plan) {
      const message = plan.hasFilters ? "validated the source packs, not rgl's build output (regolith: source)" : "profile has no filters; validated the source packs";
      notBuilt = { severity: "info", message };
      regolith = { profile: plan.profile, built: false, message };
    }
  }
  const [packs, staleBuild] = await Promise.all([
    Promise.all(
      layout.packs.map((info) => {
        const built = builtSources.get(resolve(info.dir));
        return built ? loadPack(info, root, { dir: built, displayDir: info.relDir, sourceDir: info.dir }) : loadPack(info, root);
      }),
    ),
    stalePromise ?? Promise.resolve(undefined),
  ]);
  const ctx = new Context(root, packs, opts.overlay);
  if (notBuilt && layout.regolith) {
    ctx.push({ severity: notBuilt.severity, code: "regolith.not-built", message: notBuilt.message, file: toPosix(relative(root, layout.regolith.configPath)) });
  }
  if (staleBuild && layout.regolith) {
    ctx.push({
      severity: "warning",
      code: "regolith.stale-build",
      message: `rgl's last build (${staleBuild.builtAt.toISOString()}) is older than source file '${staleBuild.file}' (${new Date(staleBuild.mtimeMs).toISOString()}); validated output may be stale`,
      file: toPosix(relative(root, layout.regolith.configPath)),
      hint: "run `rgl run` (or keep `rgl watch` running) to rebuild before validating",
    });
  }
  const needsManifests = checks.includes("manifest") || checks.includes("typescript");
  const [, { samplesRoot, vanilla }, rockide] = await Promise.all([
    needsManifests ? readManifests(ctx) : Promise.resolve(),
    vanillaPromise,
    rockidePromise,
  ]);
  const version = opts.gameVersion ?? vanilla?.version;
  const gameVersion = version ? versionTuple(version.replace(/[^\d.].*$/, "")) : undefined;

  const env: CheckEnv = { root, ctx, packs, channel, opts: focus ? { ...opts, focus } : opts, schemaOpts: {}, schemaSources: {} };
  if (vanilla) env.vanilla = vanilla;
  if (gameVersion) env.gameVersion = gameVersion;
  const engineDir = opts.engineSchemasDir ?? samplesRoot;
  if (engineDir) env.schemaOpts.engineSchemasDir = engineDir;
  if (checks.includes("schema")) {
    if (rockide?.root) env.schemaOpts.rockideSchemasDir = rockide.root;
    if (vanilla) env.calibration = await calibration(vanilla.identity, env.schemaOpts, () => vanillaFiles(vanilla.root));
  }

  const run = checks.map((c) => CHECK_RUNS[c]);
  const fileChecks = run.filter((c) => c.file !== undefined);
  const jsonTargets: { pack: Pack; rel: string }[] = [];
  let filesChecked = 0;
  for (const pack of packs) {
    for (const rel of pack.files) {
      filesChecked++;
      if (!JSON_EXT.test(rel) || (focus !== undefined && !samePath(resolve(pack.dir, rel), focus))) continue;
      jsonTargets.push({ pack, rel });
    }
  }
  if (fileChecks.length && jsonTargets.length) {
    await mapConcurrent(jsonTargets, 32, async ({ pack, rel }) => {
      const doc = await ctx.json(pack, rel);
      if (!doc) return;
      for (const check of fileChecks) await check.file?.(env, pack, rel, doc);
    });
  }
  for (const check of run) await check.project?.(env);

  const diagnostics = ctx.diagnostics.sort(compareDiagnostics);
  const { ok, summary } = verdict(diagnostics, opts.failOn);
  const target: ValidationResult["target"] = { channel };
  if (version) target.version = version;
  const out: ValidationResult = {
    root,
    target,
    ok,
    packs: packs.map((p) => {
      const { dir: _dir, ...rest } = p.info;
      return { ...rest, files: p.files.length };
    }),
    filesChecked,
    checks,
    diagnostics,
    summary,
    schemaSources: env.schemaSources,
  };
  if (vanilla) out.vanilla = vanilla.version ? { root: vanilla.root, version: vanilla.version } : { root: vanilla.root };
  if (rockide) out.rockide = rockide;
  if (regolith) out.regolith = regolith;
  return out;
}

/** Nearest ancestor holding manifest.json. */
function packDirOf(file: string): string | undefined {
  for (let d = dirname(file); ; d = dirname(d)) {
    if (existsSync(join(d, "manifest.json"))) return d;
    if (dirname(d) === d) return undefined;
  }
}

/**
 * Project root for a file inside `packDir`:
 *   1. Nearest ancestor holding a Regolith `config.json` (with a `regolith` object);
 *   2. Otherwise `dirname(packDir)` when it looks like a paired add-on root (2-4 direct sibling packs with
 *      at most one behavior pack and one resource pack, spanning at least two pack kinds, e.g. BP + RP);
 *   3. Otherwise `packDir` itself, so validating one file never crawls a generic packs/projects parent.
 */
async function projectRootOf(packDir: string): Promise<string> {
  for (let d = dirname(packDir); ; d = dirname(d)) {
    const cfg = join(d, "config.json");
    if (existsSync(cfg)) {
      try {
        const parsed = parseJsonValue(await readFile(cfg, "utf8"));
        if (isPlainObject(parsed) && isPlainObject(parsed.regolith)) return d;
      } catch {
        // ignore unreadable config.json
      }
    }
    if (dirname(d) === d) break;
  }
  const parent = dirname(packDir);
  if (parent === packDir) return packDir;
  let entries;
  try {
    entries = await readdir(parent, { withFileTypes: true });
  } catch {
    return packDir;
  }
  const siblingPacks: string[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    const dir = join(parent, e.name);
    if (existsSync(join(dir, "manifest.json"))) siblingPacks.push(dir);
  }
  if (siblingPacks.length < 2 || siblingPacks.length > 4) return packDir;
  let bp = 0;
  let rp = 0;
  const kinds = new Set<string>();
  for (const dir of siblingPacks) {
    let kind = "unknown";
    try {
      const m = parseJsonValue(await readFile(join(dir, "manifest.json"), "utf8"));
      const mods = isPlainObject(m) && Array.isArray(m.modules) ? m.modules : [];
      const types = new Set(mods.map((x) => (isPlainObject(x) ? x.type : undefined)));
      if (types.has("data") || types.has("script") || types.has("javascript")) kind = "behavior";
      else if (types.has("resources")) kind = "resource";
      else if (types.has("skin_pack")) kind = "skin";
      else if (types.has("world_template")) kind = "world_template";
    } catch {
      // broken manifest still counts as a pack dir
    }
    if (kind === "behavior") bp++;
    else if (kind === "resource") rp++;
    kinds.add(kind);
  }
  return bp <= 1 && rp <= 1 && kinds.size >= 2 ? parent : packDir;
}

/**
 * Validate one file (unsaved `text` overrides the disk) in the context of its pack and sibling packs, and
 * return only that file's diagnostics. Diagnostic paths are relative to the returned `root`.
 */
export async function validateText(path: string, text: string | undefined, opts: ValidateOptions = {}): Promise<ValidationResult> {
  const abs = resolve(path);
  const packDir = packDirOf(abs);
  const overlay = new Map(opts.overlay ?? []);
  if (text !== undefined) overlay.set(abs, text);
  if (!packDir) {
    // Not inside a pack: syntax only.
    const root = dirname(abs);
    const content = text ?? (await readFile(abs, "utf8"));
    const file = toPosix(relative(root, abs));
    const diagnostics: Diagnostic[] = JSON_EXT.test(abs) ? parseJson(content).problems.map((p) => toDiagnostic({ ...jsonFinding(p), file })) : [];
    const { ok, summary } = verdict(diagnostics, opts.failOn);
    return { root, target: { channel: opts.channel ?? "stable" }, ok, packs: [], filesChecked: 1, checks: ["json"], diagnostics, summary, schemaSources: {} };
  }
  const root = await projectRootOf(packDir);
  const r = await validateProject(root, { ...opts, overlay, regolith: "source", focus: abs });
  const file = toPosix(relative(root, abs));
  const diagnostics = r.diagnostics.filter((d) => d.file === file);
  const schemaSources: Record<string, string> = {};
  if (r.schemaSources[file]) schemaSources[file] = r.schemaSources[file] as string;
  return { ...r, filesChecked: 1, diagnostics, ...verdict(diagnostics, opts.failOn), schemaSources };
}
