import { describe, expect, it } from "vitest";
import { chooseSummary, ConsoleResultParser, parseConsoleResults, parseTestResults, testDiagnostics } from "./gametest.ts";
import type { IndexedPack } from "../gamelog/logparse.ts";

// logs/test-results-gametest.json as BDS 1.26.63.1 wrote it for the bundled fixture.
const RESULTS = {
  passed: 1,
  failed: 1,
  totalRun: 2,
  total: 2,
  unique: 2,
  rerun_failures: false,
  results: [
    { name: "sculkwire:passes", iteration: 1, startTime: "2026-11-07T10:06:56.317Z", endTime: "2026-11-07T10:06:56.367Z", result: "passed", error: "" },
    { name: "sculkwire:fails", iteration: 1, startTime: "2026-11-07T10:06:56.317Z", endTime: "2026-11-07T10:06:56.317Z", result: "failed", error: "sculkwire fixture: expected failure" },
  ],
  missingTags: [],
  current_iteration: 1,
  testBuildId: 1,
  startTime: "2026-11-07T10:06:56.012Z",
  endTime: "2026-11-07T10:06:56.363Z",
  runTimedOut: false,
};

describe("GameTest results", () => {
  it("parses the automation results file", () => {
    const s = parseTestResults(RESULTS);
    expect(s).toMatchObject({ passed: 1, failed: 1, total: 2, runTimedOut: false, missingTags: [] });
    expect(s.results).toEqual([
      { name: "sculkwire:passes", result: "passed", error: "", durationMs: 50, iteration: 1 },
      { name: "sculkwire:fails", result: "failed", error: "sculkwire fixture: expected failure", durationMs: 0, iteration: 1 },
    ]);
  });

  it("accepts the older `YYYY-MM-DD HH:MM:SS` timestamps and missing counters", () => {
    const s = parseTestResults({
      results: [{ name: "t:a", startTime: "2026-03-24 00:14:06", endTime: "2026-03-24 00:14:08", result: "failed", error: "I failed" }],
    });
    expect(s).toMatchObject({ passed: 0, failed: 1, total: 1 });
    expect(s.results[0]!.durationMs).toBe(2000);
  });

  it("rejects a results file of the wrong shape", () => {
    expect(() => parseTestResults({ results: "nope" })).toThrow();
  });

  it("parses console results of `gametest runset`", () => {
    const r = parseConsoleResults([
      "Running test batch ':0' (2 tests)...",
      "onTestStructureLoaded: sculkwire:passes",
      "onTestPassed: sculkwire:passes",
      "onTestFailed: sculkwire:fails - sculkwire fixture: expected failure",
    ]);
    expect(r.expected).toBe(2);
    expect(r.results.map((t) => [t.name, t.result, t.error])).toEqual([
      ["sculkwire:passes", "passed", ""],
      ["sculkwire:fails", "failed", "sculkwire fixture: expected failure"],
    ]);
  });

  it("anchors failures at the register() call", () => {
    const text = 'import { register } from "@minecraft/server-gametest";\n\nregister("sculkwire", "fails", (test) => {\n  test.fail("x");\n});\n';
    const packs: IndexedPack[] = [
      {
        pack: { kind: "behavior", dir: "/p", relDir: "BP", uuid: "u", version: "1.0.0" },
        files: ["scripts/main.js"],
        identifiers: new Map(),
        texts: new Map([["scripts/main.js", text]]),
      },
    ];
    const [d] = testDiagnostics(parseTestResults(RESULTS), packs);
    expect(d).toMatchObject({ code: "gametest.failed", source: "gametest", file: "BP/scripts/main.js", range: { start: { line: 3, column: 1 } } });
    expect(d!.message).toContain("expected failure");
  });

  it("anchors failures whose test name contains colons", () => {
    const text = 'registerAsync("ns", "sub:case", async (t) => {});\n';
    const packs: IndexedPack[] = [
      {
        pack: { kind: "behavior", dir: "/p", relDir: "BP", uuid: "u", version: "1.0.0" },
        files: ["scripts/main.js"],
        identifiers: new Map(),
        texts: new Map([["scripts/main.js", text]]),
      },
    ];
    const [d] = testDiagnostics(
      { passed: 0, failed: 1, total: 1, results: [{ name: "ns:sub:case", result: "failed", error: "boom", durationMs: 0, iteration: 1 }], runTimedOut: false, missingTags: [] },
      packs,
    );
    expect(d).toMatchObject({ file: "BP/scripts/main.js", range: { start: { line: 1, column: 1 } } });
  });

  it("ignores an incomplete results file with empty endTime when console has results, and preserves timedOut", () => {
    const emptyFile = { passed: 0, failed: 0, totalRun: 0, results: [], endTime: "", runTimedOut: false };
    const consoleLines = ["Running test batch ':0' (2 tests)...", "onTestPassed: ns:a"];
    const partial = chooseSummary(emptyFile, consoleLines, true);
    expect(partial.passed).toBe(1);
    expect(partial.total).toBe(2);
    expect(partial.runTimedOut).toBe(true);

    const complete = chooseSummary(RESULTS, [], true);
    expect(complete.total).toBe(2);
    expect(complete.runTimedOut).toBe(true);
  });

  it("parses console lines incrementally across batches", () => {
    const parser = new ConsoleResultParser();
    const lines = [{ text: "Running test batch ':0' (1 test)..." }, { text: "onTestPassed: ns:a" }];
    parser.consume(lines);
    expect(parser.expected).toBe(1);
    expect(parser.results).toHaveLength(1);
    lines.push({ text: "Running test batch ':1' (1 test)..." }, { text: "onTestFailed: ns:b - nope" });
    parser.consume(lines);
    expect(parser.expected).toBe(2);
    expect(parser.results.map((r) => [r.name, r.result])).toEqual([
      ["ns:a", "passed"],
      ["ns:b", "failed"],
    ]);
  });
});
