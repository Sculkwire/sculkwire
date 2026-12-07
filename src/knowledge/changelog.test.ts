import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fetchChangelogs } from "./changelog.ts";

interface FakeArticle {
  id: number;
  title: string;
  created_at: string;
  updated_at: string;
  html_url: string;
  body: string;
}

describe("fetchChangelogs incremental pagination", () => {
  const work = mkdtempSync(join(tmpdir(), "sculk-changelog-test-"));
  const cache = join(work, "cache");
  const prevCache = process.env.SCULKWIRE_CACHE;

  let server: Server;
  let baseUrl: string;
  let pages: FakeArticle[][] = [];
  let requestedPages: number[] = [];

  beforeAll(async () => {
    process.env.SCULKWIRE_CACHE = cache;
    server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const pageNum = Number(url.searchParams.get("page") ?? "1");
      requestedPages.push(pageNum);
      const articles = pages[pageNum - 1] ?? [];
      const next = pageNum < pages.length ? `${baseUrl}?page=${pageNum + 1}` : null;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ articles, next_page: next }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}/articles.json`;
  });

  beforeEach(() => {
    rmSync(cache, { recursive: true, force: true });
    requestedPages = [];
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevCache === undefined) delete process.env.SCULKWIRE_CACHE;
    else process.env.SCULKWIRE_CACHE = prevCache;
    rmSync(work, { recursive: true, force: true });
  });

  const article = (id: number, version: string, created: string, updated: string, body: string): FakeArticle => ({
    id,
    title: `Minecraft: Bedrock Edition ${version} Changelog`,
    created_at: created,
    updated_at: updated,
    html_url: `https://feedback.minecraft.net/hc/en-us/articles/${id}`,
    body,
  });

  it("paginates all pages on first fetch, then stops at the first page with an unchanged cached article", async () => {
    pages = [
      [
        article(3, "1.26.62", "2026-11-03T00:00:00Z", "2026-11-03T01:00:00Z", "<p>v3 initial</p>"),
        article(2, "1.26.61", "2026-11-02T00:00:00Z", "2026-11-02T01:00:00Z", "<p>v2 initial</p>"),
      ],
      [article(1, "1.26.60", "2026-11-01T00:00:00Z", "2026-11-01T01:00:00Z", "<p>v1 initial</p>")],
      [article(0, "1.26.50", "2026-10-01T00:00:00Z", "2026-10-01T01:00:00Z", "<p>v0 initial</p>")],
    ];

    // 1. Cold cache: fetches all 3 pages.
    const initial = await fetchChangelogs("stable", { baseUrl });
    expect(requestedPages).toEqual([1, 2, 3]);
    expect(initial.map((a) => a.id)).toEqual([3, 2, 1, 0]);

    // 2. Unchanged upstream: stops after page 1 and keeps articles from pages 2 and 3.
    requestedPages = [];
    const unchanged = await fetchChangelogs("stable", { baseUrl });
    expect(requestedPages).toEqual([1]);
    expect(unchanged.map((a) => a.id)).toEqual([3, 2, 1, 0]);
    expect(unchanged.find((a) => a.id === 0)?.markdown).toContain("v0 initial");

    // 3. New article on page 1 AND article 3 edited; article 2 is now on page 2 and unchanged.
    // Should fetch page 1 (all new/updated) + page 2 (hits unchanged id 2), stop before page 3, and merge id 0 from cache.
    pages = [
      [
        article(4, "1.26.63", "2026-11-04T00:00:00Z", "2026-11-04T01:00:00Z", "<p>v4 brand new</p>"),
        article(3, "1.26.62", "2026-11-03T00:00:00Z", "2026-11-04T02:00:00Z", "<p>v3 edited</p>"),
      ],
      [
        article(2, "1.26.61", "2026-11-02T00:00:00Z", "2026-11-02T01:00:00Z", "<p>v2 initial</p>"),
        article(1, "1.26.60", "2026-11-01T00:00:00Z", "2026-11-04T03:00:00Z", "<p>v1 hotfixed notes</p>"),
      ],
      [article(0, "1.26.50", "2026-10-01T00:00:00Z", "2026-10-01T01:00:00Z", "<p>v0 should not be fetched</p>")],
    ];
    requestedPages = [];
    const updated = await fetchChangelogs("stable", { baseUrl });
    expect(requestedPages).toEqual([1, 2]);
    expect(updated.map((a) => a.id)).toEqual([4, 3, 2, 1, 0]);
    expect(updated.find((a) => a.id === 4)?.markdown).toContain("v4 brand new");
    expect(updated.find((a) => a.id === 3)?.markdown).toContain("v3 edited");
    expect(updated.find((a) => a.id === 1)?.markdown).toContain("v1 hotfixed notes");
    expect(updated.find((a) => a.id === 0)?.markdown).toContain("v0 initial");
  });
});
