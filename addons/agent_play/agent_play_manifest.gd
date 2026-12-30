extends RefCounted

## Adapter-owned capability description consumed by the bridge, condition parser and replay tools:
## action/observation schemas, condition metrics, policies and deterministic scenarios.
## Call from_dictionary() with the adapter manifest, then use the validated fields or to_json().

const DEFAULT_PROTOCOL_VERSION := 1
const MIN_TIMEOUT_MS := 100
const MAX_TIMEOUT_MS := 60000
const MAX_RUN_UNTIL_TICKS := 36000
const MAX_SEED := 9007199254740991

var protocol_version := DEFAULT_PROTOCOL_VERSION
var name := ""
var description := ""
var observation_schema_version := 1
var default_policy = null
var action_schema: Dictionary = {}
var observation_schema: Dictionary = {}
var metrics: Array = []
var policies: Array = []
var scenarios: Array = []

var _json_script = null
var _condition_script = null

func from_dictionary(source) -> String:
	protocol_version = DEFAULT_PROTOCOL_VERSION
	name = ""
	description = ""
	observation_schema_version = 1
	default_policy = null
	action_schema = {}
	observation_schema = {}
	metrics = []
	policies = []
	scenarios = []
	if typeof(source) != TYPE_DICTIONARY:
		return "Manifest must be a JSON object."
	var json = _json()
	if source.has("protocolVersion") and source["protocolVersion"] != null:
		if not json.is_integer_value(source["protocolVersion"]) or int(source["protocolVersion"]) != DEFAULT_PROTOCOL_VERSION:
			return "Unsupported protocolVersion %s; expected %d." % [
				str(source["protocolVersion"]),
				DEFAULT_PROTOCOL_VERSION,
			]
		protocol_version = int(source["protocolVersion"])
	if source.has("observationSchemaVersion") and source["observationSchemaVersion"] != null:
		if not json.is_integer_value(source["observationSchemaVersion"]) or int(source["observationSchemaVersion"]) <= 0:
			return "observationSchemaVersion must be positive."
		observation_schema_version = int(source["observationSchemaVersion"])
	var raw_name = source.get("name", null)
	if typeof(raw_name) != TYPE_STRING or str(raw_name).strip_edges() == "":
		return "Manifest name must be a non-empty string."
	name = str(raw_name)
	var raw_description = source.get("description", null)
	if typeof(raw_description) != TYPE_STRING or str(raw_description).strip_edges() == "":
		return "Manifest description must be a non-empty string."
	description = str(raw_description)
	var raw_action_schema = source.get("actionSchema", null)
	if typeof(raw_action_schema) != TYPE_DICTIONARY:
		return "actionSchema must be a JSON object."
	action_schema = raw_action_schema
	var raw_observation_schema = source.get("observationSchema", null)
	if raw_observation_schema != null:
		if typeof(raw_observation_schema) != TYPE_DICTIONARY:
			return "observationSchema must be a JSON object."
		observation_schema = raw_observation_schema
	var raw_metrics = source.get("metrics", null)
	var raw_policies = source.get("policies", null)
	var raw_scenarios = source.get("scenarios", null)
	if typeof(raw_metrics) != TYPE_ARRAY or typeof(raw_policies) != TYPE_ARRAY or typeof(raw_scenarios) != TYPE_ARRAY:
		return "Manifest metrics, policies and scenarios are required."
	if source.has("defaultPolicy") and source["defaultPolicy"] != null:
		if typeof(source["defaultPolicy"]) != TYPE_STRING:
			return "defaultPolicy must be a string or null."
		if str(source["defaultPolicy"]).strip_edges() != "":
			default_policy = str(source["defaultPolicy"])

	var metric_names := {}
	for metric in raw_metrics:
		if typeof(metric) != TYPE_DICTIONARY:
			return "Manifest metrics must not contain null entries."
		var metric_name_value = metric.get("name", null)
		var metric_name := "" if typeof(metric_name_value) != TYPE_STRING else str(metric_name_value)
		if metric_name.strip_edges() == "" or not _is_identifier(metric_name):
			return "Metric name '%s' must be a non-empty identifier (letters, digits, underscore)." % metric_name
		var metric_key := metric_name.to_lower()
		if metric_key == "and" or metric_key == "or":
			return "Metric name '%s' is a reserved condition keyword." % metric_name
		if metric_names.has(metric_key):
			return "Duplicate metric '%s'." % metric_name
		var kind_value = metric.get("kind", null)
		if typeof(kind_value) != TYPE_STRING or (str(kind_value) != "number" and str(kind_value) != "text"):
			return "Metric '%s' has an unknown kind." % metric_name
		var metric_description = metric.get("description", null)
		if typeof(metric_description) != TYPE_STRING or str(metric_description).strip_edges() == "":
			return "Metric '%s' description must be a non-empty string." % metric_name
		metric_names[metric_key] = true
		metrics.append({
			"name": metric_name,
			"kind": str(kind_value),
			"description": str(metric_description),
		})

	var policy_names := {}
	for policy in raw_policies:
		if typeof(policy) != TYPE_DICTIONARY:
			return "Manifest policies must not contain null entries."
		var policy_name_value = policy.get("name", null)
		if typeof(policy_name_value) != TYPE_STRING or str(policy_name_value).strip_edges() == "":
			return "Policy name must be a non-empty string."
		var policy_name := str(policy_name_value)
		if policy_names.has(policy_name.to_lower()):
			return "Duplicate policy '%s'." % policy_name
		var policy_description = policy.get("description", null)
		if typeof(policy_description) != TYPE_STRING or str(policy_description).strip_edges() == "":
			return "Policy '%s' description must be a non-empty string." % policy_name
		var options_schema = null
		var raw_options_schema = policy.get("optionsSchema", null)
		if raw_options_schema != null:
			if typeof(raw_options_schema) != TYPE_DICTIONARY:
				return "policy '%s' optionsSchema must be a JSON object." % policy_name
			options_schema = raw_options_schema
		policy_names[policy_name.to_lower()] = true
		policies.append({
			"name": policy_name,
			"description": str(policy_description),
			"options_schema": options_schema,
		})

	if default_policy != null and not policy_names.has(str(default_policy).to_lower()):
		return "Default policy '%s' is not declared in manifest policies." % str(default_policy)

	var condition_script = _condition()
	var scenario_ids := {}
	for scenario in raw_scenarios:
		if typeof(scenario) != TYPE_DICTIONARY:
			return "Manifest scenarios must not contain null entries."
		var scenario_id_value = scenario.get("id", null)
		if typeof(scenario_id_value) != TYPE_STRING or str(scenario_id_value).strip_edges() == "":
			return "Scenario id must be a non-empty string."
		var scenario_id := str(scenario_id_value)
		if scenario_ids.has(scenario_id.to_lower()):
			return "Duplicate scenario id '%s'." % scenario_id
		scenario_ids[scenario_id.to_lower()] = true
		var scenario_description = scenario.get("description", null)
		if typeof(scenario_description) != TYPE_STRING or str(scenario_description).strip_edges() == "":
			return "Scenario '%s' description must be a non-empty string." % scenario_id
		var scenario_policy = scenario.get("policy", null)
		if typeof(scenario_policy) != TYPE_STRING or str(scenario_policy).strip_edges() == "":
			return "Scenario '%s' policy must be a non-empty string." % scenario_id
		var scenario_policy_name := str(scenario_policy)
		if not policy_names.has(scenario_policy_name.to_lower()):
			return "Scenario '%s' references unknown policy '%s'." % [scenario_id, scenario_policy_name]
		var timeout_ms = null
		var raw_timeout_ms = scenario.get("timeoutMs", null)
		if raw_timeout_ms != null:
			if (
				not json.is_integer_value(raw_timeout_ms)
				or int(raw_timeout_ms) < MIN_TIMEOUT_MS
				or int(raw_timeout_ms) > MAX_TIMEOUT_MS
			):
				return "Scenario '%s' timeoutMs must be between %d and %d." % [
					scenario_id,
					MIN_TIMEOUT_MS,
					MAX_TIMEOUT_MS,
				]
			timeout_ms = int(raw_timeout_ms)
		var max_ticks = null
		var raw_max_ticks = scenario.get("maxTicks", null)
		if raw_max_ticks != null:
			if (
				not json.is_integer_value(raw_max_ticks)
				or int(raw_max_ticks) < 1
				or int(raw_max_ticks) > MAX_RUN_UNTIL_TICKS
			):
				return "Scenario '%s' maxTicks must be between 1 and %d." % [
					scenario_id,
					MAX_RUN_UNTIL_TICKS,
				]
			max_ticks = int(raw_max_ticks)
		if timeout_ms == null and max_ticks == null:
			return "Scenario '%s' timeoutMs must be between %d and %d." % [
				scenario_id,
				MIN_TIMEOUT_MS,
				MAX_TIMEOUT_MS,
			]
		var raw_condition = scenario.get("condition", null)
		if typeof(raw_condition) != TYPE_STRING or str(raw_condition).strip_edges() == "":
			return "Scenario '%s' has an invalid condition: Condition must not be empty." % scenario_id
		var condition = condition_script.new()
		var condition_error: String = condition.parse_text(str(raw_condition), metrics)
		if condition_error != "":
			return "Scenario '%s' has an invalid condition: %s" % [scenario_id, condition_error]
		var raw_seed = scenario.get("seed", null)
		if not json.is_integer_value(raw_seed) or float(raw_seed) < 0.0 or float(raw_seed) > float(MAX_SEED):
			return "Scenario '%s' seed must be a non-negative integer." % scenario_id
		var options = null
		var raw_options = scenario.get("options", null)
		if raw_options != null:
			if typeof(raw_options) != TYPE_DICTIONARY:
				return "scenario '%s' options must be a JSON object." % scenario_id
			options = raw_options
		scenarios.append({
			"id": scenario_id,
			"description": str(scenario_description),
			"seed": int(raw_seed),
			"policy": scenario_policy_name,
			"condition": str(raw_condition),
			"timeout_ms": timeout_ms,
			"max_ticks": max_ticks,
			"options": options,
		})
	return ""

func to_json() -> String:
	var json = _json()
	var parts := PackedStringArray()
	parts.append("\"protocolVersion\":" + str(protocol_version))
	parts.append("\"name\":" + json.quote(name))
	parts.append("\"description\":" + json.quote(description))
	parts.append("\"observationSchemaVersion\":" + str(observation_schema_version))
	parts.append("\"defaultPolicy\":" + ("null" if default_policy == null else json.quote(str(default_policy))))
	parts.append("\"actionSchema\":" + json.encode(action_schema))
	parts.append("\"observationSchema\":" + json.encode(observation_schema))
	var metric_parts := PackedStringArray()
	for metric in metrics:
		metric_parts.append(
			"{\"name\":" + json.quote(str(metric["name"]))
			+ ",\"kind\":" + json.quote(str(metric["kind"]))
			+ ",\"description\":" + json.quote(str(metric["description"])) + "}"
		)
	parts.append("\"metrics\":[" + ",".join(metric_parts) + "]")
	var policy_parts := PackedStringArray()
	for policy in policies:
		var part: String = "{\"name\":" + json.quote(str(policy["name"])) \
			+ ",\"description\":" + json.quote(str(policy["description"]))
		if policy["options_schema"] != null:
			part += ",\"optionsSchema\":" + json.encode(policy["options_schema"])
		part += "}"
		policy_parts.append(part)
	parts.append("\"policies\":[" + ",".join(policy_parts) + "]")
	parts.append("\"scenarios\":" + scenarios_json())
	return "{" + ",".join(parts) + "}"

func scenarios_json() -> String:
	var json = _json()
	var parts := PackedStringArray()
	for scenario in scenarios:
		var part: String = "{\"id\":" + json.quote(str(scenario["id"])) \
			+ ",\"description\":" + json.quote(str(scenario["description"])) \
			+ ",\"seed\":" + str(scenario["seed"]) \
			+ ",\"policy\":" + json.quote(str(scenario["policy"])) \
			+ ",\"condition\":" + json.quote(str(scenario["condition"]))
		if scenario["timeout_ms"] != null:
			part += ",\"timeoutMs\":" + str(scenario["timeout_ms"])
		if scenario["max_ticks"] != null:
			part += ",\"maxTicks\":" + str(scenario["max_ticks"])
		if scenario["options"] != null:
			part += ",\"options\":" + json.encode(scenario["options"])
		part += "}"
		parts.append(part)
	return "[" + ",".join(parts) + "]"

func find_scenario(scenario_id: String) -> Variant:
	for scenario in scenarios:
		if str(scenario["id"]) == scenario_id:
			return scenario
	return null

func _script_dir() -> String:
	var script: Script = get_script()
	return script.resource_path.get_base_dir()

func _json():
	if _json_script == null:
		_json_script = load(_script_dir() + "/agent_play_json.gd")
	return _json_script

func _condition():
	if _condition_script == null:
		_condition_script = load(_script_dir() + "/agent_play_condition.gd")
	return _condition_script

static func _is_identifier(value: String) -> bool:
	if value.length() == 0:
		return false
	var first := value.unicode_at(0)
	if not (_is_letter(first) or first == 95):
		return false
	for i in range(1, value.length()):
		var code := value.unicode_at(i)
		if not (_is_letter(code) or (code >= 48 and code <= 57) or code == 95):
			return false
	return true

static func _is_letter(code: int) -> bool:
	return (code >= 65 and code <= 90) or (code >= 97 and code <= 122) or code > 127
