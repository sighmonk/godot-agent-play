import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { PACKAGE_ROOT, resolveGodotPath } from "../src/cli.js";
import { buildClientConfig, CLI_PATH, CLIENT_NAMES, SERVER_KEY } from "../src/clients.js";
import { PROTOCOL_VERSION, SERVER_NAME, SERVER_VERSION } from "../src/protocol.js";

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

function startBridgeProcess(command, commandArgs, cwd) {
  const child = spawn(command, commandArgs, {
    cwd,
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
    assert.match(runUntilTool.description, /state \(text: Run state: Running or Paused\.\)/);
    assert.match(runUntilTool.description, /time \(number: Simulated seconds elapsed while running\.\)/);

    const scenarioResult = await okTool(client, "list_scenarios");
    assert.deepEqual(
      scenarioResult.scenarios.map((scenario) => scenario.id),
      ["idle-2s", "first-kill"],
    );
    assert.equal(scenarioResult.scenarios[0].seed, 24301);
    assert.equal(scenarioResult.scenarios[0].policy, "idle");
    assert.equal(scenarioResult.scenarios[1].policy, "chase_attack");
    assert.deepEqual(scenarioResult.scenarios[1].options, { stopDistance: 0.5 });

    const reset = await okTool(client, "reset", { seed: 24301 });
    assert.equal(reset.seed, 24301);
    assert.equal(reset.tick, 0);
    assert.equal(reset.observation.schemaVersion, 1);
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
    assert.ok(Array.isArray(killRun.observations));
    assert.equal(killRun.observations.length, killRun.ticksRun);
    assert.deepEqual(killRun.observations.at(-1), killRun.observation);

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
    const savedPath = join(replaysDir, "partial-run.json");
    assert.ok(existsSync(savedPath));
    const savedFile = JSON.parse(readFileSync(savedPath, "utf8"));
    assert.equal(savedFile.schemaVersion, 1);
    assert.equal(savedFile.seed, 24301);
    assert.equal(savedFile.ticks, saved.ticks);
    assert.equal(savedFile.inputs.length, saved.ticks);
    assert.equal(savedFile.observations.length, saved.ticks + 1);

    const loaded = await okTool(client, "load_replay", { name: "partial-run" });
    assert.equal(loaded.matches, true);
    assert.equal(loaded.firstDifference, null);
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
    const reloaded = await okTool(client, "load_replay", { name: "kill-run" });
    assert.equal(reloaded.matches, true);

    const killPath = join(replaysDir, "kill-run.json");
    const tampered = JSON.parse(readFileSync(killPath, "utf8"));
    tampered.observations[0] = { tampered: true };
    writeFileSync(join(replaysDir, "tampered.json"), JSON.stringify(tampered));
    const tamperedLoad = await okTool(client, "load_replay", { name: "tampered" });
    assert.equal(tamperedLoad.matches, false);
    assert.equal(tamperedLoad.firstDifference.tick, 0);
    assert.match(tamperedLoad.firstDifference.expected, /"tampered":true/);
    assert.match(tamperedLoad.firstDifference.actual, /"seed":24301/);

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
    assert.equal(replay.schemaVersion, 1);
    assert.equal(replay.seed, 1);
    assert.equal(replay.ticks, run.ticksRun);
    assert.equal(replay.inputs.length, replay.ticks);
    assert.equal(replay.observations.length, replay.ticks + 1);

    bridge.send({ id: 5, cmd: "replay_verify", replay: replayResponse.replay });
    const verify = await bridge.waitFor((message) => message.id === 5, 120000);
    assert.equal(verify.ok, true);
    assert.equal(verify.matches, true);
    assert.equal(verify.firstDifference, null);
    assert.equal(verify.observation.tick, replay.ticks);
    assert.equal(bridge.stderr(), "");
  } finally {
    await bridge.close();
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
    assert.deepEqual(scenarios.scenarios.map((scenario) => scenario.id), ["idle-2s", "first-kill"]);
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
    assert.equal(replayResponse.seed, 7);
    assert.equal(replayResponse.ticks, 1);
    const replay = JSON.parse(replayResponse.replay);
    assert.equal(replay.schemaVersion, 1);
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
      { cmd: "replay_verify", replay: JSON.stringify({ ...replayBase, schemaVersion: 2 }) },
      /^Invalid replay: Unsupported replay schemaVersion 2; expected 1\./,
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
      ticks: 7201,
      inputs: Array.from({ length: 7201 }, () => ({})),
      observations: Array.from({ length: 7202 }, () => ({})),
    });
    await expectError(
      91,
      { cmd: "replay_verify", replay: oversizedReplay },
      /^Invalid replay: Replay has 7201 inputs; at most 7200 are supported\./,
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
    assert.equal(scenarios.scenarios.length, 2);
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