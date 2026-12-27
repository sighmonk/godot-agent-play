extends RefCounted

## Boolean condition over an observation, used by run_until and manifest scenarios.
## Grammar: expression := term ("or" term)*, term := factor ("and" factor)*,
## factor := "(" expression ")" | comparison, comparison := metric operator value.
## Parse errors are returned by parse_text as a message; evaluation errors set error_message.

const MAX_DEPTH := 32

const TK_IDENTIFIER := 0
const TK_QUOTED := 1
const TK_NUMBER := 2
const TK_OPERATOR := 3
const TK_OPEN := 4
const TK_CLOSE := 5
const TK_END := 6

class OrNode:
	var left
	var right

	func _init(left_node, right_node) -> void:
		left = left_node
		right = right_node

	func evaluate(condition, observation) -> bool:
		return left.evaluate(condition, observation) or right.evaluate(condition, observation)

class AndNode:
	var left
	var right

	func _init(left_node, right_node) -> void:
		left = left_node
		right = right_node

	func evaluate(condition, observation) -> bool:
		return left.evaluate(condition, observation) and right.evaluate(condition, observation)

class TextNode:
	var metric := ""
	var expected := ""
	var expected_lower := ""
	var negated := false

	func _init(metric_name: String, expected_value: String, is_negated: bool) -> void:
		metric = metric_name
		expected = expected_value
		expected_lower = expected_value.to_lower()
		negated = is_negated

	func evaluate(condition, observation) -> bool:
		var texts = observation.get("texts", {})
		if typeof(texts) != TYPE_DICTIONARY or not texts.has(metric):
			condition.error_message = "Observation is missing text metric '%s'." % metric
			return false
		var raw_text = texts[metric]
		if typeof(raw_text) != TYPE_STRING and typeof(raw_text) != TYPE_STRING_NAME:
			condition.error_message = "Observation text metric '%s' must be a string." % metric
			return false
		var actual := str(raw_text)
		var equal := actual.to_lower() == expected_lower
		return not equal if negated else equal

class NumberNode:
	var metric := ""
	var comparison := ""
	var value := 0.0

	func _init(metric_name: String, operator_text: String, expected_value: float) -> void:
		metric = metric_name
		comparison = operator_text
		value = expected_value

	func evaluate(condition, observation) -> bool:
		var numbers = observation.get("numbers", {})
		if typeof(numbers) != TYPE_DICTIONARY or not numbers.has(metric):
			condition.error_message = "Observation is missing numeric metric '%s'." % metric
			return false
		var raw_number = numbers[metric]
		if typeof(raw_number) != TYPE_INT and typeof(raw_number) != TYPE_FLOAT:
			condition.error_message = "Observation numeric metric '%s' must be a finite number." % metric
			return false
		var actual := float(raw_number)
		if not is_finite(actual):
			condition.error_message = "Observation numeric metric '%s' must be a finite number." % metric
			return false
		match comparison:
			"==":
				return actual == value
			"!=":
				return actual != value
			"<":
				return actual < value
			"<=":
				return actual <= value
			">":
				return actual > value
			">=":
				return actual >= value
		return false

var source := ""
var error_message := ""
var _root = null
var _tokens: Array = []
var _index := 0
var _metrics: Dictionary = {}
var _parse_error := ""

func parse_text(text: String, metrics: Array) -> String:
	source = text.strip_edges()
	error_message = ""
	_root = null
	if source == "":
		return "Condition must not be empty."
	_metrics = {}
	for metric in metrics:
		if typeof(metric) != TYPE_DICTIONARY:
			return "Every metric must have a name."
		var raw_name = metric.get("name", null)
		if typeof(raw_name) != TYPE_STRING or str(raw_name).strip_edges() == "":
			return "Every metric must have a name."
		var metric_name: String = str(raw_name)
		var key := metric_name.to_lower()
		if _metrics.has(key):
			return "Duplicate metric '%s'." % metric_name
		_metrics[key] = {"name": metric_name, "is_text": str(metric.get("kind", "number")) == "text"}
	_tokens = []
	var tokenize_error := _tokenize(text)
	if tokenize_error != "":
		return tokenize_error
	_index = 0
	_parse_error = ""
	var parsed_root = _parse_expression(0)
	if _parse_error != "":
		_root = null
		return _parse_error
	if _current_kind() != TK_END:
		var token = _current_token()
		_root = null
		return _error("Unexpected token '%s'" % str(token[1]), int(token[2]))
	_root = parsed_root
	return ""

func evaluate(observation: Dictionary) -> bool:
	error_message = ""
	if _root == null:
		return false
	return bool(_root.evaluate(self, observation))

func _tokenize(text: String) -> String:
	var length := text.length()
	var i := 0
	while i < length:
		var c := text.unicode_at(i)
		if c == 32 or c == 9 or c == 10 or c == 13:
			i += 1
			continue
		if c == 40:
			_tokens.append([TK_OPEN, "(", i])
			i += 1
			continue
		if c == 41:
			_tokens.append([TK_CLOSE, ")", i])
			i += 1
			continue
		if c == 34 or c == 39:
			var start := i
			i += 1
			var builder := PackedStringArray()
			while i < length and text.unicode_at(i) != c:
				builder.append(text.substr(i, 1))
				i += 1
			if i >= length:
				return "Unterminated string literal at position %d." % start
			i += 1
			_tokens.append([TK_QUOTED, "".join(builder), start])
			continue
		if _is_digit(c) or (c == 45 and i + 1 < length and _is_digit(text.unicode_at(i + 1))):
			var start := i
			i += 1
			while i < length and _is_digit(text.unicode_at(i)):
				i += 1
			if i < length and text.unicode_at(i) == 46:
				i += 1
				if i >= length or not _is_digit(text.unicode_at(i)):
					return "Invalid number at position %d." % start
				while i < length and _is_digit(text.unicode_at(i)):
					i += 1
			_tokens.append([TK_NUMBER, text.substr(start, i - start), start])
			continue
		if _is_letter(c):
			var start := i
			i += 1
			while i < length and (_is_letter(text.unicode_at(i)) or _is_digit(text.unicode_at(i))):
				i += 1
			_tokens.append([TK_IDENTIFIER, text.substr(start, i - start), start])
			continue
		if c == 62 or c == 60 or c == 61 or c == 33:
			var start := i
			if i + 1 < length and text.unicode_at(i + 1) == 61:
				var two := text.substr(i, 2)
				if two == ">=" or two == "<=" or two == "==" or two == "!=":
					_tokens.append([TK_OPERATOR, two, start])
					i += 2
					continue
			if c == 62 or c == 60:
				_tokens.append([TK_OPERATOR, String.chr(c), start])
				i += 1
				continue
			return "Unexpected operator character '%s' at position %d." % [String.chr(c), start]
		return "Unexpected character '%s' at position %d." % [String.chr(c), i]
	_tokens.append([TK_END, "", length])
	return ""

func _current_token() -> Array:
	if _index < _tokens.size():
		return _tokens[_index]
	return _tokens[_tokens.size() - 1]

func _current_kind() -> int:
	return int(_current_token()[0])

func _try_consume_keyword(keyword: String) -> bool:
	var token := _current_token()
	if int(token[0]) == TK_IDENTIFIER and str(token[1]).to_lower() == keyword:
		_index += 1
		return true
	return false

func _error(message: String, position: int) -> String:
	return "%s at position %d." % [message, position]

func _parse_expression(depth: int):
	if depth > MAX_DEPTH:
		_parse_error = "Condition is nested deeper than %d levels." % MAX_DEPTH
		return null
	var left = _parse_term(depth)
	if _parse_error != "":
		return left
	while _try_consume_keyword("or"):
		var right = _parse_term(depth)
		if _parse_error != "":
			return left
		left = OrNode.new(left, right)
	return left

func _parse_term(depth: int):
	var left = _parse_factor(depth)
	if _parse_error != "":
		return left
	while _try_consume_keyword("and"):
		var right = _parse_factor(depth)
		if _parse_error != "":
			return left
		left = AndNode.new(left, right)
	return left

func _parse_factor(depth: int):
	if _current_kind() == TK_OPEN:
		_index += 1
		var inner = _parse_expression(depth + 1)
		if _parse_error != "":
			return inner
		var close := _current_token()
		if int(close[0]) != TK_CLOSE:
			_parse_error = _error("Expected ')'", int(close[2]))
			return null
		_index += 1
		return inner
	return _parse_comparison()

func _parse_comparison():
	var metric_token := _current_token()
	if int(metric_token[0]) != TK_IDENTIFIER:
		_parse_error = _error("Expected a metric name", int(metric_token[2]))
		return null
	_index += 1
	var metric_key := str(metric_token[1]).to_lower()
	if not _metrics.has(metric_key):
		_parse_error = _error("Unknown metric '%s'" % str(metric_token[1]), int(metric_token[2]))
		return null
	var metric: Dictionary = _metrics[metric_key]
	var operator_token := _current_token()
	if int(operator_token[0]) != TK_OPERATOR:
		_parse_error = _error("Expected a comparison operator", int(operator_token[2]))
		return null
	_index += 1
	var operator_text := str(operator_token[1])
	var value_token := _current_token()
	if bool(metric["is_text"]):
		if operator_text != "==" and operator_text != "!=":
			_parse_error = "Text metric '%s' supports only '==' and '!=' (position %d)." % [
				str(metric["name"]),
				int(metric_token[2]),
			]
			return null
		if int(value_token[0]) != TK_IDENTIFIER and int(value_token[0]) != TK_QUOTED:
			_parse_error = _error(
				"Text metric '%s' comparison requires a value" % str(metric["name"]),
				int(value_token[2])
			)
			return null
		_index += 1
		return TextNode.new(str(metric["name"]), str(value_token[1]), operator_text == "!=")
	if int(value_token[0]) != TK_NUMBER:
		_parse_error = _error(
			"Metric '%s' requires a number" % str(metric["name"]),
			int(value_token[2])
		)
		return null
	var number_text := str(value_token[1])
	var number_value := number_text.to_float()
	if not is_finite(number_value):
		_parse_error = _error("Invalid number '%s'" % number_text, int(value_token[2]))
		return null
	_index += 1
	return NumberNode.new(str(metric["name"]), operator_text, number_value)

func _is_digit(code: int) -> bool:
	return code >= 48 and code <= 57

func _is_letter(code: int) -> bool:
	return (code >= 65 and code <= 90) or (code >= 97 and code <= 122) or code == 95 or code > 127
