import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { AgentPlayBridge } from "../src/bridge.js";
import {
  buildCapabilities,
  formatCapabilitiesInstructions,
  getCapabilities,
} from "../src/capabilities.js";
import {
  ADDON_MANIFEST_FILE,
  AddonError,
  inspectInstalledAddon,
  updateInstalledAddon,
} from "../src/addon.js";
import {
  CliError,
  PACKAGE_ROOT,
  formatInstallInstructions,
  formatUpdateAddonInstructions,
  installAddon,
  parseCliArgs,
  resolveGodotPath,
  updateAddon,
  usage,
} from "../src/cli.js";
import { buildClientConfig, CLI_PATH, CLIENT_NAMES, SERVER_KEY } from "../src/clients.js";
import {
  checkAddon,
  checkBridgeTarget,
  checkExportPresets,
  checkGodotExecutable,
  checkNodeVersion,
  checkProject,
  checkReplayDirectory,
  checkReplayGitIgnore,
  checkRuntimeLauncher,
  formatDoctorReport,
  parseGodotVersionOutput,
  runDoctor,
} from "../src/doctor.js";
import { isPathIgnored } from "../src/ignore.js";
import { formatInitInstructions, initProject } from "../src/init.js";
import {
  OLDEST_REPLAY_SCHEMA_VERSION,
  PROTOCOL_VERSION,
  REPLAY_SCHEMA_VERSION,
  RUNTIME_FEATURES,
  RUNTIME_KIND,
  SERVER_NAME,
  SERVER_VERSION,
} from "../src/protocol.js";
import { ReplayError, parseReplayText, validateReplayMetadata } from "../src/replay.js";
import {
  diffReplays,
  formatReplayDiff,
  parseObservationSchema,
} from "../src/replay-diff.js";
import { initAdapter, ScaffoldError } from "../src/scaffold.js";
import { buildTools, createAgentPlayServer, validateManifest } from "../src/server.js";
import { buildVerifyGodotArgs, resolveReplayFile, VerifyReplayError } from "../src/verify.js";
import {
  diffReplayTexts,
  formatHumanReport,
  formatJUnitReport,
  runScenarios,
  runTestCommand,
  selectScenarios,
  TestRunnerError,
} from "../src/test-runner.js";
import {
  buildAssetStoreZip,
  buildReleaseNotes,
  checkRelease,
  collectAssetStoreFiles,
  createZip,
  extractChangelogSection,
  extractZip,
  packageAssetStore,
  packageRelease,
  parseReleaseArgs,
  parseReleaseTag,
  readPackageJson,
  readZip,
  ReleaseError,
  smokeTestRelease,
  validateArchiveLayout,
  validateAssetStoreLayout,
  validatePackageMetadata,
  validateRelease,
} from "../scripts/release.mjs";
import {
  BenchmarkError,
  evaluateThresholds,
  formatBenchmarkReport,
  parseBenchmarkArgs,
  SMOKE_THRESHOLDS,
  usage as benchmarkUsage,
} from "../scripts/benchmark.mjs";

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

function runNpm(args, cwd) {
  const result = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    shell: process.platform === "win32",
  });
  assert.equal(
    result.status,
    0,
    `npm ${args.join(" ")} failed (${result.status}): ${result.stdout}\n${result.stderr}`,
  );
  return result;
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
  assert.deepEqual(parseCliArgs(["capabilities"], { cwd, env: {} }), {
    command: "capabilities",
    json: false,
  });
  assert.deepEqual(parseCliArgs(["capabilities", "--json"], { cwd, env: {} }), {
    command: "capabilities",
    json: true,
  });
  assert.deepEqual(parseCliArgs(["--capabilities"], { cwd, env: {} }), {
    command: "capabilities",
    json: false,
  });
  assert.deepEqual(parseCliArgs(["capabilities", "--help"], { cwd, env: {} }), { command: "help" });
  assert.throws(
    () => parseCliArgs(["capabilities", "--bogus"], { cwd, env: {} }),
    (error) => error instanceof CliError && /Unknown capabilities option: --bogus/.test(error.message),
  );

  const withAudit = parseCliArgs(
    ["--project", "game", "--bridge-scene", "res://Bridge.tscn", "--strict-audit"],
    { cwd, env: {} },
  );
  assert.equal(withAudit.strictAudit, true);
  const auditFromEnv = parseCliArgs(
    ["--project", "game", "--bridge-scene", "res://Bridge.tscn"],
    { cwd, env: { AGENT_PLAY_STRICT_AUDIT: "true" } },
  );
  assert.equal(auditFromEnv.strictAudit, true);
  assert.equal(defaults.strictAudit, false);
});

test("cli parses verify-replay options and rejects invalid invocations", () => {
  const cwd = tempDir("gap-verify-cli-");
  const parsed = parseCliArgs(
    [
      "verify-replay",
      "partial-run",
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
      "--repeat",
      "10",
      "--realtime",
      "--godot-arg=--fixed-fps",
      "--godot-arg",
      "30",
      "--strict-audit",
      "--verbose",
    ],
    { cwd, env: {} },
  );
  assert.equal(parsed.command, "verify-replay");
  assert.equal(parsed.target, "partial-run");
  assert.equal(parsed.cwd, cwd);
  assert.equal(parsed.projectDir, join(cwd, "game"));
  assert.equal(parsed.godotPath, "/opt/godot");
  assert.equal(parsed.adapterPath, "res://AgentPlay/GameAdapter.gd");
  assert.equal(parsed.runtimePath, "res://addons/agent_play/agent_play_bridge_main.gd");
  assert.equal(parsed.bridgeScene, "");
  assert.equal(parsed.replaysDir, join(cwd, "replays"));
  assert.equal(parsed.repeat, 10);
  assert.equal(parsed.realtime, true);
  assert.equal(parsed.strictAudit, true);
  assert.equal(parsed.verbose, true);
  assert.deepEqual(parsed.godotArgs, ["--fixed-fps", "30"]);

  const defaults = parseCliArgs(["verify-replay", "saved-run", "--adapter", "res://Adapter.gd"], {
    cwd,
    env: {},
  });
  assert.equal(defaults.repeat, 1);
  assert.equal(defaults.realtime, false);
  assert.equal(defaults.strictAudit, false);
  assert.equal(defaults.projectDir, cwd);
  assert.equal(defaults.replaysDir, join(cwd, ".agent-play", "replays"));
  assert.equal(defaults.verbose, false);
  assert.deepEqual(defaults.godotArgs, []);

  const fromEnv = parseCliArgs(["verify-replay", "saved-run"], {
    cwd,
    env: {
      AGENT_PLAY_ADAPTER: "res://AgentPlay/EnvAdapter.gd",
      AGENT_PLAY_REPLAYS_DIR: "env-replays",
      AGENT_PLAY_STRICT_AUDIT: "1",
      GODOT_BIN: "env-godot",
    },
  });
  assert.equal(fromEnv.adapterPath, "res://AgentPlay/EnvAdapter.gd");
  assert.equal(fromEnv.replaysDir, join(cwd, "env-replays"));
  assert.equal(fromEnv.godotPath, "env-godot");
  assert.equal(fromEnv.strictAudit, true);

  const equalsRepeat = parseCliArgs(
    ["verify-replay", "saved-run", "--bridge-scene", "res://Bridge.tscn", "--repeat=3"],
    { cwd, env: {} },
  );
  assert.equal(equalsRepeat.bridgeScene, "res://Bridge.tscn");
  assert.equal(equalsRepeat.repeat, 3);

  assert.deepEqual(parseCliArgs(["verify-replay", "--help"], { cwd, env: {} }), { command: "help" });

  assert.throws(
    () => parseCliArgs(["verify-replay"], { cwd, env: { AGENT_PLAY_ADAPTER: "res://A.gd" } }),
    (error) => error instanceof CliError && /requires a replay name or path/.test(error.message),
  );
  assert.throws(
    () =>
      parseCliArgs(["verify-replay", "one", "two", "--adapter", "res://A.gd"], { cwd, env: {} }),
    (error) => error instanceof CliError && /Unexpected argument: two/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["verify-replay", "saved"], { cwd, env: {} }),
    (error) => error instanceof CliError && /Provide --adapter/.test(error.message),
  );
  assert.throws(
    () =>
      parseCliArgs(["verify-replay", "saved", "--adapter", "res://A.gd", "--bogus", "x"], {
        cwd,
        env: {},
      }),
    (error) => error instanceof CliError && /Unknown verify-replay option: --bogus/.test(error.message),
  );
  for (const value of ["0", "-1", "abc", "1001", ""]) {
    assert.throws(
      () =>
        parseCliArgs(
          ["verify-replay", "saved", "--adapter", "res://A.gd", `--repeat=${value}`],
          { cwd, env: {} },
        ),
      (error) =>
        error instanceof CliError &&
        /'--repeat' must be an integer between 1 and 1000\./.test(error.message),
    );
  }
  assert.throws(
    () => parseCliArgs(["verify-replay", "saved", "--adapter", "res://A.gd", "--repeat"], {
      cwd,
      env: {},
    }),
    (error) => error instanceof CliError && /requires a value/.test(error.message),
  );
});

test("verify-replay resolves replay files and builds fast or realtime Godot arguments", () => {
  const cwd = tempDir("gap-verify-files-");
  const replaysDir = join(cwd, "replays");
  mkdirSync(replaysDir, { recursive: true });
  const namedReplay = join(replaysDir, "partial-run.json");
  writeFileSync(namedReplay, "{}");

  assert.equal(resolveReplayFile("partial-run", { cwd, replaysDir }), namedReplay);
  const nested = join(cwd, "custom", "saved.json");
  mkdirSync(join(cwd, "custom"), { recursive: true });
  writeFileSync(nested, "{}");
  assert.equal(resolveReplayFile(nested, { cwd, replaysDir }), nested);
  assert.equal(resolveReplayFile(join("custom", "saved.json"), { cwd, replaysDir }), nested);
  assert.equal(resolveReplayFile("partial-run.json", { cwd: replaysDir, replaysDir }), namedReplay);

  for (const [target, pattern] of [
    ["missing-run", /Replay not found:/],
    [join("custom", "missing.json"), /Replay not found:/],
    ["bad name", /'name' must match/],
    ["", /requires a replay name or path/],
  ]) {
    assert.throws(
      () => resolveReplayFile(target, { cwd, replaysDir }),
      (error) => error instanceof VerifyReplayError && pattern.test(error.message),
    );
  }

  assert.deepEqual(buildVerifyGodotArgs([], false), ["--fixed-fps", "60"]);
  assert.deepEqual(buildVerifyGodotArgs(["--verbose"], false), ["--verbose", "--fixed-fps", "60"]);
  assert.deepEqual(buildVerifyGodotArgs([], true), []);
  assert.deepEqual(buildVerifyGodotArgs(["--verbose"], true), ["--verbose"]);
  assert.deepEqual(buildVerifyGodotArgs(["--fixed-fps", "30"], false), ["--fixed-fps", "30"]);
  assert.deepEqual(buildVerifyGodotArgs(["--fixed-fps=30"], false), ["--fixed-fps=30"]);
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
  assert.match(readme, /verify-replay/);
  assert.match(readme, /--strict-audit/);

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
  const installedManifest = JSON.parse(
    readFileSync(join(projectDir, "addons", "agent_play", ADDON_MANIFEST_FILE), "utf8"),
  );
  assert.equal(installedManifest.runtime, RUNTIME_KIND);
  assert.deepEqual(installedManifest.features, RUNTIME_FEATURES.map((feature) => feature.id));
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
  assert.equal(runUntil.inputSchema.properties.maxTicks.minimum, 1);
  assert.equal(runUntil.inputSchema.properties.maxTicks.maximum, 36000);
  assert.match(runUntil.inputSchema.properties.maxTicks.description, /Tick budget/);
  assert.match(runUntil.inputSchema.properties.maxTicks.description, /outcome 'maxTicks'/);
  assert.match(runUntil.description, /maxTicks is reached/);
  assert.match(runUntil.description, /pending options/);
  assert.match(runUntil.description, /'choice'/);
  assert.deepEqual(runUntil.inputSchema.required, ["condition"]);
  assert.match(runUntil.description, /state \(text: Run state\.\)/);
  assert.match(runUntil.description, /time \(number: Simulated seconds\.\)/);
  assert.match(runUntil.description, /chase_attack: Chase and attack\./);
  assert.match(runUntil.description, /stopDistance/);
  assert.match(runUntil.description, /Default policy: chase_attack\./);

  assert.match(byName.step.description, /Fields: moveX, moveZ, attack, pause\./);
  assert.match(byName.step.description, /'choices' array/);
  assert.match(byName.step.description, /'choice' action field/);
  assert.match(byName.observe.description, /observation schema version 1/);
  assert.match(byName.observe.description, /'choices' array/);
  assert.match(byName.list_scenarios.description, /maxTicks/);
  assert.match(byName.save_replay.description, /schemaVersion 2 replay/);
  assert.match(byName.load_replay.description, /schemaVersion 2 checks adapter, protocolVersion/);
  assert.match(byName.load_replay.description, /schemaVersion 1 replays are still accepted/);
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

test("capabilities expose package, protocol and runtime feature identifiers", () => {
  const capabilities = getCapabilities();
  assert.equal(capabilities.name, SERVER_NAME);
  assert.equal(capabilities.version, SERVER_VERSION);
  assert.equal(capabilities.protocolVersion, PROTOCOL_VERSION);
  assert.equal(capabilities.replaySchemaVersion, REPLAY_SCHEMA_VERSION);
  assert.equal(capabilities.oldestReplaySchemaVersion, OLDEST_REPLAY_SCHEMA_VERSION);
  assert.equal(capabilities.runtime, RUNTIME_KIND);
  assert.deepEqual(capabilities.features, RUNTIME_FEATURES.map((feature) => feature.id));
  for (const feature of ["choices", "maxTicks", "policyOptions", "bundledRuntime"]) {
    assert.ok(capabilities.features.includes(feature), `missing capability ${feature}`);
  }
  assert.equal(new Set(capabilities.features).size, capabilities.features.length);
  for (const entry of RUNTIME_FEATURES) {
    assert.match(entry.since, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  }
  assert.deepEqual(buildCapabilities({ runtime: "custom", features: ["choices"], version: "9.9.9" }), {
    name: SERVER_NAME,
    version: "9.9.9",
    protocolVersion: PROTOCOL_VERSION,
    replaySchemaVersion: REPLAY_SCHEMA_VERSION,
    oldestReplaySchemaVersion: OLDEST_REPLAY_SCHEMA_VERSION,
    runtime: "custom",
    features: ["choices"],
  });
  const text = formatCapabilitiesInstructions(capabilities);
  assert.match(text, /godot-agent-play 0\.1\.1/);
  assert.match(text, /Features \(4\): choices, maxTicks, policyOptions, bundledRuntime/);
});

test("package manifest names the CLI and protocol constants stay aligned", () => {
  const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8"));
  assert.equal(pkg.name, SERVER_NAME);
  assert.equal(pkg.version, SERVER_VERSION);
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  assert.equal(pkg.bin["godot-agent-play"], "mcp-server/bin/godot-agent-play.js");
  assert.equal(pkg.type, "module");
  assert.equal(pkg.publishConfig?.access, "public");
  assert.equal(pkg.engines?.node, ">=22");
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.includes("godot"));
  assert.equal(pkg.repository?.url, "git+https://github.com/sighmonk/godot-agent-play.git");
  assert.match(pkg.homepage, /^https:\/\//);
  assert.match(pkg.bugs?.url, /^https:\/\//);
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes("addons/agent_play"));
  assert.ok(pkg.files.includes("CHANGELOG.md"));
  assert.ok(pkg.files.includes("docs/*.md"));
  assert.ok(!pkg.files.includes("Fixture"));
  assert.ok(!pkg.files.includes("docs"));
  assert.equal(pkg.scripts["release:check"], "node mcp-server/scripts/release.mjs check");
  assert.equal(pkg.scripts["release:smoke"], "node mcp-server/scripts/release.mjs smoke");
  assert.equal(
    pkg.scripts["release:asset-store"],
    "node mcp-server/scripts/release.mjs asset-store",
  );
  assert.equal(
    pkg.scripts["release:asset-store:smoke"],
    "node mcp-server/scripts/release.mjs asset-store-smoke",
  );
  assert.equal(REPLAY_SCHEMA_VERSION, 2);
  assert.equal(OLDEST_REPLAY_SCHEMA_VERSION, 1);
});

const REPLAY_METADATA = {
  adapter: "fixture",
  protocolVersion: PROTOCOL_VERSION,
  observationSchemaVersion: 1,
  manifestHash: "a".repeat(64),
  godotVersion: "4.8.stable",
};

const REPLAY_OBSERVATION_SCHEMA = {
  type: "object",
  required: ["schemaVersion", "tick", "seed", "state", "timeSeconds", "player", "enemy", "kills"],
  properties: {
    schemaVersion: { type: "integer", const: 1 },
    tick: { type: "integer" },
    seed: { type: "integer" },
    state: { type: "string", enum: ["Running", "Paused"], description: "Run state." },
    timeSeconds: { type: "number" },
    player: {
      type: "object",
      required: ["x", "z"],
      properties: { x: { type: "number" }, z: { type: "number" } },
    },
    enemy: {
      type: "object",
      required: ["x", "z", "health"],
      properties: {
        x: { type: "number" },
        z: { type: "number" },
        health: { type: "integer" },
      },
    },
    kills: { type: "integer" },
  },
};

function replayDocument(overrides = {}) {
  return {
    schemaVersion: REPLAY_SCHEMA_VERSION,
    metadata: { ...REPLAY_METADATA },
    seed: 24301,
    ticks: 2,
    inputs: [
      { moveX: 0, moveZ: 1, attack: false, pause: false },
      { moveX: 0, moveZ: 1, attack: true, pause: false },
    ],
    observations: [
      {
        schemaVersion: 1,
        tick: 0,
        seed: 24301,
        state: "Running",
        timeSeconds: 0,
        player: { x: 0, z: 0 },
        enemy: { x: -0.25, z: 3, health: 30 },
        kills: 0,
      },
      {
        schemaVersion: 1,
        tick: 1,
        seed: 24301,
        state: "Running",
        timeSeconds: 0.016667,
        player: { x: 0, z: 0.08 },
        enemy: { x: -0.25, z: 3, health: 30 },
        kills: 0,
      },
      {
        schemaVersion: 1,
        tick: 2,
        seed: 24301,
        state: "Running",
        timeSeconds: 0.033333,
        player: { x: 0, z: 0.16 },
        enemy: { x: -0.25, z: 3, health: 30 },
        kills: 0,
      },
    ],
    ...overrides,
  };
}

function legacyV1ReplayDocument() {
  const document = replayDocument();
  delete document.metadata;
  document.schemaVersion = OLDEST_REPLAY_SCHEMA_VERSION;
  return document;
}

function parseDocument(document) {
  return parseReplayText(JSON.stringify(document));
}

test("replay parser accepts v1 and v2 envelopes and validates metadata and fields", () => {
  const v2 = parseDocument(replayDocument());
  assert.equal(v2.schemaVersion, 2);
  assert.deepEqual(v2.metadata, REPLAY_METADATA);
  assert.equal(v2.seed, 24301);
  assert.equal(v2.ticks, 2);
  assert.equal(v2.inputs.length, 2);
  assert.equal(v2.observations.length, 3);

  const v1 = parseDocument(legacyV1ReplayDocument());
  assert.equal(v1.schemaVersion, 1);
  assert.equal(v1.metadata, null);
  assert.equal(v1.seed, 24301);
  assert.equal(v1.inputs.length, 2);

  const withoutGodotVersion = replayDocument();
  delete withoutGodotVersion.metadata.godotVersion;
  const parsedMinimal = parseDocument(withoutGodotVersion);
  assert.deepEqual(parsedMinimal.metadata, {
    adapter: "fixture",
    protocolVersion: 1,
    observationSchemaVersion: 1,
    manifestHash: "a".repeat(64),
  });

  assert.throws(
    () => parseReplayText(" "),
    (error) => error instanceof ReplayError && /Replay is empty\./.test(error.message),
  );
  assert.throws(
    () => parseReplayText("{"),
    (error) => error instanceof ReplayError && /Replay is not valid JSON/.test(error.message),
  );
  assert.throws(
    () => parseReplayText("[]"),
    (error) => error instanceof ReplayError && /Replay must be a JSON object\./.test(error.message),
  );
  assert.throws(
    () => parseReplayText(JSON.stringify({ schemaVersion: "2" })),
    (error) => error instanceof ReplayError && /integer 'schemaVersion'/.test(error.message),
  );
  assert.throws(
    () => parseDocument(replayDocument({ schemaVersion: 3 })),
    (error) =>
      error instanceof ReplayError &&
      /Unsupported replay schemaVersion 3; expected 1 or 2\./.test(error.message),
  );
  const missingMetadata = replayDocument();
  delete missingMetadata.metadata;
  assert.throws(
    () => parseDocument(missingMetadata),
    (error) => error instanceof ReplayError && /requires a 'metadata' object/.test(error.message),
  );
  assert.throws(
    () => parseDocument({ ...legacyV1ReplayDocument(), metadata: REPLAY_METADATA }),
    (error) => error instanceof ReplayError && /unknown field 'metadata'/.test(error.message),
  );
  assert.throws(
    () => parseDocument({ ...replayDocument(), extra: true }),
    (error) => error instanceof ReplayError && /unknown field 'extra'/.test(error.message),
  );
  assert.throws(
    () => validateReplayMetadata({ ...REPLAY_METADATA, extra: true }),
    (error) => error instanceof ReplayError && /unknown field 'extra'/.test(error.message),
  );
  assert.throws(
    () => validateReplayMetadata({ ...REPLAY_METADATA, adapter: " " }),
    (error) => error instanceof ReplayError && /non-empty string 'adapter'/.test(error.message),
  );
  assert.throws(
    () => validateReplayMetadata({ ...REPLAY_METADATA, protocolVersion: 0 }),
    (error) => error instanceof ReplayError && /positive integer 'protocolVersion'/.test(error.message),
  );
  assert.throws(
    () => validateReplayMetadata({ ...REPLAY_METADATA, observationSchemaVersion: "1" }),
    (error) =>
      error instanceof ReplayError && /positive integer 'observationSchemaVersion'/.test(error.message),
  );
  assert.throws(
    () => validateReplayMetadata({ ...REPLAY_METADATA, manifestHash: "" }),
    (error) => error instanceof ReplayError && /non-empty string 'manifestHash'/.test(error.message),
  );
  assert.throws(
    () => validateReplayMetadata({ ...REPLAY_METADATA, godotVersion: " " }),
    (error) =>
      error instanceof ReplayError && /'godotVersion' must be a non-empty string/.test(error.message),
  );
  assert.throws(
    () => parseDocument(replayDocument({ seed: -1 })),
    (error) => error instanceof ReplayError && /non-negative integer 'seed'/.test(error.message),
  );
  assert.throws(
    () => parseDocument(replayDocument({ ticks: 1 })),
    (error) => error instanceof ReplayError && /'ticks' must equal the number of inputs/.test(error.message),
  );
  assert.throws(
    () => parseDocument(replayDocument({ observations: [{ tick: 0 }] })),
    (error) => error instanceof ReplayError && /expected 3 observations/.test(error.message),
  );
  assert.throws(
    () => parseDocument(replayDocument({ inputs: [1, 2] })),
    (error) => error instanceof ReplayError && /inputs must be JSON objects/.test(error.message),
  );
  assert.throws(
    () => parseDocument(replayDocument({ observations: [{}, "x", {}] })),
    (error) => error instanceof ReplayError && /observations must be JSON objects/.test(error.message),
  );
});

test("replay-diff parses files, schema and optional adapter options and rejects invalid invocations", () => {
  const cwd = tempDir("gap-diff-cli-");
  const base = parseCliArgs(["replay-diff", "a.json", "b.json"], { cwd, env: {} });
  assert.deepEqual(base, {
    command: "replay-diff",
    fileA: join(cwd, "a.json"),
    fileB: join(cwd, "b.json"),
    schemaPath: "",
    projectDir: cwd,
    adapterPath: "",
    runtimePath: "",
    bridgeScene: "",
    godotPath: "",
    godotArgs: [],
  });

  const withSchema = parseCliArgs(["replay-diff", "a.json", "b.json", "--schema", "schema.json"], {
    cwd,
    env: {},
  });
  assert.equal(withSchema.schemaPath, join(cwd, "schema.json"));
  assert.equal(
    parseCliArgs(["replay-diff", "a.json", "b.json", "--schema=schema.json"], { cwd, env: {} }).schemaPath,
    join(cwd, "schema.json"),
  );

  const withAdapter = parseCliArgs(
    [
      "replay-diff",
      "a.json",
      "b.json",
      "--project",
      "game",
      "--adapter",
      "res://AgentPlay/GameAdapter.gd",
      "--godot-arg=--fixed-fps",
      "--godot-arg",
      "60",
    ],
    { cwd, env: { GODOT_BIN: "env-godot" } },
  );
  assert.equal(withAdapter.projectDir, join(cwd, "game"));
  assert.equal(withAdapter.adapterPath, "res://AgentPlay/GameAdapter.gd");
  assert.equal(withAdapter.godotPath, "env-godot");
  assert.deepEqual(withAdapter.godotArgs, ["--fixed-fps", "60"]);

  const withScene = parseCliArgs(
    ["replay-diff", "a.json", "b.json", "--bridge-scene", "res://Bridge.tscn", "--godot", "/opt/godot"],
    { cwd, env: {} },
  );
  assert.equal(withScene.bridgeScene, "res://Bridge.tscn");
  assert.equal(withScene.godotPath, "/opt/godot");

  assert.deepEqual(parseCliArgs(["replay-diff", "--help"], { cwd, env: {} }), { command: "help" });

  for (const argv of [
    ["replay-diff"],
    ["replay-diff", "a.json"],
    ["replay-diff", "a.json", "b.json", "c.json"],
  ]) {
    assert.throws(
      () => parseCliArgs(argv, { cwd, env: {} }),
      (error) => error instanceof CliError && /requires two replay files/.test(error.message),
    );
  }
  assert.throws(
    () => parseCliArgs(["replay-diff", "a.json", "b.json", "--bogus"], { cwd, env: {} }),
    (error) => error instanceof CliError && /Unknown replay-diff option: --bogus/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["replay-diff", "a.json", "b.json", "--schema"], { cwd, env: {} }),
    (error) => error instanceof CliError && /Option --schema requires a value/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["replay-diff", "a.json", "b.json", "--schema="], { cwd, env: {} }),
    (error) => error instanceof CliError && /Option --schema requires a value/.test(error.message),
  );
  assert.throws(
    () =>
      parseCliArgs(["replay-diff", "a.json", "b.json", "--adapter", "AgentPlay/GameAdapter.gd"], {
        cwd,
        env: {},
      }),
    (error) => error instanceof CliError && /--adapter must be a res:\/\/ path/.test(error.message),
  );
  assert.throws(
    () =>
      parseCliArgs(
        [
          "replay-diff",
          "a.json",
          "b.json",
          "--adapter",
          "res://A.gd",
          "--bridge-scene",
          "res://B.tscn",
        ],
        { cwd, env: {} },
      ),
    (error) => error instanceof CliError && /mutually exclusive/.test(error.message),
  );
  assert.throws(
    () =>
      parseCliArgs(
        ["replay-diff", "a.json", "b.json", "--runtime", "res://addons/agent_play/agent_play_bridge_main.gd"],
        { cwd, env: {} },
      ),
    (error) => error instanceof CliError && /--runtime requires --adapter/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["replay-diff", "a.json", "b.json", "--project", "game"], { cwd, env: {} }),
    (error) => error instanceof CliError && /Provide --adapter/.test(error.message),
  );
});

test("replay-diff reports identical replays and field-level differences", () => {
  const identical = diffReplays(parseDocument(replayDocument()), parseDocument(replayDocument()), {
    fileA: "a.json",
    fileB: "b.json",
  });
  assert.equal(identical.identical, true);
  const identicalText = formatReplayDiff(identical);
  assert.match(
    identicalText,
    /^Replay A: a\.json \(schemaVersion 2, adapter fixture, 2 ticks, 3 observations\)$/m,
  );
  assert.match(
    identicalText,
    /^Replay B: b\.json \(schemaVersion 2, adapter fixture, 2 ticks, 3 observations\)$/m,
  );
  assert.match(identicalText, /^schemaVersion: same \(2\)$/m);
  assert.match(identicalText, /^metadata: identical$/m);
  assert.match(identicalText, /^seed: same \(24301\)$/m);
  assert.match(identicalText, /^ticks: same \(2\)$/m);
  assert.match(identicalText, /^inputs: identical \(2 ticks\)$/m);
  assert.match(identicalText, /^observations: identical \(3 observations\)$/m);
  assert.match(identicalText, /^result: identical$/m);

  const changed = replayDocument();
  changed.metadata.manifestHash = "b".repeat(64);
  changed.seed = 99;
  changed.inputs[1].moveZ = 0;
  changed.observations[1].player.z = 0.16;
  changed.observations[2].kills = 1;
  const diff = diffReplays(parseDocument(replayDocument()), parseDocument(changed), {
    fileA: "a.json",
    fileB: "b.json",
  });
  assert.equal(diff.identical, false);
  assert.deepEqual(
    diff.metadataEntries.map((entry) => [entry.kind, entry.pointer]),
    [["changed", "/metadata/manifestHash"]],
  );
  assert.equal(diff.seedChanged, true);
  assert.deepEqual(diff.differingInputTicks, [1]);
  assert.equal(diff.firstObservationTick, 1);
  const text = formatReplayDiff(diff);
  assert.match(text, /^metadata:$/m);
  assert.ok(text.includes(`  ~ /metadata/manifestHash: "${"a".repeat(64)}" -> "${"b".repeat(64)}"`));
  assert.match(text, /^seed: 24301 -> 99$/m);
  assert.match(text, /^inputs: 1 of 2 ticks differ$/m);
  assert.match(text, /^  ~ \/inputs\/1\/moveZ: 1 -> 0$/m);
  assert.match(text, /^observations: first difference at tick 1$/m);
  assert.match(text, /^  ~ \/observations\/1\/player\/z: 0\.08 -> 0\.16$/m);
  assert.ok(!text.includes("/observations/2"));
  assert.match(text, /^result: different$/m);
});

test("replay-diff compares legacy v1 replays with v2 metadata", () => {
  const v1 = parseDocument(legacyV1ReplayDocument());
  const v1Same = diffReplays(v1, v1, { fileA: "v1a.json", fileB: "v1b.json" });
  assert.equal(v1Same.identical, true);
  const v1Text = formatReplayDiff(v1Same);
  assert.match(v1Text, /^schemaVersion: same \(1\)$/m);
  assert.match(v1Text, /^metadata: none \(schemaVersion 1\)$/m);
  assert.doesNotMatch(v1Text, /adapter fixture/);

  const v1VsV2 = diffReplays(v1, parseDocument(replayDocument()), {
    fileA: "v1.json",
    fileB: "v2.json",
  });
  assert.equal(v1VsV2.identical, false);
  assert.equal(v1VsV2.schemaVersionA, 1);
  assert.equal(v1VsV2.schemaVersionB, 2);
  assert.ok(
    v1VsV2.metadataEntries.some(
      (entry) => entry.kind === "added" && entry.pointer === "/metadata/manifestHash",
    ),
  );
  const text = formatReplayDiff(v1VsV2);
  assert.match(text, /^schemaVersion: 1 -> 2$/m);
  assert.match(text, /^metadata:$/m);
  assert.match(text, /^  \+ \/metadata\/adapter: "fixture"$/m);
  assert.match(text, /^result: different$/m);
});

test("replay-diff uses the observation schema for ordering and field annotations", () => {
  const left = replayDocument();
  const right = replayDocument();
  right.observations[0].state = "Paused";
  right.observations[0].player.x = 0.5;
  delete right.observations[0].enemy.health;
  right.observations[0].bonus = 5;
  const diff = diffReplays(parseDocument(left), parseDocument(right), {
    observationSchema: REPLAY_OBSERVATION_SCHEMA,
    fileA: "a.json",
    fileB: "b.json",
  });
  const text = formatReplayDiff(diff);
  assert.match(text, /^observations: first difference at tick 0$/m);
  assert.match(
    text,
    /^  ~ \/observations\/0\/state: "Running" -> "Paused" \(string: Run state\.\)$/m,
  );
  assert.match(text, /^  ~ \/observations\/0\/player\/x: 0 -> 0\.5 \(number\)$/m);
  assert.match(text, /^  - \/observations\/0\/enemy\/health: 30 \(integer, required\)$/m);
  assert.match(text, /^  \+ \/observations\/0\/bonus: 5 \(not in observation schema\)$/m);
  const stateIndex = text.indexOf("/observations/0/state");
  const playerIndex = text.indexOf("/observations/0/player/x");
  const enemyIndex = text.indexOf("/observations/0/enemy/health");
  const bonusIndex = text.indexOf("/observations/0/bonus");
  assert.ok(stateIndex < playerIndex && playerIndex < enemyIndex && enemyIndex < bonusIndex);

  const noSchema = diffReplays(parseDocument(left), parseDocument(right), {
    fileA: "a.json",
    fileB: "b.json",
  });
  const noSchemaText = formatReplayDiff(noSchema);
  assert.match(noSchemaText, /^  ~ \/observations\/0\/state: "Running" -> "Paused"$/m);
  assert.match(noSchemaText, /^  \+ \/observations\/0\/bonus: 5$/m);
  assert.ok(
    noSchemaText.indexOf("/observations/0/bonus") < noSchemaText.indexOf("/observations/0/enemy/health"),
  );
});

test("replay-diff escapes JSON pointer segments and reports length differences", () => {
  const left = replayDocument();
  left.observations[0]["a/b~c"] = 1;
  const right = replayDocument();
  right.observations[0]["a/b~c"] = 2;
  const escaped = diffReplays(parseDocument(left), parseDocument(right), { fileA: "a", fileB: "b" });
  assert.match(formatReplayDiff(escaped), /~ \/observations\/0\/a~1b~0c: 1 -> 2/);

  const base = replayDocument();
  const longer = replayDocument({
    ticks: 3,
    inputs: [
      { moveX: 0, moveZ: 1, attack: false, pause: false },
      { moveX: 0, moveZ: 1, attack: true, pause: false },
      { moveX: 1, moveZ: 0, attack: false, pause: false },
    ],
    observations: [
      ...base.observations,
      {
        schemaVersion: 1,
        tick: 3,
        seed: 24301,
        state: "Running",
        timeSeconds: 0.05,
        player: { x: 0.08, z: 0.16 },
        enemy: { x: -0.25, z: 3, health: 30 },
        kills: 0,
      },
    ],
  });
  const longerDiff = diffReplays(parseDocument(replayDocument()), parseDocument(longer), {
    fileA: "short.json",
    fileB: "long.json",
  });
  const longerText = formatReplayDiff(longerDiff);
  assert.match(longerText, /^ticks: 2 -> 3$/m);
  assert.match(longerText, /^inputs: 1 of 3 ticks differ \(A has 2, B has 3\)$/m);
  assert.match(
    longerText,
    /^  \+ \/inputs\/2: \{"moveX":1,"moveZ":0,"attack":false,"pause":false\}$/m,
  );
  assert.match(longerText, /^observations: first difference at tick 3 \(missing in A\)$/m);
  assert.match(longerText, /^  \+ \/observations\/3: \{/m);
  assert.match(longerText, /^result: different$/m);

  const reversed = diffReplays(parseDocument(longer), parseDocument(replayDocument()), {
    fileA: "long.json",
    fileB: "short.json",
  });
  const reversedText = formatReplayDiff(reversed);
  assert.match(reversedText, /^ticks: 3 -> 2$/m);
  assert.match(reversedText, /^  - \/inputs\/2:/m);
  assert.match(reversedText, /^observations: first difference at tick 3 \(missing in B\)$/m);
  assert.match(reversedText, /^  - \/observations\/3: \{/m);
});

test("replay-diff caps detailed input and observation differences", () => {
  const ticks = 12;
  const inputs = [];
  const observations = [];
  for (let index = 0; index <= ticks; index++) {
    observations.push({ tick: index, value: 0 });
    if (index < ticks) {
      inputs.push({ moveX: 0, moveZ: 1, attack: false, pause: false });
    }
  }
  const left = replayDocument({ ticks, inputs, observations });
  const right = replayDocument({
    ticks,
    inputs: inputs.map((input, index) => ({ ...input, moveZ: index === 0 ? 1 : 0 })),
    observations,
  });
  const text = formatReplayDiff(
    diffReplays(parseDocument(left), parseDocument(right), { fileA: "a", fileB: "b" }),
  );
  assert.match(text, /^inputs: 11 of 12 ticks differ$/m);
  assert.match(text, /^  ~ \/inputs\/1\/moveZ: 1 -> 0$/m);
  assert.match(text, /^  ~ \/inputs\/10\/moveZ: 1 -> 0$/m);
  assert.doesNotMatch(text, /\/inputs\/11\//);
  assert.match(text, /^  \.\.\. and 1 more differing input ticks$/m);
  assert.match(text, /^observations: identical \(13 observations\)$/m);

  const wideFields = (value) =>
    Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`k${String(index).padStart(2, "0")}`, value]));
  const wideLeft = replayDocument({ ticks: 0, inputs: [], observations: [wideFields(0)] });
  const wideRight = replayDocument({ ticks: 0, inputs: [], observations: [wideFields(1)] });
  const wideText = formatReplayDiff(
    diffReplays(parseDocument(wideLeft), parseDocument(wideRight), { fileA: "a", fileB: "b" }),
  );
  assert.match(wideText, /^observations: first difference at tick 0$/m);
  assert.match(wideText, /^  \.\.\. and 10 more differences$/m);
});

test("replay-diff reads observation schemas from schema or manifest files", () => {
  assert.deepEqual(
    parseObservationSchema(JSON.stringify(REPLAY_OBSERVATION_SCHEMA)),
    REPLAY_OBSERVATION_SCHEMA,
  );
  assert.deepEqual(
    parseObservationSchema(
      JSON.stringify({ observationSchemaVersion: 1, observationSchema: REPLAY_OBSERVATION_SCHEMA }),
    ),
    REPLAY_OBSERVATION_SCHEMA,
  );
  assert.throws(
    () => parseObservationSchema("[]"),
    (error) => error instanceof ReplayError && /must be a JSON object/.test(error.message),
  );
  assert.throws(
    () => parseObservationSchema("{"),
    (error) => error instanceof ReplayError && /is not valid JSON/.test(error.message),
  );
});

test("replay-diff command prints readable diffs and exit codes", () => {
  const cwd = tempDir("gap-diff-bin-");
  const binPath = join(PACKAGE_ROOT, "mcp-server", "bin", "godot-agent-play.js");
  const base = replayDocument();
  const changed = replayDocument();
  changed.metadata.manifestHash = "b".repeat(64);
  changed.seed = 99;
  changed.inputs[1].moveZ = 0;
  changed.observations[1].player.z = 0.16;
  changed.observations[1].bonus = true;
  changed.observations[2].kills = 1;
  const aPath = join(cwd, "a.json");
  const bPath = join(cwd, "b.json");
  writeFileSync(aPath, JSON.stringify(base));
  writeFileSync(bPath, JSON.stringify(changed));

  const run = (args) =>
    spawnSync(process.execPath, [binPath, "replay-diff", ...args], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
    });

  const same = run([aPath, aPath]);
  assert.equal(same.status, 0, same.stderr);
  assert.equal(same.stderr, "");
  assert.match(same.stdout, /^result: identical$/m);

  const diff = run([aPath, bPath]);
  assert.equal(diff.status, 1, diff.stderr);
  assert.equal(diff.stderr, "");
  assert.match(diff.stdout, /^seed: 24301 -> 99$/m);
  assert.match(diff.stdout, /^inputs: 1 of 2 ticks differ$/m);
  assert.match(diff.stdout, /^  ~ \/inputs\/1\/moveZ: 1 -> 0$/m);
  assert.match(diff.stdout, /^observations: first difference at tick 1$/m);
  assert.match(diff.stdout, /^  ~ \/observations\/1\/player\/z: 0\.08 -> 0\.16$/m);
  assert.match(diff.stdout, /^  \+ \/observations\/1\/bonus: true$/m);
  assert.doesNotMatch(diff.stdout, /\/observations\/2/);
  assert.match(diff.stdout, /^result: different$/m);

  const manifestPath = join(cwd, "manifest.json");
  writeFileSync(
    manifestPath,
    JSON.stringify({ name: "fixture", observationSchema: REPLAY_OBSERVATION_SCHEMA }),
  );
  const annotated = run([aPath, bPath, "--schema", manifestPath]);
  assert.equal(annotated.status, 1, annotated.stderr);
  assert.match(annotated.stdout, /~ \/observations\/1\/player\/z: 0\.08 -> 0\.16 \(number\)/);
  assert.match(annotated.stdout, /\+ \/observations\/1\/bonus: true \(not in observation schema\)/);

  const bareSchemaPath = join(cwd, "schema.json");
  writeFileSync(bareSchemaPath, JSON.stringify(REPLAY_OBSERVATION_SCHEMA));
  const bareAnnotated = run([aPath, bPath, `--schema=${bareSchemaPath}`]);
  assert.equal(bareAnnotated.status, 1, bareAnnotated.stderr);
  assert.match(bareAnnotated.stdout, /~ \/observations\/1\/player\/z: 0\.08 -> 0\.16 \(number\)/);

  const badPath = join(cwd, "bad.json");
  writeFileSync(badPath, "{not json");
  const invalid = run([aPath, badPath]);
  assert.equal(invalid.status, 2);
  assert.equal(invalid.stdout, "");
  assert.match(invalid.stderr, /not valid JSON/);

  const missing = run([aPath, join(cwd, "missing.json")]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /Replay file not found:/);

  const badSchemaPath = join(cwd, "bad-schema.json");
  writeFileSync(badSchemaPath, "[]");
  const invalidSchema = run([aPath, bPath, "--schema", badSchemaPath]);
  assert.equal(invalidSchema.status, 2);
  assert.match(invalidSchema.stderr, /must be a JSON object/);

  const missingMetadataDocument = replayDocument();
  delete missingMetadataDocument.metadata;
  const missingMetadataPath = join(cwd, "missing-metadata.json");
  writeFileSync(missingMetadataPath, JSON.stringify(missingMetadataDocument));
  const missingMetadata = run([missingMetadataPath, aPath]);
  assert.equal(missingMetadata.status, 2);
  assert.match(missingMetadata.stderr, /requires a 'metadata' object/);

  const badArgs = run([aPath]);
  assert.equal(badArgs.status, 2);
  assert.match(badArgs.stderr, /requires two replay files/);

  const help = run(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /replay-diff/);
});

test("release tag checks enforce SemVer and keep package, server and changelog versions aligned", () => {
  assert.deepEqual(parseReleaseTag("v0.1.0"), { tag: "v0.1.0", version: "0.1.0", prerelease: false });
  assert.deepEqual(parseReleaseTag("v1.2.3-rc.1"), {
    tag: "v1.2.3-rc.1",
    version: "1.2.3-rc.1",
    prerelease: true,
  });
  for (const invalid of ["0.1.0", "v0.1", "v01.2.3", "v1.2.3/evil", " v0.1.0", ""]) {
    assert.throws(() => parseReleaseTag(invalid), (error) => error instanceof ReleaseError);
  }

  const changelog = [
    "# Changelog",
    "",
    "## [Unreleased]",
    "",
    "## [0.1.0] - 2026-12-27",
    "",
    "### Added",
    "",
    "- Thing.",
    "",
    "## [0.0.9] - 2026-01-01",
    "",
    "- Old.",
    "",
  ].join("\n");
  assert.equal(extractChangelogSection(changelog, "0.1.0"), "### Added\n\n- Thing.");
  assert.equal(extractChangelogSection(changelog, "9.9.9"), null);
  assert.throws(
    () =>
      validateRelease({
        tag: "v0.2.0",
        packageVersion: "0.1.0",
        serverVersion: "0.1.0",
        changelog,
      }),
    (error) => error instanceof ReleaseError && /does not match package\.json/.test(error.message),
  );
  assert.throws(
    () =>
      validateRelease({
        tag: "v0.1.0",
        packageVersion: "0.1.0",
        serverVersion: "0.1.1",
        changelog,
      }),
    (error) =>
      error instanceof ReleaseError && /SERVER_VERSION.*does not match/.test(error.message),
  );
  assert.throws(
    () =>
      validateRelease({
        tag: "v0.1.0",
        packageVersion: "0.1.0",
        serverVersion: "0.1.0",
        changelog: "# Changelog\n\n## [Unreleased]\n",
      }),
    (error) => error instanceof ReleaseError && /has no "## \[0\.1\.0\]"/.test(error.message),
  );
  const info = checkRelease({ tag: `v${SERVER_VERSION}` });
  assert.equal(info.version, SERVER_VERSION);
  assert.ok(info.changelogSection.length > 0);
});

test("release packaging builds a reproducible zip and smoke-tests install-addon", () => {
  const outDir = tempDir("gap-release-dist-");
  const first = packageRelease({ tag: `v${SERVER_VERSION}`, outDir });
  const second = packageRelease({ tag: `v${SERVER_VERSION}`, outDir });
  assert.equal(first.archiveName, `godot-agent-play-v${SERVER_VERSION}.zip`);
  assert.equal(first.version, SERVER_VERSION);
  assert.ok(existsSync(first.archivePath));
  const rootPrefix = `godot-agent-play-v${SERVER_VERSION}/`;
  assert.ok(first.files.every((name) => name.startsWith(rootPrefix)));
  assert.ok(first.files.includes(`${rootPrefix}addons/agent_play/agent_play_bridge_main.gd`));
  assert.ok(first.files.includes(`${rootPrefix}mcp-server/bin/godot-agent-play.js`));
  assert.ok(first.files.includes(`${rootPrefix}CHANGELOG.md`));
  assert.ok(!first.files.some((name) => name.includes("/docs/media/")));

  const firstZip = readFileSync(first.archivePath);
  const secondZip = readFileSync(second.archivePath);
  assert.ok(firstZip.equals(secondZip), "release zip should be reproducible");

  const layout = validateArchiveLayout({ zipBuffer: firstZip, tag: `v${SERVER_VERSION}` });
  assert.equal(layout.version, SERVER_VERSION);
  assert.ok(layout.files.includes("docs/development.md"));
  assert.throws(
    () => validateArchiveLayout({ zipBuffer: firstZip, tag: "v9.9.9" }),
    (error) => error instanceof ReleaseError,
  );

  const result = smokeTestRelease({ tag: `v${SERVER_VERSION}` });
  assert.equal(result.tag, `v${SERVER_VERSION}`);
  assert.equal(result.version, SERVER_VERSION);
  assert.ok(result.files > 20);

  const artifactResult = smokeTestRelease({
    tag: `v${SERVER_VERSION}`,
    artifactPath: first.archivePath,
  });
  assert.equal(artifactResult.version, SERVER_VERSION);

  const extracted = extractZip(firstZip, tempDir("gap-release-unzip-"));
  assert.ok(extracted.includes(`${rootPrefix}package.json`));
});

test("Asset Store archive contains only the addon package and validates its layout", () => {
  const outDir = tempDir("gap-asset-store-dist-");
  const first = packageAssetStore({ tag: `v${SERVER_VERSION}`, outDir });
  const second = packageAssetStore({ tag: `v${SERVER_VERSION}`, outDir });
  assert.equal(first.archiveName, `godot-agent-play-v${SERVER_VERSION}-asset-store.zip`);
  assert.equal(first.version, SERVER_VERSION);
  assert.ok(existsSync(first.archivePath));
  const zip = readFileSync(first.archivePath);
  assert.ok(zip.equals(readFileSync(second.archivePath)), "asset store zip should be reproducible");
  const entries = readZip(zip);
  const names = entries.map((entry) => entry.name);
  assert.ok(names.every((name) => name.startsWith("addons/agent_play/")));
  for (const required of [
    "README.md",
    "LICENSE",
    "icon.svg",
    "agent_play_bridge_main.gd",
    "agent_play_bridge_main.gd.uid",
  ]) {
    assert.ok(names.includes(`addons/agent_play/${required}`), `missing ${required}`);
  }
  assert.ok(!names.some((name) => name.endsWith(".import")));
  for (const forbidden of [
    "project.godot",
    "agent_play_install.json",
    ".gitignore",
    ".gitattributes",
    "mcp-server",
    "Fixture",
    "docs",
  ]) {
    assert.ok(!names.some((name) => name.includes(forbidden)), `unexpected ${forbidden}`);
  }
  const license = entries.find((entry) => entry.name === "addons/agent_play/LICENSE");
  assert.ok(license.data.equals(readFileSync(join(PACKAGE_ROOT, "LICENSE"))));
  assert.ok(
    collectAssetStoreFiles().every((file) => !file.path.endsWith(".import")),
    "collectAssetStoreFiles must skip Godot import metadata",
  );
  const built = buildAssetStoreZip({ tag: `v${SERVER_VERSION}` });
  assert.ok(built.zip.equals(zip));

  const layout = validateAssetStoreLayout({ zipBuffer: zip, tag: `v${SERVER_VERSION}` });
  assert.equal(layout.version, SERVER_VERSION);
  assert.equal(layout.files.length, names.length);

  const outside = createZip([
    ...entries,
    { name: "Fixture/FixtureAdapter.gd", data: Buffer.from("x") },
  ]);
  assert.throws(
    () => validateAssetStoreLayout({ zipBuffer: outside, tag: `v${SERVER_VERSION}` }),
    (error) => error instanceof ReleaseError && /outside addons\/agent_play\//.test(error.message),
  );
  const withoutIcon = createZip(
    entries.filter((entry) => entry.name !== "addons/agent_play/icon.svg"),
  );
  assert.throws(
    () => validateAssetStoreLayout({ zipBuffer: withoutIcon, tag: `v${SERVER_VERSION}` }),
    (error) => error instanceof ReleaseError,
  );
  const badLicense = createZip(
    entries.map((entry) =>
      entry.name === "addons/agent_play/LICENSE"
        ? { name: entry.name, data: Buffer.from("not the license\n") }
        : entry,
    ),
  );
  assert.throws(
    () => validateAssetStoreLayout({ zipBuffer: badLicense, tag: `v${SERVER_VERSION}` }),
    (error) => error instanceof ReleaseError && /LICENSE does not match/.test(error.message),
  );
  const withImport = createZip([
    ...entries,
    { name: "addons/agent_play/icon.svg.import", data: Buffer.from("x") },
  ]);
  assert.throws(
    () => validateAssetStoreLayout({ zipBuffer: withImport, tag: `v${SERVER_VERSION}` }),
    (error) => error instanceof ReleaseError && /excluded file/.test(error.message),
  );
});

test("Asset Store media meet the thumbnail and screenshot size requirements", () => {
  const mediaDir = join(PACKAGE_ROOT, "docs", "media");
  const pngSize = (name) => {
    const buffer = readFileSync(join(mediaDir, name));
    assert.ok(
      buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
      `${name} must be a PNG`,
    );
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  };
  assert.deepEqual(pngSize("asset-store-thumbnail.png"), { width: 1280, height: 720 });
  for (const name of [
    "mcp-tools.png",
    "agent-play-fixture-flow.png",
    "ai-director-demo-chase-after.png",
  ]) {
    const { width, height } = pngSize(name);
    assert.ok(width >= 1280, `${name} width ${width} is below the store minimum 1280`);
    assert.ok(height >= 720, `${name} height ${height} is below the store minimum 720`);
  }
});

test("release zip reader rejects unsafe paths and invalid archives", () => {
  const unsafe = createZip([{ name: "godot-agent-play-v0.1.0/../evil", data: Buffer.from("x") }]);
  assert.throws(
    () => readZip(unsafe),
    (error) => error instanceof ReleaseError && /Unsafe archive entry name/.test(error.message),
  );
  assert.throws(
    () => readZip(Buffer.from("not a zip file")),
    (error) => error instanceof ReleaseError && /not a valid ZIP file/.test(error.message),
  );
});

test("release notes and CLI commands drive the release flow", () => {
  const scriptPath = join(PACKAGE_ROOT, "mcp-server", "scripts", "release.mjs");
  const notes = buildReleaseNotes({ tag: `v${SERVER_VERSION}` });
  assert.match(notes, /^### Added/m);
  assert.ok(notes.includes(`godot-agent-play-v${SERVER_VERSION}.zip`));
  assert.ok(notes.includes(`godot-agent-play-${SERVER_VERSION}.tgz`));
  assert.ok(notes.includes(`godot-agent-play-v${SERVER_VERSION}-asset-store.zip`));
  assert.ok(notes.includes(`npx -y godot-agent-play@${SERVER_VERSION} --version`));
  assert.match(notes, /--version/);
  assert.match(notes, /install-addon/);
  assert.match(notes, /docs\/development\.md#releases-and-versioning/);

  const notesPath = join(tempDir("gap-release-cli-"), "notes.md");
  const runCli = (args) =>
    spawnSync(process.execPath, [scriptPath, ...args], { encoding: "utf8", windowsHide: true });
  const check = runCli(["check", "--tag", `v${SERVER_VERSION}`]);
  assert.equal(check.status, 0, check.stderr);
  assert.ok(check.stdout.includes(`Release v${SERVER_VERSION} is ready`));
  const wrongTag = runCli(["check", "--tag", "v9.9.9"]);
  assert.equal(wrongTag.status, 1);
  assert.match(wrongTag.stderr, /does not match package\.json/);
  const notesResult = runCli(["notes", "--tag", `v${SERVER_VERSION}`, "--out", notesPath]);
  assert.equal(notesResult.status, 0, notesResult.stderr);
  assert.equal(readFileSync(notesPath, "utf8"), notes);
  const smoke = runCli(["smoke", "--tag", `v${SERVER_VERSION}`]);
  assert.equal(smoke.status, 0, smoke.stderr);
  assert.match(smoke.stdout, /Release smoke test passed/);
  const storeOut = tempDir("gap-asset-store-cli-");
  const storeBuilt = runCli(["asset-store", "--tag", `v${SERVER_VERSION}`, "--out", storeOut]);
  assert.equal(storeBuilt.status, 0, storeBuilt.stderr);
  assert.match(storeBuilt.stdout, /Built .*asset-store\.zip/);
  const storeZip = join(storeOut, `godot-agent-play-v${SERVER_VERSION}-asset-store.zip`);
  const storeChecked = runCli([
    "asset-store",
    "--tag",
    `v${SERVER_VERSION}`,
    "--artifact",
    storeZip,
  ]);
  assert.equal(storeChecked.status, 0, storeChecked.stderr);
  assert.match(storeChecked.stdout, /Asset Store archive OK/);
  assert.equal(
    runCli(["asset-store", "--tag", `v${SERVER_VERSION}`, "--artifact", join(storeOut, "missing.zip")])
      .status,
    1,
  );
  assert.match(runCli(["--help"]).stdout, /Usage:/);
  assert.equal(runCli(["bogus"]).status, 1);
  assert.equal(runCli(["check", "--bogus", "x"]).status, 1);
  assert.equal(runCli(["check", "--tag"]).status, 1);

  assert.throws(() => parseReleaseArgs(["bogus"]), (error) => error instanceof ReleaseError);
  assert.throws(
    () => parseReleaseArgs(["check", "--out", "x"]),
    (error) => error instanceof ReleaseError,
  );
  assert.deepEqual(parseReleaseArgs(["package", "--tag=v1.0.0", "--out=dist"]), {
    command: "package",
    tag: "v1.0.0",
    out: "dist",
    artifact: "",
    godot: "",
  });
  assert.deepEqual(parseReleaseArgs(["asset-store", "--tag=v1.0.0", "--out=dist"]), {
    command: "asset-store",
    tag: "v1.0.0",
    out: "dist",
    artifact: "",
    godot: "",
  });
  assert.deepEqual(
    parseReleaseArgs([
      "asset-store-smoke",
      "--tag",
      "v1.0.0",
      "--artifact",
      "a.zip",
      "--godot",
      "godot",
    ]),
    {
      command: "asset-store-smoke",
      tag: "v1.0.0",
      out: "",
      artifact: "a.zip",
      godot: "godot",
    },
  );
});

test("package metadata validation rejects incomplete npm publish metadata", () => {
  const pkg = readPackageJson(PACKAGE_ROOT);
  assert.equal(validatePackageMetadata(pkg), pkg);
  const invalid = (mutate, pattern) => {
    const candidate = structuredClone(pkg);
    mutate(candidate);
    assert.throws(
      () => validatePackageMetadata(candidate),
      (error) => error instanceof ReleaseError && pattern.test(error.message),
    );
  };
  invalid((p) => delete p.keywords, /keywords/);
  invalid((p) => (p.publishConfig = { access: "restricted" }), /publishConfig\.access/);
  invalid((p) => (p.repository = { url: "https://example.com/other.git" }), /repository\.url/);
  invalid((p) => (p.engines = { node: ">=20" }), /engines\.node/);
  invalid((p) => (p.bin = { "godot-agent-play": "missing.js" }), /bin\["godot-agent-play"\]/);
  invalid((p) => p.files.push("Fixture"), /files must not include Fixture/);
  invalid((p) => (p.files = p.files.filter((entry) => entry !== "docs/*.md")), /docs\/\*\.md/);
  const emptyDir = tempDir("gap-package-root-");
  assert.throws(
    () => validatePackageMetadata(pkg, { rootDir: emptyDir }),
    (error) =>
      error instanceof ReleaseError && /README\.md is missing or empty/.test(error.message),
  );
});

test("npm tarball ships only runtime files and installs a working CLI", () => {
  const packDir = tempDir("gap-npm-pack-");
  const packed = runNpm(
    ["pack", "--pack-destination", packDir, "--json", "--ignore-scripts"],
    PACKAGE_ROOT,
  );
  const [details] = JSON.parse(packed.stdout);
  assert.equal(details.name, SERVER_NAME);
  assert.equal(details.version, SERVER_VERSION);
  const files = details.files.map((file) => file.path);
  for (const required of [
    "package.json",
    "README.md",
    "LICENSE",
    "CHANGELOG.md",
    "mcp-server/bin/godot-agent-play.js",
    "mcp-server/src/cli.js",
    "addons/agent_play/agent_play_bridge_main.gd",
    "addons/agent_play/icon.svg",
    "docs/adapting.md",
    "docs/clients.md",
    "docs/development.md",
    "docs/protocol.md",
  ]) {
    assert.ok(files.includes(required), `npm tarball is missing ${required}`);
  }
  for (const prefix of [
    "mcp-server/test/",
    "mcp-server/scripts/",
    "mcp-server/examples/",
    "Fixture/",
    "docs/media/",
    ".godot/",
    "node_modules/",
    "dist/",
  ]) {
    assert.ok(files.every((file) => !file.startsWith(prefix)), `npm tarball must exclude ${prefix}`);
  }
  assert.ok(
    files.every(
      (file) => !/(^|\/)(\.env(?:\..*)?|project\.godot|\.mcp\.json|package-lock\.json)$/.test(file),
    ),
    "npm tarball must exclude local files and lockfiles",
  );

  const tarball = join(packDir, `godot-agent-play-${SERVER_VERSION}.tgz`);
  assert.ok(existsSync(tarball));
  const installDir = tempDir("gap-npm-install-");
  runNpm(
    ["install", "--no-audit", "--no-fund", "--ignore-scripts", "--no-save", tarball],
    installDir,
  );
  const cliPath = join(
    installDir,
    "node_modules",
    "godot-agent-play",
    "mcp-server",
    "bin",
    "godot-agent-play.js",
  );
  assert.ok(existsSync(cliPath));
  const version = spawnSync(process.execPath, [cliPath, "--version"], { encoding: "utf8" });
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), SERVER_VERSION);
  const capabilities = spawnSync(process.execPath, [cliPath, "capabilities", "--json"], {
    encoding: "utf8",
  });
  assert.equal(capabilities.status, 0, capabilities.stderr);
  assert.deepEqual(JSON.parse(capabilities.stdout), getCapabilities());
  const help = spawnSync(process.execPath, [cliPath, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /headless deterministic agent play/);

  const npx = spawnSync(
    process.platform === "win32" ? "npx.cmd" : "npx",
    ["--yes", `--package=${tarball}`, "--", "godot-agent-play", "--version"],
    { encoding: "utf8", windowsHide: true, shell: process.platform === "win32" },
  );
  assert.equal(npx.status, 0, npx.stderr);
  assert.equal(npx.stdout.trim(), SERVER_VERSION);
  const npxHelp = spawnSync(
    process.platform === "win32" ? "npx.cmd" : "npx",
    ["--yes", `--package=${tarball}`, "--", "godot-agent-play", "--help"],
    { encoding: "utf8", windowsHide: true, shell: process.platform === "win32" },
  );
  assert.equal(npxHelp.status, 0, npxHelp.stderr);
  assert.match(npxHelp.stdout, /headless deterministic agent play/);

  const projectDir = tempDir("gap-npm-project-");
  writeFileSync(
    join(projectDir, "project.godot"),
    'config_version=5\n\n[application]\n\nconfig/name="NpmSmoke"\n',
  );
  const install = spawnSync(process.execPath, [cliPath, "install-addon", projectDir], {
    encoding: "utf8",
  });
  assert.equal(install.status, 0, install.stderr);
  const installed = inspectInstalledAddon(projectDir, { targetVersion: SERVER_VERSION });
  assert.equal(installed.valid, true, installed.issues.join("; "));
  assert.equal(installed.upToDate, true);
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
  const tickBudget = {
    id: "tick-budget",
    description: "Tick budget scenario.",
    seed: 1,
    policy: "idle",
    condition: "time >= 2",
    maxTicks: 600,
  };
  const selectedTickBudget = selectScenarios({ ...manifest, scenarios: [tickBudget] }, "all");
  assert.equal(selectedTickBudget[0].timeoutMs, null);
  assert.equal(selectedTickBudget[0].maxTicks, 600);
  assert.throws(
    () => selectScenarios({ ...manifest, scenarios: [{ ...tickBudget, maxTicks: 36001 }] }, "all"),
    /maxTicks must be between 1 and 36000/,
  );
  assert.throws(
    () => selectScenarios({ ...manifest, scenarios: [{ ...tickBudget, maxTicks: 0 }] }, "all"),
    /maxTicks must be between 1 and 36000/,
  );
  assert.equal(
    selectScenarios({ ...manifest, scenarios: [{ ...tickBudget, maxTicks: 36000 }] }, "all")[0].maxTicks,
    36000,
  );
  assert.throws(
    () => selectScenarios({ ...manifest, scenarios: [{ ...tickBudget, maxTicks: undefined }] }, "all"),
    /timeoutMs must be between 100 and 60000/,
  );
});

test("diffReplayTexts reports the first differing observation or input", () => {
  const base = {
    schemaVersion: 2,
    metadata: {
      adapter: "fixture",
      protocolVersion: 1,
      observationSchemaVersion: 1,
      manifestHash: "a".repeat(64),
      godotVersion: "4.8.stable",
    },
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
  assert.deepEqual(diffReplayTexts(expected, observationChanged), {
    tick: 1,
    expected: JSON.stringify({ tick: 1 }),
    actual: JSON.stringify({ tick: 2 }),
  });
  const inputChanged = JSON.stringify({ ...base, inputs: [{ moveX: 1 }] });
  assert.deepEqual(diffReplayTexts(expected, inputChanged), {
    tick: 1,
    expected: JSON.stringify({ moveX: 0 }),
    actual: JSON.stringify({ moveX: 1 }),
  });
  assert.equal(diffReplayTexts(expected, expected), null);
  assert.equal(diffReplayTexts(expected, `${expected}\n`), null);
  assert.equal(diffReplayTexts(expected, "not json"), null);
});

function fakeReplay(seed, ticks, marker = "ok", godotVersion = "4.8.stable") {
  return JSON.stringify({
    schemaVersion: 2,
    metadata: {
      adapter: "fixture",
      protocolVersion: 1,
      observationSchemaVersion: 1,
      manifestHash: "a".repeat(64),
      godotVersion,
    },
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
  // Golden recorded on another engine build: metadata.godotVersion is informational.
  const goldenReplay = fakeReplay(24301, 2, "ok", "4.3.stable");
  writeFileSync(join(options.goldenDir, "idle-2s.json"), `${goldenReplay}\n`);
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
  assert.notEqual(`${readFileSync(result.replayPath, "utf8")}\n`, `${goldenReplay}\n`);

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

test("runScenarios passes tick-budget scenarios without a wall-clock timeout", async () => {
  const options = fakeTestOptions();
  mkdirSync(options.goldenDir, { recursive: true });
  const replay = fakeReplay(24301, 2);
  writeFileSync(join(options.goldenDir, "idle-2s.json"), replay);
  const tickScenario = {
    id: "idle-2s",
    description: "Run a tick-budget scenario.",
    seed: 24301,
    policy: "idle",
    condition: 'time >= 2 or state != "Running"',
    maxTicks: 600,
    options: null,
  };
  const manifest = { ...FIXTURE_MANIFEST, scenarios: [tickScenario] };
  const bridge = fakeBridge({
    manifest,
    runUntil: { reached: true, outcome: "condition", ticksRun: 2, tick: 2 },
    replay,
    verify: { matches: true, firstDifference: null },
  });
  const report = await runScenarios({ ...options, bridge });
  assert.equal(report.ok, true);
  assert.equal(report.results[0].status, "passed");
  const runUntilCall = bridge.calls.find((call) => call.command === "run_until");
  assert.deepEqual(runUntilCall.params, {
    condition: 'time >= 2 or state != "Running"',
    policy: "idle",
    maxTicks: 600,
  });

  const unreachedOptions = fakeTestOptions();
  const unreachedBridge = fakeBridge({
    manifest,
    runUntil: { reached: false, outcome: "maxTicks", ticksRun: 600, tick: 600 },
    replay,
  });
  const unreached = await runScenarios({ ...unreachedOptions, bridge: unreachedBridge });
  assert.equal(unreached.ok, false);
  assert.equal(unreached.results[0].outcome, "maxTicks");
  assert.equal(unreached.results[0].ticks, 600);
  assert.match(unreached.results[0].error, /Condition not reached within 600 ticks \(outcome maxTicks, 600 ticks\)/);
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

  const incompatibleOptions = fakeTestOptions();
  mkdirSync(incompatibleOptions.goldenDir, { recursive: true });
  writeFileSync(join(incompatibleOptions.goldenDir, "idle-2s.json"), `${replay}\n`);
  const incompatibleBridge = fakeBridge({
    manifest: scenarioManifest(),
    runUntil: { reached: true, outcome: "condition", ticksRun: 2, tick: 2 },
    replay,
    verify: new Error("Incompatible replay: Replay manifestHash 'x' does not match."),
  });
  const incompatibleReport = await runScenarios({
    ...incompatibleOptions,
    bridge: incompatibleBridge,
  });
  assert.equal(incompatibleReport.ok, false);
  const incompatibleResult = incompatibleReport.results[0];
  assert.equal(incompatibleResult.golden, "invalid");
  assert.equal(incompatibleResult.matches, false);
  assert.match(incompatibleResult.error, /Golden replay verification failed: Incompatible replay/);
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
  assert.equal(readFileSync(join(updateOptions.goldenDir, "idle-2s.json"), "utf8"), replay);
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

test("cli help lists all commands, diagnostics, verify-replay and replay-diff options", () => {
  const help = usage();
  for (const command of [
    "doctor --project",
    "init [--project",
    "verify-replay <name|path>",
    "config --client",
    "init-adapter",
    "install-addon",
    "update-addon",
    "replay-diff <a.json> <b.json>",
  ]) {
    assert.ok(help.includes(command), `usage should mention ${command}`);
  }
  assert.match(help, /--schema <path>/);
  assert.match(help, /--strict-audit/);
  assert.match(help, /--json/);
  assert.match(help, /agent_play_install\.json/);
});

test("cli parses doctor options and rejects invalid invocations", () => {
  const cwd = tempDir("gap-doctor-cli-");
  const fromEnv = parseCliArgs(["doctor", "--project", "game"], {
    cwd,
    env: {
      AGENT_PLAY_ADAPTER: "res://AgentPlay/Env.gd",
      GODOT_BIN: "env-godot",
    },
  });
  assert.equal(fromEnv.command, "doctor");
  assert.equal(fromEnv.projectDir, join(cwd, "game"));
  assert.equal(fromEnv.adapterPath, "res://AgentPlay/Env.gd");
  assert.equal(fromEnv.runtimePath, "");
  assert.equal(fromEnv.bridgeScene, "");
  assert.equal(fromEnv.godotPath, "env-godot");
  assert.equal(fromEnv.replaysDir, join(cwd, "game", ".agent-play", "replays"));
  assert.deepEqual(fromEnv.godotArgs, []);
  assert.equal(fromEnv.json, false);

  const full = parseCliArgs(
    [
      "doctor",
      "game",
      "--bridge-scene",
      "res://AgentPlay/Bridge.tscn",
      "--godot",
      "/opt/godot",
      "--replays-dir",
      "replays",
      "--godot-arg=--fixed-fps",
      "--godot-arg",
      "60",
      "--json",
    ],
    { cwd, env: {} },
  );
  assert.equal(full.projectDir, join(cwd, "game"));
  assert.equal(full.bridgeScene, "res://AgentPlay/Bridge.tscn");
  assert.equal(full.adapterPath, "");
  assert.equal(full.godotPath, "/opt/godot");
  assert.equal(full.replaysDir, join(cwd, "replays"));
  assert.deepEqual(full.godotArgs, ["--fixed-fps", "60"]);
  assert.equal(full.json, true);

  const envReplays = parseCliArgs(["doctor", "--adapter", "res://A.gd"], {
    cwd,
    env: { AGENT_PLAY_REPLAYS_DIR: "env-replays" },
  });
  assert.equal(envReplays.replaysDir, join(cwd, "env-replays"));
  assert.deepEqual(parseCliArgs(["doctor", "--help"], { cwd, env: {} }), { command: "help" });

  assert.throws(
    () => parseCliArgs(["doctor"], { cwd, env: {} }),
    (error) => error instanceof CliError && /Provide --adapter/.test(error.message),
  );
  assert.throws(
    () =>
      parseCliArgs(
        ["doctor", "--adapter", "res://A.gd", "--bridge-scene", "res://B.tscn"],
        { cwd, env: {} },
      ),
    (error) => error instanceof CliError && /mutually exclusive/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["doctor", "--bogus"], { cwd, env: { AGENT_PLAY_ADAPTER: "res://A.gd" } }),
    (error) => error instanceof CliError && /Unknown doctor option: --bogus/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["doctor", "--project"], { cwd, env: {} }),
    (error) => error instanceof CliError && /requires a value/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["doctor", "a", "b"], { cwd, env: { AGENT_PLAY_ADAPTER: "res://A.gd" } }),
    (error) => error instanceof CliError && /Unexpected argument: b/.test(error.message),
  );
  assert.throws(
    () =>
      parseCliArgs(["doctor", "one", "--project", "two"], {
        cwd,
        env: { AGENT_PLAY_ADAPTER: "res://A.gd" },
      }),
    (error) => error instanceof CliError && /specified more than once/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["doctor", "--adapter", "AgentPlay/A.gd"], { cwd, env: {} }),
    (error) => error instanceof CliError && /must be a res:\/\/ path/.test(error.message),
  );
});

test("cli parses init options and rejects invalid invocations", () => {
  const cwd = tempDir("gap-init-cli-");
  assert.deepEqual(parseCliArgs(["init"], { cwd, env: {} }), {
    command: "init",
    projectDir: cwd,
    client: "generic",
    name: "GameAdapter",
    force: false,
    json: false,
  });
  assert.deepEqual(
    parseCliArgs(
      ["init", "--project", "game", "--client", "claude", "--name", "PlayerAdapter", "--force", "--json"],
      { cwd, env: {} },
    ),
    {
      command: "init",
      projectDir: join(cwd, "game"),
      client: "claude-code",
      name: "PlayerAdapter",
      force: true,
      json: true,
    },
  );
  const positional = parseCliArgs(["init", "game", "--client=vscode", "--name=PlayerAdapter"], {
    cwd,
    env: {},
  });
  assert.equal(positional.projectDir, join(cwd, "game"));
  assert.equal(positional.client, "vscode");
  assert.equal(positional.name, "PlayerAdapter");
  assert.deepEqual(parseCliArgs(["init", "--help"], { cwd, env: {} }), { command: "help" });

  assert.throws(
    () => parseCliArgs(["init", "--client", "nope"], { cwd, env: {} }),
    (error) => error instanceof CliError && /Unknown client 'nope'/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["init", "--bogus"], { cwd, env: {} }),
    (error) => error instanceof CliError && /Unknown init option: --bogus/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["init", "--project"], { cwd, env: {} }),
    (error) => error instanceof CliError && /requires a value/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["init", "a", "b"], { cwd, env: {} }),
    (error) => error instanceof CliError && /Unexpected argument: b/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["init", "--name"], { cwd, env: {} }),
    (error) => error instanceof CliError && /requires a value/.test(error.message),
  );
});

test("cli parses update-addon options and rejects invalid invocations", () => {
  const cwd = tempDir("gap-update-cli-");
  assert.deepEqual(parseCliArgs(["update-addon", "game"], { cwd, env: {} }), {
    command: "update-addon",
    projectDir: join(cwd, "game"),
    version: "",
    check: false,
    dryRun: false,
    json: false,
  });
  assert.deepEqual(
    parseCliArgs(
      ["update-addon", "--project", "game", "--version", "0.1.0", "--dry-run", "--json"],
      { cwd, env: {} },
    ),
    {
      command: "update-addon",
      projectDir: join(cwd, "game"),
      version: "0.1.0",
      check: false,
      dryRun: true,
      json: true,
    },
  );
  assert.equal(
    parseCliArgs(["update-addon", "game", "--version=0.1.0", "--check"], { cwd, env: {} }).check,
    true,
  );
  assert.deepEqual(parseCliArgs(["update-addon", "--help"], { cwd, env: {} }), { command: "help" });

  assert.throws(
    () => parseCliArgs(["update-addon"], { cwd, env: {} }),
    (error) => error instanceof CliError && /requires a Godot project/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["update-addon", "game", "--version"], { cwd, env: {} }),
    (error) => error instanceof CliError && /requires a value/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["update-addon", "game", "--version", "1.2"], { cwd, env: {} }),
    (error) => error instanceof CliError && /Invalid --version/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["update-addon", "game", "--bogus"], { cwd, env: {} }),
    (error) => error instanceof CliError && /Unknown update-addon option/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["update-addon", "game", "--check", "--dry-run"], { cwd, env: {} }),
    (error) => error instanceof CliError && /either --check or --dry-run/.test(error.message),
  );
  assert.throws(
    () => parseCliArgs(["update-addon", "a", "b"], { cwd, env: {} }),
    (error) => error instanceof CliError && /Unexpected argument: b/.test(error.message),
  );
});

test("ignore matcher covers the documented .gitignore and export patterns", () => {
  assert.equal(isPathIgnored(".agent-play/replays", ".agent-play/\n"), true);
  assert.equal(isPathIgnored(".agent-play/replays", ".agent-play\n"), true);
  assert.equal(isPathIgnored(".agent-play/replays", "/.agent-play/\n"), true);
  assert.equal(isPathIgnored(".agent-play/replays", "node_modules/\n!replays\n"), false);
  assert.equal(isPathIgnored("replays", ".agent-play/\n"), false);
  assert.equal(isPathIgnored("AgentPlay/GameAdapter.gd", "AgentPlay/*"), true);
  assert.equal(isPathIgnored("addons/agent_play/agent_play_bridge.gd", "res://addons/agent_play/*"), true);
  assert.equal(isPathIgnored("other/AgentPlay/GameAdapter.gd", "AgentPlay/*"), false);
});

test("doctor Node.js and Godot checks cover pass and fail branches", () => {
  assert.equal(checkNodeVersion("22.0.0").status, "ok");
  assert.equal(checkNodeVersion("v24.22.3").status, "ok");
  const oldNode = checkNodeVersion("20.19.0");
  assert.equal(oldNode.status, "fail");
  assert.match(oldNode.message, /older than the required 22/);
  assert.match(oldNode.fix, /Node\.js 22/);
  const invalidNode = checkNodeVersion("not-a-version");
  assert.equal(invalidNode.status, "fail");
  assert.match(invalidNode.fix, /Node\.js 22/);

  const parsed = parseGodotVersionOutput("WARNING: ignored\n4.8.stable.mono.official.6b1d9928d\n");
  assert.equal(parsed.line, "4.8.stable.mono.official.6b1d9928d");
  assert.equal(parsed.major, 4);
  assert.equal(parsed.minor, 8);
  assert.equal(parseGodotVersionOutput("3.5.stable").major, 3);
  assert.equal(parseGodotVersionOutput("no version here"), null);

  const fakeSpawn = (result) => () => result;
  const ok = checkGodotExecutable({
    godotPath: "fake-godot",
    spawnSyncImpl: fakeSpawn({ status: 0, stdout: "4.8.stable.mono.official.6b1d9928d\n", stderr: "" }),
  });
  assert.equal(ok.status, "ok");
  assert.match(ok.message, /4\.8\.stable/);

  const old = checkGodotExecutable({
    godotPath: "fake-godot",
    spawnSyncImpl: fakeSpawn({ status: 0, stdout: "4.2.2.stable.official\n", stderr: "" }),
  });
  assert.equal(old.status, "fail");
  assert.match(old.message, /older than the supported 4\.3 floor/);
  assert.match(old.fix, /4\.3 or newer/);

  const missing = checkGodotExecutable({
    godotPath: "missing-godot",
    spawnSyncImpl: fakeSpawn({ error: Object.assign(new Error("not found"), { code: "ENOENT" }) }),
  });
  assert.equal(missing.status, "fail");
  assert.match(missing.message, /Godot executable not found/);
  assert.match(missing.fix, /--godot/);
  assert.match(missing.fix, /GODOT_BIN/);

  const failed = checkGodotExecutable({
    godotPath: "fake-godot",
    spawnSyncImpl: fakeSpawn({ status: 1, stdout: "", stderr: "boom\n" }),
  });
  assert.equal(failed.status, "fail");
  assert.match(failed.message, /--version failed/);
  assert.match(failed.fix, /console executable/);

  const garbled = checkGodotExecutable({
    godotPath: "fake-godot",
    spawnSyncImpl: fakeSpawn({ status: 0, stdout: "huh\n", stderr: "" }),
  });
  assert.equal(garbled.status, "fail");
  assert.match(garbled.message, /Could not read a Godot version/);
  assert.equal(checkGodotExecutable({ godotPath: "", spawnSyncImpl: fakeSpawn({}) }).status, "fail");
});

test("doctor project, adapter, bridge scene and runtime checks report concrete fixes", () => {
  const projectDir = tempDir("gap-doctor-targets-");
  const missingProject = checkProject(projectDir);
  assert.equal(missingProject.status, "fail");
  assert.match(missingProject.fix, /--project/);
  writeFileSync(join(projectDir, "project.godot"), "config_version=5\n");
  assert.equal(checkProject(projectDir).status, "ok");

  const missingAdapter = checkBridgeTarget({
    projectDir,
    adapterPath: "res://AgentPlay/GameAdapter.gd",
  });
  assert.equal(missingAdapter.id, "adapter");
  assert.equal(missingAdapter.status, "fail");
  assert.match(missingAdapter.message, /Adapter script not found/);
  assert.match(missingAdapter.fix, /init|init-adapter/);
  mkdirSync(join(projectDir, "AgentPlay"), { recursive: true });
  writeFileSync(join(projectDir, "AgentPlay", "GameAdapter.gd"), "extends Node\n");
  assert.equal(
    checkBridgeTarget({ projectDir, adapterPath: "res://AgentPlay/GameAdapter.gd" }).status,
    "ok",
  );
  const escaped = checkBridgeTarget({ projectDir, adapterPath: "res://../outside.gd" });
  assert.equal(escaped.status, "fail");
  assert.match(escaped.message, /outside the project/);

  const missingScene = checkBridgeTarget({
    projectDir,
    bridgeScene: "res://AgentPlay/Bridge.tscn",
  });
  assert.equal(missingScene.id, "bridge-scene");
  assert.equal(missingScene.status, "fail");
  assert.match(missingScene.message, /Bridge scene not found/);
  assert.match(missingScene.fix, /Godot editor/);
  assert.match(missingScene.fix, /scene -> New Scene|Scene -> New Scene/);
  writeFileSync(join(projectDir, "AgentPlay", "Bridge.tscn"), "[gd_scene format=3]\n[node name='Bridge' type='Node']\n");
  const wrongScene = checkBridgeTarget({ projectDir, bridgeScene: "res://AgentPlay/Bridge.tscn" });
  assert.equal(wrongScene.status, "fail");
  assert.match(wrongScene.message, /does not reference res:\/\/addons\/agent_play\/agent_play_bridge\.gd/);
  writeFileSync(
    join(projectDir, "AgentPlay", "Bridge.tscn"),
    '[ext_resource type="Script" path="res://addons/agent_play/agent_play_bridge.gd" id="1"]\n',
  );
  assert.equal(
    checkBridgeTarget({ projectDir, bridgeScene: "res://AgentPlay/Bridge.tscn" }).status,
    "ok",
  );

  const missingRuntime = checkRuntimeLauncher({
    projectDir,
    adapterPath: "res://AgentPlay/GameAdapter.gd",
    runtimePath: "res://addons/agent_play/agent_play_bridge_main.gd",
  });
  assert.equal(missingRuntime.status, "fail");
  assert.match(missingRuntime.message, /Runtime launcher not found/);
  assert.match(missingRuntime.fix, /install-addon/);
  mkdirSync(join(projectDir, "addons", "agent_play"), { recursive: true });
  writeFileSync(join(projectDir, "addons", "agent_play", "agent_play_bridge_main.gd"), "extends SceneTree\n");
  assert.equal(
    checkRuntimeLauncher({
      projectDir,
      adapterPath: "res://AgentPlay/GameAdapter.gd",
      runtimePath: "res://addons/agent_play/agent_play_bridge_main.gd",
    }).status,
    "ok",
  );
  assert.equal(
    checkRuntimeLauncher({ projectDir, adapterPath: "", runtimePath: "res://x.gd" }),
    null,
  );
});

test("doctor addon check reports missing, valid, stale and corrupt copies", () => {
  const projectDir = tempDir("gap-doctor-addon-");
  writeFileSync(join(projectDir, "project.godot"), "config_version=5\n");
  const optional = checkAddon({ projectDir });
  assert.equal(optional.check.status, "ok");
  assert.match(optional.check.message, /optional/);
  assert.equal(optional.addon.present, false);
  const required = checkAddon({
    projectDir,
    runtimePath: "res://addons/agent_play/agent_play_bridge_main.gd",
  });
  assert.equal(required.check.status, "fail");
  assert.match(required.check.fix, /install-addon/);

  installAddon({ projectDir, force: false });
  assert.ok(existsSync(join(projectDir, "addons", "agent_play", ADDON_MANIFEST_FILE)));
  const installed = inspectInstalledAddon(projectDir);
  assert.equal(installed.valid, true);
  assert.equal(installed.upToDate, true);
  assert.equal(installed.installedVersion, SERVER_VERSION);
  const ok = checkAddon({ projectDir });
  assert.equal(ok.check.status, "ok");
  assert.match(ok.check.message, /checksums and layout match/);

  const manifestPath = join(projectDir, "addons", "agent_play", ADDON_MANIFEST_FILE);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, version: "0.0.1" }, null, 2)}\n`);
  const stale = checkAddon({ projectDir });
  assert.equal(stale.check.status, "fail");
  assert.match(stale.check.message, /does not match the bundled server version/);
  assert.match(stale.check.fix, /update-addon/);

  installAddon({ projectDir, force: true });
  writeFileSync(join(projectDir, "addons", "agent_play", "local-marker.txt"), "stale");
  const corrupt = checkAddon({ projectDir });
  assert.equal(corrupt.check.status, "fail");
  assert.match(corrupt.check.message, /failed validation/);
  assert.match(corrupt.check.message, /Unexpected addon file: local-marker\.txt/);
  assert.match(corrupt.check.fix, /update-addon/);

  const copyProject = tempDir("gap-doctor-addon-copy-");
  writeFileSync(join(copyProject, "project.godot"), "config_version=5\n");
  cpSync(join(PACKAGE_ROOT, "addons", "agent_play"), join(copyProject, "addons", "agent_play"), {
    recursive: true,
  });
  const manualCopy = checkAddon({
    projectDir: copyProject,
    runtimePath: "res://addons/agent_play/agent_play_bridge_main.gd",
  });
  assert.equal(manualCopy.check.status, "warn");
  assert.match(manualCopy.check.message, /match the bundled/);
  assert.match(manualCopy.check.fix, /update-addon/);
  assert.equal(manualCopy.addon.matchingBundledFiles, true);
  const copiedBridge = join(copyProject, "addons", "agent_play", "agent_play_bridge.gd");
  writeFileSync(copiedBridge, `${readFileSync(copiedBridge, "utf8")}\n# stale\n`);
  const staleManualCopy = checkAddon({ projectDir: copyProject });
  assert.equal(staleManualCopy.check.status, "fail");
  assert.match(staleManualCopy.check.message, /failed validation/);
});

test("doctor replay, git-ignore and export checks cover pass, warn and fail branches", () => {
  const projectDir = tempDir("gap-doctor-warnings-");
  writeFileSync(join(projectDir, "project.godot"), "config_version=5\n");
  const replaysDir = join(projectDir, ".agent-play", "replays");
  const notYet = checkReplayDirectory({ replaysDir });
  assert.equal(notYet.status, "ok");
  assert.match(notYet.message, /does not exist yet/);
  assert.ok(!existsSync(replaysDir), "doctor must not create the replay directory");
  mkdirSync(replaysDir, { recursive: true });
  const writable = checkReplayDirectory({ replaysDir });
  assert.equal(writable.status, "ok");
  assert.equal(readdirSync(replaysDir).length, 0, "doctor must clean up its write probe");

  const filePath = join(projectDir, "replay-file");
  writeFileSync(filePath, "not a directory");
  const notDirectory = checkReplayDirectory({ replaysDir: filePath });
  assert.equal(notDirectory.status, "fail");
  assert.match(notDirectory.fix, /--replays-dir/);
  const blocked = checkReplayDirectory({ replaysDir: join(filePath, "replays") });
  assert.equal(blocked.status, "fail");
  assert.match(blocked.message, /not a directory/);

  const missingIgnore = checkReplayGitIgnore({ projectDir, replaysDir });
  assert.equal(missingIgnore.status, "warn");
  assert.match(missingIgnore.message, /not ignored/);
  assert.match(missingIgnore.fix, /init --project/);
  writeFileSync(join(projectDir, ".gitignore"), ".agent-play/\n");
  assert.equal(checkReplayGitIgnore({ projectDir, replaysDir }).status, "ok");

  const customReplays = join(projectDir, "my-replays", "nested");
  const customWarn = checkReplayGitIgnore({ projectDir, replaysDir: customReplays });
  assert.equal(customWarn.status, "warn");
  assert.match(customWarn.fix, /my-replays\//);
  mkdirSync(join(projectDir, ".git", "info"), { recursive: true });
  writeFileSync(join(projectDir, ".git", "info", "exclude"), "my-replays/\n");
  assert.equal(checkReplayGitIgnore({ projectDir, replaysDir: customReplays }).status, "ok");

  const outside = checkReplayGitIgnore({
    projectDir,
    replaysDir: join(tempDir("gap-doctor-outside-"), "replays"),
  });
  assert.equal(outside.status, "ok");
  assert.match(outside.message, /outside the project/);
  assert.equal(checkReplayGitIgnore({ projectDir, replaysDir: projectDir }).status, "warn");

  const noPresets = checkExportPresets({ projectDir });
  assert.equal(noPresets.status, "warn");
  assert.match(noPresets.message, /No export_presets\.cfg/);
  assert.match(noPresets.message, /AgentPlay\/\*/);
  const presetsPath = join(projectDir, "export_presets.cfg");
  writeFileSync(
    presetsPath,
    ['[preset.0]', 'name="Windows"', 'exclude_filter="AgentPlay/*"', ""].join("\n"),
  );
  assert.equal(checkExportPresets({ projectDir }).status, "ok");
  const missingAddonExclusion = checkExportPresets({ projectDir, addonPresent: true });
  assert.equal(missingAddonExclusion.status, "warn");
  assert.match(missingAddonExclusion.message, /preset\(s\) 0/);
  assert.match(missingAddonExclusion.message, /addons\/agent_play\/\*/);
  writeFileSync(
    presetsPath,
    [
      "[preset.0]",
      'exclude_filter="AgentPlay/*,addons/agent_play/*"',
      "[preset.1]",
      'exclude_filter="AgentPlay/*"',
      "",
    ].join("\n"),
  );
  const oneMissing = checkExportPresets({ projectDir, addonPresent: true });
  assert.equal(oneMissing.status, "warn");
  assert.match(oneMissing.message, /preset\(s\) 1/);
  assert.doesNotMatch(oneMissing.message, /preset\(s\) 0/);
  writeFileSync(
    presetsPath,
    [
      "[preset.0]",
      'exclude_filter="AgentPlay/*,addons/agent_play/*"',
      "[preset.1]",
      'exclude_filter="res://AgentPlay/*,addons/agent_play/*"',
      "",
    ].join("\n"),
  );
  assert.equal(checkExportPresets({ projectDir, addonPresent: true }).status, "ok");
});

test("runDoctor succeeds with a valid bridge manifest and formats tools, policies and scenarios", async () => {
  const projectDir = tempDir("gap-doctor-run-");
  writeFileSync(join(projectDir, "project.godot"), "config_version=5\n");
  mkdirSync(join(projectDir, "AgentPlay"), { recursive: true });
  writeFileSync(join(projectDir, "AgentPlay", "GameAdapter.gd"), "extends Node\n");
  writeFileSync(join(projectDir, ".gitignore"), ".agent-play/\n");
  let bridgeClosed = false;
  let receivedOptions = null;
  const fakeBridge = {
    runtimeKind: "gdscript",
    features: RUNTIME_FEATURES.map((feature) => feature.id),
    request: async (command) => {
      assert.equal(command, "manifest");
      return { manifest: FIXTURE_MANIFEST };
    },
    close: async () => {
      bridgeClosed = true;
    },
  };
  const result = await runDoctor(
    {
      projectDir,
      godotPath: "fake-godot",
      adapterPath: "res://AgentPlay/GameAdapter.gd",
      runtimePath: "",
      bridgeScene: "",
      replaysDir: join(projectDir, ".agent-play", "replays"),
      godotArgs: [],
    },
    {
      nodeVersion: "24.0.0",
      spawnSyncImpl: () => ({ status: 0, stdout: "4.8.stable.mono.official.6b1d9928d\n", stderr: "" }),
      bridgeFactory: (options) => {
        receivedOptions = options;
        return fakeBridge;
      },
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.command, "doctor");
  assert.equal(result.mode, "adapter");
  assert.deepEqual(result.capabilities, buildCapabilities());
  assert.equal(result.bridge.runtime, RUNTIME_KIND);
  assert.deepEqual(result.bridge.features, RUNTIME_FEATURES.map((feature) => feature.id));
  assert.equal(bridgeClosed, true);
  assert.equal(receivedOptions.adapterPath, "res://AgentPlay/GameAdapter.gd");
  assert.equal(result.summary.fail, 0);
  assert.equal(result.summary.ok >= 8, true);
  assert.equal(result.summary.warn, 1);
  const byId = Object.fromEntries(result.checks.map((check) => [check.id, check]));
  assert.equal(byId.node.status, "ok");
  assert.equal(byId.godot.status, "ok");
  assert.equal(byId.project.status, "ok");
  assert.equal(byId.adapter.status, "ok");
  assert.equal(byId.addon.status, "ok");
  assert.equal(byId.bridge.status, "ok");
  assert.equal(byId.replays.status, "ok");
  assert.equal(byId["git-ignore"].status, "ok");
  assert.equal(byId.export.status, "warn");
  assert.deepEqual(result.bridge.tools, [
    "reset",
    "observe",
    "step",
    "run_until",
    "list_scenarios",
    "save_replay",
    "load_replay",
  ]);
  assert.deepEqual(result.bridge.policies, ["chase_attack", "idle"]);
  assert.deepEqual(result.bridge.scenarios, ["idle-2s"]);

  const report = formatDoctorReport(result);
  assert.match(report, /\[ok\]   Node\.js:/);
  assert.match(report, /\[warn\] Export presets:/);
  assert.match(report, /Capabilities:/);
  assert.match(report, new RegExp(`Features \\(${RUNTIME_FEATURES.length}\\): choices, maxTicks`));
  assert.match(report, /Runtime: gdscript, features \(4\): choices, maxTicks/);
  assert.match(report, /Tools \(7\): reset, observe, step/);
  assert.match(report, /Policies \(2\): chase_attack, idle/);
  assert.match(report, /Scenarios \(1\): idle-2s/);
  assert.match(report, /Summary: \d+ ok, 1 warning\(s\), 0 failure\(s\)/);
  assert.match(report, /Doctor passed with warnings/);
});

test("runDoctor reports bridge manifest failures and skips the handshake when prerequisites fail", async () => {
  const projectDir = tempDir("gap-doctor-fail-");
  writeFileSync(join(projectDir, "project.godot"), "config_version=5\n");
  mkdirSync(join(projectDir, "AgentPlay"), { recursive: true });
  writeFileSync(join(projectDir, "AgentPlay", "GameAdapter.gd"), "extends Node\n");
  writeFileSync(join(projectDir, ".gitignore"), ".agent-play/\n");
  const baseOptions = {
    projectDir,
    godotPath: "fake-godot",
    adapterPath: "res://AgentPlay/GameAdapter.gd",
    runtimePath: "",
    bridgeScene: "",
    replaysDir: join(projectDir, ".agent-play", "replays"),
    godotArgs: [],
  };
  const deps = {
    nodeVersion: "24.0.0",
    spawnSyncImpl: () => ({ status: 0, stdout: "4.8.stable.official\n", stderr: "" }),
  };
  const brokenProtocol = await runDoctor(baseOptions, {
    ...deps,
    bridgeFactory: () => ({
      request: async () => ({ manifest: { ...FIXTURE_MANIFEST, protocolVersion: 2 } }),
      close: async () => {},
    }),
  });
  assert.equal(brokenProtocol.ok, false);
  const bridgeFail = brokenProtocol.checks.find((check) => check.id === "bridge");
  assert.equal(bridgeFail.status, "fail");
  assert.match(bridgeFail.message, /protocolVersion 2 is not supported/);
  assert.match(bridgeFail.fix, /protocolVersion to 1/);
  assert.equal(brokenProtocol.bridge.ready, false);
  const failureReport = formatDoctorReport(brokenProtocol);
  assert.match(failureReport, /\[fail\] Bridge handshake:/);
  assert.match(failureReport, /Fix: Set protocolVersion to 1/);
  assert.match(failureReport, /Doctor found failures/);

  let bridgeCalled = false;
  const noAdapter = await runDoctor(
    { ...baseOptions, adapterPath: "res://AgentPlay/Missing.gd" },
    {
      ...deps,
      bridgeFactory: () => {
        bridgeCalled = true;
        throw new Error("should not be called");
      },
    },
  );
  assert.equal(noAdapter.ok, false);
  assert.equal(bridgeCalled, false);
  const adapterFail = noAdapter.checks.find((check) => check.id === "adapter");
  assert.equal(adapterFail.status, "fail");
  assert.match(adapterFail.fix, /init --project|init-adapter/);
  const skippedBridge = noAdapter.checks.find((check) => check.id === "bridge");
  assert.equal(skippedBridge.status, "fail");
  assert.match(skippedBridge.message, /skipped because earlier checks failed: adapter/);

  const noGodot = await runDoctor(baseOptions, {
    nodeVersion: "24.0.0",
    spawnSyncImpl: () => ({
      error: Object.assign(new Error("not found"), { code: "ENOENT" }),
    }),
    bridgeFactory: () => {
      throw new Error("should not be called");
    },
  });
  assert.equal(noGodot.ok, false);
  const godotFail = noGodot.checks.find((check) => check.id === "godot");
  assert.equal(godotFail.status, "fail");
  assert.match(godotFail.fix, /--godot/);
  assert.match(noGodot.checks.find((check) => check.id === "bridge").message, /skipped/);
});

test("doctor CLI prints JSON failures and exits non-zero without spawning a bridge", () => {
  const binPath = join(PACKAGE_ROOT, "mcp-server", "bin", "godot-agent-play.js");
  const projectDir = tempDir("gap-doctor-bin-");
  writeFileSync(join(projectDir, "project.godot"), "config_version=5\n");
  const missingGodot = join(projectDir, "missing-godot.exe");
  const result = spawnSync(
    process.execPath,
    [
      binPath,
      "doctor",
      "--project",
      projectDir,
      "--adapter",
      "res://AgentPlay/Missing.gd",
      "--godot",
      missingGodot,
      "--json",
    ],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, "");
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.command, "doctor");
  assert.equal(parsed.summary.fail >= 2, true);
  const byId = Object.fromEntries(parsed.checks.map((check) => [check.id, check]));
  assert.equal(byId.godot.status, "fail");
  assert.match(byId.godot.fix, /--godot/);
  assert.equal(byId.adapter.status, "fail");
  assert.match(byId.adapter.fix, /init --project|init-adapter/);
  assert.equal(byId.bridge.status, "fail");
  assert.match(byId.bridge.message, /skipped/);
  assert.equal(byId.export.status, "warn");
  assert.deepEqual(
    readdirSync(projectDir).sort(),
    ["project.godot"],
    "doctor should not leave probe files in the project",
  );
});

test("init writes adapter, editor steps, client snippet and .gitignore without overwriting", () => {
  const projectDir = tempDir("gap-init-");
  writeFileSync(join(projectDir, "project.godot"), "config_version=5\n");
  writeFileSync(join(projectDir, ".gitignore"), "node_modules/");
  const result = initProject({ projectDir, client: "copilot", force: false });
  assert.equal(result.ok, true);
  assert.equal(result.command, "init");
  assert.equal(result.adapterName, "GameAdapter");
  assert.equal(result.adapterPath, "res://AgentPlay/GameAdapter.gd");
  assert.equal(result.client, "copilot");
  assert.equal(result.targetDir, join(projectDir, "AgentPlay"));
  assert.deepEqual(readdirSync(result.targetDir).sort(), [
    "GameAdapter.gd",
    "README.md",
    "mcp-client-config.json",
  ]);
  assert.ok(!readdirSync(result.targetDir).some((name) => name.endsWith(".tscn")));
  const adapter = readFileSync(join(result.targetDir, "GameAdapter.gd"), "utf8");
  assert.match(adapter, /^extends Node\n/);
  assert.match(adapter, /# TODO: reset all gameplay state deterministically/);
  assert.match(adapter, /"name": "my_game"/);
  const readme = readFileSync(join(result.targetDir, "README.md"), "utf8");
  assert.match(readme, /Scene -> New Scene/);
  assert.match(readme, /res:\/\/addons\/agent_play\/agent_play_bridge\.gd/);
  assert.match(readme, /res:\/\/AgentPlay\/Bridge\.tscn/);
  assert.match(readme, /mcp-client-config\.json/);
  assert.match(readme, /godot-agent-play doctor --project/);
  const clientConfig = JSON.parse(readFileSync(result.clientConfig.path, "utf8"));
  const server = clientConfig.mcpServers[SERVER_KEY];
  assert.equal(server.type, "stdio");
  assert.equal(server.command, process.execPath);
  assert.deepEqual(server.args, [
    CLI_PATH,
    "--project",
    projectDir,
    "--adapter",
    "res://AgentPlay/GameAdapter.gd",
  ]);
  assert.equal(readFileSync(join(projectDir, ".gitignore"), "utf8"), "node_modules/\n.agent-play/\n");
  assert.equal(result.gitIgnore.action, "appended");
  assert.equal(result.files.find((file) => file.kind === "adapter").action, "created");
  assert.match(formatInitInstructions(result), /Initialized godot-agent-play/);
  assert.match(formatInitInstructions(result), /doctor --project/);

  writeFileSync(join(result.targetDir, "GameAdapter.gd"), "# local edit");
  const conflict = () => initProject({ projectDir, client: "copilot", force: false });
  assert.throws(
    conflict,
    (error) => error instanceof ScaffoldError && /Refusing to overwrite existing files/.test(error.message),
  );
  assert.equal(readFileSync(join(result.targetDir, "GameAdapter.gd"), "utf8"), "# local edit");
  const forced = initProject({ projectDir, client: "copilot", force: true });
  assert.match(readFileSync(join(result.targetDir, "GameAdapter.gd"), "utf8"), /# TODO:/);
  assert.equal(forced.gitIgnore.action, "present");
  assert.equal(forced.files.find((file) => file.kind === "adapter").action, "overwritten");

  const presentProject = tempDir("gap-init-present-");
  writeFileSync(join(presentProject, "project.godot"), "config_version=5\n");
  writeFileSync(join(presentProject, ".gitignore"), ".agent-play/\n");
  const codex = initProject({ projectDir: presentProject, client: "codex" });
  assert.equal(codex.client, "codex");
  assert.equal(codex.clientConfig.path, join(presentProject, "AgentPlay", "mcp-client-config.toml"));
  assert.match(readFileSync(codex.clientConfig.path, "utf8"), /^\[mcp_servers\.godot-agent-play\]/);
  assert.equal(codex.gitIgnore.action, "present");
  assert.equal(readFileSync(join(presentProject, ".gitignore"), "utf8"), ".agent-play/\n");

  const freshProject = tempDir("gap-init-fresh-");
  writeFileSync(join(freshProject, "project.godot"), "config_version=5\n");
  const generic = initProject({ projectDir: freshProject });
  assert.equal(generic.client, "generic");
  assert.equal(generic.gitIgnore.action, "created");
  assert.equal(readFileSync(join(freshProject, ".gitignore"), "utf8"), ".agent-play/\n");
  const genericConfig = JSON.parse(readFileSync(generic.clientConfig.path, "utf8"));
  assert.equal(genericConfig.mcpServers[SERVER_KEY].type, undefined);
  const human = formatInitInstructions(generic);
  assert.match(human, /created \.agent-play\/ in/);
  assert.match(human, /doctor --project/);
});

test("init validates the project, adapter name and client", () => {
  const notProject = tempDir("gap-init-not-project-");
  assert.throws(
    () => initProject({ projectDir: notProject }),
    (error) => error instanceof ScaffoldError && /Not a Godot project/.test(error.message),
  );
  const projectDir = tempDir("gap-init-errors-");
  writeFileSync(join(projectDir, "project.godot"), "config_version=5\n");
  for (const name of ["1Bad", "Bad Name", "class", ""]) {
    assert.throws(
      () => initProject({ projectDir, name }),
      (error) => error instanceof ScaffoldError && /Invalid adapter name/.test(error.message),
    );
  }
  assert.throws(
    () => initProject({ projectDir, client: "nope" }),
    (error) => error instanceof ScaffoldError && /Unknown client 'nope'/.test(error.message),
  );
  assert.ok(!existsSync(join(projectDir, "AgentPlay")));
});

test("init CLI prints next steps and structured JSON errors", () => {
  const binPath = join(PACKAGE_ROOT, "mcp-server", "bin", "godot-agent-play.js");
  const projectDir = tempDir("gap-init-bin-");
  writeFileSync(join(projectDir, "project.godot"), "config_version=5\n");
  const ok = spawnSync(
    process.execPath,
    [binPath, "init", "--project", projectDir, "--client", "vscode", "--json"],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stderr, "");
  const parsed = JSON.parse(ok.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.command, "init");
  assert.equal(parsed.client, "vscode");
  assert.ok(existsSync(join(projectDir, "AgentPlay", "GameAdapter.gd")));
  assert.equal(readFileSync(join(projectDir, ".gitignore"), "utf8"), ".agent-play/\n");

  const again = spawnSync(
    process.execPath,
    [binPath, "init", "--project", projectDir, "--client", "vscode", "--json"],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(again.status, 1);
  assert.equal(again.stderr, "");
  const againJson = JSON.parse(again.stdout);
  assert.equal(againJson.ok, false);
  assert.match(againJson.error, /--force/);

  const notProject = tempDir("gap-init-bin-empty-");
  const failed = spawnSync(process.execPath, [binPath, "init", "--project", notProject, "--json"], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(failed.status, 1);
  const failedJson = JSON.parse(failed.stdout);
  assert.equal(failedJson.ok, false);
  assert.match(failedJson.error, /Not a Godot project/);
});

test("install-addon records a manifest and update-addon validates and repairs atomically", () => {
  const projectDir = tempDir("gap-update-");
  writeFileSync(join(projectDir, "project.godot"), "config_version=5\n");
  const installed = installAddon({ projectDir, force: false });
  assert.equal(installed.version, SERVER_VERSION);
  assert.ok(existsSync(join(installed.target, ADDON_MANIFEST_FILE)));
  assert.match(formatInstallInstructions(installed), /update-addon/);
  const clean = inspectInstalledAddon(projectDir);
  assert.equal(clean.valid, true);
  assert.equal(clean.upToDate, true);
  assert.ok(clean.fileCount > 10);

  const addonsDir = join(projectDir, "addons");
  mkdirSync(join(addonsDir, "other_plugin"), { recursive: true });
  writeFileSync(join(addonsDir, "other_plugin", "keep.txt"), "keep");
  writeFileSync(join(addonsDir, "agent_play", "local-marker.txt"), "stale");
  const bridgePath = join(addonsDir, "agent_play", "agent_play_bridge.gd");
  writeFileSync(bridgePath, `${readFileSync(bridgePath, "utf8")}\n# tampered\n`);

  const check = updateInstalledAddon({ projectDir, check: true });
  assert.equal(check.ok, false);
  assert.equal(check.action, "repair-needed");
  assert.equal(check.updated, false);
  assert.ok(existsSync(join(addonsDir, "agent_play", "local-marker.txt")));
  assert.match(formatUpdateAddonInstructions(check), /Status: the installed copy needs repair/);

  const dryRun = updateInstalledAddon({ projectDir, dryRun: true });
  assert.equal(dryRun.ok, true);
  assert.equal(dryRun.action, "would-repair");
  assert.equal(dryRun.updated, false);
  assert.ok(existsSync(join(addonsDir, "agent_play", "local-marker.txt")));
  assert.match(formatUpdateAddonInstructions(dryRun), /Dry run: would atomically repair/);

  const repaired = updateInstalledAddon({ projectDir });
  assert.equal(repaired.ok, true);
  assert.equal(repaired.updated, true);
  assert.equal(repaired.action, "updated");
  assert.equal(repaired.installedVersion, SERVER_VERSION);
  assert.equal(repaired.after.valid, true);
  assert.equal(repaired.after.upToDate, true);
  assert.ok(!existsSync(join(addonsDir, "agent_play", "local-marker.txt")));
  assert.equal(
    readFileSync(bridgePath, "utf8"),
    readFileSync(join(PACKAGE_ROOT, "addons", "agent_play", "agent_play_bridge.gd"), "utf8"),
  );
  assert.equal(readFileSync(join(addonsDir, "other_plugin", "keep.txt"), "utf8"), "keep");
  assert.deepEqual(repaired.preservedAddons, ["other_plugin"]);
  assert.deepEqual(
    readdirSync(addonsDir).sort(),
    ["agent_play", "other_plugin"],
    "atomic update must not leave staging or backup directories behind",
  );
  assert.match(formatUpdateAddonInstructions(repaired), /Updated atomically/);
  assert.match(formatUpdateAddonInstructions(repaired), /Preserved unrelated addon folder\(s\): other_plugin/);

  const again = updateInstalledAddon({ projectDir });
  assert.equal(again.ok, true);
  assert.equal(again.updated, false);
  assert.equal(again.action, "up-to-date");
  assert.equal(formatUpdateAddonInstructions(again).includes("Next steps"), true);

  const manifestPath = join(addonsDir, "agent_play", ADDON_MANIFEST_FILE);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, version: "0.0.1" }, null, 2)}\n`);
  const staleCheck = updateInstalledAddon({ projectDir, check: true });
  assert.equal(staleCheck.ok, false);
  assert.equal(staleCheck.action, "update-available");
  assert.match(formatUpdateAddonInstructions(staleCheck), /update available \(0\.0\.1 ->/);
  const updated = updateInstalledAddon({ projectDir });
  assert.equal(updated.updated, true);
  assert.equal(updated.before.installedVersion, "0.0.1");
  assert.equal(updated.after.installedVersion, SERVER_VERSION);

  assert.throws(
    () => updateInstalledAddon({ projectDir, version: "9.9.9" }),
    (error) => error instanceof AddonError && /not available offline/.test(error.message) && /bundles/.test(error.message),
  );
  assert.throws(
    () => updateAddon({ projectDir, version: "9.9.9" }),
    (error) => error instanceof CliError && /not available offline/.test(error.message),
  );
  assert.throws(
    () => updateInstalledAddon({ projectDir: tempDir("gap-update-missing-") }),
    (error) => error instanceof AddonError && /Not a Godot project/.test(error.message),
  );

  const emptyProject = tempDir("gap-update-not-installed-");
  writeFileSync(join(emptyProject, "project.godot"), "config_version=5\n");
  assert.throws(
    () => updateInstalledAddon({ projectDir: emptyProject }),
    (error) => error instanceof AddonError && /No addon installed/.test(error.message),
  );

  const invalidSource = tempDir("gap-update-bad-source-");
  assert.throws(
    () => updateInstalledAddon({ projectDir, sourceDir: invalidSource }),
    (error) => error instanceof AddonError && /Bundled addon source is invalid/.test(error.message),
  );
  assert.equal(inspectInstalledAddon(projectDir).upToDate, true);
});

test("update-addon CLI covers --json, --check, --dry-run and version errors", () => {
  const binPath = join(PACKAGE_ROOT, "mcp-server", "bin", "godot-agent-play.js");
  const projectDir = tempDir("gap-update-bin-");
  writeFileSync(join(projectDir, "project.godot"), "config_version=5\n");
  installAddon({ projectDir, force: false });
  mkdirSync(join(projectDir, "addons", "other_plugin"), { recursive: true });
  writeFileSync(join(projectDir, "addons", "other_plugin", "keep.txt"), "keep");
  writeFileSync(join(projectDir, "addons", "agent_play", "local-marker.txt"), "stale");

  const check = spawnSync(process.execPath, [binPath, "update-addon", projectDir, "--check", "--json"], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(check.status, 1);
  assert.equal(check.stderr, "");
  const checkJson = JSON.parse(check.stdout);
  assert.equal(checkJson.ok, false);
  assert.equal(checkJson.action, "repair-needed");
  assert.equal(checkJson.updated, false);
  assert.ok(existsSync(join(projectDir, "addons", "agent_play", "local-marker.txt")));

  const updated = spawnSync(process.execPath, [binPath, "update-addon", projectDir, "--json"], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(updated.status, 0, updated.stderr);
  const updatedJson = JSON.parse(updated.stdout);
  assert.equal(updatedJson.ok, true);
  assert.equal(updatedJson.updated, true);
  assert.equal(updatedJson.targetVersion, SERVER_VERSION);
  assert.deepEqual(updatedJson.preservedAddons, ["other_plugin"]);
  assert.ok(!existsSync(join(projectDir, "addons", "agent_play", "local-marker.txt")));
  assert.ok(existsSync(join(projectDir, "addons", "other_plugin", "keep.txt")));

  const upToDate = spawnSync(process.execPath, [binPath, "update-addon", projectDir, "--check", "--json"], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(upToDate.status, 0, upToDate.stderr);
  assert.equal(JSON.parse(upToDate.stdout).action, "up-to-date");

  const dryRun = spawnSync(
    process.execPath,
    [binPath, "update-addon", "--project", projectDir, "--dry-run", "--json"],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.equal(JSON.parse(dryRun.stdout).action, "up-to-date");

  const wrongVersion = spawnSync(
    process.execPath,
    [binPath, "update-addon", projectDir, "--version", "9.9.9", "--json"],
    { encoding: "utf8", windowsHide: true },
  );
  assert.equal(wrongVersion.status, 1);
  const wrongJson = JSON.parse(wrongVersion.stdout);
  assert.equal(wrongJson.ok, false);
  assert.match(wrongJson.error, /not available offline/);

  const human = spawnSync(process.execPath, [binPath, "update-addon", projectDir], {
    encoding: "utf8",
    windowsHide: true,
  });
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /already up to date/);
  assert.match(human.stdout, /Next steps:/);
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
    assert.deepEqual(initDefault.result.capabilities.experimental["godot-agent-play"], getCapabilities());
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
    const maxTicksError = /'maxTicks' must be an integer between 1 and 36000\./;
    for (const maxTicks of [0, -1, 36001, 1.5, "600", true, null]) {
      await expectToolError(
        "run_until",
        { condition: "kills >= 1", maxTicks },
        maxTicksError,
        `run_until maxTicks ${JSON.stringify(maxTicks)}`,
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

    const tickBudgetRun = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 61,
      method: "tools/call",
      params: { name: "run_until", arguments: { condition: "time >= 1", maxTicks: 12 } },
    });
    assert.equal(tickBudgetRun.result.isError, undefined);
    assert.deepEqual(calls.at(-1).params, { condition: "time >= 1", maxTicks: 12 });
    assert.equal(calls.at(-1).timeoutMs, 20200);

    const combinedBudgetRun = await sendServerLine(server, {
      jsonrpc: "2.0",
      id: 62,
      method: "tools/call",
      params: {
        name: "run_until",
        arguments: { condition: "time >= 1", timeoutMs: 1500, maxTicks: 36000 },
      },
    });
    assert.equal(combinedBudgetRun.result.isError, undefined);
    assert.deepEqual(calls.at(-1).params, {
      condition: "time >= 1",
      timeoutMs: 1500,
      maxTicks: 36000,
    });
    assert.equal(calls.at(-1).timeoutMs, 620000);
    assert.equal(combinedBudgetRun.result.structuredContent.outcome, "condition");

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
  for (const maxTicks of [0, -1, 36001, 1.5, "600", true]) {
    assert.throws(
      () =>
        validateManifest(
          withOverrides({
            scenarios: [{ ...FIXTURE_MANIFEST.scenarios[0], timeoutMs: undefined, maxTicks }],
          }),
        ),
      /maxTicks must be between 1 and 36000/,
    );
  }
  for (const maxTicks of [1, 600, 7200, 36000]) {
    assert.doesNotThrow(() =>
      validateManifest(
        withOverrides({
          scenarios: [{ ...FIXTURE_MANIFEST.scenarios[0], timeoutMs: undefined, maxTicks }],
        }),
      ),
    );
    assert.doesNotThrow(() =>
      validateManifest(
        withOverrides({ scenarios: [{ ...FIXTURE_MANIFEST.scenarios[0], maxTicks }] }),
      ),
    );
  }
  assert.doesNotThrow(() =>
    validateManifest(
      withOverrides({ scenarios: [{ ...FIXTURE_MANIFEST.scenarios[0], timeoutMs: null, maxTicks: 600 }] }),
    ),
  );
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

test("benchmark cli parses options and rejects invalid invocations", () => {
  const cwd = tempDir("gap-bench-cli-");
  const defaults = parseBenchmarkArgs([], { cwd, env: { GODOT_BIN: "env-godot" } });
  assert.equal(defaults.command, "benchmark");
  assert.equal(defaults.projectDir, PACKAGE_ROOT);
  assert.equal(defaults.adapterPath, "res://Fixture/FixtureAdapter.gd");
  assert.equal(defaults.godotPath, "env-godot");
  assert.equal(defaults.seed, 24301);
  assert.equal(defaults.stepTicks, 1200);
  assert.equal(defaults.stepBatches, 2);
  assert.equal(defaults.runUntilTicks, 1800);
  assert.equal(defaults.replayTicks, 7200);
  assert.equal(parseBenchmarkArgs(["--replay-ticks", "36000"], { cwd, env: {} }).replayTicks, 36000);
  assert.equal(defaults.observeIterations, 100);
  assert.equal(defaults.manifestIterations, 50);
  assert.equal(defaults.realtime, false);
  assert.equal(defaults.smoke, false);
  assert.equal(defaults.json, false);

  const parsed = parseBenchmarkArgs(
    [
      "--project",
      "game",
      "--adapter",
      "res://Fixture/FixtureAdapter.gd",
      "--runtime",
      "res://addons/agent_play/agent_play_bridge_main.gd",
      "--godot",
      "custom-godot",
      "--godot-arg=--fixed-fps",
      "--godot-arg",
      "60",
      "--seed",
      "7",
      "--step-ticks=120",
      "--step-batches",
      "3",
      "--run-until-ticks",
      "600",
      "--replay-ticks=1200",
      "--observe-iterations=10",
      "--manifest-iterations",
      "5",
      "--realtime",
      "--smoke",
      "--json",
    ],
    { cwd, env: {} },
  );
  assert.equal(parsed.projectDir, resolve(cwd, "game"));
  assert.equal(parsed.runtimePath, "res://addons/agent_play/agent_play_bridge_main.gd");
  assert.equal(parsed.godotPath, "custom-godot");
  assert.deepEqual(parsed.godotArgs, ["--fixed-fps", "60"]);
  assert.equal(parsed.seed, 7);
  assert.equal(parsed.stepTicks, 120);
  assert.equal(parsed.stepBatches, 3);
  assert.equal(parsed.runUntilTicks, 600);
  assert.equal(parsed.replayTicks, 1200);
  assert.equal(parsed.observeIterations, 10);
  assert.equal(parsed.manifestIterations, 5);
  assert.equal(parsed.realtime, true);
  assert.equal(parsed.smoke, true);
  assert.equal(parsed.json, true);

  assert.deepEqual(parseBenchmarkArgs(["--help"]), { command: "help" });
  for (const flag of ["--step-ticks", "--step-batches", "--run-until-ticks", "--replay-ticks", "--observe-iterations"]) {
    assert.ok(benchmarkUsage().includes(flag), `benchmark usage should mention ${flag}`);
  }
  assert.ok(benchmarkUsage().includes("--smoke"));
  assert.ok(benchmarkUsage().includes("--realtime"));

  const invalidInvocations = [
    [["--bogus"], /Unknown benchmark option/],
    [["extra"], /Unexpected benchmark argument/],
    [["--project"], /requires a value/],
    [["--godot-arg"], /requires a value/],
    [["--step-ticks", "0"], /between 1 and 1200/],
    [["--step-ticks", "1201"], /between 1 and 1200/],
    [["--step-batches", "21"], /between 1 and 20/],
    [["--run-until-ticks", "3601"], /between 1 and 3600/],
    [["--replay-ticks", "36001"], /between 1 and 36000/],
    [["--observe-iterations", "0"], /between 1 and 1000/],
    [["--manifest-iterations", "1001"], /between 0 and 1000/],
    [["--seed", "-1"], /non-negative safe integer/],
    [["--seed", "abc"], /non-negative safe integer/],
    [["--adapter", "Fixture/FixtureAdapter.gd"], /res:\/\/ path/],
    [["--runtime", "addons/agent_play/agent_play_bridge_main.gd"], /res:\/\/ path/],
  ];
  for (const [argv, pattern] of invalidInvocations) {
    assert.throws(
      () => parseBenchmarkArgs(argv, { cwd, env: { GODOT_BIN: "env-godot" } }),
      (error) => error instanceof BenchmarkError && pattern.test(error.message),
      `invalid benchmark args: ${argv.join(" ")}`,
    );
  }
});

test("benchmark thresholds are generous and report formatting is readable", () => {
  for (const value of Object.values(SMOKE_THRESHOLDS)) {
    assert.ok(Number.isFinite(value) && value > 0);
  }
  assert.ok(SMOKE_THRESHOLDS.stepArrayTps <= 100);
  assert.ok(SMOKE_THRESHOLDS.runUntilTps <= 50);
  assert.ok(SMOKE_THRESHOLDS.replayVerifyTps <= 50);
  const sampleReport = {
    command: "benchmark",
    ok: true,
    mode: "fast",
    godotArgs: ["--fixed-fps", "60"],
    projectDir: PACKAGE_ROOT,
    adapterPath: "res://Fixture/FixtureAdapter.gd",
    seed: 24301,
    smoke: true,
    startupMs: 500,
    manifest: { iterations: 50, totalMs: 5, meanMs: 0.1, p95Ms: 0.2 },
    observe: { iterations: 100, meanMs: 0.1, p50Ms: 0.1, p95Ms: 0.2 },
    stepArray: { batches: 2, batchTicks: 1200, ticks: 2400, totalMs: 120, ticksPerSecond: 20000 },
    stepRepeated: { batches: 2, batchTicks: 1200, ticks: 2400, totalMs: 40, ticksPerSecond: 60000 },
    runUntil: {
      policy: "chase_attack",
      condition: "tick >= 1800",
      ticks: 1800,
      wallMs: 90,
      bridgeElapsedMs: 80,
      ticksPerSecond: 20000,
      outcome: "condition",
    },
    replay: { setupTicks: 7200, setupMs: 120, ticks: 7200, wallMs: 150, ticksPerSecond: 48000, bytes: 1500000 },
    replayVerify: { ticks: 7200, observations: 7201, wallMs: 500, ticksPerSecond: 14400, matches: true },
    memory: {
      heapUsedBefore: 6 * 1024 * 1024,
      heapUsedAfter: 12 * 1024 * 1024,
      heapUsedDelta: 6 * 1024 * 1024,
      heapUsedAfterGc: null,
      rssBefore: 40 * 1024 * 1024,
      rssAfter: 50 * 1024 * 1024,
      rssDelta: 10 * 1024 * 1024,
      externalBefore: 2 * 1024 * 1024,
      externalAfter: 2 * 1024 * 1024,
      replayBytes: 1500000,
    },
    nodeCpu: { userMs: 10, systemMs: 2 },
    thresholds: evaluateThresholds(
      {
        stepArray: { ticksPerSecond: 20000 },
        stepRepeated: { ticksPerSecond: 60000 },
        runUntil: { ticksPerSecond: 20000 },
        replay: { ticksPerSecond: 48000 },
        replayVerify: { ticksPerSecond: 14400 },
        observe: { meanMs: 0.1 },
      },
      SMOKE_THRESHOLDS,
    ),
  };
  assert.equal(sampleReport.thresholds.ok, true);
  assert.equal(sampleReport.thresholds.checks.length, 6);
  assert.deepEqual(
    sampleReport.thresholds.checks.map((check) => check.name),
    ["stepArrayTps", "stepRepeatedTps", "runUntilTps", "replayTps", "replayVerifyTps", "observeMeanMs"],
  );
  const failing = evaluateThresholds(
    {
      ...sampleReport,
      replayVerify: { ticksPerSecond: SMOKE_THRESHOLDS.replayVerifyTps - 1 },
      observe: { meanMs: SMOKE_THRESHOLDS.observeMeanMs + 1 },
    },
    SMOKE_THRESHOLDS,
  );
  assert.equal(failing.ok, false);
  assert.deepEqual(
    failing.checks.filter((check) => !check.ok).map((check) => check.name),
    ["replayVerifyTps", "observeMeanMs"],
  );
  const text = formatBenchmarkReport(sampleReport);
  assert.match(text, /godot-agent-play benchmark/);
  assert.match(text, /mode=fast seed=24301/);
  assert.match(text, /step array: 2400 ticks in 120 ms \(20000 ticks\/s\)/);
  assert.match(text, /run_until chase_attack: 1800 ticks/);
  assert.match(text, /replay_verify: 7200 ticks in 500 ms \(14400 ticks\/s, matches=true\)/);
  assert.match(text, /PASS threshold stepArrayTps: 20000 \(>= 50\)/);
  assert.match(text, /PASS threshold observeMeanMs: 0.1 \(<= 100\)/);
  assert.match(text, /PASS benchmark smoke thresholds/);
});
