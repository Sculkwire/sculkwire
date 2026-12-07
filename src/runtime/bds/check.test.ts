import { describe, expect, it } from "vitest";
import type { IndexedPack } from "../gamelog/logparse.ts";
import { hasScriptPack, packStackIds } from "./check.ts";

describe("helpers", () => {
  it("reads pack ids from the Pack Stack line", () => {
    const ids = packStackIds([
      "[2026-11-07 17:05:35:816 INFO] Pack Stack - [00] MCBE Fixture BP (id: 5b1c7a0e-2f1d-4c55-9a39-1e7d3b6a0b01, version: 1.0.0) @ worlds/x/behavior_packs/0_BP",
    ]);
    expect([...ids]).toEqual(["5b1c7a0e-2f1d-4c55-9a39-1e7d3b6a0b01"]);
  });

  it("detects whether any loaded behavior pack declares a script module", () => {
    const mk = (kind: "behavior" | "resource", modules: unknown[]): IndexedPack => ({
      pack: { kind, dir: "/p", relDir: kind === "behavior" ? "BP" : "RP", uuid: "u", version: "1.0.0" },
      files: ["manifest.json"],
      identifiers: new Map(),
      texts: new Map([["manifest.json", JSON.stringify({ format_version: 2, header: {}, modules })]]),
    });
    expect(hasScriptPack([mk("behavior", [{ type: "data" }]), mk("resource", [{ type: "resources" }])]) ).toBe(false);
    expect(hasScriptPack([mk("behavior", [{ type: "script", entry: "scripts/main.js" }])]) ).toBe(true);
    expect(hasScriptPack([mk("behavior", [{ type: "javascript", entry: "scripts/main.js" }])]) ).toBe(true);
  });
});
