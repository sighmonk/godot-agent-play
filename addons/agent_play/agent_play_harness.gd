extends Node

## Fixed-tick headless harness: starts seeded runs through an adapter, applies one normalized action
## per physics tick, captures canonical observations and freezes the scene tree while idle so results
## depend only on the seed and per-tick actions.

signal step_completed(observation)

const MAX_SAFE_INTEGER := 9007199254740991

var record_trace := true
var seed_value := 0
var tick := 0
var latest = null
var trace: PackedStringArray = PackedStringArray()
var last_error := ""
var audit_enabled := true
var audit_strict := false
var audit_warnings: Array = []

var _adapter = null
var _queued_actions: PackedStringArray = PackedStringArray()
var _queued_completion: PackedByteArray = PackedByteArray()
var _queued_index := 0
var _tick_in_flight := false
var _pending_completion := false
var _idle_released := false
var _generation := 0
var _tree_pause_captured := false
var _tree_paused_before_start := false
var _audit_seen: Dictionary = {}
var _idle_audit_phase := 0
var _idle_baseline_json := ""

func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS
	set_physics_process(true)
	if _adapter != null:
		_run_static_audit()

func _exit_tree() -> void:
	_generation += 1
	if _adapter != null:
		_adapter.release_inputs()
	_cancel_pending_steps()
	_restore_tree_pause()

func is_running() -> bool:
	return _adapter != null and bool(_adapter.is_run_active())

func configure(adapter) -> String:
	if adapter == null or not (adapter is Node):
		return "AgentPlayHarness requires a Node adapter."
	if is_running():
		return "Stop the agent play harness before configuring another adapter."
	if adapter.get_parent() != self:
		if adapter.get_parent() != null:
			adapter.reparent(self)
		else:
			add_child(adapter)
	if _adapter != adapter:
		audit_warnings.clear()
		_audit_seen.clear()
	_adapter = adapter
	_idle_audit_phase = 0
	_idle_baseline_json = ""
	if is_inside_tree():
		_run_static_audit()
	return ""

func audit_adapter() -> Array:
	_run_static_audit()
	return audit_warnings.duplicate(true)

func format_audit_warnings() -> String:
	var parts := PackedStringArray()
	for warning in audit_warnings:
		parts.append("[%s] %s" % [str(warning["code"]), str(warning["message"])])
	return "; ".join(parts)

func start(run_seed: int) -> String:
	last_error = ""
	if not is_inside_tree():
		return "Add AgentPlayHarness to the scene tree before starting a run."
	if _adapter == null:
		return "Configure AgentPlayHarness with an adapter before starting a run."
	if bool(_adapter.is_run_active()):
		return "Stop the agent play harness before starting another run."
	_run_static_audit()
	if audit_strict and not audit_warnings.is_empty():
		last_error = "Determinism audit failed in strict mode: " + format_audit_warnings()
		return last_error
	_generation += 1
	_tree_paused_before_start = get_tree().paused
	_tree_pause_captured = true
	_clear_run_state()
	seed_value = run_seed
	tick = 0
	_adapter.start_run(run_seed)
	if not bool(_adapter.is_run_active()):
		_restore_tree_pause()
		return "The adapter did not start an active run."
	get_tree().paused = true
	latest = _capture(0)
	if latest == null:
		_restore_tree_pause()
		return last_error
	_probe_observation_purity(0, latest)
	if record_trace:
		trace.append(str(latest["json"]))
	_idle_audit_phase = 1
	_idle_baseline_json = ""
	return ""

func stop() -> void:
	_generation += 1
	if _adapter != null:
		_adapter.release_inputs()
	_cancel_pending_steps()
	if _adapter != null and bool(_adapter.is_run_active()):
		_adapter.stop_run()
	_clear_run_state()
	_restore_tree_pause()
	_idle_audit_phase = 0
	_idle_baseline_json = ""

func observe():
	return latest

func step_actions(actions) -> Variant:
	last_error = ""
	if _adapter == null:
		last_error = "Configure the agent play harness before stepping."
		return null
	if not bool(_adapter.is_run_active()):
		last_error = "Start the agent play harness before calling StepAsync."
		return null
	var count: int = actions.size()
	if count == 0:
		last_error = "At least one action is required."
		return null
	var validated := PackedStringArray()
	validated.resize(count)
	for i in range(count):
		var action_value = actions[i]
		if typeof(action_value) != TYPE_STRING:
			last_error = "Action %d must not be empty." % i
			return null
		var action_text: String = action_value
		if action_text.strip_edges() == "":
			last_error = "Action %d must not be empty." % i
			return null
		validated[i] = action_text
	var completion_count := _queued_completion.size()
	_queued_actions.append_array(validated)
	_queued_completion.resize(completion_count + count)
	_queued_completion[completion_count + count - 1] = 1
	_idle_audit_phase = 0
	_idle_baseline_json = ""
	var observation = await step_completed
	return observation

func step_action(action_json: String) -> Variant:
	last_error = ""
	if _adapter == null:
		last_error = "Configure the agent play harness before stepping."
		return null
	if not bool(_adapter.is_run_active()):
		last_error = "Start the agent play harness before calling StepAsync."
		return null
	if action_json.strip_edges() == "":
		last_error = "Action 0 must not be empty."
		return null
	_queued_actions.append(action_json)
	_queued_completion.append(1)
	_idle_audit_phase = 0
	_idle_baseline_json = ""
	var observation = await step_completed
	return observation

func _physics_process(_delta: float) -> void:
	if _adapter == null:
		return
	var generation := _generation
	if _tick_in_flight:
		_tick_in_flight = false
		tick += 1
		var observation = _capture(tick)
		if observation == null:
			if _pending_completion:
				_pending_completion = false
				call_deferred("_deliver_completion", null)
			_adapter.release_inputs()
			_idle_released = true
			get_tree().paused = true
			_idle_audit_phase = 0
			return
		latest = observation
		if record_trace:
			trace.append(str(observation["json"]))
		if _pending_completion:
			_pending_completion = false
			call_deferred("_deliver_completion", observation)
		if generation != _generation or _adapter == null:
			return
		if _queued_index >= _queued_actions.size():
			_idle_audit_phase = 1
			_idle_baseline_json = ""
	if _queued_index >= _queued_actions.size():
		var tree := get_tree()
		if not tree.paused:
			tree.paused = true
		if not _idle_released:
			_adapter.release_inputs()
			_idle_released = true
		_run_idle_audit()
		return
	var action: String = _queued_actions[_queued_index]
	var completes := _queued_completion[_queued_index] != 0
	_queued_index += 1
	if _queued_index >= _queued_actions.size():
		_queued_actions.clear()
		_queued_completion.clear()
		_queued_index = 0
	if completes:
		_pending_completion = true
	_idle_released = false
	_apply_input(action)
	_tick_in_flight = true

func _apply_input(action_json: String) -> void:
	_adapter.apply_action(action_json)
	var tree := get_tree()
	var should_pause := not bool(_adapter.is_run_running())
	if tree.paused != should_pause:
		tree.paused = should_pause

func _capture(tick_value: int):
	var raw = _adapter.observe(tick_value)
	if raw == null:
		last_error = "The adapter returned no observation."
		return null
	if typeof(raw) != TYPE_DICTIONARY:
		last_error = "The adapter returned an invalid observation."
		return null
	var json_value = raw.get("json", null)
	if typeof(json_value) != TYPE_STRING or str(json_value).strip_edges() == "":
		last_error = "The adapter returned an invalid observation."
		return null
	var numbers = raw.get("numbers", {})
	if typeof(numbers) != TYPE_DICTIONARY:
		numbers = {}
	var texts = raw.get("texts", {})
	if typeof(texts) != TYPE_DICTIONARY:
		texts = {}
	var observation := {"json": str(json_value), "numbers": numbers, "texts": texts}
	var view = raw.get("view", null)
	if view != null:
		observation["view"] = view
	return observation

func _deliver_completion(observation) -> void:
	step_completed.emit(observation)

func _cancel_pending_steps() -> void:
	_queued_actions.clear()
	_queued_completion.clear()
	_queued_index = 0
	_pending_completion = false
	_idle_released = false

func _clear_run_state() -> void:
	trace.clear()
	latest = null
	_queued_actions.clear()
	_queued_completion.clear()
	_queued_index = 0
	_pending_completion = false
	_tick_in_flight = false
	_idle_released = false
	_idle_audit_phase = 0
	_idle_baseline_json = ""

func _restore_tree_pause() -> void:
	if not _tree_pause_captured:
		return
	_tree_pause_captured = false
	if is_inside_tree():
		get_tree().paused = _tree_paused_before_start

func _run_static_audit() -> void:
	if not audit_enabled or _adapter == null or not is_instance_valid(_adapter):
		return
	if not (_adapter is Node):
		return
	var root_name := str(_adapter.name)
	if root_name == "":
		root_name = "Adapter"
	_audit_subtree_node(_adapter, root_name, true)
	_audit_engine_timing()

func _audit_subtree_node(node: Node, path: String, is_adapter: bool) -> void:
	if is_adapter:
		if node.process_mode != Node.PROCESS_MODE_PAUSABLE:
			_add_audit_warning(
				"adapter_not_pausable",
				"Adapter '%s' uses process_mode %s; set Node.PROCESS_MODE_PAUSABLE so gameplay pauses between steps." % [
					path,
					_process_mode_name(node.process_mode),
				]
			)
	elif node.process_mode == Node.PROCESS_MODE_ALWAYS:
		_add_audit_warning(
			"always_process_mode",
			"Node '%s' uses PROCESS_MODE_ALWAYS; gameplay nodes must be PAUSABLE so waiting between steps never advances the simulation." % path
		)
	if node.has_method("_process") and _fixed_fps_value() <= 0:
		_add_audit_warning(
			"process_gameplay",
			"Node '%s' overrides _process(); _process uses wall-clock frame delta unless a fixed step is configured. Move gameplay to _physics_process or launch with --fixed-fps 60." % path
		)
	for child in _sorted_children(node):
		var child_node: Node = child
		_audit_subtree_node(child_node, path + "/" + str(child_node.name), false)

func _audit_engine_timing() -> void:
	if not is_equal_approx(Engine.time_scale, 1.0):
		_add_audit_warning(
			"time_scale",
			"Engine.time_scale is %s; keep it at 1.0 during agent play so gameplay delta and timers stay fixed." % _format_audit_number(Engine.time_scale)
		)
	var configured_physics := int(
		ProjectSettings.get_setting("physics/common/physics_ticks_per_second", Engine.physics_ticks_per_second)
	)
	if Engine.physics_ticks_per_second != configured_physics:
		_add_audit_warning(
			"physics_ticks_override",
			"Engine.physics_ticks_per_second is %d but the project setting is %d; changing the fixed tick rate at runtime breaks replay stability." % [
				Engine.physics_ticks_per_second,
				configured_physics,
			]
		)
	var fixed_fps := _fixed_fps_value()
	if fixed_fps > 0:
		if fixed_fps != Engine.physics_ticks_per_second:
			_add_audit_warning(
				"fixed_fps_mismatch",
				"Fixed process FPS %d does not match physics ticks per second %d; keep them equal so _process and _physics_process advance in lockstep." % [
					fixed_fps,
					Engine.physics_ticks_per_second,
				]
			)
	elif bool(_parse_fixed_fps_args(OS.get_cmdline_user_args())["found"]):
		_add_audit_warning(
			"fixed_fps_ignored",
			"Found --fixed-fps after '--'; Godot ignores engine flags in user arguments. Pass it as a server --godot-arg before the launcher."
		)
	elif _invalid_fixed_fps_setting():
		_add_audit_warning(
			"fixed_fps_invalid",
			"Configured fixed FPS is not a positive integer; pass --fixed-fps <fps> matching physics ticks per second (%d)." % Engine.physics_ticks_per_second
		)

func _run_idle_audit() -> void:
	if not audit_enabled or _idle_audit_phase == 0:
		return
	if _adapter == null or latest == null:
		_idle_audit_phase = 0
		return
	var observed_json := _read_observe_json()
	if observed_json == "":
		_idle_audit_phase = 0
		return
	if _idle_audit_phase == 1:
		_idle_baseline_json = observed_json
		_idle_audit_phase = 2
		return
	if observed_json != _idle_baseline_json:
		_add_audit_warning(
			"state_changed_while_paused",
			"Observation changed while the scene tree was paused (tick %d); gameplay must not advance between steps (check PROCESS_MODE_ALWAYS, _process, SceneTreeTimer process_always and wall-clock fields)." % tick
		)
	_idle_audit_phase = 0

func _read_observe_json() -> String:
	if _adapter == null:
		return ""
	var raw = _adapter.observe(tick)
	if raw == null or typeof(raw) != TYPE_DICTIONARY:
		return ""
	var json_value = raw.get("json", null)
	if typeof(json_value) != TYPE_STRING:
		return ""
	return str(json_value)

func _probe_observation_purity(tick_value: int, expected) -> void:
	if not audit_enabled or expected == null or _adapter == null:
		return
	var raw = _adapter.observe(tick_value)
	if raw == null or typeof(raw) != TYPE_DICTIONARY:
		return
	var json_value = raw.get("json", null)
	if typeof(json_value) != TYPE_STRING:
		return
	if str(json_value) != str(expected["json"]):
		_add_audit_warning(
			"observe_not_pure",
			"observe(%d) returned different JSON when called twice; observe() must be a pure read of current state." % tick_value
		)

func _add_audit_warning(code: String, message: String) -> void:
	if not audit_enabled:
		return
	var key := code + "|" + message
	if _audit_seen.has(key):
		return
	_audit_seen[key] = true
	audit_warnings.append({"code": code, "message": message})

func _sorted_children(node: Node) -> Array:
	var entries: Array = []
	for index in range(node.get_child_count()):
		entries.append({"node": node.get_child(index), "index": index})
	entries.sort_custom(_compare_child_entries)
	var result: Array = []
	for entry in entries:
		result.append(entry["node"])
	return result

func _compare_child_entries(left: Dictionary, right: Dictionary) -> bool:
	var left_name := str(left["node"].name)
	var right_name := str(right["node"].name)
	if left_name != right_name:
		return left_name < right_name
	return int(left["index"]) < int(right["index"])

func _fixed_fps_value() -> int:
	var env_value := OS.get_environment("AGENT_PLAY_FIXED_FPS").strip_edges()
	if env_value != "":
		if _is_integer_text(env_value):
			return int(env_value)
		return 0
	var parsed := _parse_fixed_fps_args(OS.get_cmdline_args())
	if not bool(parsed["found"]):
		return 0
	var value = parsed["value"]
	return int(value)

func _invalid_fixed_fps_setting() -> bool:
	var env_value := OS.get_environment("AGENT_PLAY_FIXED_FPS").strip_edges()
	if env_value != "" and (not _is_integer_text(env_value) or int(env_value) <= 0):
		return true
	var parsed := _parse_fixed_fps_args(OS.get_cmdline_args())
	if bool(parsed["found"]) and int(parsed["value"]) <= 0:
		return true
	return false

func _parse_fixed_fps_args(args: PackedStringArray) -> Dictionary:
	var index := 0
	while index < args.size():
		var argument := str(args[index])
		if argument == "--fixed-fps":
			if index + 1 < args.size():
				var value_text := str(args[index + 1])
				if _is_integer_text(value_text):
					return {"found": true, "value": int(value_text)}
			return {"found": true, "value": 0}
		if argument.begins_with("--fixed-fps="):
			var value_text := argument.substr("--fixed-fps=".length())
			if _is_integer_text(value_text):
				return {"found": true, "value": int(value_text)}
			return {"found": true, "value": 0}
		index += 1
	return {"found": false, "value": 0}

func _is_integer_text(text: String) -> bool:
	if text.length() == 0:
		return false
	for i in range(text.length()):
		var code := text.unicode_at(i)
		if code < 48 or code > 57:
			return false
	return true

func _process_mode_name(mode: int) -> String:
	match mode:
		Node.PROCESS_MODE_INHERIT:
			return "Inherit"
		Node.PROCESS_MODE_PAUSABLE:
			return "Pausable"
		Node.PROCESS_MODE_WHEN_PAUSED:
			return "WhenPaused"
		Node.PROCESS_MODE_ALWAYS:
			return "Always"
		Node.PROCESS_MODE_DISABLED:
			return "Disabled"
	return str(mode)

func _format_audit_number(value: float) -> String:
	if is_equal_approx(value, round(value)):
		return str(int(round(value)))
	return String.num(value, 4)
