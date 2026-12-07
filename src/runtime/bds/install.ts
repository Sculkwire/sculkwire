/**
 * Bedrock Dedicated Server download + install, fetched at runtime from Mojang's download-links API into
 * `cacheDir('bds', <version>)` and never bundled. When the daily version pins name a newer build than the newest
 * install, `resolveBds` keeps returning the installed one; the MCP server downloads the new one in the background
 * and the next call uses it. `updateBds` (`sculk knowledge update`) downloads it now.
 */
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { unzip } from "fflate";
import { z } from "zod";
import type { Channel } from "../../core/version.ts";
import { compareGameVersions, parseGameVersion } from "../../core/version.ts";
import { backgroundDownloadsAllowed } from "../../core/background.ts";
import { cacheDir, dataDir } from "../../core/paths.ts";
import { errorMessage, PrerequisiteError } from "../../core/errors.ts";
import { exists, readJsonOr } from "../../core/fs.ts";
import { fetchBdsLinks, getPins } from "../../knowledge/versions.ts";
import { INSTALL_MARKER, serverExecutable } from "./files.ts";

export type BdsPlatform = "linux" | "windows";

export interface BdsLink {
  channel: Channel;
  platform: BdsPlatform;
  version: string;
  url: string;
}

export interface BdsInstall {
  channel: Channel;
  version: string;
  /** Unpacked server directory (holds `bedrock_server` or `bedrock_server.exe`). */
  dir: string;
  url?: string;
}

const DOWNLOAD_TYPES: Record<string, { channel: Channel; platform: BdsPlatform }> = {
  serverBedrockLinux: { channel: "stable", platform: "linux" },
  serverBedrockWindows: { channel: "stable", platform: "windows" },
  serverBedrockPreviewLinux: { channel: "preview", platform: "linux" },
  serverBedrockPreviewWindows: { channel: "preview", platform: "windows" },
};

const LinksResponse = z.object({
  result: z.object({ links: z.array(z.object({ downloadType: z.string(), downloadUrl: z.string() })) }),
});

export function parseLinks(body: unknown): BdsLink[] {
  const out: BdsLink[] = [];
  for (const l of LinksResponse.parse(body).result.links) {
    const kind = DOWNLOAD_TYPES[l.downloadType];
    const m = /bedrock-server-([\d.]+)\.zip/.exec(l.downloadUrl);
    if (kind && m?.[1]) out.push({ ...kind, version: m[1], url: l.downloadUrl });
  }
  return out;
}

/** BDS build for a host: Linux x64 and Windows x64 only (Mojang publishes no macOS or arm64 server). */
export function bdsPlatformFor(platform: NodeJS.Platform, arch: string): BdsPlatform | undefined {
  if (arch !== "x64") return undefined;
  if (platform === "linux") return "linux";
  if (platform === "win32") return "windows";
  return undefined;
}

export function pickLink(links: readonly BdsLink[], channel: Channel, platform: BdsPlatform): BdsLink | undefined {
  return links.find((l) => l.channel === channel && l.platform === platform);
}

/** The BDS platform of this host; a prerequisite error on hosts BDS does not ship for. */
export function assertHostSupported(platform: NodeJS.Platform = process.platform, arch: string = process.arch): BdsPlatform {
  const bds = bdsPlatformFor(platform, arch);
  if (!bds) {
    throw new PrerequisiteError(
      `BDS runtime needs a Linux x64 or Windows x64 host (this host: ${platform}-${arch}). ` +
        "Run sculkwire on a Linux or Windows x64 machine, or in a linux/amd64 container.",
    );
  }
  return bds;
}

const EULA_FILE = (): string => dataDir("eula-accepted");

/**
 * Require Minecraft EULA acceptance: once per data dir, via `SCULKWIRE_ACCEPT_EULA=1` or `--accept-eula`
 * (`accept = true`). Acceptance is recorded in `dataDir('eula-accepted')`.
 */
export async function requireEula(accept = false): Promise<void> {
  if (await exists(EULA_FILE())) return;
  if (accept || process.env.SCULKWIRE_ACCEPT_EULA === "1") {
    await mkdir(dirname(EULA_FILE()), { recursive: true });
    await writeFile(
      EULA_FILE(),
      `Minecraft EULA (https://www.minecraft.net/eula) and Privacy Policy accepted ${new Date().toISOString()}\n`,
    );
    return;
  }
  throw new PrerequisiteError(
    "Bedrock Dedicated Server requires accepting the Minecraft EULA (https://www.minecraft.net/eula) and the " +
      "Microsoft Privacy Policy. Accept once with SCULKWIRE_ACCEPT_EULA=1 or `sculk bds install --accept-eula`.",
  );
}

interface Marker {
  channel: Channel;
  version: string;
  url: string;
  installedAt: string;
}

function readMarker(dir: string): Promise<Marker | undefined> {
  return readJsonOr<Marker>(join(dir, INSTALL_MARKER));
}

/** Installed servers, newest first. */
export async function listInstalled(channel?: Channel): Promise<BdsInstall[]> {
  let names: string[];
  try {
    names = await readdir(cacheDir("bds"));
  } catch {
    return [];
  }
  const out: BdsInstall[] = [];
  for (const name of names) {
    const dir = cacheDir("bds", name);
    const m = await readMarker(dir);
    if (m && (!channel || m.channel === channel)) out.push({ channel: m.channel, version: m.version, dir, url: m.url });
  }
  out.sort((a, b) => compareGameVersions(parseGameVersion(b.version)!, parseGameVersion(a.version)!));
  return out;
}

const UNZIP_CONCURRENCY = 64;

export async function unzipTo(data: Uint8Array, dest: string): Promise<void> {
  const root = resolve(dest);
  const prefix = root.endsWith(sep) ? root : root + sep;
  const { promise, resolve: done, reject } = Promise.withResolvers<Record<string, Uint8Array>>();
  unzip(data, (err, out) => (err ? reject(err) : done(out)));
  const files = await promise;
  const dirs = new Set<string>([root]);
  const toWrite: Array<[target: string, content: Uint8Array]> = [];
  for (const [name, content] of Object.entries(files)) {
    const target = resolve(root, name);
    if (name.endsWith("/")) {
      if (target !== root && !target.startsWith(prefix)) throw new Error(`zip entry escapes target: ${name}`);
      dirs.add(target);
      continue;
    }
    if (!target.startsWith(prefix)) throw new Error(`zip entry escapes target: ${name}`);
    dirs.add(dirname(target));
    toWrite.push([target, content]);
  }
  for (const d of dirs) await mkdir(d, { recursive: true });
  let idx = 0;
  const worker = async (): Promise<void> => {
    while (idx < toWrite.length) {
      const [target, content] = toWrite[idx++]!;
      await writeFile(target, content);
    }
  };
  await Promise.all(Array.from({ length: Math.min(UNZIP_CONCURRENCY, toWrite.length) }, worker));
}

export interface InstallOptions {
  channel?: Channel;
  acceptEula?: boolean;
  /** Re-download even when the version is installed. */
  force?: boolean;
  log?: (line: string) => void;
}

const pendingInstalls = new Map<string, Promise<BdsInstall & { downloaded: boolean }>>();

async function doInstallBds(channel: Channel, platform: BdsPlatform, opts: InstallOptions): Promise<BdsInstall & { downloaded: boolean }> {
  const log = opts.log ?? (() => {});
  const link = pickLink(parseLinks(await fetchBdsLinks()), channel, platform);
  if (!link) throw new PrerequisiteError(`no ${platform === "windows" ? "Windows" : "Linux"} BDS published for channel ${channel}`);
  const dir = cacheDir("bds", link.version);
  const existing = await readMarker(dir);
  if (existing && !opts.force) return { channel, version: link.version, dir, url: link.url, downloaded: false };

  log(`downloading BDS ${channel} ${link.version} from ${link.url}`);
  const res = await fetch(link.url, {
    headers: { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) sculkwire" },
    signal: AbortSignal.timeout(300_000),
  });
  if (!res.ok) throw new Error(`BDS download failed: HTTP ${res.status} ${link.url}`);
  const zip = new Uint8Array(await res.arrayBuffer());
  log(`unpacking ${(zip.byteLength / 1e6).toFixed(1)} MB`);
  const tmp = `${dir}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  await mkdir(tmp, { recursive: true });
  try {
    await unzipTo(zip, tmp);
    if (platform === "linux") await chmod(join(tmp, serverExecutable(platform)), 0o755);
    const marker: Marker = { channel, version: link.version, url: link.url, installedAt: new Date().toISOString() };
    await writeFile(join(tmp, INSTALL_MARKER), JSON.stringify(marker, null, 2));
    await rm(dir, { recursive: true, force: true });
    await rename(tmp, dir);
  } catch (err) {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
  log(`installed BDS ${link.version} at ${dir}`);
  return { channel, version: link.version, dir, url: link.url, downloaded: true };
}

/** Download and unpack the latest BDS for the channel and this host (idempotent). */
export async function installBds(opts: InstallOptions = {}): Promise<BdsInstall & { downloaded: boolean }> {
  const channel = opts.channel ?? "stable";
  const platform = assertHostSupported();
  await requireEula(opts.acceptEula);
  const key = `${channel}:${platform}:${opts.force ? "force" : ""}`;
  let p = pendingInstalls.get(key);
  if (!p) {
    p = doInstallBds(channel, platform, opts).finally(() => pendingInstalls.delete(key));
    pendingInstalls.set(key, p);
  }
  return p;
}

/** Installs kept per channel after an update: the new one and the previous one (a running server may use it). */
const KEEP_INSTALLS = 2;
const updating = new Set<Channel>();
const updateFailures = new Map<Channel, number>();
const RETRY_UPDATE_MS = 60 * 60 * 1000;

/**
 * Download the build the version pins name when it is newer than the newest install of the channel, and prune old
 * installs. Returns the install in use, undefined when none exists (nothing is installed by this). Throws when the
 * download fails.
 */
export async function updateBds(channel: Channel, log: (line: string) => void = () => {}): Promise<BdsInstall | undefined> {
  const [installed] = await listInstalled(channel);
  if (!installed) return undefined;
  const pinned = (await getPins()).channels[channel]?.bds?.version;
  const want = pinned ? parseGameVersion(pinned) : undefined;
  const have = parseGameVersion(installed.version);
  if (!want || !have || compareGameVersions(want, have) <= 0) return installed;
  const r = await installBds({ channel, log });
  for (const old of (await listInstalled(channel)).slice(KEEP_INSTALLS)) {
    if (old.dir !== r.dir) await rm(old.dir, { recursive: true, force: true });
  }
  return r;
}

/** `updateBds` in the background of a long-lived process; never throws. */
async function updateWhenBehind(channel: Channel, installed: BdsInstall): Promise<void> {
  if (!backgroundDownloadsAllowed() || updating.has(channel) || Date.now() - (updateFailures.get(channel) ?? 0) < RETRY_UPDATE_MS) return;
  updating.add(channel);
  try {
    await updateBds(channel, (line) => process.stderr.write(`sculkwire: ${line}\n`));
  } catch (err) {
    updateFailures.set(channel, Date.now());
    process.stderr.write(`sculkwire: BDS ${channel} update failed (${errorMessage(err)}); using ${installed.version}\n`);
  } finally {
    updating.delete(channel);
  }
}

/**
 * Installed server for the channel: the newest local one (the MCP server downloads a newer published build in the
 * background for the next call; see `src/core/background.ts`), installing the current release when none exists
 * (`install` true) or failing with a prerequisite error.
 */
export async function resolveBds(channel: Channel = "stable", opts: InstallOptions & { install?: boolean } = {}): Promise<BdsInstall> {
  assertHostSupported();
  await requireEula(opts.acceptEula);
  const [installed] = await listInstalled(channel);
  if (installed) {
    void updateWhenBehind(channel, installed);
    return installed;
  }
  if (opts.install === false) throw new PrerequisiteError(`no ${channel} BDS installed; run \`sculk bds install --channel ${channel}\``);
  return installBds({ ...opts, channel });
}
