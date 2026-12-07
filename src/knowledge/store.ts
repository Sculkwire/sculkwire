/**
 * Whole-cache operations: `update` refreshes every artifact now, `status` reports what is cached, for which build,
 * and per data source the version in use, the newest seen upstream and the last check. Without `update`, every
 * source follows its upstream on its own (checked at most daily; see `docs/tools.md`).
 */
import { errorMessage } from "../core/errors.ts";
import { cacheDir } from "../core/paths.ts";
import { type Channel, CHANNELS } from "../core/version.ts";
import { changelogIndex, changelogStatus, fetchChangelogs } from "./changelog.ts";
import { docsIndex, docsStatus, ensureCreatorDocs } from "./docs.ts";
import { progress } from "./net.ts";
import { ensureRockideSchemas, rockideStatus } from "./rockide.ts";
import { ensureBedrockSamples, newestCachedSamples, samplesStatus } from "./samples.ts";
import { ensureTypings, typingsStatus } from "./typings.ts";
import { type ChannelPin, readPins, updatePins, type VersionPins } from "./versions.ts";

/**
 * A data source another feature keeps (BDS builds), registered by `wireFeatures()` so `knowledge update` refreshes it
 * and `knowledge status` reports it per channel, after the knowledge sources.
 */
export interface StoreSource {
  /** Row name in the source status (`BDS`). */
  source: string;
  /** Step name in `knowledge update` (`bds`). */
  step: string;
  /** Refresh now; resolves to the step detail. */
  update(channel: Channel, progress: (message: string) => void): Promise<string>;
  /** Version in use, from the cache only. */
  inUse(channel: Channel): Promise<string | undefined>;
  /** Newest version the pins name. */
  latest(pin: ChannelPin | undefined): string | undefined;
}

const storeSources: StoreSource[] = [];

export function registerStoreSource(source: StoreSource): void {
  if (!storeSources.includes(source)) storeSources.push(source);
}

export interface UpdateReport {
  pins: VersionPins;
  /** `all` for channel-independent artifacts (rockide/schemas). */
  steps: { channel: Channel | "all"; step: string; ok: boolean; detail: string }[];
}

/** Refresh pins and every artifact for the given channels. Failures are reported per step, not thrown. */
export async function updateKnowledge(channels: readonly Channel[] = CHANNELS): Promise<UpdateReport> {
  const pins = await updatePins();
  const steps: UpdateReport["steps"] = [];
  const step = async (channel: Channel | "all", name: string, fn: () => Promise<string>) => {
    try {
      steps.push({ channel, step: name, ok: true, detail: await fn() });
    } catch (err) {
      const detail = errorMessage(err);
      progress(`${channel} ${name} failed: ${detail}`);
      steps.push({ channel, step: name, ok: false, detail });
    }
  };
  await Promise.all([
    step("all", "rockide", async () => {
      const r = await ensureRockideSchemas({ refresh: true });
      if (r.stale) throw new Error(`update failed (${r.stale}); kept ${r.release.version}`);
      return `${r.release.version} (${r.release.commit.slice(0, 10)})`;
    }),
    ...channels.flatMap((channel) => [
      // The pinned tag itself: without `version` a cached older tag would answer and the new one would wait.
      step(channel, "samples", async () => (await ensureBedrockSamples({ channel, version: pins.channels[channel].samples.version })).tag),
      step(channel, "typings", async () => (await ensureTypings({ channel })).packages["@minecraft/server"] ?? ""),
      step(
        channel,
        "typings-beta",
        async () => (await ensureTypings({ channel, beta: true })).packages["@minecraft/server"] ?? "",
      ),
      step(channel, "docs", async () => {
        await ensureCreatorDocs({ channel, refresh: true });
        const { checkout, index } = await docsIndex(channel);
        return `${checkout.docsVersion} (${index.docs.size} chunks)`;
      }),
      step(channel, "changelogs", async () => {
        const articles = await fetchChangelogs(channel);
        const index = await changelogIndex(channel, articles);
        return `${articles.length} articles (${index.docs.size} chunks)`;
      }),
      ...storeSources.map((source) => step(channel, source.step, () => source.update(channel, progress))),
    ]),
  ]);
  return { pins, steps };
}

/** One external data source: what is used, what upstream has, when upstream was last asked. */
export interface SourceStatus {
  source: string;
  channel?: Channel;
  /** Version in use (cached copy); absent when nothing is cached. */
  inUse?: string;
  /** Newest version seen upstream at the last check. */
  latest?: string;
  /** Last check of the upstream (ISO time). */
  checkedAt?: string;
  note?: string;
}

interface PreloadedStatus {
  rockide?: Awaited<ReturnType<typeof rockideStatus>>;
  docs?: Partial<Record<Channel, Awaited<ReturnType<typeof docsStatus>>>>;
  changelogs?: Partial<Record<Channel, Awaited<ReturnType<typeof changelogStatus>>>>;
}

async function buildSourceStatus(pins?: VersionPins, preloaded?: PreloadedStatus): Promise<SourceStatus[]> {
  const rockide = preloaded && "rockide" in preloaded ? preloaded.rockide : await rockideStatus();
  const out: SourceStatus[] = [
    {
      source: "version pins",
      inUse: pins ? `stable ${pins.channels.stable.version}, preview ${pins.channels.preview.version}` : undefined,
      checkedAt: pins?.updatedAt,
      note: "bedrock-samples tags, npm builds, BDS links and changelog titles; samples, typings, BDS and changelogs follow them",
    },
    {
      source: "rockide/schemas",
      inUse: rockide?.release.version,
      latest: rockide ? (rockide.latest ?? rockide.release.version) : undefined,
      checkedAt: rockide?.checkedAt,
      note: rockide?.error ? `update failed: ${rockide.error}` : undefined,
    },
  ];
  const perChannel = await Promise.all(
    CHANNELS.map(async (channel) => {
      const pin = pins?.channels[channel];
      const checkedAt = pins?.updatedAt;
      const npm = pin?.npm["@minecraft/server"];
      const latestStable = (npm?.default ?? npm?.beta)?.version;
      const latestBeta = (npm?.beta ?? npm?.default)?.version;
      const [samples, typingsStable, typingsBeta, docs, changelogs, extras] = await Promise.all([
        newestCachedSamples(channel),
        typingsStatus(channel, false, latestStable),
        typingsStatus(channel, true, latestBeta),
        preloaded?.docs && channel in preloaded.docs ? Promise.resolve(preloaded.docs[channel]) : docsStatus(channel),
        preloaded?.changelogs && channel in preloaded.changelogs
          ? Promise.resolve(preloaded.changelogs[channel])
          : changelogStatus(channel),
        Promise.all(storeSources.map(async (s) => ({ source: s.source, channel, inUse: await s.inUse(channel), latest: s.latest(pin), checkedAt }))),
      ]);
      const rows: SourceStatus[] = [
        { source: "bedrock-samples", channel, inUse: samples?.tag, latest: pin?.samples.tag, checkedAt },
        { source: "@minecraft/* typings", channel, inUse: typingsStable?.["@minecraft/server"], latest: latestStable, checkedAt },
        { source: "@minecraft/* typings (beta)", channel, inUse: typingsBeta?.["@minecraft/server"], latest: latestBeta, checkedAt },
        {
          source: "minecraft-creator docs",
          channel,
          inUse: docs?.docsVersion,
          latest: docs?.head ? `main@${docs.head.slice(0, 10)}` : undefined,
          checkedAt: docs?.checkedAt,
          note: docs ? `checkout ${docs.commit.slice(0, 10)}` : undefined,
        },
        { source: "changelogs", channel, inUse: changelogs?.newest, latest: pin?.changelog?.version, checkedAt },
        ...extras,
      ];
      return rows;
    }),
  );
  for (const rows of perChannel) out.push(...rows);
  return out;
}

/** Every external source, read from the cache only (no network). */
export async function sourceStatus(pins?: VersionPins): Promise<SourceStatus[]> {
  return buildSourceStatus(pins);
}

/** Text lines for `sourceStatus`, shared by the CLI and `knowledge_versions`. */
export function formatSources(sources: SourceStatus[]): string[] {
  return sources.map((s) => {
    const newest = s.latest && s.latest !== s.inUse ? `, newest ${s.latest}` : "";
    return `${s.source}${s.channel ? ` ${s.channel}` : ""}: ${s.inUse ?? "not cached"}${newest}${s.checkedAt ? `, checked ${s.checkedAt}` : ", never checked"}`;
  });
}

export interface ChannelStatus {
  channel: Channel;
  version?: string;
  pin?: ChannelPin;
  samples: { tag: string; cached: boolean; parts?: string[] }[];
  docs?: { docsVersion: string; commit: string };
  changelogs?: number;
}

export interface KnowledgeStatus {
  cacheDir: string;
  updatedAt?: string;
  channels: ChannelStatus[];
  rockide?: { release: string; commit: string; fetchedAt: string; checkedAt: string; latest: string };
  sources: SourceStatus[];
}

export async function knowledgeStatus(): Promise<KnowledgeStatus> {
  const [pins, r, perChannel] = await Promise.all([
    readPins(),
    rockideStatus(),
    Promise.all(
      CHANNELS.map(async (channel) => {
        const [samples, docs, changelogs] = await Promise.all([
          samplesStatus(channel),
          docsStatus(channel),
          changelogStatus(channel),
        ]);
        return { channel, samples, docs, changelogs };
      }),
    ),
  ]);
  const docsByChannel: PreloadedStatus["docs"] = {};
  const changelogsByChannel: PreloadedStatus["changelogs"] = {};
  const channels: ChannelStatus[] = [];
  for (const { channel, samples, docs, changelogs } of perChannel) {
    docsByChannel[channel] = docs;
    changelogsByChannel[channel] = changelogs;
    const pin = pins?.channels[channel];
    const status: ChannelStatus = {
      channel,
      samples: samples.map(({ tag, parts }) => (parts ? { tag, cached: true, parts } : { tag, cached: false })),
    };
    if (pin) {
      status.version = pin.version;
      status.pin = pin;
    }
    if (docs) status.docs = { docsVersion: docs.docsVersion, commit: docs.commit };
    if (changelogs) status.changelogs = changelogs.count;
    channels.push(status);
  }
  const sources = await buildSourceStatus(pins, { rockide: r, docs: docsByChannel, changelogs: changelogsByChannel });
  const result: KnowledgeStatus = { cacheDir: cacheDir("knowledge"), channels, sources };
  if (pins) result.updatedAt = pins.updatedAt;
  if (r) result.rockide = { release: r.release.version, commit: r.release.commit, fetchedAt: r.fetchedAt, checkedAt: r.checkedAt, latest: r.latest ?? r.release.version };
  return result;
}
