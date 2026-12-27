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
import {
  OLDEST_REPLAY_SCHEMA_VERSION,
  PROTOCOL_VERSION,
  REPLAY_SCHEMA_VERSION,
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
import { buildTools, validateManifest } from "../src/server.js";
import { buildVerifyGodotArgs, resolveReplayFile, VerifyReplayError } from "../src/verify.js";
import {
  buildReleaseNotes,
  checkRelease,
  createZip,
  extractChangelogSection,
  extractZip,
  packageRelease,
  parseReleaseArgs,
  parseReleaseTag,
  readZip,
  ReleaseError,
  smokeTestRelease,
  validateArchiveLayout,
  validateRelease,
} from "../scripts/release.mjs";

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

test("package manifest names the CLI and protocol constants stay aligned", () => {
  const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8"));
  assert.equal(pkg.name, SERVER_NAME);
  assert.equal(pkg.version, SERVER_VERSION);
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  assert.equal(pkg.bin["godot-agent-play"], "mcp-server/bin/godot-agent-play.js");
  assert.equal(pkg.type, "module");
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes("addons/agent_play"));
  assert.ok(pkg.files.includes("CHANGELOG.md"));
  assert.equal(pkg.scripts["release:check"], "node mcp-server/scripts/release.mjs check");
  assert.equal(pkg.scripts["release:smoke"], "node mcp-server/scripts/release.mjs smoke");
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
  });
});
