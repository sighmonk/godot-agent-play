extends Node

## Deterministic reference adapter for godot-agent-play: a tiny arena exercise where the agent
## moves a player, attacks a stationary enemy and can pause/resume. It owns all game rules and is
## used by the fixture sandbox and the MCP integration tests. The file is self-contained: it does
## not import the addon and can be copied into a game project as a starting point.

const PLAYER_SPEED_PER_TICK := 0.08
const ARENA_HALF_EXTENT := 4.0
const ENEMY_Z := 3.0
const ENEMY_MAX_HEALTH := 30
const ATTACK_DAMAGE := 10
const ATTACK_COOLDOWN_TICKS := 10
const ATTACK_RANGE := 1.2
const DEFAULT_STOP_DISTANCE := 0.5
const MAX_STOP_DISTANCE := 10.0
const LENGTH_EPSILON := 0.000002
const STATE_RUNNING := "Running"
const STATE_PAUSED := "Paused"
const STATE_DRAFT := "Draft"
const OBSERVATION_SCHEMA_VERSION := 2
const DRAFT_CHOICE_IDS := ["power", "rapid"]
const DRAFT_CHOICES_JSON := "[{\"id\":\"power\",\"label\":\"Power\"},{\"id\":\"rapid\",\"label\":\"Rapid\"}]"
const DEFAULT_DRAFT_CHOICE := 0
const ENEMY_OFFSETS := [-0.75, 0.75, -0.5, 0.5, -0.25, 0.25, 0.0]
const DEFAULT_ACTION_JSON := "{\"moveX\":0,\"moveZ\":0,\"attack\":false,\"pause\":false}"

const ACTION_SCHEMA := """{
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "moveX": { "type": "number", "minimum": -1, "maximum": 1, "description": "Horizontal movement input; combined with moveZ the length is at most 1." },
    "moveZ": { "type": "number", "minimum": -1, "maximum": 1, "description": "Depth movement input; combined with moveX the length is at most 1." },
    "attack": { "type": "boolean", "description": "Hold to attack when an enemy is in range." },
    "pause": { "type": "boolean", "description": "Toggle pause on the rising edge." },
    "choice": {
      "description": "Selects a pending draft option by zero-based index or id when the observation has a non-empty choices array.",
      "oneOf": [
        { "type": "integer", "minimum": 0, "maximum": 1 },
        { "type": "string", "enum": ["power", "rapid"] }
      ]
    }
  }
}"""

const OBSERVATION_SCHEMA := """{
  "type": "object",
  "required": ["schemaVersion", "tick", "seed", "state", "timeSeconds", "player", "enemy", "kills"],
  "properties": {
    "schemaVersion": { "type": "integer", "const": 2 },
    "tick": { "type": "integer" },
    "seed": { "type": "integer" },
    "state": { "type": "string", "enum": ["Running", "Paused", "Draft"] },
    "timeSeconds": { "type": "number" },
    "player": {
      "type": "object",
      "required": ["x", "z"],
      "properties": { "x": { "type": "number" }, "z": { "type": "number" } }
    },
    "enemy": {
      "type": "object",
      "required": ["x", "z", "health"],
      "properties": {
        "x": { "type": "number" },
        "z": { "type": "number" },
        "health": { "type": "integer" }
      }
    },
    "kills": { "type": "integer" },
    "choices": {
      "type": "array",
      "description": "Pending draft options; present while state is Draft.",
      "items": {
        "type": "object",
        "required": ["id"],
        "properties": {
          "id": { "oneOf": [{ "type": "string", "minLength": 1 }, { "type": "integer", "minimum": 0 }] },
          "label": { "type": "string" },
          "description": { "type": "string" }
        }
      }
    }
  }
}"""

const CHASE_OPTIONS_SCHEMA := """{
  "type": "object",
  "additionalProperties": false,
  "properties": {
    "stopDistance": { "type": "number", "minimum": 0, "maximum": 10, "description": "Distance from the enemy at which movement stops (default 0.5)." },
    "draftChoice": {
      "description": "Draft option selected when a draft is pending, by zero-based index or id (default 0).",
      "oneOf": [
        { "type": "integer", "minimum": 0, "maximum": 1 },
        { "type": "string", "enum": ["power", "rapid"] }
      ]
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
var _enemy_x := 0.0
var _enemy_health := ENEMY_MAX_HEALTH
var _kills := 0
var _attack_cooldown := 0
var _draft_pending := false
var _draft_done := false
var _move_x := 0.0
var _move_z := 0.0
var _attack_requested := false
var _previous_pause := false
var _parser := JSON.new()
var _has_normalized_cache := false
var _last_normalized_input := ""
var _last_normalized_ok := false
var _last_normalized_value := ""
var _last_normalized_error := ""
var _has_applied_cache := false
var _last_applied_input := ""
var _cached_move_x := 0.0
var _cached_move_z := 0.0
var _cached_attack := false
var _cached_pause := false
var _cached_choice = null

func _ready() -> void:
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
	_enemy_x = _enemy_offset(run_seed, 0)
	_enemy_health = ENEMY_MAX_HEALTH
	_kills = 0
	_attack_cooldown = 0
	_draft_pending = false
	_draft_done = false
	release_inputs()

func stop_run() -> void:
	_run_active = false
	_run_running = false
	_draft_pending = false
	_draft_done = false
	release_inputs()

func release_inputs() -> void:
	_move_x = 0.0
	_move_z = 0.0
	_attack_requested = false
	_previous_pause = false

func normalize_action(action_json: String) -> Dictionary:
	if _has_normalized_cache and action_json == _last_normalized_input:
		if _last_normalized_ok:
			return {"ok": true, "value": _last_normalized_value}
		return {"ok": false, "error": _last_normalized_error}
	var result := _normalize_action_uncached(action_json)
	_has_normalized_cache = true
	_last_normalized_input = action_json
	if bool(result.get("ok", false)):
		_last_normalized_ok = true
		_last_normalized_value = str(result.get("value", ""))
		_last_normalized_error = ""
	else:
		_last_normalized_ok = false
		_last_normalized_value = ""
		_last_normalized_error = str(result.get("error", ""))
	return result

func _normalize_action_uncached(action_json: String) -> Dictionary:
	if action_json.strip_edges() == "":
		return {"ok": false, "error": "Action must be a JSON object."}
	if _parser.parse(action_json) != OK:
		return {"ok": false, "error": "Action is not valid JSON: " + _parser.get_error_message()}
	var root = _parser.data
	if typeof(root) != TYPE_DICTIONARY:
		return {"ok": false, "error": "Action must be a JSON object."}
	var move_x := 0.0
	var move_z := 0.0
	var attack := false
	var pause := false
	var has_choice := false
	var choice_id := ""
	for key in root:
		var property_name := str(key)
		var value = root[key]
		match property_name:
			"moveX":
				if typeof(value) != TYPE_FLOAT and typeof(value) != TYPE_INT:
					return {"ok": false, "error": "Action field 'moveX' must be a finite number."}
				move_x = float(value)
				if not is_finite(move_x):
					return {"ok": false, "error": "Action field 'moveX' must be a finite number."}
				if move_x < -1.0 or move_x > 1.0:
					return {"ok": false, "error": "Action field 'moveX' must be between -1 and 1."}
			"moveZ":
				if typeof(value) != TYPE_FLOAT and typeof(value) != TYPE_INT:
					return {"ok": false, "error": "Action field 'moveZ' must be a finite number."}
				move_z = float(value)
				if not is_finite(move_z):
					return {"ok": false, "error": "Action field 'moveZ' must be a finite number."}
				if move_z < -1.0 or move_z > 1.0:
					return {"ok": false, "error": "Action field 'moveZ' must be between -1 and 1."}
			"attack":
				if typeof(value) != TYPE_BOOL:
					return {"ok": false, "error": "Action field 'attack' must be a boolean."}
				attack = bool(value)
			"pause":
				if typeof(value) != TYPE_BOOL:
					return {"ok": false, "error": "Action field 'pause' must be a boolean."}
				pause = bool(value)
			"choice":
				var resolved := _resolve_draft_choice(value)
				if resolved == "":
					return {
						"ok": false,
						"error": "Action field 'choice' must be an option index (0-%d) or option id." % (DRAFT_CHOICE_IDS.size() - 1),
					}
				has_choice = true
				choice_id = resolved
			_:
				return {"ok": false, "error": "Unknown action field '%s'." % property_name}
	var length_squared := (move_x * move_x) + (move_z * move_z)
	# Six-decimal quantization can lift a normalized vector slightly past unit length; ignore that
	# rounding noise so re-normalizing an already normalized action is a no-op.
	if length_squared > 1.0 + LENGTH_EPSILON:
		var scale := 1.0 / sqrt(length_squared)
		move_x *= scale
		move_z *= scale
	return {
		"ok": true,
		"value": format_action(move_x, move_z, attack, pause, choice_id if has_choice else null),
	}

func apply_action(normalized_action_json: String) -> void:
	if not _run_active or normalized_action_json.strip_edges() == "":
		return
	if not _has_applied_cache or normalized_action_json != _last_applied_input:
		var root = JSON.parse_string(normalized_action_json)
		if typeof(root) != TYPE_DICTIONARY:
			return
		_cached_move_x = float(root.get("moveX", 0.0))
		_cached_move_z = float(root.get("moveZ", 0.0))
		_cached_attack = bool(root.get("attack", false))
		_cached_pause = bool(root.get("pause", false))
		_cached_choice = root.get("choice", null)
		_last_applied_input = normalized_action_json
		_has_applied_cache = true
	if _draft_pending:
		if _cached_choice == null:
			return
		var picked := _resolve_draft_choice(_cached_choice)
		if picked == "":
			return
		_draft_pending = false
		_draft_done = true
		_run_running = true
	_move_x = _cached_move_x
	_move_z = _cached_move_z
	_attack_requested = _cached_attack
	if _cached_pause and not _previous_pause:
		_run_running = not _run_running
	_previous_pause = _cached_pause

func observe(tick: int) -> Dictionary:
	var ticks_per_second: int = max(1, Engine.physics_ticks_per_second)
	var time_seconds := _normalize_number(float(_simulation_ticks) / float(ticks_per_second))
	var player_x := _normalize_number(_player_x)
	var player_z := _normalize_number(_player_z)
	var enemy_x := _normalize_number(_enemy_x)
	var enemy_z := _normalize_number(ENEMY_Z)
	var dx := _enemy_x - _player_x
	var dz := ENEMY_Z - _player_z
	var distance := _normalize_number(sqrt((dx * dx) + (dz * dz)))
	var state := _state_name()
	var choices_json := ",\"choices\":" + DRAFT_CHOICES_JSON if _draft_pending else ""
	var json_text := (
		"{\"schemaVersion\":" + str(OBSERVATION_SCHEMA_VERSION)
		+ ",\"tick\":" + str(int(tick))
		+ ",\"seed\":" + str(_seed)
		+ ",\"state\":\"" + state + "\""
		+ ",\"timeSeconds\":" + _format_number(time_seconds)
		+ ",\"player\":{\"x\":" + _format_number(player_x) + ",\"z\":" + _format_number(player_z) + "}"
		+ ",\"enemy\":{\"x\":" + _format_number(enemy_x)
		+ ",\"z\":" + _format_number(enemy_z)
		+ ",\"health\":" + str(_enemy_health) + "}"
		+ ",\"kills\":" + str(_kills)
		+ choices_json
		+ "}"
	)
	return {
		"json": json_text,
		"numbers": {
			"tick": float(tick),
			"time": time_seconds,
			"kills": float(_kills),
			"enemyHealth": float(_enemy_health),
			"distance": distance,
		},
		"texts": {"state": state},
		"view": {
			"playerX": player_x,
			"playerZ": player_z,
			"enemyX": enemy_x,
			"enemyZ": enemy_z,
		},
	}

func create_policy(policy_name: String, options_json) -> Dictionary:
	if policy_name.to_lower() == "chase_attack":
		var options := _parse_chase_options(options_json)
		if not bool(options["ok"]):
			return options
		var values: Dictionary = options["value"]
		return {
			"ok": true,
			"value": ChaseAttackPolicy.new(
				float(values["stopDistance"]),
				values["draftChoice"],
				self
			),
		}
	if policy_name.to_lower() == "idle":
		var validation_error := _validate_idle_options(options_json)
		if validation_error != "":
			return {"ok": false, "error": validation_error}
		return {"ok": true, "value": IdlePolicy.new(DEFAULT_ACTION_JSON)}
	return {
		"ok": false,
		"error": "Unknown policy '%s'. Available policies: chase_attack, idle." % policy_name,
	}

func _state_name() -> String:
	if _draft_pending:
		return STATE_DRAFT
	return STATE_RUNNING if _run_running else STATE_PAUSED

func _physics_process(_delta: float) -> void:
	if not _run_active or not _run_running:
		return
	_simulation_ticks += 1
	if _attack_cooldown > 0:
		_attack_cooldown -= 1
	var length_squared := (_move_x * _move_x) + (_move_z * _move_z)
	if length_squared > 0.0:
		_player_x = clampf(_player_x + (_move_x * PLAYER_SPEED_PER_TICK), -ARENA_HALF_EXTENT, ARENA_HALF_EXTENT)
		_player_z = clampf(_player_z + (_move_z * PLAYER_SPEED_PER_TICK), -ARENA_HALF_EXTENT, ARENA_HALF_EXTENT)
	if _attack_requested and _attack_cooldown == 0:
		var dx := _enemy_x - _player_x
		var dz := ENEMY_Z - _player_z
		var distance := sqrt((dx * dx) + (dz * dz))
		if distance <= ATTACK_RANGE:
			_enemy_health -= ATTACK_DAMAGE
			_attack_cooldown = ATTACK_COOLDOWN_TICKS
			if _enemy_health <= 0:
				_kills += 1
				_enemy_health = ENEMY_MAX_HEALTH
				_enemy_x = _enemy_offset(_seed, _kills)
				if not _draft_done:
					_draft_pending = true
					_run_running = false

static func format_action(move_x: float, move_z: float, attack: bool, pause: bool, choice = null) -> String:
	var text := (
		"{\"moveX\":" + _format_number(_normalize_number(move_x))
		+ ",\"moveZ\":" + _format_number(_normalize_number(move_z))
		+ ",\"attack\":" + ("true" if attack else "false")
		+ ",\"pause\":" + ("true" if pause else "false")
	)
	if choice != null:
		var choice_id := _resolve_draft_choice(choice)
		if choice_id != "":
			text += ",\"choice\":\"" + choice_id + "\""
	return text + "}"

static func _resolve_draft_choice(value) -> String:
	if typeof(value) == TYPE_STRING:
		var text := str(value)
		if DRAFT_CHOICE_IDS.has(text):
			return text
		return ""
	if typeof(value) == TYPE_FLOAT or typeof(value) == TYPE_INT:
		var number := float(value)
		if not is_finite(number) or number != floor(number):
			return ""
		var index := int(number)
		if index < 0 or index >= DRAFT_CHOICE_IDS.size():
			return ""
		return str(DRAFT_CHOICE_IDS[index])
	return ""

static func _build_manifest() -> Dictionary:
	return {
		"protocolVersion": 1,
		"name": "fixture",
		"description": "Deterministic reference arena: move a player, attack a stationary enemy, toggle pause and pick a level-up draft.",
		"observationSchemaVersion": OBSERVATION_SCHEMA_VERSION,
		"defaultPolicy": "chase_attack",
		"actionSchema": JSON.parse_string(ACTION_SCHEMA),
		"observationSchema": JSON.parse_string(OBSERVATION_SCHEMA),
		"metrics": [
			{"name": "state", "kind": "text", "description": "Run state: Running, Paused or Draft."},
			{"name": "tick", "kind": "number", "description": "Harness tick of the observation."},
			{"name": "time", "kind": "number", "description": "Simulated seconds elapsed while running."},
			{"name": "kills", "kind": "number", "description": "Enemies defeated this run."},
			{"name": "enemyHealth", "kind": "number", "description": "Health of the current enemy."},
			{"name": "distance", "kind": "number", "description": "Distance from the player to the enemy."},
		],
		"policies": [
			{
				"name": "chase_attack",
				"description": "Move toward the enemy until stopDistance, hold attack and answer pending drafts with draftChoice.",
				"optionsSchema": JSON.parse_string(CHASE_OPTIONS_SCHEMA),
			},
			{"name": "idle", "description": "Stand still and never attack."},
		],
		"scenarios": [
			{
				"id": "idle-2s",
				"description": "Stand still for two simulated seconds.",
				"seed": 24301,
				"policy": "idle",
				"condition": "time >= 2 or state != \"Running\"",
				"timeoutMs": 5000,
			},
			{
				"id": "first-kill",
				"description": "Chase and defeat the first enemy with the default policy.",
				"seed": 24301,
				"policy": "chase_attack",
				"condition": "kills >= 1 or state != \"Running\"",
				"timeoutMs": 5000,
				"options": {"stopDistance": 0.5},
			},
			{
				"id": "first-draft",
				"description": "Defeat the first enemy, answer the level-up draft and continue to the next kill.",
				"seed": 24301,
				"policy": "chase_attack",
				"condition": "kills >= 2",
				"maxTicks": 600,
				"options": {"stopDistance": 0.5, "draftChoice": "rapid"},
			},
		],
	}

static func _enemy_offset(seed_value: int, index: int) -> float:
	var slot := (seed_value + index) % ENEMY_OFFSETS.size()
	return float(ENEMY_OFFSETS[slot])

static func _parse_chase_options(options_json) -> Dictionary:
	var stop_distance := DEFAULT_STOP_DISTANCE
	var draft_choice = DEFAULT_DRAFT_CHOICE
	if options_json == null or str(options_json).strip_edges() == "":
		return {"ok": true, "value": {"stopDistance": stop_distance, "draftChoice": draft_choice}}
	var parser := JSON.new()
	if parser.parse(str(options_json)) != OK:
		return {"ok": false, "error": "Policy options are not valid JSON: " + parser.get_error_message()}
	var root = parser.data
	if typeof(root) != TYPE_DICTIONARY:
		return {"ok": false, "error": "Policy options must be a JSON object."}
	for key in root.keys():
		var property_name := str(key)
		var value = root[key]
		if property_name == "stopDistance":
			if typeof(value) != TYPE_FLOAT and typeof(value) != TYPE_INT:
				return {
					"ok": false,
					"error": "'stopDistance' must be a number between 0 and %s." % _format_number(MAX_STOP_DISTANCE),
				}
			var number := float(value)
			if not is_finite(number) or number < 0.0 or number > MAX_STOP_DISTANCE:
				return {
					"ok": false,
					"error": "'stopDistance' must be a number between 0 and %s." % _format_number(MAX_STOP_DISTANCE),
				}
			stop_distance = number
		elif property_name == "draftChoice":
			var resolved := _resolve_draft_choice(value)
			if resolved == "":
				return {
					"ok": false,
					"error": "'draftChoice' must be an option index (0-%d) or option id." % (DRAFT_CHOICE_IDS.size() - 1),
				}
			draft_choice = resolved
		else:
			return {"ok": false, "error": "Unknown chase_attack option '%s'." % property_name}
	return {"ok": true, "value": {"stopDistance": stop_distance, "draftChoice": draft_choice}}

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
	if abs(value) < 1000000000.0:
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

class ChaseAttackPolicy extends RefCounted:
	var _stop_distance: float
	var _draft_choice
	var _adapter

	func _init(stop_distance: float, draft_choice, adapter) -> void:
		_stop_distance = stop_distance
		_draft_choice = draft_choice
		_adapter = adapter

	func decide(observation) -> String:
		var choices = observation.get("choices", null)
		if typeof(choices) == TYPE_ARRAY and choices.size() > 0:
			return _adapter.format_action(0.0, 0.0, false, false, _draft_choice)
		var dx := 0.0
		var dz := 0.0
		var view = observation.get("view", null)
		if typeof(view) == TYPE_DICTIONARY:
			dx = float(view["enemyX"]) - float(view["playerX"])
			dz = float(view["enemyZ"]) - float(view["playerZ"])
		else:
			var root = JSON.parse_string(str(observation["json"]))
			var player: Dictionary = root["player"]
			var enemy: Dictionary = root["enemy"]
			dx = float(enemy["x"]) - float(player["x"])
			dz = float(enemy["z"]) - float(player["z"])
		var distance := sqrt((dx * dx) + (dz * dz))
		var move_x := 0.0
		var move_z := 0.0
		if distance > _stop_distance and distance > 0.000001:
			move_x = dx / distance
			move_z = dz / distance
		return _adapter.format_action(move_x, move_z, true, false)
