import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { buildClientConfig, CLI_PATH, CLIENT_NAMES, SERVER_KEY } from "../src/clients.js";
import { PROTOCOL_VERSION, SERVER_NAME, SERVER_VERSION } from "../src/protocol.js";
import { initAdapter, ScaffoldError } from "../src/scaffold.js";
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
  assert.deepEqual(defaults.godotArgs, []);

  const withGodotArgs = parseCliArgs(
    [
      "--project",
      "game",
      "--bridge-scene",
      "res://Bridge.tscn",
      "--godot-arg=--fixed-fps",
      "--godot-arg",
      "60",
      "--verbose",
    ],
    { cwd, env: {} },
  );
  assert.deepEqual(withGodotArgs.godotArgs, ["--fixed-fps", "60"]);
  assert.equal(withGodotArgs.verbose, true);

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
  for (const invalid of [["--godot-arg"], ["--godot-arg="]]) {
    assert.throws(
      () => parseCliArgs([...invalid], { cwd, env: { AGENT_PLAY_BRIDGE_SCENE: "res://B.tscn" } }),
      (error) => error instanceof CliError && /--godot-arg requires a value/.test(error.message),
    );
  }
  assert.throws(
    () => parseCliArgs(["install-addon"], { cwd, env: {} }),
    (error) => error instanceof CliError && /requires a Godot project/.test(error.message),
  );
  const install = parseCliArgs(["install-addon", "game", "--force"], { cwd, env: {} });
  assert.deepEqual(install, { command: "install-addon", projectDir: join(cwd, "game"), force: true });
});

test("cli parses the config command for every supported client", () => {
  const cwd = tempDir("gap-config-");
  for (const client of CLIENT_NAMES) {
    const parsed = parseCliArgs(
      [
        "config",
        "--client",
        client,
        "--project",
        "game",
        "--bridge-scene",
        "res://Bridge.tscn",
        "--godot",
        "/opt/godot",
        "--replays-dir",
        "replays",
        "--godot-arg=--fixed-fps",
        "--godot-arg",
        "60",
        "--node",
        "node",
      ],
      { cwd, env: {} },
    );
    assert.equal(parsed.command, "config");
    assert.equal(parsed.client, client);
    assert.equal(parsed.projectDir, join(cwd, "game"));
    assert.equal(parsed.bridgeScene, "res://Bridge.tscn");
    assert.equal(parsed.godotPath, "/opt/godot");
    assert.equal(parsed.replaysDir, join(cwd, "replays"));
    assert.deepEqual(parsed.godotArgs, ["--fixed-fps", "60"]);
    assert.equal(parsed.nodePath, "node");
  }

  const fromEnv = parseCliArgs(["config", "--client", "claude"], {
    cwd,
    env: { AGENT_PLAY_BRIDGE_SCENE: "res://EnvBridge.tscn" },
    nodePath: "custom-node",
  });
  assert.equal(fromEnv.client, "claude-code");
  assert.equal(fromEnv.projectDir, cwd);
  assert.equal(fromEnv.bridgeScene, "res://EnvBridge.tscn");
  assert.equal(fromEnv.godotPath, "");
  assert.equal(fromEnv.replaysDir, "");
  assert.deepEqual(fromEnv.godotArgs, []);
  assert.equal(fromEnv.nodePath, "custom-node");

  assert.deepEqual(parseCliArgs(["config", "--help"], { cwd, env: {} }), { command: "help" });
  assert.throws(
    () => parseCliArgs(["config", "--bridge-scene", "res://B.tscn"], { cwd, env: {} }),
    (error) => error instanceof CliError && /config requires --client/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["config", "--client", "nope", "--bridge-scene", "res://B.tscn"], { cwd, env: {} }),
    (error) => error instanceof CliError && /Unknown client 'nope'/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["config", "--client", "copilot"], { cwd, env: {} }),
    (error) => error instanceof CliError && /--bridge-scene is required/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["config", "--client", "copilot", "--bogus", "x"], { cwd, env: {} }),
    (error) => error instanceof CliError && /Unknown config option: --bogus/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["config", "copilot"], { cwd, env: {} }),
    (error) => error instanceof CliError && /Unexpected config argument: copilot/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["config", "--client"], { cwd, env: {} }),
    (error) => error instanceof CliError && /requires a value/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["config", "--client", "copilot", "--bridge-scene", "res://B.tscn", "--godot-arg"], {
      cwd,
      env: {},
    }),
    (error) => error instanceof CliError && /--godot-arg requires a value/.test(error.message),
  );
});

test("client configs serialize the right schema and escape Windows paths", () => {
  const windows = {
    projectDir: "C:\\Games\\My Game",
    bridgeScene: "res://AgentPlay/Bridge.tscn",
    godotPath: "C:\\Godot\\4.8.0mono\\Godot_v4.8-stable_mono_win64_console.exe",
    replaysDir: "C:\\Games\\My Game\\.agent-play\\replays",
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
  };
  const expectedArgs = [
    CLI_PATH,
    "--project",
    windows.projectDir,
    "--bridge-scene",
    windows.bridgeScene,
    "--godot",
    windows.godotPath,
    "--replays-dir",
    windows.replaysDir,
  ];

  for (const client of CLIENT_NAMES) {
    const config = buildClientConfig({ client, ...windows });
    assert.equal(config.client, client);
    assert.ok(config.hint.length > 0);
    if (client === "codex") {
      const expectedToml = [
        "[mcp_servers.godot-agent-play]",
        'command = "C:\\\\Program Files\\\\nodejs\\\\node.exe"',
        "args = [",
        ...expectedArgs.map((arg, index) => `  ${JSON.stringify(arg)}${index === expectedArgs.length - 1 ? "" : ","}`),
        "]",
        "",
      ].join("\n");
      assert.equal(config.format, "toml");
      assert.equal(config.text, expectedToml);
      continue;
    }
    assert.equal(config.format, "json");
    const parsed = JSON.parse(config.text);
    const key = client === "vscode" ? "servers" : "mcpServers";
    assert.deepEqual(Object.keys(parsed), [key]);
    const server = parsed[key][SERVER_KEY];
    assert.equal(server.command, windows.nodePath);
    assert.deepEqual(server.args, expectedArgs);
    const expectsType = ["copilot", "vscode", "claude-code"].includes(client);
    assert.equal(server.type, expectsType ? "stdio" : undefined);
    assert.ok(config.text.includes("C:\\\\Games\\\\My Game"));
  }

  const minimal = buildClientConfig({
    client: "cursor",
    projectDir: "/games/demo",
    bridgeScene: "res://Bridge.tscn",
    nodePath: "node",
  });
  const server = JSON.parse(minimal.text).mcpServers[SERVER_KEY];
  assert.equal(server.command, "node");
  assert.deepEqual(server.args, [
    CLI_PATH,
    "--project",
    "/games/demo",
    "--bridge-scene",
    "res://Bridge.tscn",
  ]);
  assert.equal(server.type, undefined);

  const withGodotArgs = buildClientConfig({
    client: "cursor",
    projectDir: "/games/demo",
    bridgeScene: "res://Bridge.tscn",
    godotArgs: ["--fixed-fps", "60"],
    nodePath: "node",
  });
  const withGodotArgsServer = JSON.parse(withGodotArgs.text).mcpServers[SERVER_KEY];
  assert.deepEqual(withGodotArgsServer.args, [
    CLI_PATH,
    "--project",
    "/games/demo",
    "--bridge-scene",
    "res://Bridge.tscn",
    "--godot-arg",
    "--fixed-fps",
    "--godot-arg",
    "60",
  ]);
});

test("config command prints the client config to stdout and the target hint to stderr", () => {
  const binPath = join(PACKAGE_ROOT, "mcp-server", "bin", "godot-agent-play.js");
  const projectDir = tempDir("gap-config-bin-");
  const ok = spawnSync(
    process.execPath,
    [
      binPath,
      "config",
      "--client",
      "vscode",
      "--project",
      projectDir,
      "--bridge-scene",
      "res://Fixture/FixtureBridge.tscn",
    ],
    { encoding: "utf8" },
  );
  assert.equal(ok.status, 0, ok.stderr);
  const server = JSON.parse(ok.stdout).servers[SERVER_KEY];
  assert.equal(server.type, "stdio");
  assert.equal(server.command, process.execPath);
  assert.equal(server.args[0], CLI_PATH);
  assert.equal(server.args[2], projectDir);
  assert.match(ok.stderr, /\.vscode\/mcp\.json/);

  const codex = spawnSync(
    process.execPath,
    [
      binPath,
      "config",
      "--client",
      "codex",
      "--project",
      projectDir,
      "--bridge-scene",
      "res://Fixture/FixtureBridge.tscn",
      "--node",
      "node",
    ],
    { encoding: "utf8" },
  );
  assert.equal(codex.status, 0, codex.stderr);
  assert.match(codex.stdout, /^\[mcp_servers\.godot-agent-play\]\ncommand = "node"\n/);
  assert.match(codex.stderr, /\.codex\/config\.toml/);

  const failed = spawnSync(
    process.execPath,
    [binPath, "config", "--client", "nope", "--bridge-scene", "res://B.tscn"],
    { encoding: "utf8" },
  );
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Unknown client 'nope'/);
});

test("cli parses init-adapter options and rejects invalid invocations", () => {
  const cwd = tempDir("gap-init-");
  assert.deepEqual(parseCliArgs(["init-adapter", "game"], { cwd, env: {} }), {
    command: "init-adapter",
    projectDir: join(cwd, "game"),
    name: "GameAdapter",
    force: false,
  });
  assert.deepEqual(
    parseCliArgs(["init-adapter", "game", "--name", "PlayerAdapter", "--force"], { cwd, env: {} }),
    {
      command: "init-adapter",
      projectDir: join(cwd, "game"),
      name: "PlayerAdapter",
      force: true,
    },
  );
  assert.equal(
    parseCliArgs(["init-adapter", "--name=PlayerAdapter", "game"], { cwd, env: {} }).name,
    "PlayerAdapter",
  );
  assert.deepEqual(parseCliArgs(["init-adapter", "--help"], { cwd, env: {} }), { command: "help" });

  assert.throws(
    () => parseCliArgs(["init-adapter"], { cwd, env: {} }),
    (error) => error instanceof CliError && /requires a Godot project/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["init-adapter", "game", "--bogus"], { cwd, env: {} }),
    (error) => error instanceof CliError && /Unknown init-adapter option: --bogus/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["init-adapter", "a", "b"], { cwd, env: {} }),
    (error) => error instanceof CliError && /Unexpected argument: b/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["init-adapter", "game", "--name"], { cwd, env: {} }),
    (error) => error instanceof CliError && /Option --name requires/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["init-adapter", "game", "--name", "--force"], { cwd, env: {} }),
    (error) => error instanceof CliError && /Option --name requires/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["init-adapter", "game", "--name="], { cwd, env: {} }),
    (error) => error instanceof CliError && /Option --name requires/.test(error.message),
  );
});

test("init-adapter writes the adapter scaffold and refuses overwrite without force", () => {
  const projectDir = tempDir("gap-scaffold-");
  writeFileSync(join(projectDir, "project.godot"), "config_version=5\n");
  const result = initAdapter({ projectDir, name: "PlayerAdapter", force: false });
  assert.equal(result.className, "PlayerAdapter");
  assert.equal(result.namespace, "AgentPlayAdapter");
  assert.equal(result.targetDir, join(projectDir, "AgentPlay"));
  assert.equal(result.bridgeScene, "res://AgentPlay/Bridge.tscn");
  assert.equal(result.adapterScriptPath, "res://AgentPlay/PlayerAdapter.cs");
  assert.deepEqual(readdirSync(result.targetDir).sort(), [
    "PlayerAdapter.cs",
    "PlayerAdapterActionJson.cs",
    "PlayerAdapterManifest.cs",
    "README.md",
  ]);
  for (const file of result.files) {
    const text = readFileSync(file, "utf8");
    assert.ok(text.length > 0);
    assert.ok(!text.includes("\r"), `${file} should use LF line endings`);
  }

  const adapter = readFileSync(join(result.targetDir, "PlayerAdapter.cs"), "utf8");
  assert.match(adapter, /public partial class PlayerAdapter : Node, IAgentPlayAdapter/);
  assert.match(adapter, /public string NormalizeAction\(string actionJson\)/);
  assert.match(adapter, /public void ApplyAction\(string normalizedActionJson\)/);
  assert.match(adapter, /public AgentPlayObservation Observe\(long tick\)/);
  assert.match(adapter, /public IAgentPlayPolicy CreatePolicy\(string name, string\? optionsJson\)/);
  assert.match(adapter, /public override void _PhysicsProcess\(double delta\)/);
  assert.match(adapter, /\/\/ TODO: reset all gameplay state/);
  assert.match(adapter, /ProcessMode = ProcessModeEnum\.Pausable/);

  const manifest = readFileSync(join(result.targetDir, "PlayerAdapterManifest.cs"), "utf8");
  assert.match(manifest, /private const string ActionSchema = """/);
  assert.match(manifest, /private const string ObservationSchema = """/);
  assert.match(manifest, /new\("state", AgentPlayMetricKind\.Text/);
  assert.match(manifest, /new\("time", AgentPlayMetricKind\.Number/);
  assert.match(manifest, /new\("idle",/);
  assert.match(manifest, /"idle-2s"/);
  assert.match(manifest, /defaultPolicy: "idle"/);

  const readme = readFileSync(join(result.targetDir, "README.md"), "utf8");
  assert.match(readme, /res:\/\/addons\/agent_play\/Godot\/AgentPlayBridge\.cs/);
  assert.match(readme, /res:\/\/AgentPlay\/PlayerAdapter\.cs/);
  assert.match(readme, /res:\/\/AgentPlay\/Bridge\.tscn/);
  assert.match(readme, /--fixed-fps 60/);
  assert.match(readme, /save_replay/);
  assert.match(readme, /firstDifference: null/);

  const adapterPath = join(result.targetDir, "PlayerAdapter.cs");
  writeFileSync(adapterPath, "// local edit");
  assert.throws(
    () => initAdapter({ projectDir, name: "PlayerAdapter", force: false }),
    (error) => error instanceof ScaffoldError && /--force/.test(error.message),
  );
  assert.equal(readFileSync(adapterPath, "utf8"), "// local edit");
  initAdapter({ projectDir, name: "PlayerAdapter", force: true });
  assert.match(readFileSync(adapterPath, "utf8"), /class PlayerAdapter/);

  const defaultProject = tempDir("gap-scaffold-default-");
  writeFileSync(join(defaultProject, "project.godot"), "config_version=5\n");
  const defaultResult = initAdapter({ projectDir: defaultProject });
  assert.equal(defaultResult.className, "GameAdapter");
  assert.ok(existsSync(join(defaultProject, "AgentPlay", "GameAdapter.cs")));
});

test("init-adapter validates the project and the C# class name", () => {
  const notProject = tempDir("gap-scaffold-empty-");
  assert.throws(
    () => initAdapter({ projectDir: notProject }),
    (error) => error instanceof ScaffoldError && /Not a Godot project/.test(error.message),
  );
  const projectDir = tempDir("gap-scaffold-invalid-");
  writeFileSync(join(projectDir, "project.godot"), "config_version=5\n");
  for (const name of ["1Bad", "Bad Name", "class", ""]) {
    assert.throws(
      () => initAdapter({ projectDir, name }),
      (error) => error instanceof ScaffoldError && /Invalid adapter class name/.test(error.message),
    );
  }
  assert.ok(!existsSync(join(projectDir, "AgentPlay")));
});

test("init-adapter command prints next steps and exits non-zero on errors", () => {
  const binPath = join(PACKAGE_ROOT, "mcp-server", "bin", "godot-agent-play.js");
  const projectDir = tempDir("gap-scaffold-bin-");
  writeFileSync(join(projectDir, "project.godot"), "config_version=5\n");
  const ok = spawnSync(
    process.execPath,
    [binPath, "init-adapter", projectDir, "--name", "MyAdapter"],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Created MyAdapter adapter scaffold/);
  assert.match(ok.stdout, /AgentPlayBridge\.cs/);
  assert.match(ok.stdout, /res:\/\/AgentPlay\/Bridge\.tscn/);
  assert.ok(existsSync(join(projectDir, "AgentPlay", "MyAdapter.cs")));

  const again = spawnSync(
    process.execPath,
    [binPath, "init-adapter", projectDir, "--name", "MyAdapter"],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(again.status, 1);
  assert.match(again.stderr, /--force/);

  const notProject = tempDir("gap-scaffold-bin-empty-");
  const failed = spawnSync(process.execPath, [binPath, "init-adapter", notProject], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /Not a Godot project/);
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
