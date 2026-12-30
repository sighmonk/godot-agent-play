import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { AgentPlayBridge } from "./bridge.js";
import { MAX_REPLAY_TICKS, MAX_RUN_UNTIL_TICKS, REPLAY_NAME_PATTERN } from "./protocol.js";
import { validateManifest } from "./server.js";

const MANIFEST_TIMEOUT_MS = 30000;
const REPLAY_COMMAND_TIMEOUT_MS = 30000;
const RUN_UNTIL_TIMEOUT_MARGIN_MS = 20000;
const REPLAY_VERIFY_TIMEOUT_MARGIN_MS = 20000;
const MIN_REPLAY_VERIFY_TIMEOUT_MS = 30000;
const MAX_REPLAY_VERIFY_TIMEOUT_MS = 240000;
const REPLAY_VERIFY_TICKS_PER_SECOND = 60;

export class TestRunnerError extends Error {}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function normalizeScenario(entry, index) {
  if (!isPlainObject(entry)) {
    throw new TestRunnerError(`Agent play manifest scenario ${index} must be a JSON object.`);
  }
  const id = typeof entry.id === "string" ? entry.id : "";
  if (id === "") {
    throw new TestRunnerError(`Agent play manifest scenario ${index} has no id.`);
  }
  if (!REPLAY_NAME_PATTERN.test(id)) {
    throw new TestRunnerError(
      `Scenario id '${id}' cannot be used as a replay file name; use letters, digits, ` +
        "'.', '_' or '-' (at most 64 characters, starting with a letter or digit).",
    );
  }
  if (!Number.isSafeInteger(entry.seed) || entry.seed < 0) {
    throw new TestRunnerError(`Scenario '${id}' seed must be a non-negative integer.`);
  }
  if (typeof entry.policy !== "string" || entry.policy.trim() === "") {
    throw new TestRunnerError(`Scenario '${id}' policy must be a non-empty string.`);
  }
  if (typeof entry.condition !== "string" || entry.condition.trim() === "") {
    throw new TestRunnerError(`Scenario '${id}' condition must be a non-empty string.`);
  }
  const hasTimeoutMs = entry.timeoutMs !== undefined && entry.timeoutMs !== null;
  const hasMaxTicks = entry.maxTicks !== undefined && entry.maxTicks !== null;
  if (!hasTimeoutMs && !hasMaxTicks) {
    throw new TestRunnerError(`Scenario '${id}' timeoutMs must be between 100 and 60000.`);
  }
  if (hasTimeoutMs && (!Number.isInteger(entry.timeoutMs) || entry.timeoutMs < 100 || entry.timeoutMs > 60000)) {
    throw new TestRunnerError(`Scenario '${id}' timeoutMs must be between 100 and 60000.`);
  }
  if (
    hasMaxTicks &&
    (!Number.isInteger(entry.maxTicks) || entry.maxTicks < 1 || entry.maxTicks > MAX_RUN_UNTIL_TICKS)
  ) {
    throw new TestRunnerError(`Scenario '${id}' maxTicks must be between 1 and ${MAX_RUN_UNTIL_TICKS}.`);
  }
  let options = null;
  if (entry.options !== undefined && entry.options !== null) {
    if (!isPlainObject(entry.options)) {
      throw new TestRunnerError(`Scenario '${id}' options must be a JSON object.`);
    }
    options = entry.options;
  }
  return {
    id,
    description: typeof entry.description === "string" ? entry.description : "",
    seed: entry.seed,
    policy: entry.policy,
    condition: entry.condition,
    timeoutMs: hasTimeoutMs ? entry.timeoutMs : null,
    maxTicks: hasMaxTicks ? entry.maxTicks : null,
    options,
  };
}

export function selectScenarios(manifest, selection = "all") {
  if (!isPlainObject(manifest) || !Array.isArray(manifest.scenarios)) {
    throw new TestRunnerError("Agent play manifest has no scenarios array.");
  }
  if (selection === undefined || selection === null || selection === "all") {
    if (manifest.scenarios.length === 0) {
      throw new TestRunnerError("The adapter manifest declares no scenarios.");
    }
    return manifest.scenarios.map((entry, index) => normalizeScenario(entry, index));
  }
  const ids = Array.isArray(selection) ? selection : [];
  if (ids.length === 0) {
    throw new TestRunnerError("Select at least one scenario, or use --scenarios all.");
  }
  const byId = new Map();
  for (let index = 0; index < manifest.scenarios.length; index++) {
    const entry = manifest.scenarios[index];
    if (!isPlainObject(entry) || typeof entry.id !== "string" || entry.id === "") {
      throw new TestRunnerError(`Agent play manifest scenario ${index} has no id.`);
    }
    if (byId.has(entry.id)) {
      throw new TestRunnerError(`Agent play manifest declares duplicate scenario id '${entry.id}'.`);
    }
    byId.set(entry.id, { entry, index });
  }
  const selected = [];
  const seen = new Set();
  for (const id of ids) {
    if (typeof id !== "string" || id === "") {
      throw new TestRunnerError("Scenario ids must be non-empty strings.");
    }
    if (seen.has(id)) {
      throw new TestRunnerError(`Scenario '${id}' is selected more than once.`);
    }
    const match = byId.get(id);
    if (!match) {
      const available = byId.size > 0 ? [...byId.keys()].join(", ") : "none";
      throw new TestRunnerError(`Unknown scenario '${id}'. Available scenarios: ${available}.`);
    }
    seen.add(id);
    selected.push(normalizeScenario(match.entry, match.index));
  }
  return selected;
}

function resolveInsideDirectory(baseDir, fileName) {
  const base = resolve(baseDir);
  const target = resolve(base, fileName);
  if (!target.startsWith(base + sep)) {
    throw new TestRunnerError("Replay path escapes its directory.");
  }
  return target;
}

function normalizeGoldenText(text) {
  if (typeof text !== "string") {
    return "";
  }
  if (text.endsWith("\r\n")) {
    return text.slice(0, -2);
  }
  if (text.endsWith("\n")) {
    return text.slice(0, -1);
  }
  return text;
}

function comparableReplayContent(text) {
  try {
    const root = JSON.parse(text);
    if (!isPlainObject(root)) {
      return null;
    }
    // metadata.godotVersion is informational and may differ between engine builds.
    if (
      isPlainObject(root.metadata) &&
      Object.prototype.hasOwnProperty.call(root.metadata, "godotVersion")
    ) {
      const { godotVersion: _godotVersion, ...metadata } = root.metadata;
      return JSON.stringify({ ...root, metadata });
    }
    return JSON.stringify(root);
  } catch {
    return null;
  }
}

function replaysEquivalent(expectedText, actualText) {
  const expected = comparableReplayContent(expectedText);
  const actual = comparableReplayContent(actualText);
  if (expected !== null && actual !== null) {
    return expected === actual;
  }
  return normalizeGoldenText(expectedText) === normalizeGoldenText(actualText);
}

function parseReplayForDiff(text) {
  try {
    const root = JSON.parse(text);
    if (!isPlainObject(root) || !Array.isArray(root.inputs) || !Array.isArray(root.observations)) {
      return null;
    }
    return {
      seed: root.seed,
      ticks: root.ticks,
      inputs: root.inputs.map((entry) => JSON.stringify(entry)),
      observations: root.observations.map((entry) => JSON.stringify(entry)),
    };
  } catch {
    return null;
  }
}

export function diffReplayTexts(expectedText, actualText) {
  if (expectedText === actualText) {
    return null;
  }
  const expected = parseReplayForDiff(expectedText);
  const actual = parseReplayForDiff(actualText);
  if (!expected || !actual) {
    return null;
  }
  const observationCount = Math.max(expected.observations.length, actual.observations.length);
  for (let i = 0; i < observationCount; i++) {
    const expectedObservation = expected.observations[i] ?? "";
    const actualObservation = actual.observations[i] ?? "";
    if (expectedObservation !== actualObservation) {
      return { tick: i, expected: expectedObservation, actual: actualObservation };
    }
  }
  const inputCount = Math.max(expected.inputs.length, actual.inputs.length);
  for (let i = 0; i < inputCount; i++) {
    const expectedInput = expected.inputs[i] ?? "";
    const actualInput = actual.inputs[i] ?? "";
    if (expectedInput !== actualInput) {
      return { tick: i + 1, expected: expectedInput, actual: actualInput };
    }
  }
  if (expected.seed !== actual.seed) {
    return {
      tick: 0,
      expected: JSON.stringify(expected.seed ?? null),
      actual: JSON.stringify(actual.seed ?? null),
    };
  }
  if (expected.ticks !== actual.ticks) {
    return {
      tick: 0,
      expected: JSON.stringify(expected.ticks ?? null),
      actual: JSON.stringify(actual.ticks ?? null),
    };
  }
  return null;
}

function replayVerifyTimeoutMs(replayText) {
  let ticks = 0;
  try {
    const parsed = JSON.parse(replayText);
    if (isPlainObject(parsed) && Number.isInteger(parsed.ticks) && parsed.ticks >= 0) {
      ticks = parsed.ticks;
    }
  } catch {
    ticks = 0;
  }
  const safeTicks = Math.min(ticks, MAX_REPLAY_TICKS);
  return Math.min(
    MAX_REPLAY_VERIFY_TIMEOUT_MS,
    Math.max(
      MIN_REPLAY_VERIFY_TIMEOUT_MS,
      Math.ceil((safeTicks / REPLAY_VERIFY_TICKS_PER_SECOND) * 1000) +
        REPLAY_VERIFY_TIMEOUT_MARGIN_MS,
    ),
  );
}

function writeFileWithDirectories(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

async function closeBridge(bridge) {
  try {
    if (bridge && typeof bridge.close === "function") {
      await bridge.close();
    }
  } catch {
    // Best effort cleanup, matching MCP server shutdown.
  }
}

async function runScenarioOnce(bridge, scenario) {
  await bridge.request("reset", { seed: scenario.seed }, MANIFEST_TIMEOUT_MS);
  const runParams = {
    condition: scenario.condition,
    policy: scenario.policy,
  };
  if (scenario.timeoutMs !== null && scenario.timeoutMs !== undefined) {
    runParams.timeoutMs = scenario.timeoutMs;
  }
  if (scenario.maxTicks !== null && scenario.maxTicks !== undefined) {
    runParams.maxTicks = scenario.maxTicks;
  }
  if (scenario.options !== null) {
    runParams.options = scenario.options;
  }
  const timeoutBudgetMs = Math.max(
    scenario.timeoutMs ?? 0,
    scenario.maxTicks ? Math.ceil((scenario.maxTicks / 60) * 1000) : 0,
  );
  const runResponse = await bridge.request(
    "run_until",
    runParams,
    timeoutBudgetMs + RUN_UNTIL_TIMEOUT_MARGIN_MS,
  );
  const outcome =
    typeof runResponse.outcome === "string" && runResponse.outcome !== ""
      ? runResponse.outcome
      : "unknown";
  const reached = runResponse.reached === true && outcome === "condition";
  const ticks = Number.isInteger(runResponse.ticksRun)
    ? runResponse.ticksRun
    : Number.isInteger(runResponse.tick)
      ? runResponse.tick
      : 0;
  let replayText = null;
  let replayError = null;
  try {
    const replayResponse = await bridge.request("replay", {}, REPLAY_COMMAND_TIMEOUT_MS);
    if (typeof replayResponse.replay === "string" && replayResponse.replay.trim() !== "") {
      replayText = replayResponse.replay;
    } else {
      replayError = "Agent play bridge returned no replay data.";
    }
  } catch (error) {
    replayError = errorMessage(error);
  }
  return { reached, outcome, ticks, replayText, replayError };
}

function describeUnreached(scenario, run) {
  if (run.outcome === "timeout") {
    return (
      `Condition not reached within ${scenario.timeoutMs} ms ` +
      `(outcome timeout, ${run.ticks} ticks): ${scenario.condition}`
    );
  }
  if (run.outcome === "maxTicks") {
    return (
      `Condition not reached within ${scenario.maxTicks} ticks ` +
      `(outcome maxTicks, ${run.ticks} ticks): ${scenario.condition}`
    );
  }
  return (
    `Condition not reached (outcome ${run.outcome}, ${run.ticks} ticks): ${scenario.condition}`
  );
}

async function runScenario(bridge, scenario, options, now) {
  const startedAt = now();
  const replaysDir = resolve(options.replaysDir);
  const goldenDir = resolve(options.goldenDir);
  const replayPath = resolveInsideDirectory(replaysDir, `${scenario.id}.json`);
  const goldenPath = resolveInsideDirectory(goldenDir, `${scenario.id}.json`);
  const result = {
    id: scenario.id,
    description: scenario.description,
    policy: scenario.policy,
    seed: scenario.seed,
    status: "failed",
    reached: false,
    outcome: null,
    ticks: 0,
    runs: 0,
    stable: true,
    replayPath: null,
    goldenPath,
    golden: "skipped",
    matches: null,
    updated: false,
    firstDifference: null,
    elapsedMs: 0,
    error: null,
  };
  const finish = () => {
    result.elapsedMs = Math.max(0, Math.round(now() - startedAt));
    const goldenOk = result.golden === "match" || result.golden === "updated";
    result.status =
      result.error === null &&
      result.reached &&
      result.stable &&
      goldenOk &&
      result.matches === true
        ? "passed"
        : "failed";
    return result;
  };

  let firstRun;
  try {
    firstRun = await runScenarioOnce(bridge, scenario);
  } catch (error) {
    result.error = `Could not run scenario '${scenario.id}': ${errorMessage(error)}`;
    return finish();
  }
  result.runs = 1;
  result.reached = firstRun.reached;
  result.outcome = firstRun.outcome;
  result.ticks = firstRun.ticks;
  if (firstRun.replayText !== null) {
    try {
      writeFileWithDirectories(replayPath, firstRun.replayText);
      result.replayPath = replayPath;
    } catch (error) {
      result.error = `Could not save replay to ${replayPath}: ${errorMessage(error)}`;
      return finish();
    }
  }
  if (!firstRun.reached) {
    result.error = describeUnreached(scenario, firstRun);
    return finish();
  }
  if (firstRun.replayText === null) {
    result.error =
      firstRun.replayError ??
      `Could not capture the replay for scenario '${scenario.id}'.`;
    return finish();
  }

  for (let runIndex = 2; runIndex <= options.repeat; runIndex++) {
    let repeatRun;
    try {
      repeatRun = await runScenarioOnce(bridge, scenario);
    } catch (error) {
      result.runs = runIndex;
      result.stable = false;
      result.error = `Repeat ${runIndex} of scenario '${scenario.id}' failed: ${errorMessage(error)}`;
      return finish();
    }
    result.runs = runIndex;
    if (!repeatRun.reached) {
      result.reached = false;
      result.outcome = repeatRun.outcome;
      result.ticks = repeatRun.ticks;
      result.stable = false;
      result.error = `Repeat ${runIndex}: ${describeUnreached(scenario, repeatRun)}`;
      return finish();
    }
    if (repeatRun.replayText === null) {
      result.stable = false;
      result.error = `Repeat ${runIndex} could not capture the replay: ${repeatRun.replayError}`;
      return finish();
    }
    if (repeatRun.replayText !== firstRun.replayText) {
      const diff = diffReplayTexts(firstRun.replayText, repeatRun.replayText);
      result.stable = false;
      result.firstDifference = diff;
      result.error = diff
        ? `Replay is not deterministic: run ${runIndex} differs from run 1 at tick ${diff.tick}.`
        : `Replay is not deterministic: run ${runIndex} differs from run 1.`;
      return finish();
    }
  }

  if (options.updateGolden) {
    try {
      writeFileWithDirectories(goldenPath, firstRun.replayText);
      result.golden = "updated";
      result.matches = true;
      result.updated = true;
    } catch (error) {
      result.golden = "skipped";
      result.error = `Could not update golden replay ${goldenPath}: ${errorMessage(error)}`;
    }
    return finish();
  }

  if (!existsSync(goldenPath) || !statSync(goldenPath).isFile()) {
    result.golden = "missing";
    result.matches = false;
    result.error = `Golden replay not found: ${goldenPath}. Run with --update-golden to create it.`;
    return finish();
  }
  let goldenText;
  try {
    goldenText = readFileSync(goldenPath, "utf8");
  } catch (error) {
    result.golden = "invalid";
    result.matches = false;
    result.error = `Could not read golden replay ${goldenPath}: ${errorMessage(error)}`;
    return finish();
  }
  let verification;
  try {
    verification = await bridge.request(
      "replay_verify",
      { replay: goldenText },
      replayVerifyTimeoutMs(goldenText),
    );
  } catch (error) {
    result.golden = "invalid";
    result.matches = false;
    result.error = `Golden replay verification failed: ${errorMessage(error)}`;
    return finish();
  }
  if (verification.matches !== true) {
    result.golden = "mismatch";
    result.matches = false;
    result.firstDifference = verification.firstDifference ?? null;
    result.error =
      result.firstDifference && Number.isInteger(result.firstDifference.tick)
        ? `Golden replay mismatch at tick ${result.firstDifference.tick}.`
        : "Golden replay mismatch.";
    return finish();
  }
  if (replaysEquivalent(goldenText, firstRun.replayText)) {
    result.golden = "match";
    result.matches = true;
    return finish();
  }
  result.golden = "mismatch";
  result.matches = false;
  result.firstDifference = diffReplayTexts(goldenText, firstRun.replayText);
  result.error =
    result.firstDifference && Number.isInteger(result.firstDifference.tick)
      ? `Golden replay mismatch: current replay differs from golden at tick ${result.firstDifference.tick}.`
      : "Golden replay mismatch: current replay differs from golden.";
  return finish();
}

function buildReport(results, options, elapsedMs) {
  const passed = results.filter((result) => result.status === "passed").length;
  const failed = results.length - passed;
  return {
    command: "test",
    ok: failed === 0,
    total: results.length,
    passed,
    failed,
    elapsedMs: Math.max(0, elapsedMs),
    goldenDir: resolve(options.goldenDir),
    replaysDir: resolve(options.replaysDir),
    updateGolden: Boolean(options.updateGolden),
    repeat: options.repeat,
    results,
  };
}

export async function runScenarios(inputOptions) {
  const now = inputOptions.now ?? (() => performance.now());
  const startedAt = now();
  const projectDir = resolve(inputOptions.projectDir);
  const options = {
    ...inputOptions,
    projectDir,
    replaysDir: resolve(
      inputOptions.replaysDir ?? resolve(projectDir, ".agent-play", "replays"),
    ),
    goldenDir: resolve(
      inputOptions.goldenDir ?? resolve(projectDir, ".agent-play", "golden"),
    ),
    repeat:
      Number.isInteger(inputOptions.repeat) && inputOptions.repeat >= 1
        ? inputOptions.repeat
        : 1,
    now,
  };
  const bridge =
    options.bridge ??
    new AgentPlayBridge({
      projectDir: options.projectDir,
      godotPath: options.godotPath,
      adapterPath: options.adapterPath,
      runtimePath: options.runtimePath,
      bridgeScene: options.bridgeScene,
      godotArgs: options.godotArgs ?? [],
      verbose: Boolean(options.verbose),
    });
  try {
    let response;
    try {
      response = await bridge.request("manifest", {}, MANIFEST_TIMEOUT_MS);
    } catch (error) {
      throw new TestRunnerError(`Could not load the adapter manifest: ${errorMessage(error)}`);
    }
    let manifest;
    try {
      manifest = validateManifest(response.manifest);
    } catch (error) {
      throw new TestRunnerError(errorMessage(error));
    }
    const scenarios = selectScenarios(manifest, options.scenarios ?? "all");
    const results = [];
    for (const scenario of scenarios) {
      results.push(await runScenario(bridge, scenario, options, now));
    }
    return buildReport(results, options, Math.round(now() - startedAt));
  } finally {
    await closeBridge(bridge);
  }
}

function xmlEscape(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function secondsText(ms) {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0;
  return (safe / 1000).toFixed(3);
}

function singleLine(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function resultFailureMessage(result) {
  if (result.error) {
    return singleLine(result.error);
  }
  if (
    result.golden === "mismatch" &&
    result.firstDifference &&
    Number.isInteger(result.firstDifference.tick)
  ) {
    return `Golden replay mismatch at tick ${result.firstDifference.tick}`;
  }
  return `Scenario '${result.id}' failed.`;
}

function resultFailureBody(result) {
  const lines = [
    `status=${result.status}`,
    `reached=${result.reached ? "true" : "false"} outcome=${result.outcome ?? "error"} ticks=${result.ticks}`,
  ];
  if (result.replayPath) {
    lines.push(`replay=${result.replayPath}`);
  }
  if (result.goldenPath) {
    lines.push(`golden=${result.goldenPath} (${result.golden})`);
  }
  if (result.firstDifference) {
    lines.push(`firstDifference.tick=${result.firstDifference.tick}`);
    lines.push(`expected=${result.firstDifference.expected}`);
    lines.push(`actual=${result.firstDifference.actual}`);
  }
  if (result.error) {
    lines.push(`error=${result.error}`);
  }
  return lines.join("\n");
}

export function formatJUnitReport(report) {
  const hasFatal = report.results.length === 0 && Boolean(report.error);
  const total = hasFatal ? 1 : (report.total ?? report.results.length);
  const failures = hasFatal
    ? 1
    : (report.failed ?? report.results.filter((result) => result.status !== "passed").length);
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuite name="godot-agent-play" tests="${total}" failures="${failures}" errors="0" skipped="0" time="${secondsText(report.elapsedMs)}">`,
  ];
  if (hasFatal) {
    lines.push('  <testcase classname="godot-agent-play" name="test" time="0.000">');
    lines.push(
      `    <failure message="${xmlEscape(singleLine(report.error))}">${xmlEscape(report.error)}</failure>`,
    );
    lines.push("  </testcase>");
  } else {
    for (const result of report.results) {
      const time = secondsText(result.elapsedMs);
      const escapedId = xmlEscape(result.id);
      if (result.status === "passed") {
        lines.push(
          `  <testcase classname="godot-agent-play" name="${escapedId}" time="${time}"/>`,
        );
      } else {
        lines.push(
          `  <testcase classname="godot-agent-play" name="${escapedId}" time="${time}">`,
        );
        const message = xmlEscape(resultFailureMessage(result));
        const body = xmlEscape(resultFailureBody(result));
        lines.push(`    <failure message="${message}">${body}</failure>`);
        lines.push("  </testcase>");
      }
    }
  }
  lines.push("</testsuite>");
  return `${lines.join("\n")}\n`;
}

export function formatJsonReport(report) {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export function formatHumanReport(report) {
  const lines = [];
  for (const result of report.results) {
    const passed = result.status === "passed";
    const parts = [];
    if (result.outcome === null) {
      parts.push("scenario error");
    } else if (result.reached) {
      parts.push(`condition reached in ${result.ticks} ticks`);
    } else {
      parts.push(`condition not reached (outcome ${result.outcome}, ${result.ticks} ticks)`);
    }
    let goldenText = `golden ${result.golden}`;
    if (
      result.golden === "mismatch" &&
      result.firstDifference &&
      Number.isInteger(result.firstDifference.tick)
    ) {
      goldenText += ` at tick ${result.firstDifference.tick}`;
    }
    parts.push(goldenText);
    if (result.runs > 1 || result.stable === false) {
      parts.push(`${result.runs} ${result.runs === 1 ? "run" : "runs"}${result.stable ? "" : ", unstable"}`);
    }
    lines.push(`${passed ? "PASS" : "FAIL"} ${result.id}: ${parts.join(", ")} (${result.elapsedMs} ms)`);
    if (!passed) {
      if (result.replayPath) {
        lines.push(`  replay: ${result.replayPath}`);
      }
      if (result.goldenPath) {
        lines.push(`  golden: ${result.goldenPath}`);
      }
      if (result.firstDifference && typeof result.firstDifference.expected === "string") {
        lines.push(`  expected: ${result.firstDifference.expected}`);
        lines.push(`  actual:   ${result.firstDifference.actual}`);
      }
      if (result.error) {
        lines.push(`  error: ${result.error}`);
      }
    }
  }
  lines.push(
    `Summary: ${report.passed} passed, ${report.failed} failed (${report.total} total, ${report.elapsedMs} ms)`,
  );
  if (report.error) {
    lines.push(`Error: ${report.error}`);
  }
  return `${lines.join("\n")}\n`;
}

function writeJUnitFile(path, report) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, formatJUnitReport(report), "utf8");
}

export async function runTestCommand(parsed, deps = {}) {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const now = deps.now ?? (() => performance.now());
  const startedAt = now();
  let report;
  let exitCode;
  try {
    report = await runScenarios({ ...parsed, bridge: deps.bridge, now });
    exitCode = report.ok ? 0 : 1;
  } catch (error) {
    const message = errorMessage(error);
    stderr.write(`${message}\n`);
    const fatalReport = {
      command: "test",
      ok: false,
      total: 0,
      passed: 0,
      failed: 0,
      elapsedMs: Math.max(0, Math.round(now() - startedAt)),
      goldenDir: parsed.goldenDir,
      replaysDir: parsed.replaysDir,
      updateGolden: Boolean(parsed.updateGolden),
      repeat: parsed.repeat ?? 1,
      results: [],
      error: message,
    };
    if (parsed.junitPath) {
      try {
        writeJUnitFile(parsed.junitPath, fatalReport);
      } catch (writeError) {
        stderr.write(
          `Could not write JUnit report ${parsed.junitPath}: ${errorMessage(writeError)}\n`,
        );
      }
    }
    if (parsed.json) {
      stdout.write(formatJsonReport(fatalReport));
    }
    return 1;
  }
  if (parsed.junitPath) {
    try {
      writeJUnitFile(parsed.junitPath, report);
    } catch (error) {
      stderr.write(`Could not write JUnit report ${parsed.junitPath}: ${errorMessage(error)}\n`);
      exitCode = 1;
    }
  }
  if (parsed.json) {
    stdout.write(formatJsonReport(report));
  } else {
    stdout.write(formatHumanReport(report));
  }
  return exitCode;
}
