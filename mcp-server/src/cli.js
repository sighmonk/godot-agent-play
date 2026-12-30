import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { AddonError, installAddonCopy, updateInstalledAddon } from "./addon.js";
import { CLIENT_NAMES, PACKAGE_ROOT, resolveClientName } from "./clients.js";
import { MAX_VERIFY_REPEATS, SERVER_NAME, SERVER_VERSION } from "./protocol.js";
import { DEFAULT_ADAPTER_NAME } from "./scaffold.js";

const DEFAULT_GODOT_WINDOWS = "C:\\Godot\\4.8.0mono\\Godot_v4.8-stable_mono_win64_console.exe";

export { PACKAGE_ROOT };

export class CliError extends Error {}

export function usage() {
  return [
    `${SERVER_NAME} ${SERVER_VERSION} - headless deterministic agent play for Godot games over MCP`,
    "",
    "Usage:",
    "  godot-agent-play [options]                 Run the MCP stdio server",
    "  godot-agent-play test [options]            Run manifest scenarios and check golden replays",
    "  godot-agent-play doctor --project <dir> [--adapter <path> | --bridge-scene <path>] [--runtime <path>] [--json]",
    "  godot-agent-play init [--project <dir>] [--client <name>] [--name <Name>] [--force] [--json]",
    "  godot-agent-play verify-replay <name|path> [--repeat N] [--realtime] [server options]",
    "  godot-agent-play config --client <name> [--project <dir>] [--adapter <path> | --bridge-scene <path>]",
    "  godot-agent-play init-adapter <project> [--name <Name>] [--force]",
    "  godot-agent-play install-addon <project> [--force]",
    "  godot-agent-play update-addon <project> [--version <x.y.z>] [--check | --dry-run] [--json]",
    "  godot-agent-play replay-diff <a.json> <b.json> [--schema <path>]",
    "  godot-agent-play capabilities [--json]   Print version, protocol and supported runtime features",
    "  godot-agent-play --help | --version",
    "",
    "Launch modes (one GDScript runtime, two ways to run it):",
    "  --adapter <res://...>  Default no-addon runtime: res:// path of the game adapter script",
    "                         (or AGENT_PLAY_ADAPTER). The bundled runtime outside the project is",
    "                         launched with --script; nothing has to be copied into the project.",
    "  --runtime <res://...>  Optional with --adapter: pin an addon-installed launcher inside the",
    "                         project, e.g. res://addons/agent_play/agent_play_bridge_main.gd",
    "                         (or AGENT_PLAY_RUNTIME). Requires install-addon.",
    "  --bridge-scene <path>  res:// path of an editor-authored bridge scene (or",
    "                         AGENT_PLAY_BRIDGE_SCENE). Mutually exclusive with --adapter.",
    "",
    "Server options:",
    "  --project <dir>        Godot project directory (default: current directory)",
    "  --godot <path>         Godot 4 executable, standard or .NET (default: GODOT_BIN/GODOT_PATH/GODOT then godot)",
    "  --replays-dir <dir>    Replay directory (or AGENT_PLAY_REPLAYS_DIR; default <project>/.agent-play/replays)",
    "  --godot-arg <arg>      Extra Godot argument placed before the bridge (repeatable;",
    "                         also --godot-arg=<arg>, e.g. --godot-arg=--fixed-fps --godot-arg=60)",
    "  --strict-audit         Fail bridge startup when the determinism audit reports warnings",
    "                         (or set AGENT_PLAY_STRICT_AUDIT=1)",
    "  --verbose              Log bridge traffic to stderr",
    "",
    "Test options (run selected manifest scenarios over one bridge and verify golden replays):",
    "  --project <dir>        Godot project directory (default: current directory)",
    "  --adapter <res://...>  res:// path of the game adapter script (or AGENT_PLAY_ADAPTER)",
    "  --runtime <res://...>  Optional with --adapter: project-installed addon launcher",
    "                         (or AGENT_PLAY_RUNTIME)",
    "  --bridge-scene <path>  res:// path of an editor-authored bridge scene (or AGENT_PLAY_BRIDGE_SCENE)",
    "  --godot <path>         Godot 4 executable, standard or .NET (default: GODOT_BIN/GODOT_PATH/GODOT then godot)",
    "  --godot-arg <arg>      Extra Godot argument placed before the bridge (repeatable)",
    "  --scenarios <list>     'all' (default) or comma-separated scenario ids, run in that order",
    "  --golden <dir>         Golden replay directory (default <project>/.agent-play/golden)",
    "  --update-golden        Write golden replays for scenarios that reach their condition",
    "  --replays-dir <dir>    Directory for current run replays (or AGENT_PLAY_REPLAYS_DIR;",
    "                         default <project>/.agent-play/replays)",
    "  --repeat <n>           Run each scenario n times and require identical replays (1..100, default 1)",
    "  --json                 Print the result report as JSON to stdout",
    "  --junit <file>         Write a JUnit XML report to <file>",
    "  The command exits 0 only when every selected scenario reaches its condition, repeats",
    "  identically and matches its golden replay (or the golden was updated with --update-golden).",
    "Replay stability check:",
    "  godot-agent-play verify-replay <name|path> [--repeat N] [--realtime]",
    "    Resets the harness and replays the saved inputs N times (default 1, max 1000), comparing",
    "    every observation byte-for-byte. Fast mode adds --fixed-fps 60; --realtime keeps real-time",
    "    60 Hz physics pacing. Exit codes: 0 pass, 1 usage/IO/bridge/audit error, 2 mismatch.",
    "",
    "Server options (also accepted by verify-replay): project, godot, adapter, runtime,",
    "bridge-scene, replays-dir, godot-arg, strict-audit, verbose.",
    "",
    "Config options (prints a copy-paste MCP client config to stdout and the target file to stderr):",
    `  --client <name>        ${CLIENT_NAMES.join(", ")}`,
    "  --project <dir>        Godot project directory (default: current directory)",
    "  --adapter <res://...>  res:// path of the game adapter script",
    "  --runtime <res://...>  Optional project addon launcher (requires --adapter)",
    "  --bridge-scene <path>  res:// path of an editor-authored bridge scene",
    "  --godot <path>         Add --godot <path> to the generated config",
    "  --replays-dir <dir>    Add --replays-dir <dir> to the generated config",
    "  --godot-arg <arg>      Add an extra Godot argument to the generated config (repeatable)",
    "  --node <path>          Node executable for the generated config (default: current node)",
    "",
    "Replay diff options (godot-agent-play replay-diff <a.json> <b.json>):",
    "  --schema <path>        Observation JSON schema or adapter manifest JSON (uses its",
    "                         observationSchema) to annotate changed observation fields",
    "  --project <dir>        Godot project directory (default: current directory)",
    "  --adapter <res://...>  Read the observation schema from this adapter's manifest",
    "  --runtime <res://...>  Optional project addon launcher (requires --adapter)",
    "  --bridge-scene <path>  Read the observation schema through an editor-authored bridge scene",
    "  --godot <path>         Godot 4 executable used to read the adapter manifest",
    "  --godot-arg <arg>      Extra Godot argument for the manifest lookup (repeatable)",
    "  Exits 0 when the replays are identical, 1 when they differ and 2 on errors.",
    "",
    "The adapter script implements the GDScript adapter contract (see docs/adapting.md); a bridge",
    "scene root uses res://addons/agent_play/agent_play_bridge.gd and has the adapter as a child.",
    "",
    "Diagnostics and setup commands:",
    "  doctor         Check Node.js, Godot, project.godot, target files, addon version/checksums,",
    "                 bridge handshake/manifest, replay directory and ignore/export warnings.",
    "                 Exits non-zero on failures and prints concrete fixes; add --json for JSON.",
    "  init           Write AgentPlay/<Name>.gd, AgentPlay/README.md (bridge scene editor steps),",
    "                 an MCP client snippet and add .agent-play/ to .gitignore; --force overwrites.",
    "  update-addon   Validate the install manifest against the bundled package version and replace",
    "                 addons/agent_play/ atomically (--check/--dry-run for read-only inspection).",
    "  install-addon  Copy the addon into the project and write its agent_play_install.json manifest.",
    "",
  ].join("\n");
}

export function resolveBridgeTarget(options) {
  const adapterPath = (options.adapterPath ?? "").trim();
  const runtimePath = (options.runtimePath ?? "").trim();
  const bridgeScene = (options.bridgeScene ?? "").trim();
  if (adapterPath && bridgeScene) {
    throw new CliError("--adapter and --bridge-scene are mutually exclusive.");
  }
  if (runtimePath && bridgeScene) {
    throw new CliError("--runtime is only valid with --adapter, not with --bridge-scene.");
  }
  if (runtimePath && !adapterPath) {
    throw new CliError("--runtime requires --adapter.");
  }
  if (!adapterPath && !bridgeScene) {
    throw new CliError(
      "Provide --adapter <res://...> (recommended, no addon needed) or --bridge-scene <res://...> " +
        "(or set AGENT_PLAY_ADAPTER / AGENT_PLAY_BRIDGE_SCENE).",
    );
  }
  if (adapterPath && !adapterPath.startsWith("res://")) {
    throw new CliError(`--adapter must be a res:// path: ${adapterPath}`);
  }
  if (runtimePath && !runtimePath.startsWith("res://")) {
    throw new CliError(`--runtime must be a res:// path: ${runtimePath}`);
  }
  if (bridgeScene && !bridgeScene.startsWith("res://")) {
    throw new CliError(`--bridge-scene must be a res:// path: ${bridgeScene}`);
  }
  return { adapterPath, runtimePath, bridgeScene };
}

export function resolveGodotPath(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const pathExists = options.existsSync ?? existsSync;
  for (const key of ["GODOT_BIN", "GODOT_PATH", "GODOT"]) {
    if (env[key] && env[key].trim() !== "") {
      return env[key].trim();
    }
  }
  if (platform === "win32" && pathExists(DEFAULT_GODOT_WINDOWS)) {
    return DEFAULT_GODOT_WINDOWS;
  }
  return "godot";
}

export function parseCliArgs(argv, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  if (argv.length === 0) {
    return parseServeArgs([], { cwd, env, ...options });
  }
  const first = argv[0];
  if (first === "--help" || first === "-h") {
    return { command: "help" };
  }
  if (first === "--version" || first === "-V") {
    return { command: "version" };
  }
  if (first === "capabilities" || first === "--capabilities") {
    return parseCapabilitiesArgs(argv.slice(1));
  }
  if (first === "install-addon") {
    return parseInstallArgs(argv.slice(1), { cwd });
  }
  if (first === "init-adapter") {
    return parseInitAdapterArgs(argv.slice(1), { cwd });
  }
  if (first === "init") {
    return parseInitArgs(argv.slice(1), { cwd });
  }
  if (first === "doctor") {
    return parseDoctorArgs(argv.slice(1), { cwd, env, ...options });
  }
  if (first === "update-addon") {
    return parseUpdateAddonArgs(argv.slice(1), { cwd });
  }
  if (first === "config") {
    return parseConfigArgs(argv.slice(1), { cwd, env, ...options });
  }  if (first === "test") {
    return parseTestArgs(argv.slice(1), { cwd, env, ...options });
  }
  if (first === "verify-replay") {
    return parseVerifyReplayArgs(argv.slice(1), { cwd, env, ...options });
  }
  if (first === "replay-diff") {
    return parseReplayDiffArgs(argv.slice(1), { cwd, env, ...options });
  }
  return parseServeArgs(argv, { cwd, env, ...options });
}

function parseCapabilitiesArgs(argv) {
  let json = false;
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      return { command: "help" };
    }
    if (arg === "--json") {
      json = true;
    } else {
      throw new CliError(`Unknown capabilities option: ${arg}`);
    }
  }
  return { command: "capabilities", json };
}

function readOptionValue(argv, index, arg) {
  const equals = arg.indexOf("=");
  if (equals >= 0) {
    const value = arg.slice(equals + 1);
    if (value === "" || value.startsWith("--")) {
      throw new CliError(`Option ${arg.slice(0, equals)} requires a value.`);
    }
    return { value, nextIndex: index };
  }
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new CliError(`Option ${arg} requires a value.`);
  }
  return { value, nextIndex: index + 1 };
}

function parseTestScenarios(value) {
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new CliError(
      "Option --scenarios requires 'all' or a comma-separated list of scenario ids.",
    );
  }
  if (trimmed.toLowerCase() === "all") {
    return "all";
  }
  const ids = [];
  const seen = new Set();
  for (const part of trimmed.split(",")) {
    const id = part.trim();
    if (id === "") {
      throw new CliError("Option --scenarios contains an empty scenario id.");
    }
    if (id.toLowerCase() === "all") {
      throw new CliError(
        "Use --scenarios all or a comma-separated list of scenario ids, not both.",
      );
    }
    if (seen.has(id)) {
      throw new CliError(`Duplicate scenario id '${id}' in --scenarios.`);
    }
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function parseTestArgs(argv, options) {
  const { cwd, env } = options;
  let projectDir = cwd;
  let adapterPath = (env.AGENT_PLAY_ADAPTER ?? "").trim();
  let runtimePath = (env.AGENT_PLAY_RUNTIME ?? "").trim();
  let bridgeScene = (env.AGENT_PLAY_BRIDGE_SCENE ?? "").trim();
  let godotPath = "";
  let replaysDir = "";
  let goldenDir = "";
  let junitPath = "";
  let scenarios = "all";
  let updateGolden = false;
  let json = false;
  let repeat = 1;
  const godotArgs = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      return { command: "help" };
    }
    const nextValue = () => {
      const value = argv[++i];
      if (value === undefined || value.length === 0 || value.startsWith("--")) {
        throw new CliError(`Option ${arg} requires a value.`);
      }
      return value;
    };
    if (arg === "--project") {
      projectDir = resolve(cwd, nextValue());
    } else if (arg === "--adapter") {
      adapterPath = nextValue().trim();
    } else if (arg === "--runtime") {
      runtimePath = nextValue().trim();
    } else if (arg === "--bridge-scene") {
      bridgeScene = nextValue().trim();
    } else if (arg === "--godot") {
      godotPath = nextValue();
    } else if (arg === "--godot-arg" || arg.startsWith("--godot-arg=")) {
      godotArgs.push(readGodotArg(arg, argv, () => ++i));
    } else if (arg === "--scenarios") {
      scenarios = parseTestScenarios(nextValue());
    } else if (arg === "--golden") {
      goldenDir = resolve(cwd, nextValue());
    } else if (arg === "--replays-dir") {
      replaysDir = resolve(cwd, nextValue());
    } else if (arg === "--junit") {
      junitPath = resolve(cwd, nextValue());
    } else if (arg === "--update-golden") {
      updateGolden = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--repeat") {
      const value = nextValue();
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 100) {
        throw new CliError("Option --repeat must be an integer between 1 and 100.");
      }
      repeat = Number(value);
    } else if (arg.startsWith("-")) {
      throw new CliError(`Unknown test option: ${arg}`);
    } else {
      throw new CliError(`Unexpected test argument: ${arg}`);
    }
  }
  const target = resolveBridgeTarget({ adapterPath, runtimePath, bridgeScene });
  if (!godotPath) {
    godotPath = resolveGodotPath(options);
  }
  const envReplaysDir = (env.AGENT_PLAY_REPLAYS_DIR ?? "").trim();
  let resolvedReplaysDir;
  if (replaysDir) {
    resolvedReplaysDir = replaysDir;
  } else if (envReplaysDir) {
    resolvedReplaysDir = resolve(cwd, envReplaysDir);
  } else {
    resolvedReplaysDir = resolve(projectDir, ".agent-play", "replays");
  }
  return {
    command: "test",
    projectDir,
    godotPath,
    adapterPath: target.adapterPath,
    runtimePath: target.runtimePath,
    bridgeScene: target.bridgeScene,
    godotArgs,
    replaysDir: resolvedReplaysDir,
    goldenDir: goldenDir || resolve(projectDir, ".agent-play", "golden"),
    scenarios,
    updateGolden,
    json,
    junitPath,
    repeat,
  };
}
function parseEnvFlag(value) {
  return ["1", "true", "yes", "on"].includes(String(value ?? "").trim().toLowerCase());
}

function parseVerifyReplayArgs(argv, options) {
  const { cwd, env } = options;
  const result = {
    command: "verify-replay",
    target: "",
    cwd,
    projectDir: cwd,
    godotPath: "",
    adapterPath: (env.AGENT_PLAY_ADAPTER ?? "").trim(),
    runtimePath: (env.AGENT_PLAY_RUNTIME ?? "").trim(),
    bridgeScene: (env.AGENT_PLAY_BRIDGE_SCENE ?? "").trim(),
    replaysDir: "",
    godotArgs: [],
    repeat: 1,
    realtime: false,
    strictAudit: parseEnvFlag(env.AGENT_PLAY_STRICT_AUDIT),
    verbose: false,
  };
  let explicitReplaysDir = "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      return { command: "help" };
    }
    const nextValue = () => {
      const value = argv[++i];
      if (value === undefined || value.length === 0 || value.startsWith("--")) {
        throw new CliError(`Option ${arg} requires a value.`);
      }
      return value;
    };
    if (arg === "--project") {
      result.projectDir = resolve(cwd, nextValue());
    } else if (arg === "--godot") {
      result.godotPath = nextValue();
    } else if (arg === "--adapter") {
      result.adapterPath = nextValue().trim();
    } else if (arg === "--runtime") {
      result.runtimePath = nextValue().trim();
    } else if (arg === "--bridge-scene") {
      result.bridgeScene = nextValue().trim();
    } else if (arg === "--replays-dir") {
      explicitReplaysDir = nextValue();
    } else if (arg === "--godot-arg" || arg.startsWith("--godot-arg=")) {
      result.godotArgs.push(readGodotArg(arg, argv, () => ++i));
    } else if (arg === "--repeat" || arg.startsWith("--repeat=")) {
      const raw = arg.startsWith("--repeat=") ? arg.slice("--repeat=".length) : nextValue();
      if (!/^\d+$/.test(raw)) {
        throw new CliError(`'--repeat' must be an integer between 1 and ${MAX_VERIFY_REPEATS}.`);
      }
      const repeat = Number(raw);
      if (repeat < 1 || repeat > MAX_VERIFY_REPEATS) {
        throw new CliError(`'--repeat' must be an integer between 1 and ${MAX_VERIFY_REPEATS}.`);
      }
      result.repeat = repeat;
    } else if (arg === "--realtime") {
      result.realtime = true;
    } else if (arg === "--strict-audit") {
      result.strictAudit = true;
    } else if (arg === "--verbose") {
      result.verbose = true;
    } else if (arg.startsWith("-")) {
      throw new CliError(`Unknown verify-replay option: ${arg}`);
    } else if (!result.target) {
      result.target = arg;
    } else {
      throw new CliError(`Unexpected argument: ${arg}`);
    }
  }
  if (!result.target) {
    throw new CliError("verify-replay requires a replay name or path.");
  }
  const target = resolveBridgeTarget(result);
  result.adapterPath = target.adapterPath;
  result.runtimePath = target.runtimePath;
  result.bridgeScene = target.bridgeScene;
  if (!result.godotPath) {
    result.godotPath = resolveGodotPath(options);
  }
  const envReplaysDir = (env.AGENT_PLAY_REPLAYS_DIR ?? "").trim();
  if (explicitReplaysDir) {
    result.replaysDir = resolve(cwd, explicitReplaysDir);
  } else if (envReplaysDir) {
    result.replaysDir = resolve(cwd, envReplaysDir);
  } else {
    result.replaysDir = resolve(result.projectDir, ".agent-play", "replays");
  }
  return result;
}

function parseReplayDiffArgs(argv, options) {
  const { cwd } = options;
  const files = [];
  const godotArgs = [];
  let schemaPath = "";
  let projectDir = cwd;
  let adapterPath = "";
  let runtimePath = "";
  let bridgeScene = "";
  let godotPath = "";
  let bridgeOptionsUsed = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      return { command: "help" };
    }
    const nextValue = () => {
      const value = argv[++i];
      if (value === undefined || value.length === 0 || value.startsWith("--")) {
        throw new CliError(`Option ${arg} requires a value.`);
      }
      return value;
    };
    if (arg === "--schema") {
      schemaPath = resolve(cwd, nextValue());
    } else if (arg.startsWith("--schema=")) {
      const value = arg.slice("--schema=".length);
      if (value.length === 0) {
        throw new CliError("Option --schema requires a value.");
      }
      schemaPath = resolve(cwd, value);
    } else if (arg === "--project") {
      projectDir = resolve(cwd, nextValue());
      bridgeOptionsUsed = true;
    } else if (arg === "--adapter") {
      adapterPath = nextValue().trim();
      bridgeOptionsUsed = true;
    } else if (arg === "--runtime") {
      runtimePath = nextValue().trim();
      bridgeOptionsUsed = true;
    } else if (arg === "--bridge-scene") {
      bridgeScene = nextValue().trim();
      bridgeOptionsUsed = true;
    } else if (arg === "--godot") {
      godotPath = nextValue();
      bridgeOptionsUsed = true;
    } else if (arg === "--godot-arg" || arg.startsWith("--godot-arg=")) {
      godotArgs.push(readGodotArg(arg, argv, () => ++i));
      bridgeOptionsUsed = true;
    } else if (arg.startsWith("-")) {
      throw new CliError(`Unknown replay-diff option: ${arg}`);
    } else {
      files.push(resolve(cwd, arg));
    }
  }
  if (files.length !== 2) {
    throw new CliError("replay-diff requires two replay files: replay-diff <a.json> <b.json>.");
  }
  let target = { adapterPath: "", runtimePath: "", bridgeScene: "" };
  let resolvedGodot = "";
  if (bridgeOptionsUsed) {
    target = resolveBridgeTarget({ adapterPath, runtimePath, bridgeScene });
    resolvedGodot = godotPath || resolveGodotPath(options);
  }
  return {
    command: "replay-diff",
    fileA: files[0],
    fileB: files[1],
    schemaPath,
    projectDir,
    adapterPath: target.adapterPath,
    runtimePath: target.runtimePath,
    bridgeScene: target.bridgeScene,
    godotPath: resolvedGodot,
    godotArgs,
  };
}

function parseInitAdapterArgs(argv, { cwd }) {
  let projectDir = "";
  let name = DEFAULT_ADAPTER_NAME;
  let force = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--force") {
      force = true;
    } else if (arg === "--help" || arg === "-h") {
      return { command: "help" };
    } else if (arg === "--name" || arg.startsWith("--name=")) {
      const value = arg.startsWith("--name=") ? arg.slice("--name=".length) : argv[++i];
      if (value === undefined || value.length === 0 || value.startsWith("--")) {
        throw new CliError("Option --name requires an adapter name (a GDScript identifier).");
      }
      name = value;
    } else if (arg.startsWith("-")) {
      throw new CliError(`Unknown init-adapter option: ${arg}`);
    } else if (!projectDir) {
      projectDir = arg;
    } else {
      throw new CliError(`Unexpected argument: ${arg}`);
    }
  }
  if (!projectDir) {
    throw new CliError("init-adapter requires a Godot project directory.");
  }
  return { command: "init-adapter", projectDir: resolve(cwd, projectDir), name, force };
}

function parseInitArgs(argv, { cwd }) {
  let projectDir = cwd;
  let projectSet = false;
  let client = "generic";
  let name = DEFAULT_ADAPTER_NAME;
  let force = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      return { command: "help" };
    }
    if (arg === "--force") {
      force = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--project" || arg.startsWith("--project=")) {
      if (projectSet) {
        throw new CliError("Project directory specified more than once.");
      }
      const read = readOptionValue(argv, i, arg);
      projectDir = resolve(cwd, read.value);
      i = read.nextIndex;
      projectSet = true;
    } else if (arg === "--client" || arg.startsWith("--client=")) {
      const read = readOptionValue(argv, i, arg);
      i = read.nextIndex;
      const resolvedClient = resolveClientName(read.value);
      if (!resolvedClient) {
        throw new CliError(
          `Unknown client '${read.value}'. Supported clients: ${CLIENT_NAMES.join(", ")}.`,
        );
      }
      client = resolvedClient;
    } else if (arg === "--name" || arg.startsWith("--name=")) {
      const read = readOptionValue(argv, i, arg);
      i = read.nextIndex;
      name = read.value;
    } else if (arg.startsWith("-")) {
      throw new CliError(`Unknown init option: ${arg}`);
    } else if (!projectSet) {
      projectDir = resolve(cwd, arg);
      projectSet = true;
    } else {
      throw new CliError(`Unexpected argument: ${arg}`);
    }
  }
  return { command: "init", projectDir, client, name, force, json };
}

function parseDoctorArgs(argv, options) {
  const { cwd, env } = options;
  let projectDir = cwd;
  let projectSet = false;
  let adapterPath = (env.AGENT_PLAY_ADAPTER ?? "").trim();
  let runtimePath = (env.AGENT_PLAY_RUNTIME ?? "").trim();
  let bridgeScene = (env.AGENT_PLAY_BRIDGE_SCENE ?? "").trim();
  let godotPath = "";
  let explicitReplaysDir = "";
  const godotArgs = [];
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      return { command: "help" };
    }
    if (arg === "--json") {
      json = true;
    } else if (arg === "--project" || arg.startsWith("--project=")) {
      if (projectSet) {
        throw new CliError("Project directory specified more than once.");
      }
      const read = readOptionValue(argv, i, arg);
      projectDir = resolve(cwd, read.value);
      i = read.nextIndex;
      projectSet = true;
    } else if (arg === "--adapter" || arg.startsWith("--adapter=")) {
      const read = readOptionValue(argv, i, arg);
      adapterPath = read.value.trim();
      i = read.nextIndex;
    } else if (arg === "--runtime" || arg.startsWith("--runtime=")) {
      const read = readOptionValue(argv, i, arg);
      runtimePath = read.value.trim();
      i = read.nextIndex;
    } else if (arg === "--bridge-scene" || arg.startsWith("--bridge-scene=")) {
      const read = readOptionValue(argv, i, arg);
      bridgeScene = read.value.trim();
      i = read.nextIndex;
    } else if (arg === "--godot" || arg.startsWith("--godot=")) {
      const read = readOptionValue(argv, i, arg);
      godotPath = read.value;
      i = read.nextIndex;
    } else if (arg === "--replays-dir" || arg.startsWith("--replays-dir=")) {
      const read = readOptionValue(argv, i, arg);
      explicitReplaysDir = read.value;
      i = read.nextIndex;
    } else if (arg === "--godot-arg" || arg.startsWith("--godot-arg=")) {
      godotArgs.push(readGodotArg(arg, argv, () => ++i));
    } else if (arg.startsWith("-")) {
      throw new CliError(`Unknown doctor option: ${arg}`);
    } else if (!projectSet) {
      projectDir = resolve(cwd, arg);
      projectSet = true;
    } else {
      throw new CliError(`Unexpected argument: ${arg}`);
    }
  }
  const target = resolveBridgeTarget({ adapterPath, runtimePath, bridgeScene });
  if (!godotPath) {
    godotPath = resolveGodotPath(options);
  }
  const envReplaysDir = (env.AGENT_PLAY_REPLAYS_DIR ?? "").trim();
  let replaysDir;
  if (explicitReplaysDir) {
    replaysDir = resolve(cwd, explicitReplaysDir);
  } else if (envReplaysDir) {
    replaysDir = resolve(cwd, envReplaysDir);
  } else {
    replaysDir = resolve(projectDir, ".agent-play", "replays");
  }
  return {
    command: "doctor",
    projectDir,
    godotPath,
    adapterPath: target.adapterPath,
    runtimePath: target.runtimePath,
    bridgeScene: target.bridgeScene,
    replaysDir,
    godotArgs,
    json,
  };
}

function parseUpdateAddonArgs(argv, { cwd }) {
  let projectDir = "";
  let version = "";
  let check = false;
  let dryRun = false;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      return { command: "help" };
    }
    if (arg === "--check") {
      check = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--project" || arg.startsWith("--project=")) {
      if (projectDir) {
        throw new CliError("Project directory specified more than once.");
      }
      const read = readOptionValue(argv, i, arg);
      projectDir = resolve(cwd, read.value);
      i = read.nextIndex;
    } else if (arg === "--version" || arg.startsWith("--version=")) {
      const read = readOptionValue(argv, i, arg);
      version = read.value.trim();
      i = read.nextIndex;
      if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
        throw new CliError(`Invalid --version '${version}'; expected x.y.z (for example 0.1.0).`);
      }
    } else if (arg.startsWith("-")) {
      throw new CliError(`Unknown update-addon option: ${arg}`);
    } else if (!projectDir) {
      projectDir = resolve(cwd, arg);
    } else {
      throw new CliError(`Unexpected argument: ${arg}`);
    }
  }
  if (!projectDir) {
    throw new CliError("update-addon requires a Godot project directory.");
  }
  if (check && dryRun) {
    throw new CliError("Use either --check or --dry-run, not both.");
  }
  return { command: "update-addon", projectDir, version, check, dryRun, json };
}

function parseConfigArgs(argv, options) {
  const { cwd, env } = options;
  let client = "";
  let projectDir = cwd;
  let adapterPath = (env.AGENT_PLAY_ADAPTER ?? "").trim();
  let runtimePath = (env.AGENT_PLAY_RUNTIME ?? "").trim();
  let bridgeScene = (env.AGENT_PLAY_BRIDGE_SCENE ?? "").trim();
  let godotPath = "";
  let replaysDir = "";
  let nodePath = options.nodePath || process.execPath;
  const godotArgs = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      return { command: "help" };
    }
    const nextValue = () => {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) {
        throw new CliError(`Option ${arg} requires a value.`);
      }
      return value;
    };
    if (arg === "--client") {
      client = nextValue().trim().toLowerCase();
    } else if (arg === "--project") {
      projectDir = resolve(cwd, nextValue());
    } else if (arg === "--adapter") {
      adapterPath = nextValue().trim();
    } else if (arg === "--runtime") {
      runtimePath = nextValue().trim();
    } else if (arg === "--bridge-scene") {
      bridgeScene = nextValue().trim();
    } else if (arg === "--godot") {
      godotPath = nextValue();
    } else if (arg === "--replays-dir") {
      replaysDir = resolve(cwd, nextValue());
    } else if (arg === "--godot-arg" || arg.startsWith("--godot-arg=")) {
      godotArgs.push(readGodotArg(arg, argv, () => ++i));
    } else if (arg === "--node") {
      nodePath = nextValue();
    } else if (arg.startsWith("-")) {
      throw new CliError(`Unknown config option: ${arg}`);
    } else {
      throw new CliError(`Unexpected config argument: ${arg}`);
    }
  }
  if (!client) {
    throw new CliError(
      `config requires --client <name>. Supported clients: ${CLIENT_NAMES.join(", ")}.`,
    );
  }
  const resolvedClient = resolveClientName(client);
  if (!resolvedClient) {
    throw new CliError(
      `Unknown client '${client}'. Supported clients: ${CLIENT_NAMES.join(", ")}.`,
    );
  }
  const target = resolveBridgeTarget({ adapterPath, runtimePath, bridgeScene });
  return {
    command: "config",
    client: resolvedClient,
    projectDir,
    adapterPath: target.adapterPath,
    runtimePath: target.runtimePath,
    bridgeScene: target.bridgeScene,
    godotPath,
    replaysDir,
    godotArgs,
    nodePath,
  };
}

function readGodotArg(arg, argv, advance) {
  // A literal engine flag such as --fixed-fps starts with --, so this option accepts values that
  // the other options reject as missing.
  const value = arg.startsWith("--godot-arg=") ? arg.slice("--godot-arg=".length) : argv[advance()];
  if (value === undefined || value.length === 0) {
    throw new CliError("Option --godot-arg requires a value.");
  }
  return value;
}

function parseInstallArgs(argv, { cwd }) {
  let projectDir = "";
  let force = false;
  for (const arg of argv) {
    if (arg === "--force") {
      force = true;
    } else if (arg === "--help" || arg === "-h") {
      return { command: "help" };
    } else if (arg.startsWith("-")) {
      throw new CliError(`Unknown install-addon option: ${arg}`);
    } else if (!projectDir) {
      projectDir = arg;
    } else {
      throw new CliError(`Unexpected argument: ${arg}`);
    }
  }
  if (!projectDir) {
    throw new CliError("install-addon requires a Godot project directory.");
  }
  return { command: "install-addon", projectDir: resolve(cwd, projectDir), force };
}

function parseServeArgs(argv, options) {
  const { cwd, env } = options;
  const result = {
    command: "serve",
    projectDir: cwd,
    godotPath: "",
    adapterPath: (env.AGENT_PLAY_ADAPTER ?? "").trim(),
    runtimePath: (env.AGENT_PLAY_RUNTIME ?? "").trim(),
    bridgeScene: (env.AGENT_PLAY_BRIDGE_SCENE ?? "").trim(),
    replaysDir: "",
    godotArgs: [],
    strictAudit: parseEnvFlag(env.AGENT_PLAY_STRICT_AUDIT),
    verbose: false,
  };
  let explicitReplaysDir = "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      return { command: "help" };
    }
    if (arg === "--version" || arg === "-V") {
      return { command: "version" };
    }
    const nextValue = () => {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) {
        throw new CliError(`Option ${arg} requires a value.`);
      }
      return value;
    };
    if (arg === "--project") {
      result.projectDir = resolve(cwd, nextValue());
    } else if (arg === "--godot-arg" || arg.startsWith("--godot-arg=")) {
      result.godotArgs.push(readGodotArg(arg, argv, () => ++i));
    } else if (arg === "--godot") {
      result.godotPath = nextValue();
    } else if (arg === "--adapter") {
      result.adapterPath = nextValue().trim();
    } else if (arg === "--runtime") {
      result.runtimePath = nextValue().trim();
    } else if (arg === "--bridge-scene") {
      result.bridgeScene = nextValue().trim();
    } else if (arg === "--replays-dir") {
      explicitReplaysDir = nextValue();
    } else if (arg === "--strict-audit") {
      result.strictAudit = true;
    } else if (arg === "--verbose") {
      result.verbose = true;
    } else {
      throw new CliError(`Unknown argument: ${arg}`);
    }
  }
  const target = resolveBridgeTarget(result);
  result.adapterPath = target.adapterPath;
  result.runtimePath = target.runtimePath;
  result.bridgeScene = target.bridgeScene;
  if (!result.godotPath) {
    result.godotPath = resolveGodotPath(options);
  }
  const envReplaysDir = (env.AGENT_PLAY_REPLAYS_DIR ?? "").trim();
  if (explicitReplaysDir) {
    result.replaysDir = resolve(cwd, explicitReplaysDir);
  } else if (envReplaysDir) {
    result.replaysDir = resolve(cwd, envReplaysDir);
  } else {
    result.replaysDir = resolve(result.projectDir, ".agent-play", "replays");
  }
  return result;
}

export function installAddon(options) {
  try {
    return installAddonCopy({
      projectDir: options.projectDir,
      force: Boolean(options.force),
      version: SERVER_VERSION,
    });
  } catch (error) {
    if (error instanceof AddonError) {
      throw new CliError(error.message);
    }
    throw error;
  }
}

export function formatInstallInstructions(result) {
  return [
    `Installed godot-agent-play addon into ${result.target}`,
    `Version: ${result.version} (${result.fileCount} files; install manifest: ${result.manifestPath})`,
    "",
    "The addon is optional: the default no-addon runtime launches the bundled copy of the same",
    "GDScript files with `--script`, so nothing has to live in the project.",
    "",
    "Next steps with the addon installed (requires Godot 4.3+ on all platforms):",
    "1. Create an adapter script (or run `godot-agent-play init --project <project>`).",
    "2. Point the MCP server at the adapter and the project addon runtime:",
    `   godot-agent-play --project "${result.projectDir}" --adapter res://AgentPlay/GameAdapter.gd \\`,
    "     --runtime res://addons/agent_play/agent_play_bridge_main.gd",
    "3. Optional: in the Godot editor author a bridge scene: root Node with script",
    "   res://addons/agent_play/agent_play_bridge.gd and a child Node with the adapter script;",
    "   then start the server with --bridge-scene res://AgentPlay/Bridge.tscn instead of --adapter.",
    "4. Optional headless runner:",
    `   godot --headless --path "${result.projectDir}" --script res://addons/agent_play/agent_play_runner_main.gd -- --adapter=res://AgentPlay/GameAdapter.gd --scenario=idle-2s`,
    "5. Check the setup with `godot-agent-play doctor --project <project> --adapter res://AgentPlay/GameAdapter.gd`.",
    "   Later updates: `godot-agent-play update-addon <project>` verifies the install manifest and",
    "   replaces addons/agent_play/ atomically.",
    "6. Keep dev tooling out of exported games: exclude addons/agent_play/*, AgentPlay/* and any",
    "   bridge scene in the export preset, and keep .agent-play/ out of version control.",
    "",
  ].join("\n");
}

export function updateAddon(options) {
  try {
    return updateInstalledAddon({
      projectDir: options.projectDir,
      version: options.version || SERVER_VERSION,
      check: Boolean(options.check),
      dryRun: Boolean(options.dryRun),
    });
  } catch (error) {
    if (error instanceof AddonError) {
      throw new CliError(error.message);
    }
    throw error;
  }
}

export function formatUpdateAddonInstructions(result) {
  const before = result.before;
  const lines = [];
  if (result.check) {
    lines.push(`Checked godot-agent-play addon in ${result.projectDir}`);
  } else if (result.dryRun) {
    lines.push(`Dry run for godot-agent-play addon in ${result.projectDir}`);
  } else if (result.updated) {
    lines.push(`Updated godot-agent-play addon in ${result.targetDir}`);
  } else {
    lines.push(
      `godot-agent-play addon ${result.targetVersion} is already up to date in ${result.targetDir}`,
    );
  }
  lines.push("");
  lines.push(
    `Installed version: ${before.installedVersion ?? "unknown"} ` +
      `(${before.valid ? `checksums/layout valid, ${before.fileCount} files` : "validation failed"})`,
  );
  lines.push(`Target version: ${result.targetVersion} (bundled package ${result.version})`);
  if (result.check || result.dryRun || result.updated || !before.upToDate) {
    if (!before.valid && before.issues.length > 0) {
      lines.push("Installed copy issues:");
      for (const issue of before.issues.slice(0, 8)) {
        lines.push(`  - ${issue}`);
      }
      if (before.issues.length > 8) {
        lines.push(`  - +${before.issues.length - 8} more`);
      }
    }
  }
  lines.push("");
  if (result.check) {
    if (result.ok) {
      lines.push("Status: up to date; the installed copy matches the bundled target.");
    } else if (result.action === "update-available") {
      lines.push(
        `Status: update available (${before.installedVersion} -> ${result.targetVersion}); the installed copy was not changed.`,
      );
    } else {
      lines.push("Status: the installed copy needs repair; it was not changed.");
    }
  } else if (result.dryRun) {
    if (result.action === "up-to-date") {
      lines.push("Dry run: no changes needed; the installed copy matches the bundled target.");
    } else if (result.action === "would-update") {
      lines.push(`Dry run: would atomically replace ${result.targetDir} with ${result.targetVersion}.`);
    } else {
      lines.push(`Dry run: would atomically repair ${result.targetDir} with ${result.targetVersion}.`);
    }
  } else if (result.updated) {
    lines.push(
      `Updated atomically to ${result.targetVersion} (previous version: ${result.previousVersion ?? "unknown"}).`,
    );
    lines.push(`Installed copy now validates: ${result.after.fileCount} files, checksums match.`);
  } else {
    lines.push("No changes needed; the installed copy matches the bundled target.");
  }
  if (result.preservedAddons.length > 0) {
    lines.push(`Preserved unrelated addon folder(s): ${result.preservedAddons.join(", ")}.`);
  }
  if (result.nextSteps.length > 0) {
    lines.push("");
    lines.push("Next steps:");
    result.nextSteps.forEach((step, index) => lines.push(`  ${index + 1}. ${step}`));
  }
  lines.push("");
  return lines.join("\n");
}
