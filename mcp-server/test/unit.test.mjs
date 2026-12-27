import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  CliError,
  PACKAGE_ROOT,
  installAddon,
  parseCliArgs,
  resolveGodotPath,
} from "../src/cli.js";
import { PROTOCOL_VERSION, SERVER_NAME, SERVER_VERSION } from "../src/protocol.js";
import { buildTools, validateManifest } from "../src/server.js";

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

test("cli parses server options, env defaults and help", () => {
  const cwd = tempDir("gap-cli-");
  const parsed = parseCliArgs(
    [
      "--project",
      "game",
      "--godot",
      "/opt/godot",
      "--bridge-scene",
      "res://Bridge.tscn",
      "--replays-dir",
      "replays",
      "--verbose",
    ],
    { cwd, env: {} },
  );
  assert.equal(parsed.command, "serve");
  assert.equal(parsed.projectDir, join(cwd, "game"));
  assert.equal(parsed.godotPath, "/opt/godot");
  assert.equal(parsed.bridgeScene, "res://Bridge.tscn");
  assert.equal(parsed.replaysDir, join(cwd, "replays"));
  assert.equal(parsed.verbose, true);

  const fromEnv = parseCliArgs(["--project", "game"], {
    cwd,
    env: {
      AGENT_PLAY_BRIDGE_SCENE: "res://EnvBridge.tscn",
      AGENT_PLAY_REPLAYS_DIR: "env-replays",
      GODOT_BIN: "env-godot",
    },
  });
  assert.equal(fromEnv.godotPath, "env-godot");
  assert.equal(fromEnv.bridgeScene, "res://EnvBridge.tscn");
  assert.equal(fromEnv.replaysDir, join(cwd, "env-replays"));
  assert.equal(fromEnv.godotPath, "env-godot");
  assert.equal(fromEnv.projectDir, join(cwd, "game"));

  const defaults = parseCliArgs([], {
    cwd,
    env: { AGENT_PLAY_BRIDGE_SCENE: "res://Default.tscn", GODOT_BIN: "godot-env" },
  });
  assert.equal(defaults.command, "serve");
  assert.equal(defaults.projectDir, cwd);
  assert.equal(defaults.godotPath, "godot-env");
  assert.equal(defaults.bridgeScene, "res://Default.tscn");
  assert.equal(defaults.replaysDir, join(cwd, ".agent-play", "replays"));

  assert.deepEqual(parseCliArgs(["--help"], { cwd, env: {} }), { command: "help" });
  assert.deepEqual(parseCliArgs(["--version"], { cwd, env: {} }), { command: "version" });
});

test("cli rejects missing bridge scene and invalid install invocation", () => {
  const cwd = tempDir("gap-cli-errors-");
  assert.throws(
    () => parseCliArgs(["--project", "game"], { cwd, env: {} }),
    (error) => error instanceof CliError && /--bridge-scene is required/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["--unknown"], { cwd, env: { AGENT_PLAY_BRIDGE_SCENE: "res://B.tscn" } }),
    (error) => error instanceof CliError && /Unknown argument/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["--project"], { cwd, env: {} }),
    (error) => error instanceof CliError && /requires a value/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["install-addon"], { cwd, env: {} }),
    (error) => error instanceof CliError && /requires a Godot project/.test(error.message),
  );
  const install = parseCliArgs(["install-addon", "game", "--force"], { cwd, env: {} });
  assert.deepEqual(install, { command: "install-addon", projectDir: join(cwd, "game"), force: true });
});

test("resolveGodotPath prefers environment variables then the platform fallback", () => {
  assert.equal(
    resolveGodotPath({
      env: { GODOT_PATH: "from-path", GODOT: "from-godot" },
      platform: "linux",
      existsSync: () => true,
    }),
    "from-path",
  );
  assert.equal(
    resolveGodotPath({ env: { GODOT_BIN: "from-bin", GODOT_PATH: "from-path" }, platform: "linux" }),
    "from-bin",
  );
  assert.equal(
    resolveGodotPath({ env: {}, platform: "linux", existsSync: () => true }),
    "godot",
  );
  assert.equal(
    resolveGodotPath({
      env: {},
      platform: "win32",
      existsSync: (path) => path.endsWith("Godot_v4.8-stable_mono_win64_console.exe"),
    }),
    "C:\\Godot\\4.8.0mono\\Godot_v4.8-stable_mono_win64_console.exe",
  );
});

test("install-addon copies the addon, refuses overwrite and supports force", () => {
  const projectDir = tempDir("gap-install-");
  writeFileSync(join(projectDir, "project.godot"), "config_version=5\n");
  const result = installAddon({ projectDir, force: false });
  assert.equal(result.target, join(projectDir, "addons", "agent_play"));
  assert.ok(existsSync(join(result.target, "Core", "AgentPlayAdapter.cs")));
  assert.ok(existsSync(join(result.target, "Godot", "AgentPlayBridge.cs")));
  assert.ok(existsSync(join(result.target, "Core", "AgentPlayProtocol.cs.uid")));
  assert.ok(existsSync(join(PACKAGE_ROOT, "addons", "agent_play", "Core", "AgentPlayProtocol.cs")));

  writeFileSync(join(projectDir, "addons", "agent_play", "local-marker.txt"), "stale");
  assert.throws(
    () => installAddon({ projectDir, force: false }),
    (error) => error instanceof CliError && /--force/.test(error.message),
  );
  assert.ok(existsSync(join(projectDir, "addons", "agent_play", "local-marker.txt")));

  installAddon({ projectDir, force: true });
  assert.ok(!existsSync(join(projectDir, "addons", "agent_play", "local-marker.txt")));
  assert.ok(existsSync(join(projectDir, "addons", "agent_play", "Core", "AgentPlayAdapter.cs")));

  const notProject = tempDir("gap-install-empty-");
  assert.throws(
    () => installAddon({ projectDir: notProject, force: false }),
    (error) => error instanceof CliError && /Not a Godot project/.test(error.message),
  );
});

const FIXTURE_MANIFEST = {
  protocolVersion: PROTOCOL_VERSION,
  name: "fixture",
  description: "Fixture adapter.",
  observationSchemaVersion: 1,
  defaultPolicy: "chase_attack",
  actionSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      moveX: { type: "number" },
      moveZ: { type: "number" },
      attack: { type: "boolean" },
      pause: { type: "boolean" },
    },
  },
  observationSchema: { type: "object" },
  metrics: [
    { name: "state", kind: "text", description: "Run state." },
    { name: "time", kind: "number", description: "Simulated seconds." },
  ],
  policies: [
    {
      name: "chase_attack",
      description: "Chase and attack.",
      optionsSchema: {
        type: "object",
        properties: { stopDistance: { type: "number" } },
      },
    },
    { name: "idle", description: "Stand still." },
  ],
  scenarios: [
    {
      id: "idle-2s",
      description: "Stand still.",
      seed: 24301,
      policy: "idle",
      condition: "time >= 2 or state != \"Running\"",
      timeoutMs: 5000,
    },
  ],
};

test("validateManifest accepts a bridge manifest and rejects invalid shapes", () => {
  assert.equal(validateManifest(FIXTURE_MANIFEST), FIXTURE_MANIFEST);
  assert.throws(() => validateManifest(null), /invalid manifest/);
  assert.throws(
    () => validateManifest({ ...FIXTURE_MANIFEST, protocolVersion: 2 }),
    /protocolVersion 2 is not supported/,
  );
  assert.throws(() => validateManifest({ ...FIXTURE_MANIFEST, actionSchema: [] }), /actionSchema/);
  assert.throws(() => validateManifest({ ...FIXTURE_MANIFEST, metrics: null }), /metrics/);
  assert.throws(
    () => validateManifest({ ...FIXTURE_MANIFEST, metrics: [{ name: "m", kind: "bool" }] }),
    /invalid kind/,
  );
  assert.throws(
    () => validateManifest({ ...FIXTURE_MANIFEST, policies: [{ description: "no name" }] }),
    /invalid policy/,
  );
  assert.throws(
    () => validateManifest({ ...FIXTURE_MANIFEST, scenarios: [{ id: "" }] }),
    /invalid scenario/,
  );
});

test("buildTools exposes the generic tool set driven by the manifest", () => {
  const tools = buildTools(FIXTURE_MANIFEST);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["reset", "observe", "step", "run_until", "list_scenarios", "save_replay", "load_replay"],
  );
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

  assert.equal(byName.reset.inputSchema.properties.seed.maximum, Number.MAX_SAFE_INTEGER);
  assert.equal(byName.observe.inputSchema.properties && Object.keys(byName.observe.inputSchema.properties).length, 0);

  const step = byName.step.inputSchema;
  assert.equal(step.properties.actions.oneOf.length, 2);
  assert.equal(step.properties.actions.oneOf[0], FIXTURE_MANIFEST.actionSchema);
  assert.equal(step.properties.actions.oneOf[1].items, FIXTURE_MANIFEST.actionSchema);
  assert.equal(step.properties.actions.oneOf[1].maxItems, 1200);

  const runUntil = byName.run_until;
  assert.deepEqual(runUntil.inputSchema.properties.policy.enum, ["chase_attack", "idle"]);
  assert.equal(runUntil.inputSchema.properties.options.type, "object");
  assert.equal(runUntil.inputSchema.properties.timeoutMs.minimum, 100);
  assert.equal(runUntil.inputSchema.properties.timeoutMs.maximum, 60000);
  assert.deepEqual(runUntil.inputSchema.required, ["condition"]);
  assert.match(runUntil.description, /state \(text: Run state\.\)/);
  assert.match(runUntil.description, /time \(number: Simulated seconds\.\)/);
  assert.match(runUntil.description, /chase_attack: Chase and attack\./);
  assert.match(runUntil.description, /stopDistance/);
  assert.match(runUntil.description, /Default policy: chase_attack\./);

  assert.match(byName.step.description, /Fields: moveX, moveZ, attack, pause\./);
  assert.match(byName.observe.description, /observation schema version 1/);
  assert.equal(byName.save_replay.inputSchema.properties.name.pattern, "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$");
  assert.equal(byName.save_replay.inputSchema.required[0], "name");
  assert.equal(byName.load_replay.inputSchema.required[0], "name");
});

test("buildTools works without policies and reports the missing default", () => {
  const tools = buildTools({
    ...FIXTURE_MANIFEST,
    policies: [],
    defaultPolicy: null,
  });
  const runUntil = tools.find((tool) => tool.name === "run_until");
  assert.equal(runUntil.inputSchema.properties.policy, undefined);
  assert.equal(runUntil.inputSchema.properties.options, undefined);
  assert.match(runUntil.description, /No policies declared\./);
  assert.match(runUntil.description, /No default policy\./);
});

test("package manifest names the CLI and protocol constants stay aligned", () => {
  const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8"));
  assert.equal(pkg.name, SERVER_NAME);
  assert.equal(pkg.version, SERVER_VERSION);
  assert.equal(pkg.bin["godot-agent-play"], "mcp-server/bin/godot-agent-play.js");
  assert.equal(pkg.type, "module");
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes("addons/agent_play"));
});
