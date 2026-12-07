/**
 * Headless GameTest runs on BDS.
 * - `automation` (default): `test_config.json` in the server root (`automation_gametest_tags`, …). BDS runs the
 *   tagged tests after load, writes `logs/test-results-gametest.json` and exits by itself (observed on 1.26.63.1);
 *   if it keeps running we stop it once the results file exists or the timeout hits.
 * - `command` (fallback): start the server, send `gametest runset <tag>` on stdin and read the console's
 *   `onTestPassed:` / `onTestFailed:` lines.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { Diagnostic } from "../../core/diagnostic.ts";
import { compareDiagnostics, ExitCode } from "../../core/diagnostic.ts";
import { exists } from "../../core/fs.ts";
import { locate, sourceLocation, type IndexedPack, type SourceLocation } from "../gamelog/logparse.ts";
import { LOGS_DIR, TEST_CONFIG } from "./files.ts";
import { projectPacks, withInstance, type BdsRunOptions, type PreparedRun } from "./project.ts";
import { finishRun } from "./run.ts";
import { BdsServer } from "./server.ts";

/** Wall-clock limit of a whole GameTest run. */
export const GAMETEST_TIMEOUT_MS = 300_000;

export type TestOutcome = "passed" | "failed" | "timed_out" | "skipped";

export interface TestResult {
  name: string;
  result: TestOutcome;
  /** Empty when the test passed. */
  error: string;
  durationMs: number;
  iteration: number;
}

export interface GameTestSummary {
  passed: number;
  failed: number;
  total: number;
  results: TestResult[];
  runTimedOut: boolean;
  /** Tags requested that matched no test. */
  missingTags: string[];
}

const ResultsFile = z.object({
  passed: z.number().optional(),
  failed: z.number().optional(),
  totalRun: z.number().optional(),
  total: z.number().optional(),
  endTime: z.string().optional(),
  runTimedOut: z.boolean().optional(),
  missingTags: z.array(z.string()).optional(),
  results: z
    .array(
      z.object({
        name: z.string(),
        iteration: z.number().optional(),
        startTime: z.string().optional(),
        endTime: z.string().optional(),
        result: z.string(),
        error: z.string().optional(),
      }),
    )
    .optional(),
});

/** BDS writes ISO timestamps (1.26.63) or `YYYY-MM-DD HH:MM:SS` (older builds). */
function parseTime(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const t = Date.parse(text.includes("T") ? text : `${text.replace(" ", "T")}Z`);
  return Number.isNaN(t) ? undefined : t;
}

function outcome(text: string): TestOutcome {
  const t = text.toLowerCase();
  if (t === "passed" || t === "success" || t === "succeeded") return "passed";
  if (t.includes("time")) return "timed_out";
  if (t === "skipped") return "skipped";
  return "failed";
}

/** Parse `logs/test-results-gametest.json`. */
export function parseTestResults(json: unknown): GameTestSummary {
  const data = ResultsFile.parse(json);
  const results: TestResult[] = (data.results ?? []).map((r) => {
    const start = parseTime(r.startTime);
    const end = parseTime(r.endTime);
    return {
      name: r.name,
      result: outcome(r.result),
      error: r.error ?? "",
      durationMs: start !== undefined && end !== undefined ? Math.max(0, end - start) : 0,
      iteration: r.iteration ?? 1,
    };
  });
  const passed = data.passed ?? results.filter((r) => r.result === "passed").length;
  const failed = data.failed ?? results.filter((r) => r.result !== "passed" && r.result !== "skipped").length;
  return {
    passed,
    failed,
    total: data.totalRun ?? data.total ?? results.length,
    results,
    runTimedOut: data.runTimedOut ?? false,
    missingTags: data.missingTags ?? [],
  };
}

/**
 * Incremental parser for console GameTest lines: `Running test batch ':0' (2 tests)...`, `onTestPassed: ns:name`,
 * `onTestFailed: ns:name - message`. `expected` is the sum of announced batch sizes.
 */
export class ConsoleResultParser {
  readonly results: TestResult[] = [];
  expected = 0;
  #cursor = 0;

  push(line: string): void {
    const batch = /Running test batch .*\((\d+) tests?\)/.exec(line);
    if (batch) this.expected += Number(batch[1]);
    const pass = /onTestPassed: (\S+)/.exec(line);
    if (pass) this.results.push({ name: pass[1]!, result: "passed", error: "", durationMs: 0, iteration: 1 });
    const fail = /onTestFailed: (\S+?)(?: - (.*))?$/.exec(line);
    if (fail) {
      const error = fail[2] ?? "";
      this.results.push({ name: fail[1]!, result: /timed? ?out/i.test(error) ? "timed_out" : "failed", error, durationMs: 0, iteration: 1 });
    }
  }

  /** Consume any lines appended to `lines` since the previous call. */
  consume(lines: readonly { text: string }[]): void {
    while (this.#cursor < lines.length) {
      this.push(lines[this.#cursor++]!.text);
    }
  }
}

/**
 * Console GameTest lines → results: `Running test batch ':0' (2 tests)...`, `onTestPassed: ns:name`,
 * `onTestFailed: ns:name - message`. `expected` is the sum of announced batch sizes.
 */
export function parseConsoleResults(lines: readonly string[]): { results: TestResult[]; expected: number } {
  const parser = new ConsoleResultParser();
  for (const line of lines) parser.push(line);
  return { results: parser.results, expected: parser.expected };
}

/**
 * Pick between `logs/test-results-gametest.json` and console-parsed results. BDS writes an empty results file at
 * startup (`endTime: ""`), so the file is only preferred when `endTime` is non-empty or it contains more results
 * than the console; `runTimedOut` always preserves `timedOut`.
 */
export function chooseSummary(
  fileJson: unknown | undefined,
  consoleLines: readonly string[],
  timedOut: boolean,
  consoleMissingTags: readonly string[] = [],
): GameTestSummary {
  const parsedConsole = parseConsoleResults(consoleLines);
  const consolePassed = parsedConsole.results.filter((r) => r.result === "passed").length;
  const consoleSummary: GameTestSummary = {
    passed: consolePassed,
    failed: parsedConsole.results.length - consolePassed,
    total: Math.max(parsedConsole.expected, parsedConsole.results.length),
    results: parsedConsole.results,
    runTimedOut: timedOut,
    missingTags: [...consoleMissingTags],
  };
  let fileSummary: GameTestSummary | undefined;
  let fileHasEndTime = false;
  if (fileJson !== undefined) {
    try {
      fileSummary = parseTestResults(fileJson);
      fileHasEndTime =
        !!fileJson &&
        typeof fileJson === "object" &&
        "endTime" in fileJson &&
        typeof (fileJson as { endTime?: unknown }).endTime === "string" &&
        (fileJson as { endTime: string }).endTime !== "";
    } catch {
      // Half-written or malformed JSON; fall back to console parsing.
    }
  }
  const chosen = fileSummary && (fileHasEndTime || fileSummary.results.length > consoleSummary.results.length) ? fileSummary : consoleSummary;
  chosen.runTimedOut = chosen.runTimedOut || timedOut;
  return chosen;
}

export interface GameTestOptions extends BdsRunOptions {
  /** GameTest tags; default `["suite:all"]`. */
  tags?: string[];
  mode?: "automation" | "command";
  /** Default `GAMETEST_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Per-run tick limit (`timeout_ticks`). */
  timeoutTicks?: number;
  repeatCount?: number;
}

export interface GameTestRunResult extends GameTestSummary {
  mode: "automation" | "command";
  /** Absent when no server ran (rgl has not built the Regolith project). */
  serverVersion?: string;
  durationMs: number;
  /** Load errors (console/content log), failed tests and a Regolith project rgl has not built as Diagnostics. */
  diagnostics: Diagnostic[];
  /** Absent when no server ran. */
  rawLogPath?: string;
  /** Where the kept instance folder is, when `keep` was set. */
  instanceDir?: string;
  exitCode: number;
}

/** Where `register("ns", "name", …)` declares the test, to anchor a failure diagnostic. */
function testLocation(name: string, packs: readonly IndexedPack[]): SourceLocation | undefined {
  const colon = name.indexOf(":");
  const [cls, test] = colon >= 0 ? [name.slice(0, colon), name.slice(colon + 1)] : ["", name];
  const re = new RegExp(`register(?:Async)?\\(\\s*["'\`]${escape(cls)}["'\`]\\s*,\\s*["'\`]${escape(test)}["'\`]`);
  for (const p of packs) {
    for (const [rel, text] of p.texts) {
      if (!/\.(js|mjs|cjs)$/i.test(rel)) continue;
      const m = re.exec(text);
      if (!m) continue;
      return sourceLocation(p, rel, locate(text, m[0]));
    }
  }
  return undefined;
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function testDiagnostics(summary: GameTestSummary, packs: readonly IndexedPack[]): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const r of summary.results) {
    if (r.result === "passed" || r.result === "skipped") continue;
    const d: Diagnostic = {
      severity: "error",
      code: r.result === "timed_out" ? "gametest.timed-out" : "gametest.failed",
      message: `GameTest ${r.name} ${r.result === "timed_out" ? "timed out" : "failed"}${r.error ? `: ${r.error}` : ""}`,
      source: "gametest",
    };
    const loc = testLocation(r.name, packs);
    if (loc) {
      d.file = loc.file;
      if (loc.range) d.range = loc.range;
      if (loc.note) d.message += ` (${loc.note})`;
    }
    out.push(d);
  }
  for (const tag of summary.missingTags) {
    out.push({ severity: "error", code: "gametest.no-tests", message: `no GameTest matches tag "${tag}"`, source: "gametest" });
  }
  if (summary.runTimedOut) out.push({ severity: "error", code: "gametest.run-timed-out", message: "the GameTest run timed out", source: "gametest" });
  return out;
}

function resultsFile(instanceDir: string): string {
  return join(instanceDir, LOGS_DIR, "test-results-gametest.json");
}

async function automationFinished(dir: string): Promise<boolean> {
  if (await exists(join(dir, LOGS_DIR, "TestCompletion"))) return true;
  try {
    const data: unknown = JSON.parse(await readFile(resultsFile(dir), "utf8"));
    return !!data && typeof data === "object" && "endTime" in data && typeof data.endTime === "string" && data.endTime !== "";
  } catch {
    return false;
  }
}

export async function runGameTests(path: string, opts: GameTestOptions = {}): Promise<GameTestRunResult> {
  const t0 = Date.now();
  const mode = opts.mode ?? "automation";
  const project = await projectPacks(path, opts);
  if (project.failure) {
    const diagnostics = [...project.skipped, project.failure].sort(compareDiagnostics);
    return { passed: 0, failed: 0, total: 0, results: [], runTimedOut: false, missingTags: [], mode, durationMs: Date.now() - t0, diagnostics, exitCode: ExitCode.findings };
  }
  return withInstance(project, opts, (prepared) => runOnServer(prepared, opts, t0));
}

function waitLineOrExit(server: BdsServer, ms: number): Promise<void> {
  if (server.state === "exited" || ms <= 0) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  const done = (): void => {
    clearTimeout(timer);
    server.off("line", done);
    server.off("exit", done);
    resolve();
  };
  const timer = setTimeout(done, ms);
  server.once("line", done);
  server.once("exit", done);
  return promise;
}

/** Run one `gametest runset <tag>` in command mode, handling 0-test tags and multi-batch completion. */
async function runCommandTag(
  server: BdsServer,
  tag: string,
  parser: ConsoleResultParser,
  deadline: number,
): Promise<{ matched: boolean; timedOut: boolean; exited: boolean }> {
  const isExited = (): boolean => server.state === "exited";
  const beforeCount = server.lines.length;
  const startExpected = parser.expected;
  const startResults = parser.results.length;
  server.write(`gametest runset ${tag}`);

  // Phase 1: wait for a test batch to start, or for the command reply to go quiet with 0 tests scheduled.
  const startLimit = Math.min(deadline, Date.now() + 5_000);
  let lastSeenLines = beforeCount;
  let quietSince = Date.now();
  while (!isExited() && Date.now() < startLimit) {
    parser.consume(server.lines);
    if (parser.expected > startExpected || parser.results.length > startResults) break;
    if (server.lines.length > lastSeenLines) {
      lastSeenLines = server.lines.length;
      quietSince = Date.now();
    } else if (lastSeenLines > beforeCount && Date.now() - quietSince >= 500) {
      return { matched: false, timedOut: false, exited: false };
    }
    const wait = Math.min(100, startLimit - Date.now());
    if (wait <= 0) break;
    await waitLineOrExit(server, wait);
  }
  parser.consume(server.lines);
  if (parser.expected === startExpected && parser.results.length === startResults) {
    return { matched: false, timedOut: Date.now() >= deadline, exited: isExited() };
  }

  // Phase 2: wait until all announced tests finish, with a brief settle in case another batch starts for this tag.
  while (!isExited() && Date.now() < deadline) {
    parser.consume(server.lines);
    if (parser.expected > startExpected && parser.results.length >= parser.expected) {
      const settle = Math.min(300, deadline - Date.now());
      if (settle > 0) await waitLineOrExit(server, settle);
      parser.consume(server.lines);
      if (parser.results.length >= parser.expected) return { matched: true, timedOut: false, exited: isExited() };
      continue;
    }
    const wait = Math.min(250, deadline - Date.now());
    if (wait <= 0) break;
    await waitLineOrExit(server, wait);
  }
  parser.consume(server.lines);
  const done = parser.expected > startExpected && parser.results.length >= parser.expected;
  return { matched: true, timedOut: !done && Date.now() >= deadline, exited: isExited() };
}

async function runOnServer(prepared: PreparedRun, opts: GameTestOptions, t0: number): Promise<GameTestRunResult> {
  const tags = opts.tags?.length ? opts.tags : ["suite:all"];
  const mode = opts.mode ?? "automation";
  const timeoutMs = opts.timeoutMs ?? GAMETEST_TIMEOUT_MS;
  const { instance, indexed } = prepared;
  const resultsPath = resultsFile(instance.dir);
  if (mode === "automation") {
    const config: Record<string, unknown> = {
      automation_gametest_tags: tags,
      automation_repeat_count: opts.repeatCount ?? 1,
      automation_repeat_failures_only: false,
      automation_testbuild_id: 1,
    };
    if (opts.timeoutTicks) config.timeout_ticks = opts.timeoutTicks;
    await writeFile(join(instance.dir, TEST_CONFIG), JSON.stringify(config, null, 2));
  }
  opts.log?.(`BDS ${instance.install.version}: running GameTests [${tags.join(", ")}] (${mode}) in ${instance.dir}`);
  const server = new BdsServer(instance.dir);
  let started = false;
  let timedOut = false;
  const consoleMissingTags: string[] = [];
  const deadline = Date.now() + timeoutMs;
  try {
    await server.started(Math.max(1000, deadline - Date.now()));
    started = true;
    if (mode === "automation") {
      // BDS exits on completion. The results file exists from the start (empty `results`, empty `endTime`);
      // completion is `logs/TestCompletion` or a filled `endTime`, in case a build keeps running afterwards.
      while (server.state !== "exited" && Date.now() < deadline && !(await automationFinished(instance.dir))) {
        const wait = Math.min(250, deadline - Date.now());
        if (wait <= 0) break;
        const ac = new AbortController();
        try {
          await Promise.race([server.exited, sleep(wait, undefined, { signal: ac.signal }).catch(() => undefined)]);
        } finally {
          ac.abort();
        }
      }
      timedOut = Date.now() >= deadline;
    } else {
      const parser = new ConsoleResultParser();
      parser.consume(server.lines);
      for (const tag of tags) {
        if (server.state === "exited" || Date.now() >= deadline) {
          if (Date.now() >= deadline) timedOut = true;
          break;
        }
        const r = await runCommandTag(server, tag, parser, deadline);
        if (!r.matched && !r.timedOut && !r.exited) consoleMissingTags.push(tag);
        if (r.timedOut) {
          timedOut = true;
          break;
        }
        if (r.exited) break;
      }
    }
  } catch {
    timedOut = server.state !== "exited";
  }
  await server.stop(timedOut ? 2000 : undefined);
  let fileJson: unknown;
  if (await exists(resultsPath)) {
    try {
      fileJson = JSON.parse(await readFile(resultsPath, "utf8"));
    } catch {
      // Half-written or malformed JSON; fall back to console parsing below.
    }
  }
  const summary = chooseSummary(fileJson, server.text(), timedOut, consoleMissingTags);
  const finished = await finishRun(prepared, server);
  const startFailed = !started || (summary.total === 0 && !timedOut && server.exitCode !== null && server.exitCode !== 0);
  const diagnostics = [
    ...prepared.project.skipped,
    ...finished.diagnostics.filter((d) => !/\bonTest(?:Passed|Failed):/.test(d.message)),
    ...testDiagnostics(summary, indexed),
  ];
  if (startFailed) {
    diagnostics.push({
      severity: "error",
      code: "bds.start-failed",
      message: `${finished.label} ${!started ? `did not start (${timedOut ? "timeout" : "exited"})` : `exited with code ${server.exitCode} before running any GameTest`}; console tail:\n${server.tail()}`,
      source: "bds",
    });
  } else if (summary.total === 0 && summary.missingTags.length === 0) {
    diagnostics.push({
      severity: "error",
      code: "gametest.no-tests",
      message: `no GameTest ran for tags [${tags.join(", ")}]${server.state === "exited" && !timedOut ? "" : " (server did not finish)"}`,
      source: "gametest",
    });
  }
  diagnostics.sort(compareDiagnostics);
  const exitCode = startFailed || summary.failed > 0 || summary.runTimedOut || summary.total === 0 || summary.missingTags.length > 0 || timedOut ? ExitCode.findings : ExitCode.ok;
  return { ...summary, mode, serverVersion: finished.serverVersion, durationMs: Date.now() - t0, diagnostics, rawLogPath: finished.rawLogPath, exitCode };
}

/**
 * `GameTest 1/2 passed, 1 failed (BDS 1.26.63.1, automation, …extra)`: the summary both front ends print.
 * Undefined when no server ran (rgl has not built the Regolith project).
 */
export function describeGameTest(r: GameTestRunResult, extra: readonly string[] = []): string | undefined {
  if (!r.serverVersion) return undefined;
  return `GameTest ${r.passed}/${r.total} passed, ${r.failed} failed (${[`BDS ${r.serverVersion}`, r.mode, ...extra].join(", ")})`;
}
