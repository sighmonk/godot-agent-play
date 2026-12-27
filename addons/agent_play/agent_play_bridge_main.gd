extends SceneTree

## Launcher for the no-addon runtime path and for addon checkouts that prefer scripts over scenes:
##   godot --headless --path <project> --script <path>/agent_play_bridge_main.gd -- --adapter=res://AgentPlay/GameAdapter.gd
## The script can live outside the project (resolved from the MCP server package) or inside the
## project addon (res://addons/agent_play/agent_play_bridge_main.gd).

func _initialize() -> void:
	var script_dir := (get_script() as Script).resource_path.get_base_dir()
	var json_script = load(script_dir + "/agent_play_json.gd")
	var adapter_path := ""
	for argument in OS.get_cmdline_user_args():
		if argument.begins_with("--adapter="):
			adapter_path = argument.substr("--adapter=".length())
	if adapter_path == "":
		_boot_fail(json_script, "Missing --adapter=res://... argument (for example --adapter=res://AgentPlay/GameAdapter.gd).")
		return
	if not adapter_path.begins_with("res://"):
		_boot_fail(json_script, "--adapter must be a res:// path: " + adapter_path)
		return
	var adapter_script = load(adapter_path)
	if adapter_script == null:
		_boot_fail(json_script, "Could not load adapter script: " + adapter_path)
		return
	var adapter = adapter_script.new()
	if not (adapter is Node):
		_boot_fail(json_script, "Adapter script must extend Node: " + adapter_path)
		return
	adapter.name = "Adapter"
	var bridge_script = load(script_dir + "/agent_play_bridge.gd")
	if bridge_script == null:
		_boot_fail(json_script, "Could not load agent_play_bridge.gd next to the launcher.")
		return
	var bridge = bridge_script.new()
	bridge.name = "AgentPlayBridge"
	bridge.add_child(adapter)
	root.add_child(bridge)

func _boot_fail(json_script, message: String) -> void:
	print("@agent-play {\"ready\":false,\"error\":" + json_script.quote(message) + "}")
	quit(1)
