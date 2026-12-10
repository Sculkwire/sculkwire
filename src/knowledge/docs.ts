/**
 * MicrosoftDocs/minecraft-creator (`creator/` markdown). The repo has one head that tracks preview
 * (`reference-docs-metadata.json`); the stable channel uses the last commit documenting the stable cycle.
 * The MCP server re-checks a checkout at most once a day in the background (`git ls-remote` of `main`, plus the
 * stable pin); when either moved, the checkout is fetched and re-indexed in the background and later calls use it.
 */
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { backgroundDownloadsAllowed } from "../core/background.ts";
import { UsageError } from "../core/errors.ts";
import { cacheDir } from "../core/paths.ts";
import { readJsonOr, writeJsonAtomic } from "../core/fs.ts";
import { type Channel, compareTuples, parseGameVersion } from "../core/version.ts";
import { headCommit, sparseClone } from "./git.ts";
import { OfflineMissingError, progress, runOk, single } from "./net.ts";
import { chunkMarkdown, excerpt, type IndexedDoc, INDEX_FORMAT, SearchIndex } from "./search.ts";
import { CHECK_INTERVAL_MS, upstreamBackoff } from "./tracked.ts";
import { getPins, readPins } from "./versions.ts";

const DOCS_REPO = "https://github.com/MicrosoftDocs/minecraft-creator";
export const DOCS_ATTRIBUTION =
  "Microsoft Learn Minecraft Creator docs (MicrosoftDocs/minecraft-creator), CC-BY-4.0, https://creativecommons.org/licenses/by/4.0/";
const DOCS_PATTERNS = ["/creator/**/*.md", "/reference-docs-metadata.json"];
/** Superseded Script API versions; indexing them buries current results. */
const SKIP_DIRS = ["creator/PriorScriptAPI/"];

export interface DocsCheckout {
  root: string;
  channel: Channel;
  /** Game version the snapshot documents (`1.26.70.23`, or the stable `1.26.60`). */
  version: string;
  /** Raw `minecraft_version` from the docs metadata (`1.26.70-preview.23`). */
  docsVersion: string;
  commit: string;
}

interface Marker {
  commit: string;
  docsVersion: string;
  /** Tip of `main` when the checkout was last fetched. */
  head?: string;
  /** Stable samples version the stable commit was chosen for. */
  stable?: string;
  /** Last time `main` was compared with `head`. */
  checkedAt?: string;
}

const MARKER = ".sculkwire-docs.json";
const docsDir = (channel: Channel): string => cacheDir("knowledge", "docs", channel);

/** `1.26.70-preview.23` → `1.26.70.23`. */
export function docsGameVersion(minecraftVersion: string): string {
  return minecraftVersion.replace(/-preview\./, ".");
}

async function docsVersionAt(dir: string, commit: string): Promise<string> {
  const { stdout } = await runOk("git", ["show", `${commit}:reference-docs-metadata.json`], dir);
  const meta: unknown = JSON.parse(stdout);
  if (meta && typeof meta === "object" && "minecraft_version" in meta && typeof meta.minecraft_version === "string") {
    return meta.minecraft_version;
  }
  throw new Error(`reference-docs-metadata.json at ${commit} has no minecraft_version`);
}

/** Newest commit whose documented cycle is not newer than `stableVersion` (major.minor.patch). */
async function stableCommit(dir: string, stableVersion: string): Promise<{ commit: string; docsVersion: string }> {
  const target = parseGameVersion(stableVersion);
  const { stdout } = await runOk("git", ["log", "--format=%H", "origin/main", "--", "reference-docs-metadata.json"], dir);
  for (const commit of stdout.split("\n").filter(Boolean)) {
    const docsVersion = await docsVersionAt(dir, commit);
    const v = parseGameVersion(docsVersion);
    if (!v || !target) continue;
    if (compareTuples([v.major, v.minor, v.patch], [target.major, target.minor, target.patch]) <= 0) return { commit, docsVersion };
  }
  throw new Error(`no minecraft-creator commit documents ${stableVersion} or older`);
}

const readMarker = (dir: string): Promise<Marker | undefined> => readJsonOr<Marker>(join(dir, MARKER));

const channelLocks = new Map<Channel, Promise<unknown>>();

/**
 * Serialize worktree mutations (`git checkout`, marker updates) and worktree reads (`buildDocsIndex`, `readDoc`)
 * per channel so a background refresh cannot rewrite files while indexing or reading is in progress.
 */
export async function withDocsLock<T>(channel: Channel, fn: () => Promise<T>): Promise<T> {
  const prev = channelLocks.get(channel) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((done) => {
    release = done;
  });
  const tail = prev.then(() => next);
  channelLocks.set(channel, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (channelLocks.get(channel) === tail) channelLocks.delete(channel);
  }
}

function checkoutFromMarker(root: string, channel: Channel, marker: Marker): DocsCheckout {
  const v = parseGameVersion(marker.docsVersion);
  const version =
    channel === "preview" ? docsGameVersion(marker.docsVersion) : v ? `${v.major}.${v.minor}.${v.patch}` : "";
  return { root, channel, version, docsVersion: marker.docsVersion, commit: marker.commit };
}

/** Compare `main` and the stable pin with the checkout; fetch and re-index when either moved. */
async function checkForUpdate(channel: Channel, marker: Marker): Promise<void> {
  const { stdout } = await runOk("git", ["ls-remote", DOCS_REPO, "refs/heads/main"]);
  const head = /^([0-9a-f]{40})\s/.exec(stdout)?.[1];
  if (!head) throw new Error(`git ls-remote ${DOCS_REPO}: no refs/heads/main`);
  const stable = (await readPins())?.channels.stable.samples.version;
  const moved = head !== marker.head || (channel === "stable" && !!stable && stable !== marker.stable);
  if (!moved) {
    // Under the checkout's lock, so a refresh running at the same time is not overwritten with the older marker.
    await withDocsLock(channel, async () => {
      const current = (await readMarker(docsDir(channel))) ?? marker;
      const checked: Marker = { ...current, checkedAt: new Date().toISOString() };
      await writeJsonAtomic(join(docsDir(channel), MARKER), checked);
    });
    return;
  }
  await ensureCreatorDocs({ channel, refresh: true });
  await docsIndex(channel);
}

export async function ensureCreatorDocs(opts: {
  channel: Channel;
  offline?: boolean;
  /** Fetch the newest docs even when a checkout exists. */
  refresh?: boolean;
}): Promise<DocsCheckout> {
  const dir = docsDir(opts.channel);
  // A cached checkout answers at once; only a first checkout or a refresh takes the per-channel lock.
  const cached = opts.refresh ? undefined : await readMarker(dir);
  const marker = cached ?? await single(`docs:${opts.channel}`, () =>
    withDocsLock(opts.channel, async () => {
      let marker = await readMarker(dir);
      if (!marker || opts.refresh) {
        if (opts.offline) {
          if (!marker) throw new OfflineMissingError(`minecraft-creator docs (${opts.channel})`);
        } else {
          const pins = await getPins();
          if (!(await headCommit(dir))) {
            progress(`checking out minecraft-creator docs (${opts.channel})`);
            await sparseClone(dir, { url: DOCS_REPO, ref: "main", patterns: DOCS_PATTERNS, history: true });
          } else {
            progress(`updating minecraft-creator docs (${opts.channel})`);
            await runOk("git", ["fetch", "--quiet", "--filter=blob:none", "origin", "main:refs/remotes/origin/main"], dir);
          }
          const head = (await runOk("git", ["rev-parse", "refs/remotes/origin/main"], dir)).stdout.trim();
          const stable = pins.channels.stable.samples.version;
          let commit: string;
          let docsVersion: string;
          if (opts.channel === "preview") {
            commit = head;
            await runOk("git", ["checkout", "--quiet", "--detach", commit], dir);
            docsVersion = await docsVersionAt(dir, commit);
          } else {
            ({ commit, docsVersion } = await stableCommit(dir, stable));
            await runOk("git", ["checkout", "--quiet", "--detach", commit], dir);
          }
          marker = { commit, docsVersion, head, stable, checkedAt: new Date().toISOString() };
          await writeJsonAtomic(join(dir, MARKER), marker);
        }
      }
      if (!marker) throw new OfflineMissingError(`minecraft-creator docs (${opts.channel})`);
      return marker;
    }),
  );
  const pinnedStable = opts.channel === "stable" ? (await readPins())?.channels.stable.samples.version : undefined;
  const due =
    (!!pinnedStable && pinnedStable !== marker.stable) ||
    !marker.checkedAt ||
    !(Date.now() - Date.parse(marker.checkedAt) < CHECK_INTERVAL_MS);
  if (!opts.offline && due && backgroundDownloadsAllowed()) {
    upstreamBackoff.background(
      `docs:${opts.channel}`,
      () => checkForUpdate(opts.channel, marker),
      (reason) => `minecraft-creator docs (${opts.channel}) update failed (${reason}); keeping ${marker.docsVersion}`,
    );
  }
  return checkoutFromMarker(dir, opts.channel, marker);
}

/** The docs checkout's marker without network, for status reports. */
export async function docsStatus(channel: Channel): Promise<{ commit: string; docsVersion: string; head?: string; checkedAt?: string } | undefined> {
  return readMarker(docsDir(channel));
}

export interface DocChunk extends IndexedDoc {
  path: string;
  url: string;
}

async function listMarkdown(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && entry.name.endsWith(".md")) out.push(join(entry.parentPath, entry.name));
  }
  return out.sort();
}

/** Strips YAML front matter (LF or CRLF line endings) and returns its `title`. */
export function frontMatter(md: string): { title?: string; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n)?/.exec(md);
  if (!m) return { body: md };
  const title = /^title:\s*["']?(.*?)["']?\s*$/m.exec(m[1] ?? "")?.[1];
  return { title, body: md.slice(m[0].length) };
}

export function learnUrl(path: string): string {
  return `https://learn.microsoft.com/en-us/minecraft/${path.replace(/\.md$/, "").replace(/\/index$/, "/").toLowerCase()}`;
}

const DOCS_READ_CONCURRENCY = 32;

async function buildDocsIndex(checkout: DocsCheckout): Promise<SearchIndex<DocChunk>> {
  const files = (await listMarkdown(join(checkout.root, "creator")))
    .map((file) => ({ file, path: relative(checkout.root, file).split("\\").join("/") }))
    .filter(({ path }) => !SKIP_DIRS.some((d) => path.startsWith(d)));
  const perFile = new Array<DocChunk[]>(files.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(DOCS_READ_CONCURRENCY, files.length) }, async () => {
    while (next < files.length) {
      const idx = next++;
      const { file, path } = files[idx]!;
      const { title, body } = frontMatter(await readFile(file, "utf8"));
      const pageTitle = title ?? /^#\s+(.+)$/m.exec(body)?.[1] ?? path;
      perFile[idx] = chunkMarkdown(body).map((c, n) => ({
        id: `${path}#${n}`,
        title: pageTitle,
        heading: c.heading,
        text: c.text,
        path,
        url: learnUrl(path),
      }));
    }
  });
  await Promise.all(workers);
  return SearchIndex.build(`${checkout.commit}:${INDEX_FORMAT}`, perFile.flat());
}

const indexCache = new Map<string, Promise<{ checkout: DocsCheckout; index: SearchIndex<DocChunk> }>>();

export async function docsIndex(
  channel: Channel,
  offline?: boolean,
): Promise<{ checkout: DocsCheckout; index: SearchIndex<DocChunk> }> {
  const checkout = await ensureCreatorDocs({ channel, offline });
  const key = `${checkout.commit}:${INDEX_FORMAT}`;
  const cached = indexCache.get(channel);
  if (cached) {
    const entry = await cached;
    if (entry.index.key === key) return entry;
  }
  const built = single(`docs-index:${channel}`, async () => {
    const path = cacheDir("knowledge", "index", `docs-${channel}`);
    const loaded = await SearchIndex.load<DocChunk>(path, key);
    if (loaded) return { checkout, index: loaded };
    return withDocsLock(channel, async () => {
      // Re-read the marker under the lock so the index matches the worktree commit actually on disk.
      const current = await readMarker(checkout.root);
      const actual = current ? checkoutFromMarker(checkout.root, channel, current) : checkout;
      const actualKey = `${actual.commit}:${INDEX_FORMAT}`;
      const loadedLocked = await SearchIndex.load<DocChunk>(path, actualKey);
      if (loadedLocked) return { checkout: actual, index: loadedLocked };
      progress(`indexing minecraft-creator docs (${channel})`);
      const index = await buildDocsIndex(actual);
      await index.save(path);
      return { checkout: actual, index };
    });
  });
  indexCache.set(channel, built);
  built.catch(() => {
    if (indexCache.get(channel) === built) indexCache.delete(channel);
  });
  return built;
}

export interface DocsHit {
  title: string;
  heading: string;
  path: string;
  url: string;
  score: number;
  excerpt: string;
}

export interface DocsSearchResult {
  channel: Channel;
  version: string;
  docsVersion: string;
  attribution: string;
  query: string;
  hits: DocsHit[];
}

export async function searchDocs(opts: {
  query: string;
  channel: Channel;
  limit?: number;
  /** Restrict to paths under this prefix, e.g. `creator/ScriptAPI`. */
  pathPrefix?: string;
  offline?: boolean;
}): Promise<DocsSearchResult> {
  const { checkout, index } = await docsIndex(opts.channel, opts.offline);
  const prefix = opts.pathPrefix?.toLowerCase();
  const limit = opts.limit ?? 8;
  const raw = index.search(opts.query, {
    limit: limit * 4,
    filter: prefix ? (d) => d.path.toLowerCase().startsWith(prefix) : undefined,
  });
  // At most two chunks per page so one long page cannot crowd out the rest.
  const perPage = new Map<string, number>();
  const hits = raw
    .filter((h) => {
      const n = perPage.get(h.doc.path) ?? 0;
      perPage.set(h.doc.path, n + 1);
      return n < 2;
    })
    .slice(0, limit);
  return {
    channel: opts.channel,
    version: checkout.version,
    docsVersion: checkout.docsVersion,
    attribution: DOCS_ATTRIBUTION,
    query: opts.query,
    hits: hits.map((h) => ({
      title: h.doc.title,
      heading: h.doc.heading,
      path: h.doc.path,
      url: h.doc.url,
      score: h.score,
      excerpt: excerpt(h.doc.text, opts.query),
    })),
  };
}

export const DEFAULT_READ_LIMIT = 200;
export const MAX_READ_LIMIT = 1000;

function escapesRoot(rel: string): boolean {
  return !rel || rel === "." || rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);
}

/** Validates lexical relative path safety (rejecting empty, null bytes, absolute paths and `..` traversal). */
export function validateRelativeInput(inputPath: string, label: string): string {
  const trimmed = inputPath.trim();
  if (!trimmed || trimmed.includes("\0")) throw new UsageError(`invalid ${label} path: ${JSON.stringify(inputPath)}`);
  if (isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    throw new UsageError(`${label} path must be relative: ${inputPath}`);
  }
  const normalized = trimmed.replaceAll("\\", "/");
  // Resolve against a synthetic non-root folder so any `..` escaping the root produces a `..` relative path.
  const probeRoot = join(resolve("/"), "__sculkwire_root__");
  const rel = relative(probeRoot, resolve(probeRoot, normalized));
  if (escapesRoot(rel)) throw new UsageError(`${label} path escapes root: ${inputPath}`);
  return rel.split("\\").join("/");
}

/**
 * Resolves a relative path inside `baseRoot`, verifying both lexical containment and symlink containment (`realpath`)
 * and confirming the target is a regular file.
 */
export async function resolveContainedFile(
  baseRoot: string,
  inputPath: string,
  label: string,
): Promise<{ abs: string; rel: string }> {
  const cleanRel = validateRelativeInput(inputPath, label);
  const root = resolve(baseRoot);
  const candidate = resolve(root, cleanRel);
  const rel = relative(root, candidate);
  if (escapesRoot(rel)) throw new UsageError(`${label} path escapes root: ${inputPath}`);
  let realRoot: string;
  let realTarget: string;
  try {
    [realRoot, realTarget] = await Promise.all([realpath(root), realpath(candidate)]);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`${label} not found: ${rel.split("\\").join("/")}`);
    }
    throw err;
  }
  const realRel = relative(realRoot, realTarget);
  if (escapesRoot(realRel)) throw new UsageError(`${label} path escapes root: ${inputPath}`);
  const st = await stat(realTarget);
  if (!st.isFile()) throw new UsageError(`${label} path is not a file: ${rel.split("\\").join("/")}`);
  return { abs: realTarget, rel: rel.split("\\").join("/") };
}

export interface LineSlice {
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
  content: string;
}

/** 1-based line slice with `offset` (default 1) and `limit` (default 200, max 1000). */
export function sliceLines(text: string, offset = 1, limit = DEFAULT_READ_LIMIT): LineSlice {
  if (!Number.isInteger(offset) || offset < 1) throw new UsageError("offset must be a positive integer");
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_READ_LIMIT) {
    throw new UsageError(`limit must be an integer between 1 and ${MAX_READ_LIMIT}`);
  }
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized === "" ? [] : normalized.split("\n");
  if (lines.length > 0 && lines.at(-1) === "") lines.pop();
  const totalLines = lines.length;
  const startIdx = offset - 1;
  const picked = lines.slice(startIdx, startIdx + limit);
  const startLine = picked.length > 0 ? offset : 0;
  const endLine = picked.length > 0 ? offset + picked.length - 1 : 0;
  const truncated = picked.length > 0 && endLine < totalLines;
  return { totalLines, startLine, endLine, truncated, content: picked.join("\n") };
}

function trimTrailingBlankLines(lines: string[]): string[] {
  let end = lines.length;
  while (end > 0 && lines[end - 1]!.trim() === "") end--;
  return lines.slice(0, end);
}

/**
 * Extracts a markdown heading section (`#`..`######`, matched by heading text or `Parent > Child` trail,
 * case-insensitive) up to the next heading of the same or shallower level, ignoring front matter and fenced code.
 */
export function extractHeadingSection(markdown: string, heading: string): { content: string } | { available: string[] } {
  const { body } = frontMatter(markdown);
  const normalized = body.replace(/\r\n/g, "\n");
  const lines = normalized === "" ? [] : normalized.split("\n");
  if (lines.length > 0 && lines.at(-1) === "") lines.pop();

  const target = heading
    .trim()
    .replace(/^#{1,6}\s+/, "")
    .replace(/[*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

  const trail: string[] = [];
  const available: string[] = [];
  let fence = false;
  let matchStart = -1;
  let matchLevel = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (!h?.[1] || h[2] === undefined) continue;
    const level = h[1].length;
    const clean = h[2].replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
    if (matchStart !== -1) {
      if (level <= matchLevel) {
        return { content: trimTrailingBlankLines(lines.slice(matchStart, i)).join("\n") };
      }
      continue;
    }
    trail.length = level - 1;
    trail[level - 1] = clean;
    const fullTrail = trail.filter(Boolean).join(" > ");
    available.push(fullTrail);
    if (clean.toLowerCase() === target || fullTrail.toLowerCase() === target) {
      matchStart = i;
      matchLevel = level;
    }
  }
  if (matchStart !== -1) {
    return { content: trimTrailingBlankLines(lines.slice(matchStart)).join("\n") };
  }
  return { available };
}

export interface DocsReadResult extends LineSlice {
  path: string;
  channel: Channel;
  commit: string;
}

export async function readDoc(opts: {
  path: string;
  heading?: string;
  offset?: number;
  limit?: number;
  channel: Channel;
  offline?: boolean;
}): Promise<DocsReadResult> {
  validateRelativeInput(opts.path, "creator doc");
  const offset = opts.offset ?? 1;
  const limit = opts.limit ?? DEFAULT_READ_LIMIT;
  // Validate offset/limit early before touching the checkout.
  sliceLines("", offset, limit);
  const checkout = await ensureCreatorDocs({ channel: opts.channel, offline: opts.offline });
  return withDocsLock(opts.channel, async () => {
    const current = await readMarker(checkout.root);
    const commit = current?.commit ?? checkout.commit;
    const { abs, rel } = await resolveContainedFile(checkout.root, opts.path, "creator doc");
    const raw = await readFile(abs, "utf8");
    let source = raw;
    if (opts.heading !== undefined && opts.heading.trim() !== "") {
      const section = extractHeadingSection(raw, opts.heading);
      if ("available" in section) {
        const list = section.available.slice(0, 20).join(", ") || "none";
        throw new Error(`heading ${JSON.stringify(opts.heading)} not found in ${rel}; available: ${list}`);
      }
      source = section.content;
    }
    const sliced = sliceLines(source, offset, limit);
    return { path: rel, channel: opts.channel, commit, ...sliced };
  });
}
