extends Node

## Headless scripted-policy runner for CI and local checks. Resolves the adapter from the
## --adapter=res://... argument or from a child node, starts the harness with a seed (or a manifest
## scenario) and steps the policy for a bounded number of ticks, printing each observation as an
## OBS <json> line and a final status line. Exits 0 on success or 1 on failure.
## User arguments: --adapter=<res://script>, --seed=<uint64>, --scenario=<id>, --policy=<name>,
## --options=<json>, --until=<condition>, --ticks=<n>.

const MAX_STEP_TICKS := 1200
const MAX_RUN_UNTIL_TICKS := 36000
const MAX_SAFE_INTEGER := 9007199254740991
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

var _dir := ""
var _json_script = null
var _harness_script = null
var _manifest_script = null
var _condition_script = null
var _adapter = null
var _harness = null
var _adapter_error := ""

func _ready() -> void:
	process_mode = Node.PROCESS_MODE_ALWAYS
	_dir = (get_script() as Script).resource_path.get_base_dir()
	_json_script = load(_dir + "/agent_play_json.gd")
	_harness_script = load(_dir + "/agent_play_harness.gd")
	_manifest_script = load(_dir + "/agent_play_manifest.gd")
	_condition_script = load(_dir + "/agent_play_condition.gd")
	_run()

func _run() -> void:
	var arguments := _parse_arguments(OS.get_cmdline_user_args())
	if typeof(arguments) != TYPE_DICTIONARY or not bool(arguments.get("ok", false)):
		_fail(str(arguments.get("error", "Invalid arguments.")))
		return
	var argument_values: Dictionary = arguments["values"]
	var adapter = _resolve_adapter(argument_values)
	if adapter == null:
		if _adapter_error != "":
			_fail(_adapter_error)
		else:
			_fail("AgentPlayRunner has no adapter: pass --adapter=res://... or add a child node with the adapter methods.")
		return
	_adapter = adapter
	for method_name in REQUIRED_ADAPTER_METHODS:
		if not adapter.has_method(method_name):
			_fail("The adapter is missing required method '%s'." % method_name)
			return
	var manifest = _manifest_script.new()
	var manifest_error: String = manifest.from_dictionary(adapter.get_manifest())
	if manifest_error != "":
		_fail(manifest_error)
		return
	var harness = _harness_script.new()
	harness.name = "AgentPlayHarness"
	harness.record_trace = false
	add_child(harness)
	var harness_error: String = harness.configure(adapter)
	if harness_error != "":
		_fail(harness_error)
		return
	_harness = harness
	var strict_text := OS.get_environment("AGENT_PLAY_STRICT_AUDIT").strip_edges().to_lower()
	harness.audit_strict = strict_text == "1" or strict_text == "true" or strict_text == "yes" or strict_text == "on"
	for warning in harness.audit_warnings:
		print("AUDIT %s: %s" % [str(warning["code"]), str(warning["message"])])
	await _run_policy(manifest, argument_values, adapter, harness)

func _run_policy(manifest, argument_values: Dictionary, adapter, harness) -> void:
	var scenario = null
	var scenario_id: String = _argument(argument_values, "scenario")
	if scenario_id.strip_edges() != "":
		scenario = manifest.find_scenario(scenario_id)
		if scenario == null:
			var ids := PackedStringArray()
			for entry in manifest.scenarios:
				ids.append(str(entry["id"]))
			_fail("Unknown scenario '%s'. Available: %s." % [scenario_id, ", ".join(ids)])
			return
	var seed_value := 0
	if scenario != null:
		seed_value = int(scenario["seed"])
	var seed_text: String = _argument(argument_values, "seed")
	if seed_text != "":
		if not _is_digits(seed_text) or seed_text.length() > 16 or int(seed_text) > MAX_SAFE_INTEGER:
			_fail("'--seed' must be a non-negative integer.")
			return
		seed_value = int(seed_text)
	var policy_name: String = _argument(argument_values, "policy")
	if policy_name == "" and scenario != null:
		policy_name = str(scenario["policy"])
	if policy_name == "" and manifest.default_policy != null:
		policy_name = str(manifest.default_policy)
	if policy_name.strip_edges() == "":
		_fail("No policy specified and the manifest has no default policy.")
		return
	var options_text = null
	if argument_values.has("options"):
		options_text = str(argument_values["options"])
	elif scenario != null and scenario["options"] != null:
		options_text = _json_script.encode(scenario["options"])
	var condition_text = null
	if argument_values.has("until"):
		condition_text = str(argument_values["until"])
	elif scenario != null:
		condition_text = str(scenario["condition"])
	var default_max_ticks := MAX_STEP_TICKS
	if scenario != null:
		if scenario["max_ticks"] != null:
			default_max_ticks = int(scenario["max_ticks"])
		else:
			var ticks_per_second: int = max(1, Engine.physics_ticks_per_second)
			default_max_ticks = int(ceil(float(scenario["timeout_ms"]) / 1000.0 * float(ticks_per_second)))
	var max_ticks := default_max_ticks
	if argument_values.has("ticks"):
		var ticks_text := str(argument_values["ticks"])
		if not _is_digits(ticks_text) or ticks_text.length() > 9:
			_fail("'--ticks' must be between 1 and %d." % MAX_RUN_UNTIL_TICKS)
			return
		max_ticks = int(ticks_text)
		if max_ticks < 1 or max_ticks > MAX_RUN_UNTIL_TICKS:
			_fail("'--ticks' must be between 1 and %d." % MAX_RUN_UNTIL_TICKS)
			return
	var policy_result = adapter.create_policy(policy_name, options_text)
	if typeof(policy_result) != TYPE_DICTIONARY:
		_fail("create_policy must return a result dictionary.")
		return
	if not bool(policy_result.get("ok", false)):
		_fail(str(policy_result.get("error", "Unknown policy '%s'." % policy_name)))
		return
	var policy = policy_result.get("value", null)
	if policy == null or typeof(policy) != TYPE_OBJECT or not policy.has_method("decide"):
		_fail("Policy '%s' does not implement decide(observation)." % policy_name)
		return
	var condition = null
	if condition_text != null:
		condition = _condition_script.new()
		var condition_error: String = condition.parse_text(str(condition_text), manifest.metrics)
		if condition_error != "":
			_fail(condition_error)
			return
	var start_error: String = harness.start(seed_value)
	if start_error != "":
		_fail(start_error)
		return
	var observation = harness.observe()
	_print_observation(observation)
	var ticks_run := 0
	var reached := false
	while true:
		if condition != null:
			var met: bool = condition.evaluate(observation)
			if condition.error_message != "":
				_fail(condition.error_message)
				return
			if met:
				reached = true
				break
		var pending_choices := _observation_choices(observation)
		if not bool(adapter.is_run_active()):
			break
		if not bool(adapter.is_run_running()) and pending_choices.is_empty():
			break
		if ticks_run >= max_ticks:
			break
		var action_value = policy.decide(observation)
		if typeof(action_value) != TYPE_STRING:
			_fail("Policy returned an invalid action.")
			return
		var normalized: Dictionary = adapter.normalize_action(str(action_value))
		if typeof(normalized) != TYPE_DICTIONARY:
			_fail("normalize_action must return a result dictionary.")
			return
		if not bool(normalized.get("ok", false)):
			_fail(str(normalized.get("error", "Invalid action.")))
			return
		var action_json = normalized.get("value", null)
		if typeof(action_json) != TYPE_STRING or str(action_json).strip_edges() == "":
			_fail("Action JSON must not be empty.")
			return
		var next_observation = await harness.step_action(str(action_json))
		if next_observation == null:
			_fail(harness.last_error)
			return
		observation = next_observation
		ticks_run += 1
		_print_observation(observation)
	if harness.is_running():
		harness.stop()
	if condition != null and not reached:
		_fail("condition not reached after %d ticks (seed %d, policy %s)" % [ticks_run, seed_value, policy_name])
		return
	var reached_text := "n/a" if condition == null else "true"
	print("DONE seed=%d ticks=%d policy=%s reached=%s" % [seed_value, ticks_run, policy_name, reached_text])
	get_tree().quit(0)

func _resolve_adapter(argument_values: Dictionary):
	var adapter_path := _argument(argument_values, "adapter")
	if adapter_path != "":
		if not adapter_path.begins_with("res://"):
			_adapter_error = "'--adapter' must be a res:// path."
			return null
		var adapter_script = load(adapter_path)
		if adapter_script == null:
			_adapter_error = "Could not load adapter script '%s'." % adapter_path
			return null
		var adapter = adapter_script.new()
		if not (adapter is Node):
			_adapter_error = "Adapter script must extend Node: %s" % adapter_path
			return null
		adapter.name = "Adapter"
		add_child(adapter)
		return adapter
	for i in range(get_child_count()):
		var child = get_child(i)
		if _is_adapter_node(child):
			return child
	return null

func _parse_arguments(args: PackedStringArray) -> Dictionary:
	var values := {}
	for argument in args:
		if not argument.begins_with("--"):
			return {"ok": false, "error": "Unexpected argument '%s'." % argument}
		var separator := argument.find("=")
		if separator < 0:
			return {"ok": false, "error": "Argument '%s' must use --name=value." % argument}
		var argument_name := argument.substr(2, separator - 2)
		if argument_name == "":
			return {"ok": false, "error": "Argument '%s' has no name." % argument}
		values[argument_name] = argument.substr(separator + 1)
	for key in values.keys():
		if not (str(key) in ["seed", "scenario", "policy", "options", "until", "ticks", "adapter"]):
			return {"ok": false, "error": "Unknown argument '--%s'." % str(key)}
	return {"ok": true, "values": values}

func _argument(values: Dictionary, key: String) -> String:
	if values.has(key):
		return str(values[key])
	return ""

func _is_adapter_node(candidate) -> bool:
	if candidate == null or not (candidate is Node):
		return false
	for method_name in REQUIRED_ADAPTER_METHODS:
		if not candidate.has_method(method_name):
			return false
	return true

func _is_digits(text: String) -> bool:
	if text.length() == 0:
		return false
	for i in range(text.length()):
		var code := text.unicode_at(i)
		if code < 48 or code > 57:
			return false
	return true

func _observation_choices(observation) -> Array:
	if typeof(observation) != TYPE_DICTIONARY:
		return []
	var value = observation.get("choices", null)
	if typeof(value) == TYPE_ARRAY:
		return value
	return []

func _print_observation(observation) -> void:
	var observation_json: String = str(observation["json"])
	print("OBS " + observation_json)

func _fail(message: String) -> void:
	print("FAIL " + message)
	if is_inside_tree():
		get_tree().quit(1)
