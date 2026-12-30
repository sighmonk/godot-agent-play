import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { ADDON_MANIFEST_FILE, inspectInstalledAddon } from "../src/addon.js";
import { PACKAGE_ROOT, resolveGodotPath } from "../src/cli.js";
import { buildClientConfig, CLI_PATH, CLIENT_NAMES, SERVER_KEY } from "../src/clients.js";
import { PROTOCOL_VERSION, SERVER_NAME, SERVER_VERSION } from "../src/protocol.js";
import { smokeTestAssetStore } from "../scripts/release.mjs";

const BIN_PATH = fileURLToPath(new URL("../bin/godot-agent-play.js", import.meta.url));

function writeDoctorProject(projectDir, name = "DoctorIntegration") {
  writeFileSync(
    join(projectDir, "project.godot"),
    ["config_version=5", "", "[application]", "", `config/name="${name}"`, ""].join("\n"),
  );
}

const tempDirs = [];

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runCliCommand(commandArgs, options = {}) {
  const binPath = fileURLToPath(new URL("../bin/godot-agent-play.js", import.meta.url));
  return spawnSync(process.execPath, [binPath, ...commandArgs], {
    cwd: PACKAGE_ROOT,
    encoding: "utf8",
    windowsHide: true,
    timeout: 180000,
    ...options,
  });
}

function comparableReplayText(text) {
  const document = JSON.parse(text);
  assert.equal(document.schemaVersion, 2);
  assert.ok(
    document.metadata &&
      typeof document.metadata.godotVersion === "string" &&
      document.metadata.godotVersion.length > 0,
  );
  delete document.metadata.godotVersion;
  return JSON.stringify(document);
}

function startMcpClient(args) {
  const binPath = fileURLToPath(new URL("../bin/godot-agent-play.js", import.meta.url));
  return startMcpProcess(process.execPath, [binPath, ...args], PACKAGE_ROOT);
}

function startMcpProcess(command, commandArgs, cwd) {
  const child = spawn(command, commandArgs, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let buffer = "";
  let stderr = "";
  let nextId = 1;
  const pending = new Map();
  const exitPromise = new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      for (const entry of pending.values()) {
        entry.reject(new Error(`MCP server exited (code=${code}, signal=${signal}): ${stderr.trim()}`));
      }
      pending.clear();
      resolve({ code, signal });
    });
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    while (true) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        break;
      }
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) {
        continue;
      }
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id !== undefined && pending.has(message.id)) {
        const entry = pending.get(message.id);
        pending.delete(message.id);
        if (message.error) {
          entry.reject(new Error(`JSON-RPC error ${message.error.code}: ${message.error.message}`));
        } else {
          entry.resolve(message.result);
        }
      }
    }
  });

  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (error) => {
        if (error) {
          pending.delete(id);
          reject(error);
        }
      });
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async function close() {
    child.stdin.end();
    const timer = setTimeout(() => {
      child.kill();
    }, 5000);
    timer.unref?.();
    await exitPromise;
    clearTimeout(timer);
  }

  return { child, request, notify, close, stderr: () => stderr };
}

function startBridgeProcess(command, commandArgs, cwd, options = {}) {
  const child = spawn(command, commandArgs, {
    cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let buffer = "";
  let stderr = "";
  let exited = null;
  const messages = [];
  const logLines = [];
  const protocolErrors = [];
  const waiters = [];
  const exitPromise = new Promise((resolve) => {
    child.once("close", (code, signal) => {
      exited = { code, signal };
      for (const waiter of waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(
          new Error(`Bridge exited (code=${code}, signal=${signal}) before response: ${stderr.trim()}`),
        );
      }
      resolve(exited);
    });
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    while (true) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) {
        break;
      }
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) {
        continue;
      }
      if (!line.startsWith("@agent-play ")) {
        logLines.push(line);
        continue;
      }
      let message;
      try {
        message = JSON.parse(line.slice("@agent-play ".length));
      } catch (error) {
        protocolErrors.push({ line, error: String(error) });
        continue;
      }
      messages.push(message);
      const messageIndex = messages.length - 1;
      for (const waiter of [...waiters]) {
        if (messageIndex >= waiter.fromIndex && waiter.predicate(message)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          clearTimeout(waiter.timer);
          waiter.resolve(message);
        }
      }
    }
  });

  function waitFor(predicate, timeoutMs = 30000, fromIndex = 0) {
    for (let index = fromIndex; index < messages.length; index += 1) {
      if (predicate(messages[index])) {
        return Promise.resolve(messages[index]);
      }
    }
    if (exited) {
      return Promise.reject(
        new Error(`Bridge exited (code=${exited.code}, signal=${exited.signal}): ${stderr.trim()}`),
      );
    }
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve, reject, timer: null, fromIndex };
      waiter.timer = setTimeout(() => {
        waiters.splice(waiters.indexOf(waiter), 1);
        reject(new Error(`Timed out waiting for bridge message. stderr: ${stderr.trim()}`));
      }, timeoutMs);
      waiter.timer.unref?.();
      waiters.push(waiter);
    });
  }

  function writeRaw(text) {
    child.stdin.write(text);
  }

  function sendRawLine(line) {
    writeRaw(`${line}\n`);
  }

  function send(message) {
    sendRawLine(JSON.stringify(message));
  }

  async function close() {
    child.stdin.end();
    const timer = setTimeout(() => {
      child.kill();
    }, 5000);
    timer.unref?.();
    const result = await exitPromise;
    clearTimeout(timer);
    return result;
  }

  return {
    send,
    sendRawLine,
    writeRaw,
    waitFor,
    close,
    messageCount: () => messages.length,
    messages: () => messages,
    logLines: () => logLines,
    protocolErrors: () => protocolErrors,
    stderr: () => stderr,
  };
}

async function callTool(client, name, args = {}) {
  return await client.request("tools/call", { name, arguments: args });
}

async function okTool(client, name, args = {}) {
  const result = await callTool(client, name, args);
  assert.equal(result.isError, undefined, `Unexpected tool error for ${name}: ${JSON.stringify(result)}`);
  assert.ok(result.structuredContent && typeof result.structuredContent === "object");
  return result.structuredContent;
}

async function toolError(client, name, args = {}) {
  const result = await callTool(client, name, args);
  assert.equal(result.isError, true, `Expected error for ${name} ${JSON.stringify(args)}`);
  return result.content[0].text;
}

test("MCP server drives the fixture adapter through the full tool workflow", { timeout: 180000 }, async () => {
  const replaysDir = tempDir("gap-replays-");
  const godotPath = resolveGodotPath();
  const client = startMcpClient([
    "--project",
    PACKAGE_ROOT,
    "--godot",
    godotPath,
    "--adapter",
    "res://Fixture/FixtureAdapter.gd",
    "--replays-dir",
    replaysDir,
  ]);
  try {
    const init = await client.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "godot-agent-play-test", version: "0.1.0" },
    });
    assert.equal(init.protocolVersion, "2025-06-18");
    assert.equal(init.serverInfo.name, SERVER_NAME);
    assert.equal(init.serverInfo.version, SERVER_VERSION);
    assert.equal(
      init.capabilities.experimental["godot-agent-play"].version,
      SERVER_VERSION,
    );
    assert.ok(init.capabilities.experimental["godot-agent-play"].features.includes("choices"));
    client.notify("notifications/initialized");
    assert.deepEqual(await client.request("ping"), {});

    const beforeReset = await toolError(client, "observe");
    assert.match(beforeReset, /No active run; call reset first\./);

    const listed = await client.request("tools/list");
    assert.deepEqual(
      listed.tools.map((tool) => tool.name),
      ["reset", "observe", "step", "run_until", "list_scenarios", "save_replay", "load_replay"],
    );
    const stepTool = listed.tools.find((tool) => tool.name === "step");
    assert.equal(stepTool.inputSchema.properties.actions.oneOf.length, 2);
    const runUntilTool = listed.tools.find((tool) => tool.name === "run_until");
    assert.deepEqual(runUntilTool.inputSchema.properties.policy.enum, ["chase_attack", "idle"]);
    assert.match(runUntilTool.description, /state \(text: Run state: Running, Paused or Draft\.\)/);
    assert.match(runUntilTool.description, /time \(number: Simulated seconds elapsed while running\.\)/);

    const scenarioResult = await okTool(client, "list_scenarios");
    assert.deepEqual(
      scenarioResult.scenarios.map((scenario) => scenario.id),
      ["idle-2s", "first-kill", "first-draft"],
    );
    assert.equal(scenarioResult.scenarios[0].seed, 24301);
    assert.equal(scenarioResult.scenarios[0].policy, "idle");
    assert.equal(scenarioResult.scenarios[1].policy, "chase_attack");
    assert.deepEqual(scenarioResult.scenarios[1].options, { stopDistance: 0.5 });
    assert.equal(scenarioResult.scenarios[2].maxTicks, 600);
    assert.deepEqual(scenarioResult.scenarios[2].options, { stopDistance: 0.5, draftChoice: "rapid" });

    const reset = await okTool(client, "reset", { seed: 24301 });
    assert.equal(reset.seed, 24301);
    assert.equal(reset.tick, 0);
    assert.equal(reset.observation.schemaVersion, 2);
    assert.equal(reset.observation.seed, 24301);
    assert.equal(reset.observation.tick, 0);
    assert.equal(reset.observation.state, "Running");
    assert.equal(reset.observation.timeSeconds, 0);
    assert.deepEqual(reset.observation.player, { x: 0, z: 0 });
    assert.deepEqual(reset.observation.enemy, { x: -0.25, z: 3, health: 30 });
    assert.equal(reset.observation.kills, 0);

    const observe = await okTool(client, "observe");
    assert.equal(observe.seed, 24301);
    assert.equal(observe.tick, 0);
    assert.deepEqual(observe.observation, reset.observation);

    const step = await okTool(client, "step", {
      actions: { moveZ: 1, attack: false },
      ticks: 2,
      trace: true,
    });
    assert.equal(step.seed, 24301);
    assert.equal(step.tick, 2);
    assert.equal(step.ticks, 2);
    assert.equal(step.observation.tick, 2);
    assert.equal(step.observation.player.z, 0.16);
    assert.ok(Array.isArray(step.observations));
    assert.equal(step.observations.length, 2);
    assert.equal(step.observations[0].tick, 1);
    assert.deepEqual(step.observations[1], step.observation);

    const arrayStep = await okTool(client, "step", {
      actions: [{ moveZ: 1, attack: false }, { moveX: 1, moveZ: 0, attack: false }],
    });
    assert.equal(arrayStep.tick, 4);
    assert.equal(arrayStep.ticks, 2);
    assert.equal(arrayStep.observation.player.z, 0.24);
    assert.equal(arrayStep.observation.player.x, 0.08);
    assert.equal(arrayStep.observations, undefined);

    const mismatchError = await toolError(client, "step", {
      actions: [{ moveZ: 1 }, { moveZ: 1 }],
      ticks: 1,
    });
    assert.match(mismatchError, /'ticks' must be omitted or equal the number of actions/);
    const invalidActionError = await toolError(client, "step", { actions: { bogus: 1 } });
    assert.match(invalidActionError, /Unknown action field 'bogus'/);
    const unknownArgumentError = await toolError(client, "step", { actions: { moveZ: 1 }, extra: true });
    assert.match(unknownArgumentError, /Unknown argument 'extra' for tool 'step'/);

    const pausedReset = await okTool(client, "reset", { seed: 7 });
    assert.equal(pausedReset.tick, 0);
    const pauseStep = await okTool(client, "step", { actions: { pause: true } });
    assert.equal(pauseStep.observation.state, "Paused");
    assert.equal(pauseStep.observation.timeSeconds, 0);
    assert.equal(pauseStep.observation.tick, 1);
    const resumeStep = await okTool(client, "step", { actions: { pause: true } });
    assert.equal(resumeStep.observation.state, "Running");
    assert.equal(resumeStep.observation.tick, 2);
    assert.equal(resumeStep.observation.timeSeconds, 0.016667);

    const idleScenario = scenarioResult.scenarios[0];
    await okTool(client, "reset", { seed: idleScenario.seed });
    const idleRun = await okTool(client, "run_until", {
      condition: idleScenario.condition,
      policy: idleScenario.policy,
      timeoutMs: idleScenario.timeoutMs,
    });
    assert.equal(idleRun.reached, true);
    assert.equal(idleRun.outcome, "condition");
    assert.equal(idleRun.policy, "idle");
    assert.equal(idleRun.ticksRun, 120);
    assert.equal(idleRun.tick, 120);
    assert.equal(idleRun.observation.timeSeconds, 2);
    assert.equal(idleRun.observation.kills, 0);

    await okTool(client, "reset", { seed: 24301 });
    const killRun = await okTool(client, "run_until", {
      condition: 'kills >= 1 or state != "Running"',
      options: { stopDistance: 0.5 },
      timeoutMs: 5000,
      trace: true,
    });
    assert.equal(killRun.reached, true);
    assert.equal(killRun.outcome, "condition");
    assert.equal(killRun.policy, "chase_attack");
    assert.ok(killRun.ticksRun > 0 && killRun.ticksRun < 120);
    assert.equal(killRun.tick, killRun.ticksRun);
    assert.ok(killRun.observation.kills >= 1);
    assert.equal(killRun.observation.timeSeconds, Math.round((killRun.ticksRun / 60) * 1e6) / 1e6);
    assert.equal(killRun.observation.state, "Draft");
    assert.deepEqual(
      killRun.observation.choices.map((choice) => choice.id),
      ["power", "rapid"],
    );
    assert.deepEqual(killRun.observation.choices[0], { id: "power", label: "Power" });
    assert.ok(Array.isArray(killRun.observations));
    assert.equal(killRun.observations.length, killRun.ticksRun);
    assert.deepEqual(killRun.observations.at(-1), killRun.observation);

    const draftWait = await okTool(client, "step", { actions: { moveZ: 1 } });
    assert.equal(draftWait.tick, killRun.tick + 1);
    assert.equal(draftWait.observation.state, "Draft");
    assert.equal(draftWait.observation.choices.length, 2);
    assert.equal(draftWait.observation.timeSeconds, killRun.observation.timeSeconds);
    const draftPick = await okTool(client, "step", { actions: { choice: "rapid" } });
    assert.equal(draftPick.tick, draftWait.tick + 1);
    assert.equal(draftPick.observation.state, "Running");
    assert.equal(draftPick.observation.choices, undefined);
    assert.equal(draftPick.observation.kills, 1);

    await okTool(client, "reset", { seed: 24301 });
    const tickBudgetRun = await okTool(client, "run_until", {
      condition: "time >= 100",
      policy: "idle",
      maxTicks: 5,
    });
    assert.equal(tickBudgetRun.reached, false);
    assert.equal(tickBudgetRun.outcome, "maxTicks");
    assert.equal(tickBudgetRun.ticksRun, 5);
    assert.equal(tickBudgetRun.tick, 5);
    assert.ok(Number.isInteger(tickBudgetRun.elapsedMs) && tickBudgetRun.elapsedMs >= 0);
    assert.equal(tickBudgetRun.observation.timeSeconds, 0.083333);

    await okTool(client, "reset", { seed: 24301 });
    const combinedBudgetRun = await okTool(client, "run_until", {
      condition: "time >= 100",
      policy: "idle",
      timeoutMs: 5000,
      maxTicks: 3,
    });
    assert.equal(combinedBudgetRun.outcome, "maxTicks");
    assert.equal(combinedBudgetRun.ticksRun, 3);

    await okTool(client, "reset", { seed: 24301 });
    const draftRun = await okTool(client, "run_until", {
      condition: "kills >= 2",
      options: { stopDistance: 0.5, draftChoice: "rapid" },
      maxTicks: 600,
    });
    assert.equal(draftRun.reached, true);
    assert.equal(draftRun.outcome, "condition");
    assert.equal(draftRun.policy, "chase_attack");
    assert.equal(draftRun.observation.kills, 2);
    assert.equal(draftRun.observation.state, "Running");
    assert.equal(draftRun.observation.choices, undefined);
    const draftSaved = await okTool(client, "save_replay", { name: "draft-run" });
    assert.equal(draftSaved.seed, 24301);
    const draftFile = JSON.parse(readFileSync(join(replaysDir, "draft-run.json"), "utf8"));
    assert.ok(
      draftFile.observations.some(
        (entry) => Array.isArray(entry.choices) && entry.choices.length === 2,
      ),
    );
    assert.ok(draftFile.inputs.some((entry) => entry.choice === "rapid"));
    const draftLoaded = await okTool(client, "load_replay", { name: "draft-run" });
    assert.equal(draftLoaded.matches, true);
    assert.equal(draftLoaded.firstDifference, null);

    const invalidConditionError = await toolError(client, "run_until", {
      condition: "missingMetric > 1",
      timeoutMs: 1000,
    });
    assert.match(invalidConditionError, /Invalid condition: Unknown metric 'missingMetric'/);
    const unknownPolicyError = await toolError(client, "run_until", {
      condition: "kills >= 1",
      policy: "does-not-exist",
      timeoutMs: 1000,
    });
    assert.match(unknownPolicyError, /Unknown policy 'does-not-exist'/);
    const invalidOptionsError = await toolError(client, "run_until", {
      condition: "kills >= 1",
      options: [],
      timeoutMs: 1000,
    });
    assert.match(invalidOptionsError, /'options' must be a JSON object\./);
    const invalidTimeoutError = await toolError(client, "run_until", {
      condition: "kills >= 1",
      timeoutMs: 50,
    });
    assert.match(invalidTimeoutError, /'timeoutMs' must be an integer between 100 and 60000\./);

    await okTool(client, "reset", { seed: 24301 });
    const partialRun = await okTool(client, "run_until", {
      condition: "time >= 0.25",
      options: { stopDistance: 0.5 },
      timeoutMs: 5000,
    });
    assert.equal(partialRun.reached, true);
    const saved = await okTool(client, "save_replay", { name: "partial-run" });
    assert.equal(saved.seed, 24301);
    assert.equal(saved.ticks, partialRun.ticksRun);
    assert.equal(saved.observations, partialRun.ticksRun + 1);
    assert.equal(saved.schemaVersion, 2);
    const savedPath = join(replaysDir, "partial-run.json");
    assert.ok(existsSync(savedPath));
    const savedFile = JSON.parse(readFileSync(savedPath, "utf8"));
    assert.equal(savedFile.schemaVersion, 2);
    assert.deepEqual(Object.keys(savedFile), [
      "schemaVersion",
      "metadata",
      "seed",
      "ticks",
      "inputs",
      "observations",
    ]);
    assert.equal(savedFile.metadata.adapter, "fixture");
    assert.equal(savedFile.metadata.protocolVersion, PROTOCOL_VERSION);
    assert.equal(savedFile.metadata.observationSchemaVersion, 2);
    assert.match(savedFile.metadata.manifestHash, /^[0-9a-f]{64}$/);
    assert.ok(
      typeof savedFile.metadata.godotVersion === "string" && savedFile.metadata.godotVersion.length > 0,
    );
    assert.equal(savedFile.seed, 24301);
    assert.equal(savedFile.ticks, saved.ticks);
    assert.equal(savedFile.inputs.length, saved.ticks);
    assert.equal(savedFile.observations.length, saved.ticks + 1);

    const loaded = await okTool(client, "load_replay", { name: "partial-run" });
    assert.equal(loaded.matches, true);
    assert.equal(loaded.firstDifference, null);
    assert.equal(loaded.schemaVersion, 2);
    assert.deepEqual(loaded.metadata, savedFile.metadata);
    assert.equal(loaded.seed, 24301);
    assert.equal(loaded.ticks, saved.ticks);
    assert.equal(loaded.observations, saved.observations);
    assert.equal(loaded.observation.tick, saved.ticks);

    await okTool(client, "reset", { seed: 24301 });
    const killPartial = await okTool(client, "run_until", {
      condition: "kills >= 1",
      timeoutMs: 5000,
    });
    assert.equal(killPartial.reached, true);
    const savedKill = await okTool(client, "save_replay", { name: "kill-run" });
    assert.ok(savedKill.ticks >= killPartial.ticksRun);
    assert.equal(savedKill.schemaVersion, 2);
    const reloaded = await okTool(client, "load_replay", { name: "kill-run" });
    assert.equal(reloaded.matches, true);
    assert.equal(reloaded.schemaVersion, 2);
    assert.equal(reloaded.metadata.manifestHash, savedFile.metadata.manifestHash);

    const killPath = join(replaysDir, "kill-run.json");
    const tampered = JSON.parse(readFileSync(killPath, "utf8"));
    tampered.observations[0] = { tampered: true };
    writeFileSync(join(replaysDir, "tampered.json"), JSON.stringify(tampered));
    const tamperedLoad = await okTool(client, "load_replay", { name: "tampered" });
    assert.equal(tamperedLoad.matches, false);
    assert.equal(tamperedLoad.firstDifference.tick, 0);
    assert.match(tamperedLoad.firstDifference.expected, /"tampered":true/);
    assert.match(tamperedLoad.firstDifference.actual, /"seed":24301/);

    const legacyV1 = { ...savedFile, schemaVersion: 1 };
    delete legacyV1.metadata;
    writeFileSync(join(replaysDir, "legacy-v1.json"), JSON.stringify(legacyV1));
    const legacyLoad = await okTool(client, "load_replay", { name: "legacy-v1" });
    assert.equal(legacyLoad.schemaVersion, 1);
    assert.equal(legacyLoad.metadata, null);
    assert.equal(legacyLoad.matches, true);
    assert.equal(legacyLoad.firstDifference, null);
    assert.equal(legacyLoad.observation.tick, saved.ticks);

    const migrated = await okTool(client, "save_replay", { name: "migrated-v1" });
    assert.equal(migrated.schemaVersion, 2);
    assert.equal(migrated.ticks, saved.ticks);
    const migratedFile = JSON.parse(readFileSync(join(replaysDir, "migrated-v1.json"), "utf8"));
    assert.equal(migratedFile.schemaVersion, 2);
    assert.deepEqual(migratedFile.metadata, savedFile.metadata);
    const migratedLoad = await okTool(client, "load_replay", { name: "migrated-v1" });
    assert.equal(migratedLoad.matches, true);
    assert.equal(migratedLoad.schemaVersion, 2);

    const writeVariant = (name, mutate) => {
      const document = JSON.parse(readFileSync(killPath, "utf8"));
      mutate(document);
      writeFileSync(join(replaysDir, `${name}.json`), JSON.stringify(document));
    };

    await okTool(client, "reset", { seed: 7 });
    await okTool(client, "step", { actions: { moveZ: 1 }, ticks: 2 });

    writeVariant("wrong-adapter", (document) => {
      document.metadata.adapter = "other";
    });
    const wrongAdapterError = await toolError(client, "load_replay", { name: "wrong-adapter" });
    assert.match(
      wrongAdapterError,
      /Incompatible replay: Replay adapter 'other' does not match the current adapter 'fixture'\./,
    );

    writeVariant("wrong-observation-schema", (document) => {
      document.metadata.observationSchemaVersion = 99;
    });
    const wrongSchemaError = await toolError(client, "load_replay", { name: "wrong-observation-schema" });
    assert.match(
      wrongSchemaError,
      /Incompatible replay: Replay observationSchemaVersion 99 does not match the current adapter observationSchemaVersion 2\./,
    );

    writeVariant("wrong-protocol", (document) => {
      document.metadata.protocolVersion = 2;
    });
    const wrongProtocolError = await toolError(client, "load_replay", { name: "wrong-protocol" });
    assert.match(
      wrongProtocolError,
      /Incompatible replay: Replay protocolVersion 2 does not match the current protocolVersion 1\./,
    );

    writeVariant("wrong-manifest", (document) => {
      document.metadata.manifestHash = "0".repeat(64);
    });
    const wrongManifestError = await toolError(client, "load_replay", { name: "wrong-manifest" });
    assert.match(
      wrongManifestError,
      /Incompatible replay: Replay manifestHash '0{64}' does not match the current adapter manifest '[0-9a-f]{64}'; the adapter manifest changed since the replay was saved\./,
    );
    const preservedRun = await okTool(client, "observe");
    assert.equal(preservedRun.seed, 7);
    assert.equal(preservedRun.tick, 2);

    writeVariant("unknown-metadata", (document) => {
      document.metadata.extra = true;
    });
    const unknownMetadataError = await toolError(client, "load_replay", { name: "unknown-metadata" });
    assert.match(unknownMetadataError, /Invalid replay: Replay metadata has unknown field 'extra'\./);

    writeVariant("missing-metadata", (document) => {
      delete document.metadata;
    });
    const missingMetadataError = await toolError(client, "load_replay", { name: "missing-metadata" });
    assert.match(
      missingMetadataError,
      /Invalid replay: Replay schemaVersion 2 requires a 'metadata' object\./,
    );

    writeVariant("unknown-field", (document) => {
      document.extra = true;
    });
    const unknownFieldError = await toolError(client, "load_replay", { name: "unknown-field" });
    assert.match(unknownFieldError, /Invalid replay: Replay has unknown field 'extra'\./);

    writeVariant("other-godot-version", (document) => {
      document.metadata.godotVersion = "4.3.stable";
    });
    const otherGodotLoad = await okTool(client, "load_replay", { name: "other-godot-version" });
    assert.equal(otherGodotLoad.matches, true);
    assert.equal(otherGodotLoad.schemaVersion, 2);
    assert.equal(otherGodotLoad.metadata.godotVersion, "4.3.stable");

    const invalidNameError = await toolError(client, "save_replay", { name: "../escape" });
    assert.match(invalidNameError, /'name' must match/);
    const missingReplayError = await toolError(client, "load_replay", { name: "does-not-exist" });
    assert.match(missingReplayError, /Replay not found:/);
    const unknownToolError = await toolError(client, "does_not_exist");
    assert.match(unknownToolError, /Unknown tool: does_not_exist/);

    const stdErr = client.stderr();
    assert.equal(stdErr, "");
  } finally {
    await client.close();
  }
});

test("replay-diff CLI compares saved replays and loads the adapter observation schema", { timeout: 180000 }, async () => {
  const replaysDir = tempDir("gap-replay-diff-");
  const godotPath = resolveGodotPath();
  const client = startMcpClient([
    "--project",
    PACKAGE_ROOT,
    "--godot",
    godotPath,
    "--adapter",
    "res://Fixture/FixtureAdapter.gd",
    "--replays-dir",
    replaysDir,
  ]);
  try {
    await client.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "godot-agent-play-diff-test", version: "0.1.0" },
    });
    client.notify("notifications/initialized");
    await okTool(client, "reset", { seed: 24301 });
    const run = await okTool(client, "run_until", {
      condition: "time >= 0.25",
      options: { stopDistance: 0.5 },
      timeoutMs: 5000,
    });
    assert.equal(run.reached, true);
    const saved = await okTool(client, "save_replay", { name: "diff-base" });
    assert.equal(saved.ticks, run.ticksRun);
    assert.equal(client.stderr(), "");
  } finally {
    await client.close();
  }

  const basePath = join(replaysDir, "diff-base.json");
  const changed = JSON.parse(readFileSync(basePath, "utf8"));
  changed.inputs[2].moveZ = 0;
  changed.observations[3].state = "Paused";
  changed.observations[3].player.x = 0.123;
  delete changed.observations[3].enemy.health;
  changed.observations[3].extraField = true;
  changed.observations[5].kills = 99;
  const changedPath = join(replaysDir, "diff-changed.json");
  writeFileSync(changedPath, JSON.stringify(changed));

  const binPath = fileURLToPath(new URL("../bin/godot-agent-play.js", import.meta.url));
  const runDiff = (args) =>
    spawnSync(process.execPath, [binPath, "replay-diff", ...args], {
      cwd: PACKAGE_ROOT,
      encoding: "utf8",
      windowsHide: true,
      timeout: 60000,
    });

  const identical = runDiff([basePath, basePath]);
  assert.equal(identical.status, 0, identical.stderr);
  assert.match(identical.stdout, /^metadata: identical$/m);
  assert.match(identical.stdout, /^result: identical$/m);

  const withoutSchema = runDiff([basePath, changedPath]);
  assert.equal(withoutSchema.status, 1, withoutSchema.stderr);
  assert.match(withoutSchema.stdout, /^inputs: 1 of \d+ ticks differ$/m);
  assert.match(withoutSchema.stdout, /\/inputs\/2\/moveZ:/);
  assert.match(withoutSchema.stdout, /^  ~ \/observations\/3\/state: "Running" -> "Paused"$/m);
  assert.doesNotMatch(withoutSchema.stdout, /\/observations\/5/);

  const withAdapterSchema = runDiff([
    basePath,
    changedPath,
    "--project",
    PACKAGE_ROOT,
    "--adapter",
    "res://Fixture/FixtureAdapter.gd",
    "--godot",
    godotPath,
  ]);
  assert.equal(withAdapterSchema.status, 1, withAdapterSchema.stderr);
  assert.match(withAdapterSchema.stdout, /^result: different$/m);
  assert.match(
    withAdapterSchema.stdout,
    /^  ~ \/observations\/3\/state: "Running" -> "Paused" \(string\)$/m,
  );
  assert.match(
    withAdapterSchema.stdout,
    /^  ~ \/observations\/3\/player\/x: -?[0-9.]+ -> 0\.123 \(number\)$/m,
  );
  assert.match(
    withAdapterSchema.stdout,
    /^  - \/observations\/3\/enemy\/health: [0-9]+ \(integer, required\)$/m,
  );
  assert.match(
    withAdapterSchema.stdout,
    /^  \+ \/observations\/3\/extraField: true \(not in observation schema\)$/m,
  );
  assert.doesNotMatch(withAdapterSchema.stdout, /\/observations\/5/);
});

function parseCodexToml(text) {
  const lines = text.split("\n");
  assert.equal(lines[0], "[mcp_servers.godot-agent-play]");
  const commandMatch = /^command = (".*")$/.exec(lines[1]);
  assert.ok(commandMatch, `Unexpected Codex command line: ${lines[1]}`);
  assert.equal(lines[2], "args = [");
  const closing = lines.lastIndexOf("]");
  assert.equal(lines[closing + 1], "");
  const args = lines.slice(3, closing).map((line) => {
    const value = line.endsWith(",") ? line.slice(0, -1) : line;
    return JSON.parse(value.trim());
  });
  return { command: JSON.parse(commandMatch[1]), args };
}

function parseClientConfig(client, text) {
  if (client === "codex") {
    return parseCodexToml(text);
  }
  const parsed = JSON.parse(text);
  const key = client === "vscode" ? "servers" : "mcpServers";
  return parsed[key][SERVER_KEY];
}

test("documented MCP client configs start the server and list seven tools", { timeout: 180000 }, async () => {
  const toolNames = [
    "reset",
    "observe",
    "step",
    "run_until",
    "list_scenarios",
    "save_replay",
    "load_replay",
  ];
  const adapterPath = "res://Fixture/FixtureAdapter.gd";
  const expectedArgs = [CLI_PATH, "--project", PACKAGE_ROOT, "--adapter", adapterPath];
  const configs = new Map();
  for (const client of CLIENT_NAMES) {
    const config = buildClientConfig({
      client,
      projectDir: PACKAGE_ROOT,
      adapterPath,
      nodePath: process.execPath,
    });
    const server = parseClientConfig(client, config.text);
    assert.equal(server.command, process.execPath);
    assert.deepEqual(server.args, expectedArgs);
    configs.set(client, server);
  }

  for (const client of ["copilot", "codex"]) {
    const server = configs.get(client);
    const mcpClient = startMcpProcess(server.command, server.args, tempDir("gap-config-cwd-"));
    try {
      await mcpClient.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "godot-agent-play-config-test", version: "0.1.0" },
      });
      mcpClient.notify("notifications/initialized");
      const listed = await mcpClient.request("tools/list");
      assert.deepEqual(
        listed.tools.map((tool) => tool.name),
        toolNames,
      );
      assert.equal(mcpClient.stderr(), "");
    } finally {
      await mcpClient.close();
    }
  }
});

test("generated GDScript adapter runs with the bundled no-addon runtime", { timeout: 240000 }, async () => {
  const projectDir = tempDir("gap-scaffold-smoke-");
  const adapterName = "SmokeAdapter";
  writeFileSync(
    join(projectDir, "project.godot"),
    [
      "config_version=5",
      "",
      "[application]",
      "",
      'config/name="ScaffoldSmoke"',
      "",
    ].join("\n"),
  );

  const binPath = fileURLToPath(new URL("../bin/godot-agent-play.js", import.meta.url));
  const scaffold = spawnSync(
    process.execPath,
    [binPath, "init-adapter", projectDir, "--name", adapterName],
    { cwd: PACKAGE_ROOT, encoding: "utf8", windowsHide: true },
  );
  assert.equal(scaffold.status, 0, scaffold.stderr);
  assert.match(scaffold.stdout, new RegExp(`Created ${adapterName} adapter scaffold`));
  assert.match(scaffold.stdout, /--adapter res:\/\/AgentPlay\/SmokeAdapter\.gd/);
  assert.ok(existsSync(join(projectDir, "AgentPlay", `${adapterName}.gd`)));
  assert.ok(!existsSync(join(projectDir, "addons", "agent_play")), "no addon installed for the default runtime");

  const bridgeMain = join(PACKAGE_ROOT, "addons", "agent_play", "agent_play_bridge_main.gd");
  const bridge = startBridgeProcess(
    resolveGodotPath(),
    [
      "--headless",
      "--path",
      projectDir,
      "--script",
      bridgeMain,
      "--",
      `--adapter=res://AgentPlay/${adapterName}.gd`,
    ],
    projectDir,
  );
  try {
    const ready = await bridge.waitFor((message) => message.ready === true);
    assert.equal(ready.protocolVersion, PROTOCOL_VERSION);

    bridge.send({ id: 1, cmd: "manifest" });
    const manifest = await bridge.waitFor((message) => message.id === 1);
    assert.equal(manifest.ok, true);
    assert.equal(manifest.manifest.name, "my_game");
    assert.ok(manifest.manifest.metrics.some((metric) => metric.name === "time" && metric.kind === "number"));
    assert.ok(manifest.manifest.metrics.some((metric) => metric.name === "state" && metric.kind === "text"));
    assert.ok(manifest.manifest.policies.some((policy) => policy.name === "idle"));
    const scenario = manifest.manifest.scenarios.find((entry) => entry.id === "idle-2s");
    assert.ok(scenario, "generated manifest must declare the idle-2s scenario");

    bridge.send({ id: 2, cmd: "reset", seed: scenario.seed });
    const reset = await bridge.waitFor((message) => message.id === 2);
    assert.equal(reset.ok, true);
    assert.equal(reset.tick, 0);
    assert.equal(reset.observation.seed, 1);
    assert.equal(reset.observation.state, "Running");
    assert.equal(reset.observation.timeSeconds, 0);

    bridge.send({
      id: 3,
      cmd: "run_until",
      condition: scenario.condition,
      policy: scenario.policy,
      timeoutMs: scenario.timeoutMs,
    });
    const run = await bridge.waitFor((message) => message.id === 3, 60000);
    assert.equal(run.ok, true);
    assert.equal(run.reached, true);
    assert.equal(run.outcome, "condition");
    assert.equal(run.policy, "idle");
    assert.equal(run.observation.timeSeconds, 2);
    assert.equal(run.ticksRun, 120);

    bridge.send({ id: 4, cmd: "replay" });
    const replayResponse = await bridge.waitFor((message) => message.id === 4);
    assert.equal(replayResponse.ok, true);
    const replay = JSON.parse(replayResponse.replay);
    assert.equal(replayResponse.schemaVersion, 2);
    assert.equal(replay.schemaVersion, 2);
    assert.equal(replay.metadata.adapter, "my_game");
    assert.equal(replay.metadata.protocolVersion, PROTOCOL_VERSION);
    assert.equal(replay.metadata.observationSchemaVersion, 1);
    assert.match(replay.metadata.manifestHash, /^[0-9a-f]{64}$/);
    assert.ok(typeof replay.metadata.godotVersion === "string" && replay.metadata.godotVersion.length > 0);
    assert.equal(replay.seed, 1);
    assert.equal(replay.ticks, run.ticksRun);
    assert.equal(replay.inputs.length, replay.ticks);
    assert.equal(replay.observations.length, replay.ticks + 1);

    bridge.send({ id: 5, cmd: "replay_verify", replay: replayResponse.replay });
    const verify = await bridge.waitFor((message) => message.id === 5, 120000);
    assert.equal(verify.ok, true);
    assert.equal(verify.matches, true);
    assert.equal(verify.schemaVersion, 2);
    assert.deepEqual(verify.metadata, replay.metadata);
    assert.equal(verify.firstDifference, null);
    assert.equal(verify.observation.tick, replay.ticks);
    assert.equal(bridge.stderr(), "");
  } finally {
    await bridge.close();
  }
});

test("test command matches checked-in fixture goldens with JSON and JUnit reports", { timeout: 240000 }, () => {
  const replaysDir = tempDir("gap-test-replays-");
  const junitPath = join(tempDir("gap-test-junit-"), "nested", "junit.xml");
  const goldenDir = join(PACKAGE_ROOT, "Fixture", "golden");
  const result = runCliCommand([
    "test",
    "--project",
    PACKAGE_ROOT,
    "--adapter",
    "res://Fixture/FixtureAdapter.gd",
    "--golden",
    goldenDir,
    "--replays-dir",
    replaysDir,
    "--junit",
    junitPath,
    "--godot",
    resolveGodotPath(),
    "--json",
  ]);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(result.stderr, "");
  const report = JSON.parse(result.stdout);
  assert.equal(report.command, "test");
  assert.equal(report.ok, true);
  assert.equal(report.total, 3);
  assert.equal(report.passed, 3);
  assert.equal(report.failed, 0);
  assert.equal(report.updateGolden, false);
  assert.equal(report.repeat, 1);
  assert.equal(report.goldenDir, goldenDir);
  assert.equal(report.replaysDir, replaysDir);
  assert.ok(report.elapsedMs >= 0);
  assert.deepEqual(
    report.results.map((entry) => entry.id),
    ["idle-2s", "first-kill", "first-draft"],
  );
  assert.deepEqual(
    report.results.map((entry) => entry.status),
    ["passed", "passed", "passed"],
  );
  const idle = report.results[0];
  assert.equal(idle.reached, true);
  assert.equal(idle.outcome, "condition");
  assert.equal(idle.ticks, 120);
  assert.equal(idle.runs, 1);
  assert.equal(idle.stable, true);
  assert.equal(idle.golden, "match");
  assert.equal(idle.matches, true);
  assert.equal(idle.updated, false);
  assert.equal(idle.firstDifference, null);
  assert.equal(idle.error, null);
  assert.equal(idle.replayPath, join(replaysDir, "idle-2s.json"));
  assert.equal(idle.goldenPath, join(goldenDir, "idle-2s.json"));
  const kill = report.results[1];
  assert.equal(kill.reached, true);
  assert.equal(kill.outcome, "condition");
  assert.ok(kill.ticks > 0 && kill.ticks < 120);
  assert.equal(kill.golden, "match");
  assert.equal(kill.matches, true);
  assert.equal(kill.updated, false);
  assert.equal(kill.firstDifference, null);
  assert.equal(kill.error, null);
  for (const entry of report.results) {
    const replayText = readFileSync(entry.replayPath, "utf8");
    const goldenText = readFileSync(entry.goldenPath, "utf8");
    assert.ok(!replayText.endsWith("\n"));
    assert.ok(!goldenText.endsWith("\n"));
    assert.equal(comparableReplayText(goldenText), comparableReplayText(replayText));
  }
  const junit = readFileSync(junitPath, "utf8");
  assert.match(
    junit,
    /<testsuite name="godot-agent-play" tests="3" failures="0" errors="0" skipped="0" time="\d+\.\d{3}">/,
  );
  assert.match(junit, /<testcase classname="godot-agent-play" name="idle-2s" time="\d+\.\d{3}"\/>/);
  assert.match(
    junit,
    /<testcase classname="godot-agent-play" name="first-kill" time="\d+\.\d{3}"\/>/,
  );
  assert.match(
    junit,
    /<testcase classname="godot-agent-play" name="first-draft" time="\d+\.\d{3}"\/>/,
  );
  assert.ok(!junit.includes("<failure"));
});

test("test command fails on tampered and missing golden replays", { timeout: 240000 }, () => {
  const goldenDir = tempDir("gap-test-bad-golden-");
  const replaysDir = tempDir("gap-test-bad-replays-");
  const goodGolden = readFileSync(
    join(PACKAGE_ROOT, "Fixture", "golden", "idle-2s.json"),
    "utf8",
  );
  const tampered = JSON.parse(goodGolden);
  tampered.observations[1] = { ...tampered.observations[1], tampered: true };
  writeFileSync(join(goldenDir, "idle-2s.json"), JSON.stringify(tampered));
  const result = runCliCommand([
    "test",
    "--project",
    PACKAGE_ROOT,
    "--adapter",
    "res://Fixture/FixtureAdapter.gd",
    "--golden",
    goldenDir,
    "--replays-dir",
    replaysDir,
    "--godot",
    resolveGodotPath(),
    "--json",
  ]);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.equal(result.stderr, "");
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, false);
  assert.equal(report.total, 3);
  assert.equal(report.passed, 0);
  assert.equal(report.failed, 3);
  const [idle, kill, draft] = report.results;
  assert.equal(idle.id, "idle-2s");
  assert.equal(idle.status, "failed");
  assert.equal(idle.reached, true);
  assert.equal(idle.outcome, "condition");
  assert.equal(idle.golden, "mismatch");
  assert.equal(idle.matches, false);
  assert.equal(idle.updated, false);
  assert.equal(idle.firstDifference.tick, 1);
  assert.match(idle.firstDifference.expected, /"tampered":true/);
  assert.match(idle.firstDifference.actual, /"timeSeconds"/);
  assert.equal(idle.error, "Golden replay mismatch at tick 1.");
  assert.equal(kill.id, "first-kill");
  assert.equal(kill.status, "failed");
  assert.equal(kill.reached, true);
  assert.equal(kill.outcome, "condition");
  assert.equal(kill.golden, "missing");
  assert.equal(kill.matches, false);
  assert.equal(kill.updated, false);
  assert.equal(kill.firstDifference, null);
  assert.match(kill.error, /Golden replay not found:/);
  assert.match(kill.error, /--update-golden/);
  assert.ok(!existsSync(join(goldenDir, "first-kill.json")));
  assert.equal(draft.id, "first-draft");
  assert.equal(draft.status, "failed");
  assert.equal(draft.golden, "missing");
  assert.match(draft.error, /Golden replay not found:/);
  assert.ok(!existsSync(join(goldenDir, "first-draft.json")));
  assert.ok(existsSync(join(replaysDir, "idle-2s.json")));
  assert.ok(existsSync(join(replaysDir, "first-kill.json")));
  assert.ok(existsSync(join(replaysDir, "first-draft.json")));
});

test("test command fails when a scenario does not reach its condition", { timeout: 240000 }, () => {
  const projectDir = tempDir("gap-test-unreached-");
  writeFileSync(
    join(projectDir, "project.godot"),
    ["config_version=5", "", "[application]", "", 'config/name="Unreached"', ""].join("\n"),
  );
  mkdirSync(join(projectDir, "Fixture"), { recursive: true });
  const adapterSource = readFileSync(join(PACKAGE_ROOT, "Fixture", "FixtureAdapter.gd"), "utf8");
  const unreachedSource = adapterSource.replaceAll('"timeoutMs": 5000', '"timeoutMs": 100');
  assert.notEqual(unreachedSource, adapterSource);
  writeFileSync(join(projectDir, "Fixture", "FixtureAdapter.gd"), unreachedSource);
  const goldenDir = join(projectDir, "golden");
  const replaysDir = join(projectDir, "replays");
  const result = runCliCommand([
    "test",
    "--project",
    projectDir,
    "--adapter",
    "res://Fixture/FixtureAdapter.gd",
    "--scenarios",
    "idle-2s",
    "--golden",
    goldenDir,
    "--replays-dir",
    replaysDir,
    "--update-golden",
    "--godot",
    resolveGodotPath(),
  ]);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.equal(result.stderr, "");
  assert.match(
    result.stdout,
    /FAIL idle-2s: condition not reached \(outcome timeout, \d+ ticks\), golden skipped \(\d+ ms\)/,
  );
  assert.match(
    result.stdout,
    /error: Condition not reached within 100 ms \(outcome timeout, \d+ ticks\)/,
  );
  assert.match(result.stdout, /Summary: 0 passed, 1 failed \(1 total, \d+ ms\)/);
  assert.ok(!existsSync(join(goldenDir, "idle-2s.json")));
  assert.ok(existsSync(join(replaysDir, "idle-2s.json")));
});

test("test command updates goldens and checks repeat stability with the addon runtime", { timeout: 240000 }, () => {
  const goldenDir = tempDir("gap-test-update-golden-");
  const replaysDir = tempDir("gap-test-update-replays-");
  const result = runCliCommand([
    "test",
    "--project",
    PACKAGE_ROOT,
    "--adapter",
    "res://Fixture/FixtureAdapter.gd",
    "--runtime",
    "res://addons/agent_play/agent_play_bridge_main.gd",
    "--scenarios",
    "idle-2s",
    "--golden",
    goldenDir,
    "--replays-dir",
    replaysDir,
    "--update-golden",
    "--repeat",
    "2",
    "--godot",
    resolveGodotPath(),
    "--json",
  ]);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(result.stderr, "");
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.total, 1);
  assert.equal(report.passed, 1);
  assert.equal(report.failed, 0);
  assert.equal(report.updateGolden, true);
  assert.equal(report.repeat, 2);
  const [entry] = report.results;
  assert.equal(entry.id, "idle-2s");
  assert.equal(entry.status, "passed");
  assert.equal(entry.reached, true);
  assert.equal(entry.outcome, "condition");
  assert.equal(entry.ticks, 120);
  assert.equal(entry.runs, 2);
  assert.equal(entry.stable, true);
  assert.equal(entry.golden, "updated");
  assert.equal(entry.updated, true);
  assert.equal(entry.matches, true);
  assert.equal(entry.firstDifference, null);
  assert.equal(entry.error, null);
  const generatedGolden = readFileSync(join(goldenDir, "idle-2s.json"), "utf8");
  const generatedReplay = readFileSync(join(replaysDir, "idle-2s.json"), "utf8");
  assert.equal(generatedGolden, generatedReplay);
  assert.equal(
    comparableReplayText(generatedGolden),
    comparableReplayText(
      readFileSync(join(PACKAGE_ROOT, "Fixture", "golden", "idle-2s.json"), "utf8"),
    ),
  );
});

test("bridge startup audit reports sorted warnings and strict mode refuses to start", { timeout: 120000 }, async () => {
  const bridgeMain = join(PACKAGE_ROOT, "addons", "agent_play", "agent_play_bridge_main.gd");
  const args = [
    "--headless",
    "--path",
    PACKAGE_ROOT,
    "--script",
    bridgeMain,
    "--",
    "--adapter=res://Fixture/AuditTrapAdapter.gd",
  ];
  const bridge = startBridgeProcess(resolveGodotPath(), args, PACKAGE_ROOT);
  try {
    const ready = await bridge.waitFor((message) => message.ready === true);
    assert.equal(ready.protocolVersion, PROTOCOL_VERSION);
    assert.ok(Array.isArray(ready.warnings), "ready message must include audit warnings");
    assert.deepEqual(
      ready.warnings.map((warning) => warning.code),
      [
        "adapter_not_pausable",
        "always_process_mode",
        "always_process_mode",
        "process_gameplay",
        "always_process_mode",
      ],
    );
    assert.match(ready.warnings[1].message, /Adapter\/AlwaysAlpha/);
    assert.match(ready.warnings[2].message, /Adapter\/AlwaysMutator/);
    assert.match(ready.warnings[3].message, /Adapter\/AlwaysMutator/);
    assert.match(ready.warnings[4].message, /Adapter\/AlwaysZeta/);
    bridge.send({ id: 1, cmd: "audit" });
    const audit = await bridge.waitFor((message) => message.id === 1);
    assert.equal(audit.ok, true);
    assert.equal(audit.strict, false);
    assert.deepEqual(audit.warnings, ready.warnings);
    assert.equal(bridge.stderr(), "");
  } finally {
    await bridge.close();
  }

  const strictBridge = startBridgeProcess(resolveGodotPath(), args, PACKAGE_ROOT, {
    env: { ...process.env, AGENT_PLAY_STRICT_AUDIT: "1" },
  });
  try {
    const failed = await strictBridge.waitFor((message) => message.ready === false);
    assert.match(failed.error, /Determinism audit failed in strict mode/);
    assert.match(failed.error, /adapter_not_pausable/);
    const exit = await strictBridge.close();
    assert.notEqual(exit.code, 0);
  } finally {
    await strictBridge.close();
  }

  const mcpClient = startMcpClient([
    "--project",
    PACKAGE_ROOT,
    "--godot",
    resolveGodotPath(),
    "--adapter",
    "res://Fixture/AuditTrapAdapter.gd",
  ]);
  try {
    await mcpClient.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "godot-agent-play-audit-test", version: "0.1.0" },
    });
    mcpClient.notify("notifications/initialized");
    const listed = await mcpClient.request("tools/list");
    assert.equal(listed.tools.length, 7);
    assert.match(mcpClient.stderr(), /audit warning \[adapter_not_pausable\]/);
    assert.match(mcpClient.stderr(), /audit warning \[always_process_mode\]/);
  } finally {
    await mcpClient.close();
  }
});

test("verify-replay CLI checks repeated fixture replays in fast and realtime modes", { timeout: 240000 }, async () => {
  const replaysDir = tempDir("gap-verify-replays-");
  const godotPath = resolveGodotPath();
  const adapterPath = "res://Fixture/FixtureAdapter.gd";
  const client = startMcpClient([
    "--project",
    PACKAGE_ROOT,
    "--godot",
    godotPath,
    "--adapter",
    adapterPath,
    "--replays-dir",
    replaysDir,
  ]);
  try {
    await client.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "godot-agent-play-verify-test", version: "0.1.0" },
    });
    client.notify("notifications/initialized");
    await okTool(client, "reset", { seed: 24301 });
    const stepped = await okTool(client, "step", {
      actions: { moveZ: 1, attack: true },
      ticks: 8,
    });
    assert.equal(stepped.tick, 8);
    const saved = await okTool(client, "save_replay", { name: "short-run" });
    assert.equal(saved.ticks, 8);
    assert.equal(saved.observations, 9);
  } finally {
    await client.close();
  }

  const binPath = join(PACKAGE_ROOT, "mcp-server", "bin", "godot-agent-play.js");
  const commonArgs = [
    "--project",
    PACKAGE_ROOT,
    "--godot",
    godotPath,
    "--adapter",
    adapterPath,
    "--replays-dir",
    replaysDir,
  ];
  const runCli = (args, timeout = 120000) =>
    spawnSync(process.execPath, [binPath, ...args], {
      cwd: PACKAGE_ROOT,
      encoding: "utf8",
      windowsHide: true,
      timeout,
    });

  const fast = runCli(["verify-replay", "short-run", ...commonArgs, "--repeat", "10"]);
  assert.equal(fast.status, 0, `${fast.stdout}\n${fast.stderr}`);
  assert.match(fast.stdout, /^PASS verify-replay /);
  assert.match(fast.stdout, /ticks=8 repeats=10 mode=fast/);
  assert.equal(fast.stderr, "");

  const replayFile = join(replaysDir, "short-run.json");
  const realtime = runCli([
    "verify-replay",
    replayFile,
    ...commonArgs,
    "--repeat",
    "1",
    "--realtime",
  ]);
  assert.equal(realtime.status, 0, `${realtime.stdout}\n${realtime.stderr}`);
  assert.match(realtime.stdout, /ticks=8 repeats=1 mode=realtime/);
  assert.equal(realtime.stderr, "");

  const savedDocument = JSON.parse(readFileSync(replayFile, "utf8"));
  assert.equal(savedDocument.schemaVersion, 2);
  assert.equal(savedDocument.metadata.adapter, "fixture");
  const legacyV1 = { ...savedDocument, schemaVersion: 1 };
  delete legacyV1.metadata;
  writeFileSync(join(replaysDir, "legacy-v1.json"), JSON.stringify(legacyV1));
  const legacy = runCli([
    "verify-replay",
    "legacy-v1",
    ...commonArgs,
    "--repeat",
    "2",
    "--realtime",
  ]);
  assert.equal(legacy.status, 0, `${legacy.stdout}\n${legacy.stderr}`);
  assert.match(legacy.stdout, /ticks=8 repeats=2 mode=realtime/);
  assert.equal(legacy.stderr, "");

  const incompatible = JSON.parse(readFileSync(replayFile, "utf8"));
  incompatible.metadata.adapter = "other";
  writeFileSync(join(replaysDir, "other-adapter.json"), JSON.stringify(incompatible));
  const incompatibleRun = runCli(["verify-replay", "other-adapter", ...commonArgs]);
  assert.equal(incompatibleRun.status, 1, `${incompatibleRun.stdout}\n${incompatibleRun.stderr}`);
  assert.match(
    incompatibleRun.stderr,
    /Incompatible replay: Replay adapter 'other' does not match the current adapter 'fixture'\./,
  );

  const tampered = JSON.parse(readFileSync(replayFile, "utf8"));
  tampered.observations[2] = { tampered: true };
  const tamperedPath = join(replaysDir, "tampered.json");
  writeFileSync(tamperedPath, JSON.stringify(tampered));

  const mismatchFast = runCli(["verify-replay", "tampered", ...commonArgs, "--repeat", "10"]);
  assert.equal(mismatchFast.status, 2, `${mismatchFast.stdout}\n${mismatchFast.stderr}`);
  assert.match(mismatchFast.stdout, /^FAIL verify-replay /);
  assert.match(mismatchFast.stdout, /repeat=1\/10 mode=fast mismatch at tick 2/);
  assert.match(mismatchFast.stdout, /expected: \{"tampered":true\}/);
  assert.match(mismatchFast.stdout, /actual: .*"tick":2/);

  const mismatchRealtime = runCli([
    "verify-replay",
    tamperedPath,
    ...commonArgs,
    "--repeat",
    "2",
    "--realtime",
  ]);
  assert.equal(mismatchRealtime.status, 2, `${mismatchRealtime.stdout}\n${mismatchRealtime.stderr}`);
  assert.match(mismatchRealtime.stdout, /repeat=1\/2 mode=realtime mismatch at tick 2/);

  const missing = runCli(["verify-replay", "does-not-exist", ...commonArgs]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Replay not found:/);

  const strictAudit = runCli([
    "verify-replay",
    "short-run",
    "--project",
    PACKAGE_ROOT,
    "--godot",
    godotPath,
    "--adapter",
    "res://Fixture/AuditTrapAdapter.gd",
    "--replays-dir",
    replaysDir,
    "--strict-audit",
  ]);
  assert.equal(strictAudit.status, 1, `${strictAudit.stdout}\n${strictAudit.stderr}`);
  assert.match(strictAudit.stderr, /Determinism audit failed in strict mode/);
  assert.match(strictAudit.stderr, /adapter_not_pausable/);

  const runtimeProject = tempDir("gap-verify-runtime-");
  writeFileSync(
    join(runtimeProject, "project.godot"),
    ['config_version=5', "", "[application]", "", 'config/name="VerifyRuntime"', ""].join("\n"),
  );
  cpSync(join(PACKAGE_ROOT, "addons", "agent_play"), join(runtimeProject, "addons", "agent_play"), {
    recursive: true,
  });
  mkdirSync(join(runtimeProject, "Fixture"), { recursive: true });
  writeFileSync(
    join(runtimeProject, "Fixture", "FixtureAdapter.gd"),
    readFileSync(join(PACKAGE_ROOT, "Fixture", "FixtureAdapter.gd"), "utf8"),
  );
  const runtimeReplayDir = join(runtimeProject, ".agent-play", "replays");
  mkdirSync(runtimeReplayDir, { recursive: true });
  cpSync(replayFile, join(runtimeReplayDir, "short-run.json"));
  const runtime = runCli([
    "verify-replay",
    "short-run",
    "--project",
    runtimeProject,
    "--godot",
    godotPath,
    "--adapter",
    adapterPath,
    "--runtime",
    "res://addons/agent_play/agent_play_bridge_main.gd",
    "--repeat",
    "3",
    "--strict-audit",
  ]);
  assert.equal(runtime.status, 0, `${runtime.stdout}\n${runtime.stderr}`);
  assert.match(runtime.stdout, /ticks=8 repeats=3 mode=fast/);

  const sceneDir = join(runtimeProject, "AgentPlay");
  mkdirSync(sceneDir, { recursive: true });
  writeFileSync(
    join(sceneDir, "Bridge.tscn"),
    [
      "[gd_scene load_steps=3 format=3]",
      "",
      '[ext_resource type="Script" path="res://addons/agent_play/agent_play_bridge.gd" id="1_bridge"]',
      '[ext_resource type="Script" path="res://Fixture/FixtureAdapter.gd" id="2_adapter"]',
      "",
      '[node name="AgentPlayBridge" type="Node"]',
      'script = ExtResource("1_bridge")',
      "",
      '[node name="Adapter" type="Node" parent="."]',
      'script = ExtResource("2_adapter")',
      "",
    ].join("\n"),
  );
  const scene = runCli([
    "verify-replay",
    join(runtimeReplayDir, "short-run.json"),
    "--project",
    runtimeProject,
    "--godot",
    godotPath,
    "--bridge-scene",
    "res://AgentPlay/Bridge.tscn",
    "--repeat",
    "2",
    "--strict-audit",
  ]);
  assert.equal(scene.status, 0, `${scene.stdout}\n${scene.stderr}`);
  assert.match(scene.stdout, /ticks=8 repeats=2 mode=fast/);
});

test("long run over the previous 7200 tick cap replays byte-for-byte", { timeout: 180000 }, async () => {
  const bridgeMain = join(PACKAGE_ROOT, "addons", "agent_play", "agent_play_bridge_main.gd");
  const bridge = startBridgeProcess(
    resolveGodotPath(),
    [
      "--headless",
      "--fixed-fps",
      "60",
      "--path",
      PACKAGE_ROOT,
      "--script",
      bridgeMain,
      "--",
      "--adapter=res://Fixture/FixtureAdapter.gd",
    ],
    PACKAGE_ROOT,
  );
  try {
    const ready = await bridge.waitFor((message) => message.ready === true);
    assert.equal(ready.protocolVersion, PROTOCOL_VERSION);
    const runLong = async (baseId) => {
      bridge.send({ id: baseId, cmd: "reset", seed: 24301 });
      const reset = await bridge.waitFor((message) => message.id === baseId);
      assert.equal(reset.ok, true);
      bridge.send({
        id: baseId + 1,
        cmd: "run_until",
        condition: "time >= 125",
        policy: "idle",
        maxTicks: 12000,
      });
      const run = await bridge.waitFor((message) => message.id === baseId + 1, 60000);
      assert.equal(run.ok, true);
      assert.equal(run.reached, true);
      assert.equal(run.outcome, "condition");
      assert.equal(run.ticksRun, 7500);
      assert.equal(run.tick, 7500);
      assert.equal(run.observation.timeSeconds, 125);
      bridge.send({ id: baseId + 2, cmd: "replay" });
      return await bridge.waitFor((message) => message.id === baseId + 2, 60000);
    };
    const firstReplay = await runLong(1);
    assert.equal(firstReplay.ok, true);
    const replay = JSON.parse(firstReplay.replay);
    assert.equal(replay.ticks, 7500);
    assert.equal(replay.inputs.length, 7500);
    assert.equal(replay.observations.length, 7501);
    const secondReplay = await runLong(10);
    assert.equal(secondReplay.ok, true);
    assert.equal(secondReplay.replay, firstReplay.replay);
    bridge.send({ id: 20, cmd: "replay_verify", replay: firstReplay.replay });
    const verify = await bridge.waitFor((message) => message.id === 20, 60000);
    assert.equal(verify.ok, true);
    assert.equal(verify.matches, true);
    assert.equal(verify.firstDifference, null);
    assert.equal(verify.ticks, 7500);
    assert.equal(verify.observations, 7501);
    assert.deepEqual(bridge.protocolErrors(), []);
    assert.equal(bridge.stderr(), "");
  } finally {
    const exit = await bridge.close();
    assert.equal(exit.code, 0);
  }
});

test("installed addon runtime drives the fixture adapter through MCP", { timeout: 180000 }, async () => {
  const projectDir = tempDir("gap-addon-runtime-");
  writeFileSync(
    join(projectDir, "project.godot"),
    ['config_version=5', "", "[application]", "", 'config/name="AddonRuntime"', ""].join("\n"),
  );
  cpSync(join(PACKAGE_ROOT, "addons", "agent_play"), join(projectDir, "addons", "agent_play"), {
    recursive: true,
  });
  mkdirSync(join(projectDir, "Fixture"), { recursive: true });
  writeFileSync(
    join(projectDir, "Fixture", "FixtureAdapter.gd"),
    readFileSync(join(PACKAGE_ROOT, "Fixture", "FixtureAdapter.gd"), "utf8"),
  );

  const client = startMcpClient([
    "--project",
    projectDir,
    "--godot",
    resolveGodotPath(),
    "--adapter",
    "res://Fixture/FixtureAdapter.gd",
    "--runtime",
    "res://addons/agent_play/agent_play_bridge_main.gd",
  ]);
  try {
    await client.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "godot-agent-play-addon-test", version: "0.1.0" },
    });
    client.notify("notifications/initialized");
    const listed = await client.request("tools/list");
    assert.deepEqual(
      listed.tools.map((tool) => tool.name),
      ["reset", "observe", "step", "run_until", "list_scenarios", "save_replay", "load_replay"],
    );
    const scenarios = await okTool(client, "list_scenarios");
    assert.deepEqual(scenarios.scenarios.map((scenario) => scenario.id), ["idle-2s", "first-kill", "first-draft"]);
    await okTool(client, "reset", { seed: 1 });
    const observed = await okTool(client, "observe");
    assert.equal(observed.observation.seed, 1);
    assert.equal(observed.observation.state, "Running");
    const run = await okTool(client, "run_until", {
      condition: 'time >= 0.25 or state != "Running"',
      policy: "idle",
      timeoutMs: 5000,
    });
    assert.equal(run.reached, true);
    assert.equal(run.outcome, "condition");
    assert.equal(run.ticksRun, 15);
    assert.equal(client.stderr(), "");
  } finally {
    await client.close();
  }
});

function startFixtureBridge() {
  const bridgeMain = join(PACKAGE_ROOT, "addons", "agent_play", "agent_play_bridge_main.gd");
  return startBridgeProcess(
    resolveGodotPath(),
    [
      "--headless",
      "--path",
      PACKAGE_ROOT,
      "--script",
      bridgeMain,
      "--",
      "--adapter=res://Fixture/FixtureAdapter.gd",
    ],
    PACKAGE_ROOT,
  );
}

test("bridge rejects malformed commands with structured errors", { timeout: 180000 }, async () => {
  const bridge = startFixtureBridge();
  try {
    const ready = await bridge.waitFor((message) => message.ready === true);
    assert.equal(ready.protocolVersion, PROTOCOL_VERSION);
    let cursor = bridge.messageCount();
    async function next(predicate = () => true) {
      const message = await bridge.waitFor(predicate, 30000, cursor);
      cursor = bridge.messageCount();
      return message;
    }
    async function raw(line, predicate) {
      bridge.sendRawLine(line);
      return await next(predicate);
    }
    async function call(id, payload) {
      bridge.send({ id, ...payload });
      return await next((message) => message.id === id);
    }
    async function expectError(id, payload, pattern) {
      const response = await call(id, payload);
      assert.equal(response.ok, false, `expected ok:false for ${JSON.stringify(payload)}`);
      assert.match(response.error ?? "", pattern);
      return response;
    }

    bridge.writeRaw("\n\n");
    const afterBlankLines = await call(9, { cmd: "manifest" });
    assert.equal(afterBlankLines.ok, true);
    assert.equal(afterBlankLines.manifest.name, "fixture");

    for (const malformed of ["{not json", '{"id":1,"cmd":']) {
      const response = await raw(malformed, (message) => message.id === null);
      assert.equal(response.ok, false);
      assert.match(response.error, /^Invalid JSON:/);
    }
    for (const nonObject of ["[1,2]", '"text"', "42", "true", "null"]) {
      const response = await raw(nonObject, (message) => message.id === null);
      assert.equal(response.ok, false);
      assert.equal(response.id, null);
      assert.equal(response.error, "Request must be a JSON object.");
    }
    let response = await raw('{"id":"missing-cmd"}');
    assert.equal(response.id, "missing-cmd");
    assert.equal(response.ok, false);
    assert.match(response.error, /^Missing required 'cmd'\./);
    response = await raw('{"id":2,"cmd":null}');
    assert.equal(response.id, 2);
    assert.match(response.error, /^Missing required 'cmd'\./);
    response = await raw('{"id":3,"cmd":42}');
    assert.equal(response.id, 3);
    assert.match(response.error, /^'cmd' must be a string\./);
    response = await raw('{"id":4,"cmd":"bogus"}');
    assert.equal(response.id, 4);
    assert.match(response.error, /^Unknown command 'bogus'\./);
    response = await raw('{"id":5,"cmd":""}');
    assert.equal(response.id, 5);
    assert.match(response.error, /^Unknown command ''\./);

    await expectError(10, { cmd: "observe" }, /No active run; call reset first\./);
    await expectError(11, { cmd: "step", actions: {} }, /No active run; call reset first\./);
    await expectError(12, { cmd: "replay" }, /No active run; call reset first\./);

    await expectError(20, { cmd: "reset" }, /^Missing required 'seed'\./);
    await expectError(21, { cmd: "reset", seed: null }, /^Missing required 'seed'\./);
    for (const seed of ["1", 1.5, -1, true, [], {}, 9007199254740992]) {
      await expectError(22, { cmd: "reset", seed }, /'seed' must be a non-negative integer\./);
    }
    const reset = await call(23, { cmd: "reset", seed: 7 });
    assert.equal(reset.ok, true);
    assert.equal(reset.seed, 7);
    assert.equal(reset.tick, 0);
    assert.equal(reset.observation.seed, 7);
    const initialObserve = await call(24, { cmd: "observe" });
    assert.equal(initialObserve.ok, true);
    assert.equal(initialObserve.tick, 0);

    await expectError(30, { cmd: "step" }, /^Missing required 'actions'\./);
    await expectError(31, { cmd: "step", actions: null }, /^Missing required 'actions'\./);
    await expectError(32, { cmd: "step", actions: [] }, /'actions' must not be empty\./);
    await expectError(
      33,
      { cmd: "step", actions: Array.from({ length: 1201 }, () => ({})) },
      /'actions' must contain at most 1200 inputs per step call\./,
    );
    for (const actions of ["x", 5, true]) {
      await expectError(34, { cmd: "step", actions }, /'actions' must be an action object or an array of action objects\./);
    }
    for (const actions of [[null], ["x"], [1], [[]]]) {
      await expectError(35, { cmd: "step", actions }, /action at index 0 must be a JSON object\./);
    }
    await expectError(
      36,
      { cmd: "step", actions: [{ moveX: "1" }] },
      /Action field 'moveX' must be a finite number\./,
    );
    await expectError(37, { cmd: "step", actions: [{ moveX: 2 }] }, /'moveX' must be between -1 and 1\./);
    await expectError(38, { cmd: "step", actions: [{ bogus: 1 }] }, /Unknown action field 'bogus'\./);
    await expectError(39, { cmd: "step", actions: [{ attack: 1 }] }, /Action field 'attack' must be a boolean\./);
    for (const ticks of [0, 1201]) {
      await expectError(40, { cmd: "step", actions: { moveX: 0.5 }, ticks }, /'ticks' must be between 1 and 1200\./);
    }
    for (const ticks of [1.5, "2", true]) {
      await expectError(41, { cmd: "step", actions: { moveX: 0.5 }, ticks }, /'ticks' must be an integer\./);
    }
    for (const choice of [2, -1, "bogus", true, null]) {
      await expectError(
        415,
        { cmd: "step", actions: { choice } },
        /^Invalid action: Action field 'choice' must be an option index \(0-1\) or option id\.$/,
      );
    }
    await expectError(
      416,
      { cmd: "step", actions: { choice: "power" } },
      /^No choice is pending; the action must not include 'choice'\.$/,
    );
    const afterChoiceErrors = await call(417, { cmd: "observe" });
    assert.equal(afterChoiceErrors.ok, true);
    assert.equal(afterChoiceErrors.tick, 0);
    await expectError(
      42,
      { cmd: "step", actions: [{}, {}], ticks: 1 },
      /'ticks' must be omitted or equal to the number of actions\./,
    );
    await expectError(43, { cmd: "step", actions: {}, trace: "yes" }, /'trace' must be a boolean\./);
    const overflowAction = await raw(
      '{"id":44,"cmd":"step","actions":{"moveX":1e999}}',
      (message) => message.id === 44,
    );
    assert.equal(overflowAction.ok, false);
    assert.match(overflowAction.error, /must contain only finite numbers\./);
    const afterStepErrors = await call(45, { cmd: "observe" });
    assert.equal(afterStepErrors.ok, true);
    assert.equal(afterStepErrors.tick, 0);

    await expectError(50, { cmd: "run_until" }, /^Missing required 'condition'\./);
    await expectError(51, { cmd: "run_until", condition: null }, /^Missing required 'condition'\./);
    await expectError(52, { cmd: "run_until", condition: 5 }, /^'condition' must be a string\./);
    await expectError(53, { cmd: "run_until", condition: "   " }, /^'condition' must not be empty\./);
    await expectError(
      54,
      { cmd: "run_until", condition: "bogus > 1" },
      /^Invalid condition: Unknown metric 'bogus' at position \d+\.$/,
    );
    await expectError(
      55,
      { cmd: "run_until", condition: "(".repeat(33) + "kills >= 1" + ")".repeat(33) },
      /^Invalid condition: Condition is nested deeper than 32 levels\./,
    );
    const hugeNested = "(".repeat(5000) + "kills >= 1" + ")".repeat(5000);
    const hugeNestedStart = Date.now();
    await expectError(
      56,
      { cmd: "run_until", condition: hugeNested },
      /^Invalid condition: Condition is nested deeper than 32 levels\./,
    );
    assert.ok(Date.now() - hugeNestedStart < 5000, "deep condition rejection stays bounded");
    await expectError(57, { cmd: "run_until", condition: "kills >= 1", policy: 5 }, /^'policy' must be a string\./);
    await expectError(
      58,
      { cmd: "run_until", condition: "kills >= 1", policy: "bogus" },
      /Unknown policy 'bogus'\./,
    );
    for (const options of [[], "x", 5]) {
      await expectError(
        59,
        { cmd: "run_until", condition: "kills >= 1", options },
        /^'options' must be a JSON object\./,
      );
    }
    const overflowOptions = await raw(
      '{"id":60,"cmd":"run_until","condition":"kills >= 1","options":{"stopDistance":1e999}}',
      (message) => message.id === 60,
    );
    assert.equal(overflowOptions.ok, false);
    assert.match(overflowOptions.error, /'options' must contain only finite numbers\./);
    await expectError(
      61,
      { cmd: "run_until", condition: "kills >= 1", timeoutMs: "100" },
      /^'timeoutMs' must be an integer\./,
    );
    for (const timeoutMs of [99, 60001]) {
      await expectError(
        62,
        { cmd: "run_until", condition: "kills >= 1", timeoutMs },
        /^'timeoutMs' must be between 100 and 60000\./,
      );
    }
    for (const maxTicks of ["600", 1.5, true]) {
      await expectError(
        625,
        { cmd: "run_until", condition: "kills >= 1", maxTicks },
        /^'maxTicks' must be an integer\.$/,
      );
    }
    for (const maxTicks of [0, -1, 36001]) {
      await expectError(
        626,
        { cmd: "run_until", condition: "kills >= 1", maxTicks },
        /^'maxTicks' must be between 1 and 36000\.$/,
      );
    }
    await expectError(
      63,
      { cmd: "run_until", condition: "kills >= 1", trace: "yes" },
      /^'trace' must be a boolean\./,
    );
    const hugeCondition = await expectError(
      64,
      { cmd: "run_until", condition: " ".repeat(200000) },
      /^'condition' must not be empty\./,
    );
    assert.ok(hugeCondition.error.length < 100, "large input error message stays small");
    await expectError(
      65,
      { cmd: "run_until", condition: "kills >= 1 or " + " ".repeat(5000) + "bogus > 1" },
      /Unknown metric 'bogus'/,
    );
    const afterRunErrors = await call(66, { cmd: "observe" });
    assert.equal(afterRunErrors.ok, true);
    assert.equal(afterRunErrors.tick, 0);

    const step = await call(70, { cmd: "step", actions: { moveZ: 1 }, ticks: 1 });
    assert.equal(step.ok, true);
    assert.equal(step.seed, 7);
    assert.equal(step.tick, 1);
    assert.equal(step.ticks, 1);
    assert.equal(step.observation.tick, 1);
    const activeObserve = await call(71, { cmd: "observe" });
    assert.equal(activeObserve.ok, true);
    assert.equal(activeObserve.tick, 1);

    const replayResponse = await call(72, { cmd: "replay" });
    assert.equal(replayResponse.ok, true);
    assert.equal(replayResponse.schemaVersion, 2);
    assert.equal(replayResponse.seed, 7);
    assert.equal(replayResponse.ticks, 1);
    const replay = JSON.parse(replayResponse.replay);
    assert.equal(replay.schemaVersion, 2);
    assert.equal(replay.metadata.adapter, "fixture");
    assert.equal(replay.metadata.protocolVersion, 1);
    assert.equal(replay.metadata.observationSchemaVersion, 2);
    assert.match(replay.metadata.manifestHash, /^[0-9a-f]{64}$/);
    assert.ok(typeof replay.metadata.godotVersion === "string" && replay.metadata.godotVersion.length > 0);
    assert.equal(replay.ticks, 1);
    assert.equal(replay.inputs.length, 1);
    assert.equal(replay.observations.length, 2);

    await expectError(80, { cmd: "replay_verify" }, /^Missing required 'replay'\./);
    await expectError(81, { cmd: "replay_verify", replay: null }, /^Missing required 'replay'\./);
    await expectError(82, { cmd: "replay_verify", replay: 5 }, /^'replay' must be a string\./);
    await expectError(83, { cmd: "replay_verify", replay: "" }, /^Invalid replay: Replay is empty\./);
    await expectError(
      84,
      { cmd: "replay_verify", replay: "{not json" },
      /^Invalid replay: Replay is not valid JSON:/,
    );
    await expectError(85, { cmd: "replay_verify", replay: "[]" }, /^Invalid replay: Replay must be a JSON object\./);
    const replayBase = { schemaVersion: 1, seed: 1, ticks: 0, inputs: [], observations: [{}] };
    await expectError(
      86,
      { cmd: "replay_verify", replay: JSON.stringify({ ...replayBase, schemaVersion: 3 }) },
      /^Invalid replay: Unsupported replay schemaVersion 3; expected 1 or 2\./,
    );
    await expectError(
      8601,
      { cmd: "replay_verify", replay: JSON.stringify({ ...replayBase, schemaVersion: 2 }) },
      /^Invalid replay: Replay schemaVersion 2 requires a 'metadata' object\./,
    );
    await expectError(
      8602,
      {
        cmd: "replay_verify",
        replay: JSON.stringify({ ...replayBase, schemaVersion: 2, metadata: { ...replay.metadata, extra: true } }),
      },
      /^Invalid replay: Replay metadata has unknown field 'extra'\./,
    );
    await expectError(
      8603,
      {
        cmd: "replay_verify",
        replay: JSON.stringify({ ...replayBase, schemaVersion: 2, metadata: { adapter: "fixture" } }),
      },
      /^Invalid replay: Replay metadata requires a positive integer 'protocolVersion'\./,
    );
    await expectError(
      8604,
      { cmd: "replay_verify", replay: JSON.stringify({ ...replayBase, schemaVersion: 1, metadata: replay.metadata }) },
      /^Invalid replay: Replay has unknown field 'metadata'\./,
    );
    await expectError(
      8605,
      { cmd: "replay_verify", replay: JSON.stringify({ ...replayBase, schemaVersion: 2, metadata: replay.metadata, extra: 1 }) },
      /^Invalid replay: Replay has unknown field 'extra'\./,
    );
    const incompatibleV2 = JSON.parse(JSON.stringify(replay));
    incompatibleV2.metadata.adapter = "other";
    await expectError(
      8606,
      { cmd: "replay_verify", replay: JSON.stringify(incompatibleV2) },
      /^Incompatible replay: Replay adapter 'other' does not match the current adapter 'fixture'\.$/,
    );
    const incompatibleHash = JSON.parse(JSON.stringify(replay));
    incompatibleHash.metadata.manifestHash = "0".repeat(64);
    await expectError(
      8607,
      { cmd: "replay_verify", replay: JSON.stringify(incompatibleHash) },
      /^Incompatible replay: Replay manifestHash '0+'.*adapter manifest changed/,
    );
    await expectError(
      87,
      { cmd: "replay_verify", replay: JSON.stringify({ ...replayBase, seed: -1 }) },
      /^Invalid replay: Replay requires a non-negative integer 'seed'\./,
    );
    await expectError(
      88,
      { cmd: "replay_verify", replay: JSON.stringify({ ...replayBase, observations: [] }) },
      /^Invalid replay: Replay has 0 inputs and 0 observations; expected 1 observations\./,
    );
    await expectError(
      89,
      { cmd: "replay_verify", replay: JSON.stringify({ ...replayBase, ticks: 1 }) },
      /^Invalid replay: Replay 'ticks' must equal the number of inputs\./,
    );
    await expectError(
      90,
      { cmd: "replay_verify", replay: JSON.stringify({ ...replayBase, observations: [null] }) },
      /^Invalid replay: Replay observations must be JSON objects\./,
    );
    const oversizedReplay = JSON.stringify({
      schemaVersion: 1,
      seed: 1,
      ticks: 36001,
      inputs: Array.from({ length: 36001 }, () => ({})),
      observations: Array.from({ length: 36002 }, () => ({})),
    });
    await expectError(
      91,
      { cmd: "replay_verify", replay: oversizedReplay },
      /^Invalid replay: Replay has 36001 inputs; at most 36000 are supported\./,
    );
    await expectError(
      92,
      {
        cmd: "replay_verify",
        replay: JSON.stringify({
          schemaVersion: 1,
          seed: 7,
          ticks: 1,
          inputs: [{ bogus: 1 }],
          observations: [{}, {}],
        }),
      },
      /^Invalid replay input at tick 0: Unknown action field 'bogus'\.$/,
    );
    const hugeReplay = await expectError(
      93,
      { cmd: "replay_verify", replay: " ".repeat(200000) },
      /^Invalid replay: Replay is empty\./,
    );
    assert.ok(hugeReplay.error.length < 100, "large replay error message stays small");

    const preservedObserve = await call(94, { cmd: "observe" });
    assert.equal(preservedObserve.ok, true);
    assert.equal(preservedObserve.tick, 1);
    assert.deepEqual(preservedObserve.observation, activeObserve.observation);

    const verified = await call(95, { cmd: "replay_verify", replay: replayResponse.replay });
    assert.equal(verified.ok, true);
    assert.equal(verified.matches, true);
    assert.equal(verified.schemaVersion, 2);
    assert.deepEqual(verified.metadata, replay.metadata);
    assert.equal(verified.firstDifference, null);
    assert.equal(verified.seed, 7);
    assert.equal(verified.ticks, 1);
    assert.equal(verified.observations, 2);
    assert.equal(verified.observation.tick, 1);

    const manifest = await call(96, { cmd: "manifest" });
    assert.equal(manifest.ok, true);
    assert.equal(manifest.manifest.name, "fixture");
    const scenarios = await call(97, { cmd: "scenarios" });
    assert.equal(scenarios.ok, true);
    assert.equal(scenarios.scenarios.length, 3);
    assert.doesNotMatch(bridge.stderr(), /SCRIPT ERROR/);
  } finally {
    const exit = await bridge.close();
    assert.equal(exit.code, 0);
  }
});

test("bridge protocol stays parseable while game logs interleave", { timeout: 120000 }, async () => {
  const projectDir = tempDir("gap-bridge-logs-");
  writeFileSync(
    join(projectDir, "project.godot"),
    ['config_version=5', "", "[application]", "", 'config/name="BridgeLogs"', ""].join("\n"),
  );
  writeFileSync(
    join(projectDir, "FixtureAdapter.gd"),
    readFileSync(join(PACKAGE_ROOT, "Fixture", "FixtureAdapter.gd"), "utf8"),
  );
  writeFileSync(
    join(projectDir, "LoggingAdapter.gd"),
    [
      'extends "res://FixtureAdapter.gd"',
      "",
      "func start_run(run_seed: int) -> void:",
      '\tprint("game log: start_run seed=", run_seed)',
      '\tprint("game log: brace text {\\"not\\":\\"protocol\\"}")',
      '\tprint("game log: @agent-play is only a prefix at line start")',
      "\tsuper.start_run(run_seed)",
      "",
      "func normalize_action(action_json: String) -> Dictionary:",
      '\tprint("game log: normalize_action length=", action_json.length())',
      "\treturn super.normalize_action(action_json)",
      "",
      "func apply_action(normalized_action_json: String) -> void:",
      '\tprint("game log: apply_action ", normalized_action_json)',
      "\tsuper.apply_action(normalized_action_json)",
      "",
      "func observe(tick: int) -> Dictionary:",
      '\tprint("game log: observe tick=", tick)',
      "\treturn super.observe(tick)",
      "",
    ].join("\n"),
  );
  const bridgeMain = join(PACKAGE_ROOT, "addons", "agent_play", "agent_play_bridge_main.gd");
  const bridge = startBridgeProcess(
    resolveGodotPath(),
    [
      "--headless",
      "--path",
      projectDir,
      "--script",
      bridgeMain,
      "--",
      "--adapter=res://LoggingAdapter.gd",
    ],
    projectDir,
  );
  try {
    const ready = await bridge.waitFor((message) => message.ready === true);
    assert.equal(ready.protocolVersion, PROTOCOL_VERSION);

    bridge.send({ id: 1, cmd: "manifest" });
    const manifest = await bridge.waitFor((message) => message.id === 1);
    assert.equal(manifest.ok, true);
    assert.equal(manifest.manifest.name, "fixture");

    bridge.send({ id: 2, cmd: "reset", seed: 3 });
    const reset = await bridge.waitFor((message) => message.id === 2);
    assert.equal(reset.ok, true);
    assert.equal(reset.tick, 0);

    bridge.send({ id: 3, cmd: "step", actions: [{ moveX: 0.5, moveZ: 0.5 }, { moveZ: 1 }], trace: true });
    const step = await bridge.waitFor((message) => message.id === 3);
    assert.equal(step.ok, true);
    assert.equal(step.tick, 2);
    assert.equal(step.observations.length, 2);

    bridge.send({ id: 4, cmd: "observe" });
    const observe = await bridge.waitFor((message) => message.id === 4);
    assert.equal(observe.ok, true);
    assert.equal(observe.tick, 2);

    bridge.send({ id: 5, cmd: "replay" });
    const replay = await bridge.waitFor((message) => message.id === 5);
    assert.equal(replay.ok, true);
    bridge.send({ id: 6, cmd: "replay_verify", replay: replay.replay });
    const verify = await bridge.waitFor((message) => message.id === 6);
    assert.equal(verify.ok, true);
    assert.equal(verify.matches, true);

    assert.deepEqual(bridge.protocolErrors(), []);
    const logs = bridge.logLines();
    assert.ok(logs.some((line) => line.startsWith("Godot Engine")), "engine banner is logged");
    assert.ok(logs.some((line) => line.includes("game log: start_run seed=3")), "start logs interleave");
    assert.ok(logs.some((line) => line.includes("game log: normalize_action")), "normalize logs interleave");
    assert.ok(logs.some((line) => line.includes("game log: apply_action")), "apply logs interleave");
    assert.ok(logs.some((line) => line.includes("game log: observe tick=")), "observe logs interleave");
    assert.ok(
      logs.some((line) => line === "game log: @agent-play is only a prefix at line start"),
      "game logs containing the prefix text away from line start are ignored",
    );
    assert.equal(bridge.stderr(), "");
  } finally {
    const exit = await bridge.close();
    assert.equal(exit.code, 0);
  }
});

test("bridge exits cleanly on stdin EOF during runs", { timeout: 120000 }, async () => {
  {
    const bridge = startFixtureBridge();
    await bridge.waitFor((message) => message.ready === true);
    bridge.send({ id: 1, cmd: "reset", seed: 1 });
    const reset = await bridge.waitFor((message) => message.id === 1);
    assert.equal(reset.ok, true);
    const start = Date.now();
    const exit = await bridge.close();
    assert.equal(exit.code, 0);
    assert.ok(Date.now() - start < 5000, "EOF shutdown is prompt");
  }

  {
    const bridge = startFixtureBridge();
    await bridge.waitFor((message) => message.ready === true);
    bridge.writeRaw('{"id":2,"cmd":"reset","seed":5}');
    const resetPromise = bridge.waitFor((message) => message.id === 2, 10000);
    const exitPromise = bridge.close();
    const reset = await resetPromise;
    assert.equal(reset.ok, true);
    assert.equal(reset.seed, 5);
    const exit = await exitPromise;
    assert.equal(exit.code, 0);
  }

  {
    const bridge = startFixtureBridge();
    await bridge.waitFor((message) => message.ready === true);
    bridge.send({ id: 3, cmd: "reset", seed: 1 });
    const reset = await bridge.waitFor((message) => message.id === 3);
    assert.equal(reset.ok, true);
    bridge.send({
      id: 4,
      cmd: "run_until",
      condition: "kills >= 999",
      policy: "idle",
      timeoutMs: 400,
    });
    const runPromise = bridge.waitFor((message) => message.id === 4, 10000);
    const exitPromise = bridge.close();
    const run = await runPromise;
    assert.equal(run.ok, true);
    assert.equal(run.reached, false);
    assert.equal(run.outcome, "timeout");
    const exit = await exitPromise;
    assert.equal(exit.code, 0);
  }
});

test("MCP server exits cleanly and restarts for a fresh client", { timeout: 120000 }, async () => {
  for (const run of [1, 2]) {
    const client = startMcpClient([
      "--project",
      PACKAGE_ROOT,
      "--godot",
      resolveGodotPath(),
      "--adapter",
      "res://Fixture/FixtureAdapter.gd",
      "--replays-dir",
      tempDir("gap-restart-replays-"),
    ]);
    try {
      const init = await client.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "godot-agent-play-restart-test", version: "0.1.0" },
      });
      assert.equal(init.serverInfo.name, SERVER_NAME);
      client.notify("notifications/initialized");
      assert.deepEqual(await client.request("ping"), {});
      const listed = await client.request("tools/list");
      assert.deepEqual(
        listed.tools.map((tool) => tool.name),
        ["reset", "observe", "step", "run_until", "list_scenarios", "save_replay", "load_replay"],
      );
      const reset = await okTool(client, "reset", { seed: run });
      assert.equal(reset.observation.seed, run);
      assert.equal(client.stderr(), "");
    } finally {
      await client.close();
    }
  }
});

test("doctor validates the fixture adapter with bundled and installed addon runtimes", { timeout: 180000 }, () => {
  const godotPath = resolveGodotPath();
  const fixtureArgs = [
    BIN_PATH,
    "doctor",
    "--project",
    PACKAGE_ROOT,
    "--adapter",
    "res://Fixture/FixtureAdapter.gd",
    "--godot",
    godotPath,
    "--json",
  ];
  const bundled = spawnSync(process.execPath, fixtureArgs, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 120000,
  });
  assert.equal(bundled.status, 0, `${bundled.stdout}\n${bundled.stderr}`);
  assert.equal(bundled.stderr, "");
  const bundledReport = JSON.parse(bundled.stdout);
  assert.equal(bundledReport.ok, true);
  assert.equal(bundledReport.command, "doctor");
  assert.equal(bundledReport.mode, "adapter");
  assert.equal(bundledReport.summary.fail, 0);
  assert.equal(bundledReport.summary.warn, 1, "missing export_presets.cfg should be the only warning");
  const bundledChecks = Object.fromEntries(bundledReport.checks.map((check) => [check.id, check]));
  for (const id of ["node", "godot", "project", "adapter", "addon", "bridge", "replays", "git-ignore"]) {
    assert.equal(bundledChecks[id].status, "ok", `${id}: ${bundledChecks[id].message}`);
  }
  assert.equal(bundledChecks.export.status, "warn");
  assert.equal(bundledReport.capabilities.version, SERVER_VERSION);
  assert.ok(bundledReport.capabilities.features.includes("choices"));
  assert.equal(bundledReport.bridge.manifest.name, "fixture");
  assert.equal(bundledReport.bridge.protocolVersion, PROTOCOL_VERSION);
  assert.equal(bundledReport.bridge.runtime, "gdscript");
  assert.ok(bundledReport.bridge.features.includes("maxTicks"));
  assert.deepEqual(bundledReport.bridge.tools, [
    "reset",
    "observe",
    "step",
    "run_until",
    "list_scenarios",
    "save_replay",
    "load_replay",
  ]);
  assert.deepEqual(bundledReport.bridge.policies, ["chase_attack", "idle"]);
  assert.deepEqual(bundledReport.bridge.scenarios, ["idle-2s", "first-kill", "first-draft"]);

  const projectDir = tempDir("gap-doctor-addon-int-");
  writeDoctorProject(projectDir, "DoctorAddon");
  mkdirSync(join(projectDir, "Fixture"), { recursive: true });
  writeFileSync(
    join(projectDir, "Fixture", "FixtureAdapter.gd"),
    readFileSync(join(PACKAGE_ROOT, "Fixture", "FixtureAdapter.gd"), "utf8"),
  );
  const install = spawnSync(process.execPath, [BIN_PATH, "install-addon", projectDir], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(install.status, 0, install.stderr);
  const installed = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      "doctor",
      "--project",
      projectDir,
      "--adapter",
      "res://Fixture/FixtureAdapter.gd",
      "--runtime",
      "res://addons/agent_play/agent_play_bridge_main.gd",
      "--godot",
      godotPath,
      "--json",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 120000 },
  );
  assert.equal(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
  const installedReport = JSON.parse(installed.stdout);
  assert.equal(installedReport.ok, true);
  assert.equal(installedReport.summary.fail, 0);
  const installedChecks = Object.fromEntries(installedReport.checks.map((check) => [check.id, check]));
  assert.equal(installedChecks.runtime.status, "ok");
  assert.equal(installedChecks.addon.status, "ok");
  assert.match(installedChecks.addon.message, /checksums and layout match/);
  assert.equal(installedChecks.bridge.status, "ok");
  assert.match(installedChecks.bridge.message, /manifest 'fixture'/);
});

test("doctor reports actionable failures for bad Godot, target files and manifests", { timeout: 180000 }, () => {
  const godotPath = resolveGodotPath();

  const godotProject = tempDir("gap-doctor-bad-godot-");
  writeDoctorProject(godotProject, "DoctorBadGodot");
  mkdirSync(join(godotProject, "AgentPlay"), { recursive: true });
  writeFileSync(join(godotProject, "AgentPlay", "GameAdapter.gd"), "extends Node\n");
  const missingGodot = join(godotProject, "missing-godot.exe");
  const badGodot = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      "doctor",
      "--project",
      godotProject,
      "--adapter",
      "res://AgentPlay/GameAdapter.gd",
      "--godot",
      missingGodot,
      "--json",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 60000 },
  );
  assert.equal(badGodot.status, 1, badGodot.stderr);
  const badGodotReport = JSON.parse(badGodot.stdout);
  assert.equal(badGodotReport.ok, false);
  const badGodotCheck = badGodotReport.checks.find((check) => check.id === "godot");
  assert.equal(badGodotCheck.status, "fail");
  assert.match(badGodotCheck.message, /Godot executable not found/);
  assert.match(badGodotCheck.fix, /--godot/);
  assert.match(badGodotCheck.fix, /GODOT_BIN/);
  assert.match(badGodotReport.checks.find((check) => check.id === "bridge").message, /skipped/);

  const targetProject = tempDir("gap-doctor-bad-target-");
  writeDoctorProject(targetProject, "DoctorBadTarget");
  const missingAdapter = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      "doctor",
      "--project",
      targetProject,
      "--adapter",
      "res://AgentPlay/Missing.gd",
      "--godot",
      godotPath,
      "--json",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 60000 },
  );
  assert.equal(missingAdapter.status, 1, missingAdapter.stderr);
  const missingAdapterReport = JSON.parse(missingAdapter.stdout);
  assert.equal(missingAdapterReport.ok, false);
  const adapterCheck = missingAdapterReport.checks.find((check) => check.id === "adapter");
  assert.equal(adapterCheck.status, "fail");
  assert.match(adapterCheck.message, /Adapter script not found/);
  assert.match(adapterCheck.fix, /init --project|init-adapter/);
  assert.match(
    missingAdapterReport.checks.find((check) => check.id === "bridge").message,
    /skipped because earlier checks failed: adapter/,
  );

  const missingScene = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      "doctor",
      "--project",
      targetProject,
      "--bridge-scene",
      "res://AgentPlay/Bridge.tscn",
      "--godot",
      godotPath,
      "--json",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 60000 },
  );
  assert.equal(missingScene.status, 1, missingScene.stderr);
  const missingSceneReport = JSON.parse(missingScene.stdout);
  assert.equal(missingSceneReport.ok, false);
  const sceneCheck = missingSceneReport.checks.find((check) => check.id === "bridge-scene");
  assert.equal(sceneCheck.status, "fail");
  assert.match(sceneCheck.message, /Bridge scene not found/);
  assert.match(sceneCheck.fix, /Godot editor/);
  assert.match(sceneCheck.fix, /--adapter/);
  assert.match(
    missingSceneReport.checks.find((check) => check.id === "bridge").message,
    /skipped because earlier checks failed: bridge-scene/,
  );

  const manifestProject = tempDir("gap-doctor-bad-manifest-");
  writeDoctorProject(manifestProject, "DoctorBadManifest");
  mkdirSync(join(manifestProject, "Fixture"), { recursive: true });
  const fixtureSource = readFileSync(join(PACKAGE_ROOT, "Fixture", "FixtureAdapter.gd"), "utf8");
  const brokenSource = fixtureSource.replace('"protocolVersion": 1,', '"protocolVersion": 2,');
  assert.notEqual(brokenSource, fixtureSource, "fixture manifest protocolVersion line should be replaced");
  writeFileSync(join(manifestProject, "Fixture", "FixtureAdapter.gd"), brokenSource);
  const brokenManifest = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      "doctor",
      "--project",
      manifestProject,
      "--adapter",
      "res://Fixture/FixtureAdapter.gd",
      "--godot",
      godotPath,
      "--json",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 120000 },
  );
  assert.equal(brokenManifest.status, 1, brokenManifest.stderr);
  assert.equal(brokenManifest.stderr, "");
  const brokenReport = JSON.parse(brokenManifest.stdout);
  assert.equal(brokenReport.ok, false);
  const bridgeCheck = brokenReport.checks.find((check) => check.id === "bridge");
  assert.equal(bridgeCheck.status, "fail");
  assert.match(bridgeCheck.message, /protocolVersion 2|Unsupported protocolVersion/);
  assert.match(bridgeCheck.fix, /protocolVersion to 1/);
  assert.equal(brokenReport.bridge.ready, false);

  const human = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      "doctor",
      "--project",
      targetProject,
      "--adapter",
      "res://AgentPlay/Missing.gd",
      "--godot",
      godotPath,
    ],
    { encoding: "utf8", windowsHide: true, timeout: 60000 },
  );
  assert.equal(human.status, 1);
  assert.match(human.stdout, /\[fail\] Adapter:/);
  assert.match(human.stdout, /Fix: Create it with godot-agent-play init --project/);
  assert.match(human.stdout, /Doctor found failures/);
});

test("init creates a starter adapter that doctor validates", { timeout: 240000 }, () => {
  const projectDir = tempDir("gap-init-int-");
  writeDoctorProject(projectDir, "InitIntegration");
  const init = spawnSync(
    process.execPath,
    [BIN_PATH, "init", "--project", projectDir, "--client", "copilot", "--json"],
    { encoding: "utf8", windowsHide: true, timeout: 60000 },
  );
  assert.equal(init.status, 0, init.stderr);
  assert.equal(init.stderr, "");
  const initResult = JSON.parse(init.stdout);
  assert.equal(initResult.ok, true);
  assert.equal(initResult.adapterPath, "res://AgentPlay/GameAdapter.gd");
  assert.ok(existsSync(join(projectDir, "AgentPlay", "GameAdapter.gd")));
  assert.ok(existsSync(join(projectDir, "AgentPlay", "README.md")));
  assert.ok(existsSync(initResult.clientConfig.path));
  assert.equal(readFileSync(join(projectDir, ".gitignore"), "utf8"), ".agent-play/\n");

  const doctor = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      "doctor",
      "--project",
      projectDir,
      "--adapter",
      initResult.adapterPath,
      "--godot",
      resolveGodotPath(),
      "--json",
    ],
    { encoding: "utf8", windowsHide: true, timeout: 120000 },
  );
  assert.equal(doctor.status, 0, `${doctor.stdout}\n${doctor.stderr}`);
  const report = JSON.parse(doctor.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.summary.fail, 0);
  const checks = Object.fromEntries(report.checks.map((check) => [check.id, check]));
  assert.equal(checks.adapter.status, "ok");
  assert.equal(checks.bridge.status, "ok");
  assert.equal(checks["git-ignore"].status, "ok");
  assert.equal(checks.export.status, "warn");
  assert.equal(report.bridge.manifest.name, "my_game");
  assert.deepEqual(report.bridge.policies, ["idle"]);
  assert.deepEqual(report.bridge.scenarios, ["idle-2s"]);
});

test("update-addon replaces the pinned copy atomically and preserves unrelated addon folders", { timeout: 120000 }, () => {
  const projectDir = tempDir("gap-update-int-");
  writeDoctorProject(projectDir, "UpdateIntegration");
  const install = spawnSync(process.execPath, [BIN_PATH, "install-addon", projectDir], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 60000,
  });
  assert.equal(install.status, 0, install.stderr);
  const addonsDir = join(projectDir, "addons");
  mkdirSync(join(addonsDir, "other_plugin"), { recursive: true });
  writeFileSync(join(addonsDir, "other_plugin", "keep.txt"), "unrelated addon");
  const pinnedDir = join(addonsDir, "agent_play");
  writeFileSync(join(pinnedDir, "local-marker.txt"), "stale local file");
  const bridgePath = join(pinnedDir, "agent_play_bridge.gd");
  writeFileSync(bridgePath, `${readFileSync(bridgePath, "utf8")}\n# stale edit\n`);
  const manifestPath = join(pinnedDir, ADDON_MANIFEST_FILE);
  const staleManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  writeFileSync(
    manifestPath,
    `${JSON.stringify({ ...staleManifest, version: "0.0.1" }, null, 2)}\n`,
  );

  const check = spawnSync(process.execPath, [BIN_PATH, "update-addon", projectDir, "--check", "--json"], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(check.status, 1);
  const checkJson = JSON.parse(check.stdout);
  assert.equal(checkJson.ok, false);
  assert.equal(checkJson.action, "repair-needed");
  assert.ok(existsSync(join(pinnedDir, "local-marker.txt")), "--check must not modify files");

  const update = spawnSync(process.execPath, [BIN_PATH, "update-addon", projectDir, "--json"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 60000,
  });
  assert.equal(update.status, 0, `${update.stdout}\n${update.stderr}`);
  const updateJson = JSON.parse(update.stdout);
  assert.equal(updateJson.ok, true);
  assert.equal(updateJson.updated, true);
  assert.equal(updateJson.action, "updated");
  assert.equal(updateJson.before.installedVersion, "0.0.1");
  assert.equal(updateJson.before.valid, false);
  assert.equal(updateJson.installedVersion, SERVER_VERSION);
  assert.equal(updateJson.after.valid, true);
  assert.equal(updateJson.after.upToDate, true);
  assert.deepEqual(updateJson.preservedAddons, ["other_plugin"]);

  assert.ok(!existsSync(join(pinnedDir, "local-marker.txt")));
  assert.equal(
    readFileSync(bridgePath, "utf8"),
    readFileSync(join(PACKAGE_ROOT, "addons", "agent_play", "agent_play_bridge.gd"), "utf8"),
  );
  assert.equal(
    readFileSync(join(addonsDir, "other_plugin", "keep.txt"), "utf8"),
    "unrelated addon",
  );
  assert.deepEqual(readdirSync(addonsDir).sort(), ["agent_play", "other_plugin"]);
  assert.equal(JSON.parse(readFileSync(manifestPath, "utf8")).version, SERVER_VERSION);
  const inspected = inspectInstalledAddon(projectDir);
  assert.equal(inspected.valid, true);
  assert.equal(inspected.upToDate, true);

  const second = spawnSync(process.execPath, [BIN_PATH, "update-addon", projectDir, "--json"], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(second.status, 0, second.stderr);
  const secondJson = JSON.parse(second.stdout);
  assert.equal(secondJson.ok, true);
  assert.equal(secondJson.updated, false);
  assert.equal(secondJson.action, "up-to-date");
});

test("Asset Store addon archive installs in a clean Godot project and runs the fixture scenario", () => {
  const result = smokeTestAssetStore({
    tag: `v${SERVER_VERSION}`,
    godotPath: resolveGodotPath(),
  });
  assert.equal(result.tag, `v${SERVER_VERSION}`);
  assert.equal(result.version, SERVER_VERSION);
  assert.equal(result.scenario, "first-kill");
  assert.match(result.done, /^DONE .*reached=true/);
  assert.ok(result.files > 10);
});
