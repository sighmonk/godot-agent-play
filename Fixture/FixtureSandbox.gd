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
		print("[FixtureSandbox] PASS adapter harness policies choices conditions replay repeated10 audit")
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
	check(manifest.scenarios.size() == 3, "manifest scenarios")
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
	var initial_root = JSON.parse_string(initial_json)
	check(
		typeof(initial.get("view", null)) == TYPE_DICTIONARY
		and typeof(initial_root) == TYPE_DICTIONARY
		and float(initial["view"]["playerX"]) == float(initial_root["player"]["x"])
		and float(initial["view"]["playerZ"]) == float(initial_root["player"]["z"])
		and float(initial["view"]["enemyX"]) == float(initial_root["enemy"]["x"])
		and float(initial["view"]["enemyZ"]) == float(initial_root["enemy"]["z"]),
		"observation view matches canonical JSON"
	)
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
	await _verify_policy_view(harness, adapter)
	await _verify_replay_round_trip(harness, adapter, manifest)
	await _verify_repeated_runs(harness, adapter)
	await _verify_choices(harness, adapter, manifest)
	await _verify_choice_validation()
	await _verify_scenario(harness, adapter, manifest, "idle-2s")
	await _verify_scenario(harness, adapter, manifest, "first-kill")
	await _verify_scenario(harness, adapter, manifest, "first-draft")
	_verify_conditions(manifest)
	_verify_core_rules(manifest)
	_verify_fuzz(adapter, manifest)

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
	check(harness.start(77) == "", "start determinism step_action run")
	var action_trace := PackedStringArray()
	for i in range(normalized.size()):
		await harness.step_action(normalized[i])
		action_trace.append(harness.trace[harness.trace.size() - 1])
	var action_final: String = str(harness.observe()["json"])
	harness.stop()
	action_trace.insert(0, batch_trace[0])
	check(action_final == batch_final, "step_action final observation matches batch")
	check(_trace_matches(batch_trace, action_trace), "step_action trace matches batch")

func _verify_policy_view(harness, adapter) -> void:
	check(harness.start(24301) == "", "start policy view run")
	var observation = harness.observe()
	var policy_result: Dictionary = adapter.create_policy("chase_attack", null)
	check(bool(policy_result.get("ok", false)), "policy view policy created")
	if bool(policy_result.get("ok", false)):
		var policy = policy_result["value"]
		var with_view: String = policy.decide(observation)
		var json_only := {
			"json": observation["json"],
			"numbers": observation["numbers"],
			"texts": observation["texts"],
		}
		var without_view: String = policy.decide(json_only)
		check(with_view == without_view, "policy decision matches JSON fallback")
	harness.stop()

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
		check(
			int(parsed_metadata.get("observationSchemaVersion", 0)) == manifest.observation_schema_version,
			"replay metadata observationSchemaVersion"
		)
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

func _verify_choices(harness, adapter, manifest) -> void:
	check(
		str(adapter.normalize_action("{\"choice\":0}").get("value", "")) \
			== "{\"moveX\":0,\"moveZ\":0,\"attack\":false,\"pause\":false,\"choice\":\"power\"}",
		"normalize draft choice by index"
	)
	check(
		str(adapter.normalize_action("{\"choice\":\"rapid\"}").get("value", "")) \
			== "{\"moveX\":0,\"moveZ\":0,\"attack\":false,\"pause\":false,\"choice\":\"rapid\"}",
		"normalize draft choice by id"
	)
	for invalid_choice in ["{\"choice\":2}", "{\"choice\":-1}", "{\"choice\":\"bogus\"}", "{\"choice\":true}", "{\"choice\":null}"]:
		var rejected: Dictionary = adapter.normalize_action(invalid_choice)
		check(not bool(rejected.get("ok", true)), "reject invalid draft choice: " + invalid_choice)

	check(harness.start(24301) == "", "start choice run")
	var policy_result: Dictionary = adapter.create_policy("chase_attack", null)
	check(bool(policy_result.get("ok", false)), "choice policy created")
	var policy = policy_result["value"]
	var observation = harness.observe()
	var steps := 0
	while steps < 120 and _choice_list(observation).is_empty():
		var normalized: Dictionary = adapter.normalize_action(policy.decide(observation))
		if not bool(normalized.get("ok", false)):
			check(false, "choice run action normalizes: " + str(normalized.get("error", "")))
			harness.stop()
			return
		var action_text := str(normalized["value"])
		observation = await harness.step_action(action_text)
		if observation == null:
			check(false, "choice run step: " + harness.last_error)
			harness.stop()
			return
		steps += 1
	check(steps < 120, "choice run reached draft")
	var choices := _choice_list(observation)
	check(choices.size() == 2, "draft exposes two choices: " + str(choices))
	check(str(observation["json"]).contains("\"choices\":"), "choices in canonical observation json")
	check(str(observation["texts"].get("state", "")) == "Draft", "draft state exposed")
	check(not bool(adapter.is_run_running()), "draft pauses run running gate")
	check(bool(adapter.is_run_active()), "draft keeps run active")

	var missing_choice := str(adapter.normalize_action(adapter.format_action(0, 0, false, false))["value"])
	var missing_observation = await harness.step_action(missing_choice)
	check(missing_observation != null, "action without choice leaves the draft pending: " + harness.last_error)
	if missing_observation != null:
		check(_choice_list(missing_observation).size() == 2, "draft choices remain without a pick")
		check(str(missing_observation["texts"].get("state", "")) == "Draft", "draft state remains without a pick")
		check(
			float(missing_observation["numbers"]["time"]) == float(observation["numbers"]["time"]),
			"simulation time stays frozen during a pending draft"
		)
		check(harness.tick == steps + 1, "timed-out draft action advances only the harness tick")
		observation = missing_observation
		steps += 1

	var id_choice := str(adapter.normalize_action(adapter.format_action(0, 0, false, false, "rapid"))["value"])
	check(id_choice.ends_with(",\"choice\":\"rapid\"}"), "canonical id choice action: " + id_choice)
	observation = await harness.step_action(id_choice)
	check(observation != null, "choose by id completes step: " + harness.last_error)
	if observation != null:
		check(_choice_list(observation).is_empty(), "choice cleared after pick")
		check(str(observation["texts"].get("state", "")) == "Running", "run resumes after draft pick")
	check(bool(adapter.is_run_running()), "adapter resumes running after draft pick")
	harness.stop()

	check(harness.start(24301) == "", "start choice index run")
	observation = harness.observe()
	steps = 0
	while steps < 120 and _choice_list(observation).is_empty():
		var normalized_move: Dictionary = adapter.normalize_action(policy.decide(observation))
		observation = await harness.step_action(str(normalized_move["value"]))
		if observation == null:
			check(false, "choice index run step: " + harness.last_error)
			harness.stop()
			return
		steps += 1
	check(not _choice_list(observation).is_empty(), "choice index run reached draft")
	var index_choice := str(adapter.normalize_action("{\"choice\":0}")["value"])
	observation = await harness.step_action(index_choice)
	check(observation != null, "choose by index completes step: " + harness.last_error)
	if observation != null:
		check(_choice_list(observation).is_empty(), "index choice cleared after pick")
		check(str(observation["texts"].get("state", "")) == "Running", "run resumes after index pick")
	harness.stop()

	check(harness.start(24301) == "", "start choice replay run")
	var replay_inputs := PackedStringArray()
	var replay_obs = harness.observe()
	steps = 0
	while steps < 120 and _choice_list(replay_obs).is_empty():
		var chase: Dictionary = adapter.normalize_action(policy.decide(replay_obs))
		replay_obs = await harness.step_action(str(chase["value"]))
		if replay_obs == null:
			break
		replay_inputs.append(str(chase["value"]))
		steps += 1
	var choice_action := str(adapter.normalize_action(adapter.format_action(0, 0, false, false, 0))["value"])
	replay_obs = await harness.step_action(choice_action)
	check(replay_obs != null, "choice replay pick step: " + harness.last_error)
	if replay_obs != null:
		replay_inputs.append(choice_action)
		var metadata := _replay_metadata(manifest)
		var replay_result: Dictionary = _replay_format.build(
			harness.seed_value,
			replay_inputs,
			harness.trace.duplicate(),
			metadata
		)
		check(bool(replay_result["ok"]), "choice replay builds: " + str(replay_result.get("error", "")))
		if bool(replay_result["ok"]):
			var parsed: Dictionary = _replay_format.parse(str(replay_result["replay"]))
			check(bool(parsed["ok"]), "choice replay parses: " + str(parsed.get("error", "")))
			if bool(parsed["ok"]):
				check(str(parsed["observations"][steps]).contains("\"choices\":"), "choice replay stores pending choices")
				check(str(parsed["inputs"][steps]).contains("\"choice\":\"power\""), "choice replay stores normalized choice")
				harness.stop()
				check(harness.start(int(parsed["seed"])) == "", "start choice replay verify run")
				await harness.step_actions(parsed["inputs"])
				check(
					harness.trace.size() == parsed["observations"].size()
					and _trace_matches(harness.trace, parsed["observations"]),
					"choice replay verifies byte-exact"
				)
	harness.stop()

	check(harness.start(24301) == "", "start unexpected choice run")
	var unexpected = await harness.step_action(index_choice)
	check(unexpected == null, "choice action rejected when no choice is pending")
	check(harness.last_error.contains("No choice is pending"), "unexpected choice error: " + harness.last_error)
	harness.stop()

func _choice_list(observation) -> Array:
	if observation == null or typeof(observation) != TYPE_DICTIONARY:
		return []
	var value = observation.get("choices", null)
	return value if typeof(value) == TYPE_ARRAY else []

func _verify_choice_validation() -> void:
	var probe := ChoicesProbeAdapter.new()
	probe.name = "ChoicesProbe"
	root.add_child(probe)
	var probe_harness = _harness_script.new()
	probe_harness.name = "ChoicesProbeHarness"
	probe_harness.record_trace = false
	root.add_child(probe_harness)
	probe_harness.configure(probe)
	for invalid_json in [
		"{\"choices\":\"nope\"}",
		"{\"choices\":[{}]}",
		"{\"choices\":[{\"id\":\"\"}]}",
		"{\"choices\":[{\"id\":\"a\"},{\"id\":\"a\"}]}",
		"{\"choices\":[{\"id\":\"a\",\"label\":5}]}",
		"{\"choices\":[{\"id\":true}]}",
	]:
		probe.json_text = invalid_json
		var error: String = probe_harness.start(1)
		check(
			error.contains("invalid observation"),
			"malformed observation choices rejected: " + invalid_json + " -> " + error
		)
		if probe_harness.is_running():
			probe_harness.stop()
	probe.json_text = "{\"tick\":0,\"note\":\"choices\",\"choices\":[{\"id\":\"a\"},{\"id\":\"b\",\"label\":\"Bee\"}]}"
	check(probe_harness.start(1) == "", "choice probe starts: " + probe_harness.last_error)
	var observed = probe_harness.observe()
	check(_choice_list(observed).size() == 2, "choice probe extracts choices")
	check(
		str(observed["choices"][1].get("label", "")) == "Bee",
		"choice probe normalizes options"
	)
	for invalid_action in ["{\"choice\":\"c\"}", "{\"choice\":2}", "{\"choice\":-1}", "{\"choice\":true}"]:
		var rejected = await probe_harness.step_action(invalid_action)
		check(rejected == null, "invalid pending choice action rejected: " + invalid_action)
		check(probe_harness.last_error != "", "invalid pending choice sets error: " + invalid_action)
		check(probe_harness.tick == 0, "invalid pending choice leaves tick: " + invalid_action)
	var picked = await probe_harness.step_action("{\"choice\":1}")
	check(picked != null, "valid pending choice index accepted: " + probe_harness.last_error)
	check(probe_harness.tick == 1, "valid choice action advances tick")
	probe_harness.stop()
	probe.json_text = "{\"tick\":0,\"choices\":[]}"
	check(probe_harness.start(1) == "", "empty choice probe starts: " + probe_harness.last_error)
	var no_pending = await probe_harness.step_action("{\"choice\":\"a\"}")
	check(no_pending == null, "choice action rejected when choices are empty")
	check(probe_harness.last_error.contains("No choice is pending"), "empty choices error: " + probe_harness.last_error)
	probe_harness.stop()
	root.remove_child(probe_harness)
	probe_harness.queue_free()
	await process_frame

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
	var has_tick_budget: bool = scenario["max_ticks"] != null
	var limit := 0
	if has_tick_budget:
		limit = int(scenario["max_ticks"])
	else:
		limit = int(ceil(float(scenario["timeout_ms"]) / 1000.0 * float(ticks_per_second)))
	while ticks <= limit:
		var met: bool = condition.evaluate(observation)
		check(condition.error_message == "", "scenario condition evaluates: " + scenario_id)
		if met:
			reached = true
			break
		if not bool(adapter.is_run_active()):
			break
		if not bool(adapter.is_run_running()) and _choice_list(observation).is_empty():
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
	if has_tick_budget:
		check(ticks <= limit, "scenario within tick budget: " + scenario_id)
	else:
		check(ticks < limit, "scenario within timeout: " + scenario_id)
	if scenario_id == "first-kill":
		check(float(observation["numbers"]["kills"]) >= 1.0, "first-kill defeated enemy")
	if scenario_id == "first-draft":
		check(float(observation["numbers"]["kills"]) >= 2.0, "first-draft continued past draft")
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
		+ "\"observationSchemaVersion\":" + str(manifest.observation_schema_version)
		+ ",\"manifestHash\":\"" + manifest_hash + "\","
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
			int(reparsed_metadata.get("observationSchemaVersion", 0)) == manifest.observation_schema_version,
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

func _verify_fuzz(adapter, manifest) -> void:
	_verify_json_fuzz()
	_verify_condition_fuzz(manifest)
	_verify_manifest_fuzz(adapter.get_manifest())
	_verify_replay_fuzz(manifest)
	_verify_action_normalization(adapter)

func _verify_json_fuzz() -> void:
	var rng := RandomNumberGenerator.new()
	rng.seed = 0x5EED01
	var characters := [34, 92, 8, 12, 10, 13, 9, 1, 2, 31, 32, 65, 122, 0x0105, 0x20AC, 0x1F600]
	for i in range(120):
		var text := ""
		var length := rng.randi_range(0, 16)
		for j in range(length):
			text += String.chr(int(characters[rng.randi_range(0, characters.size() - 1)]))
		var quoted: String = _json.quote(text)
		check(quoted.find("\n") < 0 and quoted.find("\t") < 0, "quoted strings escape control characters")
		var parsed: Dictionary = _json.parse_text(quoted)
		check(bool(parsed["ok"]) and str(parsed.get("value", null)) == text, "quoted string round-trips")
	var numbers := [
		-999999999.999999, -123456.789, -1.0, -0.000001, -0.0, 0.0,
		0.000001, 0.1, 0.70710678, 1.0, 123456.789, 999999999.999999,
	]
	for i in range(120):
		numbers.append(rng.randf_range(-999999999.0, 999999999.0))
	for value in numbers:
		var encoded: String = _json.number(float(value))
		var lowered := encoded.to_lower()
		check(not lowered.contains("nan") and not lowered.contains("inf"), "number encodes finitely: " + str(value))
		var parsed: Dictionary = _json.parse_text(encoded)
		check(bool(parsed["ok"]), "encoded number parses: " + encoded + " -> " + str(parsed.get("error", "")))
		if bool(parsed["ok"]):
			var round_trip: String = _json.number(float(parsed.get("value", 0.0)))
			check(round_trip == encoded, "number encoding is stable: " + encoded + " -> " + round_trip)
	check(_json.number(INF) == "0", "infinity encodes as zero")
	check(_json.number(NAN) == "0", "not-a-number encodes as zero")
	check(_json.number(-INF) == "0", "negative infinity encodes as zero")
	check(_json.encode({"a": INF, "b": NAN}) == "{\"a\":0,\"b\":0}", "canonical json encodes non-finite numbers as zero")
	var long_plain := "long-plain-value-0123456789".repeat(4)
	check(_json.quote(long_plain) == "\"" + long_plain + "\"", "long plain string quote")
	var long_escaped := ("a\"b\\c\n" + String.chr(1)).repeat(12)
	var long_parsed: Dictionary = _json.parse_text(_json.quote(long_escaped))
	check(
		bool(long_parsed["ok"]) and str(long_parsed.get("value", "")) == long_escaped,
		"long escaped string round-trips"
	)
	var long_slashes := "a\"b\\c".repeat(20)
	var slashes_parsed: Dictionary = _json.parse_text(_json.quote(long_slashes))
	check(
		bool(slashes_parsed["ok"]) and str(slashes_parsed.get("value", "")) == long_slashes,
		"long quoted string with escapes round-trips"
	)
	check(_json.has_non_finite_number(INF), "infinity detected as non-finite")
	check(_json.has_non_finite_number(NAN), "NaN detected as non-finite")
	check(_json.has_non_finite_number({"a": [1, {"b": -INF}]}), "nested non-finite number detected")
	check(not _json.has_non_finite_number({"a": [1, 2.5, "x", true, null]}), "finite json has no non-finite numbers")
	var duplicate: Dictionary = _json.parse_text("{\"a\":1,\"b\":2,\"a\":3}")
	check(bool(duplicate["ok"]), "duplicate-key JSON parses deterministically")
	var duplicate_value = duplicate.get("value", {})
	check(typeof(duplicate_value) == TYPE_DICTIONARY, "duplicate-key JSON yields an object")
	if typeof(duplicate_value) == TYPE_DICTIONARY:
		check(float(duplicate_value.get("a", 0.0)) == 3.0, "duplicate JSON keys keep the last value")
		check(duplicate_value.size() == 2, "duplicate JSON keys keep one entry")
	var invalid_texts := [
		"", "   ", "{", "{\"a\":", "{\"a\":1", "{\"a\":NaN}",
		"{\"a\":Infinity}", "{\"a\":-Infinity}", "[1,2", "\"unterminated", "tru", "1e",
		"{\"a\":1} trailing", "NaN", "Infinity", "-Infinity",
	]
	for invalid_text in invalid_texts:
		var result: Dictionary = _json.parse_text(str(invalid_text))
		check(not bool(result["ok"]) and str(result.get("error", "")) != "", "invalid JSON rejected: " + str(invalid_text))
	var deep_text := "[".repeat(3000) + "]".repeat(3000)
	var deep_result: Dictionary = _json.parse_text(deep_text)
	check(not bool(deep_result["ok"]), "deeply nested JSON rejected with an error")

func _verify_condition_fuzz(manifest) -> void:
	var metrics: Array = manifest.metrics
	var baseline: Dictionary = _condition_observation(metrics, 0)
	var second: Dictionary = _condition_observation(metrics, 1)
	var observations := [baseline, second]
	_expect_condition_error("empty", " \t\r\n ", metrics, "must not be empty")
	var nested_ok := "(".repeat(32) + "kills >= 1" + ")".repeat(32)
	var nested_condition = _condition_script.new()
	check(nested_condition.parse_text(nested_ok, metrics) == "", "condition allows 32 nesting levels")
	var nested_too_deep := "(".repeat(33) + "kills >= 1" + ")".repeat(33)
	_expect_condition_error("33 nesting levels", nested_too_deep, metrics, "nested deeper than 32")
	var failed_parse = _condition_script.new()
	check(failed_parse.parse_text("kills >= 1 trailing", metrics) != "", "trailing condition token is rejected")
	check(not failed_parse.evaluate(baseline), "condition with a parse error does not evaluate")
	var huge_nesting := "(".repeat(5000) + "kills >= 1" + ")".repeat(5000)
	var huge_condition = _condition_script.new()
	var huge_start := Time.get_ticks_msec()
	var huge_error: String = huge_condition.parse_text(huge_nesting, metrics)
	check(huge_error.contains("nested deeper than 32"), "deeply nested condition rejected: " + huge_error)
	check(Time.get_ticks_msec() - huge_start < 2000, "deeply nested condition rejection stays bounded")
	for text in ["state == \"Running", "state == 'Paused", "state == \"", "state == '"]:
		_expect_condition_error("unterminated string", text, metrics, "Unterminated string literal")
	var overflow_number := "9".repeat(400)
	_expect_condition_error("positive numeric overflow", "kills > " + overflow_number, metrics, "Invalid number")
	_expect_condition_error("negative numeric overflow", "kills > -" + overflow_number, metrics, "Invalid number")
	for text in ["kills > NaN", "kills > Infinity", "kills > nan", "kills > inf"]:
		_expect_condition_error("non-finite literal " + text, text, metrics, "requires a number")
	_expect_condition_error("negative infinity literal", "kills > -Infinity", metrics, "Unexpected character")
	for text in ["kills > 1e5", "kills > 1E5", "kills > .5", "kills > 1.", "kills > --1"]:
		_expect_condition_error("invalid number " + text, text, metrics, "")
	_expect_condition_error("duplicate metric case-insensitive", "kills >= 1", [
		{"name": "kills", "kind": "number"},
		{"name": "KILLS", "kind": "number"},
	], "Duplicate metric")
	_expect_condition_error("metric entry not object", "kills >= 1", [null], "Every metric must have a name")
	_expect_condition_error("metric entry missing name", "kills >= 1", [{}], "Every metric must have a name")
	_expect_condition_error("metric entry blank name", "kills >= 1", [{"name": "  ", "kind": "number"}], "Every metric must have a name")
	var unicode_metrics := [
		{"name": "gracz_żółć", "kind": "number"},
		{"name": "stan", "kind": "text"},
	]
	var unicode_condition = _condition_script.new()
	var unicode_error: String = unicode_condition.parse_text(
		"gracz_żółć >= 1.5 and stan == \"ŻÓŁW\"",
		unicode_metrics
	)
	check(unicode_error == "", "unicode condition parses: " + unicode_error)
	if unicode_error == "":
		check(unicode_condition.evaluate({
			"numbers": {"gracz_żółć": 2.0},
			"texts": {"stan": "żółw"},
		}), "unicode condition evaluates case-insensitively")
		var emoji_condition = _condition_script.new()
		check(emoji_condition.parse_text("stan == '🐢 ok'", unicode_metrics) == "", "emoji string literal parses")
		check(emoji_condition.evaluate({
			"numbers": {},
			"texts": {"stan": "🐢 OK"},
		}), "emoji string literal evaluates case-insensitively")
	var nbsp_condition = _condition_script.new()
	var nbsp_error: String = nbsp_condition.parse_text("kills" + String.chr(160) + ">= 1", metrics)
	check(nbsp_error != "", "non-breaking space is rejected as an unexpected character")
	var rng := RandomNumberGenerator.new()
	rng.seed = 0x5EED11
	for i in range(120):
		var tree := _random_condition_node(rng, metrics, rng.randi_range(0, 4))
		var text := _render_condition_node(tree)
		var condition = _condition_script.new()
		var parse_error: String = condition.parse_text(text, metrics)
		check(parse_error == "", "fuzz condition parses: " + text + " -> " + parse_error)
		if parse_error != "":
			continue
		for observation in observations:
			var expected := _evaluate_condition_node(tree, observation)
			var actual: bool = condition.evaluate(observation)
			check(condition.error_message == "", "fuzz condition evaluates cleanly: " + text + " " + condition.error_message)
			check(actual == expected, "fuzz condition matches generated tree: " + text)
		var variant_text := _condition_text_variant(text, rng)
		var variant_condition = _condition_script.new()
		var variant_error: String = variant_condition.parse_text(variant_text, metrics)
		check(variant_error == "", "whitespace/case variant parses: " + variant_text + " -> " + variant_error)
		if variant_error == "":
			check(
				variant_condition.evaluate(baseline) == _evaluate_condition_node(tree, baseline),
				"whitespace/case variant preserves semantics: " + variant_text
			)
		var wrapped = _condition_script.new()
		check(wrapped.parse_text("(" + text + ")", metrics) == "", "parenthesized condition parses: " + text)
	var token_strings := [
		"kills", "state", "time", " ", " ", "(", ")", " and ", " or ", " AND ", " OR ",
		">=", ">", "<=", "<", "==", "!=", "=", "!", "\"Running\"", "'Paused'", "\"", "'",
		"1", "-2", "0.5", "1.", ".5", "1e9", "NaN", "Infinity", "-Infinity", "ą",
		"żółć", "\t", "\n", "\\", "\\\"", ",", ".", "_", "and", "or",
	]
	var alphabet := "abcxyzKILLS0123456789().,!<>=\"' \\\t\nąęć"
	var parsed_mutations := 0
	for i in range(300):
		var mutated := ""
		var token_count := rng.randi_range(0, 12)
		for j in range(token_count):
			if rng.randi_range(0, 2) == 0:
				mutated += str(token_strings[rng.randi_range(0, token_strings.size() - 1)])
			else:
				mutated += str(alphabet[rng.randi_range(0, alphabet.length() - 1)])
		var condition = _condition_script.new()
		var error: String = condition.parse_text(mutated, metrics)
		if error == "":
			parsed_mutations += 1
			condition.evaluate(baseline)
			check(condition.error_message == "", "random token condition evaluates cleanly: " + mutated)
		else:
			check(not condition.evaluate(baseline), "rejected condition does not evaluate: " + mutated)
	var bases := [
		"kills >= 1",
		"state == \"Running\"",
		"(kills >= 1 and time < 2) or state != Paused",
		"kills >= 0 and (time <= 1.5 or state == 'running')",
		"distance > 0.5 and enemyHealth < 30 and tick >= 1",
	]
	for base in bases:
		for i in range(20):
			var mutated_base := _mutate_text(rng, str(base), 1, 3, alphabet)
			var condition = _condition_script.new()
			var error: String = condition.parse_text(mutated_base, metrics)
			if error == "":
				condition.evaluate(baseline)
				check(condition.error_message == "", "mutated condition evaluates cleanly: " + mutated_base)
			else:
				check(not condition.evaluate(baseline), "mutated rejected condition does not evaluate: " + mutated_base)
	var number_condition = _condition_script.new()
	check(number_condition.parse_text("kills >= 1", metrics) == "", "numeric observation test condition parses")
	for bad_number in [[1], {"a": 1}, null, "abc", "1", true, INF, NAN]:
		var result: bool = number_condition.evaluate({
			"numbers": {"kills": bad_number},
			"texts": {"state": "Running"},
		})
		check(not result, "malformed numeric observation metric evaluates false: " + str(bad_number))
		check(number_condition.error_message != "", "malformed numeric observation metric sets error: " + str(bad_number))
	check(
		number_condition.evaluate({"numbers": {"kills": 5}, "texts": {"state": "Running"}})
		and number_condition.error_message == "",
		"integer observation metric is accepted"
	)
	var text_condition = _condition_script.new()
	check(text_condition.parse_text("state == Running", metrics) == "", "text observation test condition parses")
	for bad_text in [["Running"], {"a": 1}, null, 5, true]:
		var result: bool = text_condition.evaluate({
			"numbers": {"kills": 0.0},
			"texts": {"state": bad_text},
		})
		check(not result, "malformed text observation metric evaluates false: " + str(bad_text))
		check(text_condition.error_message != "", "malformed text observation metric sets error: " + str(bad_text))
	check(not text_condition.evaluate({"numbers": {}, "texts": []}), "non-object texts mapping is rejected")
	check(text_condition.error_message != "", "non-object texts mapping sets error")
	check(not number_condition.evaluate({"numbers": [], "texts": {}}), "non-object numbers mapping is rejected")
	check(number_condition.error_message != "", "non-object numbers mapping sets error")

func _verify_manifest_fuzz(fixture_source: Dictionary) -> void:
	for value in [[], "text", 42, true, null]:
		_expect_manifest_error("non-object source " + str(value), value, "JSON object")
	for value in [0, 2, -1, 1.5, "1", true, INF, NAN]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["protocolVersion"] = value
		_expect_manifest_error("protocolVersion " + str(value), source, "protocolVersion")
	for value in [0, -1, 1.5, "1", true, INF, NAN]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["observationSchemaVersion"] = value
		_expect_manifest_error("observationSchemaVersion " + str(value), source, "observationSchemaVersion")
	for field in ["name", "description"]:
		for value in ["", "   ", 5, null, [], true]:
			var source: Dictionary = fixture_source.duplicate(true)
			source[field] = value
			_expect_manifest_error("%s %s" % [field, str(value)], source, str(field))
	for value in [null, [], "x", 5, true]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["actionSchema"] = value
		_expect_manifest_error("actionSchema " + str(value), source, "actionSchema")
	for value in [[], "x", 5, true]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["observationSchema"] = value
		_expect_manifest_error("observationSchema " + str(value), source, "observationSchema")
	var missing_observation_schema: Dictionary = fixture_source.duplicate(true)
	missing_observation_schema.erase("observationSchema")
	_expect_manifest_valid("missing optional observationSchema", missing_observation_schema)
	for field in ["metrics", "policies", "scenarios"]:
		for value in [{}, "x", 5, null]:
			var source: Dictionary = fixture_source.duplicate(true)
			source[str(field)] = value
			_expect_manifest_error("%s %s" % [str(field), str(value)], source, "metrics, policies and scenarios")
		var missing: Dictionary = fixture_source.duplicate(true)
		missing.erase(str(field))
		_expect_manifest_error("missing " + str(field), missing, "metrics, policies and scenarios")
	var empty_source := {
		"protocolVersion": 1,
		"name": "empty",
		"description": "Empty manifest.",
		"actionSchema": {},
		"metrics": [],
		"policies": [],
		"scenarios": [],
	}
	_expect_manifest_valid("empty arrays", empty_source)
	for bad_entry in [null, "x", 5, []]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["metrics"] = [bad_entry]
		_expect_manifest_error("bad metric entry " + str(bad_entry), source, "metrics must not contain null")
		source = fixture_source.duplicate(true)
		source["policies"] = [bad_entry]
		_expect_manifest_error("bad policy entry " + str(bad_entry), source, "policies must not contain null")
		source = fixture_source.duplicate(true)
		source["scenarios"] = [bad_entry]
		_expect_manifest_error("bad scenario entry " + str(bad_entry), source, "scenarios must not contain null")
	for value in [null, 5, "", "   "]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["metrics"] = [{"name": value, "kind": "number", "description": "Metric."}]
		_expect_manifest_error("metric name " + str(value), source, "Metric name")
	for value in ["1x", "bad name", "bad-name", "a.b", "a/b"]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["metrics"] = [{"name": value, "kind": "number", "description": "Metric."}]
		_expect_manifest_error("invalid metric identifier " + str(value), source, "identifier")
	for value in ["and", "or", "AND", "Or"]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["metrics"] = [{"name": value, "kind": "number", "description": "Metric."}]
		_expect_manifest_error("reserved metric name " + str(value), source, "reserved condition keyword")
	var duplicate_metric: Dictionary = fixture_source.duplicate(true)
	duplicate_metric["metrics"].append({"name": "KILLS", "kind": "number", "description": "Duplicate."})
	_expect_manifest_error("duplicate metric case-insensitive", duplicate_metric, "Duplicate metric")
	for value in [null, 5, "number ", "Number", "bool", ""]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["metrics"][0]["kind"] = value
		_expect_manifest_error("metric kind " + str(value), source, "unknown kind")
	for value in [null, 5, "", "   "]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["metrics"][0]["description"] = value
		_expect_manifest_error("metric description " + str(value), source, "description must be a non-empty string")
	var unicode_metric: Dictionary = fixture_source.duplicate(true)
	unicode_metric["metrics"].append({"name": "gracz_żółć", "kind": "number", "description": "Unicode metric."})
	_expect_manifest_valid("unicode metric identifier", unicode_metric)
	for value in [null, 5, "", "   "]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["policies"] = [{"name": value, "description": "Policy."}]
		_expect_manifest_error("policy name " + str(value), source, "Policy name")
	var duplicate_policy: Dictionary = fixture_source.duplicate(true)
	duplicate_policy["policies"].append({"name": "IDLE", "description": "Duplicate."})
	_expect_manifest_error("duplicate policy case-insensitive", duplicate_policy, "Duplicate policy")
	for value in [null, 5, "", "   "]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["policies"] = [{"name": "idle", "description": "Policy."}]
		source["policies"][0]["description"] = value
		_expect_manifest_error("policy description " + str(value), source, "description must be a non-empty string")
	for value in [[], "x", 5, true]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["policies"][0]["optionsSchema"] = value
		_expect_manifest_error("policy optionsSchema " + str(value), source, "optionsSchema must be a JSON object")
	var null_options_policy: Dictionary = fixture_source.duplicate(true)
	null_options_policy["policies"][0]["optionsSchema"] = null
	_expect_manifest_valid("null policy optionsSchema", null_options_policy)
	for value in [5, true, [], {}]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["defaultPolicy"] = value
		_expect_manifest_error("defaultPolicy " + str(value), source, "defaultPolicy must be a string or null")
	var unknown_default: Dictionary = fixture_source.duplicate(true)
	unknown_default["defaultPolicy"] = "missing_policy"
	_expect_manifest_error("unknown defaultPolicy", unknown_default, "Default policy")
	var upper_default: Dictionary = fixture_source.duplicate(true)
	upper_default["defaultPolicy"] = "IDLE"
	_expect_manifest_valid("case-insensitive defaultPolicy", upper_default)
	var blank_default: Dictionary = fixture_source.duplicate(true)
	blank_default["defaultPolicy"] = "   "
	_expect_manifest_valid("blank defaultPolicy treated as null", blank_default)
	for value in [null, 5, "", "   "]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["scenarios"][0]["id"] = value
		_expect_manifest_error("scenario id " + str(value), source, "Scenario id")
	var duplicate_scenario: Dictionary = fixture_source.duplicate(true)
	var duplicated: Dictionary = duplicate_scenario["scenarios"][0].duplicate(true)
	duplicated["id"] = "IDLE-2S"
	duplicate_scenario["scenarios"].append(duplicated)
	_expect_manifest_error("duplicate scenario id case-insensitive", duplicate_scenario, "Duplicate scenario id")
	for value in [null, 5, "", "   "]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["scenarios"][0]["description"] = value
		_expect_manifest_error("scenario description " + str(value), source, "description must be a non-empty string")
	for value in [null, 5, "", "   "]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["scenarios"][0]["policy"] = value
		_expect_manifest_error("scenario policy " + str(value), source, "policy must be a non-empty string")
	var unknown_scenario_policy: Dictionary = fixture_source.duplicate(true)
	unknown_scenario_policy["scenarios"][0]["policy"] = "missing_policy"
	_expect_manifest_error("scenario unknown policy", unknown_scenario_policy, "unknown policy")
	var upper_scenario_policy: Dictionary = fixture_source.duplicate(true)
	upper_scenario_policy["scenarios"][0]["policy"] = "IDLE"
	_expect_manifest_valid("case-insensitive scenario policy", upper_scenario_policy)
	for value in [null, 99, 60001, 100.5, "1000", true, INF, NAN]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["scenarios"][0]["timeoutMs"] = value
		_expect_manifest_error("scenario timeoutMs " + str(value), source, "timeoutMs must be between")
	for value in [100, 60000]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["scenarios"][0]["timeoutMs"] = value
		_expect_manifest_valid("scenario timeoutMs boundary " + str(value), source)
	for value in [0, -1, 36001, 1.5, "600", true, INF, NAN]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["scenarios"][0]["maxTicks"] = value
		_expect_manifest_error("scenario maxTicks " + str(value), source, "maxTicks must be between 1 and 36000")
	for value in [1, 600, 7200, 36000]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["scenarios"][0]["maxTicks"] = value
		_expect_manifest_valid("scenario maxTicks boundary " + str(value), source)
	var tick_only_scenario: Dictionary = fixture_source.duplicate(true)
	tick_only_scenario["scenarios"][0].erase("timeoutMs")
	tick_only_scenario["scenarios"][0]["maxTicks"] = 600
	_expect_manifest_valid("scenario maxTicks without timeoutMs", tick_only_scenario)
	var missing_limits_scenario: Dictionary = fixture_source.duplicate(true)
	missing_limits_scenario["scenarios"][0].erase("timeoutMs")
	_expect_manifest_error("scenario without timeoutMs or maxTicks", missing_limits_scenario, "timeoutMs must be between")
	var null_timeout_with_ticks: Dictionary = fixture_source.duplicate(true)
	null_timeout_with_ticks["scenarios"][0]["timeoutMs"] = null
	null_timeout_with_ticks["scenarios"][0]["maxTicks"] = 600
	_expect_manifest_valid("scenario null timeoutMs with maxTicks", null_timeout_with_ticks)
	for value in [null, 5, "", "   "]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["scenarios"][0]["condition"] = value
		_expect_manifest_error("scenario condition " + str(value), source, "invalid condition")
	for value in ["kills >=", "bogus > 1", "(".repeat(33) + "kills >= 1" + ")".repeat(33)]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["scenarios"][0]["condition"] = value
		_expect_manifest_error("scenario invalid condition " + value, source, "invalid condition")
	for value in [null, -1, -0.5, 1.5, "1", true, 9007199254740992, INF, NAN]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["scenarios"][0]["seed"] = value
		_expect_manifest_error("scenario seed " + str(value), source, "seed must be a non-negative integer")
	for value in [0, 9007199254740991]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["scenarios"][0]["seed"] = value
		_expect_manifest_valid("scenario seed boundary " + str(value), source)
	for value in [[], "x", 5, true]:
		var source: Dictionary = fixture_source.duplicate(true)
		source["scenarios"][0]["options"] = value
		_expect_manifest_error("scenario options " + str(value), source, "options must be a JSON object")
	var null_scenario_options: Dictionary = fixture_source.duplicate(true)
	null_scenario_options["scenarios"][0]["options"] = null
	_expect_manifest_valid("null scenario options", null_scenario_options)
	var reusable = _manifest_script.new()
	check(reusable.from_dictionary(fixture_source) == "", "reusable manifest accepts fixture")
	var invalid_reuse: Dictionary = fixture_source.duplicate(true)
	invalid_reuse["name"] = ""
	check(reusable.from_dictionary(invalid_reuse) != "", "reusable manifest rejects invalid source")
	check(reusable.name == "" and reusable.scenarios.is_empty(), "reusable manifest resets state before validating")
	check(reusable.from_dictionary(fixture_source) == "" and reusable.name == "fixture", "reusable manifest accepts fixture again")
	var rng := RandomNumberGenerator.new()
	rng.seed = 0x5EED02
	var valid_count := 0
	for i in range(160):
		var mutated: Dictionary = _mutate_manifest(rng, fixture_source)
		var first = _manifest_script.new()
		var first_error: String = first.from_dictionary(mutated)
		var second = _manifest_script.new()
		var second_error: String = second.from_dictionary(mutated)
		check(first_error == second_error, "manifest validation deterministic: '" + first_error + "' vs '" + second_error + "'")
		if first_error == "":
			valid_count += 1
			var first_json: String = first.to_json()
			var parsed = JSON.parse_string(first_json)
			check(typeof(parsed) == TYPE_DICTIONARY, "fuzzed valid manifest emits JSON")
			var third = _manifest_script.new()
			var third_error: String = third.from_dictionary(parsed)
			check(third_error == "", "fuzzed valid manifest round-trips: " + third_error)
			if third_error == "":
				check(third.to_json() == first_json, "fuzzed manifest canonical JSON round-trips")
			var scenarios_json = JSON.parse_string(first.scenarios_json())
			check(
				typeof(scenarios_json) == TYPE_ARRAY and scenarios_json.size() == first.scenarios.size(),
				"fuzzed manifest scenarios JSON mirrors scenarios"
			)
	check(valid_count > 0, "manifest fuzz produced valid manifests")

func _verify_replay_fuzz(manifest) -> void:
	var metadata := _replay_metadata(manifest)
	var manifest_hash := str(metadata["manifestHash"])
	var minimal_metadata := {
		"adapter": "fixture",
		"protocolVersion": 1,
		"observationSchemaVersion": 1,
		"manifestHash": manifest_hash,
	}
	var empty_inputs := PackedStringArray()
	var one_observation := PackedStringArray(["{}"])
	_expect_replay_error("missing metadata", _replay_format.build(1, empty_inputs, one_observation, null), "metadata")
	_expect_replay_error("non-object metadata", _replay_format.build(1, empty_inputs, one_observation, []), "metadata")
	for key in ["adapter", "protocolVersion", "observationSchemaVersion", "manifestHash"]:
		var missing_metadata_field: Dictionary = minimal_metadata.duplicate(true)
		missing_metadata_field.erase(str(key))
		_expect_replay_error(
			"metadata missing " + str(key),
			_replay_format.build(1, empty_inputs, one_observation, missing_metadata_field),
			str(key)
		)
	var bad_metadata_values := {
		"adapter": [null, 5, "", "   ", []],
		"protocolVersion": [null, 0, -1, 1.5, "1", true, INF, NAN],
		"observationSchemaVersion": [null, 0, -1, 1.5, "1", true, INF, NAN],
		"manifestHash": [null, 5, "", "   ", []],
		"godotVersion": [null, 5, "", "   ", []],
	}
	for key in bad_metadata_values.keys():
		var values: Array = bad_metadata_values[key]
		for value in values:
			var bad_metadata: Dictionary = minimal_metadata.duplicate(true)
			bad_metadata[str(key)] = value
			_expect_replay_error(
				"metadata %s %s" % [str(key), str(value)],
				_replay_format.build(1, empty_inputs, one_observation, bad_metadata),
				str(key)
			)
	var unknown_metadata: Dictionary = minimal_metadata.duplicate(true)
	unknown_metadata["extra"] = true
	_expect_replay_error(
		"metadata unknown field",
		_replay_format.build(1, empty_inputs, one_observation, unknown_metadata),
		"unknown field"
	)
	_expect_replay_error("negative seed", _replay_format.build(-1, empty_inputs, one_observation, metadata), "seed")
	_expect_replay_error(
		"oversized seed",
		_replay_format.build(9007199254740992, empty_inputs, one_observation, metadata),
		"seed"
	)
	_expect_replay_error("non-array inputs", _replay_format.build(1, "abc", one_observation, metadata), "inputs")
	_expect_replay_error("non-array observations", _replay_format.build(1, empty_inputs, "abc", metadata), "observations")
	_expect_replay_error(
		"missing observation",
		_replay_format.build(1, empty_inputs, PackedStringArray(), metadata),
		"observation"
	)
	_expect_replay_error(
		"extra observation",
		_replay_format.build(1, empty_inputs, PackedStringArray(["{}", "{}"]), metadata),
		"observation"
	)
	_expect_replay_error(
		"input without matching observation",
		_replay_format.build(1, PackedStringArray(["{}"]), one_observation, metadata),
		"observation"
	)
	var invalid_entries: Array = [
		"", "   ", "null", "[]", "42", "\"text\"", "true", "{not json", "{\"a\":1", "{\"a\":NaN}",
		"{\"a\":Infinity}", null, 42, [], {},
	]
	for bad_entry in invalid_entries:
		_expect_replay_error(
			"input entry " + str(bad_entry),
			_replay_format.build(1, [bad_entry], PackedStringArray(["{}", "{}"]), metadata),
			"Input 0"
		)
		_expect_replay_error(
			"observation entry " + str(bad_entry),
			_replay_format.build(1, empty_inputs, [bad_entry], metadata),
			"Observation 0"
		)
	_expect_replay_error(
		"non-finite input",
		_replay_format.build(
			1,
			PackedStringArray(["{\"moveX\":1e999}"]),
			PackedStringArray(["{}", "{}"]),
			metadata
		),
		"finite numbers"
	)
	var too_many_inputs := PackedStringArray()
	var too_many_observations := PackedStringArray()
	for i in range(36001):
		too_many_inputs.append("")
	for i in range(36002):
		too_many_observations.append("")
	_expect_replay_error(
		"oversized build",
		_replay_format.build(1, too_many_inputs, too_many_observations, metadata),
		"at most 36000"
	)
	var max_inputs := PackedStringArray()
	var max_observations := PackedStringArray()
	for i in range(36000):
		max_inputs.append("{\"a\":0}")
	for i in range(36001):
		max_observations.append("{}")
	var max_built: Dictionary = _replay_format.build(0, max_inputs, max_observations, metadata)
	check(bool(max_built["ok"]), "replay build accepts the 36000 tick limit")
	if bool(max_built["ok"]):
		var max_parsed: Dictionary = _replay_format.parse(str(max_built.get("replay", "")))
		check(
			bool(max_parsed["ok"])
			and int(max_parsed.get("schemaVersion", 0)) == 2
			and max_parsed.get("inputs", PackedStringArray()).size() == 36000
			and max_parsed.get("observations", PackedStringArray()).size() == 36001,
			"replay parse accepts the 36000 tick limit"
		)
	for text in ["", "   ", "not json", "{", "[]", "\"text\"", "42", "null", "true"]:
		var parsed: Dictionary = _replay_format.parse(text)
		check(not bool(parsed["ok"]) and str(parsed.get("error", "")) != "", "replay rejects invalid JSON/root: " + text)
	for value in [null, 42, [], {}]:
		var parsed: Dictionary = _replay_format.parse(value)
		check(not bool(parsed["ok"]) and str(parsed.get("error", "")) != "", "replay rejects non-string " + str(value))
	_expect_replay_error("non-finite observation", _replay_format.parse(
		"{\"schemaVersion\":1,\"seed\":1,\"ticks\":0,\"inputs\":[],\"observations\":[{\"x\":1e999}]}"
	), "finite numbers")
	var v2_base := {
		"schemaVersion": 2,
		"metadata": minimal_metadata.duplicate(true),
		"seed": 1,
		"ticks": 0,
		"inputs": [],
		"observations": [{}],
	}
	var v2_parsed: Dictionary = _replay_format.parse(_json.encode(v2_base))
	check(
		bool(v2_parsed["ok"]) and int(v2_parsed.get("schemaVersion", 0)) == 2,
		"v2 replay with metadata parses: " + str(v2_parsed.get("error", ""))
	)
	if bool(v2_parsed["ok"]):
		var v2_metadata = v2_parsed.get("metadata", null)
		check(typeof(v2_metadata) == TYPE_DICTIONARY, "v2 replay metadata is an object")
		if typeof(v2_metadata) == TYPE_DICTIONARY:
			check(str(v2_metadata.get("adapter", "")) == "fixture", "v2 replay metadata adapter")
			check(str(v2_metadata.get("manifestHash", "")) == manifest_hash, "v2 replay metadata manifestHash")
	var v2_missing_metadata: Dictionary = v2_base.duplicate(true)
	v2_missing_metadata.erase("metadata")
	_expect_replay_error(
		"v2 missing metadata",
		_replay_format.parse(_json.encode(v2_missing_metadata)),
		"metadata"
	)
	var v2_non_object_metadata: Dictionary = v2_base.duplicate(true)
	v2_non_object_metadata["metadata"] = []
	_expect_replay_error(
		"v2 non-object metadata",
		_replay_format.parse(_json.encode(v2_non_object_metadata)),
		"metadata"
	)
	var v2_unknown_metadata: Dictionary = v2_base.duplicate(true)
	var v2_metadata_extra: Dictionary = minimal_metadata.duplicate(true)
	v2_metadata_extra["extra"] = true
	v2_unknown_metadata["metadata"] = v2_metadata_extra
	_expect_replay_error(
		"v2 unknown metadata field",
		_replay_format.parse(_json.encode(v2_unknown_metadata)),
		"unknown field"
	)
	var v2_unknown_envelope: Dictionary = v2_base.duplicate(true)
	v2_unknown_envelope["extra"] = true
	_expect_replay_error(
		"v2 unknown envelope field",
		_replay_format.parse(_json.encode(v2_unknown_envelope)),
		"unknown field"
	)
	var v1_with_metadata: Dictionary = v2_base.duplicate(true)
	v1_with_metadata["schemaVersion"] = 1
	_expect_replay_error(
		"v1 with metadata",
		_replay_format.parse(_json.encode(v1_with_metadata)),
		"unknown field"
	)
	for key in ["adapter", "protocolVersion", "observationSchemaVersion", "manifestHash"]:
		var v2_bad_metadata: Dictionary = v2_base.duplicate(true)
		var broken_metadata: Dictionary = minimal_metadata.duplicate(true)
		broken_metadata.erase(str(key))
		v2_bad_metadata["metadata"] = broken_metadata
		_expect_replay_error(
			"v2 parse metadata missing " + str(key),
			_replay_format.parse(_json.encode(v2_bad_metadata)),
			str(key)
		)
	var base := {"schemaVersion": 1, "seed": 1, "ticks": 0, "inputs": [], "observations": [{}]}
	for value in [null, "1", 1.5, true, 0, 2, 3, -1]:
		var source: Dictionary = base.duplicate(true)
		source["schemaVersion"] = value
		_expect_replay_error(
			"schemaVersion " + str(value),
			_replay_format.parse(_json.encode(source)),
			"schemaVersion"
		)
	var missing_schema: Dictionary = base.duplicate(true)
	missing_schema.erase("schemaVersion")
	_expect_replay_error("missing schemaVersion", _replay_format.parse(_json.encode(missing_schema)), "schemaVersion")
	for value in [null, -1, 1.5, "1", true, 9007199254740992]:
		var source: Dictionary = base.duplicate(true)
		source["seed"] = value
		_expect_replay_error("seed " + str(value), _replay_format.parse(_json.encode(source)), "seed")
	var missing_seed: Dictionary = base.duplicate(true)
	missing_seed.erase("seed")
	_expect_replay_error("missing seed", _replay_format.parse(_json.encode(missing_seed)), "seed")
	for key in ["inputs", "observations"]:
		for value in [null, {}, "x", 5]:
			var source: Dictionary = base.duplicate(true)
			source[str(key)] = value
			_expect_replay_error("%s %s" % [str(key), str(value)], _replay_format.parse(_json.encode(source)), "array")
		var missing: Dictionary = base.duplicate(true)
		missing.erase(str(key))
		_expect_replay_error("missing " + str(key), _replay_format.parse(_json.encode(missing)), "array")
	for value in [null, "0", 0.5, true, -1]:
		var source: Dictionary = base.duplicate(true)
		source["ticks"] = value
		_expect_replay_error("ticks " + str(value), _replay_format.parse(_json.encode(source)), "ticks")
	var mismatched_ticks: Dictionary = base.duplicate(true)
	mismatched_ticks["ticks"] = 1
	_expect_replay_error("ticks mismatch", _replay_format.parse(_json.encode(mismatched_ticks)), "ticks")
	var missing_ticks: Dictionary = base.duplicate(true)
	missing_ticks.erase("ticks")
	_expect_replay_error("missing ticks", _replay_format.parse(_json.encode(missing_ticks)), "ticks")
	var count_source: Dictionary = base.duplicate(true)
	count_source["observations"] = []
	_expect_replay_error("too few observations", _replay_format.parse(_json.encode(count_source)), "expected")
	count_source = base.duplicate(true)
	count_source["observations"] = [{}, {}]
	_expect_replay_error("too many observations", _replay_format.parse(_json.encode(count_source)), "expected")
	count_source = base.duplicate(true)
	count_source["inputs"] = [{}]
	count_source["ticks"] = 1
	count_source["observations"] = [{}]
	_expect_replay_error("count mismatch", _replay_format.parse(_json.encode(count_source)), "expected")
	for key in ["inputs", "observations"]:
		for bad in [null, [], "x", 1, true]:
			var source: Dictionary = base.duplicate(true)
			if str(key) == "inputs":
				source["inputs"] = [bad]
				source["ticks"] = 1
				source["observations"] = [{}, {}]
			else:
				source["observations"] = [bad]
			_expect_replay_error(
				"%s entry %s" % [str(key), str(bad)],
				_replay_format.parse(_json.encode(source)),
				"JSON objects"
			)
	var deep_entry := "{\"a\":".repeat(3000) + "1" + "}".repeat(3000)
	var deep_replay := (
		"{\"schemaVersion\":1,\"seed\":1,\"ticks\":0,\"inputs\":[],\"observations\":["
		+ deep_entry + "]}"
	)
	var deep_result: Dictionary = _replay_format.parse(deep_replay)
	check(
		not bool(deep_result["ok"]) and str(deep_result.get("error", "")).contains("not valid JSON"),
		"replay rejects deeply nested entries with an error"
	)
	var duplicate_replay := (
		"{\"schemaVersion\":1,\"schemaVersion\":1,\"seed\":-1,\"seed\":2,\"ticks\":0,"
		+ "\"ticks\":0,\"inputs\":[],\"observations\":[{}]}"
	)
	var duplicate_result: Dictionary = _replay_format.parse(duplicate_replay)
	check(
		bool(duplicate_result["ok"]) and int(duplicate_result.get("seed", -1)) == 2,
		"replay duplicate keys keep the last value"
	)
	var duplicate_bad := (
		"{\"schemaVersion\":1,\"seed\":2,\"seed\":-1,\"ticks\":0,\"inputs\":[],\"observations\":[{}]}"
	)
	_expect_replay_error("duplicate seed last invalid", _replay_format.parse(duplicate_bad), "seed")
	var oversized_inputs := PackedStringArray()
	var oversized_observations := PackedStringArray()
	for i in range(36001):
		oversized_inputs.append("{}")
	for i in range(36002):
		oversized_observations.append("{}")
	var oversized_text := (
		"{\"schemaVersion\":1,\"seed\":1,\"ticks\":36001,\"inputs\":["
		+ ",".join(oversized_inputs) + "],\"observations\":[" + ",".join(oversized_observations) + "]}"
	)
	var oversized_start := Time.get_ticks_msec()
	var oversized_result: Dictionary = _replay_format.parse(oversized_text)
	check(bool(not oversized_result["ok"]), "oversized replay is rejected")
	check(str(oversized_result.get("error", "")).contains("at most 36000"), "oversized replay error names the limit")
	check(Time.get_ticks_msec() - oversized_start < 2000, "oversized replay rejection stays bounded")
	var rng := RandomNumberGenerator.new()
	rng.seed = 0x5EED03
	for i in range(60):
		var tick_count := rng.randi_range(0, 6)
		var seed_value := rng.randi_range(0, 1000000)
		var inputs_array := PackedStringArray()
		var observations_array := PackedStringArray()
		for tick in range(tick_count + 1):
			observations_array.append(_random_json_object(rng, 1))
			if tick < tick_count:
				inputs_array.append(_random_json_object(rng, 1))
		var built: Dictionary = _replay_format.build(seed_value, inputs_array, observations_array, metadata)
		check(bool(built["ok"]), "random replay builds: " + str(built.get("error", "")))
		if not bool(built["ok"]):
			continue
		var replay_text := str(built.get("replay", ""))
		var parsed: Dictionary = _replay_format.parse(replay_text)
		check(bool(parsed["ok"]), "random replay parses: " + str(parsed.get("error", "")))
		if not bool(parsed["ok"]):
			continue
		check(int(parsed.get("schemaVersion", 0)) == 2, "random replay schemaVersion 2")
		check(int(parsed.get("seed", -1)) == seed_value, "random replay seed round-trips")
		check(_packed_matches(parsed.get("inputs", PackedStringArray()), inputs_array), "random replay inputs round-trip")
		check(
			_packed_matches(parsed.get("observations", PackedStringArray()), observations_array),
			"random replay observations round-trip"
		)
		var parsed_metadata = parsed.get("metadata", null)
		check(typeof(parsed_metadata) == TYPE_DICTIONARY, "random replay metadata round-trips")
		if typeof(parsed_metadata) == TYPE_DICTIONARY:
			check(str(parsed_metadata.get("adapter", "")) == "fixture", "random replay metadata adapter")
			check(str(parsed_metadata.get("manifestHash", "")) == manifest_hash, "random replay metadata hash")
			var rebuilt: Dictionary = _replay_format.build(
				int(parsed.get("seed", 0)),
				parsed.get("inputs", PackedStringArray()),
				parsed.get("observations", PackedStringArray()),
				parsed_metadata
			)
			check(bool(rebuilt["ok"]) and str(rebuilt.get("replay", "")) == replay_text, "random replay is canonical")
	var mutation_alphabet := "{}[]\",:0123456789abcdefnrtu -.\t\\"
	for i in range(80):
		var tick_count := rng.randi_range(0, 3)
		var inputs_array := PackedStringArray()
		var observations_array := PackedStringArray()
		for tick in range(tick_count + 1):
			observations_array.append(_random_json_object(rng, 1))
			if tick < tick_count:
				inputs_array.append(_random_json_object(rng, 1))
		var built: Dictionary = _replay_format.build(
			rng.randi_range(0, 1000),
			inputs_array,
			observations_array,
			metadata
		)
		if not bool(built["ok"]):
			continue
		var mutated_text := _mutate_text(rng, str(built["replay"]), 1, 4, mutation_alphabet)
		var parsed: Dictionary = _replay_format.parse(mutated_text)
		check(typeof(parsed.get("ok", null)) == TYPE_BOOL, "mutated replay returns a structured result")
		if bool(parsed.get("ok", false)):
			var rebuild_metadata = parsed.get("metadata", null)
			if rebuild_metadata == null:
				rebuild_metadata = metadata
			var rebuilt: Dictionary = _replay_format.build(
				int(parsed.get("seed", -1)),
				parsed.get("inputs", PackedStringArray()),
				parsed.get("observations", PackedStringArray()),
				rebuild_metadata
			)
			check(bool(rebuilt.get("ok", false)), "mutated valid replay rebuilds: " + str(rebuilt.get("error", "")))
			if bool(rebuilt.get("ok", false)):
				var reparsed: Dictionary = _replay_format.parse(str(rebuilt.get("replay", "")))
				check(bool(reparsed.get("ok", false)), "mutated valid replay re-parses")
				check(
					_packed_matches(reparsed.get("inputs", PackedStringArray()), parsed.get("inputs", PackedStringArray()))
					and _packed_matches(reparsed.get("observations", PackedStringArray()), parsed.get("observations", PackedStringArray())),
					"mutated valid replay round-trips"
				)
				if int(parsed.get("schemaVersion", 0)) == 2:
					var parsed_meta = parsed.get("metadata", null)
					var reparsed_meta = reparsed.get("metadata", null)
					check(
						typeof(parsed_meta) == TYPE_DICTIONARY
						and typeof(reparsed_meta) == TYPE_DICTIONARY
						and str(reparsed_meta.get("manifestHash", "")) == str(parsed_meta.get("manifestHash", "")),
						"mutated v2 replay metadata round-trips"
					)

func _verify_action_normalization(adapter) -> void:
	var rng := RandomNumberGenerator.new()
	rng.seed = 0x5EED04
	var boundary_values := [-1.0, -0.999999, -0.707107, -0.5, -0.000001, 0.0, 0.000001, 0.5, 0.707107, 0.999999, 1.0]
	var cached_raw := "{\"moveX\":0.25,\"moveZ\":0,\"attack\":false,\"pause\":false}"
	var first_cached: Dictionary = adapter.normalize_action(cached_raw)
	first_cached["ok"] = false
	first_cached["error"] = "mutated"
	first_cached["value"] = "mutated"
	var second_cached: Dictionary = adapter.normalize_action(cached_raw)
	check(
		bool(second_cached.get("ok", false)) and str(second_cached.get("value", "")).contains("\"moveX\":0.25"),
		"cached normalization result is not corrupted by caller mutation"
	)
	var non_idempotent := 0
	for i in range(300):
		var move_x: float
		var move_z: float
		if i % 3 == 0:
			move_x = rng.randf_range(-1.0, 1.0)
			move_z = rng.randf_range(-1.0, 1.0)
		elif i % 3 == 1:
			move_x = float(boundary_values[rng.randi_range(0, boundary_values.size() - 1)])
			move_z = float(boundary_values[rng.randi_range(0, boundary_values.size() - 1)])
		else:
			move_x = 1.0 if rng.randi_range(0, 1) == 0 else -1.0
			move_z = 1.0 if rng.randi_range(0, 1) == 0 else -1.0
		var attack := rng.randi_range(0, 1) == 0
		var pause := rng.randi_range(0, 1) == 0
		var raw: String
		if i % 2 == 0:
			raw = adapter.format_action(move_x, move_z, attack, pause)
		else:
			raw = (
				"{\"moveX\":" + str(move_x) + ",\"moveZ\":" + str(move_z)
				+ ",\"attack\":" + ("true" if attack else "false")
				+ ",\"pause\":" + ("true" if pause else "false") + "}"
			)
		var first: Dictionary = adapter.normalize_action(raw)
		check(bool(first.get("ok", false)), "fuzz action normalizes: " + raw + " -> " + str(first))
		if not bool(first.get("ok", false)):
			continue
		var normalized := str(first.get("value", ""))
		var repeated: Dictionary = adapter.normalize_action(raw)
		check(str(repeated.get("value", "")) == normalized, "fuzz action normalization deterministic: " + raw)
		var second: Dictionary = adapter.normalize_action(normalized)
		if not bool(second.get("ok", false)) or str(second.get("value", "")) != normalized:
			non_idempotent += 1
			check(false, "fuzz action normalization idempotent: " + raw + " -> " + normalized + " -> " + str(second))
		var parsed = JSON.parse_string(normalized)
		check(typeof(parsed) == TYPE_DICTIONARY, "normalized action is a JSON object: " + normalized)
		if typeof(parsed) == TYPE_DICTIONARY:
			for key in ["moveX", "moveZ", "attack", "pause"]:
				check(parsed.has(key), "normalized action has field %s: %s" % [str(key), normalized])
			var final_x = parsed.get("moveX", null)
			var final_z = parsed.get("moveZ", null)
			var valid_numbers := (
				(typeof(final_x) == TYPE_FLOAT or typeof(final_x) == TYPE_INT)
				and (typeof(final_z) == TYPE_FLOAT or typeof(final_z) == TYPE_INT)
			)
			check(valid_numbers, "normalized action movement components are numbers: " + normalized)
			if valid_numbers:
				var number_x := float(final_x)
				var number_z := float(final_z)
				var length_squared: float = number_x * number_x + number_z * number_z
				check(absf(number_x) <= 1.0 and absf(number_z) <= 1.0, "normalized action components stay in range: " + normalized)
				check(length_squared <= 1.0 + 0.000002, "normalized action length stays within one: " + normalized)
			check(typeof(parsed.get("attack", null)) == TYPE_BOOL, "normalized attack is boolean: " + normalized)
			check(typeof(parsed.get("pause", null)) == TYPE_BOOL, "normalized pause is boolean: " + normalized)
	var regression: Dictionary = adapter.normalize_action(
		"{\"moveX\":-0.935021,\"moveZ\":0.447002,\"attack\":true,\"pause\":false}"
	)
	check(bool(regression.get("ok", false)), "normalization regression action normalizes")
	if bool(regression.get("ok", false)):
		var regression_value := str(regression.get("value", ""))
		var regression_again: Dictionary = adapter.normalize_action(regression_value)
		check(
			str(regression_again.get("value", "")) == regression_value,
			"normalization regression action is idempotent: " + regression_value + " -> " + str(regression_again)
		)
	var invalid_actions := [
		"", "   ", "{", "{not json", "[]", "null", "true", "123", "\"text\"",
		"{\"moveX\":1} trailing", "{\"moveX\":NaN}", "{\"moveX\":Infinity}", "{\"moveX\":-Infinity}",
		"{\"moveX\":1.000001}", "{\"moveX\":-1.000001}", "{\"moveX\":2}", "{\"moveZ\":1e308}",
		"{\"moveX\":true}", "{\"moveX\":\"0.5\"}", "{\"moveX\":null}", "{\"moveX\":[0.5]}",
		"{\"moveX\":{\"value\":0.5}}", "{\"attack\":1}", "{\"attack\":\"true\"}", "{\"attack\":null}",
		"{\"attack\":[true]}", "{\"pause\":0}", "{\"pause\":\"false\"}", "{\"bogus\":1}",
		"{\"MoveX\":0.5}", "{\"moveX\":0.5,\"moveX\":2}",
	]
	for action in invalid_actions:
		var result: Dictionary = adapter.normalize_action(str(action))
		check(not bool(result.get("ok", true)), "invalid action rejected: " + str(action))
		check(str(result.get("error", "")) != "", "invalid action includes an error message: " + str(action))
		check(not result.has("value"), "invalid action has no value: " + str(action))
	var duplicate_last_valid: Dictionary = adapter.normalize_action("{\"moveX\":2,\"moveX\":0.5}")
	check(bool(duplicate_last_valid.get("ok", false)), "duplicate action key with last valid value normalizes")
	if bool(duplicate_last_valid.get("ok", false)):
		var duplicate_parsed = JSON.parse_string(str(duplicate_last_valid.get("value", "")))
		check(
			typeof(duplicate_parsed) == TYPE_DICTIONARY and float(duplicate_parsed.get("moveX", -1.0)) == 0.5,
			"duplicate action key keeps the last value"
		)
	var defaults: Dictionary = adapter.normalize_action("{}")
	check(
		bool(defaults.get("ok", false))
		and str(defaults.get("value", "")) == "{\"moveX\":0,\"moveZ\":0,\"attack\":false,\"pause\":false}",
		"empty action object normalizes to defaults"
	)
	var action_alphabet := "{}[]\":,moveXZattackpausetruefalsnul0123456789.-+eE \t\n\\"
	for i in range(200):
		var mutated := _mutate_text(
			rng,
			"{\"moveX\":0.5,\"moveZ\":-0.25,\"attack\":true,\"pause\":false}",
			1,
			4,
			action_alphabet
		)
		var result: Dictionary = adapter.normalize_action(mutated)
		check(typeof(result.get("ok", null)) == TYPE_BOOL, "mutated action returns ok boolean: " + mutated)
		if bool(result.get("ok", false)):
			var value := str(result.get("value", ""))
			var again: Dictionary = adapter.normalize_action(value)
			check(
				bool(again.get("ok", false)) and str(again.get("value", "")) == value,
				"mutated valid action is idempotent: " + mutated
			)
		else:
			check(str(result.get("error", "")) != "", "mutated invalid action includes an error: " + mutated)

func _condition_observation(metrics: Array, variant: int) -> Dictionary:
	var numbers := {}
	var texts := {}
	var index := 0
	for metric in metrics:
		var metric_name := str(metric["name"])
		if str(metric["kind"]) == "text":
			texts[metric_name] = "Running" if variant == 0 else "Paused"
		else:
			numbers[metric_name] = float(((index + 1 + variant) % 5)) * 0.5 - 0.5
		index += 1
	return {"json": "{}", "numbers": numbers, "texts": texts}

func _random_condition_node(rng: RandomNumberGenerator, metrics: Array, depth: int) -> Dictionary:
	if depth <= 0 or rng.randi_range(0, 3) == 0:
		return _random_condition_leaf(rng, metrics)
	var left := _random_condition_node(rng, metrics, depth - 1)
	var right := _random_condition_node(rng, metrics, depth - 1)
	var use_and := rng.randi_range(0, 1) == 0
	return {"kind": "and" if use_and else "or", "left": left, "right": right}

func _random_condition_leaf(rng: RandomNumberGenerator, metrics: Array) -> Dictionary:
	var text_metrics: Array[String] = []
	var number_metrics: Array[String] = []
	for metric in metrics:
		if str(metric["kind"]) == "text":
			text_metrics.append(str(metric["name"]))
		else:
			number_metrics.append(str(metric["name"]))
	if text_metrics.size() > 0 and (number_metrics.size() == 0 or rng.randi_range(0, 3) == 0):
		var text_metric := str(text_metrics[rng.randi_range(0, text_metrics.size() - 1)])
		var text_op := "==" if rng.randi_range(0, 1) == 0 else "!="
		var text_literals := ["Running", "running", "PAUSED", "Paused", "paused", "RUNNING"]
		var literal := str(text_literals[rng.randi_range(0, text_literals.size() - 1)])
		var style := rng.randi_range(0, 2)
		var value_text := literal
		if style == 1:
			value_text = "\"" + literal + "\""
		elif style == 2:
			value_text = "'" + literal + "'"
		return {
			"kind": "leaf",
			"metric": text_metric,
			"op": text_op,
			"value": literal,
			"is_text": true,
			"text": text_metric + " " + text_op + " " + value_text,
		}
	var number_metric := str(number_metrics[rng.randi_range(0, number_metrics.size() - 1)])
	var operators := ["==", "!=", "<", "<=", ">", ">="]
	var number_op := str(operators[rng.randi_range(0, operators.size() - 1)])
	var number_literals := [-10.0, -1.5, -0.5, 0.0, 0.5, 1.0, 1.5, 2.0, 10.0]
	var number_value := float(number_literals[rng.randi_range(0, number_literals.size() - 1)])
	return {
		"kind": "leaf",
		"metric": number_metric,
		"op": number_op,
		"value": number_value,
		"is_text": false,
		"text": number_metric + " " + number_op + " " + _json.number(number_value),
	}

func _render_condition_node(node: Dictionary) -> String:
	if str(node["kind"]) == "leaf":
		return str(node["text"])
	var left: Dictionary = node["left"]
	var right: Dictionary = node["right"]
	return "(" + _render_condition_node(left) + " " + str(node["kind"]) + " " + _render_condition_node(right) + ")"

func _evaluate_condition_node(node: Dictionary, observation: Dictionary) -> bool:
	if str(node["kind"]) == "leaf":
		var metric := str(node["metric"])
		if bool(node["is_text"]):
			var texts: Dictionary = observation["texts"]
			var actual_text := str(texts.get(metric, ""))
			var equal := actual_text.to_lower() == str(node["value"]).to_lower()
			return not equal if str(node["op"]) == "!=" else equal
		var numbers: Dictionary = observation["numbers"]
		var actual_number := float(numbers.get(metric, 0.0))
		var expected_number := float(node["value"])
		match str(node["op"]):
			"==":
				return actual_number == expected_number
			"!=":
				return actual_number != expected_number
			"<":
				return actual_number < expected_number
			"<=":
				return actual_number <= expected_number
			">":
				return actual_number > expected_number
			">=":
				return actual_number >= expected_number
		return false
	var left: Dictionary = node["left"]
	var right: Dictionary = node["right"]
	if str(node["kind"]) == "and":
		return _evaluate_condition_node(left, observation) and _evaluate_condition_node(right, observation)
	return _evaluate_condition_node(left, observation) or _evaluate_condition_node(right, observation)

func _condition_text_variant(text: String, rng: RandomNumberGenerator) -> String:
	var variant := text.replace(" and ", " AND ").replace(" or ", " Or ")
	var spacers := [" ", "  ", "\t", " \n "]
	var separator := str(spacers[rng.randi_range(0, spacers.size() - 1)])
	return variant.replace(" ", separator)

func _expect_condition_error(label: String, text: String, metrics: Array, needle: String) -> void:
	var condition = _condition_script.new()
	var error: String = condition.parse_text(text, metrics)
	check(error != "", "condition rejected: " + label)
	if needle != "":
		check(error.contains(needle), "condition error message (%s): %s" % [label, error])

func _expect_manifest_error(label: String, source, needle: String) -> void:
	var candidate = _manifest_script.new()
	var error: String = candidate.from_dictionary(source)
	check(error != "", "manifest rejected: " + label)
	if needle != "":
		check(error.contains(needle), "manifest error message (%s): %s" % [label, error])

func _expect_manifest_valid(label: String, source: Dictionary) -> void:
	var candidate = _manifest_script.new()
	var error: String = candidate.from_dictionary(source)
	check(error == "", "manifest accepted (%s): %s" % [label, error])
	if error != "":
		return
	var json_text: String = candidate.to_json()
	var parsed = JSON.parse_string(json_text)
	check(typeof(parsed) == TYPE_DICTIONARY, "manifest JSON parses (%s)" % label)
	if typeof(parsed) != TYPE_DICTIONARY:
		return
	var second = _manifest_script.new()
	var second_error: String = second.from_dictionary(parsed)
	check(second_error == "", "manifest round-trips (%s): %s" % [label, second_error])
	if second_error == "":
		check(second.to_json() == json_text, "manifest canonical JSON round-trips (%s)" % label)
	var scenarios = JSON.parse_string(candidate.scenarios_json())
	check(
		typeof(scenarios) == TYPE_ARRAY and scenarios.size() == candidate.scenarios.size(),
		"manifest scenarios JSON mirrors scenarios (%s)" % label
	)

func _mutate_manifest(rng: RandomNumberGenerator, source: Dictionary) -> Dictionary:
	var mutated: Dictionary = source.duplicate(true)
	var top_keys := [
		"protocolVersion", "name", "description", "observationSchemaVersion", "defaultPolicy",
		"actionSchema", "observationSchema", "metrics", "policies", "scenarios",
	]
	var junk: Array = [null, true, false, 0, 1, -1, 1.5, INF, NAN, "", " ", "text", "and", [], [1], {}, {"a": 1}]
	var operation := rng.randi_range(0, 9)
	match operation:
		0, 1:
			var tweak := rng.randi_range(0, 5)
			if tweak == 0:
				mutated["description"] = "Fuzzed description " + str(rng.randi())
			elif tweak == 1:
				mutated["observationSchemaVersion"] = rng.randi_range(1, 5)
			elif tweak == 2:
				var metrics: Array = mutated["metrics"]
				if metrics.size() > 0 and typeof(metrics[0]) == TYPE_DICTIONARY:
					var metric: Dictionary = metrics[0]
					metric["description"] = "Fuzzed metric"
			elif tweak == 3:
				var scenarios: Array = mutated["scenarios"]
				if scenarios.size() > 0 and typeof(scenarios[0]) == TYPE_DICTIONARY:
					var scenario: Dictionary = scenarios[0]
					scenario["timeoutMs"] = rng.randi_range(100, 60000)
					scenario["maxTicks"] = rng.randi_range(1, 36000)
					scenario["seed"] = rng.randi_range(0, 100000)
					scenario["description"] = "Fuzzed scenario"
			elif tweak == 4:
				mutated["actionSchema"] = {"type": "object", "fuzzed": {"nested": [1, 2, 3]}}
			else:
				mutated["observationSchema"] = {}
		2:
			var key := str(top_keys[rng.randi_range(0, top_keys.size() - 1)])
			if rng.randi_range(0, 1) == 0:
				mutated.erase(key)
			else:
				mutated[key] = junk[rng.randi_range(0, junk.size() - 1)]
		3:
			var array_key := str(["metrics", "policies", "scenarios"][rng.randi_range(0, 2)])
			var list = mutated[array_key]
			if typeof(list) != TYPE_ARRAY or list.size() == 0:
				mutated[array_key] = junk[rng.randi_range(0, junk.size() - 1)]
			elif rng.randi_range(0, 1) == 0:
				list.append(junk[rng.randi_range(0, junk.size() - 1)])
			else:
				list.remove_at(rng.randi_range(0, list.size() - 1))
		4:
			var metrics_list = mutated["metrics"]
			if typeof(metrics_list) == TYPE_ARRAY and metrics_list.size() > 0:
				var index := rng.randi_range(0, metrics_list.size() - 1)
				var metric = metrics_list[index]
				if typeof(metric) == TYPE_DICTIONARY:
					var field := str(["name", "kind", "description"][rng.randi_range(0, 2)])
					if rng.randi_range(0, 1) == 0:
						metric.erase(field)
					else:
						metric[field] = junk[rng.randi_range(0, junk.size() - 1)]
		5:
			var policies_list = mutated["policies"]
			if typeof(policies_list) == TYPE_ARRAY and policies_list.size() > 0:
				var policy = policies_list[rng.randi_range(0, policies_list.size() - 1)]
				if typeof(policy) == TYPE_DICTIONARY:
					var field := str(["name", "description", "optionsSchema"][rng.randi_range(0, 2)])
					if rng.randi_range(0, 1) == 0:
						policy.erase(field)
					else:
						policy[field] = junk[rng.randi_range(0, junk.size() - 1)]
		6:
			var scenarios_list = mutated["scenarios"]
			if typeof(scenarios_list) == TYPE_ARRAY and scenarios_list.size() > 0:
				var scenario = scenarios_list[rng.randi_range(0, scenarios_list.size() - 1)]
				if typeof(scenario) == TYPE_DICTIONARY:
					var field := str(
						["id", "description", "seed", "policy", "condition", "timeoutMs", "maxTicks", "options"][rng.randi_range(0, 7)]
					)
					if rng.randi_range(0, 1) == 0:
						scenario.erase(field)
					else:
						scenario[field] = junk[rng.randi_range(0, junk.size() - 1)]
		7:
			var scenario_list = mutated["scenarios"]
			if typeof(scenario_list) == TYPE_ARRAY and scenario_list.size() > 0 and typeof(scenario_list[0]) == TYPE_DICTIONARY:
				var scenario: Dictionary = scenario_list[0]
				var condition_choices := [
					"kills >= 1",
					"kills >=",
					"(".repeat(40) + "kills >= 1" + ")".repeat(40),
					"bogus > 1",
					"state == \"Running\" and ",
					"",
				]
				scenario["condition"] = condition_choices[rng.randi_range(0, condition_choices.size() - 1)]
		8:
			var metrics_list = mutated["metrics"]
			if typeof(metrics_list) == TYPE_ARRAY and metrics_list.size() > 0 and typeof(metrics_list[0]) == TYPE_DICTIONARY:
				var copy: Dictionary = metrics_list[0].duplicate(true)
				copy["name"] = "KILLS"
				metrics_list.append(copy)
		_:
			var scenario_list = mutated["scenarios"]
			if typeof(scenario_list) == TYPE_ARRAY and scenario_list.size() > 0 and typeof(scenario_list[0]) == TYPE_DICTIONARY:
				var duplicate_scenario: Dictionary = scenario_list[0].duplicate(true)
				duplicate_scenario["id"] = str(duplicate_scenario.get("id", "id")).to_upper()
				scenario_list.append(duplicate_scenario)
	return mutated

func _expect_replay_error(label: String, result: Dictionary, needle: String) -> void:
	check(not bool(result.get("ok", true)), "replay rejected: " + label)
	if needle != "":
		check(
			str(result.get("error", "")).contains(needle),
			"replay error message (%s): %s" % [label, str(result.get("error", ""))]
		)

func _random_json_value(rng: RandomNumberGenerator, depth: int):
	var kind := rng.randi_range(0, 4)
	if depth > 0:
		kind = rng.randi_range(0, 6)
	match kind:
		0:
			return null
		1:
			return rng.randi_range(0, 1) == 0
		2:
			return rng.randi_range(-100, 100)
		3:
			var floats := [-2.5, -0.5, 0.0, 0.25, 1.5, 3.0]
			return float(floats[rng.randi_range(0, floats.size() - 1)])
		4:
			var strings := [
				"", "text", "żółć", "a\"b\\c\n", "line\tbreak", "ctrl" + String.chr(1) + "end",
				"emoji " + String.chr(0x1F600),
			]
			return str(strings[rng.randi_range(0, strings.size() - 1)])
		5:
			var array_value := []
			for i in range(rng.randi_range(0, 3)):
				array_value.append(_random_json_value(rng, depth - 1))
			return array_value
		6:
			var dict_value := {}
			for i in range(rng.randi_range(0, 3)):
				dict_value["k" + str(i)] = _random_json_value(rng, depth - 1)
			return dict_value
	return 0

func _random_json_object(rng: RandomNumberGenerator, depth: int) -> String:
	var object := {}
	var keys := ["a", "b", "moveX", "moveZ", "tick", "state", "list"]
	for i in range(rng.randi_range(0, 3)):
		object[str(keys[rng.randi_range(0, keys.size() - 1)])] = _random_json_value(rng, depth)
	return _json.encode(object)

func _mutate_text(rng: RandomNumberGenerator, text: String, min_edits: int, max_edits: int, alphabet: String) -> String:
	var mutated := text
	var edits := rng.randi_range(min_edits, max_edits)
	for edit in range(edits):
		var operation := rng.randi_range(0, 2)
		var length := mutated.length()
		var character := alphabet[rng.randi_range(0, alphabet.length() - 1)]
		match operation:
			0:
				var insert_at := rng.randi_range(0, length)
				mutated = mutated.substr(0, insert_at) + character + mutated.substr(insert_at)
			1:
				if length > 0:
					var delete_at := rng.randi_range(0, length - 1)
					mutated = mutated.substr(0, delete_at) + mutated.substr(delete_at + 1)
			_:
				if length > 0:
					var replace_at := rng.randi_range(0, length - 1)
					mutated = mutated.substr(0, replace_at) + character + mutated.substr(replace_at + 1)
				else:
					mutated = character
	return mutated

func _packed_matches(left, right) -> bool:
	if left.size() != right.size():
		return false
	for i in range(left.size()):
		if str(left[i]) != str(right[i]):
			return false
	return true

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

class ChoicesProbeAdapter extends Node:
	var json_text := ""
	var active := false

	func _ready() -> void:
		process_mode = Node.PROCESS_MODE_PAUSABLE

	func is_run_active() -> bool:
		return active

	func is_run_running() -> bool:
		return active

	func start_run(_seed: int) -> void:
		active = true

	func stop_run() -> void:
		active = false

	func release_inputs() -> void:
		pass

	func apply_action(_action_json: String) -> void:
		pass

	func observe(_tick: int) -> Dictionary:
		return {"json": json_text, "numbers": {}, "texts": {}}

func _read_player_z(observation_json: String) -> float:
	var root = JSON.parse_string(observation_json)
	return float(root["player"]["z"])

func check(condition: bool, name: String) -> void:
	if not condition:
		_failures.append(name)
