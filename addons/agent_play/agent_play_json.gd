extends RefCounted

## Canonical JSON helpers shared by the bridge, adapters and the fixture.
## Numbers are formatted with a fixed, invariant shape so replays stay byte-identical across
## platforms and Godot versions.

const MAX_EXACT_INTEGER := 9007199254740992.0
const QUOTE_CACHE_LIMIT := 512
const QUOTE_CACHE_MAX_LENGTH := 64

static var _quote_cache: Dictionary = {}
static var _control_regex: RegEx = null
static var _track_non_finite := false
static var _non_finite_found := false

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
				match typeof(item):
					TYPE_FLOAT:
						parts.append(number(item))
					TYPE_INT:
						parts.append(str(item))
					TYPE_STRING:
						parts.append(quote(item))
					TYPE_BOOL:
						parts.append("true" if item else "false")
					TYPE_NIL:
						parts.append("null")
					TYPE_DICTIONARY, TYPE_ARRAY, TYPE_PACKED_STRING_ARRAY:
						parts.append(encode(item))
					_:
						parts.append(quote(str(item)))
			return "[" + ",".join(parts) + "]"
		TYPE_DICTIONARY:
			var parts := PackedStringArray()
			var index := 0
			for key in value:
				if index > 0:
					parts.append(",")
				index += 1
				parts.append(quote(str(key)))
				parts.append(":")
				var item = value[key]
				match typeof(item):
					TYPE_FLOAT:
						parts.append(number(item))
					TYPE_INT:
						parts.append(str(item))
					TYPE_STRING:
						parts.append(quote(item))
					TYPE_BOOL:
						parts.append("true" if item else "false")
					TYPE_NIL:
						parts.append("null")
					TYPE_DICTIONARY, TYPE_ARRAY, TYPE_PACKED_STRING_ARRAY:
						parts.append(encode(item))
					_:
						parts.append(quote(str(item)))
			return "{" + "".join(parts) + "}"
		_:
			return quote(str(value))

static func encode_checked(value) -> String:
	_track_non_finite = true
	_non_finite_found = false
	var text := encode(value)
	_track_non_finite = false
	return "" if _non_finite_found else text

static func quote(value: String) -> String:
	if value.length() <= QUOTE_CACHE_MAX_LENGTH:
		var cached = _quote_cache.get(value)
		if cached != null:
			return cached
		var quoted := _quote_uncached(value)
		if _quote_cache.size() < QUOTE_CACHE_LIMIT:
			_quote_cache[value] = quoted
		return quoted
	return _quote_uncached(value)

static func _quote_uncached(value: String) -> String:
	if _has_control_character(value):
		return _quote_escaped_controls(value)
	if value.find("\"") < 0 and value.find("\\") < 0:
		return "\"" + value + "\""
	return "\"" + value.replace("\\", "\\\\").replace("\"", "\\\"") + "\""

static func _has_control_character(value: String) -> bool:
	if value.length() <= QUOTE_CACHE_MAX_LENGTH:
		for i in range(value.length()):
			if value.unicode_at(i) < 32:
				return true
		return false
	if _control_regex == null:
		_control_regex = RegEx.new()
		_control_regex.compile("[\\x00-\\x1f]")
	return _control_regex.search(value) != null

static func _quote_escaped_controls(value: String) -> String:
	var length := value.length()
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
		if _track_non_finite:
			_non_finite_found = true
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
				var kind := typeof(item)
				if kind == TYPE_FLOAT:
					if not is_finite(item):
						return true
				elif kind == TYPE_ARRAY or kind == TYPE_DICTIONARY:
					if has_non_finite_number(item):
						return true
		TYPE_DICTIONARY:
			for key in value:
				var item = value[key]
				var kind := typeof(item)
				if kind == TYPE_FLOAT:
					if not is_finite(item):
						return true
				elif kind == TYPE_ARRAY or kind == TYPE_DICTIONARY:
					if has_non_finite_number(item):
						return true
	return false

static func parse_text(text: String) -> Dictionary:
	var parser := JSON.new()
	var error := parser.parse(text)
	if error != OK:
		return {"ok": false, "error": "not valid JSON: " + parser.get_error_message()}
	return {"ok": true, "value": parser.data}
