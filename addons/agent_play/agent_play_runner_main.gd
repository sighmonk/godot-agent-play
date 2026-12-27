extends SceneTree

## Launcher for the headless runner:
##   godot --headless --path <project> --script <path>/agent_play_runner_main.gd -- --adapter=res://AgentPlay/GameAdapter.gd --scenario=idle-2s
## The script can live outside the project (package runtime) or inside the project addon.

func _initialize() -> void:
	var script_dir := (get_script() as Script).resource_path.get_base_dir()
	var runner_script = load(script_dir + "/agent_play_runner.gd")
	if runner_script == null:
		print("FAIL Could not load agent_play_runner.gd next to the launcher.")
		quit(1)
		return
	var runner = runner_script.new()
	runner.name = "AgentPlayRunner"
	root.add_child(runner)
