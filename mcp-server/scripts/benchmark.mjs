#!/usr/bin/env node
// Repeatable performance benchmark for godot-agent-play: measures bridge request latency, step
// batch throughput, run_until policy throughput, replay build/verify throughput at the default
// 7200-tick workload and Node.js memory/GC pressure against the fixture adapter. Node built-ins
// only.
import { performance } from "node:perf_hooks";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AgentPlayBridge, parseFixedFps } from "../src/bridge.js";
import { resolveGodotPath } from "../src/cli.js";
import { MAX_REPLAY_TICKS, MAX_STEP_TICKS } from "../src/protocol.js";

export const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const DEFAULT_SEED = 24301;
const DEFAULT_RUN_UNTIL_TICKS = 1800;
const RUN_UNTIL_TIMEOUT_MS = 60000;
const DEFAULT_OBSERVE_ITERATIONS = 100;
const DEFAULT_MANIFEST_ITERATIONS = 50;
const MAX_RUN_UNTIL_TICKS = 3600;
const DEFAULT_REPLAY_TICKS = 7200;

export const SMOKE_THRESHOLDS = {
  stepArrayTps: 50,
  stepRepeatedTps: 50,
  runUntilTps: 20,
  replayTps: 10,
  replayVerifyTps: 10,
  observeMeanMs: 100,
};

export class BenchmarkError extends Error {}

export function usage() {
  return [
    "godot-agent-play benchmark",
    "",
    "Usage:",
    "  node mcp-server/scripts/benchmark.mjs [options]",
    "",
    "Options:",
    "  --project <dir>              Godot project directory (default: repository root)",
    "  --adapter <res://...>        Adapter script (default: res://Fixture/FixtureAdapter.gd)",
    "  --runtime <res://...>        Optional project addon launcher with --adapter",
    "  --godot <path>               Godot 4 executable (default: GODOT_BIN/GODOT_PATH/GODOT then godot)",
    "  --godot-arg <arg>            Extra Godot argument placed before the launcher (repeatable)",
    "  --seed <n>                   Run seed (default: 24301)",
    "  --realtime                   Keep real-time 60 Hz physics pacing instead of adding --fixed-fps 60",
    "  --step-ticks <n>             Ticks per step batch, 1..1200 (default: 1200)",
    "  --step-batches <n>           Step batches per throughput phase, 1..20 (default: 2)",
    "  --run-until-ticks <n>        Ticks for the run_until policy phase, 1..3600 (default: 1800)",
    `  --replay-ticks <n>           Ticks for replay/replay_verify, 1..${MAX_REPLAY_TICKS} (default: ${DEFAULT_REPLAY_TICKS})`,
    "  --observe-iterations <n>     Bridge observe requests for latency, 1..1000 (default: 100)",
    "  --manifest-iterations <n>    Cached manifest requests for latency, 0..1000 (default: 50)",
    "  --smoke                      Enforce generous throughput/latency thresholds (for CI)",
    "  --json                       Print the benchmark report as JSON",
    "  --help                       Show this help",
    "",
    "By default the benchmark runs in fast mode (adds --fixed-fps 60) so ticks/second measure CPU",
    "and allocation cost instead of wall-clock waiting. --realtime switches to real-time pacing; use",
    "smaller tick counts with it on slow machines.",
    "",
  ].join("\n");
}

function parsePositiveInteger(value, option, maximum) {
  if (!/^\d+$/.test(value)) {
    throw new BenchmarkError(`Option ${option} must be an integer between 1 and ${maximum}.`);
  }
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > maximum) {
    throw new BenchmarkError(`Option ${option} must be an integer between 1 and ${maximum}.`);
  }
  return number;
}

function parseNonNegativeInteger(value, option, maximum) {
  if (!/^\d+$/.test(value)) {
    throw new BenchmarkError(`Option ${option} must be an integer between 0 and ${maximum}.`);
  }
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > maximum) {
    throw new BenchmarkError(`Option ${option} must be an integer between 0 and ${maximum}.`);
  }
  return number;
}

function readOptionValue(argv, index, arg) {
  const equals = arg.indexOf("=");
  if (equals >= 0) {
    const value = arg.slice(equals + 1);
    if (value === "") {
      throw new BenchmarkError(`Option ${arg.slice(0, equals)} requires a value.`);
    }
    return { value, nextIndex: index };
  }
  const value = argv[index + 1];
  if (value === undefined) {
    throw new BenchmarkError(`Option ${arg} requires a value.`);
  }
  return { value, nextIndex: index + 1 };
}

export function parseBenchmarkArgs(argv, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const result = {
    command: "benchmark",
    projectDir: PACKAGE_ROOT,
    adapterPath: "res://Fixture/FixtureAdapter.gd",
    runtimePath: "",
    godotPath: "",
    godotArgs: [],
    seed: DEFAULT_SEED,
    realtime: false,
    stepTicks: MAX_STEP_TICKS,
    stepBatches: 2,
    runUntilTicks: DEFAULT_RUN_UNTIL_TICKS,
    replayTicks: DEFAULT_REPLAY_TICKS,
    observeIterations: DEFAULT_OBSERVE_ITERATIONS,
    manifestIterations: DEFAULT_MANIFEST_ITERATIONS,
    smoke: false,
    json: false,
  };
  let projectDirSet = false;
  let adapterPathSet = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      return { command: "help" };
    }
    if (arg === "--realtime") {
      result.realtime = true;
      continue;
    }
    if (arg === "--smoke") {
      result.smoke = true;
      continue;
    }
    if (arg === "--json") {
      result.json = true;
      continue;
    }
    if (arg.startsWith("-")) {
      const name = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
      if (
        ![
          "--project",
          "--adapter",
          "--runtime",
          "--godot",
          "--godot-arg",
          "--seed",
          "--step-ticks",
          "--step-batches",
          "--run-until-ticks",
          "--replay-ticks",
          "--observe-iterations",
          "--manifest-iterations",
        ].includes(name)
      ) {
        throw new BenchmarkError(`Unknown benchmark option: ${arg}`);
      }
      const read = readOptionValue(argv, index, arg);
      index = read.nextIndex;
      if (name === "--project") {
        result.projectDir = resolve(cwd, read.value);
        projectDirSet = true;
      } else if (name === "--adapter") {
        result.adapterPath = read.value.trim();
        adapterPathSet = true;
      } else if (name === "--runtime") {
        result.runtimePath = read.value.trim();
      } else if (name === "--godot") {
        result.godotPath = read.value;
      } else if (name === "--godot-arg") {
        if (read.value.length === 0) {
          throw new BenchmarkError("Option --godot-arg requires a value.");
        }
        result.godotArgs.push(read.value);
      } else if (name === "--seed") {
        if (!/^\d+$/.test(read.value) || !Number.isSafeInteger(Number(read.value))) {
          throw new BenchmarkError("Option --seed must be a non-negative safe integer.");
        }
        result.seed = Number(read.value);
      } else if (name === "--step-ticks") {
        result.stepTicks = parsePositiveInteger(read.value, name, MAX_STEP_TICKS);
      } else if (name === "--step-batches") {
        result.stepBatches = parsePositiveInteger(read.value, name, 20);
      } else if (name === "--run-until-ticks") {
        result.runUntilTicks = parsePositiveInteger(read.value, name, MAX_RUN_UNTIL_TICKS);
      } else if (name === "--replay-ticks") {
        result.replayTicks = parsePositiveInteger(read.value, name, MAX_REPLAY_TICKS);
      } else if (name === "--observe-iterations") {
        result.observeIterations = parsePositiveInteger(read.value, name, 1000);
      } else if (name === "--manifest-iterations") {
        result.manifestIterations = parseNonNegativeInteger(read.value, name, 1000);
      } else {
        throw new BenchmarkError(`Unknown benchmark option: ${arg}`);
      }
    } else {
      throw new BenchmarkError(`Unexpected benchmark argument: ${arg}`);
    }
  }
  if (!projectDirSet && options.projectDir) {
    result.projectDir = resolve(cwd, options.projectDir);
  }
  if (!adapterPathSet && options.adapterPath) {
    result.adapterPath = options.adapterPath.trim();
  }
  if (!result.adapterPath.startsWith("res://")) {
    throw new BenchmarkError("--adapter must be a res:// path.");
  }
  if (result.runtimePath && !result.runtimePath.startsWith("res://")) {
    throw new BenchmarkError("--runtime must be a res:// path.");
  }
  if (!result.godotPath) {
    result.godotPath = resolveGodotPath(options);
  }
  return result;
}

function ticksPerSecond(ticks, totalMs) {
  return totalMs > 0 ? (ticks * 1000) / totalMs : 0;
}

function percentile(values, fraction) {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
  return sorted[index];
}

function round(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function roundMs(value) {
  return round(value, 3);
}

function roundRate(value) {
  return round(value, 1);
}

function buildBenchmarkActions(count) {
  const actions = [];
  for (let index = 0; index < count; index++) {
    actions.push({
      moveX: (((index * 7) % 21) - 10) * 0.1,
      moveZ: (((index * 3) % 13) - 6) * 0.1,
      attack: index % 5 === 0,
      pause: false,
    });
  }
  return actions;
}

function replayVerifyTimeoutMs(ticks) {
  const safeTicks = Number.isInteger(ticks) && ticks > 0 ? Math.min(ticks, MAX_REPLAY_TICKS) : 0;
  return Math.min(240000, Math.max(30000, Math.ceil((safeTicks / 60) * 1000) + 20000));
}

async function measureRequest(bridge, command, params, timeoutMs) {
  const startedAt = performance.now();
  const response = await bridge.request(command, params, timeoutMs);
  return { response, wallMs: Math.max(0, performance.now() - startedAt) };
}

export async function runBenchmark(inputOptions) {
  const options = {
    ...inputOptions,
    projectDir: resolve(inputOptions.projectDir ?? PACKAGE_ROOT),
  };
  const godotArgs = Array.isArray(options.godotArgs) ? options.godotArgs.slice() : [];
  if (!options.realtime && parseFixedFps(godotArgs) === null) {
    godotArgs.push("--fixed-fps", "60");
  }
  const mode = options.realtime ? "realtime" : "fast";
  const bridge = new AgentPlayBridge({
    projectDir: options.projectDir,
    godotPath: options.godotPath,
    adapterPath: options.adapterPath,
    runtimePath: options.runtimePath ?? "",
    godotArgs,
    verbose: Boolean(options.verbose),
  });
  const memoryBefore = process.memoryUsage();
  const cpuBefore = process.cpuUsage();
  try {
    const startup = await measureRequest(bridge, "manifest", {}, 45000);
    if (!startup.response.manifest || typeof startup.response.manifest !== "object") {
      throw new BenchmarkError("The bridge returned no manifest.");
    }

    const manifestLatencies = [];
    for (let index = 0; index < options.manifestIterations; index++) {
      const measured = await measureRequest(bridge, "manifest", {}, 30000);
      manifestLatencies.push(measured.wallMs);
    }

    await bridge.request("reset", { seed: options.seed }, 30000);
    const observeLatencies = [];
    for (let index = 0; index < options.observeIterations; index++) {
      const measured = await measureRequest(bridge, "observe", {}, 30000);
      observeLatencies.push(measured.wallMs);
    }

    const stepActions = buildBenchmarkActions(options.stepTicks);
    await bridge.request("reset", { seed: options.seed }, 30000);
    let stepArrayMs = 0;
    let stepArrayTicks = 0;
    for (let batch = 0; batch < options.stepBatches; batch++) {
      const measured = await measureRequest(
        bridge,
        "step",
        { actions: stepActions },
        Math.max(20000, Math.ceil((options.stepTicks / 60) * 1000) + 15000),
      );
      if (measured.response.ticks !== options.stepTicks) {
        throw new BenchmarkError("The step batch returned an unexpected tick count.");
      }
      stepArrayMs += measured.wallMs;
      stepArrayTicks += measured.response.ticks;
    }

    await bridge.request("reset", { seed: options.seed }, 30000);
    const repeatedAction = { moveX: 0, moveZ: 1, attack: true, pause: false };
    let stepRepeatedMs = 0;
    let stepRepeatedTicks = 0;
    for (let batch = 0; batch < options.stepBatches; batch++) {
      const measured = await measureRequest(
        bridge,
        "step",
        { actions: repeatedAction, ticks: options.stepTicks },
        Math.max(20000, Math.ceil((options.stepTicks / 60) * 1000) + 15000),
      );
      if (measured.response.ticks !== options.stepTicks) {
        throw new BenchmarkError("The repeated step batch returned an unexpected tick count.");
      }
      stepRepeatedMs += measured.wallMs;
      stepRepeatedTicks += measured.response.ticks;
    }

    await bridge.request("reset", { seed: options.seed }, 30000);
    const runUntilStartedAt = performance.now();
    const runUntil = await bridge.request(
      "run_until",
      {
        condition: `tick >= ${options.runUntilTicks}`,
        policy: "chase_attack",
        timeoutMs: RUN_UNTIL_TIMEOUT_MS,
      },
      RUN_UNTIL_TIMEOUT_MS + 20000,
    );
    const runUntilWallMs = Math.max(0, performance.now() - runUntilStartedAt);
    if (runUntil.reached !== true || runUntil.outcome !== "condition") {
      throw new BenchmarkError(
        `run_until benchmark did not reach its condition (outcome=${runUntil.outcome ?? "unknown"}).`,
      );
    }
    const runUntilTicks = Number.isInteger(runUntil.ticksRun) ? runUntil.ticksRun : 0;

    await bridge.request("reset", { seed: options.seed }, 30000);
    const replaySetupStartedAt = performance.now();
    let generatedTicks = 0;
    while (generatedTicks < options.replayTicks) {
      const batchTicks = Math.min(MAX_STEP_TICKS, options.replayTicks - generatedTicks);
      await bridge.request(
        "step",
        { actions: repeatedAction, ticks: batchTicks },
        Math.max(20000, Math.ceil((batchTicks / 60) * 1000) + 15000),
      );
      generatedTicks += batchTicks;
    }
    const replaySetupMs = Math.max(0, performance.now() - replaySetupStartedAt);

    const replayMeasured = await measureRequest(bridge, "replay", {}, 120000);
    const replayText = replayMeasured.response.replay;
    if (typeof replayText !== "string" || replayText === "") {
      throw new BenchmarkError("The replay command returned no replay text.");
    }
    const replayBytes = Buffer.byteLength(replayText, "utf8");
    const replayTicks = Number.isInteger(replayMeasured.response.ticks)
      ? replayMeasured.response.ticks
      : 0;

    const verifyMeasured = await measureRequest(
      bridge,
      "replay_verify",
      { replay: replayText },
      replayVerifyTimeoutMs(replayTicks),
    );
    if (verifyMeasured.response.matches !== true) {
      throw new BenchmarkError("replay_verify did not reproduce the saved replay.");
    }

    const cpuAfter = process.cpuUsage(cpuBefore);
    const memoryAfter = process.memoryUsage();
    const gcAvailable = typeof global.gc === "function";
    let heapUsedAfterGc = null;
    if (gcAvailable) {
      global.gc();
      heapUsedAfterGc = process.memoryUsage().heapUsed;
    }

    const manifestMeanMs =
      manifestLatencies.length > 0
        ? manifestLatencies.reduce((total, value) => total + value, 0) / manifestLatencies.length
        : 0;
    const observeMeanMs =
      observeLatencies.reduce((total, value) => total + value, 0) / observeLatencies.length;

    const report = {
      command: "benchmark",
      ok: true,
      mode,
      godotArgs,
      projectDir: options.projectDir,
      adapterPath: options.adapterPath,
      seed: options.seed,
      smoke: Boolean(options.smoke),
      startupMs: roundMs(startup.wallMs),
      manifest: {
        iterations: manifestLatencies.length,
        totalMs: roundMs(manifestLatencies.reduce((total, value) => total + value, 0)),
        meanMs: roundMs(manifestMeanMs),
        p95Ms: roundMs(percentile(manifestLatencies, 0.95)),
      },
      observe: {
        iterations: observeLatencies.length,
        meanMs: roundMs(observeMeanMs),
        p50Ms: roundMs(percentile(observeLatencies, 0.5)),
        p95Ms: roundMs(percentile(observeLatencies, 0.95)),
      },
      stepArray: {
        batches: options.stepBatches,
        batchTicks: options.stepTicks,
        ticks: stepArrayTicks,
        totalMs: roundMs(stepArrayMs),
        ticksPerSecond: roundRate(ticksPerSecond(stepArrayTicks, stepArrayMs)),
      },
      stepRepeated: {
        batches: options.stepBatches,
        batchTicks: options.stepTicks,
        ticks: stepRepeatedTicks,
        totalMs: roundMs(stepRepeatedMs),
        ticksPerSecond: roundRate(ticksPerSecond(stepRepeatedTicks, stepRepeatedMs)),
      },
      runUntil: {
        policy: "chase_attack",
        condition: `tick >= ${options.runUntilTicks}`,
        ticks: runUntilTicks,
        wallMs: roundMs(runUntilWallMs),
        bridgeElapsedMs: Number.isInteger(runUntil.elapsedMs) ? runUntil.elapsedMs : null,
        ticksPerSecond: roundRate(ticksPerSecond(runUntilTicks, runUntilWallMs)),
        outcome: runUntil.outcome,
      },
      replay: {
        setupTicks: generatedTicks,
        setupMs: roundMs(replaySetupMs),
        ticks: replayTicks,
        wallMs: roundMs(replayMeasured.wallMs),
        ticksPerSecond: roundRate(ticksPerSecond(replayTicks, replayMeasured.wallMs)),
        bytes: replayBytes,
      },
      replayVerify: {
        ticks: verifyMeasured.response.ticks,
        observations: verifyMeasured.response.observations,
        wallMs: roundMs(verifyMeasured.wallMs),
        ticksPerSecond: roundRate(ticksPerSecond(verifyMeasured.response.ticks, verifyMeasured.wallMs)),
        matches: verifyMeasured.response.matches,
      },
      memory: {
        heapUsedBefore: memoryBefore.heapUsed,
        heapUsedAfter: memoryAfter.heapUsed,
        heapUsedDelta: memoryAfter.heapUsed - memoryBefore.heapUsed,
        heapUsedAfterGc,
        rssBefore: memoryBefore.rss,
        rssAfter: memoryAfter.rss,
        rssDelta: memoryAfter.rss - memoryBefore.rss,
        externalBefore: memoryBefore.external,
        externalAfter: memoryAfter.external,
        replayBytes,
      },
      nodeCpu: {
        userMs: roundMs(cpuAfter.user / 1000),
        systemMs: roundMs(cpuAfter.system / 1000),
      },
      thresholds: null,
    };
    if (options.smoke) {
      report.thresholds = evaluateThresholds(report, SMOKE_THRESHOLDS);
      report.ok = report.thresholds.ok;
    }
    return report;
  } finally {
    await bridge.close().catch(() => {});
  }
}

export function evaluateThresholds(report, thresholds = SMOKE_THRESHOLDS) {
  const checks = [
    {
      name: "stepArrayTps",
      actual: report.stepArray.ticksPerSecond,
      minimum: thresholds.stepArrayTps,
    },
    {
      name: "stepRepeatedTps",
      actual: report.stepRepeated.ticksPerSecond,
      minimum: thresholds.stepRepeatedTps,
    },
    {
      name: "runUntilTps",
      actual: report.runUntil.ticksPerSecond,
      minimum: thresholds.runUntilTps,
    },
    {
      name: "replayTps",
      actual: report.replay.ticksPerSecond,
      minimum: thresholds.replayTps,
    },
    {
      name: "replayVerifyTps",
      actual: report.replayVerify.ticksPerSecond,
      minimum: thresholds.replayVerifyTps,
    },
  ].map((check) => ({ ...check, ok: check.actual >= check.minimum }));
  checks.push({
    name: "observeMeanMs",
    actual: report.observe.meanMs,
    maximum: thresholds.observeMeanMs,
    ok: report.observe.meanMs <= thresholds.observeMeanMs,
  });
  return { ok: checks.every((check) => check.ok), checks };
}

function formatMegabytes(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatBenchmarkReport(report) {
  const lines = [
    "godot-agent-play benchmark",
    `mode=${report.mode} seed=${report.seed} adapter=${report.adapterPath}`,
    `startup: manifest ready in ${report.startupMs} ms`,
    `manifest: ${report.manifest.iterations} requests, mean ${report.manifest.meanMs} ms, p95 ${report.manifest.p95Ms} ms`,
    `observe: ${report.observe.iterations} requests, mean ${report.observe.meanMs} ms, p50 ${report.observe.p50Ms} ms, p95 ${report.observe.p95Ms} ms`,
    `step array: ${report.stepArray.ticks} ticks in ${report.stepArray.totalMs} ms (${report.stepArray.ticksPerSecond} ticks/s)`,
    `step repeated: ${report.stepRepeated.ticks} ticks in ${report.stepRepeated.totalMs} ms (${report.stepRepeated.ticksPerSecond} ticks/s)`,
    `run_until ${report.runUntil.policy}: ${report.runUntil.ticks} ticks in ${report.runUntil.wallMs} ms (${report.runUntil.ticksPerSecond} ticks/s, outcome=${report.runUntil.outcome})`,
    `replay: ${report.replay.ticks} ticks in ${report.replay.wallMs} ms (${report.replay.ticksPerSecond} ticks/s, ${report.replay.bytes} bytes)`,
    `replay_verify: ${report.replayVerify.ticks} ticks in ${report.replayVerify.wallMs} ms (${report.replayVerify.ticksPerSecond} ticks/s, matches=${report.replayVerify.matches})`,
    `memory: heapUsed ${formatMegabytes(report.memory.heapUsedBefore)} -> ${formatMegabytes(report.memory.heapUsedAfter)} ` +
      `(delta ${formatMegabytes(report.memory.heapUsedDelta)}), rss ${formatMegabytes(report.memory.rssBefore)} -> ` +
      `${formatMegabytes(report.memory.rssAfter)} (delta ${formatMegabytes(report.memory.rssDelta)}), replay ${report.replay.bytes} bytes`,
    `node cpu: user ${report.nodeCpu.userMs} ms, system ${report.nodeCpu.systemMs} ms`,
  ];
  if (report.thresholds) {
    for (const check of report.thresholds.checks) {
      const comparison =
        check.maximum !== undefined
          ? `<= ${check.maximum}`
          : `>= ${check.minimum}`;
      lines.push(
        `${check.ok ? "PASS" : "FAIL"} threshold ${check.name}: ${check.actual} (${comparison})`,
      );
    }
    lines.push(report.thresholds.ok ? "PASS benchmark smoke thresholds" : "FAIL benchmark smoke thresholds");
  }
  return `${lines.join("\n")}\n`;
}

async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseBenchmarkArgs(argv);
  } catch (error) {
    if (error instanceof BenchmarkError) {
      process.stderr.write(`${error.message}\n\n${usage()}`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
  if (options.command === "help") {
    process.stdout.write(usage());
    return;
  }
  try {
    const report = await runBenchmark(options);
    if (options.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(formatBenchmarkReport(report));
    }
    if (!report.ok) {
      process.exitCode = 1;
    }
  } catch (error) {
    if (error instanceof BenchmarkError) {
      process.stderr.write(`benchmark error: ${error.message}\n`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath && pathToFileURL(invokedPath).href === import.meta.url) {
  main();
}
