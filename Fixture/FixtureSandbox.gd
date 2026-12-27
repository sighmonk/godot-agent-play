extends SceneTree

## Headless self-check for the reference adapter and the generic harness/bridge layer: seeded
## determinism, canonical normalization, pause handling, policy/scenario execution, condition
## parsing, manifest validation and replay build/verify round-trips.
## Run:
##   godot --headless --path . --script res://Fixture/FixtureSandbox.gd
## Prints "[FixtureSandbox] PASS ..." and exits 0 on success, or "[FixtureSandbox] FAIL ..." and
## exits 1.

const ADDON_DIR := "res://addons/agent_play"

var _failures: Array[String] = []
var _json = null
var _condition_script = null
var _manifest_script = null
var _replay_format = null
var _harness_script = null
var _adapter_script = null

func _initialize() -> void:
	_json = load(ADDON_DIR + "/agent_play_json.gd")
	_condition_script = load(ADDON_DIR + "/agent_play_condition.gd")
	_manifest_script = load(ADDON_DIR + "/agent_play_manifest.gd")
	_replay_format = load(ADDON_DIR + "/agent_play_replay_format.gd").new()
	_harness_script = load(ADDON_DIR + "/agent_play_harness.gd")
	_adapter_script = load("res://Fixture/FixtureAdapter.gd")
	if _json == null or _condition_script == null or _manifest_script == null \
			or _replay_format == null or _harness_script == null or _adapter_script == null:
		_failures.append("failed to load one or more scripts")
	_run()

func _run() -> void:
	await process_frame
	await _run_checks()
	if _failures.is_empty():
		print("[FixtureSandbox] PASS adapter harness policies conditions replay repeated10 audit")
		quit(0)
	else:
		for failure in _failures:
			print("[FixtureSandbox] FAIL " + failure)
		quit(1)

func _run_checks() -> void:
	var adapter = _create_adapter()
	var harness = _harness_script.new()
	harness.name = "AgentPlayHarness"
	harness.record_trace = true
	root.add_child(harness)
	harness.configure(adapter)
	var manifest = _manifest_script.new()
	var manifest_error: String = manifest.from_dictionary(adapter.get_manifest())
	check(manifest_error == "", "fixture manifest valid: " + manifest_error)
	check(manifest.name == "fixture", "manifest name")
	check(manifest.scenarios.size() == 2, "manifest scenarios")
	check(harness.audit_warnings.is_empty(), "reference adapter audit clean: " + str(harness.audit_warnings))
	check(harness.audit_adapter().is_empty(), "reference adapter audit_adapter clean")
	await _verify_audit()

	var idle: String = adapter.format_action(0, 0, false, false)
	var move_up: String = adapter.format_action(0, 1, false, false)

	var first_start_error: String = harness.start(24301)
	check(first_start_error == "", "start first run: " + first_start_error)
	var initial = harness.observe()
	check(harness.tick == 0, "tick 0 at start")
	check(initial["numbers"]["time"] == 0.0, "time 0 at start")
	check(initial["texts"]["state"] == "Running", "state running at start")
	var initial_json: String = str(initial["json"])
	check(initial_json.contains("\"tick\":0"), "observation tick 0 json")
	await harness.step_actions(_repeat(idle, 5))
	var after_idle = harness.observe()
	check(harness.tick == 5, "idle 5 ticks")
	check(after_idle["texts"]["state"] == "Running", "still running")
	check(str(after_idle["json"]) != initial_json, "observation advances")
	check(float(after_idle["numbers"]["time"]) > 0.0, "time advances")
	harness.stop()
	check(not harness.is_running(), "stopped")

	check(harness.start(24301) == "", "start movement run")
	await harness.step_actions(_repeat(move_up, 10))
	var moved = harness.observe()
	var moved_z := _read_player_z(str(moved["json"]))
	check(moved_z > 0.79 and moved_z < 0.81, "movement z " + str(moved_z))
	harness.stop()

	var normalized_diagonal: Dictionary = adapter.normalize_action("{\"moveX\":1,\"moveZ\":1}")
	check(bool(normalized_diagonal["ok"]), "normalize diagonal ok")
	check(
		str(normalized_diagonal.get("value", "")) == "{\"moveX\":0.707107,\"moveZ\":0.707107,\"attack\":false,\"pause\":false}",
		"normalize diagonal: " + str(normalized_diagonal.get("value", normalized_diagonal))
	)
	var rejected_unknown: Dictionary = adapter.normalize_action("{\"bogus\":1}")
	check(not bool(rejected_unknown["ok"]), "reject unknown action field")
	var rejected_range: Dictionary = adapter.normalize_action("{\"moveX\":2}")
	check(not bool(rejected_range["ok"]), "reject out-of-range movement")
	var rejected_type: Dictionary = adapter.normalize_action("{\"attack\":1}")
	check(not bool(rejected_type["ok"]), "reject non-boolean attack")
	var rejected_json: Dictionary = adapter.normalize_action("{not json")
	check(not bool(rejected_json["ok"]), "reject invalid action json")

	check(harness.start(24301) == "", "start pause run")
	var before_pause = harness.observe()
	await harness.step_actions([adapter.format_action(0, 0, false, true)])
	var paused = harness.observe()
	check(paused["texts"]["state"] == "Paused", "pause state")
	check(paused["numbers"]["time"] == before_pause["numbers"]["time"], "time frozen while paused")
	check(harness.tick == 1, "pause consumes a harness tick")
	await harness.step_actions([adapter.format_action(0, 0, false, true)])
	var resumed = harness.observe()
	check(resumed["texts"]["state"] == "Running", "resume state")
	check(
		abs(float(resumed["numbers"]["time"]) - (1.0 / float(max(1, Engine.physics_ticks_per_second)))) < 0.000001,
		"time advances after resume: " + str(resumed["numbers"]["time"])
	)
	harness.stop()

	await _verify_determinism(harness, adapter)
	await _verify_replay_round_trip(harness, adapter, manifest)
	await _verify_repeated_runs(harness, adapter)
	await _verify_scenario(harness, adapter, manifest, "idle-2s")
	await _verify_scenario(harness, adapter, manifest, "first-kill")
	_verify_conditions(manifest)
	_verify_core_rules(manifest)

	harness.start(1)
	var seed_one = harness.observe()
	harness.stop()
	harness.start(24301)
	var seed_other = harness.observe()
	harness.stop()
	var seed_one_json: String = str(seed_one["json"])
	var seed_other_json: String = str(seed_other["json"])
	check(
		seed_one["texts"]["state"] != ""
		and seed_one_json.contains("\"seed\":1")
		and seed_other_json.contains("\"seed\":24301"),
		"seed recorded in observation"
	)
	check(
		seed_one_json.substr(seed_one_json.find("\"enemy\"")) != seed_other_json.substr(seed_other_json.find("\"enemy\"")),
		"seed changes enemy position"
	)

func _verify_audit() -> void:
	await _verify_audit_static_warnings()
	await _verify_audit_runtime_warnings()
	_verify_audit_engine_timing()

func _verify_audit_static_warnings() -> void:
	var trap_script = load("res://Fixture/AuditTrapAdapter.gd")
	check(trap_script != null, "audit trap adapter loads")
	if trap_script == null:
		return
	var trap_adapter = trap_script.new()
	trap_adapter.name = "Adapter"
	var trap_harness = _harness_script.new()
	trap_harness.name = "AuditTrapHarness"
	root.add_child(trap_harness)
	trap_harness.configure(trap_adapter)
	var warnings: Array = trap_harness.audit_warnings.duplicate(true)
	var expected_codes := [
		"adapter_not_pausable",
		"always_process_mode",
		"always_process_mode",
		"process_gameplay",
		"always_process_mode",
	]
	var actual_codes := _warning_codes(warnings)
	var codes_match := actual_codes.size() == expected_codes.size()
	if codes_match:
		for i in range(expected_codes.size()):
			if actual_codes[i] != str(expected_codes[i]):
				codes_match = false
				break
	check(codes_match, "audit trap warnings sorted: " + str(actual_codes))
	check(
		_has_warning_message(warnings, "always_process_mode", "Adapter/AlwaysAlpha")
		and _has_warning_message(warnings, "always_process_mode", "Adapter/AlwaysMutator")
		and _has_warning_message(warnings, "always_process_mode", "Adapter/AlwaysZeta"),
		"audit trap always nodes: " + str(warnings)
	)
	check(
		_has_warning_message(warnings, "process_gameplay", "Adapter/AlwaysMutator"),
		"audit trap process gameplay: " + str(warnings)
	)
	trap_harness.audit_strict = true
	var strict_error: String = trap_harness.start(1)
	check(
		strict_error.contains("Determinism audit failed in strict mode"),
		"strict audit rejects misconfigured adapter: " + strict_error
	)
	check(not trap_harness.is_running(), "strict audit does not start a run")
	trap_harness.audit_strict = false
	check(trap_harness.start(5) == "", "audit trap run starts")
	check(
		not _has_warning_code(trap_harness.audit_warnings, "state_changed_while_paused"),
		"paused state warning waits for idle frames"
	)
	await physics_frame
	await physics_frame
	await physics_frame
	check(
		_has_warning_code(trap_harness.audit_warnings, "state_changed_while_paused"),
		"paused mutation heuristic warns: " + str(trap_harness.audit_warnings)
	)
	trap_harness.stop()
	root.remove_child(trap_harness)
	trap_harness.queue_free()

func _verify_audit_runtime_warnings() -> void:
	var impure_script = load("res://Fixture/AuditImpureAdapter.gd")
	check(impure_script != null, "audit impure adapter loads")
	if impure_script == null:
		return
	var impure_adapter = impure_script.new()
	impure_adapter.name = "Adapter"
	var impure_harness = _harness_script.new()
	impure_harness.name = "AuditImpureHarness"
	root.add_child(impure_harness)
	impure_harness.configure(impure_adapter)
	check(impure_harness.audit_warnings.is_empty(), "impure adapter static audit clean: " + str(impure_harness.audit_warnings))
	check(impure_harness.start(1) == "", "impure adapter run starts")
	check(
		_has_warning_code(impure_harness.audit_warnings, "observe_not_pure"),
		"impure observe heuristic warns: " + str(impure_harness.audit_warnings)
	)
	impure_harness.stop()
	root.remove_child(impure_harness)
	impure_harness.queue_free()

func _verify_audit_engine_timing() -> void:
	var timing_adapter = _create_adapter()
	var timing_harness = _harness_script.new()
	timing_harness.name = "AuditTimingHarness"
	root.add_child(timing_harness)
	timing_harness.configure(timing_adapter)
	var original_time_scale := Engine.time_scale
	Engine.time_scale = 2.0
	timing_harness.audit_adapter()
	Engine.time_scale = original_time_scale
	check(
		_has_warning_message(timing_harness.audit_warnings, "time_scale", "2"),
		"time scale audit warns: " + str(timing_harness.audit_warnings)
	)
	var original_physics_ticks := Engine.physics_ticks_per_second
	Engine.physics_ticks_per_second = original_physics_ticks + 30
	timing_harness.audit_adapter()
	Engine.physics_ticks_per_second = original_physics_ticks
	check(
		_has_warning_code(timing_harness.audit_warnings, "physics_ticks_override"),
		"physics tick override audit warns: " + str(timing_harness.audit_warnings)
	)
	var previous_fixed_fps := OS.get_environment("AGENT_PLAY_FIXED_FPS")
	OS.set_environment("AGENT_PLAY_FIXED_FPS", str(original_physics_ticks + 30))
	timing_harness.audit_adapter()
	OS.set_environment("AGENT_PLAY_FIXED_FPS", previous_fixed_fps)
	check(
		_has_warning_code(timing_harness.audit_warnings, "fixed_fps_mismatch"),
		"fixed fps mismatch audit warns: " + str(timing_harness.audit_warnings)
	)
	OS.set_environment("AGENT_PLAY_FIXED_FPS", "0")
	timing_harness.audit_adapter()
	OS.set_environment("AGENT_PLAY_FIXED_FPS", previous_fixed_fps)
	check(
		_has_warning_code(timing_harness.audit_warnings, "fixed_fps_invalid"),
		"invalid fixed fps audit warns: " + str(timing_harness.audit_warnings)
	)
	root.remove_child(timing_harness)
	timing_harness.queue_free()

func _warning_codes(warnings: Array) -> PackedStringArray:
	var codes := PackedStringArray()
	for warning in warnings:
		codes.append(str(warning["code"]))
	return codes

func _has_warning_code(warnings: Array, code: String) -> bool:
	for warning in warnings:
		if str(warning["code"]) == code:
			return true
	return false

func _has_warning_message(warnings: Array, code: String, snippet: String) -> bool:
	for warning in warnings:
		if str(warning["code"]) == code and str(warning["message"]).contains(snippet):
			return true
	return false

func _verify_determinism(harness, adapter) -> void:
	var actions := [
		adapter.format_action(0, 1, false, false),
		adapter.format_action(0, 1, false, false),
		adapter.format_action(0.5, 0.5, true, false),
		adapter.format_action(0, 0, true, false),
		adapter.format_action(-1, 0, true, false),
		adapter.format_action(0, -1, false, false),
	]
	var normalized := PackedStringArray()
	for action in actions:
		normalized.append(str(adapter.normalize_action(action)["value"]))
	check(harness.start(77) == "", "start determinism batch run")
	await harness.step_actions(normalized)
	var batch_trace: PackedStringArray = harness.trace.duplicate()
	var batch_final: String = str(harness.observe()["json"])
	harness.stop()
	check(harness.start(77) == "", "start determinism single run")
	var single_trace := PackedStringArray()
	for i in range(normalized.size()):
		await harness.step_actions([normalized[i]])
		single_trace.append(harness.trace[harness.trace.size() - 1])
	var single_final: String = str(harness.observe()["json"])
	harness.stop()
	single_trace.insert(0, batch_trace[0])
	check(batch_final == single_final, "batch vs single final observation")
	check(batch_trace.size() == normalized.size() + 1, "trace count includes tick 0")
	check(_trace_matches(batch_trace, single_trace), "batch vs single trace")
	check(batch_trace[batch_trace.size() - 1] == batch_final, "batch trace matches final")

func _verify_replay_round_trip(harness, adapter, manifest) -> void:
	var inputs := PackedStringArray()
	check(harness.start(24301) == "", "start replay run")
	for i in range(80):
		var action: String = adapter.format_action(0, 1, true, false) if i < 45 else adapter.format_action(0, 0, true, false)
		var normalized: String = str(adapter.normalize_action(action)["value"])
		await harness.step_actions([normalized])
		inputs.append(normalized)
		if float(harness.observe()["numbers"]["kills"]) >= 1.0:
			break
	var observations: PackedStringArray = harness.trace.duplicate()
	var metadata := _replay_metadata(manifest)
	var replay_result: Dictionary = _replay_format.build(harness.seed_value, inputs, observations, metadata)
	check(bool(replay_result["ok"]), "replay build: " + str(replay_result.get("error", "")))
	var replay_text: String = str(replay_result.get("replay", ""))
	var parsed: Dictionary = _replay_format.parse(replay_text)
	check(bool(parsed["ok"]), "replay parse: " + str(parsed.get("error", "")))
	check(int(parsed.get("schemaVersion", 0)) == 2, "replay schema version 2")
	check(int(parsed.get("seed", -1)) == 24301, "replay seed")
	check(int(parsed.get("inputs", PackedStringArray()).size() if parsed.has("inputs") else -1) == inputs.size(), "replay tick count")
	check(parsed["observations"].size() == inputs.size() + 1, "replay observations count")
	var parsed_metadata = parsed.get("metadata", null)
	check(typeof(parsed_metadata) == TYPE_DICTIONARY, "replay metadata round-trips")
	if typeof(parsed_metadata) == TYPE_DICTIONARY:
		check(str(parsed_metadata.get("adapter", "")) == "fixture", "replay metadata adapter")
		check(int(parsed_metadata.get("protocolVersion", 0)) == 1, "replay metadata protocolVersion")
		check(int(parsed_metadata.get("observationSchemaVersion", 0)) == 1, "replay metadata observationSchemaVersion")
		check(str(parsed_metadata.get("manifestHash", "")) == str(metadata["manifestHash"]), "replay metadata manifestHash")
		check(str(parsed_metadata.get("godotVersion", "")) == str(metadata["godotVersion"]), "replay metadata godotVersion")
	harness.stop()
	check(harness.start(int(parsed["seed"])) == "", "start replay verification run")
	await harness.step_actions(parsed["inputs"])
	var matches: bool = harness.trace.size() == parsed["observations"].size()
	if matches:
		for i in range(parsed["observations"].size()):
			if harness.trace[i] != parsed["observations"][i]:
				matches = false
				break
	check(matches, "replay verification matches")
	check(float(harness.observe()["numbers"]["kills"]) >= 1.0, "replay reached kill")
	harness.stop()

func _verify_repeated_runs(harness, adapter) -> void:
	var inputs := PackedStringArray()
	var diagonal: String = str(adapter.normalize_action(adapter.format_action(-0.083045, 0.996546, true, false))["value"])
	var attack: String = str(adapter.normalize_action(adapter.format_action(0.5, 0.5, true, false))["value"])
	for i in range(24):
		inputs.append(attack if i % 4 == 3 else diagonal)
	var baseline := PackedStringArray()
	var has_baseline := false
	for run_index in range(10):
		check(harness.start(4242) == "", "start repeated run %d" % (run_index + 1))
		await harness.step_actions(inputs)
		var trace_now: PackedStringArray = harness.trace.duplicate()
		harness.stop()
		if not has_baseline:
			baseline = trace_now
			has_baseline = true
		else:
			check(_trace_matches(baseline, trace_now), "repeated run %d trace matches" % (run_index + 1))

func _verify_scenario(harness, adapter, manifest, scenario_id: String) -> void:
	var scenario = manifest.find_scenario(scenario_id)
	check(scenario != null, "scenario exists: " + scenario_id)
	if scenario == null:
		return
	var condition = _condition_script.new()
	var condition_error: String = condition.parse_text(str(scenario["condition"]), manifest.metrics)
	check(condition_error == "", "scenario condition parses: " + scenario_id + " " + condition_error)
	var options_text = null
	if scenario["options"] != null:
		options_text = _json.encode(scenario["options"])
	var policy_result: Dictionary = adapter.create_policy(str(scenario["policy"]), options_text)
	check(bool(policy_result.get("ok", false)), "scenario policy created: " + scenario_id)
	if not bool(policy_result.get("ok", false)):
		return
	var policy = policy_result["value"]
	check(harness.start(int(scenario["seed"])) == "", "scenario start: " + scenario_id)
	var observation = harness.observe()
	var ticks := 0
	var reached := false
	var ticks_per_second: int = max(1, Engine.physics_ticks_per_second)
	var limit := int(ceil(float(scenario["timeout_ms"]) / 1000.0 * float(ticks_per_second)))
	while ticks <= limit:
		var met: bool = condition.evaluate(observation)
		check(condition.error_message == "", "scenario condition evaluates: " + scenario_id)
		if met:
			reached = true
			break
		var normalized: Dictionary = adapter.normalize_action(policy.decide(observation))
		if not bool(normalized.get("ok", false)):
			check(false, "scenario action normalizes: " + scenario_id + " " + str(normalized.get("error", "")))
			break
		observation = await harness.step_actions([str(normalized["value"])])
		if observation == null:
			check(false, "scenario step: " + scenario_id + " " + harness.last_error)
			break
		ticks += 1
	check(reached, "scenario reached: " + scenario_id)
	check(ticks < limit, "scenario within timeout: " + scenario_id)
	if scenario_id == "first-kill":
		check(float(observation["numbers"]["kills"]) >= 1.0, "first-kill defeated enemy")
	harness.stop()

func _verify_conditions(manifest) -> void:
	var condition = _condition_script.new()
	var parse_error: String = condition.parse_text(
		"kills >= 1 and (state == \"Running\" or state == Paused)",
		manifest.metrics
	)
	check(parse_error == "", "condition parses: " + parse_error)
	var baseline := {"json": "{}", "numbers": {"kills": 0.0, "time": 0.0}, "texts": {"state": "Running"}}
	check(not condition.evaluate(baseline), "condition false at baseline")
	var killed := {"json": "{}", "numbers": {"kills": 1.0, "time": 0.0}, "texts": {"state": "Running"}}
	check(condition.evaluate(killed), "condition true after kill")

	var precedence = _condition_script.new()
	var precedence_error: String = precedence.parse_text(
		"kills >= 1 and state == \"Running\" or time > 0",
		manifest.metrics
	)
	check(precedence_error == "", "precedence condition parses: " + precedence_error)
	check(not precedence.evaluate(baseline), "precedence false with no kill and no time")
	check(precedence.evaluate({"numbers": {"kills": 1.0, "time": 0.0}, "texts": {"state": "Running"}}), "precedence and binds first")
	check(precedence.evaluate({"numbers": {"kills": 0.0, "time": 1.0}, "texts": {"state": "Paused"}}), "precedence or matches")

	var unknown = _condition_script.new()
	check(unknown.parse_text("bogus > 1", manifest.metrics) != "", "unknown condition metric rejected")
	var text_order = _condition_script.new()
	check(text_order.parse_text("state > 1", manifest.metrics) != "", "text ordering rejected")
	var empty = _condition_script.new()
	check(empty.parse_text("   ", manifest.metrics) == "Condition must not be empty.", "empty condition rejected")
	var bad_syntax = _condition_script.new()
	check(bad_syntax.parse_text("kills >=", manifest.metrics) != "", "incomplete comparison rejected")
	var missing_metric = _condition_script.new()
	check(missing_metric.parse_text("kills >= 1", manifest.metrics) == "", "number condition parses")
	check(not missing_metric.evaluate({"numbers": {}, "texts": {}}), "missing metric returns false")
	check(missing_metric.error_message != "", "missing metric sets error")

func _verify_core_rules(manifest) -> void:
	var metadata := _replay_metadata(manifest)
	var inputs := PackedStringArray(["{\"moveX\":0}"])
	var observations := PackedStringArray(["{\"tick\":0}", "{\"tick\":1}"])
	var replay_result: Dictionary = _replay_format.build(7, inputs, observations, metadata)
	check(bool(replay_result["ok"]), "manual replay builds")
	var manifest_hash := str(metadata["manifestHash"])
	var godot_version := str(metadata["godotVersion"])
	var expected_replay := (
		"{\"schemaVersion\":2,\"metadata\":{\"adapter\":\"fixture\",\"protocolVersion\":1,"
		+ "\"observationSchemaVersion\":1,\"manifestHash\":\"" + manifest_hash + "\","
		+ "\"godotVersion\":\"" + godot_version + "\"},\"seed\":7,\"ticks\":1,"
		+ "\"inputs\":[{\"moveX\":0}],\"observations\":[{\"tick\":0},{\"tick\":1}]}"
	)
	check(
		str(replay_result.get("replay", "")) == expected_replay,
		"replay format is canonical: " + str(replay_result.get("replay", ""))
	)
	var reparsed: Dictionary = _replay_format.parse(str(replay_result.get("replay", "")))
	check(bool(reparsed["ok"]), "v2 replay parses: " + str(reparsed.get("error", "")))
	check(int(reparsed.get("schemaVersion", 0)) == 2, "v2 replay schemaVersion")
	check(int(reparsed.get("seed", -1)) == 7, "v2 replay seed")
	var reparsed_metadata = reparsed.get("metadata", null)
	check(typeof(reparsed_metadata) == TYPE_DICTIONARY, "v2 replay metadata round-trips")
	if typeof(reparsed_metadata) == TYPE_DICTIONARY:
		check(str(reparsed_metadata.get("adapter", "")) == "fixture", "v2 replay metadata adapter")
		check(int(reparsed_metadata.get("protocolVersion", 0)) == 1, "v2 replay metadata protocolVersion")
		check(
			int(reparsed_metadata.get("observationSchemaVersion", 0)) == 1,
			"v2 replay metadata observationSchemaVersion"
		)
		check(str(reparsed_metadata.get("manifestHash", "")) == manifest_hash, "v2 replay metadata manifestHash")
		check(str(reparsed_metadata.get("godotVersion", "")) == godot_version, "v2 replay metadata godotVersion")
	var minimal_metadata := {
		"adapter": "fixture",
		"protocolVersion": 1,
		"observationSchemaVersion": 1,
		"manifestHash": manifest_hash,
	}
	var minimal_result: Dictionary = _replay_format.build(7, inputs, observations, minimal_metadata)
	check(bool(minimal_result["ok"]), "v2 replay builds without godotVersion")
	check(
		not str(minimal_result.get("replay", "")).contains("godotVersion"),
		"v2 replay omits absent godotVersion"
	)
	var v1_replay: Dictionary = _replay_format.parse(
		"{\"schemaVersion\":1,\"seed\":7,\"ticks\":1,\"inputs\":[{\"moveX\":0}],\"observations\":[{\"tick\":0},{\"tick\":1}]}"
	)
	check(bool(v1_replay["ok"]), "v1 replay parses: " + str(v1_replay.get("error", "")))
	check(int(v1_replay.get("schemaVersion", 0)) == 1, "v1 replay schemaVersion")
	check(v1_replay.get("metadata", "missing") == null, "v1 replay has no metadata")
	check(int(v1_replay.get("seed", -1)) == 7, "v1 replay seed")
	check(v1_replay["inputs"].size() == 1 and v1_replay["observations"].size() == 2, "v1 replay entries")
	var bad_replay: Dictionary = _replay_format.parse(
		"{\"schemaVersion\":3,\"seed\":1,\"ticks\":0,\"inputs\":[],\"observations\":[{}]}"
	)
	check(
		not bool(bad_replay["ok"]) and str(bad_replay["error"]).contains("schemaVersion"),
		"replay rejects unsupported schema"
	)
	var missing_metadata: Dictionary = _replay_format.parse(
		"{\"schemaVersion\":2,\"seed\":1,\"ticks\":0,\"inputs\":[],\"observations\":[{}]}"
	)
	check(
		not bool(missing_metadata["ok"]) and str(missing_metadata["error"]).contains("metadata"),
		"v2 replay requires metadata"
	)
	var v1_with_metadata: Dictionary = _replay_format.parse(
		"{\"schemaVersion\":1,\"metadata\":{},\"seed\":1,\"ticks\":0,\"inputs\":[],\"observations\":[{}]}"
	)
	check(not bool(v1_with_metadata["ok"]), "v1 replay rejects metadata field")
	var unknown_envelope_field: Dictionary = _replay_format.parse(
		"{\"schemaVersion\":1,\"seed\":1,\"ticks\":0,\"inputs\":[],\"observations\":[{}],\"extra\":true}"
	)
	check(
		not bool(unknown_envelope_field["ok"])
		and str(unknown_envelope_field["error"]).contains("unknown field"),
		"replay rejects unknown envelope field"
	)
	var invalid_metadata: Dictionary = _replay_format.parse(
		"{\"schemaVersion\":2,\"metadata\":{\"adapter\":\"fixture\"},\"seed\":1,\"ticks\":0,\"inputs\":[],\"observations\":[{}]}"
	)
	check(
		not bool(invalid_metadata["ok"])
		and str(invalid_metadata["error"]).contains("protocolVersion"),
		"v2 replay validates metadata fields"
	)
	var unknown_metadata = metadata.duplicate(true)
	unknown_metadata["extra"] = true
	var unknown_metadata_result: Dictionary = _replay_format.build(7, inputs, observations, unknown_metadata)
	check(
		not bool(unknown_metadata_result["ok"])
		and str(unknown_metadata_result["error"]).contains("unknown field"),
		"replay metadata rejects unknown field"
	)
	var missing_hash = metadata.duplicate(true)
	missing_hash.erase("manifestHash")
	var missing_hash_result: Dictionary = _replay_format.build(7, inputs, observations, missing_hash)
	check(
		not bool(missing_hash_result["ok"])
		and str(missing_hash_result["error"]).contains("manifestHash"),
		"replay metadata requires manifestHash"
	)
	var bad_schema_version = metadata.duplicate(true)
	bad_schema_version["observationSchemaVersion"] = 0
	var bad_schema_version_result: Dictionary = _replay_format.build(7, inputs, observations, bad_schema_version)
	check(
		not bool(bad_schema_version_result["ok"])
		and str(bad_schema_version_result["error"]).contains("observationSchemaVersion"),
		"replay metadata validates observationSchemaVersion"
	)
	var bad_godot_version = metadata.duplicate(true)
	bad_godot_version["godotVersion"] = " "
	var bad_godot_version_result: Dictionary = _replay_format.build(7, inputs, observations, bad_godot_version)
	check(
		not bool(bad_godot_version_result["ok"])
		and str(bad_godot_version_result["error"]).contains("godotVersion"),
		"replay metadata validates godotVersion"
	)
	var mismatched: Dictionary = _replay_format.parse("{\"schemaVersion\":1,\"seed\":1,\"ticks\":1,\"inputs\":[],\"observations\":[{}]}")
	check(not bool(mismatched["ok"]), "replay rejects tick mismatch")
	var wrong_obs: Dictionary = _replay_format.parse("{\"schemaVersion\":1,\"seed\":1,\"ticks\":0,\"inputs\":[],\"observations\":[]}")
	check(not bool(wrong_obs["ok"]), "replay rejects wrong observation count")

	var bad_manifest = _manifest_script.new()
	check(bad_manifest.from_dictionary({}) != "", "manifest rejects empty object")

	var fixture_probe = _adapter_script.new()
	var fixture_manifest: Dictionary = fixture_probe.get_manifest()
	fixture_probe.free()
	var protocol_manifest = _manifest_script.new()
	var protocol_source: Dictionary = fixture_manifest.duplicate(true)
	protocol_source["protocolVersion"] = 2
	check(
		protocol_manifest.from_dictionary(protocol_source).contains("Unsupported protocolVersion"),
		"manifest rejects unsupported protocolVersion"
	)
	var name_manifest = _manifest_script.new()
	var name_source: Dictionary = fixture_manifest.duplicate(true)
	name_source["name"] = " "
	check(name_manifest.from_dictionary(name_source).contains("name"), "manifest rejects empty name")
	var metric_manifest = _manifest_script.new()
	var metric_source: Dictionary = fixture_manifest.duplicate(true)
	metric_source["metrics"].append(metric_source["metrics"][0].duplicate())
	check(metric_manifest.from_dictionary(metric_source).contains("Duplicate metric"), "manifest rejects duplicate metric")
	var policy_manifest = _manifest_script.new()
	var policy_source: Dictionary = fixture_manifest.duplicate(true)
	policy_source["scenarios"][0]["policy"] = "missing_policy"
	check(policy_manifest.from_dictionary(policy_source).contains("unknown policy"), "manifest rejects unknown scenario policy")
	var default_manifest = _manifest_script.new()
	var default_source: Dictionary = fixture_manifest.duplicate(true)
	default_source["defaultPolicy"] = "missing_policy"
	check(default_manifest.from_dictionary(default_source).contains("Default policy"), "manifest rejects unknown default policy")
	var condition_manifest = _manifest_script.new()
	var condition_source: Dictionary = fixture_manifest.duplicate(true)
	condition_source["scenarios"][0]["condition"] = "bogus > 1"
	check(condition_manifest.from_dictionary(condition_source).contains("invalid condition"), "manifest rejects invalid scenario condition")
	var shape_manifest = _manifest_script.new()
	var shape_source: Dictionary = fixture_manifest.duplicate(true)
	shape_source["metrics"] = {}
	check(shape_manifest.from_dictionary(shape_source).contains("required"), "manifest rejects non-array metrics")

	var formatted: String = _json.encode({
		"whole": 1.0,
		"fraction": 0.70710678,
		"negativeZero": -0.0,
		"text": "a\"b\\c\n",
		"list": [1.0, 2.5, true, null],
	})
	check(
		formatted == "{\"whole\":1,\"fraction\":0.707107,\"negativeZero\":0,\"text\":\"a\\\"b\\\\c\\n\",\"list\":[1,2.5,true,null]}",
		"canonical json encode: " + formatted
	)
	check(is_equal_approx(_json.normalize_number(-0.0000001), 0.0), "normalize small negative to zero")

func _replay_metadata(manifest) -> Dictionary:
	return {
		"adapter": manifest.name,
		"protocolVersion": manifest.protocol_version,
		"observationSchemaVersion": manifest.observation_schema_version,
		"manifestHash": manifest.to_json().sha256_text(),
		"godotVersion": str(Engine.get_version_info().get("string", "")),
	}

func _create_adapter():
	var adapter = _adapter_script.new()
	adapter.name = "Adapter"
	return adapter

func _repeat(text: String, count: int) -> Array:
	var result := []
	for i in range(count):
		result.append(text)
	return result

func _trace_matches(left: PackedStringArray, right: PackedStringArray) -> bool:
	if left.size() != right.size():
		return false
	for i in range(left.size()):
		if left[i] != right[i]:
			return false
	return true

func _read_player_z(observation_json: String) -> float:
	var root = JSON.parse_string(observation_json)
	return float(root["player"]["z"])

func check(condition: bool, name: String) -> void:
	if not condition:
		_failures.append(name)
