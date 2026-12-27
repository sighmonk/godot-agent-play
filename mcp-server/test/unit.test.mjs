import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  CliError,
  PACKAGE_ROOT,
  formatInstallInstructions,
  installAddon,
  parseCliArgs,
  resolveGodotPath,
} from "../src/cli.js";
import { buildClientConfig, CLI_PATH, CLIENT_NAMES, SERVER_KEY } from "../src/clients.js";
import { PROTOCOL_VERSION, SERVER_NAME, SERVER_VERSION } from "../src/protocol.js";
import { initAdapter, ScaffoldError } from "../src/scaffold.js";
import { buildTools, validateManifest } from "../src/server.js";
import {
  diffReplays,
  formatHumanReport,
  formatJUnitReport,
  runScenarios,
  runTestCommand,
  selectScenarios,
  TestRunnerError,
} from "../src/test-runner.js";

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
      "--adapter",
      "res://AgentPlay/GameAdapter.gd",
      "--runtime",
      "res://addons/agent_play/agent_play_bridge_main.gd",
      "--replays-dir",
      "replays",
      "--verbose",
    ],
    { cwd, env: {} },
  );
  assert.equal(parsed.command, "serve");
  assert.equal(parsed.projectDir, join(cwd, "game"));
  assert.equal(parsed.godotPath, "/opt/godot");
  assert.equal(parsed.adapterPath, "res://AgentPlay/GameAdapter.gd");
  assert.equal(parsed.runtimePath, "res://addons/agent_play/agent_play_bridge_main.gd");
  assert.equal(parsed.bridgeScene, "");
  assert.equal(parsed.replaysDir, join(cwd, "replays"));
  assert.equal(parsed.verbose, true);

  const fromEnv = parseCliArgs(["--project", "game"], {
    cwd,
    env: {
      AGENT_PLAY_ADAPTER: "res://AgentPlay/EnvAdapter.gd",
      AGENT_PLAY_REPLAYS_DIR: "env-replays",
      GODOT_BIN: "env-godot",
    },
  });
  assert.equal(fromEnv.godotPath, "env-godot");
  assert.equal(fromEnv.adapterPath, "res://AgentPlay/EnvAdapter.gd");
  assert.equal(fromEnv.runtimePath, "");
  assert.equal(fromEnv.replaysDir, join(cwd, "env-replays"));
  assert.equal(fromEnv.projectDir, join(cwd, "game"));

  const defaults = parseCliArgs([], {
    cwd,
    env: {
      AGENT_PLAY_ADAPTER: "res://AgentPlay/Default.gd",
      AGENT_PLAY_RUNTIME: "res://addons/agent_play/agent_play_bridge_main.gd",
      GODOT_BIN: "godot-env",
    },
  });
  assert.equal(defaults.command, "serve");
  assert.equal(defaults.projectDir, cwd);
  assert.equal(defaults.godotPath, "godot-env");
  assert.equal(defaults.adapterPath, "res://AgentPlay/Default.gd");
  assert.equal(defaults.runtimePath, "res://addons/agent_play/agent_play_bridge_main.gd");
  assert.equal(defaults.replaysDir, join(cwd, ".agent-play", "replays"));
  assert.deepEqual(defaults.godotArgs, []);

  const sceneMode = parseCliArgs(["--bridge-scene", "res://AgentPlay/Bridge.tscn"], {
    cwd,
    env: {},
  });
  assert.equal(sceneMode.bridgeScene, "res://AgentPlay/Bridge.tscn");
  assert.equal(sceneMode.adapterPath, "");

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

test("cli rejects invalid bridge selection and install invocations", () => {
  const cwd = tempDir("gap-cli-errors-");
  assert.throws(
    () => parseCliArgs(["--project", "game"], { cwd, env: {} }),
    (error) => error instanceof CliError && /Provide --adapter/.test(error.message),
  );
  assert.throws(
    () =>
      parseCliArgs(
        [
          "--adapter",
          "res://AgentPlay/GameAdapter.gd",
          "--bridge-scene",
          "res://AgentPlay/Bridge.tscn",
        ],
        { cwd, env: {} },
      ),
    (error) => error instanceof CliError && /mutually exclusive/.test(error.message),
  );
  assert.throws(
    () =>
      parseCliArgs(
        [
          "--adapter",
          "res://AgentPlay/GameAdapter.gd",
          "--runtime",
          "res://addons/agent_play/agent_play_bridge_main.gd",
          "--bridge-scene",
          "res://AgentPlay/Bridge.tscn",
        ],
        { cwd, env: {} },
      ),
    (error) => error instanceof CliError && /mutually exclusive|only valid with --adapter/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["--runtime", "res://addons/agent_play/agent_play_bridge_main.gd"], { cwd, env: {} }),
    (error) => error instanceof CliError && /--runtime requires --adapter/.test(error.message),
  );
  assert.throws(
    () =>
      parseCliArgs(["--adapter", "AgentPlay/GameAdapter.gd"], { cwd, env: {} }),
    (error) => error instanceof CliError && /--adapter must be a res:\/\/ path/.test(error.message),
  );
  assert.throws(
    () =>
      parseCliArgs(
        [
          "--adapter",
          "res://AgentPlay/GameAdapter.gd",
          "--runtime",
          "addons/agent_play/agent_play_bridge_main.gd",
        ],
        { cwd, env: {} },
      ),
    (error) => error instanceof CliError && /--runtime must be a res:\/\/ path/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["--unknown"], { cwd, env: { AGENT_PLAY_ADAPTER: "res://Adapter.gd" } }),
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
        "--adapter",
        "res://AgentPlay/GameAdapter.gd",
        "--runtime",
        "res://addons/agent_play/agent_play_bridge_main.gd",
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
    assert.equal(parsed.adapterPath, "res://AgentPlay/GameAdapter.gd");
    assert.equal(parsed.runtimePath, "res://addons/agent_play/agent_play_bridge_main.gd");
    assert.equal(parsed.bridgeScene, "");
    assert.equal(parsed.godotPath, "/opt/godot");
    assert.equal(parsed.replaysDir, join(cwd, "replays"));
    assert.deepEqual(parsed.godotArgs, ["--fixed-fps", "60"]);
    assert.equal(parsed.nodePath, "node");
  }

  const fromEnv = parseCliArgs(["config", "--client", "claude"], {
    cwd,
    env: { AGENT_PLAY_ADAPTER: "res://AgentPlay/EnvAdapter.gd" },
    nodePath: "custom-node",
  });
  assert.equal(fromEnv.client, "claude-code");
  assert.equal(fromEnv.projectDir, cwd);
  assert.equal(fromEnv.adapterPath, "res://AgentPlay/EnvAdapter.gd");
  assert.equal(fromEnv.runtimePath, "");
  assert.equal(fromEnv.bridgeScene, "");
  assert.equal(fromEnv.godotPath, "");
  assert.equal(fromEnv.replaysDir, "");
  assert.deepEqual(fromEnv.godotArgs, []);
  assert.equal(fromEnv.nodePath, "custom-node");

  const sceneConfig = parseCliArgs(["config", "--client", "cursor", "--bridge-scene", "res://Bridge.tscn"], {
    cwd,
    env: {},
  });
  assert.equal(sceneConfig.bridgeScene, "res://Bridge.tscn");
  assert.equal(sceneConfig.adapterPath, "");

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
    (error) => error instanceof CliError && /Provide --adapter/.test(error.message),
  );
  assert.throws(
    () =>
      parseCliArgs(
        ["config", "--client", "copilot", "--adapter", "res://A.gd", "--bridge-scene", "res://B.tscn"],
        { cwd, env: {} },
      ),
    (error) => error instanceof CliError && /mutually exclusive/.test(error.message),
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
    adapterPath: "res://AgentPlay/GameAdapter.gd",
    runtimePath: "res://addons/agent_play/agent_play_bridge_main.gd",
    godotPath: "C:\\Godot\\4.8.0mono\\Godot_v4.8-stable_mono_win64_console.exe",
    replaysDir: "C:\\Games\\My Game\\.agent-play\\replays",
    nodePath: "C:\\Program Files\\nodejs\\node.exe",
  };
  const expectedArgs = [
    CLI_PATH,
    "--project",
    windows.projectDir,
    "--adapter",
    windows.adapterPath,
    "--runtime",
    windows.runtimePath,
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
    adapterPath: "res://AgentPlay/GameAdapter.gd",
    nodePath: "node",
  });
  const server = JSON.parse(minimal.text).mcpServers[SERVER_KEY];
  assert.equal(server.command, "node");
  assert.deepEqual(server.args, [
    CLI_PATH,
    "--project",
    "/games/demo",
    "--adapter",
    "res://AgentPlay/GameAdapter.gd",
  ]);
  assert.equal(server.type, undefined);

  const sceneMode = buildClientConfig({
    client: "cursor",
    projectDir: "/games/demo",
    bridgeScene: "res://AgentPlay/Bridge.tscn",
    nodePath: "node",
  });
  assert.deepEqual(JSON.parse(sceneMode.text).mcpServers[SERVER_KEY].args, [
    CLI_PATH,
    "--project",
    "/games/demo",
    "--bridge-scene",
    "res://AgentPlay/Bridge.tscn",
  ]);

  const withGodotArgs = buildClientConfig({
    client: "cursor",
    projectDir: "/games/demo",
    adapterPath: "res://AgentPlay/GameAdapter.gd",
    godotArgs: ["--fixed-fps", "60"],
    nodePath: "node",
  });
  const withGodotArgsServer = JSON.parse(withGodotArgs.text).mcpServers[SERVER_KEY];
  assert.deepEqual(withGodotArgsServer.args, [
    CLI_PATH,
    "--project",
    "/games/demo",
    "--adapter",
    "res://AgentPlay/GameAdapter.gd",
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
      "--adapter",
      "res://AgentPlay/GameAdapter.gd",
    ],
    { encoding: "utf8" },
  );
  assert.equal(ok.status, 0, ok.stderr);
  const server = JSON.parse(ok.stdout).servers[SERVER_KEY];
  assert.equal(server.type, "stdio");
  assert.equal(server.command, process.execPath);
  assert.equal(server.args[0], CLI_PATH);
  assert.equal(server.args[2], projectDir);
  assert.equal(server.args[4], "res://AgentPlay/GameAdapter.gd");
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
      "--adapter",
      "res://AgentPlay/GameAdapter.gd",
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
    [binPath, "config", "--client", "nope", "--adapter", "res://AgentPlay/GameAdapter.gd"],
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

test("init-adapter writes the GDScript adapter scaffold and refuses overwrite without force", () => {
  const projectDir = tempDir("gap-scaffold-");
  writeFileSync(join(projectDir, "project.godot"), "config_version=5\n");
  const result = initAdapter({ projectDir, name: "PlayerAdapter", force: false });
  assert.equal(result.className, "PlayerAdapter");
  assert.equal(result.targetDir, join(projectDir, "AgentPlay"));
  assert.equal(result.adapterPath, "res://AgentPlay/PlayerAdapter.gd");
  assert.deepEqual(readdirSync(result.targetDir).sort(), ["PlayerAdapter.gd", "README.md"]);
  for (const file of result.files) {
    const text = readFileSync(file, "utf8");
    assert.ok(text.length > 0);
    assert.ok(!text.includes("\r"), `${file} should use LF line endings`);
  }

  const adapter = readFileSync(join(result.targetDir, "PlayerAdapter.gd"), "utf8");
  assert.match(adapter, /^extends Node\n/);
  assert.match(adapter, /func get_manifest\(\) -> Dictionary:/);
  assert.match(adapter, /func is_run_active\(\) -> bool:/);
  assert.match(adapter, /func start_run\(run_seed: int\) -> void:/);
  assert.match(adapter, /func normalize_action\(action_json: String\) -> Dictionary:/);
  assert.match(adapter, /func apply_action\(normalized_action_json: String\) -> void:/);
  assert.match(adapter, /func observe\(tick: int\) -> Dictionary:/);
  assert.match(adapter, /func create_policy\(policy_name: String, options_json\) -> Dictionary:/);
  assert.match(adapter, /func _physics_process\(_delta: float\) -> void:/);
  assert.match(adapter, /# TODO: reset all gameplay state deterministically/);
  assert.match(adapter, /Node\.PROCESS_MODE_PAUSABLE/);
  assert.ok(!adapter.includes("using Godot"), "scaffold must be standalone GDScript");

  assert.match(adapter, /"name": "my_game"/);
  assert.match(adapter, /"actionSchema": JSON\.parse_string\(ACTION_SCHEMA\)/);
  assert.match(adapter, /"observationSchema": JSON\.parse_string\(OBSERVATION_SCHEMA\)/);
  assert.match(adapter, /"name": "state", "kind": "text"/);
  assert.match(adapter, /"name": "time", "kind": "number"/);
  assert.match(adapter, /"name": "idle"/);
  assert.match(adapter, /"id": "idle-2s"/);
  assert.match(adapter, /"defaultPolicy": "idle"/);

  const readme = readFileSync(join(result.targetDir, "README.md"), "utf8");
  assert.match(readme, /--adapter res:\/\/AgentPlay\/PlayerAdapter\.gd/);
  assert.match(readme, /agent_play_bridge_main\.gd/);
  assert.match(readme, /res:\/\/addons\/agent_play\/agent_play_bridge\.gd/);
  assert.match(readme, /res:\/\/AgentPlay\/Bridge\.tscn/);
  assert.match(readme, /agent_play_runner_main\.gd/);
  assert.match(readme, /Godot 4\.3 or newer/);
  assert.match(readme, /save_replay/);
  assert.match(readme, /firstDifference: null/);

  const adapterPath = join(result.targetDir, "PlayerAdapter.gd");
  writeFileSync(adapterPath, "# local edit");
  assert.throws(
    () => initAdapter({ projectDir, name: "PlayerAdapter", force: false }),
    (error) => error instanceof ScaffoldError && /--force/.test(error.message),
  );
  assert.equal(readFileSync(adapterPath, "utf8"), "# local edit");
  initAdapter({ projectDir, name: "PlayerAdapter", force: true });
  assert.match(readFileSync(adapterPath, "utf8"), /"description": "GDScript PlayerAdapter adapter scaffold/);

  const defaultProject = tempDir("gap-scaffold-default-");
  writeFileSync(join(defaultProject, "project.godot"), "config_version=5\n");
  const defaultResult = initAdapter({ projectDir: defaultProject });
  assert.equal(defaultResult.className, "GameAdapter");
  assert.ok(existsSync(join(defaultProject, "AgentPlay", "GameAdapter.gd")));
});

test("init-adapter validates the project and the GDScript identifier", () => {
  const notProject = tempDir("gap-scaffold-empty-");
  assert.throws(
    () => initAdapter({ projectDir: notProject }),
    (error) => error instanceof ScaffoldError && /Not a Godot project/.test(error.message),
  );
  const projectDir = tempDir("gap-scaffold-invalid-");
  writeFileSync(join(projectDir, "project.godot"), "config_version=5\n");
  for (const name of ["1Bad", "Bad Name", "class", "func", ""]) {
    assert.throws(
      () => initAdapter({ projectDir, name }),
      (error) => error instanceof ScaffoldError && /Invalid adapter name/.test(error.message),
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
  assert.match(ok.stdout, /--adapter res:\/\/AgentPlay\/MyAdapter\.gd/);
  assert.match(ok.stdout, /agent_play_bridge\.gd/);
  assert.match(ok.stdout, /res:\/\/AgentPlay\/Bridge\.tscn/);
  assert.ok(existsSync(join(projectDir, "AgentPlay", "MyAdapter.gd")));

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
  assert.match(formatInstallInstructions(result), /requires Godot 4\.3\+/);
  assert.ok(existsSync(join(result.target, "agent_play_bridge.gd")));
  assert.ok(existsSync(join(result.target, "agent_play_bridge_main.gd")));
  assert.ok(existsSync(join(result.target, "agent_play_runner_main.gd")));
  assert.ok(existsSync(join(result.target, "agent_play_harness.gd")));
  assert.ok(existsSync(join(PACKAGE_ROOT, "addons", "agent_play", "agent_play_bridge_main.gd")));
  assert.ok(!existsSync(join(result.target, "Godot")));

  writeFileSync(join(projectDir, "addons", "agent_play", "local-marker.txt"), "stale");
  assert.throws(
    () => installAddon({ projectDir, force: false }),
    (error) => error instanceof CliError && /--force/.test(error.message),
  );
  assert.ok(existsSync(join(projectDir, "addons", "agent_play", "local-marker.txt")));

  installAddon({ projectDir, force: true });
  assert.ok(!existsSync(join(projectDir, "addons", "agent_play", "local-marker.txt")));
  assert.ok(existsSync(join(projectDir, "addons", "agent_play", "agent_play_bridge.gd")));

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

test("cli parses the test command options and defaults", () => {
  const cwd = tempDir("gap-test-cli-");
  const parsed = parseCliArgs(
    [
      "test",
      "--project",
      "game",
      "--adapter",
      "res://AgentPlay/GameAdapter.gd",
      "--runtime",
      "res://addons/agent_play/agent_play_bridge_main.gd",
      "--godot",
      "/opt/godot",
      "--godot-arg=--fixed-fps",
      "--godot-arg",
      "60",
      "--scenarios",
      "first-kill, idle-2s",
      "--golden",
      "goldens",
      "--replays-dir",
      "replays",
      "--junit",
      "reports/junit.xml",
      "--update-golden",
      "--json",
      "--repeat",
      "3",
    ],
    { cwd, env: {} },
  );
  assert.equal(parsed.command, "test");
  assert.equal(parsed.projectDir, join(cwd, "game"));
  assert.equal(parsed.adapterPath, "res://AgentPlay/GameAdapter.gd");
  assert.equal(parsed.runtimePath, "res://addons/agent_play/agent_play_bridge_main.gd");
  assert.equal(parsed.bridgeScene, "");
  assert.equal(parsed.godotPath, "/opt/godot");
  assert.deepEqual(parsed.godotArgs, ["--fixed-fps", "60"]);
  assert.deepEqual(parsed.scenarios, ["first-kill", "idle-2s"]);
  assert.equal(parsed.goldenDir, join(cwd, "goldens"));
  assert.equal(parsed.replaysDir, join(cwd, "replays"));
  assert.equal(parsed.junitPath, join(cwd, "reports", "junit.xml"));
  assert.equal(parsed.updateGolden, true);
  assert.equal(parsed.json, true);
  assert.equal(parsed.repeat, 3);

  const defaults = parseCliArgs(["test", "--project", "game"], {
    cwd,
    env: {
      AGENT_PLAY_ADAPTER: "res://AgentPlay/EnvAdapter.gd",
      AGENT_PLAY_REPLAYS_DIR: "env-replays",
      GODOT_BIN: "env-godot",
    },
  });
  assert.equal(defaults.command, "test");
  assert.equal(defaults.projectDir, join(cwd, "game"));
  assert.equal(defaults.godotPath, "env-godot");
  assert.equal(defaults.adapterPath, "res://AgentPlay/EnvAdapter.gd");
  assert.equal(defaults.runtimePath, "");
  assert.equal(defaults.bridgeScene, "");
  assert.equal(defaults.scenarios, "all");
  assert.equal(defaults.goldenDir, join(cwd, "game", ".agent-play", "golden"));
  assert.equal(defaults.replaysDir, join(cwd, "env-replays"));
  assert.equal(defaults.updateGolden, false);
  assert.equal(defaults.json, false);
  assert.equal(defaults.junitPath, "");
  assert.equal(defaults.repeat, 1);
  assert.deepEqual(defaults.godotArgs, []);

  const allByDefault = parseCliArgs(["test", "--scenarios", "ALL"], {
    cwd,
    env: { AGENT_PLAY_ADAPTER: "res://AgentPlay/GameAdapter.gd" },
  });
  assert.equal(allByDefault.scenarios, "all");
  assert.equal(allByDefault.goldenDir, join(cwd, ".agent-play", "golden"));
  assert.equal(allByDefault.replaysDir, join(cwd, ".agent-play", "replays"));
  assert.deepEqual(parseCliArgs(["test", "--help"], { cwd, env: {} }), { command: "help" });
});

test("cli rejects invalid test invocations", () => {
  const cwd = tempDir("gap-test-cli-errors-");
  const adapterEnv = { AGENT_PLAY_ADAPTER: "res://AgentPlay/GameAdapter.gd" };
  const invalid = (args, pattern, env = adapterEnv) => {
    assert.throws(
      () => parseCliArgs(["test", ...args], { cwd, env }),
      (error) => error instanceof CliError && pattern.test(error.message),
    );
  };
  invalid(["--project", "game"], /Provide --adapter/, {});
  invalid(["--adapter", "res://A.gd", "--bridge-scene", "res://B.tscn"], /mutually exclusive/);
  invalid(
    [
      "--adapter",
      "res://A.gd",
      "--runtime",
      "res://addons/agent_play/agent_play_bridge_main.gd",
      "--bridge-scene",
      "res://B.tscn",
    ],
    /mutually exclusive|only valid with --adapter/,
  );
  invalid(["--runtime", "res://addons/agent_play/agent_play_bridge_main.gd"], /--runtime requires --adapter/, {});
  invalid(["--adapter", "AgentPlay/GameAdapter.gd"], /--adapter must be a res:\/\/ path/);
  invalid(["--bogus"], /Unknown test option: --bogus/);
  invalid(["positional"], /Unexpected test argument: positional/);
  for (const option of ["--project", "--golden", "--junit", "--scenarios", "--repeat", "--godot"]) {
    invalid([option], /requires a value/);
  }
  invalid(["--golden", ""], /requires a value/);
  for (const value of ["0", "101", "-1", "abc", "1.5"]) {
    invalid(["--repeat", value], /Option --repeat must be an integer between 1 and 100/);
  }
  invalid(["--scenarios", ","], /empty scenario id/);
  invalid(["--scenarios", "all,idle-2s"], /Use --scenarios all/);
  invalid(["--scenarios", "idle-2s,idle-2s"], /Duplicate scenario id 'idle-2s'/);
  invalid(["--godot-arg"], /--godot-arg requires a value/);
  invalid(["--godot-arg="], /--godot-arg requires a value/);
  const sceneMode = parseCliArgs(
    ["test", "--project", "game", "--bridge-scene", "res://B.tscn"],
    { cwd, env: {} },
  );
  assert.equal(sceneMode.bridgeScene, "res://B.tscn");
  assert.equal(sceneMode.adapterPath, "");
});

test("selectScenarios chooses all or listed scenarios and validates ids", () => {
  const manifest = {
    ...FIXTURE_MANIFEST,
    scenarios: [
      { ...FIXTURE_MANIFEST.scenarios[0], id: "idle-2s" },
      {
        id: "first-kill",
        description: "Chase and defeat the first enemy.",
        seed: 7,
        policy: "chase_attack",
        condition: "kills >= 1",
        timeoutMs: 5000,
        options: { stopDistance: 0.5 },
      },
    ],
  };
  assert.deepEqual(
    selectScenarios(manifest, "all").map((scenario) => scenario.id),
    ["idle-2s", "first-kill"],
  );
  const selected = selectScenarios(manifest, ["first-kill", "idle-2s"]);
  assert.deepEqual(
    selected.map((scenario) => scenario.id),
    ["first-kill", "idle-2s"],
  );
  assert.deepEqual(selected[0].options, { stopDistance: 0.5 });
  assert.equal(selected[1].options, null);
  assert.equal(selected[0].description, "Chase and defeat the first enemy.");
  assert.throws(
    () => selectScenarios(manifest, ["nope"]),
    (error) =>
      error instanceof TestRunnerError &&
      /Unknown scenario 'nope'\. Available scenarios: idle-2s, first-kill\./.test(error.message),
  );
  assert.throws(() => selectScenarios(manifest, ["idle-2s", "idle-2s"]), /selected more than once/);
  assert.throws(() => selectScenarios(manifest, []), /Select at least one scenario/);
  assert.throws(
    () => selectScenarios({ ...manifest, scenarios: [] }, "all"),
    /declares no scenarios/,
  );
  assert.throws(
    () => selectScenarios({ ...manifest, scenarios: "nope" }, "all"),
    /no scenarios array/,
  );
  assert.throws(
    () =>
      selectScenarios(
        { ...manifest, scenarios: [{ ...FIXTURE_MANIFEST.scenarios[0], id: "bad id" }] },
        "all",
      ),
    /cannot be used as a replay file name/,
  );
  assert.throws(
    () =>
      selectScenarios(
        { ...manifest, scenarios: [{ ...FIXTURE_MANIFEST.scenarios[0], timeoutMs: 50 }] },
        "all",
      ),
    /timeoutMs must be between 100 and 60000/,
  );
  const withUnselectable = {
    ...manifest,
    scenarios: [...manifest.scenarios, { ...FIXTURE_MANIFEST.scenarios[0], id: "bad/id" }],
  };
  assert.deepEqual(
    selectScenarios(withUnselectable, ["idle-2s"]).map((scenario) => scenario.id),
    ["idle-2s"],
  );
});

test("diffReplays reports the first differing observation or input", () => {
  const base = {
    schemaVersion: 1,
    seed: 1,
    ticks: 1,
    inputs: [{ moveX: 0 }],
    observations: [{ tick: 0 }, { tick: 1 }],
  };
  const expected = JSON.stringify(base);
  const observationChanged = JSON.stringify({
    ...base,
    observations: [{ tick: 0 }, { tick: 2 }],
  });
  assert.deepEqual(diffReplays(expected, observationChanged), {
    tick: 1,
    expected: JSON.stringify({ tick: 1 }),
    actual: JSON.stringify({ tick: 2 }),
  });
  const inputChanged = JSON.stringify({ ...base, inputs: [{ moveX: 1 }] });
  assert.deepEqual(diffReplays(expected, inputChanged), {
    tick: 1,
    expected: JSON.stringify({ moveX: 0 }),
    actual: JSON.stringify({ moveX: 1 }),
  });
  assert.equal(diffReplays(expected, expected), null);
  assert.equal(diffReplays(expected, `${expected}\n`), null);
  assert.equal(diffReplays(expected, "not json"), null);
});

function fakeReplay(seed, ticks, marker = "ok") {
  return JSON.stringify({
    schemaVersion: 1,
    seed,
    ticks,
    inputs: Array.from({ length: ticks }, () => ({ moveX: 0 })),
    observations: Array.from({ length: ticks + 1 }, (_, tick) => ({ tick, marker })),
  });
}

function scenarioManifest(scenarioId = "idle-2s") {
  return {
    ...FIXTURE_MANIFEST,
    scenarios: [
      {
        id: scenarioId,
        description: "Run scenario.",
        seed: 24301,
        policy: "idle",
        condition: 'time >= 2 or state != "Running"',
        timeoutMs: 5000,
        options: { stopDistance: 0.5 },
      },
    ],
  };
}

function fakeBridge({ manifest, runUntil, replay, verify }) {
  const calls = [];
  const counters = { reset: 0, run: 0, replay: 0, verify: 0 };
  return {
    calls,
    async request(command, params = {}) {
      calls.push({ command, params });
      if (command === "manifest") {
        if (manifest instanceof Error) {
          throw manifest;
        }
        return { manifest };
      }
      if (command === "reset") {
        counters.reset += 1;
        return { seed: params.seed, tick: 0 };
      }
      if (command === "run_until") {
        counters.run += 1;
        return typeof runUntil === "function" ? runUntil(counters.run, params) : runUntil;
      }
      if (command === "replay") {
        counters.replay += 1;
        return { replay: typeof replay === "function" ? replay(counters.replay) : replay };
      }
      if (command === "replay_verify") {
        counters.verify += 1;
        if (verify instanceof Error) {
          throw verify;
        }
        return typeof verify === "function" ? verify(counters.verify, params) : verify;
      }
      throw new Error(`Unexpected bridge command: ${command}`);
    },
    async close() {
      calls.push({ command: "close" });
    },
  };
}

function fakeTestOptions(overrides = {}) {
  const root = tempDir("gap-test-runner-");
  return {
    projectDir: root,
    adapterPath: "res://AgentPlay/GameAdapter.gd",
    replaysDir: join(root, "replays"),
    goldenDir: join(root, "golden"),
    scenarios: "all",
    updateGolden: false,
    repeat: 1,
    now: () => 0,
    ...overrides,
  };
}

test("runScenarios matches a golden replay and saves the current replay", async () => {
  const options = fakeTestOptions();
  mkdirSync(options.goldenDir, { recursive: true });
  const replay = fakeReplay(24301, 2);
  writeFileSync(join(options.goldenDir, "idle-2s.json"), `${replay}\n`);
  const bridge = fakeBridge({
    manifest: scenarioManifest(),
    runUntil: { reached: true, outcome: "condition", ticksRun: 2, tick: 2 },
    replay,
    verify: { matches: true, firstDifference: null },
  });
  const report = await runScenarios({ ...options, bridge });
  assert.equal(report.command, "test");
  assert.equal(report.ok, true);
  assert.equal(report.total, 1);
  assert.equal(report.passed, 1);
  assert.equal(report.failed, 0);
  assert.equal(report.elapsedMs, 0);
  assert.equal(report.goldenDir, options.goldenDir);
  assert.equal(report.replaysDir, options.replaysDir);
  assert.equal(report.updateGolden, false);
  assert.equal(report.repeat, 1);
  assert.equal(report.results.length, 1);
  const result = report.results[0];
  assert.equal(result.id, "idle-2s");
  assert.equal(result.status, "passed");
  assert.equal(result.reached, true);
  assert.equal(result.outcome, "condition");
  assert.equal(result.ticks, 2);
  assert.equal(result.runs, 1);
  assert.equal(result.stable, true);
  assert.equal(result.replayPath, join(options.replaysDir, "idle-2s.json"));
  assert.equal(result.goldenPath, join(options.goldenDir, "idle-2s.json"));
  assert.equal(result.golden, "match");
  assert.equal(result.matches, true);
  assert.equal(result.updated, false);
  assert.equal(result.firstDifference, null);
  assert.equal(result.error, null);
  assert.equal(readFileSync(result.replayPath, "utf8"), replay);

  const commands = bridge.calls.map((call) => call.command);
  assert.deepEqual(commands, [
    "manifest",
    "reset",
    "run_until",
    "replay",
    "replay_verify",
    "close",
  ]);
  const runUntilCall = bridge.calls.find((call) => call.command === "run_until");
  assert.deepEqual(runUntilCall.params, {
    condition: 'time >= 2 or state != "Running"',
    policy: "idle",
    timeoutMs: 5000,
    options: { stopDistance: 0.5 },
  });
});

test("runScenarios reports missing, tampered and drifted goldens", async () => {
  const missingOptions = fakeTestOptions();
  const replay = fakeReplay(24301, 2);
  const missingBridge = fakeBridge({
    manifest: scenarioManifest(),
    runUntil: { reached: true, outcome: "condition", ticksRun: 2, tick: 2 },
    replay,
    verify: { matches: true, firstDifference: null },
  });
  const missingReport = await runScenarios({ ...missingOptions, bridge: missingBridge });
  assert.equal(missingReport.ok, false);
  assert.equal(missingReport.failed, 1);
  const missingResult = missingReport.results[0];
  assert.equal(missingResult.status, "failed");
  assert.equal(missingResult.golden, "missing");
  assert.equal(missingResult.matches, false);
  assert.equal(missingResult.updated, false);
  assert.equal(missingResult.firstDifference, null);
  assert.match(missingResult.error, /Golden replay not found:/);
  assert.match(missingResult.error, /--update-golden/);
  assert.ok(!missingBridge.calls.some((call) => call.command === "replay_verify"));

  const tamperedOptions = fakeTestOptions();
  mkdirSync(tamperedOptions.goldenDir, { recursive: true });
  writeFileSync(join(tamperedOptions.goldenDir, "idle-2s.json"), `${replay}\n`);
  const tamperedBridge = fakeBridge({
    manifest: scenarioManifest(),
    runUntil: { reached: true, outcome: "condition", ticksRun: 2, tick: 2 },
    replay,
    verify: {
      matches: false,
      firstDifference: { tick: 1, expected: '{"tick":1}', actual: '{"tick":9}' },
    },
  });
  const tamperedReport = await runScenarios({ ...tamperedOptions, bridge: tamperedBridge });
  assert.equal(tamperedReport.ok, false);
  const tamperedResult = tamperedReport.results[0];
  assert.equal(tamperedResult.golden, "mismatch");
  assert.equal(tamperedResult.matches, false);
  assert.deepEqual(tamperedResult.firstDifference, {
    tick: 1,
    expected: '{"tick":1}',
    actual: '{"tick":9}',
  });
  assert.equal(tamperedResult.error, "Golden replay mismatch at tick 1.");

  const driftOptions = fakeTestOptions();
  mkdirSync(driftOptions.goldenDir, { recursive: true });
  const driftedReplay = fakeReplay(24301, 2, "changed");
  writeFileSync(join(driftOptions.goldenDir, "idle-2s.json"), `${replay}\n`);
  const driftBridge = fakeBridge({
    manifest: scenarioManifest(),
    runUntil: { reached: true, outcome: "condition", ticksRun: 2, tick: 2 },
    replay: driftedReplay,
    verify: { matches: true, firstDifference: null },
  });
  const driftReport = await runScenarios({ ...driftOptions, bridge: driftBridge });
  assert.equal(driftReport.ok, false);
  const driftResult = driftReport.results[0];
  assert.equal(driftResult.golden, "mismatch");
  assert.equal(driftResult.matches, false);
  assert.equal(driftResult.firstDifference.tick, 0);
  assert.match(driftResult.error, /current replay differs from golden/);
});

test("runScenarios updates goldens only for reached stable runs", async () => {
  const updateOptions = fakeTestOptions({ updateGolden: true });
  const replay = fakeReplay(24301, 2);
  const updateBridge = fakeBridge({
    manifest: scenarioManifest(),
    runUntil: { reached: true, outcome: "condition", ticksRun: 2, tick: 2 },
    replay,
    verify: { matches: true, firstDifference: null },
  });
  const updateReport = await runScenarios({ ...updateOptions, bridge: updateBridge });
  assert.equal(updateReport.ok, true);
  const updated = updateReport.results[0];
  assert.equal(updated.status, "passed");
  assert.equal(updated.golden, "updated");
  assert.equal(updated.updated, true);
  assert.equal(updated.matches, true);
  assert.equal(
    readFileSync(join(updateOptions.goldenDir, "idle-2s.json"), "utf8"),
    `${replay}\n`,
  );
  assert.ok(!updateBridge.calls.some((call) => call.command === "replay_verify"));

  const unreachedOptions = fakeTestOptions({ updateGolden: true });
  const unreachedBridge = fakeBridge({
    manifest: scenarioManifest(),
    runUntil: { reached: false, outcome: "timeout", ticksRun: 5, tick: 5 },
    replay,
    verify: { matches: true, firstDifference: null },
  });
  const unreachedReport = await runScenarios({ ...unreachedOptions, bridge: unreachedBridge });
  assert.equal(unreachedReport.ok, false);
  const unreached = unreachedReport.results[0];
  assert.equal(unreached.status, "failed");
  assert.equal(unreached.reached, false);
  assert.equal(unreached.outcome, "timeout");
  assert.equal(unreached.ticks, 5);
  assert.equal(unreached.golden, "skipped");
  assert.equal(unreached.updated, false);
  assert.equal(unreached.matches, null);
  assert.match(unreached.error, /Condition not reached within 5000 ms/);
  assert.ok(!existsSync(join(unreachedOptions.goldenDir, "idle-2s.json")));
});

test("runScenarios supports repeat stability checks", async () => {
  const stableOptions = fakeTestOptions({ repeat: 2 });
  mkdirSync(stableOptions.goldenDir, { recursive: true });
  const replay = fakeReplay(24301, 2);
  writeFileSync(join(stableOptions.goldenDir, "idle-2s.json"), `${replay}\n`);
  const stableBridge = fakeBridge({
    manifest: scenarioManifest(),
    runUntil: { reached: true, outcome: "condition", ticksRun: 2, tick: 2 },
    replay,
    verify: { matches: true, firstDifference: null },
  });
  const stableReport = await runScenarios({ ...stableOptions, bridge: stableBridge });
  assert.equal(stableReport.ok, true);
  assert.equal(stableReport.repeat, 2);
  assert.equal(stableReport.results[0].runs, 2);
  assert.equal(stableReport.results[0].stable, true);
  assert.equal(
    stableBridge.calls.filter((call) => call.command === "reset").length,
    2,
  );

  const unstableOptions = fakeTestOptions({ repeat: 2, updateGolden: true });
  const changedReplay = fakeReplay(24301, 2, "changed");
  const unstableBridge = fakeBridge({
    manifest: scenarioManifest(),
    runUntil: { reached: true, outcome: "condition", ticksRun: 2, tick: 2 },
    replay: (runCount) => (runCount === 1 ? replay : changedReplay),
    verify: { matches: true, firstDifference: null },
  });
  const unstableReport = await runScenarios({ ...unstableOptions, bridge: unstableBridge });
  assert.equal(unstableReport.ok, false);
  const unstable = unstableReport.results[0];
  assert.equal(unstable.status, "failed");
  assert.equal(unstable.runs, 2);
  assert.equal(unstable.stable, false);
  assert.equal(unstable.golden, "skipped");
  assert.equal(unstable.updated, false);
  assert.equal(unstable.firstDifference.tick, 0);
  assert.match(unstable.error, /Replay is not deterministic: run 2 differs from run 1 at tick 0\./);
  assert.ok(!existsSync(join(unstableOptions.goldenDir, "idle-2s.json")));
});

test("runTestCommand reports JSON, JUnit and fatal errors with exit codes", async () => {
  const options = fakeTestOptions();
  const replay = fakeReplay(24301, 2);
  const bridge = fakeBridge({
    manifest: scenarioManifest(),
    runUntil: { reached: true, outcome: "condition", ticksRun: 2, tick: 2 },
    replay,
    verify: { matches: true, firstDifference: null },
  });
  let out = "";
  let err = "";
  const jsonExit = await runTestCommand(
    { ...options, json: true, junitPath: "" },
    {
      bridge,
      now: () => 0,
      stdout: { write: (text) => { out += text; } },
      stderr: { write: (text) => { err += text; } },
    },
  );
  assert.equal(jsonExit, 1);
  assert.equal(err, "");
  const parsed = JSON.parse(out);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.results[0].golden, "missing");

  const passOptions = fakeTestOptions();
  mkdirSync(passOptions.goldenDir, { recursive: true });
  writeFileSync(join(passOptions.goldenDir, "idle-2s.json"), `${replay}\n`);
  const junitPath = join(passOptions.projectDir, "reports", "junit.xml");
  const passBridge = fakeBridge({
    manifest: scenarioManifest(),
    runUntil: { reached: true, outcome: "condition", ticksRun: 2, tick: 2 },
    replay,
    verify: { matches: true, firstDifference: null },
  });
  out = "";
  err = "";
  const passExit = await runTestCommand(
    { ...passOptions, json: false, junitPath },
    {
      bridge: passBridge,
      now: () => 0,
      stdout: { write: (text) => { out += text; } },
      stderr: { write: (text) => { err += text; } },
    },
  );
  assert.equal(passExit, 0);
  assert.equal(err, "");
  assert.equal(
    out,
    "PASS idle-2s: condition reached in 2 ticks, golden match (0 ms)\n" +
      "Summary: 1 passed, 0 failed (1 total, 0 ms)\n",
  );
  const junit = readFileSync(junitPath, "utf8");
  assert.match(junit, /tests="1" failures="0"/);
  assert.match(junit, /name="idle-2s" time="0\.000"/);

  const failedBridge = fakeBridge({
    manifest: scenarioManifest(),
    runUntil: { reached: true, outcome: "condition", ticksRun: 2, tick: 2 },
    replay,
    verify: { matches: true, firstDifference: null },
  });
  out = "";
  err = "";
  const failExit = await runTestCommand(
    { ...passOptions, goldenDir: join(passOptions.projectDir, "empty-golden"), json: true, junitPath },
    {
      bridge: failedBridge,
      now: () => 0,
      stdout: { write: (text) => { out += text; } },
      stderr: { write: (text) => { err += text; } },
    },
  );
  assert.equal(failExit, 1);
  assert.equal(err, "");
  assert.equal(JSON.parse(out).results[0].golden, "missing");
  assert.match(readFileSync(junitPath, "utf8"), /failures="1"/);

  out = "";
  err = "";
  const fatalExit = await runTestCommand(
    { ...options, json: true, junitPath: join(options.projectDir, "fatal-junit.xml") },
    {
      bridge: fakeBridge({
        manifest: new Error("manifest failure"),
        runUntil: { reached: true, outcome: "condition", ticksRun: 2 },
        replay,
        verify: { matches: true, firstDifference: null },
      }),
      now: () => 0,
      stdout: { write: (text) => { out += text; } },
      stderr: { write: (text) => { err += text; } },
    },
  );
  assert.equal(fatalExit, 1);
  assert.match(err, /Could not load the adapter manifest: manifest failure/);
  const fatalJson = JSON.parse(out);
  assert.equal(fatalJson.ok, false);
  assert.match(fatalJson.error, /Could not load the adapter manifest/);
  assert.match(readFileSync(join(options.projectDir, "fatal-junit.xml"), "utf8"), /failures="1"/);

  out = "";
  err = "";
  const unknownExit = await runTestCommand(
    { ...passOptions, scenarios: ["nope"], json: true, junitPath: "" },
    {
      bridge: fakeBridge({
        manifest: scenarioManifest(),
        runUntil: { reached: true, outcome: "condition", ticksRun: 2, tick: 2 },
        replay,
        verify: { matches: true, firstDifference: null },
      }),
      now: () => 0,
      stdout: { write: (text) => { out += text; } },
      stderr: { write: (text) => { err += text; } },
    },
  );
  assert.equal(unknownExit, 1);
  assert.match(err, /Unknown scenario 'nope'/);
  assert.match(JSON.parse(out).error, /Unknown scenario 'nope'/);
});

test("formatters render human-readable and JUnit output", () => {
  const report = {
    command: "test",
    ok: false,
    total: 2,
    passed: 1,
    failed: 1,
    elapsedMs: 1500,
    goldenDir: "/tmp/golden",
    replaysDir: "/tmp/replays",
    updateGolden: false,
    repeat: 1,
    results: [
      {
        id: "idle-2s",
        description: "Stand still.",
        policy: "idle",
        seed: 24301,
        status: "passed",
        reached: true,
        outcome: "condition",
        ticks: 120,
        runs: 1,
        stable: true,
        replayPath: "/tmp/replays/idle-2s.json",
        goldenPath: "/tmp/golden/idle-2s.json",
        golden: "match",
        matches: true,
        updated: false,
        firstDifference: null,
        elapsedMs: 500,
        error: null,
      },
      {
        id: "first-kill",
        description: "Kill an enemy.",
        policy: "chase_attack",
        seed: 24301,
        status: "failed",
        reached: true,
        outcome: "condition",
        ticks: 43,
        runs: 1,
        stable: true,
        replayPath: "/tmp/replays/first-kill.json",
        goldenPath: "/tmp/golden/first-kill.json",
        golden: "mismatch",
        matches: false,
        updated: false,
        firstDifference: { tick: 2, expected: '{"tick":2}', actual: '{"tick":3}' },
        elapsedMs: 1000,
        error: "Golden replay mismatch at tick 2.",
      },
    ],
  };
  assert.equal(
    formatHumanReport(report),
    [
      "PASS idle-2s: condition reached in 120 ticks, golden match (500 ms)",
      "FAIL first-kill: condition reached in 43 ticks, golden mismatch at tick 2 (1000 ms)",
      "  replay: /tmp/replays/first-kill.json",
      "  golden: /tmp/golden/first-kill.json",
      '  expected: {"tick":2}',
      '  actual:   {"tick":3}',
      "  error: Golden replay mismatch at tick 2.",
      "Summary: 1 passed, 1 failed (2 total, 1500 ms)",
      "",
    ].join("\n"),
  );
  assert.equal(
    formatHumanReport({
      ...report,
      ok: false,
      failed: 1,
      passed: 0,
      total: 1,
      elapsedMs: 300,
      results: [
        {
          ...report.results[1],
          id: "slow",
          reached: false,
          outcome: "timeout",
          ticks: 8,
          golden: "skipped",
          matches: null,
          firstDifference: null,
          elapsedMs: 300,
          error: "Condition not reached (outcome timeout, 8 ticks).",
        },
      ],
    }),
    [
      "FAIL slow: condition not reached (outcome timeout, 8 ticks), golden skipped (300 ms)",
      "  replay: /tmp/replays/first-kill.json",
      "  golden: /tmp/golden/first-kill.json",
      "  error: Condition not reached (outcome timeout, 8 ticks).",
      "Summary: 0 passed, 1 failed (1 total, 300 ms)",
      "",
    ].join("\n"),
  );

  assert.equal(
    formatJUnitReport(report),
    [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<testsuite name="godot-agent-play" tests="2" failures="1" errors="0" skipped="0" time="1.500">',
      '  <testcase classname="godot-agent-play" name="idle-2s" time="0.500"/>',
      '  <testcase classname="godot-agent-play" name="first-kill" time="1.000">',
      '    <failure message="Golden replay mismatch at tick 2.">status=failed',
      "reached=true outcome=condition ticks=43",
      "replay=/tmp/replays/first-kill.json",
      "golden=/tmp/golden/first-kill.json (mismatch)",
      "firstDifference.tick=2",
      "expected={&quot;tick&quot;:2}",
      "actual={&quot;tick&quot;:3}",
      "error=Golden replay mismatch at tick 2.</failure>",
      "  </testcase>",
      "</testsuite>",
      "",
    ].join("\n"),
  );

  const escaped = formatJUnitReport({
    command: "test",
    ok: false,
    total: 1,
    passed: 0,
    failed: 1,
    elapsedMs: 0,
    results: [
      {
        id: "a&b",
        status: "failed",
        reached: false,
        outcome: "timeout",
        ticks: 0,
        runs: 1,
        stable: true,
        replayPath: "",
        goldenPath: "",
        golden: "skipped",
        matches: null,
        updated: false,
        firstDifference: null,
        elapsedMs: 0,
        error: 'bad <tag> & "quote"',
      },
    ],
  });
  assert.match(escaped, /name="a&amp;b"/);
  assert.match(escaped, /message="bad &lt;tag&gt; &amp; &quot;quote&quot;"/);
});
