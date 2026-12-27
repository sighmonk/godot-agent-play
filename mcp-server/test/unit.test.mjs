import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { AgentPlayBridge } from "../src/bridge.js";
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
import { buildTools, createAgentPlayServer, validateManifest } from "../src/server.js";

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

const TOOL_NAMES = [
  "reset",
  "observe",
  "step",
  "run_until",
  "list_scenarios",
  "save_replay",
  "load_replay",
];

const serverOutputs = new WeakMap();

function createServerWithOutput(options) {
  const chunks = [];
  const server = createAgentPlayServer({
    ...options,
    writeOutput: (text) => {
      chunks.push(text);
    },
  });
  serverOutputs.set(server, chunks);
  return server;
}

async function sendServerLine(server, message) {
  const line = typeof message === "string" ? message : JSON.stringify(message);
  const chunks = serverOutputs.get(server);
  const before = chunks.length;
  await server.handleLine(line);
  const output = chunks.slice(before).join("");
  const lines = output.split("\n").filter((entry) => entry.length > 0);
  if (lines.length === 0) {
    return null;
  }
  assert.equal(lines.length, 1, `expected one JSON-RPC line, got ${lines.length}: ${output.slice(0, 400)}`);
  return JSON.parse(lines[0]);
}

function createUnitServer(options = {}) {
  const projectDir = options.projectDir ?? tempDir("gap-unit-project-");
  const replaysDir = options.replaysDir ?? tempDir("gap-unit-replays-");
  const calls = [];
  const server = createServerWithOutput({
    projectDir,
    godotPath: "godot-not-spawned",
    adapterPath: "res://Fixture/FakeAdapter.gd",
    replaysDir,
  });
  server.bridge.request = async (command, params = {}, timeoutMs = 30000) => {
    calls.push({ command, params, timeoutMs });
    if (options.request) {
      return await options.request(command, params, timeoutMs);
    }
    throw new Error(`Unexpected bridge request '${command}'.`);
  };
  return { server, calls, replaysDir, projectDir };
}

function writeFakeBridgeScript(dir, options = {}) {
  const ready = options.ready ?? { ready: true, protocolVersion: PROTOCOL_VERSION };
  const scriptPath = join(dir, "fake-bridge.mjs");
  const source = [
    'import { createInterface } from "node:readline";',
    ...(options.imports ?? []),
    'console.log("Godot Engine fake log line");',
    ...(options.lines ?? []),
    `console.log("@agent-play " + ${JSON.stringify(JSON.stringify(ready))});`,
    'const rl = createInterface({ input: process.stdin });',
    options.tail ?? "",
    'rl.on("close", () => process.exit(0));',
    "",
  ].join("\n");
  writeFileSync(scriptPath, source, "utf8");
  return scriptPath;
}

function createFakeBridge(scriptPath) {
  const bridge = new AgentPlayBridge({
    projectDir: tempDir("gap-fake-bridge-"),
    godotPath: process.execPath,
    adapterPath: "res://Fixture/FakeAdapter.gd",
  });
  bridge.buildGodotArgs = () => [scriptPath];
  return bridge;
}

test("JSON-RPC error surfaces cover malformed lines, invalid requests, notifications and methods", async () => {
  const { server } = createUnitServer({
    request: async (command) => {
      if (command === "manifest") {
        return { id: 1, ok: true, manifest: FIXTURE_MANIFEST };
      }
      if (command === "scenarios") {
        return { id: 2, ok: true, scenarios: FIXTURE_MANIFEST.scenarios };
      }
      throw new Error(`Unexpected bridge request '${command}'.`);
    },
  });
  try {
    for (const malformed of ["{not json", '{"jsonrpc":"2.0","id":1,"method":"ping"', ""]) {
      const response = await sendServerLine(server, malformed);
      assert.equal(response.jsonrpc, "2.0");
      assert.equal(response.id, null);
      assert.equal(response.error.code, -32700, `parse error for ${JSON.stringify(malformed)}`);
      assert.match(response.error.message, /^Parse error:/);
    }
    for (const invalid of ["[]", '"text"', "42", "null", "true"]) {
      const response = await sendServerLine(server, invalid);
      assert.equal(response.jsonrpc, "2.0");
      assert.equal(response.id, null, `invalid request id for ${invalid}`);
      assert.equal(response.error.code, -32600, `invalid request code for ${invalid}`);
      assert.equal(response.error.message, "Invalid Request");
    }
    const invalidWithId = await sendServerLine(server, { jsonrpc: "2.0", id: 5 });
    assert.equal(invalidWithId.id, 5);
    assert.equal(invalidWithId.error.code, -32600);
    const invalidMethodType = await sendServerLine(server, { jsonrpc: "2.0", id: 6, method: 42 });
    assert.equal(invalidMethodType.id, 6);
    assert.equal(invalidMethodType.error.code, -32600);
    const invalidNoId = await sendServerLine(server, { jsonrpc: "2.0" });
    assert.equal(invalidNoId.id, null);
    assert.equal(invalidNoId.error.code, -32600);

    assert.equal(await sendServerLine(server, { jsonrpc: "2.0", method: "notifications/initialized" }), null);
    assert.equal(await sendServerLine(server, { jsonrpc: "2.0", method: "notifications/unknown" }), null);

    const initDefault = await sendServerLine(server, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.equal(initDefault.id, 1);
    assert.equal(initDefault.result.protocolVersion, "2025-06-18");
    assert.equal(initDefault.result.serverInfo.name, SERVER_NAME);
    assert.equal(initDefault.result.serverInfo.version, SERVER_VERSION);
    const initRequested = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: "init-string",
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    assert.equal(initRequested.id, "init-string");
    assert.equal(initRequested.result.protocolVersion, "2025-03-26");
    const pingZero = await sendServerLine(server, { jsonrpc: "2.0", id: 0, method: "ping" });
    assert.equal(pingZero.id, 0);
    assert.deepEqual(pingZero.result, {});

    const unknownMethod = await sendServerLine(server, { jsonrpc: "2.0", id: 7, method: "resources/list" });
    assert.equal(unknownMethod.id, 7);
    assert.equal(unknownMethod.error.code, -32601);
    assert.match(unknownMethod.error.message, /Method not found: resources\/list/);

    const listed = await sendServerLine(server, { jsonrpc: "2.0", id: 8, method: "tools/list", params: {} });
    assert.deepEqual(listed.result.tools.map((tool) => tool.name), TOOL_NAMES);

    for (const params of [{}, null, [], { name: "" }, { name: 42 }]) {
      const response = await sendServerLine(server, { jsonrpc: "2.0", id: 9, method: "tools/call", params });
      assert.equal(response.error?.code, -32602, `tools/call params ${JSON.stringify(params)}`);
      assert.match(response.error.message, /tools\/call requires a tool 'name'\./);
    }

    for (const name of [
      "does_not_exist",
      "constructor",
      "toString",
      "hasOwnProperty",
      "__proto__",
      "valueOf",
    ]) {
      const response = await sendServerLine(server, {
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name, arguments: {} },
      });
      assert.equal(response.result.isError, true, `tool '${name}' should be unknown`);
      assert.ok(response.result.content[0].text.includes(`Unknown tool: ${name}`));
      assert.equal(response.result.structuredContent, undefined);
    }

    for (const badArgs of [[], "text", 42, true]) {
      const response = await sendServerLine(server, {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "observe", arguments: badArgs },
      });
      assert.equal(response.result.isError, true);
      assert.equal(response.result.content[0].text, "Tool arguments must be a JSON object.");
    }

    const extraArgument = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "observe", arguments: { extra: true } },
    });
    assert.equal(extraArgument.result.isError, true);
    assert.match(extraArgument.result.content[0].text, /Unknown argument 'extra' for tool 'observe'\./);
  } finally {
    await server.shutdown();
  }

  const failing = createUnitServer({
    request: async () => {
      throw new Error("bridge exploded");
    },
  });
  try {
    const listFailure = await sendServerLine(failing.server, {
      jsonrpc: "2.0",
      id: 20,
      method: "tools/list",
      params: {},
    });
    assert.equal(listFailure.error.code, -32603);
    assert.equal(listFailure.error.message, "bridge exploded");

    const callFailure = await sendServerLine(failing.server, {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "observe", arguments: {} },
    });
    assert.equal(callFailure.result.isError, true);
    assert.equal(callFailure.result.content[0].text, "bridge exploded");
  } finally {
    await failing.server.shutdown();
  }

  const invalidManifest = createUnitServer({
    request: async () => ({
      id: 1,
      ok: true,
      manifest: {
        ...FIXTURE_MANIFEST,
        scenarios: [
          {
            ...FIXTURE_MANIFEST.scenarios[0],
            policy: "missing_policy",
          },
        ],
      },
    }),
  });
  try {
    const response = await sendServerLine(invalidManifest.server, {
      jsonrpc: "2.0",
      id: 22,
      method: "tools/list",
      params: {},
    });
    assert.equal(response.error.code, -32603);
    assert.match(response.error.message, /references an unknown policy/);
  } finally {
    await invalidManifest.server.shutdown();
  }
});

test("tools/call validates arguments and paths before contacting the bridge", async () => {
  const replayText = JSON.stringify({
    schemaVersion: 1,
    seed: 5,
    ticks: 0,
    inputs: [],
    observations: [{}],
  });
  const request = async (command, params) => {
    switch (command) {
      case "manifest":
        return { id: 1, ok: true, manifest: FIXTURE_MANIFEST };
      case "scenarios":
        return { id: 2, ok: true, scenarios: FIXTURE_MANIFEST.scenarios };
      case "reset":
        return { id: 3, ok: true, seed: params.seed, tick: 0, observation: { tick: 0, seed: params.seed } };
      case "observe":
        return { id: 4, ok: true, seed: 5, tick: 0, observation: { tick: 0 } };
      case "step":
        return {
          id: 5,
          ok: true,
          seed: 5,
          tick: params.ticks,
          ticks: params.ticks,
          observation: { tick: params.ticks },
          ...(params.trace ? { observations: [{ tick: 1 }] } : {}),
        };
      case "run_until":
        return {
          id: 6,
          ok: true,
          reached: true,
          outcome: "condition",
          condition: params.condition,
          policy: params.policy ?? FIXTURE_MANIFEST.defaultPolicy,
          ticksRun: 0,
          tick: 0,
          elapsedMs: 1,
          observation: { tick: 0 },
        };
      case "replay":
        return { id: 7, ok: true, seed: 5, ticks: 0, replay: replayText };
      case "replay_verify":
        return {
          id: 8,
          ok: true,
          matches: true,
          seed: 5,
          ticks: 0,
          observations: 1,
          firstDifference: null,
          observation: { tick: 0 },
        };
      default:
        throw new Error(`Unexpected bridge request '${command}'.`);
    }
  };
  const { server, calls, replaysDir } = createUnitServer({ request });
  async function expectToolError(name, args, pattern, label = name) {
    const before = calls.length;
    const message = { jsonrpc: "2.0", id: 100, method: "tools/call", params: { name } };
    if (args !== undefined) {
      message.params.arguments = args;
    }
    const response = await sendServerLine(server, message);
    assert.ok(response.result, `expected tool result for ${label}: ${JSON.stringify(response)}`);
    assert.equal(response.result.isError, true, `expected tool error for ${label}`);
    assert.match(response.result.content[0].text, pattern, `unexpected error text for ${label}`);
    assert.equal(response.result.structuredContent, undefined, `error result must not include structuredContent for ${label}`);
    assert.equal(calls.length, before, `invalid ${label} must not contact the bridge`);
  }

  try {
    for (const badArgs of [[], "text", 42, true]) {
      await expectToolError("observe", badArgs, /Tool arguments must be a JSON object\./, `observe arguments ${JSON.stringify(badArgs)}`);
    }
    const resetSeedError = /'seed' must be an integer between 0 and 9007199254740991\./;
    await expectToolError("reset", undefined, resetSeedError, "reset missing arguments");
    await expectToolError("reset", {}, resetSeedError, "reset missing seed");
    for (const seed of [null, -1, 1.5, "1", true, [], {}, Number.MAX_SAFE_INTEGER + 1]) {
      await expectToolError("reset", { seed }, resetSeedError, `reset seed ${JSON.stringify(seed)}`);
    }
    await expectToolError("reset", { seed: 1, extra: true }, /Unknown argument 'extra' for tool 'reset'\./, "reset extra argument");
    await expectToolError("observe", { extra: true }, /Unknown argument 'extra' for tool 'observe'\./, "observe extra argument");

    const stepActionsError = /'actions' must be an action object or an array of action objects\./;
    const stepArrayError = /'actions' array must contain between 1 and 1200 actions\./;
    const stepTicksError = /'ticks' must be an integer between 1 and 1200\./;
    await expectToolError("step", undefined, stepActionsError, "step missing arguments");
    await expectToolError("step", {}, stepActionsError, "step missing actions");
    for (const actions of [null, "x", 5, true]) {
      await expectToolError("step", { actions }, stepActionsError, `step actions ${JSON.stringify(actions)}`);
    }
    await expectToolError("step", { actions: [] }, stepArrayError, "step empty actions");
    await expectToolError(
      "step",
      { actions: Array.from({ length: 1201 }, () => ({})) },
      stepArrayError,
      "step oversized actions",
    );
    for (const ticks of [0, 1201, 1.5, "1", true, null]) {
      await expectToolError("step", { actions: { moveX: 0.5 }, ticks }, stepTicksError, `step ticks ${JSON.stringify(ticks)}`);
    }
    await expectToolError(
      "step",
      { actions: [{}, {}], ticks: 1 },
      /'ticks' must be omitted or equal the number of actions when 'actions' has several entries\./,
      "step multi-action ticks mismatch",
    );
    await expectToolError("step", { actions: {}, trace: "yes" }, /'trace' must be a boolean\./, "step trace type");
    await expectToolError("step", { actions: {}, extra: true }, /Unknown argument 'extra' for tool 'step'\./, "step extra argument");

    const conditionError = /'condition' must be a non-empty condition string/;
    await expectToolError("run_until", undefined, conditionError, "run_until missing arguments");
    await expectToolError("run_until", {}, conditionError, "run_until missing condition");
    for (const condition of ["", "   ", 5, null]) {
      await expectToolError("run_until", { condition }, conditionError, `run_until condition ${JSON.stringify(condition)}`);
    }
    for (const policy of ["", 5, null]) {
      await expectToolError(
        "run_until",
        { condition: "kills >= 1", policy },
        /'policy' must be a non-empty string\./,
        `run_until policy ${JSON.stringify(policy)}`,
      );
    }
    for (const options of [[], null, "x", 5]) {
      await expectToolError(
        "run_until",
        { condition: "kills >= 1", options },
        /'options' must be a JSON object\./,
        `run_until options ${JSON.stringify(options)}`,
      );
    }
    const timeoutError = /'timeoutMs' must be an integer between 100 and 60000\./;
    for (const timeoutMs of [99, 60001, 100.5, "100", true, null]) {
      await expectToolError(
        "run_until",
        { condition: "kills >= 1", timeoutMs },
        timeoutError,
        `run_until timeoutMs ${JSON.stringify(timeoutMs)}`,
      );
    }
    await expectToolError(
      "run_until",
      { condition: "kills >= 1", trace: "yes" },
      /'trace' must be a boolean\./,
      "run_until trace type",
    );
    await expectToolError(
      "run_until",
      { condition: "kills >= 1", extra: true },
      /Unknown argument 'extra' for tool 'run_until'\./,
      "run_until extra argument",
    );

    await expectToolError("list_scenarios", { extra: true }, /Unknown argument 'extra' for tool 'list_scenarios'\./, "list_scenarios extra argument");

    const replayNameError = /'name' must match \^\[A-Za-z0-9\]\[A-Za-z0-9\._-\]\{0,63\}\$ \(no path separators\)\./;
    const badNames = [
      "../escape",
      "..\\escape",
      "sub/dir",
      "sub\\dir",
      "..",
      ".",
      ".hidden",
      "-dash",
      "a b",
      "a\u0000b",
      "C:\\evil",
      "C:/evil",
      "/etc/passwd",
      "name\n",
      "a".repeat(65),
      "a".repeat(50000),
    ];
    for (const name of badNames) {
      for (const tool of ["save_replay", "load_replay"]) {
        const label = `${tool} name ${JSON.stringify(name.length > 80 ? `${name.slice(0, 20)}...` : name)}`;
        await expectToolError(tool, { name }, replayNameError, label);
      }
    }
    await expectToolError("save_replay", {}, replayNameError, "save_replay missing name");
    await expectToolError("load_replay", {}, replayNameError, "load_replay missing name");
    for (const name of [null, 5, true]) {
      await expectToolError("save_replay", { name }, replayNameError, `save_replay name ${JSON.stringify(name)}`);
      await expectToolError("load_replay", { name }, replayNameError, `load_replay name ${JSON.stringify(name)}`);
    }
    await expectToolError("save_replay", { name: "ok", extra: true }, /Unknown argument 'extra' for tool 'save_replay'\./, "save_replay extra argument");
    await expectToolError("load_replay", { name: "ok", extra: true }, /Unknown argument 'extra' for tool 'load_replay'\./, "load_replay extra argument");
    assert.equal(calls.length, 0, "invalid tool calls must not reach the bridge");
    assert.deepEqual(readdirSync(replaysDir), [], "invalid replay names must not write files");

    const reset = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "reset", arguments: { seed: 42 } },
    });
    assert.equal(reset.result.isError, undefined);
    assert.deepEqual(reset.result.structuredContent, { seed: 42, tick: 0, observation: { tick: 0, seed: 42 } });
    assert.equal(calls.at(-1).command, "reset");
    assert.deepEqual(calls.at(-1).params, { seed: 42 });
    assert.equal(calls.at(-1).timeoutMs, 30000);

    const observe = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "observe", arguments: {} },
    });
    assert.equal(observe.result.isError, undefined);
    assert.equal(calls.at(-1).command, "observe");
    assert.deepEqual(calls.at(-1).params, {});

    const objectStep = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "step", arguments: { actions: { moveX: 0.5 }, ticks: 2, trace: true } },
    });
    assert.equal(objectStep.result.isError, undefined);
    assert.equal(calls.at(-1).command, "step");
    assert.deepEqual(calls.at(-1).params, { actions: { moveX: 0.5 }, ticks: 2, trace: true });
    assert.deepEqual(objectStep.result.structuredContent.observations, [{ tick: 1 }]);

    const arrayStep = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "step", arguments: { actions: [{ moveZ: 1 }, { moveX: 1 }] } },
    });
    assert.equal(arrayStep.result.isError, undefined);
    assert.deepEqual(calls.at(-1).params, { actions: [{ moveZ: 1 }, { moveX: 1 }], ticks: 2 });
    assert.equal(arrayStep.result.structuredContent.observations, undefined);

    const runUntil = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "run_until",
        arguments: {
          condition: "time >= 1",
          policy: "chase_attack",
          options: { stopDistance: 0.5 },
          timeoutMs: 1500,
          trace: false,
        },
      },
    });
    assert.equal(runUntil.result.isError, undefined);
    assert.equal(calls.at(-1).command, "run_until");
    assert.deepEqual(calls.at(-1).params, {
      condition: "time >= 1",
      policy: "chase_attack",
      options: { stopDistance: 0.5 },
      timeoutMs: 1500,
      trace: false,
    });
    assert.equal(calls.at(-1).timeoutMs, 21500);

    const runUntilDefaults = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "run_until", arguments: { condition: "time >= 1" } },
    });
    assert.equal(runUntilDefaults.result.isError, undefined);
    assert.deepEqual(calls.at(-1).params, { condition: "time >= 1", timeoutMs: 10000 });
    assert.equal(calls.at(-1).timeoutMs, 30000);

    const scenarios = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "list_scenarios", arguments: {} },
    });
    assert.equal(scenarios.result.isError, undefined);
    assert.equal(calls.at(-1).command, "scenarios");
    assert.deepEqual(scenarios.result.structuredContent.scenarios, FIXTURE_MANIFEST.scenarios);

    const saved = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "save_replay", arguments: { name: "valid-name_1" } },
    });
    assert.equal(saved.result.isError, undefined);
    const savedContent = saved.result.structuredContent;
    assert.equal(savedContent.name, "valid-name_1");
    assert.equal(savedContent.path, resolve(replaysDir, "valid-name_1.json"));
    assert.equal(savedContent.seed, 5);
    assert.equal(savedContent.ticks, 0);
    assert.equal(savedContent.observations, 1);
    assert.equal(readFileSync(resolve(replaysDir, "valid-name_1.json"), "utf8"), replayText);
    assert.equal(calls.at(-1).command, "replay");
    assert.deepEqual(calls.at(-1).params, {});
    assert.deepEqual(readdirSync(replaysDir), ["valid-name_1.json"]);

    const loaded = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "load_replay", arguments: { name: "valid-name_1" } },
    });
    assert.equal(loaded.result.isError, undefined);
    const loadedContent = loaded.result.structuredContent;
    assert.equal(loadedContent.name, "valid-name_1");
    assert.equal(loadedContent.path, resolve(replaysDir, "valid-name_1.json"));
    assert.equal(loadedContent.matches, true);
    assert.equal(loadedContent.seed, 5);
    assert.equal(loadedContent.ticks, 0);
    assert.equal(loadedContent.observations, 1);
    assert.equal(loadedContent.firstDifference, null);
    assert.deepEqual(loadedContent.observation, { tick: 0 });
    assert.equal(calls.at(-1).command, "replay_verify");
    assert.deepEqual(calls.at(-1).params, { replay: replayText });

    writeFileSync(join(replaysDir, "broken.json"), "{not json", "utf8");
    const beforeBroken = calls.length;
    const broken = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "load_replay", arguments: { name: "broken" } },
    });
    assert.equal(broken.result.isError, true);
    assert.match(broken.result.content[0].text, /Replay file is not valid JSON:/);
    assert.equal(calls.length, beforeBroken, "invalid replay files must not reach the bridge");

    const missing = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "load_replay", arguments: { name: "does-not-exist" } },
    });
    assert.equal(missing.result.isError, true);
    assert.match(missing.result.content[0].text, /Replay not found:/);
    assert.equal(calls.length, beforeBroken, "missing replay files must not reach the bridge");
  } finally {
    await server.shutdown();
  }
});

test("server bounds oversized JSON-RPC and tool inputs with structured errors", async () => {
  let seenCondition = "";
  const { server } = createUnitServer({
    request: async (command, params) => {
      if (command === "run_until") {
        seenCondition = params.condition;
        throw new Error("Invalid condition: Condition is nested deeper than 32 levels.");
      }
      throw new Error(`Unexpected bridge request '${command}'.`);
    },
  });
  try {
    const start = Date.now();
    const hugeMalformed = await sendServerLine(server, `{"jsonrpc":"2.0",${"x".repeat(500000)}`);
    assert.equal(hugeMalformed.error.code, -32700);
    const hugeScalar = await sendServerLine(server, JSON.stringify("x".repeat(500000)));
    assert.equal(hugeScalar.error.code, -32600);

    const hugeToolName = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "x".repeat(100000), arguments: {} },
    });
    assert.equal(hugeToolName.result.isError, true);
    assert.ok(hugeToolName.result.content[0].text.startsWith("Unknown tool: "));

    const hugeSeed = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "reset", arguments: { seed: "9".repeat(100000) } },
    });
    assert.equal(hugeSeed.result.isError, true);
    assert.match(hugeSeed.result.content[0].text, /'seed' must be an integer between 0 and 9007199254740991\./);

    const hugeName = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "save_replay", arguments: { name: "a".repeat(100000) } },
    });
    assert.equal(hugeName.result.isError, true);
    assert.match(hugeName.result.content[0].text, /'name' must match/);

    const hugeUnknownKey = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "observe", arguments: { ["k".repeat(50000)]: true } },
    });
    assert.equal(hugeUnknownKey.result.isError, true);
    assert.ok(hugeUnknownKey.result.content[0].text.startsWith("Unknown argument '"));

    const hugeActions = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "step", arguments: { actions: Array.from({ length: 10000 }, () => ({})) } },
    });
    assert.equal(hugeActions.result.isError, true);
    assert.match(hugeActions.result.content[0].text, /'actions' array must contain between 1 and 1200 actions\./);

    const hugeCondition = `(`.repeat(60000) + "kills >= 1" + ")".repeat(60000);
    const hugeConditionResponse = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "run_until", arguments: { condition: hugeCondition } },
    });
    assert.equal(seenCondition, hugeCondition, "the server forwards large conditions to the bridge unchanged");
    assert.equal(hugeConditionResponse.result.isError, true);
    assert.match(hugeConditionResponse.result.content[0].text, /Invalid condition: Condition is nested deeper than 32 levels\./);
    assert.ok(Date.now() - start < 5000, "oversized inputs are bounded in time");
  } finally {
    await server.shutdown();
  }
});

test("bridge handles malformed protocol output, errors, timeouts and crashes", async () => {
  const scriptPath = writeFakeBridgeScript(tempDir("gap-fake-script-"), {
    tail: `
rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.cmd === "ping") {
    console.log("fake log before response " + message.id);
    console.log("@agent-play not-json");
    console.log("@agent-play null");
    console.log("@agent-play 42");
    console.log("@agent-play [1, 2]");
    console.log("@agent-play " + JSON.stringify({ id: message.id, ok: true, pong: true, echo: message.value }));
  } else if (message.cmd === "error") {
    console.log("@agent-play " + JSON.stringify({ id: message.id, ok: false, error: 123 }));
  } else if (message.cmd === "hang") {
    // Deliberately never answer.
  } else if (message.cmd === "crash") {
    process.exit(3);
  }
});
`,
  });

  const bridge = createFakeBridge(scriptPath);
  try {
    const pong = await bridge.request("ping", { value: "x" }, 5000);
    assert.equal(pong.pong, true);
    assert.equal(pong.echo, "x");
    await assert.rejects(
      bridge.request("error", {}, 5000),
      (error) => error.message === "123",
    );
  } finally {
    await bridge.close();
  }

  const timeoutBridge = createFakeBridge(scriptPath);
  try {
    const start = Date.now();
    const rejectMessage = (promise) => promise.then(
      () => "resolved",
      (error) => error.message,
    );
    const first = rejectMessage(timeoutBridge.request("hang", {}, 150));
    const second = rejectMessage(timeoutBridge.request("hang", {}, 10000));
    const [firstMessage, secondMessage] = await Promise.all([first, second]);
    assert.match(firstMessage, /timed out after 150 ms\./);
    assert.match(secondMessage, /timed out after 150 ms\./);
    assert.ok(Date.now() - start < 3000, "timeout rejects pending requests promptly");
    assert.equal(timeoutBridge.child, null);
    assert.equal(timeoutBridge.pending.size, 0);
    const restarted = await timeoutBridge.request("ping", { value: 7 }, 5000);
    assert.equal(restarted.pong, true);
    assert.equal(restarted.echo, 7);
  } finally {
    await timeoutBridge.close();
  }

  const crashBridge = createFakeBridge(scriptPath);
  try {
    await assert.rejects(
      crashBridge.request("crash", {}, 5000),
      /exited \(code=3/,
    );
    assert.equal(crashBridge.child, null);
    const restarted = await crashBridge.request("ping", { value: "after-crash" }, 5000);
    assert.equal(restarted.pong, true);
    assert.equal(restarted.echo, "after-crash");
  } finally {
    await crashBridge.close();
  }

  const mismatchScript = writeFakeBridgeScript(tempDir("gap-fake-mismatch-"), {
    ready: { ready: true, protocolVersion: PROTOCOL_VERSION + 1 },
    tail: 'rl.on("line", () => {});',
  });
  const mismatchBridge = createFakeBridge(mismatchScript);
  try {
    await assert.rejects(
      mismatchBridge.request("ping", {}, 5000),
      /protocolVersion 2 does not match server protocol 1/,
    );
    assert.equal(mismatchBridge.child, null);
  } finally {
    await mismatchBridge.close();
  }

  const failedScript = writeFakeBridgeScript(tempDir("gap-fake-failed-"), {
    ready: { ready: false, error: 123 },
    tail: 'rl.on("line", () => {});',
  });
  const failedBridge = createFakeBridge(failedScript);
  try {
    await assert.rejects(
      failedBridge.request("ping", {}, 5000),
      /failed to start: 123\./,
    );
  } finally {
    await failedBridge.close();
  }

  const exitScript = writeFakeBridgeScript(tempDir("gap-fake-exit-"), {
    lines: ['process.exit(4);'],
  });
  const exitBridge = createFakeBridge(exitScript);
  try {
    await assert.rejects(exitBridge.request("ping", {}, 5000), /exited \(code=4/);
  } finally {
    await exitBridge.close();
  }
});

test("MCP server respawns a crashed bridge process", async () => {
  const dir = tempDir("gap-server-crash-");
  const marker = join(dir, "crashed.marker");
  const scriptPath = writeFakeBridgeScript(dir, {
    imports: ['import { existsSync, writeFileSync } from "node:fs";'],
    tail: `
const marker = ${JSON.stringify(marker)};
const manifest = ${JSON.stringify(FIXTURE_MANIFEST)};
rl.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const send = (payload) => console.log("@agent-play " + JSON.stringify({ id: message.id, ...payload }));
  if (message.cmd === "manifest") {
    send({ ok: true, manifest });
  } else if (message.cmd === "scenarios") {
    send({ ok: true, scenarios: manifest.scenarios });
  } else if (message.cmd === "reset") {
    send({ ok: true, seed: message.seed, tick: 0, observation: { tick: 0, seed: message.seed } });
  } else if (message.cmd === "observe") {
    if (!existsSync(marker)) {
      writeFileSync(marker, "crashed");
      process.exit(2);
    }
    send({ ok: true, seed: 1, tick: 0, observation: { tick: 0 } });
  } else {
    send({ ok: false, error: "unknown command" });
  }
});
`,
  });
  const server = createServerWithOutput({
    projectDir: tempDir("gap-server-crash-project-"),
    godotPath: process.execPath,
    adapterPath: "res://Fixture/FakeAdapter.gd",
    replaysDir: tempDir("gap-server-crash-replays-"),
  });
  server.bridge.buildGodotArgs = () => [scriptPath];
  try {
    const listed = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });
    assert.deepEqual(listed.result.tools.map((tool) => tool.name), TOOL_NAMES);

    const crashed = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "observe", arguments: {} },
    });
    assert.equal(crashed.result.isError, true);
    assert.match(crashed.result.content[0].text, /exited \(code=2/);

    const restarted = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "observe", arguments: {} },
    });
    assert.equal(restarted.result.isError, undefined);
    assert.deepEqual(restarted.result.structuredContent.observation, { tick: 0 });

    const reset = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "reset", arguments: { seed: 9 } },
    });
    assert.equal(reset.result.isError, undefined);
    assert.equal(reset.result.structuredContent.seed, 9);
  } finally {
    await server.shutdown();
  }
});

test("validateManifest rejects malformed manifest edge cases", () => {
  const withOverrides = (overrides) => ({ ...FIXTURE_MANIFEST, ...overrides });
  for (const invalid of [undefined, null, [], "text", 0, true]) {
    assert.throws(() => validateManifest(invalid), /invalid manifest/);
  }
  for (const observationSchemaVersion of [undefined, null, 0, -1, 1.5, "1"]) {
    assert.throws(
      () => validateManifest(withOverrides({ observationSchemaVersion })),
      /observationSchemaVersion must be a positive integer/,
    );
  }
  for (const name of ["", "   ", 5, null]) {
    assert.throws(() => validateManifest(withOverrides({ name })), /has no name/);
  }
  for (const description of ["", "   ", 5, null]) {
    assert.throws(() => validateManifest(withOverrides({ description })), /has no description/);
  }
  for (const actionSchema of [null, [], "x", 5]) {
    assert.throws(() => validateManifest(withOverrides({ actionSchema })), /actionSchema must be a JSON object/);
  }
  for (const observationSchema of [null, [], "x", 5]) {
    assert.throws(
      () => validateManifest(withOverrides({ observationSchema })),
      /observationSchema must be a JSON object/,
    );
  }
  for (const field of ["metrics", "policies", "scenarios"]) {
    for (const value of [null, {}, "x", 5]) {
      assert.throws(() => validateManifest(withOverrides({ [field]: value })), /metrics, policies and scenarios/);
    }
  }

  for (const entry of [null, "x", 5, []]) {
    assert.throws(() => validateManifest(withOverrides({ metrics: [entry] })), /invalid metric entry/);
    assert.throws(() => validateManifest(withOverrides({ policies: [entry] })), /invalid policy entry/);
    assert.throws(() => validateManifest(withOverrides({ scenarios: [entry] })), /invalid scenario entry/);
  }
  for (const name of ["", "   ", 5, null]) {
    assert.throws(
      () => validateManifest(withOverrides({ metrics: [{ name, kind: "number", description: "Metric." }] })),
      /invalid metric entry/,
    );
  }
  for (const kind of [undefined, null, "bool", "number "]) {
    assert.throws(
      () => validateManifest(withOverrides({ metrics: [{ name: "m", kind, description: "Metric." }] })),
      /invalid kind/,
    );
  }
  for (const name of ["1x", "bad name", "bad-name", "a.b"]) {
    assert.throws(
      () => validateManifest(withOverrides({ metrics: [{ name, kind: "number", description: "Metric." }] })),
      /must be an identifier/,
    );
  }
  for (const name of ["and", "or", "AND", "Or"]) {
    assert.throws(
      () => validateManifest(withOverrides({ metrics: [{ name, kind: "number", description: "Metric." }] })),
      /reserved condition keyword/,
    );
  }
  assert.throws(
    () =>
      validateManifest(
        withOverrides({
          metrics: [...FIXTURE_MANIFEST.metrics, { name: "STATE", kind: "number", description: "Dup." }],
        }),
      ),
    /duplicate metric 'STATE'/,
  );
  for (const description of [undefined, "", "   ", 5]) {
    assert.throws(
      () => validateManifest(withOverrides({ metrics: [{ name: "m", kind: "number", description }] })),
      /metric 'm' has no description/,
    );
  }
  assert.doesNotThrow(() =>
    validateManifest(
      withOverrides({
        metrics: [...FIXTURE_MANIFEST.metrics, { name: "gracz_żółć", kind: "number", description: "Unicode." }],
      }),
    ),
  );

  for (const name of ["", "   ", 5, null]) {
    assert.throws(
      () => validateManifest(withOverrides({ policies: [{ name, description: "Policy." }] })),
      /invalid policy entry/,
    );
  }
  assert.throws(
    () =>
      validateManifest(
        withOverrides({
          policies: [...FIXTURE_MANIFEST.policies, { name: "IDLE", description: "Dup." }],
        }),
      ),
    /duplicate policy 'IDLE'/,
  );
  for (const description of [undefined, "", "   ", 5]) {
    assert.throws(
      () => validateManifest(withOverrides({ policies: [{ name: "idle", description }] })),
      /policy 'idle' has no description/,
    );
  }
  for (const optionsSchema of [[], "x", 5, true]) {
    assert.throws(
      () => validateManifest(withOverrides({ policies: [{ name: "idle", description: "Policy.", optionsSchema }] })),
      /optionsSchema must be a JSON object/,
    );
  }
  assert.doesNotThrow(() =>
    validateManifest(
      withOverrides({
        defaultPolicy: null,
        policies: [{ name: "idle", description: "Policy.", optionsSchema: null }],
      }),
    ),
  );

  for (const defaultPolicy of [5, true, [], {}]) {
    assert.throws(
      () => validateManifest(withOverrides({ defaultPolicy })),
      /defaultPolicy must be a string or null/,
    );
  }
  assert.throws(
    () => validateManifest(withOverrides({ defaultPolicy: "missing_policy" })),
    /defaultPolicy 'missing_policy' is not declared in policies/,
  );
  assert.doesNotThrow(() => validateManifest(withOverrides({ defaultPolicy: "IDLE" })));
  assert.doesNotThrow(() => validateManifest(withOverrides({ defaultPolicy: "   " })));

  for (const id of ["", "   ", 5, null]) {
    assert.throws(
      () => validateManifest(withOverrides({ scenarios: [{ ...FIXTURE_MANIFEST.scenarios[0], id }] })),
      /invalid scenario entry/,
    );
  }
  assert.throws(
    () =>
      validateManifest(
        withOverrides({
          scenarios: [
            FIXTURE_MANIFEST.scenarios[0],
            { ...FIXTURE_MANIFEST.scenarios[0], id: "IDLE-2S" },
          ],
        }),
      ),
    /duplicate scenario 'IDLE-2S'/,
  );
  for (const description of [undefined, "", "   ", 5]) {
    assert.throws(
      () =>
        validateManifest(
          withOverrides({ scenarios: [{ ...FIXTURE_MANIFEST.scenarios[0], description }] }),
        ),
      /scenario 'idle-2s' has no description/,
    );
  }
  for (const policy of [undefined, "", "   ", 5, "missing_policy"]) {
    assert.throws(
      () => validateManifest(withOverrides({ scenarios: [{ ...FIXTURE_MANIFEST.scenarios[0], policy }] })),
      /unknown policy/,
    );
  }
  assert.doesNotThrow(() =>
    validateManifest(withOverrides({ scenarios: [{ ...FIXTURE_MANIFEST.scenarios[0], policy: "IDLE" }] })),
  );
  for (const seed of [undefined, null, -1, 1.5, "1", true, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(
      () => validateManifest(withOverrides({ scenarios: [{ ...FIXTURE_MANIFEST.scenarios[0], seed }] })),
      /seed must be a non-negative integer/,
    );
  }
  assert.doesNotThrow(() =>
    validateManifest(
      withOverrides({
        scenarios: [{ ...FIXTURE_MANIFEST.scenarios[0], seed: Number.MAX_SAFE_INTEGER }],
      }),
    ),
  );
  for (const condition of [undefined, "", "   ", 5]) {
    assert.throws(
      () => validateManifest(withOverrides({ scenarios: [{ ...FIXTURE_MANIFEST.scenarios[0], condition }] })),
      /has no condition/,
    );
  }
  for (const timeoutMs of [undefined, null, 99, 60001, 100.5, "1000", true]) {
    assert.throws(
      () => validateManifest(withOverrides({ scenarios: [{ ...FIXTURE_MANIFEST.scenarios[0], timeoutMs }] })),
      /timeoutMs must be between 100 and 60000/,
    );
  }
  for (const timeoutMs of [100, 60000]) {
    assert.doesNotThrow(() =>
      validateManifest(withOverrides({ scenarios: [{ ...FIXTURE_MANIFEST.scenarios[0], timeoutMs }] })),
    );
  }
  for (const options of [[], "x", 5, true]) {
    assert.throws(
      () => validateManifest(withOverrides({ scenarios: [{ ...FIXTURE_MANIFEST.scenarios[0], options }] })),
      /options must be a JSON object/,
    );
  }
  assert.doesNotThrow(() =>
    validateManifest(withOverrides({ scenarios: [{ ...FIXTURE_MANIFEST.scenarios[0], options: null }] })),
  );
  assert.doesNotThrow(() =>
    validateManifest({
      protocolVersion: PROTOCOL_VERSION,
      name: "empty",
      description: "Empty manifest.",
      observationSchemaVersion: 1,
      actionSchema: {},
      observationSchema: {},
      metrics: [],
      policies: [],
      scenarios: [],
    }),
  );
});
