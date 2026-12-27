import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const DEFAULT_ADAPTER_NAME = "GameAdapter";
export const DEFAULT_ADAPTER_DIR = "AgentPlay";

const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const GDSCRIPT_KEYWORDS = new Set([
  "and",
  "as",
  "assert",
  "await",
  "break",
  "breakpoint",
  "class",
  "class_name",
  "const",
  "continue",
  "elif",
  "else",
  "enum",
  "extends",
  "false",
  "for",
  "func",
  "if",
  "in",
  "is",
  "match",
  "namespace",
  "not",
  "null",
  "or",
  "pass",
  "preload",
  "return",
  "self",
  "signal",
  "static",
  "super",
  "trait",
  "true",
  "var",
  "void",
  "when",
  "while",
  "yield",
]);

export class ScaffoldError extends Error {}

export function validateAdapterName(name) {
  if (typeof name !== "string" || !IDENTIFIER_PATTERN.test(name)) {
    throw new ScaffoldError(
      `Invalid adapter name '${name}'. Use a GDScript identifier such as GameAdapter.`,
    );
  }
  if (GDSCRIPT_KEYWORDS.has(name)) {
    throw new ScaffoldError(`Invalid adapter name '${name}': it is a GDScript keyword.`);
  }
  return name;
}

export function renderAdapterSource(className) {
  return `extends Node

## Game-owned adapter scaffold for godot-agent-play (${className}). It owns every game rule:
## starting and stopping a seeded run, normalizing actions, applying one action per fixed physics
## tick, capturing canonical observations with manifest metrics, and resolving policies. The
## harness, bridge and MCP server stay generic. The script is self-contained (no addon imports) so
## it works with the default no-addon runtime and with the optional addon runtime.
##
## Contract methods: get_manifest, is_run_active, is_run_running, start_run, stop_run,
## release_inputs, normalize_action, apply_action, observe, create_policy.

const PLAYER_SPEED_PER_TICK := 0.08
const ARENA_HALF_EXTENT := 4.0
const LENGTH_EPSILON := 0.000002
const STATE_RUNNING := "Running"
const STATE_PAUSED := "Paused"
const DEFAULT_ACTION_JSON := "{\\"moveX\\":0,\\"moveZ\\":0,\\"pause\\":false}"

const ACTION_SCHEMA := """{
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "moveX": { "type": "number", "minimum": -1, "maximum": 1, "description": "Horizontal movement input." },
    "moveZ": { "type": "number", "minimum": -1, "maximum": 1, "description": "Depth movement input." },
    "pause": { "type": "boolean", "description": "Toggle pause on the rising edge." }
  }
}"""

const OBSERVATION_SCHEMA := """{
  "type": "object",
  "required": ["schemaVersion", "tick", "seed", "state", "timeSeconds", "player"],
  "properties": {
    "schemaVersion": { "type": "integer", "const": 1 },
    "tick": { "type": "integer" },
    "seed": { "type": "integer" },
    "state": { "type": "string", "enum": ["Running", "Paused"] },
    "timeSeconds": { "type": "number" },
    "player": {
      "type": "object",
      "required": ["x", "z"],
      "properties": { "x": { "type": "number" }, "z": { "type": "number" } }
    }
  }
}"""

var _manifest = null
var _seed := 0
var _run_active := false
var _run_running := false
var _simulation_ticks := 0
var _player_x := 0.0
var _player_z := 0.0
var _move_x := 0.0
var _move_z := 0.0
var _previous_pause := false

func _ready() -> void:
    # Pausable keeps the simulation frozen while the harness waits between calls.
    process_mode = Node.PROCESS_MODE_PAUSABLE

func get_manifest() -> Dictionary:
    if _manifest == null:
        _manifest = _build_manifest()
    return _manifest

func is_run_active() -> bool:
    return _run_active

func is_run_running() -> bool:
    return _run_active and _run_running

func start_run(run_seed: int) -> void:
    _seed = run_seed
    _run_active = true
    _run_running = true
    _simulation_ticks = 0
    _player_x = 0.0
    _player_z = 0.0
    release_inputs()
    # TODO: reset all gameplay state deterministically for seed (entities, RNG, timers, score).

func stop_run() -> void:
    _run_active = false
    _run_running = false
    release_inputs()
    # TODO: free or reset any nodes created by start_run.

func release_inputs() -> void:
    _move_x = 0.0
    _move_z = 0.0
    _previous_pause = false
    # TODO: clear edge-triggered inputs; this method must be idempotent.

func normalize_action(action_json: String) -> Dictionary:
    if action_json.strip_edges() == "":
        return {"ok": false, "error": "Action must be a JSON object."}
    var parser := JSON.new()
    if parser.parse(action_json) != OK:
        return {"ok": false, "error": "Action is not valid JSON: " + parser.get_error_message()}
    var root = parser.data
    if typeof(root) != TYPE_DICTIONARY:
        return {"ok": false, "error": "Action must be a JSON object."}
    var move_x := 0.0
    var move_z := 0.0
    var pause := false
    for key in root.keys():
        var property_name := str(key)
        match property_name:
            "moveX":
                var move_x_result := _read_bounded_number(root[key], "moveX")
                if not bool(move_x_result["ok"]):
                    return move_x_result
                move_x = float(move_x_result["value"])
            "moveZ":
                var move_z_result := _read_bounded_number(root[key], "moveZ")
                if not bool(move_z_result["ok"]):
                    return move_z_result
                move_z = float(move_z_result["value"])
            "pause":
                var pause_result := _read_boolean(root[key], "pause")
                if not bool(pause_result["ok"]):
                    return pause_result
                pause = bool(pause_result["value"])
            _:
                # TODO: validate every action field declared in ACTION_SCHEMA.
                return {"ok": false, "error": "Unknown action field '%s'." % property_name}
    var length_squared := (move_x * move_x) + (move_z * move_z)
    # Six-decimal quantization can lift a normalized vector slightly past unit length; ignore that
    # rounding noise so re-normalizing an already normalized action is a no-op.
    if length_squared > 1.0 + LENGTH_EPSILON:
        var scale := 1.0 / sqrt(length_squared)
        move_x *= scale
        move_z *= scale
    return {"ok": true, "value": _format_action(move_x, move_z, pause)}

func apply_action(normalized_action_json: String) -> void:
    if not _run_active or normalized_action_json.strip_edges() == "":
        return
    var root = JSON.parse_string(normalized_action_json)
    if typeof(root) != TYPE_DICTIONARY:
        return
    _move_x = float(root.get("moveX", 0.0))
    _move_z = float(root.get("moveZ", 0.0))
    var pause := bool(root.get("pause", false))
    if pause and not _previous_pause:
        _run_running = not _run_running
    _previous_pause = pause
    # TODO: map the normalized action onto game inputs. Do not advance simulation state here.

func observe(tick: int) -> Dictionary:
    var ticks_per_second: int = max(1, Engine.physics_ticks_per_second)
    var time_seconds := _normalize_number(float(_simulation_ticks) / float(ticks_per_second))
    var player_x := _normalize_number(_player_x)
    var player_z := _normalize_number(_player_z)
    var state := STATE_RUNNING if _run_running else STATE_PAUSED
    var json_text := (
        "{\\"schemaVersion\\":1"
        + ",\\"tick\\":" + str(int(tick))
        + ",\\"seed\\":" + str(_seed)
        + ",\\"state\\":\\"" + state + "\\""
        + ",\\"timeSeconds\\":" + _format_number(time_seconds)
        + ",\\"player\\":{\\"x\\":" + _format_number(player_x)
        + ",\\"z\\":" + _format_number(player_z) + "}}"
    )
    return {
        "json": json_text,
        "numbers": {
            "tick": float(tick),
            "time": time_seconds,
            "playerX": player_x,
            "playerZ": player_z,
        },
        "texts": {"state": state},
    }

func create_policy(policy_name: String, options_json) -> Dictionary:
    if policy_name.to_lower() == "idle":
        var validation_error := _validate_idle_options(options_json)
        if validation_error != "":
            return {"ok": false, "error": validation_error}
        return {"ok": true, "value": IdlePolicy.new(DEFAULT_ACTION_JSON)}
    return {"ok": false, "error": "Unknown policy '%s'. Available policies: idle." % policy_name}

func _physics_process(_delta: float) -> void:
    if not _run_active or not _run_running:
        return
    _simulation_ticks += 1
    var length_squared := (_move_x * _move_x) + (_move_z * _move_z)
    if length_squared > 0.0:
        _player_x = clampf(_player_x + (_move_x * PLAYER_SPEED_PER_TICK), -ARENA_HALF_EXTENT, ARENA_HALF_EXTENT)
        _player_z = clampf(_player_z + (_move_z * PLAYER_SPEED_PER_TICK), -ARENA_HALF_EXTENT, ARENA_HALF_EXTENT)
    # TODO: advance deterministic gameplay for this fixed physics tick.

static func _build_manifest() -> Dictionary:
    return {
        "protocolVersion": 1,
        "name": "my_game",  # TODO: rename to your game id.
        "description": "GDScript ${className} adapter scaffold generated by godot-agent-play init-adapter.",
        "observationSchemaVersion": 1,
        "defaultPolicy": "idle",
        "actionSchema": JSON.parse_string(ACTION_SCHEMA),
        "observationSchema": JSON.parse_string(OBSERVATION_SCHEMA),
        "metrics": [
            {"name": "state", "kind": "text", "description": "Run state: Running or Paused."},
            {"name": "tick", "kind": "number", "description": "Harness tick of the observation."},
            {"name": "time", "kind": "number", "description": "Simulated seconds elapsed while running."},
            {"name": "playerX", "kind": "number", "description": "Player position on X."},
            {"name": "playerZ", "kind": "number", "description": "Player position on Z."},
        ],
        "policies": [
            {"name": "idle", "description": "Stand still and never pause."},
        ],
        "scenarios": [
            {
                "id": "idle-2s",
                "description": "Stand still for two simulated seconds.",
                "seed": 1,
                "policy": "idle",
                "condition": "time >= 2 or state != \\"Running\\"",
                "timeoutMs": 5000,
            },
        ],
    }

static func _validate_idle_options(options_json) -> String:
    if options_json == null or str(options_json).strip_edges() == "":
        return ""
    var parser := JSON.new()
    if parser.parse(str(options_json)) != OK:
        return "Policy options are not valid JSON: " + parser.get_error_message()
    var root = parser.data
    if typeof(root) != TYPE_DICTIONARY:
        return "Policy options must be a JSON object."
    for key in root.keys():
        return "Unknown idle option '%s'." % str(key)
    return ""

static func _read_bounded_number(value, field_name: String) -> Dictionary:
    if typeof(value) != TYPE_FLOAT and typeof(value) != TYPE_INT:
        return {"ok": false, "error": "Action field '%s' must be a finite number." % field_name}
    var number := float(value)
    if not is_finite(number):
        return {"ok": false, "error": "Action field '%s' must be a finite number." % field_name}
    if number < -1.0 or number > 1.0:
        return {"ok": false, "error": "Action field '%s' must be between -1 and 1." % field_name}
    return {"ok": true, "value": number}

static func _read_boolean(value, field_name: String) -> Dictionary:
    if typeof(value) != TYPE_BOOL:
        return {"ok": false, "error": "Action field '%s' must be a boolean." % field_name}
    return {"ok": true, "value": bool(value)}

static func _format_action(move_x: float, move_z: float, pause: bool) -> String:
    return (
        "{\\"moveX\\":" + _format_number(_normalize_number(move_x))
        + ",\\"moveZ\\":" + _format_number(_normalize_number(move_z))
        + ",\\"pause\\":" + ("true" if pause else "false")
        + "}"
    )

static func _normalize_number(value: float) -> float:
    var rounded := _round_half_even(value * 1000000.0) / 1000000.0
    return 0.0 if rounded == 0.0 else rounded

static func _round_half_even(value: float) -> float:
    var lower: float = floor(value)
    var difference := value - lower
    if difference > 0.5:
        return lower + 1.0
    if difference < 0.5:
        return lower
    return lower if fmod(lower, 2.0) == 0.0 else lower + 1.0

static func _format_number(value: float) -> String:
    if not is_finite(value):
        return "0"
    if value == 0.0:
        return "0"
    if value == floorf(value) and absf(value) <= 9007199254740992.0:
        return str(int(value))
    if absf(value) < 1000000000.0:
        var scaled := int(_round_half_even(value * 1000000.0))
        if scaled == 0:
            return "0"
        var negative := scaled < 0
        var magnitude := -scaled if negative else scaled
        var whole := magnitude / 1000000
        var fraction := magnitude % 1000000
        var sign_text := "-" if negative else ""
        if fraction == 0:
            return sign_text + str(whole)
        return sign_text + str(whole) + "." + str(fraction).pad_zeros(6).rstrip("0")
    return String.num(value, 14)

class IdlePolicy extends RefCounted:
    var _action_json: String

    func _init(action_json: String) -> void:
        _action_json = action_json

    func decide(_observation) -> String:
        return _action_json
`;
}

export function renderReadme(className) {
  const fence = "```";
  return `# ${className} scaffold

Generated by \`godot-agent-play init-adapter\`. The generated adapter is a self-contained GDScript
script that owns all game rules; the harness, bridge, condition parser and MCP server stay generic.

| File | Purpose |
| --- | --- |
| \`${className}.gd\` | \`Node\` adapter: lifecycle, action normalization, observation builder, policy factory and TODO gameplay hooks |
| \`README.md\` | This setup checklist |

The manifest (name, schemas, metrics, policies and scenarios) lives in \`_build_manifest()\` inside
the adapter script.

## 1. Run it (default: no addon runtime)

The default mode launches the bundled GDScript runtime from the \`godot-agent-play\` package with
\`--script\`, so nothing has to be copied into the project and \`git\` never tracks addon files:

${fence}powershell
godot-agent-play --project "C:\\path\\to\\project" --adapter res://AgentPlay/${className}.gd
${fence}

This works with standard Godot 4.3 or newer on Windows, Linux and macOS. No editor scene is
required.

## 2. Optional: addon runtime or editor-authored bridge scene

If you prefer the runtime inside the project, install the addon and pin it with \`--runtime\`:

${fence}powershell
godot-agent-play install-addon .
godot-agent-play --project . --adapter res://AgentPlay/${className}.gd \\
  --runtime res://addons/agent_play/agent_play_bridge_main.gd
${fence}

Or author a bridge scene in the Godot editor (scene files belong to the editor; do not create or
edit \`.tscn\` by hand):

1. Open the project in Godot 4.3+ (standard or .NET).
2. Create a new scene (**Scene -> New Scene**), choose **Other Node -> Node** as the root, rename
   it \`Bridge\` and attach \`res://addons/agent_play/agent_play_bridge.gd\`.
3. Add a child node (**Add Child Node -> Node**), rename it \`Adapter\` and attach
   \`res://AgentPlay/${className}.gd\`.
4. Save the scene as \`res://AgentPlay/Bridge.tscn\`.
5. Start the server with \`--bridge-scene res://AgentPlay/Bridge.tscn\` instead of \`--adapter\`.

## 3. Verify the handshake and a replay

Start the MCP server (Node 22+) and generate a client config with
\`godot-agent-play config --client <name> --project . --adapter res://AgentPlay/${className}.gd\`
(see \`docs/clients.md\` in the repository). Call \`list_scenarios\`, \`reset\` (seed \`1\`),
\`run_until\` with the \`idle-2s\` scenario, \`save_replay\` and \`load_replay\`. Require
\`matches: true\` and \`firstDifference: null\`.

You can also run the scenario headlessly without an MCP client:

${fence}powershell
godot --headless --path . --script <godot-agent-play>/addons/agent_play/agent_play_runner_main.gd -- --adapter=res://AgentPlay/${className}.gd --scenario=idle-2s
${fence}

It must print \`OBS ...\` lines, then \`DONE seed=1 ticks=... policy=idle reached=true\` (for example
120 ticks at the default 60 physics ticks per second) and exit 0.
With the addon installed, replace the \`--script\` path with
\`res://addons/agent_play/agent_play_runner_main.gd\`.

Once a replay is saved, stress-check it repeatedly from the CLI (fast mode and real-time pacing):

${fence}powershell
godot-agent-play verify-replay <name> --project . --adapter res://AgentPlay/${className}.gd --repeat 10
godot-agent-play verify-replay <name> --project . --adapter res://AgentPlay/${className}.gd --realtime
${fence}

The determinism audit must report no warnings; start the server with \`--strict-audit\` (or
\`AGENT_PLAY_STRICT_AUDIT=1\`) to fail startup when warnings are present. See
\`docs/adapting.md\` for the audit warning codes, fixes and deterministic ordering checklist.

## 4. Replace the TODOs

- \`${className}.gd\`: reset gameplay state in \`start_run\`, map inputs in \`apply_action\`, advance
  deterministic gameplay in \`_physics_process\`, write observation fields and metric dictionaries
  in \`observe\`, and add policies in \`create_policy\` (each policy object implements
  \`decide(observation) -> String\` returning action JSON).
- \`_build_manifest()\`: update the name/description, \`ACTION_SCHEMA\`, \`OBSERVATION_SCHEMA\`,
  metrics, policies and scenarios to match the adapter. Every metric declared there must be emitted
  from \`observe\`, and every scenario condition is validated when the bridge starts.
- Keep JSON canonical (fixed key order, rounded numbers) and never use wall-clock time, unseeded
  randomness or frame delta for gameplay rules.
- Do not advance simulation state in \`apply_action\`; gameplay advances during the fixed physics
  tick after the harness applies the action.
- Godot's JSON parser collapses duplicate object keys, so the adapter cannot detect duplicate action
  fields; keep the action schema and normalization consistent.

## 5. Keep the tooling out of exports

- Exclude \`AgentPlay/*\`, \`addons/agent_play/*\` and any bridge scene in the Godot export preset.
- Keep \`.agent-play/\` (replays and local state) out of version control and never load the bridge
  or adapter from shipped scenes.
`;
}

export function initAdapter(options) {
  const projectDir = resolve(options.projectDir);
  const projectFile = resolve(projectDir, "project.godot");
  if (!existsSync(projectFile) || !statSync(projectFile).isFile()) {
    throw new ScaffoldError(`Not a Godot project (project.godot not found): ${projectDir}`);
  }
  const className = validateAdapterName(options.name ?? DEFAULT_ADAPTER_NAME);
  const targetDir = resolve(projectDir, DEFAULT_ADAPTER_DIR);
  if (existsSync(targetDir) && !statSync(targetDir).isDirectory()) {
    throw new ScaffoldError(`Cannot create adapter directory; a file exists at ${targetDir}`);
  }

  const files = [
    { name: `${className}.gd`, content: renderAdapterSource(className) },
    { name: "README.md", content: renderReadme(className) },
  ];
  const conflicts = files
    .filter((file) => existsSync(join(targetDir, file.name)))
    .map((file) => join(targetDir, file.name));
  if (conflicts.length > 0 && !options.force) {
    throw new ScaffoldError(
      `Refusing to overwrite existing files: ${conflicts.join(", ")}. ` +
        "Rerun with --force to replace them.",
    );
  }

  mkdirSync(targetDir, { recursive: true });
  const written = [];
  for (const file of files) {
    const path = join(targetDir, file.name);
    writeFileSync(path, file.content, "utf8");
    written.push(path);
  }

  return {
    projectDir,
    targetDir,
    className,
    adapterPath: `res://${DEFAULT_ADAPTER_DIR}/${className}.gd`,
    readmePath: join(targetDir, "README.md"),
    files: written,
  };
}

export function formatScaffoldInstructions(result) {
  return [
    `Created ${result.className} adapter scaffold in ${result.targetDir}`,
    "",
    "Files:",
    ...result.files.map((file) => `  - ${file}`),
    "",
    "Next steps:",
    "1. Run the MCP server with the default no-addon runtime (nothing else to install):",
    `   godot-agent-play --project "${result.projectDir}" --adapter ${result.adapterPath}`,
    "2. Optional addon runtime: `godot-agent-play install-addon <project>` then add",
    "   `--runtime res://addons/agent_play/agent_play_bridge_main.gd`.",
    `3. Optional editor-authored scene: root Node with res://addons/agent_play/agent_play_bridge.gd,`,
    `   child Node with ${result.adapterPath}, saved as res://AgentPlay/Bridge.tscn, then use --bridge-scene.`,
    `   See ${result.readmePath} for the exact steps and the headless runner command.`,
    "4. Replace the TODO markers, then verify a replay (load_replay must report matches=true).",
    "5. Keep AgentPlay/*, addons/agent_play/* and bridge scenes out of export presets and builds.",
    "",
  ].join("\n");
}
