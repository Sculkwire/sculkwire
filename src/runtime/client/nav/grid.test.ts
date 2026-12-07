import { describe, expect, it } from "vitest";
import type { PlayerWorld } from "../types.ts";
import { decodeRegions, GridCache, gridFor, invalidateGrids, sectionOrder } from "./grid.ts";

describe("grid", () => {
  it("decodes region boxes", () => {
    // A 3 x 2 x 2 box: the bottom layer solid, one water block on top, the rest unknown.
    const cells = decodeRegions("#000201w111111", 3, 2, 2);
    expect(String.fromCharCode(...cells)).toBe("######uuuuwu");
    expect(() => decodeRegions("#00030", 3, 1, 1)).toThrow(/multiple of 7/);
    expect(() => decodeRegions("#000300", 3, 1, 1)).toThrow(/outside/);
  });

  it("orders sections nearest to the focus first", () => {
    const order = sectionOrder(
      [
        [3, 0, 0],
        [0, 1, 0],
        [1, 0, 0],
        [0, 0, 0],
      ],
      { x: 5, y: 3, z: 5 },
    );
    expect(order).toEqual([
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
      [3, 0, 0],
    ]);
  });

  it("fetches the sections nearest the focus first, all in flight at once, and shares pending ones", async () => {
    const asked: number[][][] = [];
    const replies: (() => void)[] = [];
    const world = {
      query: (_kind: string, params: Record<string, unknown>) => {
        const boxes = params.boxes as number[][];
        asked.push(boxes);
        const { promise, resolve } = Promise.withResolvers<unknown>();
        replies.push(() => resolve({ boxes: boxes.map(() => "#000fff") }));
        return promise;
      },
    } as unknown as PlayerWorld;
    const cache = new GridCache(world);
    const all = cache.ensure({ x: 0, y: 0, z: 0 }, { x: 47, y: 15, z: 15 }, 60_000, 0, { x: 40, y: 0, z: 0 });
    // Three sections in queries of two, nearest to x 40 first, both queries sent before any reply.
    expect(asked.map((b) => b.map((box) => box[0]))).toEqual([[32, 16], [0]]);
    const again = cache.ensure({ x: 32, y: 0, z: 0 }, { x: 47, y: 15, z: 15 }, 60_000, 0);
    expect(asked).toHaveLength(2);
    for (const r of replies) r();
    await Promise.all([all, again]);
    expect(cache.at(40, 3, 3)).toBe("#");
    expect(cache.at(48, 3, 3)).toBe("u");
    expect(cache.has({ x: 0, y: 0, z: 0 }, { x: 47, y: 15, z: 15 }, 60_000, 0)).toBe(true);
    expect(cache.version).toBe(2);
  });

  it("drops stale in-flight fetches after dimension change or box invalidation and keeps newer sections", async () => {
    const pending: ((text: string) => void)[] = [];
    const world = {
      query: () => {
        const { promise, resolve } = Promise.withResolvers<unknown>();
        pending.push((text: string) => resolve({ boxes: [text] }));
        return promise;
      },
    } as unknown as PlayerWorld;
    const cache = gridFor(world);
    cache.dimension("minecraft:overworld");

    // Start fetch in overworld, then switch to nether before it resolves.
    const staleDim = cache.ensure({ x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }, 60_000, 100);
    cache.dimension("minecraft:nether");
    const netherFetch = cache.ensure({ x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }, 60_000, 200);
    pending[0]?.("#000fff"); // stale overworld reply
    await staleDim;
    // Stale fetch must neither populate the section nor clear the nether pending entry.
    expect(cache.at(0, 0, 0)).toBe("u");
    const shared = cache.ensure({ x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }, 60_000, 200);
    expect(pending).toHaveLength(2);
    pending[1]?.(".000fff");
    await Promise.all([netherFetch, shared]);
    expect(cache.at(0, 0, 0)).toBe(".");

    // Older fetch resolving after a newer fetch does not overwrite the newer section.
    const oldFetch = cache.ensure({ x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 1 }, 0, 150);
    pending[2]?.("#000fff");
    await oldFetch;
    expect(cache.at(0, 0, 0)).toBe(".");

    // Box invalidation clears cached section + overrides + 1-entry last-section cache via invalidateGrids.
    cache.override(1, 1, 1, "d");
    expect(cache.at(1, 1, 1)).toBe("d");
    invalidateGrids({ min: { x: 0, y: 0, z: 0 }, max: { x: 5, y: 5, z: 5 } });
    expect(cache.at(0, 0, 0)).toBe("u");
    expect(cache.at(1, 1, 1)).toBe("u");
  });
});
