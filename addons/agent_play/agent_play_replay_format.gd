extends RefCounted

## Canonical JSON replay format shared by the bridge and the MCP server. A replay stores the seed,
## one normalized action JSON object per tick and the raw observation JSON objects for tick 0 plus
## every tick, so verification can replay the actions and compare every observation byte-for-byte.
## schemaVersion 2 adds a metadata object (adapter, protocol, observation schema, manifest hash and
## optional Godot version); schemaVersion 1 replays remain readable.

const CURRENT_SCHEMA_VERSION := 2
const OLDEST_SCHEMA_VERSION := 1
const MAX_TICKS := 36000
const MAX_SAFE_INTEGER := 9007199254740991
const COMMON_FIELDS := ["schemaVersion", "seed", "ticks", "inputs", "observations"]
const REQUIRED_METADATA_FIELDS := ["adapter", "protocolVersion", "observationSchemaVersion", "manifestHash"]
const OPTIONAL_METADATA_FIELDS := ["godotVersion"]

var _json_script = null

func current_schema_version() -> int:
	return CURRENT_SCHEMA_VERSION

func build(seed_value: int, inputs, observations, metadata) -> Dictionary:
	var metadata_result := _validate_metadata(metadata)
	if not bool(metadata_result["ok"]):
		return metadata_result
	if seed_value < 0 or seed_value > MAX_SAFE_INTEGER:
		return {"ok": false, "error": "Replay seed must be a non-negative integer."}
	if typeof(inputs) != TYPE_ARRAY and typeof(inputs) != TYPE_PACKED_STRING_ARRAY:
		return {"ok": false, "error": "Replay inputs must be an array."}
	if typeof(observations) != TYPE_ARRAY and typeof(observations) != TYPE_PACKED_STRING_ARRAY:
		return {"ok": false, "error": "Replay observations must be an array."}
	if inputs.size() > MAX_TICKS:
		return {"ok": false, "error": "A replay can contain at most %d ticks." % MAX_TICKS}
	if observations.size() != inputs.size() + 1:
		return {
			"ok": false,
			"error": "A replay requires one observation per tick plus tick 0 (%d); got %d." % [
				inputs.size() + 1,
				observations.size(),
			],
		}
	var json = _json()
	var parser := JSON.new()
	for i in range(inputs.size()):
		var validation_error := _validate_object_json(parser, json, inputs[i], "Input", i)
		if validation_error != "":
			return {"ok": false, "error": validation_error}
	for i in range(observations.size()):
		var validation_error := _validate_object_json(parser, json, observations[i], "Observation", i)
		if validation_error != "":
			return {"ok": false, "error": validation_error}
	var input_text: PackedStringArray = inputs if typeof(inputs) == TYPE_PACKED_STRING_ARRAY else PackedStringArray(inputs)
	var observation_text: PackedStringArray = (
		observations if typeof(observations) == TYPE_PACKED_STRING_ARRAY else PackedStringArray(observations)
	)
	var parts := PackedStringArray()
	parts.append("{\"schemaVersion\":" + str(CURRENT_SCHEMA_VERSION))
	parts.append("\"metadata\":" + encode_metadata(metadata_result["metadata"]))
	parts.append("\"seed\":" + str(seed_value))
	parts.append("\"ticks\":" + str(inputs.size()))
	parts.append("\"inputs\":[" + ",".join(input_text) + "]")
	parts.append("\"observations\":[" + ",".join(observation_text) + "]")
	return {"ok": true, "replay": ",".join(parts) + "}"}

func encode_metadata(metadata: Dictionary) -> String:
	var json = _json()
	var parts := PackedStringArray()
	parts.append("\"adapter\":" + json.quote(str(metadata["adapter"])))
	parts.append("\"protocolVersion\":" + str(int(metadata["protocolVersion"])))
	parts.append("\"observationSchemaVersion\":" + str(int(metadata["observationSchemaVersion"])))
	parts.append("\"manifestHash\":" + json.quote(str(metadata["manifestHash"])))
	if metadata.has("godotVersion"):
		parts.append("\"godotVersion\":" + json.quote(str(metadata["godotVersion"])))
	return "{" + ",".join(parts) + "}"

func parse(replay_text) -> Dictionary:
	if typeof(replay_text) != TYPE_STRING:
		return {"ok": false, "error": "Replay must be a JSON string."}
	if replay_text.strip_edges() == "":
		return {"ok": false, "error": "Replay is empty."}
	var parser := JSON.new()
	var parse_error := parser.parse(replay_text)
	if parse_error != OK:
		return {"ok": false, "error": "Replay is not valid JSON: " + parser.get_error_message()}
	var root = parser.data
	if typeof(root) != TYPE_DICTIONARY:
		return {"ok": false, "error": "Replay must be a JSON object."}
	var json = _json()
	for key in root:
		var key_text := str(key)
		if key_text != "inputs" and key_text != "observations" and json.has_non_finite_number(root[key]):
			return {"ok": false, "error": "Replay must contain only finite numbers."}
	if not root.has("schemaVersion") or not json.is_integer_value(root["schemaVersion"]):
		return {"ok": false, "error": "Replay requires an integer 'schemaVersion'."}
	var schema_version := int(root["schemaVersion"])
	if schema_version != CURRENT_SCHEMA_VERSION and schema_version != OLDEST_SCHEMA_VERSION:
		return {
			"ok": false,
			"error": "Unsupported replay schemaVersion %d; expected %d or %d." % [
				schema_version,
				OLDEST_SCHEMA_VERSION,
				CURRENT_SCHEMA_VERSION,
			],
		}
	var allowed_fields := PackedStringArray(COMMON_FIELDS)
	if schema_version == CURRENT_SCHEMA_VERSION:
		allowed_fields.append("metadata")
	for key in root.keys():
		var key_text := str(key)
		if not (key_text in allowed_fields):
			return {"ok": false, "error": "Replay has unknown field '%s'." % key_text}
	var metadata = null
	if schema_version == CURRENT_SCHEMA_VERSION:
		if not root.has("metadata"):
			return {
				"ok": false,
				"error": "Replay schemaVersion %d requires a 'metadata' object." % CURRENT_SCHEMA_VERSION,
			}
		var metadata_result := _validate_metadata(root["metadata"])
		if not bool(metadata_result["ok"]):
			return metadata_result
		metadata = metadata_result["metadata"]
	if (
		not root.has("seed")
		or not json.is_integer_value(root["seed"])
		or float(root["seed"]) < 0.0
		or float(root["seed"]) > float(MAX_SAFE_INTEGER)
	):
		return {"ok": false, "error": "Replay requires a non-negative integer 'seed'."}
	var seed_value := int(root["seed"])
	if not root.has("inputs") or typeof(root["inputs"]) != TYPE_ARRAY:
		return {"ok": false, "error": "Replay requires a 'inputs' array."}
	if not root.has("observations") or typeof(root["observations"]) != TYPE_ARRAY:
		return {"ok": false, "error": "Replay requires a 'observations' array."}
	var raw_inputs: Array = root["inputs"]
	var raw_observations: Array = root["observations"]
	var input_count := raw_inputs.size()
	var observation_count := raw_observations.size()
	if input_count > MAX_TICKS:
		return {
			"ok": false,
			"error": "Replay has %d inputs; at most %d are supported." % [input_count, MAX_TICKS],
		}
	if observation_count != input_count + 1:
		return {
			"ok": false,
			"error": "Replay has %d inputs and %d observations; expected %d observations." % [
				input_count,
				observation_count,
				input_count + 1,
			],
		}
	if not root.has("ticks") or not json.is_integer_value(root["ticks"]):
		return {"ok": false, "error": "Replay requires an integer 'ticks'."}
	var ticks := int(root["ticks"])
	if ticks != input_count:
		return {"ok": false, "error": "Replay 'ticks' must equal the number of inputs."}
	var inputs := PackedStringArray()
	inputs.resize(input_count)
	for i in range(input_count):
		var item = raw_inputs[i]
		if typeof(item) != TYPE_DICTIONARY:
			return {"ok": false, "error": "Replay inputs must be JSON objects."}
		var encoded_input: String = json.encode_checked(item)
		if encoded_input == "":
			return {"ok": false, "error": "Replay must contain only finite numbers."}
		inputs[i] = encoded_input
	var observations := PackedStringArray()
	observations.resize(observation_count)
	for i in range(observation_count):
		var item = raw_observations[i]
		if typeof(item) != TYPE_DICTIONARY:
			return {"ok": false, "error": "Replay observations must be JSON objects."}
		var encoded_observation: String = json.encode_checked(item)
		if encoded_observation == "":
			return {"ok": false, "error": "Replay must contain only finite numbers."}
		observations[i] = encoded_observation
	return {
		"ok": true,
		"schemaVersion": schema_version,
		"metadata": metadata,
		"seed": seed_value,
		"inputs": inputs,
		"observations": observations,
	}

func _validate_metadata(metadata) -> Dictionary:
	if typeof(metadata) != TYPE_DICTIONARY:
		return {"ok": false, "error": "Replay metadata is required and must be a JSON object."}
	var json = _json()
	for key in metadata.keys():
		var key_text := str(key)
		if not (key_text in REQUIRED_METADATA_FIELDS) and not (key_text in OPTIONAL_METADATA_FIELDS):
			return {"ok": false, "error": "Replay metadata has unknown field '%s'." % key_text}
	if (
		not metadata.has("adapter")
		or typeof(metadata["adapter"]) != TYPE_STRING
		or str(metadata["adapter"]).strip_edges() == ""
	):
		return {"ok": false, "error": "Replay metadata requires a non-empty string 'adapter'."}
	if (
		not metadata.has("protocolVersion")
		or not json.is_integer_value(metadata["protocolVersion"])
		or int(metadata["protocolVersion"]) < 1
	):
		return {"ok": false, "error": "Replay metadata requires a positive integer 'protocolVersion'."}
	if (
		not metadata.has("observationSchemaVersion")
		or not json.is_integer_value(metadata["observationSchemaVersion"])
		or int(metadata["observationSchemaVersion"]) < 1
	):
		return {
			"ok": false,
			"error": "Replay metadata requires a positive integer 'observationSchemaVersion'.",
		}
	if (
		not metadata.has("manifestHash")
		or typeof(metadata["manifestHash"]) != TYPE_STRING
		or str(metadata["manifestHash"]).strip_edges() == ""
	):
		return {"ok": false, "error": "Replay metadata requires a non-empty string 'manifestHash'."}
	var normalized := {
		"adapter": str(metadata["adapter"]),
		"protocolVersion": int(metadata["protocolVersion"]),
		"observationSchemaVersion": int(metadata["observationSchemaVersion"]),
		"manifestHash": str(metadata["manifestHash"]),
	}
	if metadata.has("godotVersion"):
		if (
			typeof(metadata["godotVersion"]) != TYPE_STRING
			or str(metadata["godotVersion"]).strip_edges() == ""
		):
			return {"ok": false, "error": "Replay metadata 'godotVersion' must be a non-empty string."}
		normalized["godotVersion"] = str(metadata["godotVersion"])
	return {"ok": true, "metadata": normalized}

func _validate_object_json(parser: JSON, json, value, kind: String, index: int) -> String:
	if typeof(value) != TYPE_STRING or str(value).strip_edges() == "":
		return "%s %d must be a non-empty JSON object." % [kind, index]
	if parser.parse(str(value)) != OK:
		return "%s %d is not valid JSON: %s" % [kind, index, parser.get_error_message()]
	if typeof(parser.data) != TYPE_DICTIONARY:
		return "%s %d must be a JSON object." % [kind, index]
	if json.has_non_finite_number(parser.data):
		return "%s %d must contain only finite numbers." % [kind, index]
	return ""

func _json():
	if _json_script == null:
		var script: Script = get_script()
		_json_script = load(script.resource_path.get_base_dir() + "/agent_play_json.gd")
	return _json_script
