extends RefCounted

## Canonical JSON helpers shared by the bridge, adapters and the fixture.
## Numbers are formatted with a fixed, invariant shape so replays stay byte-identical across
## platforms and Godot versions.

const MAX_EXACT_INTEGER := 9007199254740992.0

static func encode(value) -> String:
	match typeof(value):
		TYPE_NIL:
			return "null"
		TYPE_BOOL:
			return "true" if value else "false"
		TYPE_INT:
			return str(value)
		TYPE_FLOAT:
			return number(value)
		TYPE_STRING, TYPE_STRING_NAME:
			return quote(str(value))
		TYPE_PACKED_STRING_ARRAY:
			var parts := PackedStringArray()
			for item in value:
				parts.append(quote(str(item)))
			return "[" + ",".join(parts) + "]"
		TYPE_ARRAY:
			var parts := PackedStringArray()
			for item in value:
				parts.append(encode(item))
			return "[" + ",".join(parts) + "]"
		TYPE_DICTIONARY:
			var parts := PackedStringArray()
			for key in value.keys():
				parts.append(quote(str(key)) + ":" + encode(value[key]))
			return "{" + ",".join(parts) + "}"
		_:
			return quote(str(value))

static func quote(value: String) -> String:
	var length := value.length()
	var needs_escape := false
	for i in range(length):
		var code := value.unicode_at(i)
		if code == 34 or code == 92 or code < 32:
			needs_escape = true
			break
	if not needs_escape:
		return "\"" + value + "\""
	var parts := PackedStringArray()
	var start := 0
	for i in range(length):
		var code := value.unicode_at(i)
		var escaped := ""
		match code:
			34:
				escaped = "\\\""
			92:
				escaped = "\\\\"
			8:
				escaped = "\\b"
			12:
				escaped = "\\f"
			10:
				escaped = "\\n"
			13:
				escaped = "\\r"
			9:
				escaped = "\\t"
			_:
				if code < 32:
					escaped = "\\u%04x" % code
		if escaped != "":
			if i > start:
				parts.append(value.substr(start, i - start))
			parts.append(escaped)
			start = i + 1
	if start < length:
		parts.append(value.substr(start, length - start))
	return "\"" + "".join(parts) + "\""

static func number(value: float) -> String:
	if not is_finite(value):
		return "0"
	if value == 0.0:
		return "0"
	if value == floor(value) and abs(value) <= MAX_EXACT_INTEGER:
		return str(int(value))
	if abs(value) < 1000000000.0:
		var scaled := int(round_half_even(value * 1000000.0))
		if scaled == 0:
			return "0"
		var negative := scaled < 0
		var magnitude := -scaled if negative else scaled
		var whole := magnitude / 1000000
		var fraction := magnitude % 1000000
		var sign_text := "-" if negative else ""
		if fraction == 0:
			return sign_text + str(whole)
		var fraction_text := str(fraction).pad_zeros(6).rstrip("0")
		return sign_text + str(whole) + "." + fraction_text
	return String.num(value, 14)

static func normalize_number(value: float) -> float:
	if not is_finite(value):
		return 0.0
	var result := round_half_even(value * 1000000.0) / 1000000.0
	return 0.0 if result == 0.0 else result

static func round_half_even(value: float) -> float:
	var lower: float = floor(value)
	var difference := value - lower
	if difference > 0.5:
		return lower + 1.0
	if difference < 0.5:
		return lower
	return lower if fmod(lower, 2.0) == 0.0 else lower + 1.0

static func is_integer_value(value) -> bool:
	if typeof(value) == TYPE_INT:
		return true
	if typeof(value) == TYPE_FLOAT:
		return is_finite(value) and value == floor(value) and abs(value) <= MAX_EXACT_INTEGER
	return false

static func has_non_finite_number(value) -> bool:
	match typeof(value):
		TYPE_FLOAT:
			return not is_finite(value)
		TYPE_ARRAY:
			for item in value:
				if has_non_finite_number(item):
					return true
		TYPE_DICTIONARY:
			for key in value.keys():
				if has_non_finite_number(value[key]):
					return true
	return false

static func parse_text(text: String) -> Dictionary:
	var parser := JSON.new()
	var error := parser.parse(text)
	if error != OK:
		return {"ok": false, "error": "not valid JSON: " + parser.get_error_message()}
	return {"ok": true, "value": parser.data}
