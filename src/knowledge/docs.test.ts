import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commands as knowledgeCommands } from "./cli.ts";
import { docsIndex, extractHeadingSection, frontMatter, readDoc, sliceLines, withDocsLock } from "./docs.ts";
import { componentLookup, vanillaRead } from "./lookups.ts";
import { writeSamplesMarker } from "./samples.ts";
import { type PinsUpstream, updatePins } from "./versions.ts";

describe("frontMatter", () => {
  it("strips front matter with LF or CRLF line endings and reads the title", () => {
    const lf = '---\nauthor: steve\ntitle: "Entity Documentation"\n---\n# Heading\n';
    expect(frontMatter(lf)).toEqual({ title: "Entity Documentation", body: "# Heading\n" });
    // Git for Windows checks text files out with CRLF when core.autocrlf is true.
    expect(frontMatter(lf.replaceAll("\n", "\r\n"))).toEqual({ title: "Entity Documentation", body: "# Heading\r\n" });
  });

  it("keeps a file without front matter", () => {
    expect(frontMatter("# Heading\r\ntext")).toEqual({ body: "# Heading\r\ntext" });
  });
});

describe("sliceLines and extractHeadingSection", () => {
  it("slices 1-based line ranges with truncation metadata and validates bounds", () => {
    const text = "line1\nline2\nline3\nline4\nline5\n";
    expect(sliceLines(text, 1, 2)).toEqual({
      totalLines: 5,
      startLine: 1,
      endLine: 2,
      truncated: true,
      content: "line1\nline2",
    });
    expect(sliceLines(text, 4, 5)).toEqual({
      totalLines: 5,
      startLine: 4,
      endLine: 5,
      truncated: false,
      content: "line4\nline5",
    });
    expect(sliceLines(text, 10, 5)).toEqual({
      totalLines: 5,
      startLine: 0,
      endLine: 0,
      truncated: false,
      content: "",
    });
    expect(sliceLines("", 1, 10)).toEqual({
      totalLines: 0,
      startLine: 0,
      endLine: 0,
      truncated: false,
      content: "",
    });
    expect(() => sliceLines(text, 0, 10)).toThrow(/offset/);
    expect(() => sliceLines(text, 1, 0)).toThrow(/limit/);
    expect(() => sliceLines(text, 1, 1001)).toThrow(/limit/);
  });

  it("extracts heading sections by name or trail and ignores fenced code blocks", () => {
    const md = [
      "---",
      'title: "Health Component"',
      "---",
      "# Health",
      "",
      "Intro text.",
      "",
      "## Properties",
      "",
      "Prop list.",
      "",
      "### Notes",
      "",
      "```md",
      "## Fake Heading Inside Fence",
      "```",
      "",
      "After fence.",
      "",
      "## Example",
      "",
      "Example body.",
      "",
    ].join("\n");

    const props = extractHeadingSection(md, "Properties");
    expect("content" in props && props.content).toBe(
      ["## Properties", "", "Prop list.", "", "### Notes", "", "```md", "## Fake Heading Inside Fence", "```", "", "After fence."].join("\n"),
    );

    const byTrail = extractHeadingSection(md, "Health > Properties > Notes");
    expect("content" in byTrail && byTrail.content).toBe(
      ["### Notes", "", "```md", "## Fake Heading Inside Fence", "```", "", "After fence."].join("\n"),
    );

    const byPrefix = extractHeadingSection(md, "## example");
    expect("content" in byPrefix && byPrefix.content).toBe("## Example\n\nExample body.");

    const missing = extractHeadingSection(md, "Nonexistent");
    expect(missing).toEqual({
      available: ["Health", "Health > Properties", "Health > Properties > Notes", "Health > Example"],
    });
  });
});

describe("readDoc, vanillaRead, docs lock, and CLI read commands", () => {
  const work = mkdtempSync(join(tmpdir(), "sculk-docs-read-"));
  const cache = join(work, "cache");
  const outside = join(work, "secret.txt");
  const prevCache = process.env.SCULKWIRE_CACHE;

  beforeEach(() => {
    process.env.SCULKWIRE_CACHE = cache;
    rmSync(cache, { recursive: true, force: true });
    writeFileSync(outside, "top secret\n");
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    if (prevCache === undefined) delete process.env.SCULKWIRE_CACHE;
    else process.env.SCULKWIRE_CACHE = prevCache;
    rmSync(work, { recursive: true, force: true });
  });

  function seedDocs(channel: "stable" | "preview", commit: string, files: Record<string, string>): string {
    const dir = join(cache, "knowledge", "docs", channel);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, ".sculkwire-docs.json"),
      JSON.stringify({ commit, docsVersion: "1.26.60", checkedAt: new Date().toISOString() }),
    );
    for (const [rel, body] of Object.entries(files)) {
      const abs = join(dir, rel);
      mkdirSync(join(abs, ".."), { recursive: true });
      writeFileSync(abs, body);
    }
    return dir;
  }

  async function seedSamples(tag: string, version: string, parts: ("metadata" | "behavior_pack" | "resource_pack")[], files: Record<string, string>): Promise<string> {
    const commit = "1".repeat(40);
    const upstream: PinsUpstream = {
      samples: async () => ({
        tags: [
          { tag, version, channel: "stable", commit },
          { tag: "v1.26.70.20-preview", version: "1.26.70.20", channel: "preview", commit },
        ],
        heads: { main: commit, preview: commit },
      }),
      bdsLinks: async () => ({ result: { links: [] } }),
      packument: async () => ({ "dist-tags": { latest: "2.0.0" }, versions: { "2.0.0": { dist: { tarball: "", shasum: "" } } } }),
      changelogs: async () => ({ articles: [] }),
      branchVersion: async () => ({}),
    };
    await updatePins({ now: Date.now(), upstream });
    const root = join(cache, "knowledge", "samples", tag);
    mkdirSync(root, { recursive: true });
    for (const [rel, body] of Object.entries(files)) {
      const abs = join(root, rel);
      mkdirSync(join(abs, ".."), { recursive: true });
      writeFileSync(abs, body);
    }
    await writeSamplesMarker(root, { tag, commit, parts, images: false });
    return root;
  }

  it("reads creator docs by path, heading, and offset/limit, and rejects path traversal", async () => {
    const dir = seedDocs("stable", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", {
      "creator/Reference/health.md": [
        "---",
        'title: "Health"',
        "---",
        "# Health",
        "Line A",
        "## Properties",
        "max: 20",
        "value: 20",
        "## Events",
        "on_death",
        "",
      ].join("\n"),
    });

    const full = await readDoc({ path: "creator/Reference/health.md", channel: "stable", offline: true });
    expect(full).toMatchObject({
      path: "creator/Reference/health.md",
      channel: "stable",
      commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      totalLines: 10,
      startLine: 1,
      endLine: 10,
      truncated: false,
    });
    expect(full.content).toContain("# Health");

    const sliced = await readDoc({ path: "creator/Reference/health.md", offset: 4, limit: 3, channel: "stable", offline: true });
    expect(sliced).toEqual({
      path: "creator/Reference/health.md",
      channel: "stable",
      commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      totalLines: 10,
      startLine: 4,
      endLine: 6,
      truncated: true,
      content: "# Health\nLine A\n## Properties",
    });

    const section = await readDoc({
      path: "creator/Reference/health.md",
      heading: "Properties",
      offset: 1,
      limit: 2,
      channel: "stable",
      offline: true,
    });
    expect(section).toEqual({
      path: "creator/Reference/health.md",
      channel: "stable",
      commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      totalLines: 3,
      startLine: 1,
      endLine: 2,
      truncated: true,
      content: "## Properties\nmax: 20",
    });

    await expect(readDoc({ path: "creator/Reference/health.md", heading: "Unknown", channel: "stable", offline: true })).rejects.toThrow(/available: Health/);
    await expect(readDoc({ path: "../secret.txt", channel: "stable", offline: true })).rejects.toThrow(/escapes root/);
    await expect(readDoc({ path: "creator/../../secret.txt", channel: "stable", offline: true })).rejects.toThrow(/escapes root/);
    await expect(readDoc({ path: "/etc/passwd", channel: "stable", offline: true })).rejects.toThrow(/must be relative/);
    await expect(readDoc({ path: "C:\\Windows\\win.ini", channel: "stable", offline: true })).rejects.toThrow(/must be relative/);
    await expect(readDoc({ path: "creator/Reference/missing.md", channel: "stable", offline: true })).rejects.toThrow(/not found/);
    await expect(readDoc({ path: "creator/Reference", channel: "stable", offline: true })).rejects.toThrow(/not a file/);

    if (process.platform !== "win32") {
      symlinkSync(outside, join(dir, "creator", "escape.md"));
      await expect(readDoc({ path: "creator/escape.md", channel: "stable", offline: true })).rejects.toThrow(/escapes root/);
    }
  });

  it("serializes docs indexing with the per-channel worktree lock and picks up the updated commit", async () => {
    const c1 = "1111111111111111111111111111111111111111";
    const c2 = "2222222222222222222222222222222222222222";
    const dir = seedDocs("preview", c1, {
      "creator/doc.md": "# Legacy\nzephyralpha\n",
    });

    // Hold the preview lock simulating an in-progress git checkout that advances the marker from c1 to c2.
    let releaseCheckout!: () => void;
    const checkoutHolding = withDocsLock("preview", async () => {
      await new Promise<void>((resolve) => {
        releaseCheckout = resolve;
      });
      writeFileSync(join(dir, "creator", "doc.md"), "# Current\nquasaromega\n");
      writeFileSync(
        join(dir, ".sculkwire-docs.json"),
        JSON.stringify({ commit: c2, docsVersion: "1.26.70-preview.20", checkedAt: new Date().toISOString() }),
      );
    });

    // Start indexing while the checkout holds the lock; it initially reads marker c1, then blocks on the lock.
    const indexPromise = docsIndex("preview", true);
    await new Promise((r) => setTimeout(r, 20));
    releaseCheckout();
    await checkoutHolding;

    const { checkout, index } = await indexPromise;
    expect(checkout.commit).toBe(c2);
    expect(index.key).toMatch(new RegExp(`^${c2}:`));
    expect(index.search("quasaromega", { limit: 5 })).toHaveLength(1);
    expect(index.search("zephyralpha", { limit: 5 })).toHaveLength(0);
  });

  it("reads vanilla samples files, checks required pack parts, and rejects traversal", async () => {
    const root = await seedSamples("v1.26.60.5", "1.26.60.5", ["metadata", "behavior_pack"], {
      "behavior_pack/entities/creeper.json": '{\n  "format_version": "1.21.0",\n  "minecraft:entity": {}\n}\n',
    });

    const full = await vanillaRead({ file: "behavior_pack/entities/creeper.json", channel: "stable", offline: true });
    expect(full).toEqual({
      file: "behavior_pack/entities/creeper.json",
      channel: "stable",
      tag: "v1.26.60.5",
      totalLines: 4,
      startLine: 1,
      endLine: 4,
      truncated: false,
      content: '{\n  "format_version": "1.21.0",\n  "minecraft:entity": {}\n}',
    });

    const sliced = await vanillaRead({
      file: "behavior_pack/entities/creeper.json",
      offset: 2,
      limit: 2,
      channel: "stable",
      offline: true,
    });
    expect(sliced).toEqual({
      file: "behavior_pack/entities/creeper.json",
      channel: "stable",
      tag: "v1.26.60.5",
      totalLines: 4,
      startLine: 2,
      endLine: 3,
      truncated: true,
      content: '  "format_version": "1.21.0",\n  "minecraft:entity": {}',
    });

    // resource_pack was not checked out in the seeded marker, so offline mode reports it missing.
    await expect(
      vanillaRead({ file: "resource_pack/entity/creeper.entity.json", channel: "stable", offline: true }),
    ).rejects.toThrow(/not cached/);

    await expect(vanillaRead({ file: "../secret.txt", channel: "stable", offline: true })).rejects.toThrow(/escapes root/);
    await expect(vanillaRead({ file: "/etc/passwd", channel: "stable", offline: true })).rejects.toThrow(/must be relative/);
    await expect(vanillaRead({ file: "behavior_pack/entities/missing.json", channel: "stable", offline: true })).rejects.toThrow(/not found/);

    if (process.platform !== "win32") {
      symlinkSync(outside, join(root, "behavior_pack", "escape.json"));
      await expect(vanillaRead({ file: "behavior_pack/escape.json", channel: "stable", offline: true })).rejects.toThrow(/escapes root/);
    }
  });

  it("supports docs read and vanilla read CLI commands including --help and --json", async () => {
    seedDocs("stable", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", {
      "creator/guide.md": "# Guide\n## Install\nStep 1\nStep 2\n",
    });
    await seedSamples("v1.26.60.5", "1.26.60.5", ["metadata", "behavior_pack"], {
      "behavior_pack/entities/wolf.json": "{\n  \"id\": \"minecraft:wolf\"\n}\n",
    });

    const docsReadCmd = knowledgeCommands.find((c) => c.name === "docs read")!;
    const vanillaReadCmd = knowledgeCommands.find((c) => c.name === "vanilla read")!;

    for (const [cmd, expected] of [
      [docsReadCmd, "Usage: sculk docs read"],
      [vanillaReadCmd, "Usage: sculk vanilla read"],
    ] as const) {
      const out: string[] = [];
      const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
        out.push(String(chunk));
        return true;
      });
      expect(await cmd.run(["--help"])).toBe(0);
      spy.mockRestore();
      expect(out.join("")).toContain(expected);
    }

    const docOut: string[] = [];
    const spyDoc = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      docOut.push(String(chunk));
      return true;
    });
    expect(await docsReadCmd.run(["creator/guide.md", "--heading", "Install", "--offset", "1", "--limit", "2", "--offline", "--json"])).toBe(0);
    spyDoc.mockRestore();
    expect(JSON.parse(docOut.join(""))).toEqual({
      path: "creator/guide.md",
      channel: "stable",
      commit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      totalLines: 3,
      startLine: 1,
      endLine: 2,
      truncated: true,
      content: "## Install\nStep 1",
    });

    const vanOut: string[] = [];
    const spyVan = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      vanOut.push(String(chunk));
      return true;
    });
    expect(await vanillaReadCmd.run(["behavior_pack/entities/wolf.json", "--offset", "2", "--limit", "1", "--offline", "--json"])).toBe(0);
    spyVan.mockRestore();
    expect(JSON.parse(vanOut.join(""))).toEqual({
      file: "behavior_pack/entities/wolf.json",
      channel: "stable",
      tag: "v1.26.60.5",
      totalLines: 3,
      startLine: 2,
      endLine: 2,
      truncated: true,
      content: '  "id": "minecraft:wolf"',
    });
  });

  it("componentLookup resolves non-minecraft_ engine schemas from component tables", async () => {
    await seedSamples("v1.26.70.3", "1.26.70.3", ["metadata"], {
      "metadata/json_schemas/server/block_components/1.26.70/Block Components.json": JSON.stringify({
        properties: {
          "minecraft:jukebox_playlist_source": {
            $ref: "./Jukebox%20Playlist%20Source.json",
            description: "Table fallback description",
          },
        },
      }),
      "metadata/json_schemas/server/block_components/1.26.70/Jukebox Playlist Source.json": JSON.stringify({
        description: "Allows a jukebox below this block to use its container as a playlist source.",
        type: "object",
      }),
    });
    const res = await componentLookup({ id: "minecraft:jukebox_playlist_source", channel: "stable", offline: true });
    expect(res.engineSchemas).toEqual([
      {
        scope: "server/block_components",
        formatVersions: ["1.26.70"],
        latest: "metadata/json_schemas/server/block_components/1.26.70/Jukebox Playlist Source.json",
        description: "Allows a jukebox below this block to use its container as a playlist source.",
      },
    ]);
  });
});
