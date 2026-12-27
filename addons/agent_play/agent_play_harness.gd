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

var _adapter = null
var _requests: Array = []
var _current_request = null
var _tick_in_flight := false
var _pending_completion := false
var _generation := 0
var _tree_pause_captured := false
var _tree_paused_before_start := false

func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS
	set_physics_process(true)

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
	_adapter = adapter
	return ""

func start(run_seed: int) -> String:
	last_error = ""
	if not is_inside_tree():
		return "Add AgentPlayHarness to the scene tree before starting a run."
	if _adapter == null:
		return "Configure AgentPlayHarness with an adapter before starting a run."
	if bool(_adapter.is_run_active()):
		return "Stop the agent play harness before starting another run."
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
	if record_trace:
		trace.append(str(latest["json"]))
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
	if actions.size() == 0:
		last_error = "At least one action is required."
		return null
	for i in range(actions.size()):
		var action_value = actions[i]
		if typeof(action_value) != TYPE_STRING or str(action_value).strip_edges() == "":
			last_error = "Action %d must not be empty." % i
			return null
	for i in range(actions.size()):
		_requests.append({
			"action": str(actions[i]),
			"remaining": 1,
			"completion": i == actions.size() - 1,
		})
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
			get_tree().paused = true
			return
		latest = observation
		if record_trace:
			trace.append(str(observation["json"]))
		if _pending_completion:
			_pending_completion = false
			call_deferred("_deliver_completion", observation)
		if generation != _generation or _adapter == null:
			return
	if _current_request == null and _requests.size() > 0:
		_current_request = _requests.pop_front()
	if _current_request == null:
		get_tree().paused = true
		_adapter.release_inputs()
		return
	var request: Dictionary = _current_request
	request["remaining"] = int(request["remaining"]) - 1
	if int(request["remaining"]) == 0:
		_pending_completion = bool(request["completion"])
		_current_request = null
	_apply_input(str(request["action"]))
	_tick_in_flight = true

func _apply_input(action_json: String) -> void:
	_adapter.apply_action(action_json)
	get_tree().paused = not bool(_adapter.is_run_running())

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
	return {"json": str(json_value), "numbers": numbers, "texts": texts}

func _deliver_completion(observation) -> void:
	step_completed.emit(observation)

func _cancel_pending_steps() -> void:
	_requests.clear()
	_current_request = null
	_pending_completion = false

func _clear_run_state() -> void:
	trace.clear()
	latest = null
	_current_request = null
	_pending_completion = false
	_tick_in_flight = false

func _restore_tree_pause() -> void:
	if not _tree_pause_captured:
		return
	_tree_pause_captured = false
	if is_inside_tree():
		get_tree().paused = _tree_paused_before_start
