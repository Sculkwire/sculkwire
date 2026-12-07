import { describe, expect, it } from "vitest";
import { enableExperiments, readLevelDat, TAG, writeLevelDat, type NbtCompound } from "./nbt.ts";

describe("level.dat NBT", () => {
  it("round-trips every tag type and enables experiments", () => {
    const root: NbtCompound = new Map([
      ["LevelName", { type: TAG.String, value: "wörld" }],
      ["b", { type: TAG.Byte, value: -3 }],
      ["s", { type: TAG.Short, value: 1234 }],
      ["i", { type: TAG.Int, value: -70000 }],
      ["l", { type: TAG.Long, value: 1n << 40n }],
      ["f", { type: TAG.Float, value: 0.5 }],
      ["d", { type: TAG.Double, value: Math.PI }],
      ["ba", { type: TAG.ByteArray, value: new Uint8Array([1, 2, 3]) }],
      ["ia", { type: TAG.IntArray, value: [1, -1] }],
      ["la", { type: TAG.LongArray, value: [5n] }],
      ["list", { type: TAG.List, value: { elementType: TAG.Int, items: [{ type: TAG.Int, value: 7 }] } }],
    ]);
    const bytes = writeLevelDat({ storageVersion: 10, rootName: "", root });
    expect(new DataView(bytes.buffer).getInt32(4, true)).toBe(bytes.byteLength - 8);
    const back = readLevelDat(bytes);
    expect(back.storageVersion).toBe(10);
    expect(back.root).toEqual(root);

    enableExperiments(back.root, ["gametest"]);
    const exp = readLevelDat(writeLevelDat(back)).root.get("experiments")!.value as NbtCompound;
    expect([...exp.keys()].sort()).toEqual(["experiments_ever_used", "gametest", "saved_with_toggled_experiments"]);
  });

  it("rejects truncated headers, negative or oversized array/list lengths, and strings over 65535 bytes", () => {
    expect(() => readLevelDat(new Uint8Array(7))).toThrow(/truncated/i);

    // Helper: wrap a single named tag inside a minimal level.dat root compound.
    const wrapTag = (tagType: number, payload: Uint8Array): Uint8Array => {
      const body = new Uint8Array(1 + 2 + 1 + 2 + 1 + payload.length + 1);
      body[0] = TAG.Compound;
      // rootName length 0 at [1..2]
      body[3] = tagType;
      // name "a": len 1 at [4..5], 'a' at [6]
      body[4] = 1;
      body[6] = 0x61;
      body.set(payload, 7);
      body[7 + payload.length] = TAG.End;
      const out = new Uint8Array(8 + body.length);
      const dv = new DataView(out.buffer);
      dv.setInt32(0, 10, true);
      dv.setInt32(4, body.length, true);
      out.set(body, 8);
      return out;
    };

    const i32 = (n: number): Uint8Array => {
      const b = new Uint8Array(4);
      new DataView(b.buffer).setInt32(0, n, true);
      return b;
    };

    for (const t of [TAG.ByteArray, TAG.IntArray, TAG.LongArray]) {
      expect(() => readLevelDat(wrapTag(t, i32(-1)))).toThrow(/negative/i);
      expect(() => readLevelDat(wrapTag(t, i32(0x7fffffff)))).toThrow(/truncated/i);
    }

    const negList = new Uint8Array(5);
    negList[0] = TAG.Int;
    negList.set(i32(-5), 1);
    expect(() => readLevelDat(wrapTag(TAG.List, negList))).toThrow(/negative/i);

    const hugeList = new Uint8Array(5);
    hugeList[0] = TAG.Int;
    hugeList.set(i32(0x7fffffff), 1);
    expect(() => readLevelDat(wrapTag(TAG.List, hugeList))).toThrow(/truncated/i);

    // Empty list of TAG.End is valid.
    const emptyList = new Uint8Array(5);
    emptyList[0] = TAG.End;
    expect(readLevelDat(wrapTag(TAG.List, emptyList)).root.get("a")).toEqual({
      type: TAG.List,
      value: { elementType: TAG.End, items: [] },
    });

    // Oversized string on write is rejected.
    const bigRoot: NbtCompound = new Map([["s", { type: TAG.String, value: "x".repeat(0x10000) }]]);
    expect(() => writeLevelDat({ storageVersion: 10, rootName: "", root: bigRoot })).toThrow(/65535/);
  });
});
