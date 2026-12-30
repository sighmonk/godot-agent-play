extends Node

## Headless stdin/stdout protocol bridge. Reads one JSON command per stdin line and writes one
## marker-prefixed JSON response per stdout line (@agent-play {...}); unrelated stdout lines are game
## logs ignored by the client. Commands: manifest, scenarios, reset, observe, step, run_until,
## replay, replay_verify and audit.
##
## Add the game adapter as a direct child node implementing the GDScript adapter contract (or assign
## adapter_path / call configure before adding the bridge to the tree). The same file is used by
## the no-addon runtime launcher (agent_play_bridge_main.gd) and by editor scenes.

const LINE_PREFIX := "@agent-play "
const PROTOCOL_VERSION := 1
const MAX_STEP_TICKS := 1200
const DEFAULT_RUN_UNTIL_TIMEOUT_MS := 10000
const MIN_RUN_UNTIL_TIMEOUT_MS := 100
const MAX_RUN_UNTIL_TIMEOUT_MS := 60000
const MAX_RUN_UNTIL_TICKS := 36000
const MAX_SAFE_INTEGER := 9007199254740991
const READ_BUFFER_SIZE := 65536
const EOF_EMPTY_READS := 8
const REQUIRED_ADAPTER_METHODS := [
	"get_manifest",
	"is_run_active",
	"is_run_running",
	"start_run",
	"stop_run",
	"release_inputs",
	"normalize_action",
	"apply_action",
	"observe",
	"create_policy",
]

@export var adapter_path: NodePath = NodePath("")

var _dir := ""
var _json = null
var _manifest = null
var _condition_script = null
var _replay_format = null
var _harness_script = null
var _adapter = null
var _configured_adapter = null
var _harness = null
var _applied_inputs: Array = []
var _replay_metadata: Dictionary = {}
var _manifest_json := ""
var _manifest_scenarios_json := ""
var _capability_features: Array = ["choices", "maxTicks", "policyOptions", "bundledRuntime"]
var _request_parser := JSON.new()
var _has_cached_action := false
var _cached_action_input := ""
var _cached_action_ok := false
var _cached_action_value := ""
var _cached_action_error := ""
var _stdin_thread: Thread = null
var _stdin_mutex := Mutex.new()
var _stdin_queue: Array = []
var _busy := false
var _shutting_down := false

func configure(adapter) -> void:
	_configured_adapter = adapter

func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS
	_dir = (get_script() as Script).resource_path.get_base_dir()
	_json = load(_dir + "/agent_play_json.gd")
	var protocol_script = load(_dir + "/agent_play_protocol.gd")
	if protocol_script != null:
		_capability_features = Array(protocol_script.FEATURE_IDS)
	_condition_script = load(_dir + "/agent_play_condition.gd")
	_replay_format = load(_dir + "/agent_play_replay_format.gd").new()
	_harness_script = load(_dir + "/agent_play_harness.gd")
	var manifest_script = load(_dir + "/agent_play_manifest.gd")
	_manifest = manifest_script.new()
	if not _is_supported_engine():
		_write_line("{\"ready\":false,\"error\":" + _json.quote(
			"The GDScript bridge requires Godot 4.3 or newer (running %s)." % _engine_version()
		) + "}")
		get_tree().quit(1)
		return
	var init_error := _initialize_bridge()
	if init_error != "":
		_write_line("{\"ready\":false,\"error\":" + _json.quote(init_error) + "}")
		get_tree().quit(1)
		return
	_stdin_thread = Thread.new()
	_stdin_thread.start(_read_stdin_loop)
	var ready_line: String = (
		"{\"ready\":true,\"protocolVersion\":" + str(PROTOCOL_VERSION)
		+ ",\"runtime\":\"gdscript\",\"features\":" + str(_json.encode(_capability_features))
	)
	if _harness != null and not _harness.audit_warnings.is_empty():
		ready_line += ",\"warnings\":" + _json.encode(_harness.audit_warnings)
	_write_line(ready_line + "}")

func _process(_delta: float) -> void:
	if _busy or _shutting_down:
		return
	_stdin_mutex.lock()
	var has_line := _stdin_queue.size() > 0
	var line = null
	if has_line:
		line = _stdin_queue.pop_front()
	_stdin_mutex.unlock()
	if not has_line:
		return
	if line == null:
		_shutdown()
		return
	_busy = true
	_handle_line(str(line))

func _initialize_bridge() -> String:
	var adapter = _resolve_adapter()
	if adapter == null:
		return (
			"AgentPlayBridge has no adapter: add a child node with the adapter methods "
			+ "(or assign adapter_path / call configure before adding the bridge to the tree)."
		)
	for method_name in REQUIRED_ADAPTER_METHODS:
		if not adapter.has_method(method_name):
			return "The adapter node is missing required method '%s'." % method_name
	_adapter = adapter
	var manifest_error: String = _manifest.from_dictionary(adapter.get_manifest())
	if manifest_error != "":
		return manifest_error
	_manifest_json = _manifest.to_json()
	_manifest_scenarios_json = _manifest.scenarios_json()
	_replay_metadata = {
		"adapter": _manifest.name,
		"protocolVersion": _manifest.protocol_version,
		"observationSchemaVersion": _manifest.observation_schema_version,
		"manifestHash": _manifest_json.sha256_text(),
		"godotVersion": _engine_version(),
	}
	var harness = _harness_script.new()
	harness.name = "AgentPlayHarness"
	harness.record_trace = true
	add_child(harness)
	_harness = harness
	var harness_error: String = harness.configure(adapter)
	if harness_error != "":
		return harness_error
	harness.audit_strict = _strict_audit_enabled()
	if harness.audit_strict and not harness.audit_warnings.is_empty():
		return "Determinism audit failed in strict mode: " + harness.format_audit_warnings()
	return ""

func _strict_audit_enabled() -> bool:
	var value := OS.get_environment("AGENT_PLAY_STRICT_AUDIT").strip_edges().to_lower()
	return value == "1" or value == "true" or value == "yes" or value == "on"

func _resolve_adapter():
	if _configured_adapter != null:
		return _configured_adapter
	var configured_path := adapter_path
	if configured_path != NodePath(""):
		var configured = get_node_or_null(configured_path)
		if configured != null and _is_adapter_node(configured):
			return configured
	for i in range(get_child_count()):
		var child = get_child(i)
		if _is_adapter_node(child):
			return child
	return null

func _is_adapter_node(candidate) -> bool:
	if candidate == null or not (candidate is Node):
		return false
	for method_name in REQUIRED_ADAPTER_METHODS:
		if not candidate.has_method(method_name):
			return false
	return true

func _is_supported_engine() -> bool:
	var info: Dictionary = Engine.get_version_info()
	var major := int(info["major"])
	if major != 4:
		return major > 4
	return int(info["minor"]) >= 3

func _engine_version() -> String:
	var info: Dictionary = Engine.get_version_info()
	return str(info.get("string", "unknown version"))

func _read_stdin_loop() -> void:
	# Godot 4.3 read_string_from_stdin() takes no buffer size and blocks until a line break; 4.4+
	# reads up to a buffer limit and strips trailing newlines. On 4.4+ a short read therefore ended
	# at a line boundary, while full-size chunks continue an oversized line. Windows ReadFile can
	# return up to READ_BUFFER_SIZE bytes; Unix fgets reads at most READ_BUFFER_SIZE - 1 bytes.
	var large_buffer := OS.has_method("read_buffer_from_stdin")
	var full_read_bytes := READ_BUFFER_SIZE
	if OS.get_name() != "Windows":
		full_read_bytes = READ_BUFFER_SIZE - 1
	var pending := ""
	var empty_reads := 0
	var empty_last_ms := 0
	while true:
		var chunk: String
		if large_buffer:
			chunk = str(OS.call("read_string_from_stdin", READ_BUFFER_SIZE))
		else:
			chunk = str(OS.call("read_string_from_stdin"))
		if chunk == "":
			if not large_buffer:
				# Godot 4.3 fgets returns "" only at EOF and includes newlines in normal lines.
				if pending.strip_edges() != "":
					_push_stdin_line(pending.strip_edges())
					pending = ""
				_push_stdin_line(null)
				return
			# On 4.4+ a stripped newline is indistinguishable from EOF on its own. A pending
			# fragment is terminated by that newline; otherwise wait for consecutive immediate
			# empty reads (EOF) while treating spaced empty reads as ignored blank lines.
			if pending.strip_edges() != "":
				_push_stdin_line(pending.strip_edges())
				pending = ""
				empty_reads = 0
				continue
			var now := Time.get_ticks_msec()
			if empty_reads > 0 and now - empty_last_ms > 50:
				empty_reads = 0
			empty_reads += 1
			empty_last_ms = now
			if empty_reads >= EOF_EMPTY_READS:
				_push_stdin_line(null)
				return
			continue
		empty_reads = 0
		pending += chunk
		while true:
			var newline_index := pending.find("\n")
			if newline_index < 0:
				break
			var line := pending.substr(0, newline_index)
			pending = pending.substr(newline_index + 1)
			if line.ends_with("\r"):
				line = line.substr(0, line.length() - 1)
			if line.strip_edges() != "":
				_push_stdin_line(line)
		if pending == "":
			continue
		if large_buffer and chunk.to_utf8_buffer().size() < full_read_bytes:
			# 4.4+ strips a trailing newline; a non-full read therefore ended at a line boundary.
			var completed := pending.strip_edges()
			pending = ""
			if completed != "":
				_push_stdin_line(completed)
			continue
		var last_code := pending.unicode_at(pending.length() - 1)
		var may_be_complete := last_code == 125 or last_code == 32 or last_code == 9 or last_code == 10 or last_code == 13
		if may_be_complete:
			# Old/new engines can deliver a complete JSON object without its newline (or end a
			# full buffer exactly on the object); queue it now instead of waiting for more input.
			# Only attempt parsing when the pending text can end an object so oversized replay
			# requests are not re-parsed on every chunk.
			var trimmed := pending.strip_edges()
			if trimmed.begins_with("{"):
				var parser := JSON.new()
				if parser.parse(trimmed) == OK and typeof(parser.data) == TYPE_DICTIONARY:
					_push_stdin_line(trimmed)
					pending = ""

func _push_stdin_line(line) -> void:
	_stdin_mutex.lock()
	_stdin_queue.append(line)
	_stdin_mutex.unlock()

func _shutdown() -> void:
	_shutting_down = true
	if _harness != null and is_instance_valid(_harness) and _harness.is_running():
		_harness.stop()
	if _stdin_thread != null:
		_stdin_thread.wait_to_finish()
		_stdin_thread = null
	if is_inside_tree():
		get_tree().quit(0)

func _write_line(json_text: String) -> void:
	print(LINE_PREFIX + json_text)

func _handle_line(line: String) -> void:
	await _process_line(line)
	_busy = false

func _process_line(line: String) -> void:
	if _request_parser.parse(line) != OK:
		_write_error("null", "Invalid JSON: " + _request_parser.get_error_message())
		return
	var root = _request_parser.data
	if typeof(root) != TYPE_DICTIONARY:
		_write_error("null", "Request must be a JSON object.")
		return
	var id_text: String = _json.encode(root.get("id", null))
	var cmd_result := _require_string(root, "cmd")
	if not bool(cmd_result["ok"]):
		_write_error(id_text, str(cmd_result["error"]))
		return
	var result = await _execute(str(cmd_result["value"]), root)
	if bool(result["ok"]):
		_write_line("{\"id\":" + id_text + ",\"ok\":true," + str(result["payload"]) + "}")
	else:
		_write_error(id_text, str(result["error"]))

func _write_error(id_text: String, message: String) -> void:
	_write_line("{\"id\":" + id_text + ",\"ok\":false,\"error\":" + _json.quote(message) + "}")

func _ok(payload: String) -> Dictionary:
	return {"ok": true, "payload": payload}

func _fail(message: String) -> Dictionary:
	return {"ok": false, "error": message}

func _execute(command: String, request: Dictionary) -> Dictionary:
	match command:
		"manifest":
			return _ok("\"manifest\":" + _manifest_json)
		"scenarios":
			return _ok("\"scenarios\":" + _manifest_scenarios_json)
		"reset":
			return _cmd_reset(request)
		"observe":
			return _cmd_observe()
		"step":
			var step_result = await _cmd_step(request)
			return step_result
		"run_until":
			var run_result = await _cmd_run_until(request)
			return run_result
		"replay":
			return _cmd_replay()
		"replay_verify":
			var verify_result = await _cmd_replay_verify(request)
			return verify_result
		"audit":
			return _cmd_audit()
	return _fail("Unknown command '%s'." % command)

func _cmd_audit() -> Dictionary:
	var harness = _require_harness()
	if harness == null:
		return _fail("The agent play harness is not available.")
	return _ok(
		"\"strict\":" + ("true" if bool(harness.audit_strict) else "false")
		+ ",\"warnings\":" + _json.encode(harness.audit_warnings)
	)

func _cmd_reset(request: Dictionary) -> Dictionary:
	var seed_property := _require_property(request, "seed")
	if not bool(seed_property["ok"]):
		return seed_property
	if not _json.is_integer_value(seed_property["value"]) \
			or float(seed_property["value"]) < 0.0 \
			or float(seed_property["value"]) > float(MAX_SAFE_INTEGER):
		return _fail("'seed' must be a non-negative integer.")
	var seed_value := int(seed_property["value"])
	var harness = _require_harness()
	if harness == null:
		return _fail("The agent play harness is not available.")
	if harness.is_running():
		harness.stop()
	_applied_inputs.clear()
	var start_error: String = harness.start(seed_value)
	if start_error != "":
		return _fail(start_error)
	return _ok(
		"\"seed\":" + str(seed_value)
		+ ",\"tick\":0,\"observation\":" + str(harness.observe()["json"])
	)

func _cmd_observe() -> Dictionary:
	var harness = _require_running()
	if typeof(harness) == TYPE_DICTIONARY and not bool(harness["ok"]):
		return harness
	return _ok(
		"\"seed\":" + str(harness.seed_value)
		+ ",\"tick\":" + str(harness.tick)
		+ ",\"observation\":" + str(harness.observe()["json"])
	)

func _cmd_step(request: Dictionary) -> Dictionary:
	var harness = _require_running()
	if typeof(harness) == TYPE_DICTIONARY and not bool(harness["ok"]):
		return harness
	var actions_property := _require_property(request, "actions")
	if not bool(actions_property["ok"]):
		return actions_property
	var ticks_property := _optional_int(request, "ticks")
	if not bool(ticks_property["ok"]):
		return ticks_property
	var trace_property := _optional_bool(request, "trace", false)
	if not bool(trace_property["ok"]):
		return trace_property
	var ticks_parameter = ticks_property["value"]
	var include_trace := bool(trace_property["value"])
	var actions_value = actions_property["value"]
	var inputs: Array = []
	if typeof(actions_value) == TYPE_ARRAY:
		var length: int = actions_value.size()
		if length == 0:
			return _fail("'actions' must not be empty.")
		if length > MAX_STEP_TICKS:
			return _fail("'actions' must contain at most %d inputs per step call." % MAX_STEP_TICKS)
		for i in range(length):
			var normalized := _normalize_action_value(actions_value[i], "action at index", i)
			if not bool(normalized["ok"]):
				return normalized
			inputs.append(str(normalized["value"]))
		if ticks_parameter != null:
			var requested := int(ticks_parameter)
			if length == 1:
				if requested < 1 or requested > MAX_STEP_TICKS:
					return _fail("'ticks' must be between 1 and %d." % MAX_STEP_TICKS)
				var repeated: String = str(inputs[0])
				inputs.clear()
				for i in range(requested):
					inputs.append(repeated)
			elif requested != length:
				return _fail("'ticks' must be omitted or equal to the number of actions.")
	elif typeof(actions_value) == TYPE_DICTIONARY:
		var normalized := _normalize_action_value(actions_value, "action", -1)
		if not bool(normalized["ok"]):
			return normalized
		var ticks := 1 if ticks_parameter == null else int(ticks_parameter)
		if ticks < 1 or ticks > MAX_STEP_TICKS:
			return _fail("'ticks' must be between 1 and %d." % MAX_STEP_TICKS)
		var normalized_text := str(normalized["value"])
		for i in range(ticks):
			inputs.append(normalized_text)
	else:
		return _fail("'actions' must be an action object or an array of action objects.")
	var trace_start: int = harness.trace.size()
	var observation = await harness.step_actions(inputs)
	if observation == null:
		return _fail(harness.last_error)
	_applied_inputs.append_array(inputs)
	var parts := PackedStringArray()
	parts.append("\"seed\":" + str(harness.seed_value))
	parts.append("\"tick\":" + str(harness.tick))
	parts.append("\"ticks\":" + str(inputs.size()))
	parts.append("\"observation\":" + str(observation["json"]))
	if include_trace:
		_append_trace(parts, harness, trace_start)
	return _ok(",".join(parts))

func _cmd_run_until(request: Dictionary) -> Dictionary:
	var harness = _require_running()
	if typeof(harness) == TYPE_DICTIONARY and not bool(harness["ok"]):
		return harness
	var condition_property := _require_string(request, "condition")
	if not bool(condition_property["ok"]):
		return condition_property
	var condition_text := str(condition_property["value"]).strip_edges()
	if condition_text == "":
		return _fail("'condition' must not be empty.")
	var condition = _condition_script.new()
	var condition_error: String = condition.parse_text(condition_text, _manifest.metrics)
	if condition_error != "":
		return _fail("Invalid condition: " + condition_error)
	var policy_property := _optional_string(request, "policy")
	if not bool(policy_property["ok"]):
		return policy_property
	var policy_name = policy_property["value"]
	if policy_name == null or str(policy_name).strip_edges() == "":
		policy_name = _manifest.default_policy
	if policy_name == null or str(policy_name).strip_edges() == "":
		return _fail("Missing 'policy' and the adapter manifest declares no default policy.")
	var options_text = null
	if request.has("options") and request["options"] != null:
		if typeof(request["options"]) != TYPE_DICTIONARY:
			return _fail("'options' must be a JSON object.")
		if _json.has_non_finite_number(request["options"]):
			return _fail("'options' must contain only finite numbers.")
		options_text = _json.encode(request["options"])
	var timeout_property := _optional_int(request, "timeoutMs")
	if not bool(timeout_property["ok"]):
		return timeout_property
	var max_ticks_property := _optional_int(request, "maxTicks")
	if not bool(max_ticks_property["ok"]):
		return max_ticks_property
	var max_ticks = max_ticks_property["value"]
	if max_ticks != null and (int(max_ticks) < 1 or int(max_ticks) > MAX_RUN_UNTIL_TICKS):
		return _fail("'maxTicks' must be between 1 and %d." % MAX_RUN_UNTIL_TICKS)
	var timeout_ms := DEFAULT_RUN_UNTIL_TIMEOUT_MS if timeout_property["value"] == null else int(timeout_property["value"])
	if timeout_property["value"] == null and max_ticks != null:
		timeout_ms = -1
	if timeout_ms >= 0 and (timeout_ms < MIN_RUN_UNTIL_TIMEOUT_MS or timeout_ms > MAX_RUN_UNTIL_TIMEOUT_MS):
		return _fail("'timeoutMs' must be between %d and %d." % [MIN_RUN_UNTIL_TIMEOUT_MS, MAX_RUN_UNTIL_TIMEOUT_MS])
	var trace_property := _optional_bool(request, "trace", false)
	if not bool(trace_property["ok"]):
		return trace_property
	var include_trace := bool(trace_property["value"])
	var policy_result = _adapter.create_policy(str(policy_name), options_text)
	if typeof(policy_result) != TYPE_DICTIONARY:
		return _fail("create_policy must return a result dictionary.")
	if not bool(policy_result.get("ok", false)):
		return _fail(str(policy_result.get("error", "Unknown policy '%s'." % str(policy_name))))
	var policy = policy_result.get("value", null)
	if policy == null or typeof(policy) != TYPE_OBJECT or not policy.has_method("decide"):
		return _fail("Policy '%s' does not implement decide(observation)." % str(policy_name))
	var trace_start: int = harness.trace.size()
	var ticks_per_second: int = max(1, Engine.physics_ticks_per_second)
	var tick_limit := -1
	if timeout_ms >= 0:
		tick_limit = int(ceil(float(timeout_ms) / 1000.0 * float(ticks_per_second))) + 2
	var start_ms := Time.get_ticks_msec()
	var observation = harness.observe()
	var ticks_run := 0
	var reached := false
	var outcome := ""
	while true:
		var met: bool = condition.evaluate(observation)
		if condition.error_message != "":
			return _fail("Condition evaluation failed: " + condition.error_message)
		if met:
			reached = true
			outcome = "condition"
			break
		var pending_choices := _observation_choices(observation)
		if not bool(_adapter.is_run_active()):
			outcome = "halted"
			break
		if not bool(_adapter.is_run_running()) and pending_choices.is_empty():
			outcome = "halted"
			break
		if max_ticks != null and ticks_run >= int(max_ticks):
			outcome = "maxTicks"
			break
		if timeout_ms >= 0 and (
			ticks_run >= tick_limit or (Time.get_ticks_msec() - start_ms) >= timeout_ms
		):
			outcome = "timeout"
			break
		var action_value = policy.decide(observation)
		if typeof(action_value) != TYPE_STRING:
			return _fail("Policy returned an invalid action: action must be a JSON string.")
		var normalized := _normalize_action_text(str(action_value))
		if not bool(normalized["ok"]):
			return _fail("Policy returned an invalid action: " + str(normalized["error"]))
		var action_json := str(normalized["value"])
		if action_json.strip_edges() == "":
			return _fail("Policy returned an empty action.")
		var next_observation = await harness.step_action(action_json)
		if next_observation == null:
			return _fail(harness.last_error)
		observation = next_observation
		_applied_inputs.append(action_json)
		ticks_run += 1
	var elapsed_ms := Time.get_ticks_msec() - start_ms
	var parts := PackedStringArray()
	parts.append("\"reached\":" + ("true" if reached else "false"))
	parts.append("\"outcome\":" + _json.quote(outcome))
	parts.append("\"condition\":" + _json.quote(condition_text))
	parts.append("\"policy\":" + _json.quote(str(policy_name).strip_edges()))
	parts.append("\"ticksRun\":" + str(ticks_run))
	parts.append("\"tick\":" + str(harness.tick))
	parts.append("\"elapsedMs\":" + str(elapsed_ms))
	parts.append("\"observation\":" + str(observation["json"]))
	if include_trace:
		_append_trace(parts, harness, trace_start)
	return _ok(",".join(parts))

func _observation_choices(observation) -> Array:
	if typeof(observation) != TYPE_DICTIONARY:
		return []
	var value = observation.get("choices", null)
	if typeof(value) == TYPE_ARRAY:
		return value
	return []

func _cmd_replay() -> Dictionary:
	var harness = _require_running()
	if typeof(harness) == TYPE_DICTIONARY and not bool(harness["ok"]):
		return harness
	var replay_result = _replay_format.build(
		harness.seed_value,
		_applied_inputs,
		harness.trace,
		_replay_metadata
	)
	if not bool(replay_result["ok"]):
		return _fail(str(replay_result["error"]))
	var parts := PackedStringArray()
	parts.append("\"schemaVersion\":" + str(_replay_format.current_schema_version()))
	parts.append("\"seed\":" + str(harness.seed_value))
	parts.append("\"ticks\":" + str(_applied_inputs.size()))
	parts.append("\"replay\":" + _json.quote(str(replay_result["replay"])))
	return _ok(",".join(parts))

func _cmd_replay_verify(request: Dictionary) -> Dictionary:
	var replay_property := _require_string(request, "replay")
	if not bool(replay_property["ok"]):
		return replay_property
	var replay_result = _replay_format.parse(str(replay_property["value"]))
	if not bool(replay_result["ok"]):
		return _fail("Invalid replay: " + str(replay_result["error"]))
	var replay_schema_version := int(replay_result["schemaVersion"])
	var replay_metadata = replay_result["metadata"]
	if replay_metadata != null:
		var metadata_error := _check_replay_metadata(replay_metadata)
		if metadata_error != "":
			return _fail("Incompatible replay: " + metadata_error)
	var normalized_inputs: Array = []
	var replay_inputs = replay_result["inputs"]
	for i in range(replay_inputs.size()):
		var normalized := _normalize_action_text(str(replay_inputs[i]))
		if not bool(normalized["ok"]):
			return _fail("Invalid replay input at tick %d: %s" % [i, str(normalized["error"])])
		var input_json := str(normalized["value"])
		if input_json.strip_edges() == "":
			return _fail("Action %d must not be empty." % i)
		normalized_inputs.append(input_json)
	var harness = _require_harness()
	if harness == null:
		return _fail("The agent play harness is not available.")
	if harness.is_running():
		harness.stop()
	_applied_inputs.clear()
	var start_error: String = harness.start(int(replay_result["seed"]))
	if start_error != "":
		return _fail(start_error)
	if normalized_inputs.size() > 0:
		var observation = await harness.step_actions(normalized_inputs)
		if observation == null:
			return _fail(harness.last_error)
		_applied_inputs.append_array(normalized_inputs)
	var trace: PackedStringArray = harness.trace
	var expected_observations: PackedStringArray = replay_result["observations"]
	var comparison_count: int = min(trace.size(), expected_observations.size())
	var first_difference := -1
	var expected := ""
	var actual := ""
	for i in range(comparison_count):
		if trace[i] != expected_observations[i]:
			first_difference = i
			expected = expected_observations[i]
			actual = trace[i]
			break
	if first_difference < 0 and trace.size() != expected_observations.size():
		first_difference = comparison_count
		expected = expected_observations[comparison_count] if comparison_count < expected_observations.size() else ""
		actual = trace[comparison_count] if comparison_count < trace.size() else ""
	var matches := first_difference < 0
	var parts := PackedStringArray()
	parts.append("\"matches\":" + ("true" if matches else "false"))
	parts.append("\"schemaVersion\":" + str(replay_schema_version))
	if replay_metadata != null:
		parts.append("\"metadata\":" + _replay_format.encode_metadata(replay_metadata))
	else:
		parts.append("\"metadata\":null")
	parts.append("\"seed\":" + str(int(replay_result["seed"])))
	parts.append("\"ticks\":" + str(replay_inputs.size()))
	parts.append("\"observations\":" + str(trace.size()))
	if matches:
		parts.append("\"firstDifference\":null")
	else:
		parts.append(
			"\"firstDifference\":{\"tick\":" + str(first_difference)
			+ ",\"expected\":" + _json.quote(expected)
			+ ",\"actual\":" + _json.quote(actual) + "}"
		)
	parts.append("\"observation\":" + str(harness.observe()["json"]))
	return _ok(",".join(parts))

func _check_replay_metadata(metadata: Dictionary) -> String:
	var adapter_name := str(metadata.get("adapter", ""))
	if adapter_name != _manifest.name:
		return "Replay adapter '%s' does not match the current adapter '%s'." % [
			adapter_name,
			_manifest.name,
		]
	var protocol_version := int(metadata.get("protocolVersion", 0))
	if protocol_version != _manifest.protocol_version:
		return "Replay protocolVersion %d does not match the current protocolVersion %d." % [
			protocol_version,
			_manifest.protocol_version,
		]
	var observation_schema_version := int(metadata.get("observationSchemaVersion", 0))
	if observation_schema_version != _manifest.observation_schema_version:
		return (
			"Replay observationSchemaVersion %d does not match the current adapter "
			+ "observationSchemaVersion %d."
		) % [observation_schema_version, _manifest.observation_schema_version]
	var expected_hash := str(_replay_metadata["manifestHash"])
	var replay_hash := str(metadata.get("manifestHash", ""))
	if replay_hash != expected_hash:
		return (
			"Replay manifestHash '%s' does not match the current adapter manifest '%s'; "
			+ "the adapter manifest changed since the replay was saved. Re-record the replay "
			+ "with the current adapter or verify it with the adapter version that saved it."
		) % [replay_hash, expected_hash]
	return ""

func _append_trace(parts: PackedStringArray, harness, start_index: int) -> void:
	var trace_parts := PackedStringArray()
	for i in range(start_index, harness.trace.size()):
		trace_parts.append(harness.trace[i])
	parts.append("\"observations\":[" + ",".join(trace_parts) + "]")

func _normalize_action_text(action_json: String) -> Dictionary:
	if _has_cached_action and action_json == _cached_action_input:
		if _cached_action_ok:
			return {"ok": true, "value": _cached_action_value}
		return {"ok": false, "error": _cached_action_error}
	var result = _adapter.normalize_action(action_json)
	var normalized: Dictionary
	if typeof(result) != TYPE_DICTIONARY:
		normalized = {"ok": false, "error": "normalize_action must return a result dictionary."}
	elif not bool(result.get("ok", false)):
		normalized = {"ok": false, "error": str(result.get("error", "invalid action"))}
	else:
		var value = result.get("value", null)
		if typeof(value) != TYPE_STRING:
			normalized = {"ok": false, "error": "normalize_action must return a string."}
		else:
			normalized = {"ok": true, "value": str(value)}
	_has_cached_action = true
	_cached_action_input = action_json
	if bool(normalized.get("ok", false)):
		_cached_action_ok = true
		_cached_action_value = str(normalized["value"])
		_cached_action_error = ""
	else:
		_cached_action_ok = false
		_cached_action_value = ""
		_cached_action_error = str(normalized.get("error", "invalid action"))
	return normalized

func _normalize_action_value(value, label_kind: String, index: int) -> Dictionary:
	if typeof(value) != TYPE_DICTIONARY:
		return _fail("%s must be a JSON object." % _action_label(label_kind, index))
	if _json.has_non_finite_number(value):
		return _fail("%s must contain only finite numbers." % _action_label(label_kind, index))
	var normalized := _normalize_action_text(_json.encode(value))
	if not bool(normalized["ok"]):
		return _fail("Invalid %s: %s" % [_action_label(label_kind, index), str(normalized["error"])])
	var action_text := str(normalized["value"])
	if action_text.strip_edges() == "":
		return _fail("%s normalized to empty JSON." % _action_label(label_kind, index))
	return {"ok": true, "value": action_text}

func _action_label(label_kind: String, index: int) -> String:
	if index < 0:
		return label_kind
	return "%s %d" % [label_kind, index]

func _require_harness():
	if _harness == null or not is_instance_valid(_harness):
		return null
	return _harness

func _require_running():
	var harness = _require_harness()
	if harness == null:
		return _fail("The agent play harness is not available.")
	if not harness.is_running():
		return _fail("No active run; call reset first.")
	return harness

func _require_property(request: Dictionary, property_name: String) -> Dictionary:
	if not request.has(property_name) or request[property_name] == null:
		return _fail("Missing required '%s'." % property_name)
	return {"ok": true, "value": request[property_name]}

func _require_string(request: Dictionary, property_name: String) -> Dictionary:
	var property := _require_property(request, property_name)
	if not bool(property["ok"]):
		return property
	if typeof(property["value"]) != TYPE_STRING:
		return _fail("'%s' must be a string." % property_name)
	return property

func _optional_string(request: Dictionary, property_name: String) -> Dictionary:
	if not request.has(property_name) or request[property_name] == null:
		return {"ok": true, "value": null}
	if typeof(request[property_name]) != TYPE_STRING:
		return _fail("'%s' must be a string." % property_name)
	return {"ok": true, "value": str(request[property_name])}

func _optional_bool(request: Dictionary, property_name: String, fallback: bool) -> Dictionary:
	if not request.has(property_name) or request[property_name] == null:
		return {"ok": true, "value": fallback}
	if typeof(request[property_name]) != TYPE_BOOL:
		return _fail("'%s' must be a boolean." % property_name)
	return {"ok": true, "value": bool(request[property_name])}

func _optional_int(request: Dictionary, property_name: String) -> Dictionary:
	if not request.has(property_name) or request[property_name] == null:
		return {"ok": true, "value": null}
	if not _json.is_integer_value(request[property_name]):
		return _fail("'%s' must be an integer." % property_name)
	return {"ok": true, "value": int(request[property_name])}
