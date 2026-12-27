import { cpSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { CLIENT_NAMES, PACKAGE_ROOT, resolveClientName } from "./clients.js";
import { SERVER_NAME, SERVER_VERSION } from "./protocol.js";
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
    "  godot-agent-play config --client <name> [--project <dir>] [--bridge-scene <path>]",
    "  godot-agent-play init-adapter <project> [--name <ClassName>] [--force]",
    "  godot-agent-play install-addon <project> [--force]",
    "  godot-agent-play --help | --version",
    "",
    "Server options:",
    "  --project <dir>        Godot project directory (default: current directory)",
    "  --godot <path>         Godot 4 .NET executable (default: GODOT_BIN/GODOT_PATH/GODOT then godot)",
    "  --bridge-scene <path>  res:// path of the authored bridge scene (or AGENT_PLAY_BRIDGE_SCENE)",
    "  --replays-dir <dir>    Replay directory (or AGENT_PLAY_REPLAYS_DIR; default <project>/.agent-play/replays)",
    "  --godot-arg <arg>      Extra Godot argument placed before the bridge scene (repeatable;",
    "                         also --godot-arg=<arg>, e.g. --godot-arg=--fixed-fps --godot-arg=60)",
    "  --verbose              Log bridge traffic to stderr",
    "",
    "Config options (prints a copy-paste MCP client config to stdout and the target file to stderr):",
    `  --client <name>        ${CLIENT_NAMES.join(", ")}`,
    "  --project <dir>        Godot project directory (default: current directory)",
    "  --bridge-scene <path>  res:// path of the authored bridge scene (or AGENT_PLAY_BRIDGE_SCENE)",
    "  --godot <path>         Add --godot <path> to the generated config",
    "  --replays-dir <dir>    Add --replays-dir <dir> to the generated config",
    "  --godot-arg <arg>      Add an extra Godot argument to the generated config (repeatable)",
    "  --node <path>          Node executable for the generated config (default: current node)",
    "",
    "The bridge scene must have a root node using res://addons/agent_play/Godot/AgentPlayBridge.cs",
    "and a child node implementing IAgentPlayAdapter (see docs/adapting.md and docs/clients.md).",
    "",
  ].join("\n");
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
  if (first === "install-addon") {
    return parseInstallArgs(argv.slice(1), { cwd });
  }
  if (first === "init-adapter") {
    return parseInitAdapterArgs(argv.slice(1), { cwd });
  }
  if (first === "config") {
    return parseConfigArgs(argv.slice(1), { cwd, env, ...options });
  }
  return parseServeArgs(argv, { cwd, env, ...options });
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
        throw new CliError("Option --name requires a C# class name.");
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

function parseConfigArgs(argv, options) {
  const { cwd, env } = options;
  let client = "";
  let projectDir = cwd;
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
  if (!bridgeScene) {
    throw new CliError(
      "--bridge-scene is required (or set AGENT_PLAY_BRIDGE_SCENE) with the res:// path of your bridge scene.",
    );
  }
  return {
    command: "config",
    client: resolvedClient,
    projectDir,
    bridgeScene,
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
    bridgeScene: (env.AGENT_PLAY_BRIDGE_SCENE ?? "").trim(),
    replaysDir: "",
    godotArgs: [],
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
    } else if (arg === "--bridge-scene") {
      result.bridgeScene = nextValue().trim();
    } else if (arg === "--replays-dir") {
      explicitReplaysDir = nextValue();
    } else if (arg === "--verbose") {
      result.verbose = true;
    } else {
      throw new CliError(`Unknown argument: ${arg}`);
    }
  }
  if (!result.bridgeScene) {
    throw new CliError(
      "--bridge-scene is required (or set AGENT_PLAY_BRIDGE_SCENE) with the res:// path of your bridge scene.",
    );
  }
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
  const projectDir = resolve(options.projectDir);
  const projectFile = resolve(projectDir, "project.godot");
  if (!existsSync(projectFile) || !statSync(projectFile).isFile()) {
    throw new CliError(`Not a Godot project (project.godot not found): ${projectDir}`);
  }
  const source = resolve(PACKAGE_ROOT, "addons", "agent_play");
  if (!existsSync(source)) {
    throw new CliError(`Packaged addon not found: ${source}`);
  }
  const target = resolve(projectDir, "addons", "agent_play");
  if (existsSync(target)) {
    if (!options.force) {
      throw new CliError(
        `${target} already exists; rerun with --force to replace it.`,
      );
    }
    rmSync(target, { recursive: true, force: true });
  }
  mkdirSync(dirname(target), { recursive: true });
  cpSync(source, target, { recursive: true });
  return { source, target, projectDir };
}

export function formatInstallInstructions(result) {
  return [
    `Installed godot-agent-play addon into ${result.target}`,
    "",
    "Next steps:",
    "1. Author a bridge scene in the Godot editor: root node with script",
    "   res://addons/agent_play/Godot/AgentPlayBridge.cs and a child node implementing",
    "   IAgentPlayAdapter (see docs/adapting.md). Save it, for example as res://AgentPlay/Bridge.tscn.",
    "2. Build the project: dotnet build",
    "3. Point the MCP server at the scene:",
    `   godot-agent-play --project "${result.projectDir}" --bridge-scene res://AgentPlay/Bridge.tscn`,
    "4. Keep dev tooling out of exported games:",
    "   - Exclude addons/agent_play/*, your bridge scene and its adapter scripts in the export preset.",
    "   - Add to your .csproj:",
    '     <Compile Remove="addons/agent_play/**/*.cs" Condition="\'$(Configuration)\' == \'ExportDebug\' or \'$(Configuration)\' == \'ExportRelease\'" />',
    "   - Keep the MCP server and replay files local (never ship them with the game).",
    "",
  ].join("\n");
}
